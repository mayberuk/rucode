import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type {
  IssueTrackerApi,
  TrackerIssueDetail,
} from "@t3tools/source-control-core/server/IssueTracker";
import type {
  ProviderChangeRequestDetail,
  PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import * as ServerConfig from "../config.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { pullRequests as workflowPullRequests } from "./forgeApi.ts";
import { StepReferences } from "./runReferences.ts";
import { text } from "./workflow.ts";
import * as WorkflowForge from "./WorkflowForge.ts";
import type { ReferenceInput } from "./WorkflowStore.ts";

const projectId = ProjectId.make("project-1");
const TIMESTAMP = "2026-07-01T00:00:00.000Z";

const ME_APP: RepositoryIdentity = {
  canonicalKey: "github.com/me/app",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://github.com/Me/App.git",
  },
  provider: SourceControlProviderKind.make("github"),
  displayName: "Me/App",
  owner: "Me",
  name: "App",
};

const makeProject = (workspaceRoot: string): OrchestrationProjectShell => ({
  id: projectId,
  title: "App",
  workspaceRoot,
  repositoryIdentity: ME_APP,
  defaultModelSelection: null,
  scripts: [],
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
});

const changeRequestDetail: ProviderChangeRequestDetail = {
  number: 7,
  title: "Minutes wrap at the hour",
  url: "https://github.com/Me/App/pull/7",
  author: null,
  body: "",
  baseBranch: "main",
  headBranch: "fix/minutes",
  headSha: "1".repeat(40),
  state: "merged",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 1,
  changedFiles: 1,
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  mergedAt: TIMESTAMP,
  closedAt: null,
  reviewRequestLogins: [],
  reviewers: [],
  labels: [],
  checks: [],
  mergeCapabilities: { merge: true, squash: false, rebase: false },
  viewerPermissions: {
    actions: ["merge"],
    comment: true,
    resolve: true,
    verdicts: ["comment"],
    requestReviewers: false,
  },
};

const passedCheck = { name: "ci", status: "success" as const, description: null, url: null };

const readyToMerge: ProviderChangeRequestDetail = {
  ...changeRequestDetail,
  state: "open",
  mergedAt: null,
  checks: [passedCheck],
};

const issueDetail = (key: string): TrackerIssueDetail => ({
  key,
  displayKey: `#${key}`,
  title: `Issue ${key}`,
  url: `https://github.com/me/app/issues/${key}`,
  author: null,
  state: { category: "open", name: "open" },
  createdAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  body: "",
  viewer: "me",
  viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
  states: [],
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
});

const fakeGithubTracker: IssueTrackerApi = {
  kind: IssueTrackerKind.make("github"),
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: true,
    events: true,
    search: true,
  },
  getViewer: () => Effect.succeed("me"),
  listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
  getIssue: (input) => Effect.succeed(issueDetail(input.key)),
  getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
  comment: () => Effect.void,
  update: () => Effect.void,
  setState: () => Effect.void,
};

const makeForge = (
  workspaceRoot: string,
  listIssues?: IssueService.IssueService["Service"]["list"],
  runAction: PullRequestProviderApi["runAction"] = () => Effect.void,
  detail: () => ProviderChangeRequestDetail = () => changeRequestDetail,
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const prHarness = yield* makePullRequestServiceHarness({
        projects: [makeProject(workspaceRoot)],
        providers: [
          fakePullRequestProvider(SourceControlProviderKind.make("github"), {
            getChangeRequest: () => Effect.sync(detail),
            runAction,
          }),
        ],
      });
      const projectServiceLayer = Layer.succeed(
        ProjectService.ProjectService,
        prHarness.projectService,
      );
      const issueServiceLayer = IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IssueTrackerBindings.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([fakeGithubTracker]),
            ),
            projectServiceLayer,
            Layer.succeed(
              RepositoryIdentityResolver.RepositoryIdentityResolver,
              RepositoryIdentityResolver.RepositoryIdentityResolver.of({
                resolve: () => Effect.succeed(null),
              }),
            ),
          ),
        ),
      );
      const issuesLayer =
        listIssues === undefined
          ? issueServiceLayer
          : Layer.effect(
              IssueService.IssueService,
              Effect.map(IssueService.IssueService, (real) =>
                IssueService.IssueService.of({ ...real, list: listIssues }),
              ),
            ).pipe(Layer.provide(issueServiceLayer));
      return WorkflowForge.layer.pipe(
        Layer.provide(Layer.mergeAll(issuesLayer, prHarness.layer, projectServiceLayer)),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-workflow-forge-" })),
      );
    }),
  );

it.effect("what a step does through the forge is kept against it, one key per thing", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    let merged = false;
    const merge = () => Effect.sync(() => void (merged = true));
    const detail = () => (merged ? changeRequestDetail : readyToMerge);
    yield* Effect.gen(function* () {
      const { issues, pullRequests } = yield* WorkflowForge.WorkflowForge;
      const noted: Array<ReferenceInput> = [];
      const inStep = Context.make(StepReferences, {
        note: (reference) => Effect.sync(() => void noted.push(reference)),
      });
      const issue = {
        projectId,
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope: "me/app",
        key: "3",
      };
      yield* Effect.provideContext(
        Effect.all([
          // By its address, then as a listing names it: the same pull request either way.
          pullRequests.act(
            { project: workspaceRoot, url: "https://github.com/Me/App/pull/7" },
            "merge",
            { expectedHeadSha: changeRequestDetail.headSha! },
          ),
          pullRequests.read({ projectId, host: "github.com", repository: "me/app", number: 7 }),
          issues.comment(issue, "Looking at it."),
        ]),
        inStep,
      );
      // Outside a step nothing is kept.
      yield* issues.comment(issue, "Again.");
      assert.deepStrictEqual(
        noted.map(({ kind, key, title, state }) => ({ kind, key, title, state })),
        [
          { kind: "pullRequest", key: noted[1]!.key, title: "", state: undefined },
          {
            kind: "pullRequest",
            key: '["github.com","me/app",7]',
            title: "Minutes wrap at the hour",
            state: "merged",
          },
          {
            kind: "issue",
            key: '["github","github.com","me/app","3"]',
            title: "",
            state: undefined,
          },
        ],
      );
      assert.deepStrictEqual(noted[1]!.address, {
        projectId,
        host: "github.com",
        repository: "me/app",
        number: 7,
      });
    }).pipe(Effect.provide(makeForge(workspaceRoot, undefined, merge, detail)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a workflow merges only the commit it names", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    const sent: Array<Parameters<PullRequestProviderApi["runAction"]>[0]> = [];
    const provider = (input: (typeof sent)[number]) => Effect.sync(() => void sent.push(input));
    let current = readyToMerge;
    yield* Effect.gen(function* () {
      const address = { project: workspaceRoot, url: "https://github.com/Me/App/pull/7" };
      const head = "1".repeat(40);
      yield* workflowPullRequests.act(address, "merge", {
        expectedHeadSha: head,
        mergeMethod: "merge",
      });
      assert.deepStrictEqual(
        sent.map(({ action, number, expectedHeadSha, mergeMethod }) => ({
          action,
          number,
          expectedHeadSha,
          mergeMethod,
        })),
        [{ action: "merge", number: 7, expectedHeadSha: head, mergeMethod: "merge" }],
      );

      const moved = yield* Effect.flip(
        workflowPullRequests.act(address, "merge", { expectedHeadSha: "2".repeat(40) }),
      );
      assert.include(text(moved), "The head is now");
      assert.lengthOf(sent, 1);

      // A workflow file is not type-checked, so it can leave the commit out.
      const unchecked = workflowPullRequests.act as (
        pullRequest: typeof address,
        action: string,
        options?: { readonly expectedHeadSha?: string },
      ) => ReturnType<typeof workflowPullRequests.act>;
      for (const action of ["merge", "enable-auto-merge"]) {
        for (const options of [undefined, {}, { expectedHeadSha: " " }]) {
          const refused = yield* Effect.flip(unchecked(address, action, options));
          assert.strictEqual(
            text(refused),
            "A merge needs expectedHeadSha, the headSha that pullRequests.wait or pullRequests.read gave.",
          );
        }
      }
      assert.lengthOf(sent, 1);

      const checked = (...statuses: ReadonlyArray<"pending" | "failure">) => ({
        ...readyToMerge,
        checks: statuses.map((status) => ({ ...passedCheck, status })),
      });
      for (const [found, says] of [
        [checked("pending"), "still pending"],
        [checked("failure"), "are failing"],
        [checked(), "lists no checks"],
        [{ ...readyToMerge, state: "closed" as const }, "is closed, not open"],
        [{ ...readyToMerge, headSha: "2".repeat(40) }, "The head is now"],
      ] as const) {
        current = found;
        const refused = yield* Effect.flip(
          workflowPullRequests.act(address, "merge", { expectedHeadSha: head }),
        );
        assert.include(text(refused), says);
      }
      assert.lengthOf(sent, 1);

      current = readyToMerge;
      yield* workflowPullRequests.act(address, "merge", { expectedHeadSha: head.slice(0, 7) });
      assert.lengthOf(sent, 2);
    }).pipe(Effect.provide(makeForge(workspaceRoot, undefined, provider, () => current)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

const issueListResult = {
  entries: [
    {
      projectId,
      projectTitle: "App",
      tracker: IssueTrackerKind.make("github"),
      host: "github.com",
      scope: "me/app",
      key: "3",
      displayKey: "#3",
      title: "Issue 3",
      url: "https://github.com/me/app/issues/3",
      author: null,
      state: { category: "open" as const, name: "open" },
      createdAt: TIMESTAMP,
      updatedAt: TIMESTAMP,
      closedAt: null,
      assignees: [],
      labels: [],
      commentCount: 0,
    },
  ],
  errors: [
    {
      projectId,
      projectTitle: "App",
      tracker: IssueTrackerKind.make("linear"),
      host: "linear.app",
      scope: "ENG",
      message: "Linear unavailable",
    },
  ],
  trackers: [],
  viewers: {},
  nextCursors: {},
};

it.effect("an issue listing missing a tracker scope says it is incomplete", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspaceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-workflow-forge-" });
    let current = issueListResult;
    yield* Effect.gen(function* () {
      const { issues } = yield* WorkflowForge.WorkflowForge;
      const partial = yield* issues.listPage({ project: workspaceRoot });
      assert.isTrue(partial.incomplete);
      assert.lengthOf(partial.entries, 1);
      assert.lengthOf(yield* issues.list({ project: workspaceRoot }), 1);

      current = { ...issueListResult, errors: [] };
      assert.isFalse((yield* issues.listPage({ project: workspaceRoot })).incomplete);
    }).pipe(Effect.provide(makeForge(workspaceRoot, () => Effect.succeed(current))));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
