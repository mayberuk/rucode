import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import {
  VcsProcessExitError,
  VcsProcessSpawnError,
  type VcsProcessExitFailureKind,
} from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

import * as GitLabCli from "./GitLabCli.ts";
import * as GitLabPullRequestCli from "./GitLabPullRequestCli.ts";
import * as GitLabPullRequestProvider from "./GitLabPullRequestProvider.ts";
import * as GitLabTransport from "./GitLabTransport.ts";

type Run = SourceControlHost.SourceControlProcessInput;
type Failure = "missing" | VcsProcessExitFailureKind;

const mergeRequest = {
  iid: 7,
  project_id: 42,
  title: "Add search",
  state: "opened",
  source_branch: "feat/search",
  target_branch: "main",
  sha: "c".repeat(40),
  web_url: "https://gitlab.example.com/acme/app/-/merge_requests/7",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-02T00:00:00Z",
  diff_refs: { base_sha: "base", start_sha: "start", head_sha: "head" },
};
const note = {
  id: 1,
  body: "Looks good",
  author: { id: 2, username: "grace", name: "Grace H" },
  created_at: "2026-01-02T00:00:00Z",
};

const gatewayAnswers: Record<string, object> = {
  "gitlab_list-merge-requests": { items: [mergeRequest], has_more: false },
  "gitlab_get-merge-request": mergeRequest,
  "gitlab_get-merge-request-discussions": {
    items: [
      {
        id: "thread",
        notes: [
          {
            ...note,
            id: 2,
            resolvable: true,
            position: { new_path: "a.ts", old_path: "a.ts", new_line: 3 },
          },
        ],
      },
    ],
  },
  "gitlab_get-merge-request-notes": {
    items: [note, { ...note, id: 3, system: true, body: "approved this merge request" }],
  },
  "gitlab_get-merge-request-diff": {
    changes: [{ old_path: "a.ts", new_path: "a.ts", diff: "@@ -1 +1 @@\n-a\n+b\n" }],
  },
  "gitlab_get-merge-request-commits": {
    items: [{ id: "a1", title: "First", authored_date: "2026-01-01T00:00:00Z" }],
  },
  "gitlab_get-merge-request-pipelines": { items: [] },
  "gitlab_get-pipeline-jobs": { items: [] },
  "gitlab_get-job-trace": { trace: "log" },
  "gitlab_get-file-contents": { content: "a", size: 1 },
  "gitlab_get-user": { id: 1, username: "ada" },
};

function glabAnswer(input: Run, mergeRequestOverride: object = {}): unknown {
  const path = input.args[1] ?? "";
  if (path === "user") return { id: 1, username: "ada" };
  if (path === "graphql") {
    return {
      data: {
        metadata: { version: "18.0.0" },
        project: {
          mergeRequest: {
            state: "merged",
            sourceBranch: "feat/search",
            diffHeadSha: "head",
            sourceProject: { fullPath: "acme/app" },
            userPermissions: { removeSourceBranch: true },
          },
        },
        mergeRequestSetReviewers: { errors: [] },
        mergeRequestRequestChanges: { errors: [] },
      },
    };
  }
  if (path === "projects/acme%2Fapp?license=false") return { merge_method: "merge" };
  if (path.endsWith("/pipelines/31")) return { id: 31, status: "success" };
  if (/\/labels\/[^/]+\?/.test(path)) return { name: "backend" };
  if (/\/repository\/branches\//.test(path)) {
    return { name: "feat/search", default: false, commit: { id: "head" } };
  }
  // Merged, because a revert is refused otherwise.
  return /\/merge_requests\/7(?:\?|$)/.test(path)
    ? {
        ...mergeRequest,
        state: "merged",
        merge_commit_sha: "d".repeat(40),
        ...mergeRequestOverride,
      }
    : [];
}

const fail = (input: Run, failure: Failure) =>
  failure === "missing"
    ? new VcsProcessSpawnError({
        operation: input.operation,
        command: input.command,
        cwd: input.cwd,
        cause: new Error("ENOENT"),
      })
    : new VcsProcessExitError({
        operation: input.operation,
        command: input.command,
        cwd: input.cwd,
        exitCode: failure === "authentication" ? 2 : 1,
        detail: "failed",
        failureKind: failure,
      });

/** The server's process runner with a `glab` and an `mcp-gateway`, either of which can fail. */
function machine(
  options: {
    readonly saved?: Record<string, string>;
    readonly glab?: Failure;
    readonly gateway?: Failure;
    /** Fields `glab` alone answers a merge request with. */
    readonly glabMergeRequest?: object;
  } = {},
) {
  const runs: Array<Run> = [];
  const run: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) => {
    runs.push(input);
    const failure = input.command === "mcp-gateway" ? options.gateway : options.glab;
    if (failure !== undefined) return Effect.fail(fail(input, failure));
    const answer =
      input.command === "mcp-gateway"
        ? gatewayAnswers[input.args[1] ?? ""]
        : glabAnswer(input, options.glabMergeRequest);
    return Effect.succeed(TestSourceControlHost.processOutput(JSON.stringify(answer)));
  };
  const layer = GitLabTransport.layer.pipe(
    Layer.provide(GitLabPullRequestCli.layer),
    Layer.provide(GitLabCli.layer),
    Layer.provide(
      TestSourceControlHost.layer({
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          sourceControlHosts: { gitlab: { transport: "gateway", ...options.saved } },
        },
        process: { run },
      }),
    ),
    Layer.provide(FileSystem.layerNoop({})),
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(Layer.succeed(HostProcess.Environment, {})),
  );
  return { layer, runs, programs: () => [...new Set(runs.map((entry) => entry.command))] };
}

const target = { cwd: "/work/app", host: "gitlab.example.com", repository: "acme/app", number: 7 };
const list = { ...target, state: "open", involvement: "all", viewer: "ada", limit: 10 } as const;
const check = { name: "test", url: null, nativeId: "42/11" };

type Transport = GitLabTransport.GitLabTransport["Service"];

// Keyed by every method, so one added to the service has to say which program runs it.
const methods: {
  readonly [Method in keyof Transport]: {
    readonly program: "mcp-gateway" | "glab" | "none";
    readonly call: (
      transport: Transport,
    ) => Effect.Effect<unknown, GitLabPullRequestCli.GitLabPullRequestCliError>;
  };
} = {
  getViewerUsername: { program: "mcp-gateway", call: (t) => t.getViewerUsername(target) },
  listMergeRequests: { program: "mcp-gateway", call: (t) => t.listMergeRequests(list) },
  getMergeRequestPreview: { program: "mcp-gateway", call: (t) => t.getMergeRequestPreview(target) },
  getMergeRequestDetail: { program: "mcp-gateway", call: (t) => t.getMergeRequestDetail(target) },
  getMergeRequestForWrite: { program: "glab", call: (t) => t.getMergeRequestForWrite(target) },
  readCheckLogs: {
    program: "mcp-gateway",
    call: (t) => t.readCheckLogs({ ...target, checks: [check], tailLines: 5 }),
  },
  getMergeRequestWatchFingerprint: {
    program: "mcp-gateway",
    call: (t) => t.getMergeRequestWatchFingerprint(target),
  },
  listNotes: { program: "mcp-gateway", call: (t) => t.listNotes(target) },
  listCommits: { program: "mcp-gateway", call: (t) => t.listCommits(target) },
  listDiscussions: { program: "mcp-gateway", call: (t) => t.listDiscussions(target) },
  getMergeRequestDiff: { program: "mcp-gateway", call: (t) => t.getMergeRequestDiff(target) },
  getMergeRequestDiffFileContents: {
    program: "mcp-gateway",
    call: (t) =>
      t.getMergeRequestDiffFileContents({
        ...target,
        changeType: "change",
        oldPath: "a.ts",
        newPath: "a.ts",
      }),
  },
  supportsGraphqlList: { program: "none", call: (t) => t.supportsGraphqlList(target) },
  getListStates: { program: "none", call: (t) => t.getListStates({ ...target, numbers: [7] }) },
  listMergeRequestStats: {
    program: "none",
    call: (t) => t.listMergeRequestStats({ ...target, changeRequests: [target] }),
  },
  getMergeRequestFileStats: { program: "none", call: (t) => t.getMergeRequestFileStats(target) },
  getFileRevisions: {
    program: "none",
    call: (t) => t.getFileRevisions({ ...target, paths: ["a.ts"] }),
  },
  getMergeTrainEntry: {
    program: "glab",
    call: (t) => t.getMergeTrainEntry({ ...target, targetBranch: "main" }),
  },
  getPipelineStatus: {
    program: "glab",
    call: (t) => t.getPipelineStatus({ ...target, pipelineId: 31 }),
  },
  listReactions: { program: "glab", call: (t) => t.listReactions(target) },
  getProjectMergeCapabilities: {
    program: "glab",
    call: (t) => t.getProjectMergeCapabilities(target),
  },
  listReviewerCandidates: { program: "glab", call: (t) => t.listReviewerCandidates(target) },
  listLabelCandidates: { program: "glab", call: (t) => t.listLabelCandidates(target) },
  listProjectLabels: { program: "glab", call: (t) => t.listProjectLabels(target) },
  listProjectUsers: { program: "glab", call: (t) => t.listProjectUsers(target) },
  searchProjectReferences: { program: "glab", call: (t) => t.searchProjectReferences(target) },
  rerunChecks: { program: "glab", call: (t) => t.rerunChecks({ ...target, checks: [check] }) },
  setLabels: {
    program: "glab",
    call: (t) => t.setLabels({ ...target, labels: ["backend"], applied: true }),
  },
  setReviewerRequest: {
    program: "glab",
    call: (t) => t.setReviewerRequest({ ...target, reviewers: [{ id: "2" }], requested: true }),
  },
  runMergeRequestAction: {
    program: "glab",
    call: (t) =>
      Effect.forEach(
        [
          "merge",
          "ready",
          "draft",
          "close",
          "reopen",
          "update-branch",
          "enable-auto-merge",
          "disable-auto-merge",
          "revert",
          "delete-branch",
        ] as const,
        (action) => t.runMergeRequestAction({ ...target, action }),
      ),
  },
  updateMergeRequest: {
    program: "glab",
    call: (t) => t.updateMergeRequest({ ...target, title: "New" }),
  },
  commentOnMergeRequest: {
    program: "glab",
    call: (t) => t.commentOnMergeRequest({ ...target, body: "Hi" }),
  },
  updateNote: {
    program: "glab",
    call: (t) => t.updateNote({ ...target, noteId: "1", body: "Hi" }),
  },
  submitReview: {
    program: "glab",
    call: (t) =>
      Effect.forEach(["approve", "request-changes"] as const, (verdict) =>
        t.submitReview({
          ...target,
          verdict,
          body: "Hi",
          comments: [{ path: "a.ts", position: { kind: "added", newLine: 1 }, body: "Here" }],
        }),
      ),
  },
  replyToDiscussion: {
    program: "glab",
    call: (t) => t.replyToDiscussion({ ...target, discussionId: "thread", body: "Hi" }),
  },
  setDiscussionResolution: {
    program: "glab",
    call: (t) => t.setDiscussionResolution({ ...target, discussionId: "thread", resolved: true }),
  },
  setReaction: {
    program: "glab",
    call: (t) => t.setReaction({ ...target, content: "heart", reacted: true }),
  },
};

const names = Object.keys(methods) as Array<keyof Transport>;

describe("GitLabTransport", () => {
  it.effect("runs every write through glab and every merge request read through the gateway", () =>
    Effect.gen(function* () {
      const ran: Record<string, ReadonlyArray<string>> = {};
      let listed: ReadonlyArray<string> = [];
      for (const name of names) {
        const { layer, programs } = machine();
        yield* GitLabTransport.GitLabTransport.pipe(
          Effect.tap((transport) =>
            Effect.sync(() => {
              listed = Object.keys(transport);
            }),
          ),
          Effect.flatMap((transport) => methods[name].call(transport)),
          Effect.provide(layer),
        );
        ran[name] = programs();
      }
      expect(listed.toSorted()).toEqual(names.toSorted());
      expect(ran).toEqual(
        Object.fromEntries(
          names.map((name) => [
            name,
            methods[name].program === "none" ? [] : [methods[name].program],
          ]),
        ),
      );
    }),
  );

  it.effect("runs the program saved to replace glab for writes", () => {
    const { layer, programs } = machine({ saved: { command: "/opt/acme-glab" } });
    return Effect.gen(function* () {
      const transport = yield* GitLabTransport.GitLabTransport;
      yield* transport.commentOnMergeRequest({ ...target, body: "Hi" });
      expect(programs()).toEqual(["/opt/acme-glab"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    { host: "gitlab.example.com", saved: {}, program: "mcp-gateway" },
    { host: "gitlab.com", saved: {}, program: "glab" },
    { host: "altssh.gitlab.com", saved: {}, program: "glab" },
    {
      host: "GitLab.example.com",
      saved: { gatewayHost: "gitlab.example.com" },
      program: "mcp-gateway",
    },
    {
      host: "gitlab.example.com",
      saved: { gatewayHost: "https://gitlab.example.com/" },
      program: "mcp-gateway",
    },
    { host: "gitlab.com", saved: { gatewayHost: "gitlab.com" }, program: "mcp-gateway" },
    { host: "other.example.com", saved: { gatewayHost: "gitlab.example.com" }, program: "glab" },
    {
      host: "gitlab.example.com:8443",
      saved: { gatewayHost: "gitlab.example.com" },
      program: "glab",
    },
    { host: undefined, saved: {}, program: "glab" },
    { host: "gitlab.example.com", saved: { transport: "glab" }, program: "glab" },
    { host: "gitlab.example.com", saved: { transport: "command" }, program: "glab" },
  ])("opens a merge request on $host with $saved through $program", ({ host, saved, program }) => {
    const { layer, programs } = machine({ saved });
    return Effect.gen(function* () {
      const transport = yield* GitLabTransport.GitLabTransport;
      expect(yield* transport.getMergeRequestDetail({ ...target, host })).toMatchObject({
        title: "Add search",
      });
      expect(programs().filter((command) => command !== "git")).toEqual([program]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("lets a write through on what glab may do, not on what a gateway reads", () => {
    const { layer, programs } = machine({ glabMergeRequest: { user: { can_merge: false } } });
    return Effect.gen(function* () {
      const provider = yield* GitLabPullRequestProvider.make;
      expect((yield* provider.getViewerPermissions(target)).actions).not.toContain("merge");
      expect(programs()).toEqual(["glab"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([
    {
      gateway: "missing",
      reason: "missing-tool",
      requirement:
        "The GitLab gateway program `mcp-gateway` is required but was not found on the server. Install it, or change the gateway program in Settings.",
    },
    {
      gateway: "authentication",
      reason: "unauthenticated",
      requirement:
        "The GitLab gateway program `mcp-gateway` is not signed in. Sign in with it on the server and retry.",
    },
    { gateway: "not-found", reason: "not-found", requirement: undefined },
    { gateway: "command-failed", reason: "failed", requirement: undefined },
  ] as const)(
    "reports a $gateway gateway as $reason without asking glab",
    ({ gateway, reason, requirement }) => {
      const { layer, programs } = machine({ gateway });
      return Effect.gen(function* () {
        const provider = yield* GitLabPullRequestProvider.make;
        const failed = yield* Effect.flip(provider.listChangeRequests(list));
        expect(failed).toMatchObject({ _tag: "PullRequestProviderError", reason });
        expect(failed.requirement).toBe(requirement);
        expect(failed.message).not.toContain("glab");
        expect(yield* Effect.flip(provider.getDiff(target))).toMatchObject({ reason });
        expect(programs()).toEqual(["mcp-gateway"]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect.each(["missing", "authentication"] as const)(
    "loads a conversation without reactions or approvals while glab is %s",
    (glab) =>
      Effect.gen(function* () {
        const provider = yield* GitLabPullRequestProvider.make;
        const activity = yield* provider.getChangeRequestActivity(target);
        expect(
          activity.comments.map((comment) => [
            comment.body,
            comment.approvalConfirmed,
            comment.reactions,
          ]),
        ).toEqual([
          ["Looks good", undefined, []],
          ["", false, []],
        ]);
        expect(
          activity.reviewThreads.flatMap((thread) =>
            thread.comments.map((entry) => entry.reactions ?? []),
          ),
        ).toEqual([[]]);
        expect(activity.reviewThreads.map((thread) => [thread.path, thread.line])).toEqual([
          ["a.ts", 3],
        ]);
        expect(activity.commits.map((commit) => commit.oid)).toEqual(["a1"]);
        expect(activity.reactions).toEqual([]);
        expect(activity.currentApprovers).toBeUndefined();
      }).pipe(Effect.provide(machine({ glab }).layer)),
  );

  it.effect.each([
    { glab: "missing", tag: "GitLabCliUnavailableError" },
    { glab: "authentication", tag: "GitLabCliAuthenticationError" },
  ] as const)("logs why reactions are left out while glab is $glab", ({ glab, tag }) => {
    const warnings: Array<unknown> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(message);
    });
    return Effect.gen(function* () {
      const transport = yield* GitLabTransport.GitLabTransport;
      yield* transport.listReactions(target);
      expect(warnings).toEqual([
        ["GitLab reactions and approvals not read; glab is unusable", { reason: tag }],
      ]);
    }).pipe(
      Effect.provide(
        Layer.merge(machine({ glab }).layer, Logger.layer([logger], { mergeWithExisting: false })),
      ),
    );
  });

  it.effect("still reports glab's rate limit, which a reader has to wait out", () =>
    Effect.gen(function* () {
      const transport = yield* GitLabTransport.GitLabTransport;
      expect(yield* Effect.flip(transport.listReactions(target))).toMatchObject({
        _tag: "GitLabCliRateLimitError",
      });
    }).pipe(Effect.provide(machine({ glab: "rate-limited" }).layer)),
  );

  it.effect("still reports a missing glab where glab is what reads", () =>
    Effect.gen(function* () {
      const transport = yield* GitLabTransport.GitLabTransport;
      expect(yield* Effect.flip(transport.listReactions(target))).toMatchObject({
        _tag: "GitLabCliUnavailableError",
      });
    }).pipe(Effect.provide(machine({ glab: "missing", saved: { transport: "glab" } }).layer)),
  );
});
