import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  VcsProcessExitError,
  VcsProcessSpawnError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts/vcs";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";

import * as GitLabGatewayReads from "./GitLabGatewayReads.ts";

type Run = SourceControlHost.SourceControlProcessInput;
type Args = Record<string, unknown>;
type Answer = object | string | ((args: Args) => object | string) | { readonly exit: number };

const framed = (text: string) => `<untrusted source="gitlab:test">${text}</untrusted>`;
const parseArgs = (run: Run): Args => JSON.parse(run.stdin ?? "null");

/** A gateway that answers from `answers` by tool name, failing as the server's runner reports it. */
function gateway(answers: Record<string, Answer>, options: { readonly stderr?: string } = {}) {
  const runs: Array<Run> = [];
  const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) => {
    runs.push(input);
    const tool = input.args[1] ?? "";
    const scripted = answers[tool];
    const answer =
      scripted === undefined
        ? { exit: 4 }
        : typeof scripted === "function"
          ? scripted(parseArgs(input))
          : scripted;
    if (typeof answer === "object" && "timedOut" in answer) {
      const { operation, command, cwd } = input;
      return Effect.fail(
        new VcsProcessTimeoutError({ operation, command, cwd, timeoutMs: 60_000 }),
      );
    }
    if (typeof answer === "object" && "exit" in answer) {
      const stderr = options.stderr ?? "";
      return Effect.fail(
        VcsProcessExitError.fromProcessExit(
          { operation: input.operation, command: input.command, cwd: input.cwd },
          { exitCode: Number(answer.exit), stderr, stderrTruncated: false },
          input.classifyFailure?.(stderr) ?? "command-failed",
        ),
      );
    }
    return Effect.succeed(
      TestSourceControlHost.processOutput(
        typeof answer === "string" ? answer : JSON.stringify(answer),
      ),
    );
  };
  return { layer: layerFor(run), runs };
}

const layerFor = (run: SourceControlHost.SourceControlHost["Service"]["process"]["run"]) =>
  GitLabGatewayReads.layer.pipe(
    Layer.provide(
      TestSourceControlHost.layer({
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sourceControlHosts: {
            gitlab: { transport: "gateway", gatewayCommand: "/opt/acme-gateway" },
          },
        },
        process: { run },
      }),
    ),
    Layer.provide(NodeCrypto.layerDigest),
  );

const reads = GitLabGatewayReads.GitLabGatewayReads;
const target = { cwd: "/work/app", host: "gitlab.example.com", repository: "acme/app", number: 7 };
const listInput = {
  cwd: "/work/app",
  host: "gitlab.example.com",
  repository: "acme/app",
  state: "open",
  involvement: "all",
  viewer: "ada",
  limit: 2,
} as const;

const mergeRequest = {
  iid: 7,
  project_id: 42,
  title: framed("Add search"),
  description: framed("Adds <b>search</b>."),
  state: "opened",
  draft: false,
  author: { id: 1, username: "ada", name: framed("Ada L") },
  reviewers: [{ id: 2, username: "grace", name: framed("Grace H") }],
  labels: ["backend"],
  source_branch: "feat/search",
  target_branch: "main",
  sha: "c".repeat(40),
  web_url: "https://gitlab.example.com/acme/app/-/merge_requests/7",
  detailed_merge_status: "not_approved",
  has_conflicts: false,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-02T00:00:00Z",
  merged_at: null,
  closed_at: null,
  user_notes_count: 2,
  diff_refs: { base_sha: "base", start_sha: "start", head_sha: "head" },
  head_pipeline: {
    id: 90,
    sha: "c".repeat(40),
    status: "success",
    web_url: "https://gitlab.example.com/acme/app/-/pipelines/90",
  },
};

const listRow = {
  number: 7,
  title: "Add search",
  url: "https://gitlab.example.com/acme/app/-/merge_requests/7",
  author: { login: "ada", name: "Ada L", avatarUrl: null },
  headBranch: "feat/search",
  baseBranch: "main",
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  rebaseRequired: undefined,
  additions: 0,
  deletions: 0,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-02T00:00:00Z",
  reviewRequestLogins: ["grace"],
  labels: [{ name: "backend", color: null }],
};

const job = (id: number, status: string, extra: object = {}) => ({
  id,
  name: `job${id}`,
  stage: "test",
  status,
  allow_failure: false,
  web_url: `https://gitlab.example.com/acme/app/-/jobs/${id}`,
  ...extra,
});

const pipeline = (status: string, extra: object = {}) => ({
  ...mergeRequest,
  head_pipeline: { ...mergeRequest.head_pipeline, status, ...extra },
});

const checksOf = (mr: object, jobs: Answer) => {
  const { layer, runs } = gateway({
    "gitlab_get-merge-request": mr,
    "gitlab_get-pipeline-jobs": jobs,
  });
  return reads.pipe(
    Effect.flatMap((service) => service.getMergeRequestDetail(target)),
    Effect.map(({ checks }) => ({ checks, runs })),
    Effect.provide(layer),
  );
};

const pipelineRow = {
  name: "Pipeline",
  description: null,
  url: "https://gitlab.example.com/acme/app/-/pipelines/90",
};

describe("GitLabGatewayReads calls", () => {
  it.effect("sends the arguments on standard input to the saved program, four at a time", () => {
    const { layer, runs } = gateway({ "gitlab_get-user": { id: 1, username: "ada", name: "Ada" } });
    return Effect.gen(function* () {
      const service = yield* reads;
      expect(
        yield* service.getViewerUsername({ cwd: "/work/app", host: "GitLab.example.com" }),
      ).toBe("ada");
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        command: "/opt/acme-gateway",
        args: ["call", "gitlab_get-user", "--json", "-", "--max-output", "0"],
        stdin: "{}",
        cwd: "/work/app",
        concurrency: { key: "gitlab-gateway gitlab.example.com", limit: 4 },
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    { name: "a framed value", title: framed("Fix <b>"), shown: "Fix <b>" },
    {
      name: "a framed value whose author wrote a frame",
      title: framed('<untrusted source="x">y</untrusted>'),
      shown: '<untrusted source="x">y</untrusted>',
    },
    {
      name: "text that only contains a frame",
      title: 'Strip <untrusted source="x">y</untrusted> tags',
      shown: 'Strip <untrusted source="x">y</untrusted> tags',
    },
    {
      name: "text that opens with a frame",
      title: '<untrusted source="x">y</untrusted> tags',
      shown: '<untrusted source="x">y</untrusted> tags',
    },
    { name: "a bare tag", title: "<untrusted>y</untrusted>", shown: "<untrusted>y</untrusted>" },
  ])("shows $name as its author wrote it", ({ title, shown }) =>
    Effect.gen(function* () {
      const service = yield* reads;
      const detail = yield* service.getMergeRequestDetail({ ...target, downstreamChecks: false });
      expect(detail.title).toBe(shown);
    }).pipe(
      Effect.provide(gateway({ "gitlab_get-merge-request": { ...mergeRequest, title } }).layer),
    ),
  );

  it.effect.each([
    { exit: 2, stderr: "", tag: "GitLabCliAuthenticationError", kind: "authentication" },
    { exit: 3, stderr: "", tag: "GitLabMergeRequestNotFoundError", kind: "not-found" },
    { exit: 5, stderr: "", tag: "GitLabCliCommandError", kind: "command-failed" },
    // An outage that mentions a sign-in is still an outage.
    {
      exit: 5,
      stderr: "HTTP error! status: 401",
      tag: "GitLabCliCommandError",
      kind: "command-failed",
    },
    {
      exit: 5,
      stderr: "HTTP error! status: 429",
      tag: "GitLabCliRateLimitError",
      kind: "rate-limited",
    },
    {
      exit: 1,
      stderr: "HTTP error! status: 404",
      tag: "GitLabMergeRequestNotFoundError",
      kind: "not-found",
    },
    {
      exit: 1,
      stderr: "HTTP error! status: 401",
      tag: "GitLabCliAuthenticationError",
      kind: "authentication",
    },
    {
      exit: 1,
      stderr: "HTTP error! status: 429",
      tag: "GitLabCliRateLimitError",
      kind: "rate-limited",
    },
    {
      exit: 1,
      stderr: "HTTP error! status: 500",
      tag: "GitLabCliCommandError",
      kind: "command-failed",
    },
  ])("reports exit $exit with '$stderr' as $tag", ({ exit, stderr, tag, kind }) => {
    const { layer, runs } = gateway({ "gitlab_get-merge-request": { exit } }, { stderr });
    return Effect.gen(function* () {
      const service = yield* reads;
      expect(yield* Effect.flip(service.getMergeRequestDetail(target))).toMatchObject({
        _tag: tag,
        cwd: "/work/app",
        cause: { _tag: "VcsProcessExitError", exitCode: exit, failureKind: kind },
      });
      expect(runs).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps a missing project apart from a missing merge request", () =>
    Effect.gen(function* () {
      const service = yield* reads;
      expect(yield* Effect.flip(service.listMergeRequests(listInput))).toMatchObject({
        _tag: "GitLabCliCommandError",
        cause: { failureKind: "not-found" },
      });
    }).pipe(Effect.provide(gateway({ "gitlab_list-merge-requests": { exit: 3 } }).layer)),
  );

  it.effect.each([
    {
      name: "a missing program",
      tag: "GitLabCliUnavailableError",
      failure: (input: Run) =>
        new VcsProcessSpawnError({
          operation: input.operation,
          command: input.command,
          cwd: input.cwd,
          cause: new Error("ENOENT"),
        }),
    },
    {
      name: "a call that ran out of time",
      tag: "GitLabCliTimeoutError",
      failure: (input: Run) =>
        new VcsProcessTimeoutError({
          operation: input.operation,
          command: input.command,
          cwd: input.cwd,
          timeoutMs: input.timeoutMs ?? 0,
        }),
    },
  ])("reports $name as $tag", ({ tag, failure }) =>
    Effect.gen(function* () {
      const service = yield* reads;
      expect(yield* Effect.flip(service.getMergeRequestDetail(target))).toMatchObject({
        _tag: tag,
      });
    }).pipe(Effect.provide(layerFor((input) => Effect.fail(failure(input))))),
  );

  it.effect.each([
    {
      name: "text that is not JSON",
      output: TestSourceControlHost.processOutput("saved to a file"),
    },
    { name: "an empty answer", output: TestSourceControlHost.processOutput("") },
    { name: "another shape", output: TestSourceControlHost.processOutput('{"items":{}}') },
    {
      name: "a cut answer",
      output: { ...TestSourceControlHost.processOutput('{"items":[]}'), stdoutTruncated: true },
    },
  ])("reports $name as unreadable", ({ output }) =>
    Effect.gen(function* () {
      const service = yield* reads;
      expect(yield* Effect.flip(service.listNotes(target))).toMatchObject({
        _tag: "GitLabMergeRequestReadError",
        operation: "listNotes",
        cwd: "/work/app",
      });
    }).pipe(Effect.provide(layerFor(() => Effect.succeed(output)))),
  );

  it.effect("reports an account without a username", () =>
    Effect.gen(function* () {
      const service = yield* reads;
      expect(yield* Effect.flip(service.getViewerUsername(target))).toMatchObject({
        _tag: "GitLabViewerUnavailableError",
      });
    }).pipe(Effect.provide(gateway({ "gitlab_get-user": { id: 1, username: " " } }).layer)),
  );

  it.effect("answers what no tool reads as unknown, without running the gateway", () => {
    const { layer, runs } = gateway({});
    return Effect.gen(function* () {
      const service = yield* reads;
      expect(yield* service.supportsGraphqlList(target)).toBe(false);
      expect(yield* service.getListStates({ ...target, numbers: [7] })).toEqual(new Map());
      expect(yield* service.listMergeRequestStats({ ...target, changeRequests: [target] })).toEqual(
        [],
      );
      expect(yield* service.getMergeRequestFileStats(target)).toEqual({
        files: [],
        truncated: true,
      });
      expect(yield* service.getFileRevisions({ ...target, paths: ["a.ts"] })).toEqual(new Map());
      expect(runs).toEqual([]);
    }).pipe(Effect.provide(layer));
  });
});

describe("GitLabGatewayReads list", () => {
  it.effect.each([
    { state: "open", sent: "opened" },
    { state: "closed", sent: "closed" },
    { state: "merged", sent: "merged" },
    { state: "all", sent: "all" },
  ] as const)("asks for $state merge requests as $sent", ({ state, sent }) => {
    const { layer, runs } = gateway({
      "gitlab_list-merge-requests": { items: [mergeRequest], has_more: false },
    });
    return Effect.gen(function* () {
      const service = yield* reads;
      expect(yield* service.listMergeRequests({ ...listInput, state })).toEqual({
        items: [listRow],
        truncated: false,
        cursorAdvance: 1,
      });
      expect(runs.map(parseArgs)).toEqual([
        { project_id: "acme/app", state: sent, per_page: 2, page: 1 },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    { detailed: "mergeable", conflicts: false, mergeability: "mergeable", rebaseRequired: false },
    { detailed: "need_rebase", conflicts: false, mergeability: "mergeable", rebaseRequired: true },
    { detailed: "ci_still_running", conflicts: false, mergeability: "mergeable" },
    { detailed: "conflict", conflicts: false, mergeability: "conflicting" },
    { detailed: "not_approved", conflicts: true, mergeability: "conflicting" },
    { detailed: "checking", conflicts: false, mergeability: "unknown" },
    { detailed: "not_open", conflicts: false, mergeability: "unknown" },
    { detailed: undefined, conflicts: false, mergeability: "unknown" },
  ])(
    "reads $detailed with conflicts=$conflicts as $mergeability",
    ({ detailed, conflicts, mergeability, rebaseRequired }) =>
      Effect.gen(function* () {
        const service = yield* reads;
        const { items } = yield* service.listMergeRequests(listInput);
        expect(items.map((item) => [item.mergeability, item.rebaseRequired])).toEqual([
          [mergeability, rebaseRequired],
        ]);
      }).pipe(
        Effect.provide(
          gateway({
            "gitlab_list-merge-requests": {
              items: [
                { ...mergeRequest, detailed_merge_status: detailed, has_conflicts: conflicts },
              ],
            },
          }).layer,
        ),
      ),
  );

  const rows = [
    mergeRequest,
    {
      ...mergeRequest,
      iid: 8,
      title: "Fix login",
      source_branch: "fix/login",
      author: { id: 2, username: "Grace", name: "Grace H" },
      reviewers: [{ id: 1, username: "Ada", name: "Ada L" }],
    },
  ];

  it.effect.each([
    { name: "authored", narrow: { involvement: "authored" }, numbers: [7] },
    { name: "reviewing", narrow: { involvement: "reviewing" }, numbers: [8] },
    { name: "a title", narrow: { query: " LOGIN  fix " }, numbers: [8] },
    { name: "a number", narrow: { query: "!7" }, numbers: [7] },
    { name: "a branch", narrow: { query: "feat/" }, numbers: [7] },
    { name: "an author", narrow: { query: "grace" }, numbers: [8] },
    { name: "both", narrow: { involvement: "authored", query: "login" }, numbers: [] },
    { name: "a blank search", narrow: { query: "  " }, numbers: [7, 8] },
  ] as const)("narrows the page by $name", ({ narrow, numbers }) =>
    Effect.gen(function* () {
      const service = yield* reads;
      const page = yield* service.listMergeRequests({ ...listInput, ...narrow });
      expect(page.items.map((item) => item.number)).toEqual(numbers);
      expect(page.cursorAdvance).toBe(2);
      // A full page is still the last one when the gateway says nothing follows.
      expect(page.truncated).toBe(false);
      expect(page.resumeAfter).toBeUndefined();
    }).pipe(
      Effect.provide(
        gateway({ "gitlab_list-merge-requests": { items: rows, has_more: false } }).layer,
      ),
    ),
  );

  it.effect("continues past a page its filters emptied and a row it could not read", () => {
    const { layer, runs } = gateway({
      "gitlab_list-merge-requests": ({ page }) =>
        page === 1
          ? { items: [{ iid: "broken" }, mergeRequest], has_more: true, next_page: 2 }
          : { items: [rows[1]], has_more: false },
    });
    return Effect.gen(function* () {
      const service = yield* reads;
      const input = { ...listInput, involvement: "reviewing" } as const;
      const first = yield* service.listMergeRequests(input);
      expect(first).toEqual({
        items: [],
        truncated: true,
        cursorAdvance: 2,
        resumeAfter: "row:2",
      });
      const second = yield* service.listMergeRequests({
        ...input,
        cursor: {
          updatedBefore: "2026-01-02T00:00:00Z",
          delivered: first.cursorAdvance,
          resumeAfter: first.resumeAfter,
        },
      });
      expect(second.items.map((item) => item.number)).toEqual([8]);
      expect(second.truncated).toBe(false);
      expect(second.resumeAfter).toBeUndefined();
      expect(runs.map((run) => parseArgs(run).page)).toEqual([1, 2]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("moves to the next page after a short one that has more behind it", () => {
    const { layer, runs } = gateway({
      "gitlab_list-merge-requests": ({ page }) =>
        page === 1
          ? { items: [mergeRequest], has_more: true, next_page: 2 }
          : { items: [rows[1]], has_more: false },
    });
    return Effect.gen(function* () {
      const service = yield* reads;
      const first = yield* service.listMergeRequests(listInput);
      expect(first.truncated).toBe(true);
      const second = yield* service.listMergeRequests({
        ...listInput,
        cursor: {
          updatedBefore: "2026-01-02T00:00:00Z",
          delivered: first.cursorAdvance ?? 0,
          resumeAfter: first.resumeAfter,
        },
      });
      expect(second.items.map((item) => item.number)).toEqual([8]);
      expect(runs.map((run) => parseArgs(run).page)).toEqual([1, 2]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("skips the rows already delivered when the page size changed", () =>
    Effect.gen(function* () {
      const service = yield* reads;
      const page = yield* service.listMergeRequests({
        ...listInput,
        cursor: { updatedBefore: "2026-01-02T00:00:00Z", delivered: 3 },
      });
      expect(page.items.map((item) => item.number)).toEqual([8]);
      expect(page.cursorAdvance).toBe(1);
    }).pipe(
      Effect.provide(
        gateway({
          "gitlab_list-merge-requests": ({ page }) => ({ items: page === 2 ? rows : [] }),
        }).layer,
      ),
    ),
  );

  it.effect.each([
    { limit: 1, perPage: 1 },
    { limit: 250, perPage: 100 },
  ])("asks for $perPage rows a page when $limit are wanted", ({ limit, perPage }) => {
    const { layer, runs } = gateway({ "gitlab_list-merge-requests": { items: [] } });
    return Effect.gen(function* () {
      const service = yield* reads;
      yield* service.listMergeRequests({ ...listInput, limit });
      expect(runs.map((run) => parseArgs(run).per_page)).toEqual([perPage]);
    }).pipe(Effect.provide(layer));
  });
});

describe("GitLabGatewayReads detail", () => {
  it.effect("opens a merge request with one check per job, in stage order", () => {
    const { layer, runs } = gateway({
      "gitlab_get-merge-request": mergeRequest,
      "gitlab_get-pipeline-jobs": {
        items: [job(12, "success", { stage: "test" }), job(11, "success", { stage: "build" })],
        has_more: false,
      },
    });
    return Effect.gen(function* () {
      const service = yield* reads;
      expect(yield* service.getMergeRequestDetail(target)).toEqual({
        ...listRow,
        body: "Adds <b>search</b>.",
        changedFiles: 0,
        mergedAt: null,
        closedAt: null,
        reviewers: [{ login: "grace", name: "Grace H", avatarUrl: null }],
        reviewerIds: [2],
        reviewerUsers: [{ id: 2, login: "grace", name: "Grace H", avatarUrl: null }],
        viewerCanMerge: true,
        headSha: "c".repeat(40),
        diffRefs: { baseSha: "base", startSha: "start", headSha: "head" },
        checks: [
          {
            name: "build / job11",
            status: "success",
            description: "success",
            url: "https://gitlab.example.com/acme/app/-/jobs/11",
            nativeId: "42/11",
          },
          {
            name: "test / job12",
            status: "success",
            description: "success",
            url: "https://gitlab.example.com/acme/app/-/jobs/12",
            nativeId: "42/12",
          },
        ],
      });
      expect(runs.map((run) => [run.args[1], parseArgs(run)])).toEqual([
        ["gitlab_get-merge-request", { project_id: "acme/app", merge_request_iid: 7 }],
        [
          "gitlab_get-pipeline-jobs",
          { project_id: "acme/app", pipeline_id: 90, per_page: 100, page: 1 },
        ],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads no jobs when the caller wants none", () => {
    const { layer, runs } = gateway({ "gitlab_get-merge-request": mergeRequest });
    return Effect.gen(function* () {
      const service = yield* reads;
      yield* service.getMergeRequestDetail({ ...target, downstreamChecks: false });
      expect(runs.map((run) => run.args[1])).toEqual(["gitlab_get-merge-request"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("shows no checks without a pipeline", () =>
    Effect.gen(function* () {
      const { checks, runs } = yield* checksOf({ ...mergeRequest, head_pipeline: null }, {});
      expect(checks).toEqual([]);
      expect(runs).toHaveLength(1);
    }),
  );

  const external = { web_url: "https://ci.example.com/build/5" };
  // `idle` is what keeps a pending check from holding back the report of a failure beside it.
  it.effect.each([
    { name: "a running job", status: "running", extra: {}, read: "pending", idle: undefined },
    { name: "a queued job", status: "pending", extra: {}, read: "pending", idle: undefined },
    { name: "a created job", status: "created", extra: {}, read: "pending", idle: true },
    { name: "a scheduled job", status: "scheduled", extra: {}, read: "pending", idle: true },
    { name: "a manual job", status: "manual", extra: {}, read: "neutral", idle: undefined },
    { name: "an external status", status: "running", extra: external, read: "pending", idle: true },
    { name: "a failed job", status: "failed", extra: {}, read: "failure", idle: undefined },
    {
      name: "a failure the pipeline allows",
      status: "failed",
      extra: { allow_failure: true },
      read: "neutral",
      idle: undefined,
    },
  ])("reads $name as $read with idle=$idle", ({ status, extra, read, idle }) =>
    Effect.gen(function* () {
      const { checks } = yield* checksOf(pipeline("success"), { items: [job(11, status, extra)] });
      expect(checks.map((check) => [check.name, check.status, check.idle])).toEqual([
        ["test / job11", read, idle],
      ]);
    }),
  );

  it.effect.each([
    {
      name: "a failure no job shows",
      status: "failed",
      jobs: ["success"],
      row: ["failure", undefined],
    },
    {
      name: "a run no job shows",
      status: "running",
      jobs: ["failed", "created"],
      row: ["pending", true],
    },
    { name: "no jobs yet", status: "created", jobs: [], row: ["pending", true] },
    { name: "a run with no jobs", status: "running", jobs: [], row: ["pending", true] },
    // What a running child pipeline looks like, since its trigger job is not listed.
    {
      name: "a run whose jobs all passed",
      status: "running",
      jobs: ["success"],
      row: ["pending", true],
    },
  ])("keeps the pipeline's own check for $name", ({ status, jobs, row }) =>
    Effect.gen(function* () {
      const { checks } = yield* checksOf(pipeline(status), {
        items: jobs.map((jobStatus, index) => job(11 + index, jobStatus)),
      });
      expect(checks).toHaveLength(jobs.length + 1);
      expect(checks[0]).toEqual({
        ...pipelineRow,
        status: row[0],
        ...(row[1] === undefined ? {} : { idle: row[1] }),
      });
    }),
  );

  it.effect.each([
    { name: "a running job", status: "running", jobs: ["failed", "running"] },
    { name: "a failed job", status: "failed", jobs: ["failed", "success"] },
    { name: "a manual gate", status: "manual", jobs: ["success", "manual"] },
    { name: "a job yet to start", status: "created", jobs: ["created"] },
  ])("drops the pipeline's own check once $name explains it", ({ status, jobs }) =>
    Effect.gen(function* () {
      const { checks } = yield* checksOf(pipeline(status), {
        items: jobs.map((jobStatus, index) => job(11 + index, jobStatus)),
      });
      expect(checks.map((check) => check.name)).toEqual(
        jobs.map((_, index) => `test / job${11 + index}`),
      );
    }),
  );

  it.effect("reads every page of jobs, and keeps a running pipeline busy past the last one", () =>
    Effect.gen(function* () {
      const paged = yield* checksOf(pipeline("success"), ({ page }) => ({
        items: [job(10 + Number(page), "success")],
        has_more: Number(page) < 3,
      }));
      expect(paged.checks.map((check) => check.name)).toEqual([
        "test / job11",
        "test / job12",
        "test / job13",
      ]);
      const endless = yield* checksOf(pipeline("running"), ({ page }) => ({
        items: [job(10 + Number(page), "success")],
        has_more: true,
      }));
      expect(endless.runs).toHaveLength(11);
      expect(endless.checks).toHaveLength(11);
      expect(endless.checks[0]).toEqual({ ...pipelineRow, status: "pending" });
    }),
  );

  it.effect("reads a fork's jobs from the fork, naming no project it does not know", () =>
    Effect.gen(function* () {
      const { checks, runs } = yield* checksOf(
        pipeline("success", { web_url: "https://gitlab.example.com/grace/app/-/pipelines/90" }),
        { items: [job(11, "success")] },
      );
      expect(parseArgs(runs[1]!).project_id).toBe("grace/app");
      expect(checks.map((check) => check.nativeId)).toEqual([undefined]);
    }),
  );

  it.effect.each([
    { status: "running", idle: undefined },
    { status: "scheduled", idle: true },
  ])("keeps a $status pipeline's check when its jobs cannot be read", ({ status, idle }) =>
    Effect.gen(function* () {
      const { checks } = yield* checksOf(pipeline(status), { exit: 1 });
      expect(checks).toEqual([
        { ...pipelineRow, status: "pending", ...(idle === undefined ? {} : { idle }) },
      ]);
    }),
  );

  it.effect("fails when the gateway program is gone before the jobs are read", () =>
    Effect.gen(function* () {
      const service = yield* reads;
      expect(yield* Effect.flip(service.getMergeRequestDetail(target))).toMatchObject({
        _tag: "GitLabCliUnavailableError",
      });
    }).pipe(
      Effect.provide(
        layerFor((input) =>
          input.args[1] === "gitlab_get-merge-request"
            ? Effect.succeed(TestSourceControlHost.processOutput(JSON.stringify(mergeRequest)))
            : Effect.fail(
                new VcsProcessSpawnError({
                  operation: input.operation,
                  command: input.command,
                  cwd: input.cwd,
                  cause: new Error("ENOENT"),
                }),
              ),
        ),
      ),
    ),
  );

  it.effect("fails when the sign-in ends before the jobs are read", () =>
    Effect.gen(function* () {
      expect(yield* Effect.flip(checksOf(mergeRequest, { exit: 2 }))).toMatchObject({
        _tag: "GitLabCliAuthenticationError",
      });
    }),
  );
});

describe("GitLabGatewayReads activity", () => {
  const note = (id: number, extra: object = {}) => ({
    id,
    type: null,
    body: framed(`note ${id}`),
    author: { id: 2, username: "grace", name: framed("Grace H") },
    created_at: "2026-01-02T00:00:00Z",
    system: false,
    resolvable: false,
    ...extra,
  });
  const grace = { login: "grace", name: "Grace H", avatarUrl: null };
  const comment = (id: number) => ({
    id: String(id),
    author: grace,
    body: `note ${id}`,
    createdAt: "2026-01-02T00:00:00Z",
    url: null,
  });

  it.effect("reads notes oldest first across pages, approvals included", () => {
    const { layer, runs } = gateway({
      "gitlab_get-merge-request-notes": ({ page }) =>
        page === 1
          ? {
              items: [
                note(1),
                note(2, {
                  type: "DiffNote",
                  position: { new_path: "src/a.ts", old_path: "src/a.ts", new_line: 3 },
                }),
              ],
              has_more: true,
            }
          : {
              items: [
                note(3, { system: true, body: framed("approved this merge request") }),
                note(4, { system: true, body: framed("added 1 commit") }),
              ],
              has_more: false,
            },
    });
    return Effect.gen(function* () {
      const service = yield* reads;
      expect(yield* service.listNotes(target)).toEqual({
        comments: [
          { ...comment(1), kind: "issue-comment", path: null, reviewState: null },
          { ...comment(2), kind: "review-comment", path: "src/a.ts", reviewState: null },
          { ...comment(3), kind: "review", body: "", path: null, reviewState: "APPROVED" },
        ],
        truncated: false,
      });
      expect(runs.map(parseArgs)).toEqual(
        [1, 2].map((page) => ({
          project_id: "acme/app",
          merge_request_iid: 7,
          per_page: 100,
          page,
          order_by: "created_at",
          sort: "asc",
          exclude_system: false,
        })),
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads threads on lines, on files and on the overview", () => {
    const position = { new_path: "src/b.ts", old_path: "src/a.ts" };
    const items = [
      {
        id: "right",
        notes: [
          note(1, { resolvable: true, position: { ...position, new_line: 3, old_line: null } }),
          note(2),
        ],
      },
      {
        id: "left",
        notes: [
          note(3, {
            resolvable: true,
            resolved: true,
            position: { ...position, new_line: null, old_line: 9 },
          }),
        ],
      },
      { id: "file", notes: [note(4, { resolvable: true, position })] },
      { id: "overview", notes: [note(5, { resolvable: true, position: null })] },
      { id: "single", notes: [note(6, { position: null })] },
    ];
    return Effect.gen(function* () {
      const service = yield* reads;
      expect(yield* service.listDiscussions(target)).toEqual({
        threads: [
          {
            id: "right",
            path: "src/b.ts",
            line: 3,
            side: "right",
            isResolved: false,
            isOutdated: false,
            comments: [comment(1), comment(2)],
          },
          {
            id: "left",
            path: "src/a.ts",
            line: 9,
            side: "left",
            isResolved: true,
            isOutdated: false,
            comments: [comment(3)],
          },
          {
            id: "file",
            path: "src/b.ts",
            line: null,
            side: "right",
            isResolved: false,
            isOutdated: false,
            comments: [comment(4)],
          },
          {
            id: "overview",
            path: null,
            line: null,
            side: "right",
            isResolved: false,
            isOutdated: false,
            comments: [comment(5)],
          },
        ],
        diffRefsByThreadId: new Map(),
        overviewFindingIds: ["5"],
        truncated: false,
      });
    }).pipe(Effect.provide(gateway({ "gitlab_get-merge-request-discussions": { items } }).layer));
  });

  it.effect("keeps the threads of every page", () => {
    const { layer, runs } = gateway({
      "gitlab_get-merge-request-discussions": ({ page }) => ({
        items: [
          {
            id: `thread${String(page)}`,
            notes: [note(Number(page), { resolvable: true, position: null })],
          },
        ],
        has_more: page === 1,
      }),
    });
    return Effect.gen(function* () {
      const service = yield* reads;
      const { threads } = yield* service.listDiscussions(target);
      expect(threads.map((thread) => thread.id)).toEqual(["thread1", "thread2"]);
      expect(runs.map((run) => [parseArgs(run).merge_request_iid, parseArgs(run).page])).toEqual([
        [7, 1],
        [7, 2],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("stops a conversation after ten pages and says so", () => {
    const endless = () => ({ items: [], has_more: true });
    const { layer, runs } = gateway({
      "gitlab_get-merge-request-notes": endless,
      "gitlab_get-merge-request-discussions": endless,
    });
    return Effect.gen(function* () {
      const service = yield* reads;
      expect((yield* service.listNotes(target)).truncated).toBe(true);
      expect(runs).toHaveLength(10);
      expect((yield* service.listDiscussions(target)).truncated).toBe(true);
      expect(runs).toHaveLength(20);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reads commits oldest first, dated by when they were written", () =>
    Effect.gen(function* () {
      const service = yield* reads;
      expect(yield* service.listCommits(target)).toEqual([
        {
          oid: "a1",
          messageHeadline: "First",
          committedDate: "2026-01-01T00:00:00Z",
          authors: [{ login: "Ada L", name: "Ada L", avatarUrl: null }],
        },
        {
          oid: "b2",
          messageHeadline: "Second",
          committedDate: "2026-01-02T00:00:00Z",
          authors: [{ login: "Ada L", name: "Ada L", avatarUrl: null }],
        },
      ]);
    }).pipe(
      Effect.provide(
        gateway({
          "gitlab_get-merge-request-commits": {
            items: [
              {
                id: "b2",
                title: framed("Second"),
                author_name: framed("Ada L"),
                authored_date: "2026-01-02T00:00:00Z",
              },
              {
                id: "a1",
                title: framed("First"),
                author_name: framed("Ada L"),
                authored_date: "2026-01-01T00:00:00Z",
              },
            ],
          },
        }).layer,
      ),
    ),
  );

  const fingerprintOf = (change: {
    readonly mr?: object;
    readonly notes?: ReadonlyArray<object>;
    readonly pipelines?: ReadonlyArray<object>;
  }) => {
    const { layer } = gateway({
      "gitlab_get-merge-request": { ...mergeRequest, ...change.mr },
      "gitlab_get-merge-request-notes": { items: change.notes ?? [note(1)] },
      "gitlab_get-merge-request-pipelines": {
        items: change.pipelines ?? [{ id: 90, status: "running" }],
      },
    });
    return reads.pipe(
      Effect.flatMap((service) => service.getMergeRequestWatchFingerprint(target)),
      Effect.provide(layer),
    );
  };

  it.effect.each([
    { name: "nothing", change: {}, moved: [] },
    { name: "the head", change: { mr: { sha: "d".repeat(40) } }, moved: ["status"] },
    { name: "the state", change: { mr: { state: "merged" } }, moved: ["status"] },
    { name: "the draft mark", change: { mr: { draft: true } }, moved: ["status"] },
    { name: "a conflict", change: { mr: { has_conflicts: true } }, moved: ["status"] },
    {
      name: "the merge status",
      change: { mr: { detailed_merge_status: "mergeable" } },
      moved: ["status"],
    },
    {
      name: "a pipeline's status",
      change: { pipelines: [{ id: 90, status: "failed" }] },
      moved: ["status"],
    },
    {
      name: "a new pipeline",
      change: {
        pipelines: [
          { id: 91, status: "running" },
          { id: 90, status: "running" },
        ],
      },
      moved: ["status"],
    },
    { name: "a new note", change: { notes: [note(2), note(1)] }, moved: ["remarks"] },
    {
      name: "an edited note",
      change: { notes: [note(1, { body: framed("edited") })] },
      moved: ["remarks"],
    },
    {
      name: "a resolved note",
      change: { notes: [note(1, { resolved: true })] },
      moved: ["remarks"],
    },
    { name: "a deleted old note", change: { mr: { user_notes_count: 1 } }, moved: ["remarks"] },
  ])("moves the watch fingerprint for $name", ({ change, moved }) =>
    Effect.gen(function* () {
      const before = yield* fingerprintOf({});
      const after = yield* fingerprintOf(change);
      expect(before).not.toBeNull();
      const parts = ["status", "remarks"] as const;
      expect(parts.filter((part) => before?.[part] !== after?.[part])).toEqual(moved);
      // The jobs are not read, so a watch must keep reading the detail while they run.
      expect(after?.coversDetail).not.toBe(true);
    }),
  );
});

describe("GitLabGatewayReads diff", () => {
  const change = (path: string, extra: object = {}) => ({
    old_path: path,
    new_path: path,
    diff: framed("@@ -1 +1 @@\n-a\n+b\n"),
    new_file: false,
    renamed_file: false,
    deleted_file: false,
    ...extra,
  });
  const section = (path: string, hunk: string) =>
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${hunk}`;

  it.effect("walks a diff page by page", () => {
    const { layer, runs } = gateway({
      "gitlab_get-merge-request-diff": ({ page }) => ({
        changes: [change(page === 1 ? "one.ts" : "two.ts")],
        has_more: page === 1,
      }),
    });
    return Effect.gen(function* () {
      const service = yield* reads;
      expect(yield* service.getMergeRequestDiff(target)).toEqual({
        patch: section("one.ts", "@@ -1 +1 @@\n-a\n+b\n"),
        truncated: false,
        nextCursor: "2",
        withheldFilesReadable: true,
      });
      expect(yield* service.getMergeRequestDiff({ ...target, cursor: "2" })).toEqual({
        patch: section("two.ts", "@@ -1 +1 @@\n-a\n+b\n"),
        truncated: false,
        nextCursor: null,
      });
      expect(runs.map(parseArgs)).toEqual(
        [1, 2].map((page) => ({
          project_id: "acme/app",
          merge_request_iid: 7,
          page,
          per_page: 30,
          max_diff_chars: 8 * 1024 * 1024,
        })),
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    {
      name: "a body the gateway cut",
      answer: { changes: [change("a.ts", { truncated: true })] },
      patch: `${section("a.ts", "").trimEnd()}\n`,
      truncated: true,
    },
    {
      name: "a body GitLab withheld",
      answer: { changes: [change("a.ts", { diff: "" })] },
      patch: `${section("a.ts", "").trimEnd()}\n`,
      truncated: true,
    },
    {
      name: "a plain rename",
      answer: { changes: [change("b.ts", { old_path: "a.ts", diff: "", renamed_file: true })] },
      patch:
        "diff --git a/a.ts b/b.ts\nsimilarity index 100%\nrename from a.ts\nrename to b.ts\n--- a/a.ts\n+++ b/b.ts\n",
      truncated: false,
    },
    {
      name: "a diff past GitLab's limit",
      answer: { changes: [change("a.ts")], overflow: true },
      patch: section("a.ts", "@@ -1 +1 @@\n-a\n+b\n"),
      truncated: true,
    },
    {
      name: "an added file",
      answer: {
        changes: [change("a.ts", { new_file: true, diff: framed("@@ -0,0 +1 @@\n+a\n") })],
      },
      patch:
        "diff --git a/a.ts b/a.ts\nnew file mode 100644\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1 @@\n+a\n",
      truncated: false,
    },
    {
      name: "a deleted file",
      answer: {
        changes: [change("a.ts", { deleted_file: true, diff: framed("@@ -1 +0,0 @@\n-a\n") })],
      },
      patch:
        "diff --git a/a.ts b/a.ts\ndeleted file mode 100644\n--- a/a.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n",
      truncated: false,
    },
    {
      name: "a framed empty body",
      answer: { changes: [change("a.ts", { diff: framed("") })] },
      patch: `${section("a.ts", "").trimEnd()}\n`,
      truncated: true,
    },
    { name: "no changes", answer: { changes: [] }, patch: "", truncated: false },
  ])("shows $name with truncated=$truncated", ({ answer, patch, truncated }) =>
    Effect.gen(function* () {
      const service = yield* reads;
      expect(yield* service.getMergeRequestDiff(target)).toMatchObject({ patch, truncated });
    }).pipe(Effect.provide(gateway({ "gitlab_get-merge-request-diff": answer }).layer)),
  );

  it.effect("finds one withheld file in the raw diff, cutting its longest lines", () => {
    const { layer, runs } = gateway({
      "gitlab_get-merge-request-diff": ({ page }) =>
        page === 1
          ? { changes: [change("one.ts")], has_more: true }
          : {
              changes: [
                change("two.ts", { diff: framed(`@@ -0,0 +1 @@\n+${"x".repeat(1_500)}\n`) }),
              ],
              has_more: false,
            },
    });
    return Effect.gen(function* () {
      const service = yield* reads;
      const slice = yield* service.getMergeRequestDiff({ ...target, path: "two.ts" });
      expect(slice).toMatchObject({ truncated: false, nextCursor: null });
      expect(slice.patch.startsWith(section("two.ts", "@@ -0,0 +1 @@\n+x"))).toBe(true);
      expect(slice.patch.match(/x+/)?.[0]).toHaveLength(1_000);
      expect(runs.map((run) => [parseArgs(run).page, parseArgs(run).access_raw_diffs])).toEqual([
        [1, true],
        [2, true],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    {
      name: "a file the diff lacks",
      input: { path: "gone.ts" },
      tag: "GitLabMergeRequestReadError",
    },
    {
      name: "a file too large even on its own",
      input: { path: "huge.ts" },
      tag: "GitLabMergeRequestReadError",
    },
    {
      name: "one commit, which no tool reads",
      input: { commit: "a".repeat(40) },
      tag: "GitLabMergeRequestReadError",
    },
    { name: "a commit that is no sha", input: { commit: "../x" }, tag: "GitLabDiffCommitError" },
    { name: "a cursor it never gave", input: { cursor: "0" }, tag: "GitLabDiffCursorError" },
  ])("refuses $name", ({ input, tag }) =>
    Effect.gen(function* () {
      const service = yield* reads;
      expect(
        yield* Effect.flip(service.getMergeRequestDiff({ ...target, ...input })),
      ).toMatchObject({ _tag: tag });
    }).pipe(
      Effect.provide(
        gateway({
          "gitlab_get-merge-request-diff": {
            changes: [change("huge.ts", { truncated: true })],
            has_more: false,
          },
        }).layer,
      ),
    ),
  );

  const tooLarge = {
    _tag: "GitLabMergeRequestReadError",
    cause: { message: "The diff for late.ts is too large to load." },
  };

  it.effect("stops looking for a withheld file after 40 pages", () => {
    const { layer, runs } = gateway({
      "gitlab_get-merge-request-diff": { changes: [change("one.ts")], has_more: true },
    });
    return Effect.gen(function* () {
      const service = yield* reads;
      expect(
        yield* Effect.flip(service.getMergeRequestDiff({ ...target, path: "late.ts" })),
      ).toMatchObject(tooLarge);
      expect(runs).toHaveLength(40);
    }).pipe(Effect.provide(layer));
  });

  it.effect("stops looking for a withheld file after two minutes", () => {
    const slowPage = layerFor(() =>
      Effect.succeed(
        TestSourceControlHost.processOutput(
          JSON.stringify({ changes: [change("one.ts")], has_more: true }),
        ),
      ).pipe(Effect.delay("50 seconds")),
    );
    return Effect.gen(function* () {
      const service = yield* reads;
      const reading = yield* Effect.flip(
        service.getMergeRequestDiff({ ...target, path: "late.ts" }),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("2 minutes");
      expect(yield* Fiber.join(reading)).toMatchObject(tooLarge);
    }).pipe(Effect.provide(slowPage));
  });

  it.effect.each([
    { name: "a failed call", jobs: { exit: 1 }, tag: "GitLabCliCommandError" },
    { name: "a call that timed out", jobs: { timedOut: true }, tag: "GitLabCliTimeoutError" },
    { name: "an answer that cannot be read", jobs: "nope", tag: "GitLabMergeRequestReadError" },
  ])("logs why the pipeline's jobs are left out after $name", ({ jobs, tag }) => {
    const warnings: Array<unknown> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(message);
    });
    return checksOf(mergeRequest, jobs).pipe(
      Effect.tap(() =>
        Effect.sync(() =>
          expect(warnings).toEqual([["GitLab gateway pipeline jobs read failed", { reason: tag }]]),
        ),
      ),
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
  });

  const files = (contents: Record<string, object>) => ({
    "gitlab_get-merge-request": mergeRequest,
    "gitlab_get-file-contents": ({ ref, file_path }: Args) =>
      contents[`${String(ref)}:${String(file_path)}`] ?? { exit: 1 },
  });
  const file = (content: string, extra: object = {}) => ({
    content: framed(content),
    size: Buffer.byteLength(content),
    ...extra,
  });

  it.effect.each([
    { changeType: "rename-changed", old: "  old\n", new: "new \uFFFD\n" },
    { changeType: "new", old: "", new: "new \uFFFD\n" },
    { changeType: "deleted", old: "  old\n", new: "" },
  ] as const)("reads both sides of a $changeType file", (row) =>
    Effect.gen(function* () {
      const service = yield* reads;
      expect(
        yield* service.getMergeRequestDiffFileContents({
          ...target,
          changeType: row.changeType,
          oldPath: "a.ts",
          newPath: "b.ts",
        }),
      ).toEqual({ oldContents: row.old, newContents: row.new });
    }).pipe(
      Effect.provide(
        gateway(files({ "base:a.ts": file("  old\n"), "head:b.ts": file("new \uFFFD\n") })).layer,
      ),
    ),
  );

  it.effect.each([
    { name: "a file read in part", reason: "oversized", body: file("a", { truncated: true }) },
    { name: "a file over 1 MB", reason: "oversized", body: file("a", { size: 1024 * 1024 + 1 }) },
    { name: "a file with a null byte", reason: "binary", body: file("a\0b") },
    { name: "a file with replaced bytes", reason: "binary", body: file("a\uFFFDb", { size: 3 }) },
  ])("refuses $name as $reason", ({ reason, body }) =>
    Effect.gen(function* () {
      const service = yield* reads;
      expect(
        yield* Effect.flip(
          service.getMergeRequestDiffFileContents({
            ...target,
            changeType: "new",
            oldPath: "a.ts",
            newPath: "a.ts",
          }),
        ),
      ).toMatchObject({
        _tag: "GitLabDiffFileContentsUnavailableError",
        path: "a.ts",
        reason,
      });
    }).pipe(Effect.provide(gateway(files({ "head:a.ts": body })).layer)),
  );

  it.effect.each([
    { name: "one commit's file", commit: "a".repeat(40), tag: "GitLabMergeRequestReadError" },
    { name: "a commit that is no sha", commit: "../x", tag: "GitLabDiffCommitError" },
    {
      name: "a merge request without revisions",
      commit: undefined,
      tag: "GitLabDiffRefsUnavailableError",
    },
  ])("refuses the contents of $name", ({ commit, tag }) =>
    Effect.gen(function* () {
      const service = yield* reads;
      expect(
        yield* Effect.flip(
          service.getMergeRequestDiffFileContents({
            ...target,
            commit,
            changeType: "change",
            oldPath: "a.ts",
            newPath: "a.ts",
          }),
        ),
      ).toMatchObject({ _tag: tag });
    }).pipe(
      Effect.provide(
        gateway({ "gitlab_get-merge-request": { ...mergeRequest, diff_refs: null } }).layer,
      ),
    ),
  );
});

describe("GitLabGatewayReads logs", () => {
  it.effect("reads each job's tail and explains a check that has none", () => {
    const { layer, runs } = gateway({
      "gitlab_get-job-trace": ({ job_id: id }) =>
        id === 11
          ? { trace: framed("one\ntwo\n"), total_lines: 900, truncated: true }
          : id === 12
            ? { trace: framed("one\ntwo\nthree\n") }
            : id === 13
              ? { trace: "" }
              : id === 14
                ? { exit: 1 }
                : { timedOut: true },
    });
    const check = (name: string, nativeId?: string) => ({
      name,
      url: null,
      ...(nativeId === undefined ? {} : { nativeId }),
    });
    return Effect.gen(function* () {
      const service = yield* reads;
      expect(
        yield* service.readCheckLogs({
          ...target,
          tailLines: 2,
          checks: [
            check("cut", "42/11"),
            check("whole", "42/12"),
            check("empty", "42/13"),
            check("refused", "42/14"),
            check("slow", "42/15"),
            check("external"),
          ],
        }),
      ).toEqual([
        { name: "cut", url: null, log: "one\ntwo", truncated: true, detail: null },
        { name: "whole", url: null, log: "two\nthree", truncated: true, detail: null },
        {
          name: "empty",
          url: null,
          log: null,
          truncated: false,
          detail: "GitLab returned an empty log for this job.",
        },
        {
          name: "refused",
          url: null,
          log: null,
          truncated: false,
          detail: "GitLab gateway command failed.",
        },
        {
          name: "slow",
          url: null,
          log: null,
          truncated: false,
          detail: "GitLab CLI command timed out after 60000ms.",
        },
        {
          name: "external",
          url: null,
          log: null,
          truncated: false,
          detail: "This check does not identify a native GitLab job.",
        },
      ]);
      expect(runs.map(parseArgs)).toEqual(
        [11, 12, 13, 14, 15].map((job_id) => ({ project_id: "42", job_id, tail_lines: 2 })),
      );
    }).pipe(Effect.provide(layer));
  });
});
