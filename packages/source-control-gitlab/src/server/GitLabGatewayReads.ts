import {
  isCommitSha,
  trimOptionalString as trimmed,
} from "@t3tools/source-control-core/server/pullRequestUtils";
import { truncateLongDiffLines } from "@t3tools/source-control-core/server/diffFileRevisions";
import {
  tailLogLines,
  type ProviderCheck,
  type ProviderCheckLog,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { VcsProcessExitError, type VcsError } from "@t3tools/contracts/vcs";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as GitLabCli from "./GitLabCli.ts";
import {
  GitLabDiffCommitError,
  GitLabDiffCursorError,
  GitLabDiffFileContentsUnavailableError,
  GitLabDiffRefsUnavailableError,
  GitLabMergeRequestReadError,
  GitLabViewerUnavailableError,
  type GitLabPullRequestCli,
  type GitLabPullRequestCliError,
} from "./GitLabPullRequestCli.ts";
import {
  decodeCommitsJson,
  decodeDiffRefsJson,
  decodeDiscussionsJson,
  decodeMergeRequestDetailJson,
  decodeMergeRequestDiffsJson,
  decodeMergeRequestListJson,
  decodeNotesJson,
  decodePipelineStageChecksJson,
  decodeViewerJson,
  type GitLabMergeRequestListItem,
} from "./gitLabMergeRequestJson.ts";

const PAGE_SIZE = 100;
/** Some GitLab versions refuse more files than this per diff page. */
const DIFF_PAGE_SIZE = 30;
const MAX_PAGES = 10;
const CALLS_PER_HOST = 4;
const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const DIFF_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const WITHHELD_FILE_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const WITHHELD_FILE_MAX_LINE_LENGTH = 1_000;
const FILE_MAX_BYTES = 1024 * 1024;
const SLOW_READ_TIMEOUT_MS = 60_000;
/** Bounds the search for one file, which reads the raw diff a page at a time. */
const WITHHELD_FILE_MAX_PAGES = 40;
const WITHHELD_FILE_TIMEOUT = "2 minutes";

const Row = Schema.Record(Schema.String, Schema.Unknown);
const OptionalString = Schema.optional(Schema.NullOr(Schema.String));
const OptionalBoolean = Schema.optional(Schema.NullOr(Schema.Boolean));

const RowPage = Schema.Struct({ items: Schema.Array(Row), has_more: OptionalBoolean });

const MergeRequest = Schema.StructWithRest(
  Schema.Struct({
    web_url: Schema.String,
    project_id: Schema.optional(Schema.Int),
    head_pipeline: Schema.optional(
      Schema.NullOr(
        Schema.Struct({ id: Schema.Int, status: Schema.String, web_url: OptionalString }),
      ),
    ),
  }),
  [Row],
);

const JobPage = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      id: Schema.Int,
      name: Schema.String,
      stage: OptionalString,
      status: Schema.String,
      allow_failure: OptionalBoolean,
      web_url: OptionalString,
    }),
  ),
  has_more: OptionalBoolean,
});
type Job = (typeof JobPage.Type)["items"][number];

const DiffPage = Schema.Struct({
  changes: Schema.Array(
    Schema.StructWithRest(
      Schema.Struct({
        old_path: OptionalString,
        new_path: Schema.String,
        diff: OptionalString,
        renamed_file: OptionalBoolean,
        truncated: OptionalBoolean,
      }),
      [Row],
    ),
  ),
  has_more: OptionalBoolean,
  overflow: OptionalBoolean,
});
type Change = (typeof DiffPage.Type)["changes"][number];

const FileContents = Schema.Struct({
  content: Schema.String,
  size: Schema.Number,
  truncated: OptionalBoolean,
});

const JobTrace = Schema.Struct({ trace: Schema.String, truncated: OptionalBoolean });

interface ToolAnswers {
  readonly "gitlab_list-merge-requests": typeof RowPage.Type;
  readonly "gitlab_get-merge-request": typeof MergeRequest.Type;
  readonly "gitlab_get-merge-request-discussions": typeof RowPage.Type;
  readonly "gitlab_get-merge-request-notes": typeof RowPage.Type;
  readonly "gitlab_get-merge-request-diff": typeof DiffPage.Type;
  readonly "gitlab_get-merge-request-commits": typeof RowPage.Type;
  readonly "gitlab_get-merge-request-pipelines": typeof RowPage.Type;
  readonly "gitlab_get-pipeline-jobs": typeof JobPage.Type;
  readonly "gitlab_get-job-trace": typeof JobTrace.Type;
  readonly "gitlab_get-file-contents": typeof FileContents.Type;
  readonly "gitlab_get-user": typeof Row.Type;
}

const decodeRowPage = Schema.decodeUnknownResult(RowPage);

/** Every tool this client can run. All of them only read; the gateway also offers ones that write. */
const decodeAnswer: {
  readonly [Tool in keyof ToolAnswers]: (
    answer: unknown,
  ) => Result.Result<ToolAnswers[Tool], Schema.SchemaError>;
} = {
  "gitlab_list-merge-requests": decodeRowPage,
  "gitlab_get-merge-request": Schema.decodeUnknownResult(MergeRequest),
  "gitlab_get-merge-request-discussions": decodeRowPage,
  "gitlab_get-merge-request-notes": decodeRowPage,
  "gitlab_get-merge-request-diff": Schema.decodeUnknownResult(DiffPage),
  "gitlab_get-merge-request-commits": decodeRowPage,
  "gitlab_get-merge-request-pipelines": decodeRowPage,
  "gitlab_get-pipeline-jobs": Schema.decodeUnknownResult(JobPage),
  "gitlab_get-job-trace": Schema.decodeUnknownResult(JobTrace),
  "gitlab_get-file-contents": Schema.decodeUnknownResult(FileContents),
  "gitlab_get-user": Schema.decodeUnknownResult(Row),
};

const decodeJson = decodeJsonResult(Schema.Unknown);
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const isRow = Schema.is(Row);
const isVcsProcessExitError = Schema.is(VcsProcessExitError);

const gatewayFrame = /^<untrusted\s+source=[^>]*>([\s\S]*)<\/untrusted>$/;

// The gateway frames a value whole and once, so a tag anywhere else is the author's own text.
function unframe(value: unknown): unknown {
  if (typeof value === "string") return gatewayFrame.exec(value)?.[1] ?? value;
  if (Array.isArray(value)) return value.map(unframe);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, unframe(entry)]));
}

// GitLab's own refusals arrive as a plain tool failure, with the HTTP status only in the message.
function classifyGatewayFailure(stderr: string) {
  switch (/\bHTTP error! status: (\d{3})\b/.exec(stderr)?.[1]) {
    case "401":
      return "authentication" as const;
    case "404":
      return "not-found" as const;
    case "429":
      return "rate-limited" as const;
    default:
      return null;
  }
}

function withExitCodeKind(error: VcsError): VcsError {
  if (!isVcsProcessExitError(error)) return error;
  switch (error.exitCode) {
    case 2:
      return new VcsProcessExitError({ ...error, failureKind: "authentication" });
    case 3:
      return new VcsProcessExitError({ ...error, failureKind: "not-found" });
    case 5:
      return error.failureKind === "rate-limited"
        ? error
        : new VcsProcessExitError({ ...error, failureKind: "command-failed" });
    default:
      return error;
  }
}

interface Target {
  readonly cwd: string;
  readonly host?: string | undefined;
}

interface MergeRequestTarget extends Target {
  readonly repository: string;
  readonly number: number;
}

const mergeRequestArgs = (input: MergeRequestTarget) => ({
  project_id: input.repository,
  merge_request_iid: input.number,
});

/** Stands for the gateway where no program's name is shown, so the error does not blame `glab`. */
const GATEWAY = "gateway";

const readError = (input: Target, operation: string, cause: unknown) =>
  new GitLabMergeRequestReadError({ command: GATEWAY, cwd: input.cwd, operation, cause });

/** Runs a decoder written for GitLab's own JSON over an answer reshaped to match it. */
const decodeAs = <A>(
  input: Target,
  operation: string,
  decode: (raw: string) => Result.Result<A, unknown>,
  value: unknown,
): Effect.Effect<A, GitLabMergeRequestReadError> => {
  const decoded = decode(encodeJson(value));
  return Result.isSuccess(decoded)
    ? Effect.succeed(decoded.success)
    : Effect.fail(readError(input, operation, decoded.failure));
};

// The gateway leaves out `merge_status`. GitLab checks for conflicts before it reports any other
// detailed status, so every status outside these lists means the branches merge cleanly.
const UNSETTLED_MERGE_STATUSES = new Set([
  "approvals_syncing",
  "checking",
  "commits_status",
  "not_open",
  "preparing",
  "unchecked",
]);

function withMergeStatus(row: typeof Row.Type): typeof Row.Type {
  const detailed = row.detailed_merge_status;
  if (typeof detailed !== "string" || UNSETTLED_MERGE_STATUSES.has(detailed)) return row;
  return {
    ...row,
    merge_status: detailed === "conflict" ? "cannot_be_merged" : "can_be_merged",
  };
}

// The gateway leaves out `position_type`, without which a line thread is dropped.
function withPositionTypes(discussion: typeof Row.Type): typeof Row.Type {
  if (!Array.isArray(discussion.notes)) return discussion;
  return {
    ...discussion,
    notes: discussion.notes.map((note: unknown) => {
      if (!isRow(note) || !isRow(note.position)) return note;
      const { new_line: newLine, old_line: oldLine } = note.position;
      const type = typeof newLine === "number" || typeof oldLine === "number" ? "text" : "file";
      return { ...note, position: { position_type: type, ...note.position } };
    }),
  };
}

// The gateway drops GitLab's `too_large` and `collapsed`, so an empty body that is not a plain
// rename may be withheld. A body the gateway cut ends inside a hunk, which no diff viewer can read.
function toDiffEntry(change: Change) {
  const withheld = change.truncated === true || (!change.diff && change.renamed_file !== true);
  return {
    ...change,
    old_path: change.old_path ?? change.new_path,
    ...(withheld ? { diff: "", too_large: true } : {}),
  };
}

const isWaitingStatus = (status: string) => /^(?:created|scheduled)$/i.test(status.trim());

/** The jobs in the shape of GitLab's GraphQL stages, so both transports name and flag them alike. */
function toPipelineStages(jobs: ReadonlyArray<Job>, projectId: number | undefined) {
  // GitLab creates a pipeline's jobs in stage order but lists the newest first.
  const stages = Map.groupBy(
    jobs.toSorted((left, right) => left.id - right.id),
    (job) => trimmed(job.stage) ?? "Pipeline",
  );
  const nodes = Array.from(stages, ([name, stageJobs]) => ({
    name,
    jobs: {
      nodes: stageJobs.map((job) => {
        const native = /\/-\/jobs\/\d+(?:[/?#]|$)/.test(job.web_url ?? "");
        return {
          id: `gid://gitlab/${native ? "Ci::Build" : "GenericCommitStatus"}/${job.id}`,
          name: job.name,
          status: job.status,
          allowFailure: job.allow_failure,
          detailedStatus: { label: job.status, detailsPath: job.web_url },
        };
      }),
    },
  }));
  const project = projectId === undefined ? null : { id: `gid://gitlab/Project/${projectId}` };
  return {
    data: { project: { mergeRequest: { headPipeline: { project, stages: { nodes } } } } },
  };
}

const projectPathOf = (url: string | null | undefined) =>
  /^https?:\/\/[^/]+\/(.+?)\/-\//.exec(url ?? "")?.[1];

function matchesInvolvement(
  item: GitLabMergeRequestListItem,
  input: Parameters<GitLabPullRequestCli["Service"]["listMergeRequests"]>[0],
): boolean {
  const viewer = input.viewer.toLowerCase();
  switch (input.involvement) {
    case "authored":
      return item.author?.login.toLowerCase() === viewer;
    case "reviewing":
      return item.reviewRequestLogins.some((login) => login.toLowerCase() === viewer);
    case "all":
      return true;
  }
}

function matchesSearch(
  item: GitLabMergeRequestListItem,
  repository: string,
  search: string | undefined,
): boolean {
  const text =
    `!${item.number} #${item.number} ${item.title} ${repository} ${item.headBranch} ${item.author?.login ?? ""}`.toLowerCase();
  return (search ?? "")
    .toLowerCase()
    .split(/\s+/u)
    .every((term) => text.includes(term));
}

/** The merge request reads a gateway answers, in place of the `glab` ones. */
export class GitLabGatewayReads extends Context.Service<
  GitLabGatewayReads,
  Pick<
    GitLabPullRequestCli["Service"],
    | "getViewerUsername"
    | "listMergeRequests"
    | "supportsGraphqlList"
    | "getMergeRequestDetail"
    | "readCheckLogs"
    | "getListStates"
    | "listMergeRequestStats"
    | "getMergeRequestFileStats"
    | "getMergeRequestWatchFingerprint"
    | "listNotes"
    | "listCommits"
    | "getMergeRequestDiff"
    | "getMergeRequestDiffFileContents"
    | "getFileRevisions"
    | "listDiscussions"
  >
>()("@t3tools/source-control-gitlab/server/GitLabGatewayReads") {}

const make = Effect.gen(function* () {
  const host = yield* SourceControlHost.SourceControlHost;
  const digest = yield* Digest.Digest;

  const call = Effect.fn("GitLabGatewayReads.call")(function* <Tool extends keyof ToolAnswers>(
    input: Target & {
      readonly operation: string;
      readonly tool: Tool;
      readonly args: Readonly<Record<string, unknown>>;
      /** Names the merge request a "not found" answer is about. */
      readonly reference?: number;
      readonly timeoutMs?: number;
      readonly maxOutputBytes?: number;
    },
  ): Effect.fn.Return<ToolAnswers[Tool], GitLabPullRequestCliError> {
    yield* Effect.annotateCurrentSpan("gitlab.tool", input.tool);
    const { gatewayCommand } = yield* GitLabCli.readGitLabSettings(host);
    const context = { operation: "execute", command: gatewayCommand, cwd: input.cwd } as const;
    const output = yield* host.process
      .run({
        operation: `GitLabGatewayReads.${input.operation}`,
        command: gatewayCommand,
        // Past 50 KB the gateway otherwise answers an agent's session with a file path.
        args: ["call", input.tool, "--json", "-", "--max-output", "0"],
        cwd: input.cwd,
        stdin: encodeJson(input.args),
        timeoutMs: input.timeoutMs ?? 30_000,
        maxOutputBytes: input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
        classifyFailure: classifyGatewayFailure,
        concurrency: {
          key: `gitlab-gateway ${GitLabCli.hostOf(input.host ?? "")}`,
          limit: CALLS_PER_HOST,
        },
      })
      .pipe(
        Effect.mapError(withExitCodeKind),
        Effect.mapError((error) =>
          input.reference === undefined
            ? GitLabCli.GitLabCliCommandError.fromVcsError(context, error)
            : GitLabCli.GitLabMergeRequestNotFoundError.fromVcsError(
                { ...context, reference: `!${input.reference}` },
                error,
              ),
        ),
      );
    if (output.stdoutTruncated) {
      return yield* readError(
        input,
        input.operation,
        new Error("The gateway's answer was too large to read."),
      );
    }
    const answer = decodeJson(output.stdout.trim());
    if (Result.isFailure(answer)) {
      return yield* readError(input, input.operation, answer.failure);
    }
    const decoded = decodeAnswer[input.tool](unframe(answer.success));
    return Result.isSuccess(decoded)
      ? decoded.success
      : yield* readError(input, input.operation, decoded.failure);
  });

  const allPages = Effect.fnUntraced(function* <A, E>(
    read: (
      page: number,
    ) => Effect.Effect<
      { readonly items: ReadonlyArray<A>; readonly has_more?: boolean | null | undefined },
      E
    >,
  ) {
    const items: Array<A> = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const answer = yield* read(page);
      items.push(...answer.items);
      if (answer.has_more !== true) return { items, truncated: false };
    }
    return { items, truncated: true };
  });

  const mergeRequest = (input: MergeRequestTarget, operation: string) =>
    call({
      cwd: input.cwd,
      host: input.host,
      operation,
      tool: "gitlab_get-merge-request",
      args: mergeRequestArgs(input),
      reference: input.number,
    });

  const summaryRowOnly = (reason: string) =>
    Effect.logWarning("GitLab gateway pipeline jobs read failed", { reason }).pipe(Effect.as(null));

  /** One check per job, plus the pipeline's own where the jobs do not account for its status. */
  const pipelineChecks = Effect.fnUntraced(function* (
    input: MergeRequestTarget,
    raw: typeof MergeRequest.Type,
    summary: ReadonlyArray<ProviderCheck>,
  ) {
    const pipeline = raw.head_pipeline;
    if (!pipeline) return summary;
    const waiting = isWaitingStatus(pipeline.status);
    const pipelineRow = (idle: boolean) =>
      summary.map((check) =>
        check.status === "pending" && idle ? { ...check, idle: true } : check,
      );
    // A fork's pipeline runs in the fork, whose numeric id the gateway does not report.
    const pipelineProject = projectPathOf(pipeline.web_url);
    const fork =
      pipelineProject !== undefined && pipelineProject !== projectPathOf(raw.web_url)
        ? pipelineProject
        : undefined;
    const listed = yield* allPages((page) =>
      call({
        cwd: input.cwd,
        host: input.host,
        operation: "getPipelineJobs",
        tool: "gitlab_get-pipeline-jobs",
        args: {
          project_id: fork ?? input.repository,
          pipeline_id: pipeline.id,
          per_page: PAGE_SIZE,
          page,
        },
      }),
    ).pipe(
      Effect.catchTags({
        GitLabCliCommandError: (error) => summaryRowOnly(error._tag),
        GitLabCliTimeoutError: (error) => summaryRowOnly(error._tag),
        GitLabMergeRequestReadError: (error) => summaryRowOnly(error._tag),
      }),
    );
    if (listed === null) return pipelineRow(waiting);
    const jobs =
      (yield* decodeAs(
        input,
        "getPipelineJobs",
        (json) => decodePipelineStageChecksJson(json, ""),
        toPipelineStages(listed.items, fork === undefined ? raw.project_id : undefined),
      )) ?? [];
    const explained =
      !listed.truncated &&
      summary.every(
        (check) =>
          check.status === "success" ||
          jobs.some((job) => job.status === check.status && (waiting || job.idle !== true)),
      );
    if (explained && jobs.length > 0) return jobs;
    // Every job listed and none running: only an unlisted child pipeline or another system can move
    // the pipeline on, and either may be waiting for a person.
    return [...pipelineRow(waiting || !listed.truncated), ...jobs];
  });

  const diffPage = (
    input: MergeRequestTarget,
    page: number,
    options: { readonly raw: boolean; readonly maxOutputBytes: number },
  ) =>
    call({
      cwd: input.cwd,
      host: input.host,
      operation: "getMergeRequestDiff",
      tool: "gitlab_get-merge-request-diff",
      args: {
        ...mergeRequestArgs(input),
        page,
        per_page: DIFF_PAGE_SIZE,
        max_diff_chars: options.maxOutputBytes,
        ...(options.raw ? { access_raw_diffs: true } : {}),
      },
      reference: input.number,
      timeoutMs: SLOW_READ_TIMEOUT_MS,
      maxOutputBytes: options.maxOutputBytes,
    });

  const fileTooLarge = (input: MergeRequestTarget, path: string) =>
    readError(
      input,
      "getMergeRequestDiff",
      new Error(`The diff for ${path} is too large to load.`),
    );

  const searchWithheldFile = Effect.fnUntraced(function* (input: MergeRequestTarget, path: string) {
    for (let page = 1; page <= WITHHELD_FILE_MAX_PAGES; page++) {
      const { changes, has_more } = yield* diffPage(input, page, {
        raw: true,
        maxOutputBytes: WITHHELD_FILE_MAX_OUTPUT_BYTES,
      });
      const change = changes.find((entry) => entry.new_path === path);
      if (change !== undefined && change.truncated !== true) {
        const { patch } = yield* decodeAs(
          input,
          "getMergeRequestDiff",
          decodeMergeRequestDiffsJson,
          [{ ...change, old_path: change.old_path ?? change.new_path }],
        );
        return {
          patch: truncateLongDiffLines(patch.replace(/\n?$/, "\n"), WITHHELD_FILE_MAX_LINE_LENGTH),
          truncated: false,
          nextCursor: null,
        };
      }
      if (change !== undefined) return yield* fileTooLarge(input, path);
      if (has_more !== true || changes.length === 0) {
        return yield* readError(
          input,
          "getMergeRequestDiff",
          new Error(`GitLab's diff does not include ${path}.`),
        );
      }
    }
    return yield* fileTooLarge(input, path);
  });

  const withheldFileDiff = (input: MergeRequestTarget, path: string) =>
    searchWithheldFile(input, path).pipe(
      Effect.timeoutOrElse({
        duration: WITHHELD_FILE_TIMEOUT,
        orElse: () => Effect.fail(fileTooLarge(input, path)),
      }),
    );

  return GitLabGatewayReads.of({
    getViewerUsername: Effect.fn("GitLabGatewayReads.getViewerUsername")(function* (input) {
      const user = yield* call({
        cwd: input.cwd,
        host: input.host,
        operation: "getViewerUsername",
        tool: "gitlab_get-user",
        args: {},
      });
      const username = yield* decodeAs(input, "getViewerUsername", decodeViewerJson, user);
      return username === null
        ? yield* new GitLabViewerUnavailableError({ command: GATEWAY, cwd: input.cwd })
        : username;
    }),

    listMergeRequests: Effect.fn("GitLabGatewayReads.listMergeRequests")(function* (input) {
      const perPage = Math.min(Math.max(input.limit, 1), PAGE_SIZE);
      const delivered = input.cursor?.delivered ?? 0;
      const skipped = delivered % perPage;
      const answer = yield* call({
        cwd: input.cwd,
        host: input.host,
        operation: "listMergeRequests",
        tool: "gitlab_list-merge-requests",
        args: {
          project_id: input.repository,
          state: input.state === "open" ? "opened" : input.state,
          per_page: perPage,
          page: Math.floor(delivered / perPage) + 1,
        },
      });
      const rows = answer.items.slice(skipped);
      const { items } = yield* decodeAs(
        input,
        "listMergeRequests",
        decodeMergeRequestListJson,
        rows.map(withMergeStatus),
      );
      const truncated = answer.has_more === true;
      // A short page with more after it is still a whole page of offsets, or the next read repeats it.
      const consumed = truncated ? perPage - skipped : rows.length;
      return {
        items: items.filter(
          (item) =>
            matchesInvolvement(item, input) && matchesSearch(item, input.repository, input.query),
        ),
        truncated,
        cursorAdvance: consumed,
        // Without a position to resume from, a page the filters emptied would end the list.
        ...(truncated ? { resumeAfter: `row:${delivered + consumed}` } : {}),
      };
    }),

    supportsGraphqlList: Effect.fn("GitLabGatewayReads.supportsGraphqlList")(() =>
      Effect.succeed(false),
    ),

    getMergeRequestDetail: Effect.fn("GitLabGatewayReads.getMergeRequestDetail")(function* (input) {
      const raw = yield* mergeRequest(input, "getMergeRequestDetail");
      const detail = yield* decodeAs(
        input,
        "getMergeRequestDetail",
        decodeMergeRequestDetailJson,
        withMergeStatus(raw),
      );
      if (input.downstreamChecks === false) return detail;
      return { ...detail, checks: yield* pipelineChecks(input, raw, detail.checks) };
    }),

    readCheckLogs: Effect.fn("GitLabGatewayReads.readCheckLogs")(function* (input) {
      return yield* Effect.forEach(
        input.checks,
        ({ name, url, nativeId }): Effect.Effect<ProviderCheckLog, GitLabPullRequestCliError> => {
          const missing = (detail: string) => ({ name, url, log: null, truncated: false, detail });
          const [, projectId, jobId] = /^([1-9]\d*)\/([1-9]\d*)$/.exec(nativeId ?? "") ?? [];
          if (projectId === undefined || jobId === undefined) {
            return Effect.succeed(missing("This check does not identify a native GitLab job."));
          }
          return call({
            cwd: input.cwd,
            host: input.host,
            operation: "readCheckLogs",
            tool: "gitlab_get-job-trace",
            args: { project_id: projectId, job_id: Number(jobId), tail_lines: input.tailLines },
            timeoutMs: SLOW_READ_TIMEOUT_MS,
          }).pipe(
            Effect.map(({ trace, truncated }) => {
              if (trace === "") return missing("GitLab returned an empty log for this job.");
              const tail = tailLogLines(trace, input.tailLines);
              return {
                name,
                url,
                log: tail.log,
                truncated: tail.truncated || truncated === true,
                detail: null,
              };
            }),
            Effect.catchTags({
              GitLabCliCommandError: (error) => Effect.succeed(missing(error.detail)),
              GitLabCliTimeoutError: (error) => Effect.succeed(missing(error.detail)),
            }),
          );
        },
        { concurrency: CALLS_PER_HOST },
      );
    }),

    getListStates: Effect.fn("GitLabGatewayReads.getListStates")(() => Effect.succeed(new Map())),

    listMergeRequestStats: Effect.fn("GitLabGatewayReads.listMergeRequestStats")(() =>
      Effect.succeed([]),
    ),

    getMergeRequestFileStats: Effect.fn("GitLabGatewayReads.getMergeRequestFileStats")(() =>
      Effect.succeed({ files: [], truncated: true }),
    ),

    getMergeRequestWatchFingerprint: Effect.fn(
      "GitLabGatewayReads.getMergeRequestWatchFingerprint",
    )(function* (input) {
      const operation = "getMergeRequestWatchFingerprint";
      const [detail, notes, pipelines] = yield* Effect.all(
        [
          mergeRequest(input, operation),
          call({
            cwd: input.cwd,
            host: input.host,
            operation,
            tool: "gitlab_get-merge-request-notes",
            args: {
              ...mergeRequestArgs(input),
              per_page: PAGE_SIZE,
              order_by: "updated_at",
              sort: "desc",
              // Approvals are system notes.
              exclude_system: false,
            },
            reference: input.number,
          }),
          call({
            cwd: input.cwd,
            host: input.host,
            operation,
            tool: "gitlab_get-merge-request-pipelines",
            args: mergeRequestArgs(input),
            reference: input.number,
          }),
        ],
        { concurrency: 3 },
      );
      const hash = (value: unknown) =>
        digest.digestHex(Digest.sha1, new TextEncoder().encode(encodeJson(value)));
      return {
        status: yield* hash([
          detail.state,
          detail.draft,
          detail.detailed_merge_status,
          detail.has_conflicts,
          detail.sha,
          detail.head_pipeline,
          pipelines.items.map((pipeline) => [pipeline.id, pipeline.status]),
        ]),
        remarks: yield* hash([
          detail.user_notes_count,
          notes.items.map((note) => [note.id, note.resolved, note.body]),
        ]),
      };
    }),

    listNotes: Effect.fn("GitLabGatewayReads.listNotes")(function* (input) {
      const { items, truncated } = yield* allPages((page) =>
        call({
          cwd: input.cwd,
          host: input.host,
          operation: "listNotes",
          tool: "gitlab_get-merge-request-notes",
          args: {
            ...mergeRequestArgs(input),
            per_page: PAGE_SIZE,
            page,
            order_by: "created_at",
            sort: "asc",
            // Approvals are system notes.
            exclude_system: false,
          },
          reference: input.number,
        }),
      );
      const { comments } = yield* decodeAs(input, "listNotes", decodeNotesJson, items);
      return { comments, truncated };
    }),

    listDiscussions: Effect.fn("GitLabGatewayReads.listDiscussions")(function* (input) {
      const { items, truncated } = yield* allPages((page) =>
        call({
          cwd: input.cwd,
          host: input.host,
          operation: "listDiscussions",
          tool: "gitlab_get-merge-request-discussions",
          args: { ...mergeRequestArgs(input), per_page: PAGE_SIZE, page },
          reference: input.number,
        }),
      );
      const { threads, diffRefsByThreadId, overviewFindingIds } = yield* decodeAs(
        input,
        "listDiscussions",
        decodeDiscussionsJson,
        items.map(withPositionTypes),
      );
      return { threads, diffRefsByThreadId, overviewFindingIds, truncated };
    }),

    listCommits: Effect.fn("GitLabGatewayReads.listCommits")(function* (input) {
      const { items } = yield* call({
        cwd: input.cwd,
        host: input.host,
        operation: "listCommits",
        tool: "gitlab_get-merge-request-commits",
        args: { ...mergeRequestArgs(input), per_page: PAGE_SIZE },
        reference: input.number,
      });
      return yield* decodeAs(
        input,
        "listCommits",
        decodeCommitsJson,
        // The authoring time is the only one the gateway reports.
        items.map((commit) => ({ ...commit, committed_date: commit.authored_date })),
      );
    }),

    getMergeRequestDiff: Effect.fn("GitLabGatewayReads.getMergeRequestDiff")(function* (input) {
      if (input.commit !== undefined) {
        return yield* isCommitSha(input.commit)
          ? readError(
              input,
              "getMergeRequestDiff",
              new Error("The gateway has no tool that reads one commit's diff."),
            )
          : new GitLabDiffCommitError({ command: "glab", cwd: input.cwd });
      }
      if (input.path !== undefined) return yield* withheldFileDiff(input, input.path);
      const cursor = input.cursor ?? "1";
      if (!/^[1-9]\d{0,6}$/.test(cursor)) {
        return yield* new GitLabDiffCursorError({ command: "glab", cwd: input.cwd });
      }
      const page = Number(cursor);
      const answer = yield* diffPage(input, page, {
        raw: false,
        maxOutputBytes: DIFF_MAX_OUTPUT_BYTES,
      });
      const { patch, truncated } = yield* decodeAs(
        input,
        "getMergeRequestDiff",
        decodeMergeRequestDiffsJson,
        answer.changes.map(toDiffEntry),
      );
      return {
        // Terminate slices so a hunkless header cannot run into the next slice.
        patch: patch.length === 0 ? patch : patch.replace(/\n?$/, "\n"),
        truncated: truncated || answer.overflow === true,
        nextCursor: answer.has_more === true ? String(page + 1) : null,
        ...(page === 1 ? { withheldFilesReadable: true } : {}),
      };
    }),

    getMergeRequestDiffFileContents: Effect.fn(
      "GitLabGatewayReads.getMergeRequestDiffFileContents",
    )(function* (input) {
      const operation = "getMergeRequestDiffFileContents";
      if (input.commit !== undefined) {
        return yield* isCommitSha(input.commit)
          ? readError(
              input,
              operation,
              new Error("The gateway has no tool that names a commit's parent."),
            )
          : new GitLabDiffCommitError({ command: "glab", cwd: input.cwd });
      }
      const refs = yield* decodeAs(
        input,
        operation,
        decodeDiffRefsJson,
        yield* mergeRequest(input, operation),
      );
      if (refs === null) {
        return yield* new GitLabDiffRefsUnavailableError({
          command: "glab",
          cwd: input.cwd,
          number: input.number,
        });
      }
      const readFile = Effect.fnUntraced(function* (ref: string, path: string) {
        const file = yield* call({
          cwd: input.cwd,
          host: input.host,
          operation,
          tool: "gitlab_get-file-contents",
          args: {
            project_id: input.repository,
            file_path: path,
            ref,
            max_length: FILE_MAX_BYTES,
          },
          timeoutMs: SLOW_READ_TIMEOUT_MS,
        });
        const unavailable = (reason: "oversized" | "binary") =>
          new GitLabDiffFileContentsUnavailableError({
            command: "glab",
            cwd: input.cwd,
            path,
            reason,
          });
        if (file.truncated === true || file.size > FILE_MAX_BYTES) {
          return yield* unavailable("oversized");
        }
        // The gateway decodes invalid UTF-8 to U+FFFD, which a text file may also contain; only
        // the replaced bytes change the length.
        const replaced =
          file.content.includes("\uFFFD") &&
          new TextEncoder().encode(file.content).length !== file.size;
        return file.content.includes("\0") || replaced
          ? yield* unavailable("binary")
          : file.content;
      });
      const [oldContents, newContents] = yield* Effect.all(
        [
          input.changeType === "new" ? Effect.succeed("") : readFile(refs.baseSha, input.oldPath),
          input.changeType === "deleted"
            ? Effect.succeed("")
            : readFile(refs.headSha, input.newPath),
        ],
        { concurrency: 2 },
      );
      return { oldContents, newContents };
    }),

    getFileRevisions: Effect.fn("GitLabGatewayReads.getFileRevisions")(() =>
      Effect.succeed(new Map()),
    ),
  });
});

export const layer = Layer.effect(GitLabGatewayReads, make);
