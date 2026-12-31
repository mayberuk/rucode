import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, EventId, MessageId, ProjectId, ThreadId, TurnItemId, ProviderTurnId, RunAttemptId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type PullRequestComment, type PullRequestDetail, PullRequestOperationError, type PullRequestCheck } from "@t3tools/contracts/pullRequest";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { fakePullRequestProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as AgentPullRequestEnds from "./AgentPullRequestEnds.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as PullRequestWatchReactor from "./PullRequestWatchReactor.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ProjectionReplay from "../../testkit/ProjectionReplay.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import { driver as gitLabDriver } from "@t3tools/source-control-gitlab/server/driver";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as SqlClient from "effect/sql/SqlClient";
import { backgroundWorkHoldsCompletion, pullRequestWatchTaskId } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import * as ThreadNews from "./ThreadNews.ts";


const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by pull request watch tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerProjectionReplayTest = ProjectionReplay.layer.pipe(
  Layer.provide(
    Layer.merge(
      EventStore.layerFromOrchestrationEventStore.pipe(
        Layer.provide(RuntimeLayer.layerEventInfrastructure),
      ),
      ProjectionStore.layer,
    ),
  ),
  Layer.provide(layerDatabase),
);

const layerTest = Layer.mergeAll(
  ProviderReplayHarness.layerWithRegistry(
    { name: "pr-watch-reactor" },
    ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings: {
        providerInstances: {
          [modelSelection.instanceId]: { driver, enabled: true },
        },
      },
    },
  ),
  ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  layerProjectionReplayTest,
<<<<<<< ours
  layerDatabase,
||||||| base
=======
  AgentPullRequestEnds.layer,
>>>>>>> theirs
).pipe(Layer.provide(NodeCrypto.layer));

const layerWatchSource = (
  overrides: Partial<PullRequestWatchReactor.PullRequestWatchSource["Service"]> = {},
) =>
  Layer.succeed(PullRequestWatchReactor.PullRequestWatchSource, {
    detail: () => Effect.die("unused PullRequestWatchSource.detail"),
    activity: () =>
      Effect.succeed({
        comments: [],
        commentCount: 0,
        commentsTruncated: false,
        reviewThreads: [],
        commits: [],
      }),
    threadComments: () => Effect.succeed({ comments: [], nextCursor: null, hasMore: false }),
    checks: () => Effect.die("unused PullRequestWatchSource.checks"),
    pollsChecks: () => false,
    watchFingerprint: () => Effect.succeed(null),
    invalidate: () => Effect.void,
    changes: () => Effect.succeed(Stream.never),
    withSharedProjectReads: (effect) => effect,
    ...overrides,
  });

const watchedPullRequestDetail = (input: {
  readonly projectId: ProjectId;
  readonly number: number;
  readonly at: string;
}) =>
  ({
    provider: SourceControlProviderKind.make("github"),
    capabilities: {
      diff: true,
      comment: true,
      actions: [],
      mergeMethods: [],
      search: false,
      checksAlwaysReport: true,
      review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
      reviewers: { request: false, listCandidates: false },
    },
    viewerPermissions: {
      actions: [],
      comment: true,
      resolve: true,
      verdicts: [],
      requestReviewers: false,
    },
    projectId: input.projectId,
    projectTitle: "Watch wake",
    workspaceRoot: "/workspace/watch",
    repository: "pingdotgg/t3code",
    number: input.number,
    title: "Watched pull request",
    body: "",
    url: `https://github.com/pingdotgg/t3code/pull/${input.number}`,
    author: { login: "agent-user", name: null, avatarUrl: null },
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    headBranch: "feature",
    headSha: "abc1234def",
    baseBranch: "main",
    createdAt: input.at,
    updatedAt: input.at,
    mergedAt: null,
    closedAt: null,
    reviewers: [],
    labels: [],
    checks: [{ name: "lint", status: "failure", description: null, url: null }],
    mergeCapabilities: { merge: true, squash: true, rebase: true },
    viewer: "agent-user",
  }) satisfies PullRequestDetail;

const seedProject = (input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection: ModelSelection | null;
  readonly createdAt: string;
}) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: input.createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: input.title,
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: input.defaultModelSelection,
        scripts: [],
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      },
    }),
  );

const answerNews = Effect.fnUntraced(function* (threadId: ThreadId) {
  const engine = yield* Orchestrator.OrchestratorV2;
  const sink = yield* EventSink.EventSinkV2;
  const { runs } = yield* engine.getThreadRecords(threadId, ["runs"]);
  const run = runs.findLast((r) => r.status === "starting");
  if (!run) return;
  const now = yield* DateTime.now;
  const event = {
    threadId,
    runId: run.id,
    providerInstanceId: run.providerInstanceId,
    occurredAt: now,
  };
  yield* sink.write({
    events: [
      {
        ...event,
        id: EventId.make(`take-${run.id}`),
        type: "provider-turn.updated",
        payload: {
          id: ProviderTurnId.make(`take-${run.id}`),
          providerThreadId: run.providerThreadId!,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId,
          nativeTurnRef: null,
          ordinal: run.ordinal,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      },
      {
        ...event,
        id: EventId.make(`finish-${run.id}`),
        type: "run.updated",
        payload: { ...run, status: "completed", completedAt: now },
      },
    ],
  });
});

it.layer(layerTest)("PullRequestWatchReactor", (it) => {
  it.effect("links an issue, syncs its snapshot, and unlinks it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("runtime-issue-links");
      const projectId = ProjectId.make("issue-link-project");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("issue-link-create"),
        threadId,
        projectId,
        title: "Issue links",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = {
        tracker: IssueTrackerKind.make("github"),
        host: "GitHub.com",
        scope: "Pingdotgg/T3code",
        key: "42",
      };
      yield* orchestrator.dispatch({
        type: "thread.issue.link",
        commandId: CommandId.make("issue-link-1"),
        threadId,
        ...key,
        projectId,
        url: "https://github.com/pingdotgg/t3code/issues/42",
        displayKey: "#42",
        title: "Issue links",
        source: "manual",
      });
      // A second link of the same issue, spelled differently, is a no-op.
      yield* orchestrator.dispatch({
        type: "thread.issue.link",
        commandId: CommandId.make("issue-link-2"),
        threadId,
        ...key,
        host: "github.com",
        scope: "pingdotgg/t3code",
        projectId,
        url: "https://github.com/pingdotgg/t3code/issues/42",
        displayKey: "#42",
        title: "Issue links, renamed",
        source: "agent",
      });
      yield* worker.drain();
      const linked = yield* orchestrator.getThreadShell(threadId);
      assert.deepEqual(
        linked?.issues?.map(({ host, scope, key, source, title }) => ({
          host,
          scope,
          key,
          source,
          title,
        })),
        [
          {
            host: "github.com",
            scope: "Pingdotgg/T3code",
            key: "42",
            source: "manual",
            title: "Issue links",
          },
        ],
      );
      yield* orchestrator.dispatch({
        type: "thread.issue.unlink",
        commandId: CommandId.make("issue-unlink"),
        threadId,
        ...key,
      });
      yield* worker.drain();
      assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.issues, []);
      assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).thread.issues, []);
    }),
  );

  it.effect("starts, records, and stops a pull request watch", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionReplay.ProjectionReplay;
      const threadId = ThreadId.make("runtime-pull-request-watch");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-create"),
        threadId,
        projectId: ProjectId.make("pr-watch-project"),
        title: "Watch",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
      const url = "https://github.com/pingdotgg/t3code/pull/7";
      const watchOf = Effect.map(
        orchestrator.getThreadShell(threadId),
        (thread) => thread?.pullRequests?.[0]?.watch,
      );

      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-start"),
        threadId,
        ...key,
        watching: true,
        link: { url, source: "agent" },
      });
      assert.equal(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.source,
        "agent",
      );
      const started = yield* watchOf;
      assert.isDefined(started);
      if (started === undefined) return;

      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("pr-watch-legacy-relink"),
        threadId,
        linkedPullRequest: { projectId: ProjectId.make("pr-watch-project"), ...key, url },
      });
      assert.deepEqual(yield* watchOf, started);

      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-again"),
        threadId,
        ...key,
        watching: true,
      });
      const requestedAt = DateTime.formatIso(yield* DateTime.now);
      assert.deepEqual(yield* watchOf, { ...started, requestedAt });

      // A read from before the repeated request does not drop it.
      const recorded = {
        ...started,
        headSha: "abc123",
        failedChecks: ["lint"],
        failedAttemptIds: ["7"],
        wakes: 1,
      };
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make("pr-watch-record"),
        threadId,
        ...key,
        startedAt: started.startedAt,
        watch: recorded,
      });
      assert.deepEqual(yield* watchOf, { ...recorded, requestedAt });
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.deepEqual(yield* watchOf, { ...recorded, requestedAt });

      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-stop"),
        threadId,
        ...key,
        watching: false,
      });
      const late = yield* orchestrator
        .dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make("pr-watch-late-record"),
          threadId,
          ...key,
          startedAt: started.startedAt,
          watch: { ...recorded, wakes: 2 },
          wake: {
            messageId: MessageId.make("pr-watch-late-wake"),
            text: "Update",
            notification: { source: { kind: "monitor" }, outcome: "updated", summary: "#7" },
          },
        })
        .pipe(Effect.flip);
      assert.equal(late._tag, "OrchestratorDispatchError");
      assert.isUndefined(yield* watchOf);
      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(messages, []);

      // A client start sends no CI state, so the link's last sync seeds it.
      yield* orchestrator.dispatch({
        type: "thread.pull-request-link.sync",
        commandId: CommandId.make("pr-watch-ci-running"),
        threadId,
        ...key,
        snapshot: {
          state: "open",
          title: "Watched pull request",
          headBranch: "feature",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: "2026-10-02T12:30:00.000Z",
          checksState: "pending",
        },
        stack: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-client-start"),
        threadId,
        ...key,
        watching: true,
      });
      assert.isTrue((yield* watchOf)?.checksPending);
      assert.deepEqual((yield* watchOf)?.failedAttemptIds, ["7"]);
    }),
  );

  it.effect("watches a chat's own pull request unasked, and never again once stopped", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-own-pull-request-watch");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("own-watch-create"),
        threadId,
        projectId: ProjectId.make("own-watch-project"),
        title: "Own watch",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      let commands = 0;
      const next = () => CommandId.make(`own-watch-${++commands}`);
      const key = (number: number) => ({
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number,
      });
      const link = (number: number, source: "agent" | "manual") =>
        orchestrator.dispatch({
          type: "thread.pull-request.link",
          commandId: next(),
          ...key(number),
          url: `https://github.com/pingdotgg/t3code/pull/${number}`,
          source,
        });
      const watched = Effect.map(orchestrator.getThreadShell(threadId), (thread) =>
        (thread?.pullRequests ?? [])
          .filter((entry) => entry.watch !== undefined)
          .map((entry) => entry.number)
          .toSorted((left, right) => left - right),
      );

      yield* link(61, "manual");
      assert.deepEqual(yield* watched, []);
      yield* link(62, "agent");
      yield* link(61, "agent");
      assert.deepEqual(yield* watched, [61, 62]);
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: next(),
        ...key(62),
        watching: false,
      });
      yield* link(62, "agent");
      assert.deepEqual(yield* watched, [61]);
    }),
  );

  it.effect("shows a chat as working only while its own pull request's checks run", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projectId = ProjectId.make("own-working-project");
      yield* seedProject({
        projectId,
        title: "Own working",
        workspaceRoot: "/workspace/own-working",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      const checks = new Map<number, "pending" | "success" | "failure">();
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: ({ number }) =>
                Effect.succeed({
                  ...watchedPullRequestDetail({
                    projectId,
                    number,
                    at: "2026-10-02T00:00:00.000Z",
                  }),
                  checks: [
                    { name: "test", status: checks.get(number)!, description: null, url: null },
                  ],
                }),
            }),
          ),
        ),
      );
      const sweep = TestClock.adjust("10 minutes").pipe(Effect.andThen(reactor.sweep));

      for (const [number, end] of [
        [64, "success"],
        [65, "failure"],
        [66, "stopped"],
        [67, "stuck"],
      ] as const) {
        const threadId = ThreadId.make(`runtime-own-working-${end}`);
        const key = { threadId, host: "github.com", repository: "pingdotgg/t3code", number };
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`own-working-create-${end}`),
          threadId,
          projectId,
          title: "Own working",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const working = Effect.map(orchestrator.getThreadShell(threadId), (thread) =>
          backgroundWorkHoldsCompletion(thread?.pendingBackgroundTasks ?? []),
        );
        checks.set(number, "pending");
        yield* orchestrator.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make(`own-working-link-${end}`),
          ...key,
          url: `https://github.com/pingdotgg/t3code/pull/${number}`,
          source: "agent",
        });
        yield* sweep;
        assert.isTrue(yield* working, `${end}: while checks run`);
        if (end === "stopped") {
          yield* orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make("own-working-stop"),
            ...key,
            watching: false,
          });
        } else if (end === "stuck") {
          const wakes = Effect.map(
            orchestrator.getThreadRecords(threadId, ["messages"]),
            ({ messages }) => messages.filter((m) => m.text.includes("queued since")).length,
          );
          for (let read = 0; read < 5; read++) yield* sweep;
          assert.strictEqual(yield* wakes, 0, "within the hour");
          assert.isTrue(yield* working, "within the hour");
          yield* sweep;
          assert.strictEqual(yield* wakes, 1, "after the hour");
          yield* answerNews(threadId);
          const thread = yield* orchestrator.getThreadShell(threadId);
          assert.strictEqual(thread?.pullRequests?.[0]?.watch?.checksPending, false, end);
          for (let read = 0; read < 7; read++) yield* sweep;
          assert.strictEqual(yield* wakes, 1, "never twice");
        } else {
          checks.set(number, end);
          yield* sweep;
          const thread = yield* orchestrator.getThreadShell(threadId);
          assert.strictEqual(thread?.pullRequests?.[0]?.watch?.checksPending, false, end);
        }
        assert.isFalse(yield* working, `${end}: afterwards`);
      }
    }),
  );

  it.effect("says nothing about a pull request that had merged before the chat linked it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("runtime-own-pull-request-merged");
      const projectId = ProjectId.make("own-merged-project");
      yield* seedProject({
        projectId,
        title: "Own merged",
        workspaceRoot: "/workspace/own-merged",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("own-merged-create"),
        threadId,
        projectId,
        title: "Own merged",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make("own-merged-link"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 63,
        url: "https://github.com/pingdotgg/t3code/pull/63",
        source: "agent",
      });
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: () =>
                Effect.succeed({
                  ...watchedPullRequestDetail({
                    projectId,
                    number: 63,
                    at: "2026-10-02T00:00:00.000Z",
                  }),
                  state: "merged" as const,
                  // Before the test clock's start, so before the link.
                  mergedAt: "1969-12-31T00:00:00.000Z",
                }),
              activity: () =>
                Effect.succeed({
                  comments: [],
                  commentCount: 0,
                  commentsTruncated: false,
                  reviewThreads: [],
                  commits: [],
                }),
            }),
          ),
        ),
      );
      yield* reactor.sweep;
      yield* worker.drain();
      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(messages, []);
      assert.isUndefined((yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch);
    }),
  );

  it.effect("archiving ends watches, and an archived thread cannot start one", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-archive");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-archive-create"),
        threadId,
        projectId: ProjectId.make("pr-watch-archive-project"),
        title: "Archive watched PR",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const watch = {
        type: "thread.pull-request.watch" as const,
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 7,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/7", source: "agent" as const },
      };
      const watched = Effect.map(
        orchestrator.getThreadShell(threadId),
        (thread) => thread?.pullRequests?.[0]?.watch !== undefined,
      );
      yield* orchestrator.dispatch({
        ...watch,
        commandId: CommandId.make("pr-watch-archive-start"),
      });
      assert.isTrue(yield* watched);

      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("pr-watch-archive"),
        threadId,
      });
      assert.isFalse(yield* watched);
      const refused = yield* orchestrator
        .dispatch({ ...watch, commandId: CommandId.make("pr-watch-archive-restart") })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorDispatchError");

      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("pr-watch-unarchive"),
        threadId,
      });
      assert.isFalse(yield* watched);
    }),
  );

  it.effect("wakes once when a watched pull request merges, naming the merge commit", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-merged");
      const projectId = ProjectId.make("pr-watch-merged-project");
      yield* seedProject({
        projectId,
        title: "Watch merged",
        workspaceRoot: "/workspace/watch-merged",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-merged-create"),
        threadId,
        projectId,
        title: "Watch merged",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-merged-start"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 15,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/15", source: "agent" },
      });
      const observedLanes: Array<readonly [boolean, boolean]> = [];
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: () =>
                Effect.gen(function* () {
                  observedLanes.push([
                    yield* VcsProcess.Background,
                    yield* VcsProcess.BackgroundGitWork,
                  ]);
                  return {
                    ...watchedPullRequestDetail({
                      projectId,
                      number: 15,
                      at: "2026-10-02T12:00:00.000Z",
                    }),
                    state: "merged" as const,
                    mergedAt: "2026-10-02T12:00:00.000Z",
                    mergeCommitSha: "3b2f958603a51d8c42c4ede02eee7b8cb310b2d9",
                    mergedBy: { login: "juliusmarminge", name: null, avatarUrl: null },
                  };
                }),
              activity: () =>
                Effect.succeed({
                  comments: [],
                  commentCount: 0,
                  commentsTruncated: false,
                  reviewThreads: [],
                  commits: [],
                }),
            }),
          ),
        ),
      );
      yield* reactor.sweep;
      yield* TestClock.adjust("10 minutes");
      yield* reactor.sweep;

      assert.isAtLeast(observedLanes.length, 1);
      assert.isTrue(observedLanes.every(([bg, bgGit]) => bg && bgGit));
      assert.isUndefined((yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch);
      const wakes = (yield* orchestrator.getThreadRecords(threadId, ["messages"])).messages.filter(
        (message) => message.notification != null,
      );
      assert.deepEqual(
        wakes.map((message) => message.notification?.summary),
        ["#15: merged, stopped watching"],
      );
      assert.include(wakes[0]!.text, "merged into main by juliusmarminge as 3b2f958");
    }),
  );

  it.effect("baselines a new watch across restarts and reports later changes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-told");
      const projectId = ProjectId.make("pr-watch-told-project");
      yield* seedProject({
        projectId,
        title: "Watch told",
        workspaceRoot: "/workspace/watch-told",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-told-create"),
        threadId,
        projectId,
        title: "Watch told",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const watch = (on: boolean, id: string) =>
        orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-told-${id}`),
          threadId,
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 12,
          watching: on,
          link: { url: "https://github.com/pingdotgg/t3code/pull/12", source: "agent" },
        });
      yield* watch(true, "start");

      let headSha = "ad70160aaa";
      const host = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        layerWatchSource({
          detail: () =>
            Effect.sync(() => ({
              ...watchedPullRequestDetail({
                projectId,
                number: 12,
                at: "2026-10-02T12:00:00.000Z",
              }),
              headSha,
              checks: ["lint", "test"].map((name) => ({
                name,
                status: "success" as const,
                description: null,
                url: null,
                required: true,
              })),
            })),
          activity: () =>
            Effect.succeed({
              comments: [],
              commentCount: 0,
              commentsTruncated: false,
              reviewThreads: [],
              commits: [],
            }),
        }),
      );
      const summaries = Effect.map(
        orchestrator.getThreadRecords(threadId, ["messages"]),
        ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
      );

      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* reactor.sweep;
      yield* answerNews(threadId);
      assert.deepEqual(yield* summaries, []);
      const baseline = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.equal(baseline?.headSha, headSha);
      assert.isTrue(baseline?.passed);
      assert.deepEqual(baseline?.passedChecks, ["lint", "test"]);
      yield* TestClock.adjust("10 minutes");
      yield* reactor.sweep;
      yield* answerNews(threadId);
      assert.deepEqual(yield* summaries, []);

      const restarted = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* restarted.sweep;
      yield* answerNews(threadId);
      assert.deepEqual(yield* summaries, []);

      headSha = "bbbbbbbbbb";
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* answerNews(threadId);
      assert.deepEqual(yield* summaries, ["#12: checks passed"]);

      yield* watch(false, "stop");
      yield* watch(true, "again");
      yield* restarted.sweep;
      yield* answerNews(threadId);
      assert.deepEqual(yield* summaries, ["#12: checks passed"]);

      headSha = "cccccccccc";
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* answerNews(threadId);
      assert.deepEqual(yield* summaries, ["#12: checks passed", "#12: checks passed"]);
      yield* watch(false, "end");
    }),
  );

  it.effect.each(["pending", "action-required"] as const)("recovers %s watches", (initialStatus) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`runtime-pull-request-watch-owed-${initialStatus}`);
      const projectId = ProjectId.make(`pr-watch-owed-project-${initialStatus}`);
      yield* seedProject({
        projectId,
        title: "Watch owed",
        workspaceRoot: "/workspace/watch-owed",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`pr-watch-owed-create-${initialStatus}`),
        threadId,
        projectId,
        title: "Watch owed",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const watch = (on: boolean, id: string) =>
        orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-owed-${initialStatus}-${id}`),
          threadId,
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 12,
          watching: on,
          link: { url: "https://github.com/pingdotgg/t3code/pull/12", source: "agent" },
        });
      yield* watch(true, "start");

      let remainingStatus: "pending" | "action-required" | "success" = initialStatus;
      const approval = initialStatus === "action-required";
      const runUrl = "https://github.com/pingdotgg/t3code/actions/runs/123";
      const host = Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        layerWatchSource({
          // GitHub's check rollup can stay unchanged while gated workflows have no jobs.
          watchFingerprint: () => Effect.succeed({ status: "unchanged", remarks: "" }),
          detail: () =>
            Effect.sync(() => ({
              ...watchedPullRequestDetail({
                projectId,
                number: 12,
                at: "2026-10-02T12:00:00.000Z",
              }),
              headSha: "ad70160aaa",
              checks: ["lint", "test"].map((name) => ({
                name,
                status: name === "test" ? remainingStatus : ("success" as const),
                description: null,
                url: name === "test" ? `${runUrl}/job/7` : null,
                required: name === "lint",
              })),
            })),
          activity: () =>
            Effect.succeed({
              comments: [],
              commentCount: 0,
              commentsTruncated: false,
              reviewThreads: [],
              commits: [],
            }),
        }),
      );
      const summaries = Effect.map(
        orchestrator.getThreadRecords(threadId, ["messages"]),
        ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
      );

      const initial = approval ? ["#12: checks await approval"] : [];
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* reactor.sweep;
      yield* answerNews(threadId);
      yield* TestClock.adjust("10 minutes");
      yield* reactor.sweep;
      yield* answerNews(threadId);
      assert.deepEqual(yield* summaries, initial);

      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.[
          approval ? "awaitingApproval" : "owedChecks"
        ],
        approval ? [`${runUrl} test`] : ["test"],
      );
      // The fresh reactor reloads the nonempty obligation from the persisted watch.
      const restarted = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
      yield* restarted.sweep;
      yield* answerNews(threadId);
      assert.deepEqual(yield* summaries, initial);

      // A new watch on the same pull request knows what the last one told, and that its checks
      // were still running. A finished answer may be an older head's, so it reads again.
      yield* watch(false, "stop");
      yield* watch(true, "again");
      assert.strictEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.checksPending,
        approval ? undefined : true,
      );
      yield* restarted.sweep;
      yield* answerNews(threadId);
      assert.deepEqual(yield* summaries, initial);

      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.[
          approval ? "awaitingApproval" : "owedChecks"
        ],
        approval ? [`${runUrl} test`] : ["test"],
      );
      remainingStatus = "success";
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* answerNews(threadId);
      assert.deepEqual(yield* summaries, [...initial, "#12: checks passed"]);
      yield* TestClock.adjust("10 minutes");
      yield* restarted.sweep;
      yield* answerNews(threadId);
      assert.deepEqual(yield* summaries, [...initial, "#12: checks passed"]);
      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch?.owedChecks,
        [],
      );
      yield* watch(false, "end");
    }),
  );

  it.effect.each(["forgejo", "github"] as const)(
    "polls running checks only without a live feed, even with cached PR detail: %s",
    (kind) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make(`watch-${kind}-checks`);
        const projectId = ProjectId.make(`watch-${kind}-project`);
        const live = kind === "github";
        const at = "2026-10-01T00:00:00.000Z";
        const project = {
          title: "Watched checks",
          workspaceRoot: `/workspace/watch-${kind}`,
          defaultModelSelection: null,
          createdAt: at,
        };
        yield* seedProject({ ...project, projectId });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}-create`),
          threadId,
          projectId,
          title: project.title,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const key = {
          host: live ? "github.com" : "forge.example",
          repository: "team/repo",
          number: 470,
        };
        const url = `https://${key.host}/${key.repository}/${live ? "pull" : "pulls"}/${key.number}`;
        const setWatching = (watching: boolean) =>
          orchestrator.dispatch({
            type: "thread.pull-request.watch",
            commandId: CommandId.make(`${threadId}-${watching}`),
            threadId,
            ...key,
            watching,
            link: { url, source: "agent" },
          });
        const watch = Effect.map(
          orchestrator.getThreadShell(threadId),
          (thread) => thread?.pullRequests?.[0]?.watch,
        );
        const review: PullRequestComment = {
          id: "review",
          kind: "review",
          body: "Looks good.",
          author: { login: "reviewer", name: null, avatarUrl: null },
          createdAt: at,
          url: null,
          path: null,
          reviewState: null,
        };
        let status: "pending" | "success" = "pending";
        const checks = () => [{ name: "ci", status, description: null, url: null }];
        let probes = 0;
        let details = 0;
        const provider = fakePullRequestProvider(kind, {
          ...(live && { changeRequestEvents: () => Stream.never }),
          getChangeRequest: () => {
            details++;
            return Effect.succeed({
              ...watchedPullRequestDetail({ projectId, number: key.number, at }),
              url,
              reviewRequestLogins: [],
              checks: checks(),
            });
          },
          getChangeRequestChecks: () => {
            probes++;
            return Effect.succeed({ state: "open", checks: checks() });
          },
          getChangeRequestActivity: () =>
            Effect.succeed({
              comments: [review],
              commentCount: 1,
              commentsTruncated: false,
              reviewThreads: [],
              commits: [],
            }),
        });
        const { service } = yield* makePullRequestServiceHarness({
          projects: [
            {
              ...project,
              id: projectId,
              updatedAt: at,
              scripts: [],
              repositoryIdentity: {
                canonicalKey: `${key.host}/${key.repository}`,
                displayName: key.repository,
                provider: provider.kind,
                locator: {
                  source: "git-remote",
                  remoteName: "origin",
                  remoteUrl: `https://${key.host}/${key.repository}.git`,
                },
              },
            },
          ],
          providers: [provider],
        });
        const reactor = yield* PullRequestWatchReactor.makeWithSource(service).pipe(
          Effect.provide(NodeCrypto.layer),
        );
        const summaries = Effect.map(
          orchestrator.getThreadRecords(threadId, ["messages"]),
          ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
        );
        yield* reactor.start();
        // A watch started between sweeps sees a review and a still-running job.
        yield* TestClock.adjust("10 seconds");
        yield* setWatching(true);
        yield* TestClock.adjust("33 seconds");
        yield* answerNews(threadId);
        assert.isTrue((yield* watch)?.checksPending);
        assert.deepEqual(yield* summaries, ["#470: new comments"]);
        assert.equal(probes, live ? 0 : 1);
        assert.equal(details, 1);
        // Only the commit status changes. At t=60 the detail cached at t=10 is still valid.
        status = "success";
        yield* TestClock.adjust("17 seconds");
        yield* answerNews(threadId);
        assert.equal((yield* watch)?.checksPending, live);
        assert.deepEqual(
          yield* summaries,
          live ? ["#470: new comments"] : ["#470: new comments", "#470: checks passed"],
        );
        yield* TestClock.adjust("30 seconds");
        assert.equal(probes, live ? 0 : 2);
        yield* setWatching(false);
      }),
  );

  // regression: #23701 a head no check runs on never woke the watch
  it.effect(
    "reads a watched pull request when the host reports a change or the agent pushes, and wakes once per change",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("runtime-pull-request-watch-host-event");
        const projectId = ProjectId.make("pr-watch-host-event-project");
        yield* seedProject({
          projectId,
          title: "Watch host events",
          workspaceRoot: "/workspace/watch-host-event",
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("pr-watch-host-event-create"),
          threadId,
          projectId,
          title: "Watch host events",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const key = { host: "github.com", repository: "pingdotgg/t3code", number: 15 };
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-watch-host-event-start"),
          threadId,
          ...key,
          watching: true,
          link: { url: "https://github.com/pingdotgg/t3code/pull/15", source: "agent" },
        });

        let checks: PullRequestDetail["checks"] = [
          { name: "lint", status: "pending", description: null, url: null, required: true },
        ];
        let headSha = "aaaaaaaaaa";
        let status = "pending";
        const events = yield* Queue.unbounded<void>();
        const following = yield* Deferred.make<void>();
        const detailReads = yield* Queue.unbounded<void>();
        let sharingReads = false;
        let feedSharedReads = false;
        let feedLanes: readonly [boolean, boolean] = [false, false];
        let feedStreamLanes: readonly [boolean, boolean] = [false, false];
        const host = Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          layerWatchSource({
            detail: () =>
              Queue.offer(detailReads, undefined).pipe(
                Effect.as({
                  ...watchedPullRequestDetail({
                    projectId,
                    number: 15,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  headSha,
                  checks,
                }),
              ),
            activity: () =>
              Effect.succeed({
                comments: [],
                commentCount: 0,
                commentsTruncated: false,
                reviewThreads: [],
                commits: [],
              }),
            watchFingerprint: () => Effect.succeed({ status, remarks: "", checksTruncated: true }),
            invalidate: () => Effect.void,
            changes: () =>
              Effect.gen(function* () {
                feedSharedReads = sharingReads;
                feedLanes = [yield* VcsProcess.Background, yield* VcsProcess.BackgroundGitWork];
                return Stream.fromEffectDrain(
                  Effect.gen(function* () {
                    feedStreamLanes = [
                      yield* VcsProcess.Background,
                      yield* VcsProcess.BackgroundGitWork,
                    ];
                    yield* Deferred.succeed(following, undefined);
                  }),
                ).pipe(Stream.concat(Stream.fromQueue(events)));
              }),
            withSharedProjectReads: (effect) =>
              Effect.acquireUseRelease(
                Effect.sync(() => {
                  sharingReads = true;
                }),
                () => effect,
                () =>
                  Effect.sync(() => {
                    sharingReads = false;
                  }),
              ),
          }),
        );
        const wakes = Effect.map(
          orchestrator.getThreadRecords(threadId, ["messages"]),
          ({ messages }) =>
            messages.filter(
              (message) => message.notification !== undefined && message.notification !== null,
            ),
        );
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(Effect.provide(host));
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* reactor.start();
        // The feed starts after the first sweep has read the pull request.
        yield* Deferred.await(following);
        // Its project resolves with the sweep's shared reads, not once per pull request.
        assert.isTrue(feedSharedReads);
        assert.deepEqual(feedLanes, [true, true]);
        assert.deepEqual(feedStreamLanes, [true, true]);
        yield* Queue.take(detailReads);

        const lint = {
          name: "lint",
          status: "failure" as const,
          description: null,
          required: true,
        };
        checks = [{ ...lint, attemptId: "CR_7", url: null }];
        status = "failed";
        yield* Queue.offer(events, undefined);
        // The clock never moves, so no sweep can be the one that reads the failure.
        yield* Queue.take(detailReads);
        // Another change forces a read, but the watch already knows about the failure.
        status = "failed and another check passed";
        yield* Queue.offer(events, undefined);
        yield* Queue.take(detailReads);
        // A sweep waits for the change read in flight.
        yield* reactor.sweep;
        yield* worker.drain();
        const woken = yield* wakes;
        assert.lengthOf(woken, 1);
        assert.include(woken[0]!.notification?.summary ?? "", "failed");

        // A failed retry outside the first page leaves the fingerprint unchanged.
        checks = [{ ...lint, attemptId: "CR_8", url: null }];
        yield* TestClock.adjust("12 minutes");
        yield* reactor.sweep;
        yield* worker.drain();
        assert.equal(yield* Queue.size(detailReads), 1);
        assert.lengthOf(yield* wakes, 2);

        // The push triggers an immediate read, but the host still serves the previous
        // commit and now reports its checks passing.
        yield* Queue.clear(detailReads);
        checks = [
          { name: "lint", status: "success", description: null, url: null, required: true },
        ];
        const push = (id: string) =>
          orchestrator.dispatch({
            type: "thread.pull-request-watch.checks-reopen",
            commandId: CommandId.make(id),
            threadId,
            afterPush: true,
          });
        yield* push("pr-watch-host-event-push");
        yield* Queue.take(detailReads);
        // The second push still needs protection after the first one's grace expires.
        yield* TestClock.adjust("25 seconds");
        yield* push("pr-watch-second-push");
        yield* TestClock.adjust("6 seconds");
        yield* reactor.sweep;
        const watch = Effect.map(
          orchestrator.getThreadShell(threadId),
          (thread) => thread?.pullRequests?.[0]?.watch,
        );
        assert.isUndefined((yield* watch)?.checksPending);
        assert.lengthOf(yield* wakes, 2);

        headSha = "bbbbbbbbbb";
        checks = [
          { name: "lint", status: "pending", description: null, url: null, required: true },
        ];
        yield* reactor.sweep;
        assert.equal((yield* watch)?.headSha, headSha);
        assert.isTrue((yield* watch)?.checksPending);

        // A push to another branch will never change this pull request's head.
        yield* push("pr-watch-other-branch");
        checks = [
          { name: "lint", status: "success", description: null, url: null, required: true },
        ];
        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        assert.isFalse((yield* watch)?.checksPending);

        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-watch-host-event-end"),
          threadId,
          ...key,
          watching: false,
        });
      }),
  );

  const wakeCases = ["single page", "page failure", "top-level truncated"];
  it.effect.each(wakeCases)("wakes a watched thread once: %s", (mode) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`runtime-pull-request-watch-wake-${mode}`);
      const projectId = ProjectId.make(`pr-watch-wake-project-${mode}`);
      yield* seedProject({
        projectId,
        title: "Watch wake",
        workspaceRoot: "/workspace/watch",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`pr-watch-wake-create-${mode}`),
        threadId,
        projectId,
        title: "Watch wake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
      const url = "https://github.com/pingdotgg/t3code/pull/7";
      yield* orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make(`pr-watch-wake-link-${mode}`),
        threadId,
        ...key,
        url,
        source: "agent",
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`pr-watch-wake-start-${mode}`),
        threadId,
        ...key,
        watching: true,
      });

      const at = "2026-10-02T12:00:00.000Z";
      const detail = watchedPullRequestDetail({ projectId, number: key.number, at });
      const initialWatch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.isDefined(initialWatch);
      const remarkAt = (seconds: number) =>
        DateTime.formatIso(
          DateTime.makeUnsafe(Date.parse(initialWatch.remarksThrough) + seconds * 1_000),
        );
      const remark: PullRequestComment = {
        id: "review-1",
        kind: "review-comment",
        author: { login: "reviewer", name: null, avatarUrl: null },
        body: "One more thing.",
        createdAt: remarkAt(3),
        url: null,
        path: "src/index.ts",
        reviewState: null,
      };
      const firstTen = Array.from({ length: 10 }, (_, index) => ({
        ...remark,
        id: `old-${index}`,
        createdAt: "1900-01-01T00:00:00.000Z",
      }));
      const eleventh = {
        ...remark,
        id: "reply-11",
        body: "Eleventh reply.",
        createdAt: remarkAt(1),
      };
      const twelfth = {
        ...remark,
        id: "reply-12",
        body: "Twelfth reply.",
        createdAt: remarkAt(2),
      };
      const incomplete = mode !== "single page" && mode !== "paginated" && mode !== "hidden reply";
      const overflow = mode === "top-level truncated";
      const cursors: Array<string | null> = [];
      let recovering = false;
      let pagesRead = 0;
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: () => Effect.succeed(detail),
              activity: (ref, read) => {
                if (overflow && ref.projectId === projectId) {
                  cursors.push(typeof read === "object" ? read.commentsAfter : null);
                }
                if (typeof read === "object") {
                  if (ref.projectId === projectId && cursors.length === 3) {
                    return Effect.fail(
                      new PullRequestOperationError({
                        operation: "activity",
                        detail: "Page unavailable",
                      }),
                    );
                  }
                  const middle = read.commentsAfter === "1000";
                  const last = {
                    ...remark,
                    id: "last",
                    body: "Last page.",
                    createdAt: eleventh.createdAt,
                  };
                  return Effect.succeed({
                    comments: [middle ? remark : last],
                    commentCount: 1,
                    commentsTruncated: middle || !recovering,
                    reviewThreadsTruncated: false,
                    ...((middle || !recovering) && {
                      nextRemarks: { commentsAfter: middle ? "2000" : "1000", reviewsAfter: null },
                    }),
                    reviewThreads: [],
                    commits: [],
                  });
                }
                return Effect.succeed({
                  comments:
                    mode === "single page"
                      ? [remark]
                      : overflow
                        ? Array.from({ length: 1_000 }, (_, index) => ({
                            ...firstTen[0]!,
                            id: String(index),
                          }))
                        : [...firstTen, { ...remark, kind: "issue-comment" }],
                  commentCount: mode === "single page" ? 1 : 13,
                  commentsTruncated: mode !== "single page",
                  ...(overflow
                    ? {
                        remarksReadAt: Date.parse(remark.createdAt),
                        nextRemarks: { commentsAfter: "1000", reviewsAfter: null },
                      }
                    : {}),
                  reviewThreadsTruncated: mode === "thread list truncated" && !recovering,
                  reviewThreads:
                    mode === "single page"
                      ? []
                      : [
                          {
                            id: "review-thread",
                            path: "src/index.ts",
                            line: 1,
                            side: "right",
                            isResolved: false,
                            isOutdated: false,
                            comments: firstTen,
                            commentCount: mode === "hidden reply" ? 13 : 12,
                            nextCommentsCursor: "after-10",
                          },
                        ],
                  commits: [],
                });
              },
              threadComments: (input) => {
                pagesRead += 1;
                assert.equal(input.threadId, "review-thread");
                if (input.cursor === "after-10") {
                  return Effect.succeed({ comments: [eleventh], nextCursor: "after-11" });
                }
                assert.equal(input.cursor, "after-11");
                if (!recovering && mode === "page failure") {
                  return Effect.fail(
                    new PullRequestOperationError({
                      operation: "threadComments",
                      detail: "Page unavailable",
                    }),
                  );
                }
                if (!recovering && mode === "repeated cursor") {
                  return Effect.succeed({ comments: [eleventh], nextCursor: "after-11" });
                }
                if (!recovering && mode === "missing comments") {
                  return Effect.succeed({ comments: [], nextCursor: null });
                }
                return Effect.succeed({
                  comments: [eleventh, twelfth],
                  nextCursor: null,
                  ...(mode === "hidden reply" ? { hiddenCount: 1 } : {}),
                });
              },
            }),
          ),
        ),
      );
      if (overflow) {
        // The watch clock is behind the host. A failed continuation retries, a cycle restarts.
        for (const expected of [null, "1000", "2000"]) {
          yield* reactor.sweep;
          assert.equal(cursors.at(-1), expected);
        }
      }
      if (incomplete) {
        yield* reactor.sweep;
        const held = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
        assert.equal(held?.remarksThrough, initialWatch?.remarksThrough);
        assert.deepEqual(held?.remarkIds, initialWatch?.remarkIds);
        assert.deepEqual(held?.failedChecks, ["lint"]);
        const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
        assert.deepEqual(messages, []);
        yield* TestClock.adjust("1 millis");
        recovering = true;
      }
      yield* reactor.sweep;
      if (overflow) {
        yield* reactor.sweep;
        yield* reactor.sweep;
      }
      const pagesBefore = pagesRead;
      yield* reactor.sweep;
      assert.equal(pagesRead, pagesBefore);
      if (overflow) {
        assert.deepEqual(cursors, [null, "1000", "2000", "2000", null, "1000", "2000"]);
      }

      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(
        messages.flatMap((message) =>
          message.notification === undefined ? [] : [message.notification.summary],
        ),
        ["#7: new comments"],
      );
      if (mode !== "single page") {
        const wake = messages.at(-1);
        assert.include(wake?.text ?? "", overflow ? "4 new comments" : "3 new comments");
        assert.notInclude(wake?.text ?? "", "Eleventh reply.");
        assert.include(wake?.text ?? "", "reviewer");
      }
      const watch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.equal(watch?.remarksThrough, remark.createdAt);
      assert.deepEqual(watch?.remarkIds, [remark.id]);
      assert.deepEqual(
        { headSha: watch?.headSha, failedChecks: watch?.failedChecks, wakes: watch?.wakes },
        { headSha: "abc1234def", failedChecks: ["lint"], wakes: 1 },
      );
    }),
  );

  const createWatchedThread = Effect.fnUntraced(function* (name: string, reopened = false) {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make(`pr-wake-${name}`);
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`${threadId}-create`),
      threadId,
      projectId: ProjectId.make(`${threadId}-project`),
      title: "Watch wake",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: process.cwd(),
    });
    const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
    yield* orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make(`${threadId}-watch`),
      threadId,
      ...key,
      watching: true,
      link: { url: "https://github.com/pingdotgg/t3code/pull/7", source: "agent" },
    });
    let watch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
    assert.isDefined(watch);
    const snapshotSyncedAt = reopened
      ? DateTime.formatIso(yield* DateTime.now)
      : "2026-10-02T12:00:00.000Z";
    if (reopened) {
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make(`${threadId}-end-watch`),
        threadId,
        ...key,
        startedAt: watch.startedAt,
        watch: null,
      });
      yield* TestClock.adjust("1 millis");
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`${threadId}-rewatch`),
        threadId,
        ...key,
        watching: true,
      });
      watch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.isDefined(watch);
    }
    return { threadId, key, watch, snapshotSyncedAt };
  });

<<<<<<< ours
  const watchChat = (number: number) =>
||||||| base
  it.effect("combines new approvals behind a busy turn only for the same watched head", () =>
=======
  // regression: #68065 one slow host held the wakes of every other thread until the pass ended
  it.effect("wakes a thread while another thread's pull request is still being read", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const merged = yield* createWatchedThread("read-merged");
      const slow = yield* createWatchedThread("read-slow");
      const slowRead = yield* Deferred.make<void>();
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: ({ projectId, number }) => {
                const detail = watchedPullRequestDetail({
                  projectId,
                  number,
                  at: "2026-10-02T12:00:00.000Z",
                });
                return projectId === `${slow.threadId}-project`
                  ? Deferred.succeed(slowRead, undefined).pipe(
                      Effect.andThen(Effect.sleep("5 minutes")),
                      Effect.as(detail),
                    )
                  : Effect.succeed({ ...detail, state: "merged" as const });
              },
            }),
          ),
        ),
      );
      const wakes = Effect.map(
        orchestrator.getThreadRecords(merged.threadId, ["messages"]),
        ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
      );
      const sweep = yield* Effect.forkChild(reactor.sweep);
      yield* Deferred.await(slowRead);
      yield* TestClock.adjust("1 minute");
      const duringSlowRead = yield* wakes;
      yield* TestClock.adjust("5 minutes");
      yield* Fiber.join(sweep);

      assert.deepEqual(yield* wakes, ["#7: merged, stopped watching"]);
      assert.deepEqual(duringSlowRead, ["#7: merged, stopped watching"]);
    }),
  );

  it.effect("wakes a thread once for all its pull requests, after the slowest read", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId, key } = yield* createWatchedThread("read-both");
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`${threadId}-watch-second`),
        threadId,
        ...key,
        number: 8,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/8", source: "agent" },
      });
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: ({ projectId, number }) =>
                Effect.succeed({
                  ...watchedPullRequestDetail({
                    projectId,
                    number,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  state: "merged" as const,
                }).pipe(Effect.delay(number === 8 ? "5 minutes" : 0)),
            }),
          ),
        ),
      );
      const sweep = yield* Effect.forkChild(reactor.sweep);
      yield* TestClock.adjust("6 minutes");
      yield* Fiber.join(sweep);

      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      const wakes = messages.filter((message) => message.notification !== undefined);
      assert.lengthOf(wakes, 1);
      assert.include(wakes[0]?.text ?? "", "/pull/7");
      assert.include(wakes[0]?.text ?? "", "/pull/8");
    }),
  );

  it.effect("batches approvals and failures separately per watched head", () =>
>>>>>>> theirs
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make(`runtime-news-${number}`);
      const projectId = ProjectId.make(`news-project-${number}`);
      yield* seedProject({
        projectId,
        title: "Watch",
        workspaceRoot: `/workspace/news-${number}`,
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      let commands = 0;
      const next = () => CommandId.make(`news-${number}-${++commands}`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: next(),
        threadId,
        projectId,
        title: "Watch",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = (linked: number) => ({
        threadId,
        host: "github.com",
        repository: "acme/app",
        number: linked,
      });
      const link = (linked: number, source: "agent" | "manual") =>
        orchestrator.dispatch({
          type: "thread.pull-request.link",
          commandId: next(),
          ...key(linked),
          url: `https://github.com/acme/app/pull/${linked}`,
          source,
        });
      yield* link(number, "agent");
      const host = {
        state: "open" as "open" | "merged",
        checks: "success" as PullRequestCheck["status"],
        jobs: [] as readonly PullRequestCheck[],
        mergeability: "mergeable" as "mergeable" | "conflicting",
        comments: [] as ReadonlyArray<PullRequestComment>,
        unreadable: false,
        activityUnreadable: false,
        reads: 0,
      };
      const makeReactor = PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
<<<<<<< ours
              // A changed fingerprint makes the next sweep read, as a host's would.
              watchFingerprint: () =>
||||||| base
              watchFingerprint: () => Effect.succeed({ status: headSha, remarks: "" }),
              detail: () =>
=======
              watchFingerprint: () =>
                Effect.succeed({ status: JSON.stringify([headSha, checks]), remarks: "" }),
              detail: () =>
>>>>>>> theirs
                Effect.sync(() => ({
                  status: `${host.state} ${host.checks} ${host.mergeability} ${JSON.stringify(host.jobs)}`,
                  remarks: String(host.comments.length),
                })),
              detail: (reference) =>
                Effect.suspend(() => {
                  // Other tests leave watches behind, which this host is asked about too.
                  const mine = reference.number === number;
                  if (mine) host.reads++;
                  if (mine && host.unreadable) {
                    return Effect.fail(
                      new PullRequestOperationError({
                        operation: "detail",
                        detail: "Unavailable.",
                        cause: new PullRequestProviderError({
                          provider: SourceControlProviderKind.make("github"),
                          operation: "detail",
                          reason: "failed",
                          detail: "Unavailable.",
                        }),
                      }),
                    );
                  }
                  return Effect.succeed({
                    ...watchedPullRequestDetail({
                      projectId,
                      number: reference.number,
                      at: "2026-10-02T00:00:00.000Z",
                    }),
                    state: mine ? host.state : "open",
                    mergeability: mine ? host.mergeability : "mergeable",
                    checks: [
                      {
                        name: "lint",
                        status: mine ? host.checks : "success",
                        description: null,
                        url: null,
                      },
                      ...(mine ? host.jobs : []),
                    ],
                  });
                }),
              activity: (reference) =>
                Effect.suspend(() => {
                  const mine = reference.number === number;
                  if (mine && host.activityUnreadable) {
                    return Effect.fail(
                      new PullRequestOperationError({ operation: "activity", detail: "Gone." }),
                    );
                  }
                  const comments = mine ? host.comments : [];
                  return Effect.succeed({
                    comments,
                    commentCount: comments.length,
                    commentsTruncated: false,
                    reviewThreads: [],
                    commits: [],
                  });
                }),
            }),
          ),
        ),
      );
      let reactor = yield* makeReactor;
      yield* reactor.sweep;
      const records = orchestrator.getThreadRecords(threadId, ["runs", "messages"]);
      const wakeMessages = Effect.map(records, ({ messages }) =>
        messages.filter((message) => message.notification?.source.kind === "monitor"),
      );
      const activeRun = Effect.map(records, ({ runs }) =>
        runs.findLast((run) => run.completedAt === null),
      );
<<<<<<< ours
      /** The provider accepts the running turn's prompt. */
      const takeTurn = Effect.gen(function* () {
        const run = (yield* activeRun)!;
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`news-${number}-${++commands}`),
              type: "provider-turn.updated",
              threadId,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: {
                id: ProviderTurnId.make(`turn-${run.activeAttemptId}`),
                providerThreadId: run.providerThreadId!,
                nodeId: run.rootNodeId!,
                runAttemptId: run.activeAttemptId,
                nativeTurnRef: null,
                ordinal: ++commands,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
      });
      const endTurn = Effect.gen(function* () {
        const run = (yield* activeRun)!;
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`news-${number}-${++commands}`),
              type: "run.updated",
              threadId,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
        });
      });
      return {
        host,
        threadId,
        next,
        activeRun,
        eventSink,
        records,
        sweeps: (count: number) =>
          Effect.forEach(
            Array.from({ length: count }),
            () =>
              TestClock.adjust("2 minutes").pipe(
                Effect.andThen(Effect.suspend(() => reactor.sweep)),
              ),
            { discard: true },
          ),
        restart: Effect.map(makeReactor, (made) => {
          reactor = made;
        }),
        busy: Effect.suspend(() => {
          const id = next();
          return orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: id,
            threadId,
            messageId: MessageId.make(id),
            text: "Work.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
        }),
        takeTurn,
        /** The provider rejects the prompt of a turn it had announced. */
        rejectPrompt: Effect.gen(function* () {
          const run = (yield* activeRun)!;
          const now = yield* DateTime.now;
          const turn = (yield* orchestrator.getThreadRecords(threadId, [
            "providerTurns",
          ])).providerTurns.find((entry) => entry.runAttemptId === run.activeAttemptId)!;
          const event = () => ({
            id: EventId.make(`news-${number}-${++commands}`),
            threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
          });
          yield* eventSink.write({
            events: [
              {
                ...event(),
                type: "provider-turn.updated",
                payload: { ...turn, status: "failed", completedAt: now, promptDropped: true },
              },
              {
                ...event(),
                type: "run.updated",
                payload: { ...run, status: "failed", completedAt: now },
              },
            ],
          });
        }),
        endTurn,
        answer: takeTurn.pipe(Effect.andThen(endTurn)),
        comment: (id: string, said: { login?: string; reviewState?: string; body?: string } = {}) =>
          Effect.map(DateTime.now, (now) => {
            host.comments = [
              ...host.comments,
              {
                id,
                kind: "review",
                body: said.body ?? `Please fix ${id}`,
                author: { login: said.login ?? "reviewer", name: null, avatarUrl: null },
                createdAt: DateTime.formatIso(now),
                url: `https://github.com/acme/app/pull/${number}#${id}`,
                path: null,
                reviewState: said.reviewState ?? "COMMENTED",
              },
            ];
          }),
        wakes: Effect.map(wakeMessages, (messages) => messages.length),
        summaries: Effect.map(wakeMessages, (messages) =>
          messages.map((message) => message.notification?.summary),
        ),
        text: Effect.map(wakeMessages, (messages) =>
          messages.map((message) => message.text).join("\n"),
        ),
        queued: Effect.map(
          records,
          ({ runs }) => runs.filter((run) => run.status === "queued").length,
        ),
        told: sql<{
          happening_key: string;
        }>`SELECT happening_key FROM thread_news WHERE thread_id = ${threadId} AND state = 'told'`,
        rows: sql<{
          state: string;
          tries: number;
          message_id: string;
          command_id: string;
        }>`SELECT * FROM thread_news WHERE thread_id = ${threadId} ORDER BY id`,
      };
    });

  it.effect("queues nothing for a chat busy for hours, then tells it once", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(42);
      yield* chat.busy;
      yield* chat.takeTurn;
      chat.host.checks = "failure";
      yield* TestClock.adjust("3 hours");
      yield* chat.sweeps(1);
      assert.equal(yield* chat.wakes, 0);
      assert.equal(yield* chat.queued, 0);
      // News that stopped being true while the chat was busy is never told.
      chat.host.mergeability = "conflicting";
      yield* chat.sweeps(2);
      chat.host.mergeability = "mergeable";
      yield* chat.sweeps(1);
      yield* chat.endTurn;
      yield* chat.sweeps(1);
      assert.deepEqual(yield* chat.summaries, ["#42: checks failed"]);
      yield* chat.answer;
      yield* chat.sweeps(4);
      assert.equal(yield* chat.wakes, 1);
    }),
  );

  it.effect("counts news told only once a provider turn exists for its wake", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(43);
      chat.host.checks = "failure";
      yield* chat.sweeps(3);
      assert.equal(yield* chat.wakes, 1);
      assert.deepEqual(yield* chat.told, []);
      // The turn never reaches the provider, again and again.
      yield* chat.endTurn;
      yield* chat.sweeps(1);
      yield* chat.endTurn;
      yield* chat.sweeps(1);
      yield* chat.endTurn;
      assert.equal(yield* chat.wakes, 3);
      // Past three tries it is paced, not dropped.
      yield* TestClock.adjust("40 minutes");
      yield* chat.sweeps(1);
      assert.equal(yield* chat.wakes, 3);
      yield* TestClock.adjust("30 minutes");
      yield* chat.sweeps(1);
      assert.equal(yield* chat.wakes, 4);
      assert.deepEqual(yield* chat.told, []);
      // A turn still running may yet have its prompt rejected.
      yield* chat.takeTurn;
      yield* chat.sweeps(1);
      assert.deepEqual(yield* chat.told, []);
      yield* chat.endTurn;
      yield* chat.sweeps(1);
      assert.equal((yield* chat.told)?.length, 1);
      yield* TestClock.adjust("2 hours");
      yield* chat.sweeps(1);
      assert.equal(yield* chat.wakes, 4);
    }),
  );

  it.effect("keeps what a running wake said when more news arrives during it", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(44);
      chat.host.checks = "failure";
      yield* chat.sweeps(3);
      yield* chat.takeTurn;
      chat.host.mergeability = "conflicting";
      yield* chat.sweeps(3);
      assert.equal(yield* chat.queued, 0);
      yield* chat.endTurn;
      yield* chat.sweeps(3);
      assert.deepEqual(yield* chat.summaries, ["#44: checks failed", "#44: merge conflict"]);
    }),
  );

  it.effect("survives a restart between the news and the wake, and after it", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(45);
      chat.host.checks = "failure";
      yield* chat.sweeps(1);
      yield* chat.restart;
      yield* chat.sweeps(3);
      assert.equal(yield* chat.wakes, 1);
      yield* chat.answer;
      // Restarted before a sweep noted the turn that took the wake.
      yield* chat.restart;
      yield* chat.sweeps(6);
      assert.equal(yield* chat.wakes, 1);
      assert.equal((yield* chat.told)?.length, 1);
    }),
  );

  it.effect("retries a dropped prompt and clears only the watch's overdue wait", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(47);
      const engine = yield* Orchestrator.OrchestratorV2;
      const { thread } = yield* chat.records;
      const at = DateTime.formatIso(yield* DateTime.now);
      const wait = {
        taskId: pullRequestWatchTaskId(thread.pullRequests![0]!),
        since: at,
        toldAt: at,
      };
      const other = { ...wait, taskId: "another" };
      yield* engine.dispatch({
        type: "thread.waits.sync",
        commandId: chat.next(),
        threadId: chat.threadId,
        before: [],
        waits: [wait, other],
      });
      chat.host.checks = "failure";
      yield* chat.sweeps(1);
      assert.deepEqual((yield* chat.records).thread.waits, [other]);
      yield* chat.takeTurn;
      yield* chat.rejectPrompt;
      yield* chat.restart;
      yield* chat.sweeps(1);
      assert.equal(yield* chat.wakes, 2);
      assert.notInclude(yield* chat.text, "You may have had this already");
      yield* chat.answer;
      yield* chat.sweeps(1);
      assert.lengthOf(yield* chat.told, 1);
    }),
  );

  it.effect("keeps comment links through a merge even when the last comments read failed", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(48);
      yield* chat.busy;
      yield* chat.comment("discussion-7");
      yield* chat.sweeps(1);
      chat.host.state = "merged";
      chat.host.activityUnreadable = true;
      yield* chat.sweeps(1);
      assert.equal(yield* chat.queued, 0);
      yield* chat.answer;
      yield* chat.restart;
      yield* chat.sweeps(1);
      assert.equal(yield* chat.wakes, 1);
      assert.include(yield* chat.text, "#discussion-7");
      assert.notInclude(yield* chat.text, "Please fix");
      assert.include(yield* chat.text, "merged into main");
      yield* chat.answer;
      yield* chat.sweeps(1);
      assert.lengthOf(yield* chat.told, 2);
    }),
  );

  it.effect("holds delivery and reads after a user Stop until another turn", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(49);
      const engine = yield* Orchestrator.OrchestratorV2;
      yield* chat.busy;
      chat.host.checks = "failure";
      yield* chat.sweeps(1);
      const reads = chat.host.reads;
      yield* engine.dispatch({
        type: "run.interrupt",
        threadId: chat.threadId,
        commandId: chat.next(),
        runId: (yield* chat.activeRun)!.id,
      });
      yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
      yield* chat.sweeps(2);
      assert.equal(chat.host.reads, reads);
      assert.equal(yield* chat.wakes, 0);
      yield* chat.busy;
      yield* chat.answer;
      yield* chat.sweeps(1);
      assert.equal(yield* chat.wakes, 1);
    }),
  );

  it.effect("does not settle over pending news, but a manual settlement drops it", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(50);
      const engine = yield* Orchestrator.OrchestratorV2;
      yield* chat.busy;
      chat.host.state = "merged";
      yield* chat.sweeps(1);
      yield* chat.answer;
      const now = yield* DateTime.now;
      yield* engine
        .dispatch({
          type: "thread.auto-settle",
          commandId: chat.next(),
          threadId: chat.threadId,
          snapshotAt: now,
          settledAt: now,
        })
        .pipe(Effect.ignore);
      assert.isNull((yield* chat.records).thread.settledAt);
      assert.equal((yield* chat.rows)[0]?.state, "waiting");
      yield* engine.dispatch({
        type: "thread.settle",
        commandId: chat.next(),
        threadId: chat.threadId,
      });
      assert.equal((yield* chat.rows)[0]?.state, "dropped");
    }),
  );

  it.effect("rolls back the watch when storing the news fails", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(51);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TEMP TRIGGER refuse_news BEFORE INSERT ON thread_news BEGIN SELECT RAISE(ABORT,'refused'); END`;
      chat.host.checks = "failure";
      yield* chat.sweeps(1).pipe(Effect.ensuring(sql`DROP TRIGGER refuse_news`.pipe(Effect.orDie)));
      assert.deepEqual((yield* chat.records).thread.pullRequests![0]?.watch?.failedChecks, []);
      yield* chat.sweeps(1);
      assert.equal(yield* chat.wakes, 1);
    }),
  );

  it.effect("two recovery callers reuse the claim after a crash before send", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(52);
      const sql = yield* SqlClient.SqlClient;
      yield* chat.busy;
      chat.host.checks = "failure";
      yield* chat.sweeps(1);
      yield* chat.answer;
      yield* sql`UPDATE thread_news SET state='sent',tries=1,command_id='claimed-command',message_id='claimed-message' WHERE thread_id=${chat.threadId}`;
      yield* chat.restart;
      const delivery = yield* ThreadNews.make.pipe(Effect.provide(NodeCrypto.layer));
      yield* Effect.all([chat.sweeps(1), delivery.drain()], { concurrency: 2 });
      assert.equal(yield* chat.wakes, 1);
      assert.equal((yield* chat.activeRun)?.userMessageId, "claimed-message");
      assert.lengthOf(
        yield* sql`SELECT 1 FROM orchestration_command_receipts WHERE command_id='claimed-command'`,
        1,
      );
      yield* chat.restart;
      yield* chat.sweeps(1);
      assert.equal(yield* chat.wakes, 1);
      assert.equal((yield* chat.rows)[0]?.state, "sent");
    }),
  );

  it.effect(
    "a resumed attempt can take the message even when a later attempt drops its prompt",
    () =>
      Effect.gen(function* () {
        const chat = yield* watchChat(53);
        const engine = yield* Orchestrator.OrchestratorV2;
        chat.host.checks = "failure";
        yield* chat.sweeps(1);
        const run = (yield* chat.activeRun)!;
        const [original] = (yield* engine.getThreadRecords(chat.threadId, ["attempts"])).attempts;
        const now = yield* DateTime.now;
        const resume = Effect.fnUntraced(function* (ordinal: number) {
          const id = RunAttemptId.make(`resume-${ordinal}`);
          const event = () => ({
            id: EventId.make(chat.next()),
            threadId: chat.threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
          });
          yield* chat.eventSink.write({
            events: [
              {
                ...event(),
                type: "run-attempt.updated",
                payload: { ...original!, id, attemptOrdinal: ordinal, reason: "provider_recovery" },
              },
              { ...event(), type: "run.updated", payload: { ...run, activeAttemptId: id } },
            ],
          });
        });
        yield* resume(2);
        yield* chat.takeTurn;
        yield* chat.restart;
        yield* chat.sweeps(1);
        assert.equal((yield* chat.rows)[0]?.state, "sent");
        yield* resume(3);
        yield* chat.takeTurn;
        yield* chat.rejectPrompt;
        yield* chat.sweeps(1);
        assert.equal(yield* chat.wakes, 1);
        assert.lengthOf(yield* chat.told, 1);
      }),
  );

  it.effect("warns before repeating a handoff with no provider receipt", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(54);
      const engine = yield* Orchestrator.OrchestratorV2;
      chat.host.checks = "failure";
      yield* chat.sweeps(1);
      const run = (yield* chat.activeRun)!;
      const [attempt] = (yield* engine.getThreadRecords(chat.threadId, ["attempts"])).attempts;
      yield* chat.eventSink.write({
        events: [
          {
            type: "run-attempt.updated",
            id: EventId.make(chat.next()),
            threadId: chat.threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: yield* DateTime.now,
            payload: { ...attempt!, promptHandoff: "sent" },
          },
        ],
      });
      yield* chat.endTurn;
      yield* chat.restart;
      yield* chat.sweeps(1);
      assert.equal(yield* chat.wakes, 2);
      assert.match((yield* chat.records).messages.at(-1)!.text, /^You may have had this already/);
    }),
  );

  it.effect("a turn starting after the claim leaves all news waiting without spending a try", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(55);
      yield* chat.busy;
      chat.host.checks = "failure";
      chat.host.mergeability = "conflicting";
      yield* chat.sweeps(1);
      yield* chat.answer;
      const engine = yield* Orchestrator.OrchestratorV2;
      const delivery = yield* ThreadNews.make.pipe(
        Effect.provide(NodeCrypto.layer),
        Effect.provideService(
          Orchestrator.OrchestratorV2,
          Orchestrator.OrchestratorV2.of({
            ...engine,
            dispatch: (command) =>
              command.type === "message.dispatch" && command.threadId === chat.threadId
                ? chat.busy.pipe(
                    Effect.provideService(Orchestrator.NewsClaim, undefined),
                    Effect.andThen(engine.dispatch(command)),
                  )
                : engine.dispatch(command),
          }),
        ),
      );
      yield* delivery.drain();
      assert.equal(yield* chat.queued, 0);
      assert.deepEqual(
        (yield* chat.rows).map((row) => [row.state, row.tries]),
        [
          ["waiting", 0],
          ["waiting", 0],
        ],
      );
      yield* chat.answer;
      yield* chat.sweeps(1);
      assert.deepEqual(yield* chat.summaries, ["#55: checks failed, merge conflict"]);
    }),
  );

  it.effect("delivers the tenth comment and goodbye once after a busy turn and rejection", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(56);
      for (let i = 0; i < 9; i++) {
        yield* chat.comment("note-" + i);
        yield* chat.sweeps(1);
        yield* chat.answer;
      }
      yield* chat.busy;
      yield* chat.comment("last-comment");
      yield* chat.sweeps(1);
      assert.isUndefined((yield* chat.records).thread.pullRequests![0]?.watch);
      assert.equal(yield* chat.queued, 0);
      yield* chat.answer;
      yield* chat.restart;
      yield* chat.sweeps(1);
      yield* chat.takeTurn;
      yield* chat.rejectPrompt;
      yield* chat.sweeps(1);
      const text = (yield* chat.records).messages.at(-1)!.text;
      assert.include(text, "#last-comment");
      assert.include(text, "stopped watching after 10");
      yield* chat.answer;
      yield* chat.comment("past-limit", { reviewState: "CHANGES_REQUESTED" });
      chat.host.mergeability = "conflicting";
      yield* chat.sweeps(1);
      chat.host.state = "merged";
      yield* chat.sweeps(1);
      assert.notInclude(yield* chat.text, "past-limit");
      assert.equal(yield* chat.wakes, 11);
      assert.lengthOf(yield* chat.told, 10);
    }),
  );

  const job = (name: string, status: PullRequestCheck["status"]) => ({
    name,
    status,
    description: null,
    url: `https://github.com/acme/app/actions/runs/${name === "build" ? 10 : 20}`,
  });

  it.effect.each(["passed", "finished"] as const)(
    "holds a waiting %s report through a brief rerun",
    (which) =>
      Effect.gen(function* () {
        const chat = yield* watchChat(which === "passed" ? 66 : 67);
        chat.host.checks = "failure";
        chat.host.jobs = [job("build", "pending")];
        yield* chat.sweeps(1);
        yield* chat.answer;
        yield* chat.busy;
        if (which === "passed") chat.host.checks = "success";
        else {
          chat.host.jobs = [job("build", "pending"), job("test", "failure")];
          yield* chat.sweeps(1);
        }
        const done = [
          job("build", "success"),
          ...(which === "finished" ? [job("test", "failure")] : []),
        ];
        chat.host.jobs = done;
        yield* chat.sweeps(1);
        chat.host.jobs = [job("build", "pending"), ...done.slice(1)];
        yield* chat.answer;
        yield* chat.sweeps(1);
        assert.equal(yield* chat.wakes, 1);
        assert.equal((yield* chat.rows).at(-1)?.state, "waiting");
        chat.host.jobs = done;
        yield* chat.sweeps(1);
        assert.equal(yield* chat.wakes, 2);
        const text = (yield* chat.records).messages.at(-1)!.text;
        assert.include(text, which === "passed" ? "checks passed" : "Every check has finished");
        if (which === "finished") assert.include(text, "test");
        yield* chat.answer;
        yield* chat.sweeps(2);
        assert.equal(yield* chat.wakes, 2);
      }),
  );

  it.effect("tells a new approval for the same workflow after it finished", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(68);
      for (const status of ["action-required", "success", "action-required"] as const) {
        chat.host.jobs = [job("build", status)];
        yield* chat.sweeps(1);
        if (yield* chat.activeRun) yield* chat.answer;
      }
      yield* chat.sweeps(1);
      const summaries = yield* chat.summaries;
      assert.lengthOf(
        summaries.filter((entry) => entry?.includes("approval")),
        2,
      );
    }),
  );

  it.effect("reports a new hour of stuck checks when only one job is left", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(69);
      for (const status of ["pending", "success"] as const) {
        chat.host.jobs = [job("build", "pending"), job("test", status)];
        yield* chat.sweeps(1);
        yield* TestClock.adjust("1 hour");
        yield* chat.sweeps(1);
        if (yield* chat.activeRun) yield* chat.answer;
      }
      yield* chat.sweeps(1);
      assert.deepEqual(yield* chat.summaries, ["#69: checks stuck", "#69: checks stuck"]);
    }),
  );

  it.effect("reports a failure returning on the same commit around its turn", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(57);
      chat.host.checks = "failure";
      yield* chat.sweeps(1);
      yield* chat.takeTurn;
      chat.host.checks = "success";
      yield* chat.sweeps(1);
      chat.host.checks = "failure";
      yield* chat.sweeps(1);
      yield* chat.endTurn;
      yield* chat.sweeps(1);
      assert.deepEqual(yield* chat.summaries, ["#57: checks failed", "#57: checks failed"]);
      yield* chat.answer;
      chat.host.checks = "success";
      yield* chat.sweeps(1);
      yield* chat.answer;
      chat.host.checks = "failure";
      yield* chat.sweeps(1);
      assert.deepEqual(yield* chat.summaries, [
        "#57: checks failed",
        "#57: checks failed",
        "#57: checks passed",
        "#57: checks failed",
      ]);
    }),
  );

  it.effect("a merge and comments first seen in the same read survive a busy chat", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(58);
      yield* chat.busy;
      yield* chat.comment("last-words");
      chat.host.state = "merged";
      yield* chat.sweeps(1);
      yield* chat.answer;
      yield* chat.sweeps(1);
      assert.equal(yield* chat.wakes, 1);
      assert.include(yield* chat.text, "#last-words");
      assert.include(yield* chat.text, "merged into main");
    }),
  );

  it.effect("a temporary read failure never ends the watch", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(59);
      chat.host.unreadable = true;
      chat.host.checks = "failure";
      yield* chat.sweeps(12);
      const reads = chat.host.reads;
      yield* chat.sweeps(8);
      assert.equal(chat.host.reads, reads);
      assert.equal(yield* chat.wakes, 0);
      assert.isDefined((yield* chat.records).thread.pullRequests![0]?.watch);
      chat.host.unreadable = false;
      yield* TestClock.adjust("1 hour");
      yield* chat.sweeps(1);
      assert.equal(yield* chat.wakes, 1);
    }),
  );

  it.effect("holds a run through restart recovery, even past the retry time", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(60);
      chat.host.checks = "failure";
      yield* chat.sweeps(1);
      const run = (yield* chat.activeRun)!;
      const update = (held: boolean) =>
        Effect.gen(function* () {
          yield* chat.eventSink.write({
            events: [
              {
                id: EventId.make(chat.next()),
                type: "run.updated",
                threadId: chat.threadId,
                runId: run.id,
                providerInstanceId: run.providerInstanceId,
                occurredAt: yield* DateTime.now,
                payload: held
                  ? { ...run, status: "queued", queueHeld: true, queueHeldByRestart: "maybe-sent" }
                  : run,
              },
            ],
          });
        });
      yield* update(true);
      yield* chat.restart;
      yield* TestClock.adjust("2 hours");
      yield* chat.sweeps(1);
      assert.equal(yield* chat.wakes, 1);
      assert.equal((yield* chat.rows)[0]?.state, "sent");
      yield* update(false);
      yield* chat.answer;
      yield* chat.sweeps(1);
      assert.lengthOf(yield* chat.told, 1);
    }),
  );

  it.effect("drops waiting comments when the person stops watching", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(61);
      const engine = yield* Orchestrator.OrchestratorV2;
      yield* chat.busy;
      yield* chat.comment("forget-me");
      yield* chat.sweeps(1);
      assert.equal((yield* chat.rows)[0]?.state, "waiting");
      yield* engine.dispatch({
        type: "thread.pull-request.watch",
        commandId: chat.next(),
        threadId: chat.threadId,
        host: "github.com",
        repository: "acme/app",
        number: 61,
        watching: false,
      });
      yield* chat.answer;
      yield* chat.sweeps(1);
      assert.equal(yield* chat.wakes, 0);
      assert.equal((yield* chat.rows)[0]?.state, "dropped");
    }),
  );

  it.effect("reports only the latest failure that still holds at delivery", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(62);
      yield* chat.busy;
      for (const status of ["failure", "success", "failure"] as const) {
        chat.host.checks = status;
        yield* chat.sweeps(1);
      }
      yield* chat.answer;
      yield* chat.sweeps(1);
      const text = yield* chat.text;
      assert.lengthOf(text.match(/lint/g) ?? [], 1);
      assert.isTrue(text.startsWith("Update on pull request #62"));
    }),
  );

  it.effect(
    "combines host reviews, a failure and a conflict, leaving the agent's own review out",
    () =>
      Effect.gen(function* () {
        const chat = yield* watchChat(41);
        yield* chat.busy;
        yield* chat.comment("own", { login: "agent-user", reviewState: "CHANGES_REQUESTED" });
        yield* chat.comment("bot", { login: "reviewer[bot]" });
        yield* chat.comment("approval", { reviewState: "APPROVED", body: "" });
        chat.host.checks = "failure";
        yield* chat.sweeps(1);
        chat.host.mergeability = "conflicting";
        yield* chat.sweeps(1);
        yield* chat.answer;
        yield* chat.sweeps(1);
        const text = yield* chat.text;
        assert.notInclude(text, "#own");
        assert.include(text, "#bot");
        assert.include(text, "approved");
        assert.include(text, "lint");
        assert.include(text, "conflicts with");
        yield* chat.answer;
        yield* chat.sweeps(2);
        assert.equal(yield* chat.wakes, 1);
      }),
  );

  it.effect.each(["thread.archive", "thread.delete"] as const)("drops waiting news on %s", (type) =>
    Effect.gen(function* () {
      const chat = yield* watchChat(type === "thread.archive" ? 63 : 64);
      const engine = yield* Orchestrator.OrchestratorV2;
      yield* chat.busy;
      yield* chat.comment("gone");
      yield* chat.sweeps(1);
      yield* chat.answer;
      assert.equal((yield* chat.rows)[0]?.state, "waiting");
      yield* engine.dispatch({ type, commandId: chat.next(), threadId: chat.threadId });
      assert.equal((yield* chat.rows)[0]?.state, "dropped");
    }),
  );

  it.effect("startup keeps recent told keys and expires those older than 90 days", () =>
    Effect.gen(function* () {
      const chat = yield* watchChat(65);
      const sql = yield* SqlClient.SqlClient;
      for (const id of ["old", "recent"]) {
        yield* chat.comment(id);
        yield* chat.sweeps(1);
        yield* chat.answer;
        yield* chat.sweeps(1);
        const days = id === "old" ? 91 : 89;
        yield* sql`UPDATE thread_news SET finished_at=finished_at-${days * 86400000} WHERE thread_id=${chat.threadId} AND happening_key LIKE ${`%${id}%`}`;
      }
      assert.lengthOf(yield* chat.told, 2);
      const delivery = yield* ThreadNews.make.pipe(Effect.provide(NodeCrypto.layer));
      yield* delivery.start();
      yield* TestClock.adjust("1 minute");
      const rows = yield* chat.told;
      assert.lengthOf(rows, 1);
      assert.include(rows[0]?.happening_key, "recent");
    }).pipe(Effect.scoped),
  );

  it.effect("combines new approvals behind a busy turn only for the same watched head", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId, key } = yield* createWatchedThread("approval-batches");
      let headSha = "aaaaaaaaaa";
      let checks: PullRequestDetail["checks"] = [];
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              watchFingerprint: () => Effect.succeed({ status: headSha, remarks: "" }),
              detail: () =>
                Effect.sync(() => ({
                  ...watchedPullRequestDetail({
                    projectId: ProjectId.make(`${threadId}-project`),
                    number: key.number,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  headSha,
                  checks,
                })),
            }),
          ),
        ),
      );
      const approval = (name: string) => ({
        name,
        status: "action-required" as const,
        description: null,
        url: null,
      });
      // Keep the first notification active while the next two arrive in separate sweeps.
      checks = [approval("Build")];
      yield* reactor.sweep;
      checks = [approval("Test")];
      yield* reactor.sweep;
      checks = [approval("Test"), approval("Preview")];
      yield* reactor.sweep;
      const notices = Effect.map(
        orchestrator.getThreadRecords(threadId, ["runs", "messages"]),
        ({ runs, messages }) =>
          runs.map((run) => ({
            status: run.status,
            text: messages.find((message) => message.id === run.userMessageId)?.text ?? "",
          })),
      );
      const pending = yield* notices;
      assert.deepEqual(
        pending.map((notice) => notice.status),
        ["starting"],
      );
      assert.include(pending[0]!.text, "Build");
      assert.notInclude(pending[0]!.text, "Preview");
      yield* answerNews(threadId);
      yield* reactor.sweep;
      const batched = yield* notices;
      assert.lengthOf(batched, 2);
      assert.include(batched[1]!.text, "Test");
      assert.include(batched[1]!.text, "Preview");
      assert.notInclude(batched[1]!.text, "Build");
      checks = [approval("Old head")];
      yield* reactor.sweep;
      yield* answerNews(threadId);
      headSha = "bbbbbbbbbb";
      checks = [approval("Deploy")];
      yield* reactor.sweep;
      const pushed = yield* notices;
      assert.lengthOf(pushed, 3);
      assert.include(pushed[2]!.text, "Deploy");
      assert.notInclude(pushed[2]!.text, "Old head");
    }),
  );

  it.effect("forgets the synced head on a push, so a watch started again cannot match it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { threadId, key } = yield* createWatchedThread("push-rewatch");
      const watching = (name: string, on: boolean) =>
        orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`${threadId}-${name}`),
          threadId,
          ...key,
          watching: on,
        });
      yield* orchestrator.dispatch({
        type: "thread.pull-request-link.sync",
        commandId: CommandId.make(`${threadId}-snapshot`),
        threadId,
        ...key,
        snapshot: {
          state: "open",
          title: "Watched pull request",
          headBranch: "feature",
          headSha: "aaaaaaaaaa",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: "2026-08-02T00:00:00.000Z",
        },
        stack: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.checks-reopen",
        commandId: CommandId.make(`${threadId}-push`),
        threadId,
        afterPush: true,
      });
      yield* watching("stop", false);
      yield* watching("again", true);

      const link = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0];
      assert.isDefined(link?.watch);
      assert.isDefined(link?.pushedAt);
      assert.isUndefined(link?.snapshot?.headSha);
||||||| base
      assert.include(pending[0]!.text, "Build");
      assert.notInclude(pending[0]!.text, "Preview");
      assert.include(pending[1]!.text, "Test");
      assert.include(pending[1]!.text, "Preview");
      assert.notInclude(pending[1]!.text, "Build");

      checks = Array.from({ length: 28 }, (_, index) => approval(`Job ${index}`));
      yield* reactor.sweep;
      const batched = yield* notices;
      assert.lengthOf(batched, 2);
      assert.include(batched[1]!.text, "and 20 more");

      headSha = "bbbbbbbbbb";
      checks = [approval("Deploy")];
      yield* reactor.sweep;
      const pushed = yield* notices;
      assert.lengthOf(pushed, 3);
      assert.include(pushed[2]!.text, "Deploy");
      assert.notInclude(pushed[2]!.text, "Preview");
    }),
  );

=======
      assert.include(pending[0]!.text, "Build");
      assert.notInclude(pending[0]!.text, "Preview");
      assert.include(pending[1]!.text, "Test");
      assert.include(pending[1]!.text, "Preview");
      assert.notInclude(pending[1]!.text, "Build");

      checks = Array.from({ length: 28 }, (_, index) => approval(`Job ${index}`));
      yield* reactor.sweep;
      const batched = yield* notices;
      assert.lengthOf(batched, 2);
      assert.include(batched[1]!.text, "and 20 more");

      headSha = "bbbbbbbbbb";
      checks = [approval("Deploy")];
      yield* reactor.sweep;
      const pushed = yield* notices;
      assert.lengthOf(pushed, 3);
      assert.include(pushed[2]!.text, "Deploy");
      assert.notInclude(pushed[2]!.text, "Preview");

      const failure = (name: string, attemptId: string) => ({
        name,
        status: "failure" as const,
        description: null,
        attemptId,
        url: `https://github.com/o/r/actions/runs/1/job/${attemptId}`,
      });
      const pendingJob = { ...approval("Deploy"), status: "pending" as const };
      checks = [failure("Lint", "1"), pendingJob];
      yield* reactor.sweep;
      checks = [failure("Lint", "1"), failure("Test", "2"), pendingJob];
      yield* reactor.sweep;
      const red = yield* notices;
      assert.lengthOf(red, 4);
      assert.deepEqual(red.slice(0, 3), pushed);
      assert.include(red[3]!.text, "/job/1");
      assert.include(red[3]!.text, "/job/2");

      const others = [
        { ...approval("Lint"), status: "failure" as const, url: "https://ci.example/lint" },
        ...Array.from({ length: 9 }, (_, i) => failure(`Job ${i}`, String(60 + i))),
      ];
      checks = [...others, failure("Lint", "3"), failure("Test", "2"), pendingJob];
      yield* reactor.sweep;
      checks = [...others, failure("Lint", "4"), failure("Test", "2"), pendingJob];
      yield* reactor.sweep;
      // The final read must keep the recent retry above the cutoff even in host order.
      checks = [...others, failure("Lint", "4"), { ...pendingJob, status: "success" }];
      yield* reactor.sweep;
      const retried = yield* notices;
      assert.lengthOf(retried, 4);
      assert.include(retried[3]!.text, "1 passed, 11 still failing");
      assert.include(retried[3]!.text, "/job/4");
      assert.include(retried[3]!.text, "/job/68");
      assert.notInclude(retried[3]!.text, "https://ci.example/lint");
      assert.include(retried[3]!.text, "and 1 more");
      assert.notInclude(retried[3]!.text, "/job/3");
      assert.notInclude(retried[3]!.text, "/job/2");

      headSha = "cccccccccc";
      checks = [failure("Deploy", "5")];
      yield* reactor.sweep;
      const next = yield* notices;
      assert.lengthOf(next, 5);
      assert.include(next[4]!.text, "/job/5");
      assert.notInclude(next[4]!.text, "/job/4");
>>>>>>> theirs
    }),
  );

  it.effect("holds a wake queued before a push until the watch reads the new head", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const { threadId, key, watch } = yield* createWatchedThread("push-hold");
      const send = (name: string) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}-${name}`),
          threadId,
          messageId: MessageId.make(`${threadId}-${name}`),
          text: name,
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        });
      const runOf = (name: string) =>
        Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
          runs.find((run) => run.userMessageId === `${threadId}-${name}`),
        );
      const end = Effect.fnUntraced(function* (name: string) {
        const run = (yield* runOf(name))!;
        const now = yield* DateTime.now;
        yield* eventSink.commitCommand({
          commandId: CommandId.make(`${threadId}-${name}-end`),
          threadId,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: [
            {
              id: EventId.make(`${threadId}-${name}-end`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            },
          ],
          effects: [],
        });
      });
      const read = (headSha: string, wake?: string, checksPendingBefore?: boolean) =>
        orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make(`${threadId}-read-${wake ?? headSha}`),
          threadId,
          ...key,
          startedAt: watch.startedAt,
          watch: { ...watch, headSha, checksPending: false, wakes: 1 },
          ...(checksPendingBefore === undefined ? {} : { checksPendingBefore }),
          ...(wake === undefined
            ? {}
            : {
                wake: {
                  messageId: MessageId.make(`${threadId}-${wake}`),
                  text: "Checks failed",
                  notification: {
                    source: { kind: "monitor" as const },
                    outcome: "updated" as const,
                    summary: "#7: checks failed",
                  },
                },
              }),
        });

      yield* send("work");
      yield* read("aaaaaaaaaa", "wake");
      yield* send("later");
      assert.equal((yield* runOf("wake"))?.status, "queued");
      // The agent pushes and ends its turn before the watch reads the new head.
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.checks-reopen",
        commandId: CommandId.make(`${threadId}-push`),
        threadId,
      });
      const laterId = (yield* runOf("later"))!.id;
      const beforeEnd = yield* eventSink.latestSequence({ threadId });
      yield* end("work");
      // The queue starts in its own fiber after the run ends; the replay cannot miss its event.
      yield* eventSink.stream({ threadId, afterSequence: beforeEnd }).pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "run.updated" &&
            event.payload.id === laterId &&
            event.payload.status !== "queued",
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      // The held wake lets later work go ahead of it.
      assert.equal((yield* runOf("wake"))?.status, "queued");
      assert.equal((yield* runOf("later"))?.status, "starting");

      yield* end("later");
      // A read that started before the push reports the old head, so its wake never starts.
      yield* Effect.flip(read("aaaaaaaaaa", "raced", false));
      assert.equal(yield* runOf("raced"), undefined);
      yield* read("bbbbbbbbbb");
      assert.equal((yield* runOf("wake"))?.status, "cancelled");

      // Dropping a wake after a turn ends leaves that turn as the thread's latest.
      yield* send("last");
      yield* read("bbbbbbbbbb", "unseen");
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.checks-reopen",
        commandId: CommandId.make(`${threadId}-push-again`),
        threadId,
      });
      yield* end("last");
      yield* TestClock.adjust("1 second");
      yield* read("cccccccccc");
      assert.equal((yield* runOf("unseen"))?.status, "cancelled");
      assert.equal((yield* orchestrator.getThreadShell(threadId))?.status, "completed");
    }),
  );

  it.effect.each(["left on", "turned off and on"] as const)(
    "tells a busy thread of a failed check after its turn with the watch %s",
    (mode) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const { threadId, key } = yield* createWatchedThread(`failed-${mode.replaceAll(" ", "-")}`);
        let status: "pending" | "failure" = "pending";
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              layerWatchSource({
                watchFingerprint: () => Effect.succeed({ status, remarks: "" }),
                detail: () =>
                  Effect.sync(() => ({
                    ...watchedPullRequestDetail({
                      projectId: ProjectId.make(`${threadId}-project`),
                      number: key.number,
                      at: "2026-10-02T12:00:00.000Z",
                    }),
                    checks: [{ name: "lint", status, description: null, url: null }],
                  })),
              }),
            ),
          ),
        );
        const send = (name: string) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}-${name}`),
            threadId,
            messageId: MessageId.make(`${threadId}-${name}`),
            text: name,
            attachments: [],
            modelSelection,
            dispatchMode: { type: "queue_after_active" },
          });
        const lintNotices = Effect.map(
          orchestrator.getThreadRecords(threadId, ["runs", "messages"]),
          ({ runs, messages }) =>
            runs
              .filter((run) =>
                messages.find((message) => message.id === run.userMessageId)?.text.includes("lint"),
              )
              .map((run) => run.status)
              .filter((runStatus) => runStatus !== "cancelled"),
        );

        yield* send("work");
        yield* reactor.sweep;
        status = "failure";
        yield* reactor.sweep;
        assert.deepEqual(yield* lintNotices, ["queued"]);
        yield* send("later");
        if (mode === "turned off and on") {
          for (const watching of [false, true]) {
            yield* TestClock.adjust("1 millis");
            yield* orchestrator.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make(`${threadId}-watching-${watching}`),
              threadId,
              ...key,
              watching,
            });
          }
        }

        const work = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const beforeEnd = yield* eventSink.latestSequence({ threadId });
        const now = yield* DateTime.now;
        yield* eventSink.commitCommand({
          commandId: CommandId.make(`${threadId}-work-end`),
          threadId,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: [
            {
              id: EventId.make(`${threadId}-work-end`),
              type: "run.updated",
              threadId,
              runId: work.id,
              occurredAt: now,
              payload: { ...work, status: "completed", completedAt: now },
            },
          ],
          effects: [],
        });
        yield* eventSink.stream({ threadId, afterSequence: beforeEnd }).pipe(
          Stream.filter(
            ({ event }) => event.type === "run.updated" && event.payload.status === "starting",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* reactor.sweep;
        assert.lengthOf(yield* lintNotices, 1);
      }),
  );

  it.effect.each(["left on", "turned off and on"] as const)(
    "tells the agent a push got no checks after checks ran, with the watch %s",
    (mode) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, key } = yield* createWatchedThread(
          `no-checks-${mode.replaceAll(" ", "-")}`,
        );
        const detail = watchedPullRequestDetail({
          projectId: ProjectId.make(`${threadId}-project`),
          number: key.number,
          at: "2026-10-02T12:00:00.000Z",
        });
        let pushed = false;
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              layerWatchSource({
                detail: () =>
                  Effect.sync(() => ({
                    ...detail,
                    capabilities: { ...detail.capabilities, checksAlwaysReport: false },
                    headSha: pushed ? "def5678abc" : detail.headSha,
                    checks: pushed
                      ? []
                      : [{ name: "ci", status: "pending" as const, description: null, url: null }],
                  })),
              }),
            ),
          ),
        );

        yield* reactor.sweep;
        pushed = true;
        yield* TestClock.adjust("1 minute");
        yield* reactor.sweep;
        if (mode === "turned off and on") {
          for (const watching of [false, true]) {
            yield* TestClock.adjust("1 millis");
            yield* orchestrator.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make(`${threadId}-watching-${watching}`),
              threadId,
              ...key,
              watching,
            });
          }
        }
        yield* TestClock.adjust("16 minutes");
        yield* reactor.sweep;

        const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
        assert.lengthOf(
          messages.filter((message) => message.text.includes("No checks")),
          1,
        );
      }),
  );

  it.effect.each(["open", "merged", "closed", "closed notice", "reopened"] as const)(
    "revalidates a pull-request wake before idle dispatch: %s",
    (mode) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const { threadId, key, watch, snapshotSyncedAt } = yield* createWatchedThread(
          `idle-${mode}`,
          mode === "reopened",
        );
        yield* orchestrator.dispatch({
          type: "thread.pull-request-link.sync",
          commandId: CommandId.make(`${threadId}-snapshot`),
          threadId,
          ...key,
          snapshot: {
            state: mode === "closed notice" || mode === "reopened" ? "closed" : mode,
            title: "Watched pull request",
            headBranch: "feature",
            baseBranch: "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: snapshotSyncedAt,
          },
          stack: null,
        });
        const wakeMessageId = MessageId.make(`${threadId}-wake`);
        yield* orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make(`${threadId}-wake`),
          threadId,
          ...key,
          startedAt: watch.startedAt,
          watch: mode === "closed notice" ? null : { ...watch, headSha: "abc123", wakes: 1 },
          wake: {
            messageId: wakeMessageId,
            text: mode === "closed notice" ? "Closed, stopped watching" : "Checks failed",
            notification: {
              source: { kind: "monitor" },
              outcome: "updated",
              summary:
                mode === "closed notice" ? "#7: closed, stopped watching" : "#7: checks failed",
            },
          },
        });
        const after = yield* orchestrator.getThreadProjection(threadId);
        const deliverable = mode === "open" || mode === "closed notice" || mode === "reopened";
        assert.deepEqual(
          after.runs.map((run) => [run.userMessageId, run.status]),
          deliverable ? [[wakeMessageId, "starting"]] : [],
        );
        assert.deepEqual(
          after.messages.map((message) => message.id),
          deliverable ? [wakeMessageId] : [],
        );
      }),
  );

<<<<<<< ours
  // regression: a failed job in a child pipeline woke the agent only when the whole child ended
  it.effect("wakes for a child pipeline's first failed job, then once more with all of them", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-gitlab-child-pipeline-watch");
      const projectId = ProjectId.make("gitlab-child-pipeline-watch-project");
      yield* seedProject({
        projectId,
        title: "GitLab watch",
        workspaceRoot: "/workspace/gitlab-watch",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("gitlab-child-watch-create"),
        threadId,
        projectId,
        title: "GitLab watch",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      type Job = readonly [id: number, name: string, status: string, retried?: boolean];
      let sha = "a".repeat(40);
      let pipelineId = 90;
      let status = "RUNNING";
      let jobs: ReadonlyArray<Job> = [];
      const graphqlJob = ([id, name, jobStatus, retried]: Job) => ({
        id: `gid://gitlab/Ci::Build/${id}`,
        name,
        status: jobStatus,
        allowFailure: name === "advisory",
        retried: retried === true,
        webPath: `/acme/web/-/jobs/${id}`,
      });
      let checkReads = 0;
      const jobCalls: Array<string> = [];
      const answer = (args: ReadonlyArray<string>, stdin: string): unknown => {
        const path = args[1] ?? "";
        if (path !== "graphql") {
          return path.includes("/merge_requests/7") && !/\/(discussions|notes|commits)/.test(path)
            ? {
                iid: 7,
                title: "Watched",
                web_url: "https://gitlab.example.test/acme/web/-/merge_requests/7",
                source_branch: "feature",
                target_branch: "main",
                state: "opened",
                sha,
                merge_status: "can_be_merged",
                author: { username: "agent-user" },
                created_at: "2026-10-01T00:00:00Z",
                updated_at: "2026-10-01T00:00:00Z",
                head_pipeline: { id: pipelineId, project_id: 42, status: status.toLowerCase() },
              }
            : path === "user"
              ? { username: "agent-user" }
              : /^projects\/[^/]+$/.test(path)
                ? { merge_method: "merge", squash_option: "default_off" }
                : [];
        }
        const child = {
          id: `gid://gitlab/Ci::Pipeline/${pipelineId + 1}`,
          status,
          path: `/acme/web/-/pipelines/${pipelineId + 1}`,
          project: { id: "gid://gitlab/Project/42" },
        };
        if (stdin.includes("stages(first")) {
          checkReads++;
          const trigger = {
            id: "gid://gitlab/Ci::Bridge/1",
            name: "tests",
            status,
            downstreamPipeline: { ...child, jobs: { nodes: jobs.map(graphqlJob) } },
          };
          const stages = { nodes: [{ name: "test", status, jobs: { nodes: [trigger] } }] };
          return {
            data: {
              project: {
                mergeRequest: { headPipeline: { path: "/acme/web/-/pipelines/90", stages } },
              },
            },
          };
        }
        const failed = jobs.filter(
          ([, , jobStatus, retried]) => jobStatus === "FAILED" && !retried,
        );
        return {
          data: {
            project: {
              mergeRequest: {
                userPermissions: { adminMergeRequest: false, updateMergeRequest: true },
                state: "opened",
                mergeStatusEnum: "CAN_BE_MERGED",
                conflicts: false,
                diffHeadSha: sha,
                userNotesCount: 0,
                notes: { nodes: [] },
                headPipeline: {
                  id: `gid://gitlab/Ci::Pipeline/${pipelineId}`,
                  status,
                  succeeded: { count: 0 },
                  failed: { count: 0 },
                  stopped: { count: 0 },
                  jobs: {
                    pageInfo: { hasNextPage: false },
                    nodes: [
                      {
                        name: "tests",
                        status,
                        downstreamPipeline: { ...child, failed: { count: failed.length } },
                      },
                    ],
                  },
                },
              },
            },
          },
        };
      };
      const layerGitLabHost = Layer.mergeAll(
        TestSourceControlHost.layer({
          process: {
            run: (input) =>
              Effect.sync(() => {
                if (/\/jobs\/\d+\//.test(input.args[1] ?? "")) {
                  jobCalls.push(input.args[1]!);
                  return TestSourceControlHost.processOutput("expected 1, got 2\n");
                }
                return TestSourceControlHost.processOutput(
                  JSON.stringify(answer(input.args, input.stdin ?? "")),
                );
              }),
          },
        }),
        NodeServices.layer,
        NodeCrypto.layer,
        NodeCrypto.layerSecureRandom,
        FetchHttpClient.layer,
        FeatureFlags.layerTest(),
        SourceControlRateLimit.layer,
      );
      const gitLab = yield* gitLabDriver.make.pipe(Effect.provide(layerGitLabHost));
      assert.isNotNull(gitLab.pullRequests);
      if (gitLab.pullRequests === null) return;
      const harness = yield* makePullRequestServiceHarness({
        projects: [
          {
            id: projectId,
            title: "GitLab watch",
            workspaceRoot: "/workspace/gitlab-watch",
            defaultModelSelection: null,
            scripts: [],
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-01T00:00:00.000Z",
            repositoryIdentity: {
              canonicalKey: "gitlab.example.test/acme/web",
              displayName: "acme/web",
              provider: SourceControlProviderKind.make("gitlab"),
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "https://gitlab.example.test/acme/web.git",
              },
            },
          },
        ],
        providers: [gitLab.pullRequests],
      });
      const pullRequests = harness.service;
      const wakes = Effect.map(
        orchestrator.getThreadRecords(threadId, ["messages"]),
        ({ messages }) =>
          messages.flatMap((message) => (message.notification ? [message.text] : [])),
      );
      const makeReactor = PullRequestWatchReactor.makeWithSource(pullRequests).pipe(
        Effect.provide(NodeCrypto.layer),
      );
      let reactor = yield* makeReactor;
      const sweep = Effect.gen(function* () {
        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        yield* answerNews(threadId);
        return yield* wakes;
      });

      jobs = [
        [1, "flaky", "RUNNING"],
        [2, "advisory", "RUNNING"],
        [3, "unit 1/2", "RUNNING"],
        [4, "unit 2/2", "RUNNING"],
        [5, "slow", "RUNNING"],
      ];
      const watches = yield* PullRequestWatchService.PullRequestWatchService.pipe(
        Effect.provide(
          PullRequestWatchService.layer.pipe(
            Layer.provide([harness.layer, NodeCrypto.layerSecureRandom]),
          ),
        ),
      );
      yield* watches.setWatching({
        threadId,
        target: { url: "https://gitlab.example.test/acme/web/-/merge_requests/7" },
        watching: true,
      });
      assert.deepEqual(yield* sweep, []);

      // An allowed failure and a job GitLab already retries are not news.
      jobs = [
        [1, "flaky", "FAILED", true],
        [6, "flaky", "RUNNING"],
        [2, "advisory", "FAILED"],
        ...jobs.slice(2),
      ];
      assert.deepEqual(yield* sweep, []);

      jobs = jobs.map((job) => (job[0] === 3 ? [3, "unit 1/2", "FAILED"] : job));
      const [first, ...others] = yield* sweep;
      assert.deepEqual(others, []);
      assert.include(
        first,
        "test / tests / unit 1/2 https://gitlab.example.test/acme/web/-/jobs/3",
      );
      assert.include(first, "still running");
      assert.notInclude(first, "advisory");
      assert.notInclude(first, "flaky");

      // Neither a restart, a passing job nor a second failure wakes the agent before the end.
      reactor = yield* makeReactor;
      assert.lengthOf(yield* sweep, 1);
      const readsBefore = checkReads;
      jobs = jobs.map((job) => (job[0] === 6 ? [6, "flaky", "SUCCESS"] : job));
      assert.lengthOf(yield* sweep, 1);
      assert.equal(checkReads, readsBefore);
      jobs = jobs.map((job) => (job[0] === 4 ? [4, "unit 2/2", "FAILED"] : job));
      assert.lengthOf(yield* sweep, 1);

      jobs = jobs.map((job) => (job[0] === 5 ? [5, "slow", "SUCCESS"] : job));
      status = "FAILED";
      const [, finished, ...more] = yield* sweep;
      assert.deepEqual(more, []);
      assert.include(finished, "Every check has finished on aaaaaaa: 2 passed, 2 still failing:");
      assert.include(
        finished,
        "test / tests / unit 1/2 https://gitlab.example.test/acme/web/-/jobs/3",
      );
      assert.include(
        finished,
        "test / tests / unit 2/2 https://gitlab.example.test/acme/web/-/jobs/4",
      );
      assert.notInclude(finished, "advisory");
      const readsAtEnd = checkReads;
      assert.lengthOf(yield* sweep, 2);
      reactor = yield* makeReactor;
      assert.lengthOf(yield* sweep, 2);
      assert.isAtMost(checkReads - readsAtEnd, 1);

      const reference = { projectId, repository: "acme/web", number: 7 };
      const check = "test / tests / unit 2/2";
      const logs = yield* pullRequests.checkLogs({ ...reference, check, tailLines: 5 });
      assert.include(logs[0]?.log, "expected 1, got 2");
      const reruns = yield* pullRequests.rerunChecks({ ...reference, check });
      assert.deepEqual(reruns, [{ name: check, rerun: true, detail: null }]);
      assert.deepEqual(jobCalls, ["projects/42/jobs/4/trace", "projects/42/jobs/4/retry"]);

      sha = "b".repeat(40);
      pipelineId = 92;
      status = "RUNNING";
      jobs = [
        [13, "unit 1/2", "FAILED"],
        [14, "unit 2/2", "RUNNING"],
      ];
      const afterPush = yield* sweep;
      assert.lengthOf(afterPush, 3);
      assert.include(afterPush[2], "Checks failed on bbbbbbb:");
      assert.include(afterPush[2], "/-/jobs/13");
||||||| base
=======
  it.effect("keeps an agent's own merge known until the read that ends its watch silently", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const { byThread } = yield* AgentPullRequestEnds.AgentPullRequestEnds;
      const { threadId, key } = yield* createWatchedThread("agent-merge");
      const baselineRead = yield* Deferred.make<void>();
      const mergeRead = yield* Deferred.make<void>();
      const hostAnswers = yield* Deferred.make<void>();
      let merged = false;
      const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerWatchSource({
              detail: () =>
                Effect.gen(function* () {
                  const detail = watchedPullRequestDetail({
                    projectId: ProjectId.make(`${threadId}-project`),
                    number: key.number,
                    at: "2026-10-02T12:00:00.000Z",
                  });
                  if (!merged) return detail;
                  yield* Deferred.succeed(mergeRead, undefined);
                  yield* Deferred.await(hostAnswers);
                  return { ...detail, state: "merged" as const };
                }),
              changes: () =>
                Deferred.succeed(baselineRead, undefined).pipe(Effect.as(Stream.never)),
            }),
          ),
        ),
      );
      yield* reactor.start();
      yield* Deferred.await(baselineRead);
      merged = true;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("agent-merge-command"),
            type: "turn-item.updated",
            threadId,
            driver,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("agent-merge-command"),
              threadId,
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "command_execution",
              input: `gh pr merge ${key.number} --squash`,
              output: "",
              exitCode: 0,
            },
          },
        ],
      });
      yield* Deferred.await(mergeRead);
      const watchOf = Effect.map(
        orchestrator.getThreadShell(threadId),
        (thread) => thread?.pullRequests?.[0]?.watch,
      );
      assert.isDefined(yield* watchOf);
      const ends = [...(byThread.get(threadId)?.values() ?? [])];
      assert.isTrue(ends.some((end) => AgentPullRequestEnds.endsPullRequest(end, key.number)));

      yield* Deferred.succeed(hostAnswers, undefined);
      // Waits for the read in flight.
      yield* reactor.sweep;
      assert.isUndefined(yield* watchOf);
      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(messages, []);
>>>>>>> theirs
    }),
  );
});
