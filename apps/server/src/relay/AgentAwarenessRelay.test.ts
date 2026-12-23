import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
<<<<<<< HEAD
  type PluginDispatchReadiness,
  type PluginLiveInitiative,
  type PluginLiveState,
  type PluginRun,
  type PluginRunRole,
=======
  type Project,
>>>>>>> refs/upstream-sync/pin
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import {
  AGENT_ACTIVITY_PENDING_REMOVALS_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
<<<<<<< HEAD
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PluginCards from "../pluginCards/core/PluginCards.ts";
import * as ProjectService from "../project/ProjectService.ts";
=======
>>>>>>> refs/upstream-sync/pin
import * as AgentAwarenessRelay from "./AgentAwarenessRelay.ts";

const THREAD_ID = ThreadId.make("relay-thread");
const SECOND_THREAD_ID = ThreadId.make("relay-thread-2");
const PROJECT_ID = ProjectId.make("relay-project");
const NOW = "2026-09-04T12:00:00.000Z";

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "running",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

const CHILD_THREAD_ID = ThreadId.make("relay-child-thread");

function waitingChild(
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return shell({
    id: CHILD_THREAD_ID,
    title: "Child",
    lineage: {
      rootThreadId: THREAD_ID,
      parentThreadId: THREAD_ID,
      relationshipToParent: "subagent",
    },
    createdBy: "agent",
    creationSource: "mcp",
    activityRunStatus: "running",
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("child-request"),
      kind: "command",
      createdAt: DateTime.makeUnsafe(NOW),
    },
    ...overrides,
  });
}

const PublishPayload = Schema.Struct({ state: Schema.NullOr(RelayAgentActivityState) });
const decodePublishPayload = Schema.decodeUnknownSync(Schema.fromJsonString(PublishPayload));

describe("startup agent activity", () => {
  it("publishes active work and only terminal runs completed after startup", () => {
    const startedAt = DateTime.toEpochMillis(DateTime.makeUnsafe(NOW));
    const oldCompleted = ThreadId.make("old-completed");
    const newCompleted = ThreadId.make("new-completed");
    const oldFailed = ThreadId.make("old-failed");
    const newFailed = ThreadId.make("new-failed");
    const ids = AgentAwarenessRelay.resolveAgentAwarenessRelayActiveThreadIds({
      environmentId: EnvironmentId.make("relay-env"),
      startedAt,
      projects: [{ id: PROJECT_ID, title: "Project" }],
      threads: [
        shell(),
        shell({
          id: oldCompleted,
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T11:59:00.000Z"),
        }),
        shell({
          id: newCompleted,
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:01.000Z"),
        }),
        shell({
          id: oldFailed,
          status: "failed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T11:59:00.000Z"),
        }),
        shell({
          id: newFailed,
          status: "failed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:01.000Z"),
        }),
        shell({ id: ThreadId.make("idle"), status: "idle" }),
        shell({ id: ThreadId.make("missing-project"), projectId: ProjectId.make("missing") }),
      ],
    });
    assert.deepStrictEqual(ids, [THREAD_ID, newCompleted, newFailed]);
  });
});

const makeTestRelay = Effect.fnUntraced(function* (
  options: {
    readonly respond?: (attempt: number) => Response | Promise<Response>;
    readonly linked?: boolean;
    readonly readShell?: (threadId: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null>;
    readonly domainEvents?: Stream.Stream<OrchestrationV2DomainEvent>;
    readonly catchUpThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
<<<<<<< HEAD
    readonly subscribeLive?: PluginCards.PluginCards["Service"]["subscribeLive"];
    readonly publishingEnabled?: boolean;
    readonly projectMissing?: boolean;
    readonly promptByRun?: Readonly<Record<string, string>>;
  } = {},
) {
  const values = new Map<string, Uint8Array>(
    options.linked === false
      ? []
      : [
          [
            PUBLISH_AGENT_ACTIVITY_SECRET,
            new TextEncoder().encode(String(options.publishingEnabled ?? true)),
          ],
          [RELAY_URL_SECRET, new TextEncoder().encode("https://relay.example.test")],
          [RELAY_ISSUER_SECRET, new TextEncoder().encode("https://relay.example.test")],
          [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, new TextEncoder().encode("credential-1")],
        ],
=======
    readonly sharedSecrets?: ServerSecretStore.ServerSecretStore["Service"];
  } = {},
) {
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const configContext = yield* Layer.build(
    ServerConfig.layerTest(process.cwd(), {
      prefix: "t3code-agent-awareness-relay-test-",
    }).pipe(Layer.provide(NodeServices.layer)),
>>>>>>> refs/upstream-sync/pin
  );
  const layerConfig = Layer.succeedContext(configContext);
  const layerSecretStore = ServerSecretStore.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(layerPlatform),
  );
  const baseSecrets =
    options.sharedSecrets ??
    (yield* ServerSecretStore.ServerSecretStore.pipe(Effect.provide(layerSecretStore)));
  if (options.sharedSecrets === undefined && options.linked !== false) {
    yield* baseSecrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
    yield* baseSecrets.set(
      RELAY_URL_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* baseSecrets.set(
      RELAY_ISSUER_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* baseSecrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-1"),
    );
  }
  const secretReads: string[] = [];
  const secrets = ServerSecretStore.ServerSecretStore.of({
    ...baseSecrets,
    get: (name) =>
      Effect.sync(() => {
        secretReads.push(name);
      }).pipe(Effect.andThen(baseSecrets.get(name))),
  });
  const currentShell = yield* Ref.make<OrchestrationV2ThreadShell | null>(shell());
  const shellReads: ThreadId[] = [];
  const catchUp = { activitySnapshotReads: 0 };
  const threads: AgentAwarenessRelay.AgentAwarenessSource["threads"] = {
    getAgentAwarenessSnapshot: (threadId) =>
      threadId === undefined
        ? Effect.sync(() => {
            catchUp.activitySnapshotReads += 1;
            return { threads: options.catchUpThreads ?? [] };
          })
        : Effect.sync(() => shellReads.push(threadId)).pipe(
            Effect.andThen(options.readShell?.(threadId) ?? Ref.get(currentShell)),
            Effect.map((thread) => ({ threads: thread === null ? [] : [thread] })),
          ),
<<<<<<< HEAD
    listActiveSubagentThreadIds: unused,
    listAppOwnedChildThreadIds: unused,
    findAppOwnedTaskThreadId: unused,
    countThreads: unused,
    listActiveShellIndex: () => Effect.succeed([]),
    listOlderSettledThreads: unused,
    readShellSnapshot: unused,
    getThreadTitles: unused,
    getThreadLinkMetadata: unused,
    ensureLegacyTranscript: unused,
    dispatch: unused,
    searchThread: () => Effect.die("unused"),
    searchThreadStream: () => Stream.empty,
    getThreadHistoryPage: () => Effect.die("unused"),
    getTimelinePage: () => Effect.die("Unused timeline read"),
    getMessageCount: () => Effect.die("unused message count"),
    getRunCount: () => Effect.die("unused run count"),
    getMessagesById: () => Effect.die("unused messages by id"),
    getTurnItem: () => Effect.die("unused turn item read"),
    getThreadRecords: (_threadId, _fields, filter) =>
      options.promptByRun === undefined
        ? Effect.die("unused record read")
        : Effect.succeed({
            runs: (filter?.runIds ?? []).map((id) => ({
              id,
              userMessageId: options.promptByRun?.[id],
            })),
          } as never),
    getWorkspaceMoveBlocker: unused,
    hasUnsettledCheckpointCapture: unused,
    awaitActiveSteerDelivery: unused,
    getThreadProjection: unused,
    getCheckpointContext: unused,
    getThreadSnapshot: unused,
    getThreadTranscript: unused,
    getThreadSnapshotWindow: unused,
    getProjectThreadRecords: () => Effect.die("unused project record read"),
    listProjectThreads: unused,
    sendToThread: unused,
    submitRunOutput: unused,
    assertProviderInstanceEnabled: unused,
    isProviderInstanceEnabledForProject: unused,
    hasReceipt: unused,
    waitForThread: unused,
    settleAfterRun: unused,
    settleThread: unused,
    interruptThread: unused,
    stopWorkflow: () => Effect.die("unused stopWorkflow"),
    forceStopThread: () => Effect.die("unused forceStopThread"),
    awaitBackgroundTasks: unused,
    stopDelegatedTasks: unused,
    getThreadEventSequence: unused,
    recoverDelegatedTask: unused,
    cancelDelegatedTask: unused,
    delegatedTaskResultPending: unused,
    streamStoredEvents: Stream.empty,
    streamStoredEventsFrom: () => Stream.empty,
    streamDomainEvents: options.domainEvents ?? Stream.empty,
    streamDomainEventsFrom: () => Stream.empty,
  });
=======
    streamReactorEvents: () => options.domainEvents ?? Stream.empty,
  };
>>>>>>> refs/upstream-sync/pin
  const publications: Array<{
    readonly url: string;
    readonly authorization: string | null;
    readonly state: RelayAgentActivityState | null;
  }> = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => {
      const body = init?.body;
      if (typeof body !== "string" && !(body instanceof Uint8Array)) {
        return Promise.reject(new Error("Expected a serialized activity publish payload"));
      }
      const payload = decodePublishPayload(
        typeof body === "string" ? body : new TextDecoder().decode(body),
      );
      publications.push({
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
        state: payload.state,
      });
      try {
        return Promise.resolve(
          options.respond?.(publications.length) ?? Response.json({ ok: true, deliveries: [] }),
        );
      } catch (error) {
        return Promise.reject(error);
      }
    },
    { preconnect: () => {} },
  );
  const currentProject = yield* Ref.make<Project>({
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace",
    defaultModelSelection: null,
    scripts: [],
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
  });
  const projects: AgentAwarenessRelay.AgentAwarenessSource["projects"] = {
    snapshot: Ref.get(currentProject).pipe(
      Effect.map((project) => ({ projects: [project], updatedAt: NOW })),
    ),
    getById: () => Ref.get(currentProject).pipe(Effect.asSome),
  };
<<<<<<< HEAD
  const relay = yield* AgentAwarenessRelay.make.pipe(
    Effect.provide(EnvironmentKeys.layer),
    Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
    Effect.provideService(PluginCards.PluginCards, {
      ...PluginCards.unavailable,
      subscribeLive: options.subscribeLive ?? Stream.empty,
    }),
    Effect.provideService(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("relay-environment")),
      getDescriptor: unused(),
    }),
    Effect.provideService(ProjectService.ProjectService, {
      create: unused,
      bootstrap: unused,
      update: unused,
      delete: unused,
      getByWorkspaceRoot: unused,
      workspaceScanDirectory: unused,
      snapshot: Effect.succeed({ projects: [project], updatedAt: NOW }),
      listPage: unused,
      getShell: unused,
      listShells: unused,
      topologyRevision: Effect.succeed(0),
      getById: (id) =>
        id === PROJECT_ID && !options.projectMissing
          ? Effect.succeedSome(project)
          : Effect.succeedNone,
    }),
=======
  const layerSecrets = Layer.succeed(ServerSecretStore.ServerSecretStore, secrets);
  const relay = yield* AgentAwarenessRelay.makeWithSource({ threads, projects }).pipe(
    Effect.provide(
      Layer.mergeAll(
        EnvironmentKeys.layer,
        ServerEnvironment.layerIdentity,
        FetchHttpClient.layer,
      ).pipe(
        Layer.provideMerge(layerSecrets),
        Layer.provide(layerConfig),
        Layer.provide(layerPlatform),
      ),
    ),
>>>>>>> refs/upstream-sync/pin
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provide(layerPlatform),
  );
  return {
    relay,
    secrets,
    secretReads,
    currentShell,
    currentProject,
    shellReads,
    publications,
    catchUp,
  };
});

const ALERT_AT = "2026-09-04T12:01:00.000Z";
const initiative: PluginLiveInitiative = {
  slug: "run-one",
  title: "Phone delivery",
  closed: false,
  wave: { current: 1, total: 1, partsSettled: 0, partsTotal: 1 },
  settled: { count: 0, total: 1 },
  running: 1,
  openDecisions: 1,
  spend: { usd: null, state: "unknown" },
  orchestratorThreadId: null,
  asOf: NOW,
  parts: [],
};

const runRole = (role: PluginRunRole, threadId: ThreadId | null) => ({
  role,
  sessionId: null,
  threadId,
  incarnation: 1,
  incarnations: 1,
  threadIds: threadId === null ? [] : [threadId],
  model: role === "supervisor" ? "Opus" : "Sonnet",
  name: null,
  paneId: null,
  attachCommand: null,
});

const activeRun: PluginRun = {
  slug: "run-one",
  dir: "/workspace/run-checkout/",
  state: "running",
  stateReason: null,
  stateAt: null,
  admission: "open",
  done: false,
  needsPersonCount: 0,
  flags: [],
  flagsAt: null,
  lastCheckIn: null,
  spend: { usd: null, ceilingUsd: null, state: "unknown", asOf: null },
  roles: {
    driver: runRole("driver", SECOND_THREAD_ID),
    supervisor: runRole("supervisor", THREAD_ID),
  },
  messages: [],
  updatedAt: NOW,
  closedAt: null,
};

const dispatchReadiness = (status: PluginDispatchReadiness["dp"]["status"]) =>
  ({
    checkedAt: ALERT_AT,
    dp: {
      status,
      path: "/usr/bin/dp",
      version: "0.81.0",
      minimumVersion: "0.81.0",
      detail: null,
    },
    tmux: { available: true, version: null, reason: null },
    claude: { found: true, version: null },
    messaging: { usable: true, reason: null },
    steering: { available: true, reason: null },
  }) satisfies PluginDispatchReadiness;

const liveState = (runs?: ReadonlyArray<PluginRun>): PluginLiveState => ({
  asOf: ALERT_AT,
  dispatch: dispatchReadiness("ok"),
  initiatives: [{ ...initiative, slug: "other-run", title: "Other work" }, initiative],
  children: [],
  waitingThreadIds: [],
  decisions: [
    {
      cardId: "decision:private",
      decisionId: "private",
      dir: activeRun.dir,
      kind: "choice",
      question: "Private decision question",
      initiative: activeRun.slug,
      part: "delivery",
      threadId: THREAD_ID,
      needsPerson: true,
      raisedAt: NOW,
      applyAfter: null,
    },
  ],
  ...(runs === undefined ? {} : { runs }),
});

const makeRunRelay = Effect.fnUntraced(function* (options?: Parameters<typeof makeTestRelay>[0]) {
  const snapshots = yield* Queue.unbounded<PluginLiveState>();
  const pulls = yield* Queue.unbounded<void>();
  const stopped = yield* Deferred.make<void>();
  const awaitPull = Effect.raceFirst(
    Queue.take(pulls),
    Deferred.await(stopped).pipe(Effect.andThen(Effect.die("Run snapshot subscription ended"))),
  );
  const harness = yield* makeTestRelay({
    ...options,
    subscribeLive: Stream.fromEffectRepeat(
      Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(snapshots))),
    ).pipe(Stream.ensuring(Deferred.succeed(stopped, undefined))),
  });
  yield* harness.relay.start();
  yield* awaitPull;
  const pushSnapshot = Effect.fnUntraced(function* (snapshot: PluginLiveState) {
    yield* Queue.offer(snapshots, snapshot);
    yield* awaitPull;
    yield* harness.relay.drain;
  });
  return { ...harness, pushSnapshot };
});

describe("run agent activity", () => {
  it.effect.each([
    {
      change: { needsPersonCount: 1 },
      title: "Phone delivery needs you",
      headline: "Run needs you",
      detail: "A decision is waiting for you.",
    },
    {
      change: { state: "degraded", stateReason: "Private pair state reason" },
      title: "Phone delivery degraded",
      headline: "Run degraded",
      detail: "The run reported a problem.",
    },
  ] as const)(
    "publishes $headline once with only fixed detail",
    ({ change, title, headline, detail }) =>
      Effect.gen(function* () {
        const { pushSnapshot, publications } = yield* makeRunRelay({
          readShell: (id) => Effect.succeed(id === THREAD_ID ? shell() : null),
        });
        const attentionRun = { ...activeRun, ...change };
        yield* pushSnapshot(liveState([activeRun]));
        assert.deepStrictEqual(publications, []);
        yield* pushSnapshot(liveState([attentionRun]));
        assert.deepStrictEqual(
          publications.map(({ state }) => state),
          [
            {
              environmentId: EnvironmentId.make("relay-environment"),
              threadId: THREAD_ID,
              projectTitle: "Project",
              threadTitle: title,
              phase: "waiting_for_input",
              headline,
              detail,
              modelTitle: "Opus",
              updatedAt: ALERT_AT,
              deepLink: "/threads/relay-environment/relay-thread",
            },
          ],
        );
        yield* pushSnapshot({
          ...liveState([attentionRun]),
          asOf: "2026-09-04T12:02:00.000Z",
        });
        assert.equal(publications.length, 1);
      }),
  );

  it.effect("does not turn an increased positive count or completion into another alert", () =>
    Effect.gen(function* () {
      const { pushSnapshot, publications } = yield* makeRunRelay();
      yield* pushSnapshot(liveState([activeRun]));
      yield* pushSnapshot(liveState([{ ...activeRun, needsPersonCount: 1 }]));
      yield* pushSnapshot(liveState([{ ...activeRun, needsPersonCount: 2 }]));
      yield* pushSnapshot(liveState([{ ...activeRun, needsPersonCount: 2, done: true }]));
      assert.deepStrictEqual(
        publications.map(({ state }) => state?.threadTitle),
        ["Phone delivery needs you"],
      );
    }),
  );

  it.effect.each([
    ["already needs a person at startup", [], { needsPersonCount: 1 }],
    ["already degraded at startup", [], { state: "degraded" }],
    [
      "first needs a person after other runs are known",
      [liveState([activeRun])],
      { needsPersonCount: 1 },
    ],
    ["first appears degraded after an absent runs key", [liveState()], { state: "degraded" }],
    ["first appears degraded beside another run", [liveState([activeRun])], { state: "degraded" }],
  ] as const)("baselines a run that %s", ([_name, previous, change]) =>
    Effect.gen(function* () {
      const { pushSnapshot, publications } = yield* makeRunRelay();
      for (const snapshot of previous) yield* pushSnapshot(snapshot);
      const first = {
        ...activeRun,
        ...change,
        ...(previous.length === 0 ? {} : { slug: "new-run" }),
      };
      yield* pushSnapshot(liveState([first]));
      assert.deepStrictEqual(publications, []);
    }),
  );

  it.effect.each([
    ["the runs list is absent", liveState()],
    ["dispatch is not ready", { ...liveState([]), dispatch: dispatchReadiness("incompatible") }],
  ] as const)("keeps a live run alert through a snapshot where $0", ([_name, untrusted]) =>
    Effect.gen(function* () {
      const { pushSnapshot, publications } = yield* makeRunRelay();
      const needy = { ...activeRun, needsPersonCount: 1 };
      yield* pushSnapshot(liveState([activeRun]));
      yield* pushSnapshot(liveState([needy]));
      yield* pushSnapshot(untrusted);
      yield* pushSnapshot(liveState([needy]));
      assert.deepStrictEqual(
        publications.map(({ state }) => [state?.threadId, state?.phase, state?.headline]),
        [[THREAD_ID, "waiting_for_input", "Run needs you"]],
      );
    }),
  );

  it.effect("publishes nothing when an otherwise quiet run becomes done", () =>
    Effect.gen(function* () {
      const { pushSnapshot, publications } = yield* makeRunRelay();
      yield* pushSnapshot(liveState([activeRun]));
      yield* pushSnapshot(liveState([{ ...activeRun, done: true }]));
      assert.deepStrictEqual(publications, []);
    }),
  );

  it.effect("publishes nothing for a run with no current role thread", () =>
    Effect.gen(function* () {
      const { pushSnapshot, publications } = yield* makeRunRelay();
      const unbound = {
        ...activeRun,
        roles: {
          driver: { ...activeRun.roles.driver, threadId: null },
          supervisor: { ...activeRun.roles.supervisor, threadId: null },
        },
      };
      yield* pushSnapshot(liveState([unbound]));
      yield* pushSnapshot(liveState([{ ...unbound, state: "degraded", needsPersonCount: 1 }]));
      assert.deepStrictEqual(publications, []);
    }),
  );

  it.effect.each([
    { name: "the shell is missing", shellMissing: true, projectMissing: false },
    { name: "the project is missing", shellMissing: false, projectMissing: true },
  ])("uses the driver and the checkout name when $name", ({ shellMissing, projectMissing }) =>
    Effect.gen(function* () {
      const { pushSnapshot, publications, shellReads } = yield* makeRunRelay({
        readShell: () => Effect.succeed(shellMissing ? null : shell({ id: SECOND_THREAD_ID })),
        projectMissing,
      });
      const driverOnly = {
        ...activeRun,
        slug: "slug-without-initiative",
        roles: { ...activeRun.roles, supervisor: runRole("supervisor", null) },
      };
      yield* pushSnapshot(liveState([driverOnly]));
      yield* pushSnapshot(liveState([{ ...driverOnly, needsPersonCount: 1 }]));
      assert.deepStrictEqual(shellReads, [SECOND_THREAD_ID]);
      assert.equal(publications.length, 1);
      assert.include(publications[0]?.state, {
        threadId: SECOND_THREAD_ID,
        projectTitle: "run-checkout",
        threadTitle: "slug-without-initiative needs you",
        deepLink: "/threads/relay-environment/relay-thread-2",
      });
    }),
  );

  it.effect.each([
    [
      "person is no longer needed",
      { needsPersonCount: 1 },
      "Phone delivery needs you",
      [activeRun],
    ],
    ["degradation recovers", { state: "degraded" }, "Phone delivery degraded", [activeRun]],
    [
      "the run closes while a person is still counted",
      { needsPersonCount: 1 },
      "Phone delivery needs you",
      [{ ...activeRun, needsPersonCount: 1, state: "closed" }],
    ],
    ["the run leaves the snapshot", { needsPersonCount: 1 }, "Phone delivery needs you", []],
  ] as const)("republishes the supervisor's own state when %s", ([_name, change, title, end]) =>
    Effect.gen(function* () {
      const { relay, pushSnapshot, publications } = yield* makeRunRelay();
      yield* relay.publishThread(THREAD_ID);
      yield* pushSnapshot(liveState([activeRun]));
      yield* pushSnapshot(liveState([{ ...activeRun, ...change }]));
      yield* pushSnapshot(liveState(end));
      yield* pushSnapshot(liveState(end));
      assert.deepStrictEqual(
        publications.map(({ state }) => [state?.threadId, state?.phase, state?.threadTitle]),
        [
          ["relay-thread", "running", "Thread"],
          ["relay-thread", "waiting_for_input", title],
          ["relay-thread", "running", "Thread"],
        ],
      );
    }),
  );

  it.effect(
    "publishes only the run alert when the thread publishes while the alert is pending",
    () =>
      Effect.gen(function* () {
        const { relay, pushSnapshot, publications } = yield* makeRunRelay();
        yield* pushSnapshot(liveState([activeRun]));
        yield* pushSnapshot(liveState([{ ...activeRun, needsPersonCount: 1 }]));
        yield* relay.publishThread(THREAD_ID);
        yield* relay.drain;
        assert.deepStrictEqual(
          publications.map(({ state }) => [state?.threadId, state?.phase, state?.headline]),
          [[THREAD_ID, "waiting_for_input", "Run needs you"]],
        );
      }),
  );

  it.effect("republishes a pending run alert once publishing is enabled again", () =>
    Effect.gen(function* () {
      const { relay, secrets, pushSnapshot, publications } = yield* makeRunRelay();
      const encode = (value: string) => new TextEncoder().encode(value);
      yield* pushSnapshot(liveState([activeRun]));
      yield* pushSnapshot(liveState([{ ...activeRun, needsPersonCount: 1 }]));
      yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, encode("false"));
      yield* relay.publishThread(THREAD_ID);
      yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, encode("true"));
      yield* relay.publishThread(THREAD_ID);
      assert.deepStrictEqual(
        publications.map(({ state }) => [state?.threadId, state?.headline]),
        [
          [THREAD_ID, "Run needs you"],
          [THREAD_ID, "Run needs you"],
        ],
      );
    }),
  );

  it.effect("clears the thread the run alerted on after the supervisor relaunches", () =>
    Effect.gen(function* () {
      const relaunched = ThreadId.make("relaunched-supervisor");
      const { pushSnapshot, publications, shellReads } = yield* makeRunRelay({
        readShell: (id) => Effect.succeed(shell({ id })),
      });
      const needy = { ...activeRun, needsPersonCount: 1 };
      const relaunchedRun = {
        ...needy,
        roles: { ...needy.roles, supervisor: runRole("supervisor", relaunched) },
      };
      yield* pushSnapshot(liveState([activeRun]));
      yield* pushSnapshot(liveState([needy]));
      yield* pushSnapshot(liveState([relaunchedRun]));
      yield* pushSnapshot(liveState([{ ...relaunchedRun, needsPersonCount: 0 }]));
      assert.deepStrictEqual(
        publications.map(({ state }) => [state?.threadId, state?.phase]),
        [
          [THREAD_ID, "waiting_for_input"],
          [THREAD_ID, "running"],
        ],
      );
      assert.notInclude(shellReads.slice(1), relaunched);
    }),
  );

  it.effect(
    "returns the old thread to its own state when the alert moves to a relaunched thread",
    () =>
      Effect.gen(function* () {
        const relaunched = ThreadId.make("relaunched-supervisor");
        const { pushSnapshot, publications } = yield* makeRunRelay({
          readShell: (id) => Effect.succeed(shell({ id })),
        });
        const needy = { ...activeRun, needsPersonCount: 1 };
        yield* pushSnapshot(liveState([activeRun]));
        yield* pushSnapshot(liveState([needy]));
        yield* pushSnapshot(
          liveState([
            {
              ...needy,
              state: "degraded",
              roles: { ...needy.roles, supervisor: runRole("supervisor", relaunched) },
            },
          ]),
        );
        assert.deepStrictEqual(
          publications.map(({ state }) => [state?.threadId, state?.phase, state?.headline]),
          [
            [THREAD_ID, "waiting_for_input", "Run needs you"],
            [THREAD_ID, "running", "Agent is working"],
            [relaunched, "waiting_for_input", "Run degraded"],
          ],
        );
      }),
  );

  it.effect("publishes distinct runs transitioning in the same snapshot", () =>
    Effect.gen(function* () {
      const { pushSnapshot, publications } = yield* makeRunRelay();
      const otherRun = {
        ...activeRun,
        slug: "other-run",
        roles: {
          driver: runRole("driver", THREAD_ID),
          supervisor: runRole("supervisor", SECOND_THREAD_ID),
        },
      };
      yield* pushSnapshot(liveState([activeRun, otherRun]));
      yield* pushSnapshot(
        liveState([
          { ...otherRun, state: "degraded" },
          { ...activeRun, needsPersonCount: 1 },
        ]),
      );
      assert.deepStrictEqual(
        publications.map(({ state }) => [state?.threadId, state?.threadTitle]),
        [
          ["relay-thread-2", "Other work degraded"],
          ["relay-thread", "Phone delivery needs you"],
        ],
      );
    }),
  );

  it.effect.each([
    ["publishing is disabled", { publishingEnabled: false }],
    ["relay credentials are missing", { linked: false }],
  ] as const)("skips a run alert when %s", ([_name, options]) =>
    Effect.gen(function* () {
      const { pushSnapshot, publications } = yield* makeRunRelay(options);
      yield* pushSnapshot(liveState([activeRun]));
      yield* pushSnapshot(liveState([{ ...activeRun, needsPersonCount: 1 }]));
      assert.deepStrictEqual(publications, []);
    }),
  );

  it.effect("retries the same run alert after a relay request fails", () =>
    Effect.gen(function* () {
      const { relay, pushSnapshot, publications } = yield* makeRunRelay({
        respond: (attempt) =>
          attempt === 1
            ? new Response(null, { status: 503 })
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* pushSnapshot(liveState([activeRun]));
      yield* pushSnapshot(liveState([{ ...activeRun, needsPersonCount: 1 }]));
      assert.deepStrictEqual(
        publications.map(({ state }) => state?.threadTitle),
        ["Phone delivery needs you"],
      );
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.deepStrictEqual(
        publications.map(({ state }) => [state?.phase, state?.threadTitle, state?.updatedAt]),
        [
          ["waiting_for_input", "Phone delivery needs you", ALERT_AT],
          ["waiting_for_input", "Phone delivery needs you", ALERT_AT],
        ],
      );
    }),
  );

  it.effect("keeps publishing thread activity when plugin cards are unavailable", () =>
    Effect.gen(function* () {
      const unavailable = yield* Deferred.make<void>();
      const { relay, publications } = yield* makeTestRelay({
        subscribeLive: PluginCards.unavailable.subscribeLive.pipe(
          Stream.tapError(() => Deferred.succeed(unavailable, undefined)),
        ),
      });
      yield* relay.start();
      yield* Deferred.await(unavailable);
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);
      assert.include(publications[0]?.state, {
        phase: "running",
        threadId: THREAD_ID,
        threadTitle: "Thread",
        deepLink: "/threads/relay-environment/relay-thread",
      });
    }),
  );
});

describe("AgentAwarenessRelay", () => {
  it.effect.each(["command", "user_input"] as const)(
    "publishes a second top-level %s wait that replaces the first",
    (kind) =>
      Effect.gen(function* () {
        const { relay, currentShell, publications } = yield* makeTestRelay();
        const waitOn = (id: string, at: string) => {
          const time = DateTime.makeUnsafe(at);
          return Ref.set(
            currentShell,
            shell({
              updatedAt: time,
              pendingRuntimeRequest: { id: RuntimeRequestId.make(id), kind, createdAt: time },
            }),
          );
        };
        yield* waitOn("request-a", NOW);
        yield* relay.publishThread(THREAD_ID);
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 1);

        yield* waitOn("request-b", "2026-09-04T12:01:00.000Z");
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 2);
        assert.equal(publications[1]?.state?.updatedAt, "2026-09-04T12:01:00.000Z");
      }),
  );

  it.effect("publishes the parent as needing approval while its subagent waits", () =>
    Effect.gen(function* () {
      const shells = yield* Ref.make(
        new Map<ThreadId, OrchestrationV2ThreadShell>([
          [THREAD_ID, shell({ status: "running" })],
          [CHILD_THREAD_ID, waitingChild({ pendingRuntimeRequest: null })],
        ]),
      );
      const setShell = (next: OrchestrationV2ThreadShell) =>
        Ref.update(shells, (current) => new Map(current).set(next.id, next));
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) =>
          Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* setShell(shell({ status: "completed" }));
      yield* setShell(waitingChild());
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 2);
      assert.isTrue(publications[1]?.url.includes(`/threads/${THREAD_ID}/`) ?? false);
      assert.equal(publications[1]?.state?.phase, "waiting_for_approval");

      // A rename keeps the same request's alert time, so the phone doesn't re-alert.
      yield* setShell(
        shell({
          status: "completed",
          title: "Renamed thread",
          updatedAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
        }),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 3);
      assert.equal(publications[2]?.state?.threadTitle, "Renamed thread");
      assert.equal(publications[2]?.state?.updatedAt, publications[1]?.state?.updatedAt);

      // A second child's approval temporarily takes over the parent's alert.
      const later = DateTime.makeUnsafe("2026-09-04T12:02:00.000Z");
      const sibling = waitingChild({
        id: SECOND_THREAD_ID,
        updatedAt: later,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("sibling-request"),
          kind: "command",
          createdAt: later,
        },
      });
      yield* setShell(sibling);
      yield* relay.publishThread(SECOND_THREAD_ID);
      assert.equal(publications[3]?.state?.updatedAt, DateTime.formatIso(later));
      yield* setShell({ ...sibling, activityRunStatus: null, pendingRuntimeRequest: null });
      yield* relay.publishThread(SECOND_THREAD_ID);
      assert.equal(publications[4]?.state?.phase, "waiting_for_approval");
      assert.equal(publications[4]?.state?.updatedAt, publications[1]?.state?.updatedAt);

      yield* setShell(waitingChild({ pendingRuntimeRequest: null }));
      yield* relay.publishThread(CHILD_THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 6);
      assert.equal(publications[5]?.state?.phase, "completed");
    }),
  );

  it.effect("alerts once while a finished subagent waits on the user to act", () =>
    Effect.gen(function* () {
      const login = { taskId: "login", kind: "command" as const, awaited: true as const };
      const shells = yield* Ref.make(
        new Map<ThreadId, OrchestrationV2ThreadShell>([
          [
            THREAD_ID,
            shell({
              status: "completed",
              pendingBackgroundTasks: [
                { taskId: "child", kind: "subagent", childThreadId: CHILD_THREAD_ID },
              ],
            }),
          ],
          [CHILD_THREAD_ID, waitingChild({ activityRunStatus: null, pendingRuntimeRequest: null })],
        ]),
      );
      const setChild = (overrides: Partial<OrchestrationV2ThreadShell>) =>
        Ref.update(shells, (current) =>
          new Map(current).set(
            CHILD_THREAD_ID,
            waitingChild({ activityRunStatus: null, pendingRuntimeRequest: null, ...overrides }),
          ),
        );
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) =>
          Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* setChild({ pendingBackgroundTasks: [{ ...login, needsUserAction: true }] });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running", "waiting_for_input"],
      );

      // Roster churn on the same wait does not alert again.
      yield* setChild({
        pendingBackgroundTasks: [
          { ...login, needsUserAction: true },
          { taskId: "dev", kind: "command" },
        ],
        updatedAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
      });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 2);

      // A newer mark behind the first one in the roster is a new wait and alerts again.
      yield* setChild({
        pendingBackgroundTasks: [
          { ...login, needsUserAction: true, needsUserActionAt: "2026-09-04T12:00:10.000Z" },
          {
            taskId: "dev",
            kind: "command",
            awaited: true,
            needsUserAction: true,
            needsUserActionAt: "2026-09-04T12:00:20.000Z",
          },
        ],
        updatedAt: DateTime.makeUnsafe("2026-09-04T12:02:00.000Z"),
      });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 3);
      assert.equal(publications[2]?.state?.phase, "waiting_for_input");
      assert.equal(publications[2]?.state?.updatedAt, "2026-09-04T12:02:00.000Z");

      yield* setChild({ pendingBackgroundTasks: [] });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 4);
      assert.equal(publications[3]?.state?.phase, "running");
    }),
  );

  it.effect("publishes the parent as needing input when its subagent raises a secret card", () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe(NOW);
      const child = waitingChild({
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("child-secret-card"),
          kind: "user_input",
          createdAt: now,
          blocking: true,
          userOnly: true,
        },
      });
      const parent = shell({ status: "completed" });
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) => Effect.succeed(threadId === child.id ? child : parent),
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
      });
      yield* relay.start();
      yield* Queue.take(pulls);
      const runId = RunId.make("run:child-secret-card");
      // Recording a secret card emits only this event for the child.
      yield* Queue.offer(events, {
        id: EventId.make("event:child-secret-card"),
        type: "turn-item.updated",
        threadId: CHILD_THREAD_ID,
        runId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("child-secret-card"),
          threadId: CHILD_THREAD_ID,
          runId,
          nodeId: NodeId.make("node:child-secret-card"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: "SMS code",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "secret_request",
          label: "SMS code",
          reason: "The agent needs the code.",
          secretStatus: "pending",
        },
      });
      yield* Queue.take(pulls);
      yield* relay.drain;
      assert.equal(publications.length, 1);
      assert.isTrue(publications[0]?.url.includes(`/threads/${THREAD_ID}/`) ?? false);
      assert.equal(publications[0]?.state?.phase, "waiting_for_input");
    }),
  );

  it.effect("reads a tool completion only when it can end background work", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, shellReads, currentShell, publications } = yield* makeTestRelay({
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
      });
      yield* relay.start();
      yield* Queue.take(pulls);
      const send = (event: OrchestrationV2DomainEvent) =>
        Queue.offer(events, event).pipe(
          Effect.andThen(Queue.take(pulls)),
          Effect.andThen(relay.drain),
        );
      const now = yield* DateTime.now;
      const runId = RunId.make("run:foreground");
      const base = { threadId: THREAD_ID, occurredAt: now };
      const tool = {
        ...base,
        id: EventId.make("event:command"),
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make("command"),
          type: "command_execution",
          threadId: THREAD_ID,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          title: null,
          input: "pwd",
          status: "completed",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      } satisfies OrchestrationV2DomainEvent;
      const run = {
        ...base,
        id: EventId.make("event:running"),
        type: "run.updated",
        payload: {
          id: runId,
          threadId: THREAD_ID,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: shell().modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:run"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      } satisfies OrchestrationV2DomainEvent;
      yield* send(tool);
      assert.lengthOf(shellReads, 1);
      yield* send(run);
      yield* send(tool);
      assert.lengthOf(shellReads, 2);
      yield* send({ ...run, payload: { ...run.payload, status: "completed", completedAt: now } });
      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* send(tool);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.at(-1)?.state?.phase, "completed");
    }),
  );

  it.effect("coalesces queued updates and reruns a thread dirtied during publishing", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const rerunStarted = yield* Deferred.make<void>();
      const releaseRerun = yield* Deferred.make<void>();
      const processed: Array<{ threadId: ThreadId; revision: number }> = [];
      let revision = 1;
      const worker = yield* AgentAwarenessRelay.makeAgentAwarenessPublishWorker((threadId) =>
        Effect.gen(function* () {
          const currentRevision = revision;
          const index = processed.length;
          processed.push({ threadId, revision: currentRevision });
          if (index === 0) {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
          } else if (threadId === THREAD_ID) {
            yield* Deferred.succeed(rerunStarted, undefined);
            yield* Deferred.await(releaseRerun);
          }
        }),
      );
      yield* worker.enqueue(THREAD_ID);
      yield* Deferred.await(started);
      revision = 2;
      for (let i = 0; i < 100; i++) {
        yield* worker.enqueue(SECOND_THREAD_ID);
        yield* worker.enqueue(THREAD_ID);
      }
      const drained = yield* Deferred.make<void>();
      const draining = yield* worker.drain.pipe(
        Effect.andThen(Deferred.succeed(drained, undefined)),
        Effect.forkChild,
      );
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(rerunStarted);
      assert.isFalse(yield* Deferred.isDone(drained));
      yield* Deferred.succeed(releaseRerun, undefined);
      yield* Fiber.join(draining);
      assert.deepEqual(processed, [
        { threadId: THREAD_ID, revision: 1 },
        { threadId: SECOND_THREAD_ID, revision: 2 },
        { threadId: THREAD_ID, revision: 2 },
      ]);
    }),
  );

  it.effect("deduplicates state and republishes title changes", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(
        currentShell,
        shell({ updatedAt: DateTime.makeUnsafe("2026-09-04T13:00:00Z") }),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);
      yield* Ref.set(currentShell, shell({ title: "Renamed thread" }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);
      assert.equal(publications[1]?.state?.threadTitle, "Renamed thread");
    }),
  );

  it.effect(
    "re-publishes a long running thread every few minutes so its card never goes stale",
    () =>
      Effect.gen(function* () {
        const { relay, publications } = yield* makeTestRelay({
          respond: (attempt) =>
            attempt === 3
              ? new Response("unavailable", { status: 503 })
              : Response.json({ ok: true, deliveries: [] }),
        });
        yield* relay.start();
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 1);

        yield* TestClock.adjust("3 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 1);

        yield* TestClock.adjust("1 minute");
        yield* relay.drain;
        assert.equal(publications.length, 2);
        assert.equal(publications[1]?.state?.phase, "running");
        assert.notEqual(publications[1]?.state?.updatedAt, publications[0]?.state?.updatedAt);

        // A heartbeat the relay rejects is retried, not left for the next sweep.
        yield* TestClock.adjust("4 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 3);
        yield* TestClock.adjust("1 second");
        yield* relay.drain;
        assert.equal(publications.length, 4);
        assert.equal(publications[3]?.state?.phase, "running");
      }),
  );

  it.effect(
    "re-reads a waiting thread without repeating its alert, so renames still reach it",
    () =>
      Effect.gen(function* () {
        const { relay, currentShell, currentProject, publications } = yield* makeTestRelay();
        yield* relay.start();
        yield* Ref.set(
          currentShell,
          shell({
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("parent-request"),
              kind: "command",
              createdAt: DateTime.makeUnsafe(NOW),
            },
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications[0]?.state?.phase, "waiting_for_approval");
        const before = publications.length;
        // A later thread event moves the thread's time without changing the wait.
        yield* Ref.update(currentShell, (thread) =>
          thread === null
            ? null
            : { ...thread, updatedAt: DateTime.makeUnsafe("2026-09-04T12:00:00.013Z") },
        );
        yield* TestClock.adjust("12 minutes");
        yield* relay.drain;
        assert.equal(publications.length, before);

        // A project rename emits no thread event; the sweep picks it up with the wait's own time.
        yield* Ref.update(currentProject, (project) => ({ ...project, title: "Renamed project" }));
        yield* TestClock.adjust("4 minutes");
        yield* relay.drain;
        assert.equal(publications.length, before + 1);
        assert.equal(publications[before]?.state?.projectTitle, "Renamed project");
        assert.equal(publications[before]?.state?.updatedAt, publications[0]?.state?.updatedAt);
      }),
  );

  it.effect("publishes a tombstone when a completed thread is settled through a domain event", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, currentShell, publications } = yield* makeTestRelay({
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
      });
      yield* relay.start();
      yield* Queue.take(pulls);
      yield* relay.publishThread(THREAD_ID);
      const terminal = shell({ status: "completed" });
      yield* Ref.set(currentShell, terminal);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications[1]?.state?.phase, "completed");

<<<<<<< HEAD
        const now = yield* DateTime.now;
        const settled = {
          ...terminal,
          settledOverride: "settled" as const,
          settledAt: now,
          lastVisitedAt: null,
        };
        yield* Ref.set(currentShell, settled);
        const {
          openQuestions: _openQuestions,
          openQuestionCount: _openQuestionCount,
          possibleQuestionAt: _possibleQuestionAt,
          ...payload
        } = settled;
        yield* Queue.offer(events, {
          id: EventId.make("event:settled"),
          type: "thread.settled",
          threadId: THREAD_ID,
          occurredAt: now,
          payload,
        });
        yield* Queue.take(pulls);
        yield* relay.drain;
        assert.equal(publications.length, 2);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications.length, 3);
        assert.equal(publications[2]?.state, null);
      }),
=======
      const now = yield* DateTime.now;
      const settled = {
        ...terminal,
        settledOverride: "settled" as const,
        settledAt: now,
        lastVisitedAt: null,
      };
      yield* Ref.set(currentShell, settled);
      yield* Queue.offer(events, {
        id: EventId.make("event:settled"),
        type: "thread.settled",
        threadId: THREAD_ID,
        occurredAt: now,
        payload: settled,
      });
      yield* Queue.take(pulls);
      yield* relay.drain;
      assert.equal(publications.length, 2);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 3);
      assert.equal(publications[2]?.state, null);
    }),
>>>>>>> refs/upstream-sync/pin
  );

  it.effect(
    "alerts for a question asked while an older one waits, and not when it is answered",
    () =>
      Effect.gen(function* () {
        const { relay, currentShell, publications } = yield* makeTestRelay();
        const asks = (id: string, minute: number) =>
          Ref.set(
            currentShell,
            shell({
              status: "completed",
              pendingRuntimeRequest: {
                id: RuntimeRequestId.make(id),
                kind: "user_input",
                createdAt: DateTime.makeUnsafe(NOW),
                blocking: false,
              },
              updatedAt: DateTime.add(DateTime.makeUnsafe(NOW), { minutes: minute }),
            }),
          ).pipe(Effect.andThen(relay.publishThread(THREAD_ID)));
        yield* asks("question:first:1", 0);
        yield* asks("question:second:2", 1);
        assert.deepEqual(
          publications.map(({ state }) => [state?.phase, state?.updatedAt]),
          [
            ["waiting_for_input", "2026-09-04T12:00:00.000Z"],
            ["waiting_for_input", "2026-09-04T12:01:00.000Z"],
          ],
        );
        yield* asks("question:second:2", 2);
        assert.equal(publications.length, 2);
      }),
  );

  describe("a coordinator's open call card", () => {
    const later = (seconds: number) => DateTime.add(DateTime.makeUnsafe(NOW), { seconds });
    const card = (id: string, raisedAt: number) => ({
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make(`question:call-${id}`),
        kind: "user_input" as const,
        createdAt: later(raisedAt),
        blocking: false,
        callCardsOnly: true,
      },
    });
    const run = (startedBy: "person" | "wake", startedAt: number) => ({
      latestRunRequestedAt: later(startedAt),
      latestRunStartedAt: later(startedAt),
      latestRunBackgroundWake: startedBy === "wake",
      latestUserAuthoredMessageAt: later(startedBy === "person" ? startedAt : 0),
    });
    const working = (startedBy: "person" | "wake", startedAt: number) => ({
      ...run(startedBy, startedAt),
      activityRunStatus: "running" as const,
      activityRunStartedAt: later(startedAt),
      updatedAt: later(startedAt),
    });
    const ended = (
      startedBy: "person" | "wake",
      status: "completed" | "failed",
      startedAt: number,
      endedAt: number,
    ) => ({
      ...run(startedBy, startedAt),
      status,
      latestRunCompletedAt: later(endedAt),
      updatedAt: later(endedAt),
    });
    const first = card("first", 10);

    it.effect("stays on the phone until the person's own run or a failure follows it", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const { relay, currentShell, publications } = yield* makeTestRelay();
        // The relay keeps one state per thread, so the last one published is what the phone shows.
        const phone = Effect.fnUntraced(function* (overrides: Partial<OrchestrationV2ThreadShell>) {
          const before = publications.length;
          yield* Ref.set(currentShell, shell(overrides));
          yield* relay.publishThread(THREAD_ID);
          yield* TestClock.adjust("5 seconds");
          yield* relay.drain;
          return {
            sent: publications.length - before,
            shows: publications.at(-1)?.state?.phase,
          };
        });
        const input = (sent: number) => ({ sent, shows: "waiting_for_input" as const });

        yield* phone(working("person", 1));
        assert.deepEqual(yield* phone({ ...working("person", 1), ...first }), input(1));
        const raisedAndOver = { ...ended("person", "completed", 1, 13), ...first };
        assert.deepEqual(yield* phone(raisedAndOver), input(0));
        for (const at of [100, 200, 300]) {
          assert.deepEqual(yield* phone({ ...working("wake", at), ...first }), input(0));
          const over = { ...ended("wake", "completed", at, at + 5), ...first };
          assert.deepEqual(yield* phone(over), input(0));
        }

        const answering = { ...working("person", 400), ...first };
        assert.deepEqual(yield* phone(answering), { sent: 1, shows: "running" });
        const answered = { ...ended("person", "completed", 400, 410), ...first };
        assert.deepEqual(yield* phone(answered), { sent: 1, shows: "completed" });
        assert.deepEqual(yield* phone({ ...working("wake", 500), ...first }), input(1));
        const broken = ended("wake", "failed", 500, 510);
        assert.deepEqual(yield* phone({ ...broken, ...first }), { sent: 1, shows: "failed" });
        assert.deepEqual(yield* phone({ ...broken, ...card("second", 520) }), input(1));
      }),
    );

    it.effect.each([
      ["the relay reads the thread only once its run is over", false],
      ["the first publish fails and the run ends before the retry", true],
    ] as const)("reaches the phone although %s", ([, publishFails]) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse(NOW));
        const { relay, currentShell, publications } = yield* makeTestRelay({
          respond: (attempt) =>
            publishFails && attempt === 2
              ? new Response("unavailable", { status: 503 })
              : Response.json({ ok: true, deliveries: [] }),
        });
        yield* Ref.set(currentShell, shell(working("person", 1)));
        yield* relay.publishThread(THREAD_ID);
        if (publishFails) {
          yield* Ref.set(currentShell, shell({ ...working("person", 1), ...first }));
          yield* relay.publishThread(THREAD_ID);
        }
        yield* Ref.set(currentShell, shell({ ...ended("person", "completed", 1, 13), ...first }));
        if (publishFails) yield* TestClock.adjust("1 second");
        else yield* relay.publishThread(THREAD_ID);
        yield* relay.drain;
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
        assert.equal(publications.length, publishFails ? 3 : 2);
        assert.equal(publications.at(-1)?.state?.phase, "waiting_for_input");
      }),
    );

    it.effect("reaches the phone again after a server restart", () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(DateTime.toEpochMillis(later(60)));
        const waiting = shell({ ...ended("person", "completed", 1, 13), ...first });
        const { relay, currentShell, publications } = yield* makeTestRelay({
          catchUpThreads: [waiting],
        });
        yield* Ref.set(currentShell, waiting);
        yield* relay.start();
        yield* TestClock.adjust("1 second");
        yield* relay.drain;
        assert.deepEqual(
          publications.map(({ state }) => state?.phase),
          ["waiting_for_input"],
        );
      }),
    );
  });

  it.effect("stays quiet about a run a coordinator oversaw, also once it lets the thread go", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(NOW));
      const { relay, currentShell, publications } = yield* makeTestRelay();
      const show = Effect.fnUntraced(function* (overrides: Partial<OrchestrationV2ThreadShell>) {
        yield* Ref.set(currentShell, shell(overrides));
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
      });
      const overseenByThreadId = ThreadId.make("coordinator");
      const finished = (run: string) => ({
        status: "completed" as const,
        latestRunId: RunId.make(run),
        latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:05.000Z"),
      });
      yield* show({ overseenByThreadId, latestRunId: RunId.make("run-1") });
      yield* show({ overseenByThreadId, ...finished("run-1") });
      yield* show({ overseenByThreadId: null, ...finished("run-1") });
      assert.deepEqual(publications, []);

      yield* show({ overseenByThreadId: null, ...finished("run-2") });
      assert.deepEqual(
        publications.map(({ state }) => state?.phase),
        ["completed"],
      );
    }),
  );

  it.effect("holds a completion through a continuation gap, then publishes it once", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, shell());
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running"],
      );

      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running", "completed"],
      );
    }),
  );

  it.effect.each([
    [
      "publishes a held completion before a coordinator's wake that replaces it",
      "message:coordinator-wake:1",
      true,
      ["running", "completed", "running", null],
    ],
    [
      "announces once when background work resumes the agent during the hold",
      "message:background-work",
      false,
      ["running", "completed"],
    ],
  ] as const)("%s", ([, prompt, latestRunQuietWake, phases]) =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay({
        promptByRun: { "run-2": prompt },
      });
      const next = { latestRunId: RunId.make("run-2"), latestRunBackgroundWake: true };
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("2 seconds");
      yield* Ref.set(currentShell, shell(next));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      yield* Ref.set(currentShell, shell({ ...next, status: "completed", latestRunQuietWake }));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        [...phases],
      );
    }),
  );

  it.effect("still publishes a completion when the thread settles during the hold", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      const completed = shell({ status: "completed" });
      yield* Ref.set(currentShell, completed);
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, {
        ...completed,
        settledOverride: "settled",
        settledAt: yield* DateTime.now,
        lastVisitedAt: null,
      });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed"],
      );

      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed", null],
      );
    }),
  );

  it.effect("retries a failed completion even after the thread settles", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: (attempt) =>
          attempt === 2
            ? new Response("unavailable", { status: 503 })
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      const completed = shell({ status: "completed" });
      yield* Ref.set(currentShell, completed);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      yield* Ref.set(currentShell, {
        ...completed,
        settledOverride: "settled",
        settledAt: yield* DateTime.now,
        lastVisitedAt: null,
      });
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed", "completed"],
      );

      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.at(-1)?.state ?? null, null);
    }),
  );

  it.effect("stops publishing after the relay rejects the link until it is relinked", () =>
    Effect.gen(function* () {
      let rejectLink = true;
      const { relay, secrets, publications } = yield* makeTestRelay({
        respond: () =>
          rejectLink
            ? Response.json(
                {
                  _tag: "RelayAuthInvalidError",
                  code: "auth_invalid",
                  reason: "not_authorized",
                  traceId: "trace",
                },
                { status: 401 },
              )
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("10 minutes");
      yield* relay.publishThread(THREAD_ID);
      yield* relay.drain;
      assert.equal(publications.length, 1);

      rejectLink = false;
      yield* secrets.set(
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        new TextEncoder().encode("credential-2"),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);
    }),
  );

  it.effect("pauses all publishing for the relay's retry-after, then publishes once", () =>
    Effect.gen(function* () {
      let rateLimited = false;
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: () =>
          rateLimited
            ? Response.json(
                {
                  _tag: "RelayAgentActivityPublishRateLimitedError",
                  code: "agent_activity_publish_rate_limited",
                  retryAfterSeconds: 60,
                  traceId: "trace",
                },
                { status: 429 },
              )
            : Response.json({ ok: true, deliveries: [] }),
      });
      const completed = (id: string, at: DateTime.Utc) =>
        shell({
          status: "completed",
          latestRunId: RunId.make(id),
          latestRunCompletedAt: at,
          updatedAt: at,
        });
      const first = DateTime.makeUnsafe(NOW);
      yield* Ref.set(currentShell, completed("first", first));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications[0]?.state?.phase, "completed");

      rateLimited = true;
      yield* Ref.set(currentShell, shell({ latestRunId: RunId.make("next") }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);

      // The relay never saw the next run start. Its completion still needs to reach the relay.
      rateLimited = false;
      yield* TestClock.adjust("30 seconds");
      const next = DateTime.add(first, { seconds: 35 });
      yield* Ref.set(currentShell, completed("next", next));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);

      yield* TestClock.adjust("30 seconds");
      yield* relay.drain;
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 3);
      assert.include(publications[2]?.state, {
        phase: "completed",
        updatedAt: DateTime.formatIso(next),
      });
    }),
  );
});

it.effect("sends a deleted thread's failed removal after a restart", () =>
  Effect.gen(function* () {
    let relayReachable = true;
    const respond = () =>
      relayReachable
        ? Response.json({ ok: true, deliveries: [] })
        : new Response("unavailable", { status: 503 });
    const sharedConfigContext = yield* Layer.build(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "t3code-agent-awareness-restart-test-",
      }).pipe(Layer.provide(NodeServices.layer)),
    );
    const sharedSecrets = yield* ServerSecretStore.ServerSecretStore.pipe(
      Effect.provide(
        ServerSecretStore.layer.pipe(
          Layer.provide(Layer.succeedContext(sharedConfigContext)),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
    yield* sharedSecrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
    yield* sharedSecrets.set(
      RELAY_URL_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* sharedSecrets.set(
      RELAY_ISSUER_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* sharedSecrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-1"),
    );
    // The first server's scope closes like a process exit, dropping its timers.
    yield* Effect.scoped(
      Effect.gen(function* () {
        const before = yield* makeTestRelay({ respond, sharedSecrets });
        yield* before.relay.publishThread(THREAD_ID);
        relayReachable = false;
        yield* Ref.set(before.currentShell, null);
        yield* before.relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* before.relay.drain;
        assert.deepEqual(
          before.publications.map((publication) => publication.state?.phase ?? null),
          ["running", null],
        );
      }),
    );

    relayReachable = true;
    const after = yield* makeTestRelay({ respond, sharedSecrets });
    yield* Ref.set(after.currentShell, null);
    yield* after.relay.start();
    yield* TestClock.adjust("1 second");
    yield* after.relay.drain;
    yield* TestClock.adjust("5 seconds");
    yield* after.relay.drain;
    assert.deepEqual(
      after.publications.map((publication) => publication.state),
      [null],
    );

    const again = yield* makeTestRelay({ respond, sharedSecrets });
    yield* Ref.set(again.currentShell, null);
    yield* again.relay.start();
    yield* TestClock.adjust("6 seconds");
    yield* again.relay.drain;
    assert.equal(again.publications.length, 0);
  }),
);

it.effect.each([
  { removal: "rate limited", status: 429 },
  { removal: "failed", status: 503 },
  { removal: "unconfirmed", status: null },
] as const)("does not send an unlinked link's $removal removal to the next link", ({ status }) =>
  Effect.gen(function* () {
    let relayAccepts = true;
    const { relay, secrets, currentShell, publications } = yield* makeTestRelay({
      respond: () =>
        relayAccepts
          ? Response.json({ ok: true, deliveries: [] })
          : status === 429
            ? Response.json(
                {
                  _tag: "RelayAgentActivityPublishRateLimitedError",
                  code: "agent_activity_publish_rate_limited",
                  retryAfterSeconds: 60,
                  traceId: "trace",
                },
                { status },
              )
            : new Response("unavailable", { status: 503 }),
    });
    yield* relay.publishThread(THREAD_ID);
    relayAccepts = false;
    yield* Ref.set(currentShell, null);
    yield* relay.publishThread(THREAD_ID);
    if (status !== null) {
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
    }
    assert.deepEqual(
      publications.map((publication) => publication.state?.phase ?? null),
      status === null ? ["running"] : ["running", null],
    );

    yield* secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
    yield* relay.forgetLink;
    assert.isTrue(Option.isNone(yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)));
    yield* secrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-2"),
    );
    relayAccepts = true;
    yield* relay.start();
    // Past the catch-up, the rate limit, every retry delay and the confirmation that follows.
    for (const step of ["1 second", "60 seconds", "5 seconds"] as const) {
      yield* TestClock.adjust(step);
      yield* relay.drain;
    }
    assert.equal(publications.length, status === null ? 1 : 2);
    assert.isTrue(Option.isNone(yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)));
  }),
);

it.effect.each([429, 503] as const)(
  "forgets the link without waiting for a publish the relay answers later with %i",
  (status) =>
    Effect.gen(function* () {
      let answer = (_response: Response) => {};
      let reached = () => {};
      const held = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const { relay, secrets, currentShell, publications } = yield* makeTestRelay({
        respond: (attempt) => {
          if (attempt !== 2) return Response.json({ ok: true, deliveries: [] });
          reached();
          return new Promise<Response>((resolve) => {
            answer = resolve;
          });
        },
      });
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, null);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* Effect.promise(() => held);

      yield* secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
      yield* relay.forgetLink;
      yield* secrets.set(
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        new TextEncoder().encode("credential-2"),
      );
      answer(
        status === 429
          ? Response.json(
              {
                _tag: "RelayAgentActivityPublishRateLimitedError",
                code: "agent_activity_publish_rate_limited",
                retryAfterSeconds: 60,
                traceId: "trace",
              },
              { status },
            )
          : new Response("unavailable", { status }),
      );
      yield* relay.drain;
      yield* relay.start();
      for (const step of ["1 second", "60 seconds", "5 seconds"] as const) {
        yield* TestClock.adjust(step);
        yield* relay.drain;
      }
      assert.equal(publications.length, 2);
      assert.isTrue(Option.isNone(yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)));
    }),
);

const runTerminalRestartCase = (phase: "completed" | "failed") =>
  Effect.gen(function* () {
    let relayReachable = true;
    const respond = () =>
      relayReachable
        ? Response.json({ ok: true, deliveries: [] })
        : new Response("unavailable", { status: 503 });
    const sharedConfigContext = yield* Layer.build(
      ServerConfig.layerTest(process.cwd(), {
        prefix: `t3code-agent-awareness-${phase}-restart-test-`,
      }).pipe(Layer.provide(NodeServices.layer)),
    );
    const sharedSecrets = yield* ServerSecretStore.ServerSecretStore.pipe(
      Effect.provide(
        ServerSecretStore.layer.pipe(
          Layer.provide(Layer.succeedContext(sharedConfigContext)),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
    yield* sharedSecrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
    yield* sharedSecrets.set(
      RELAY_URL_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* sharedSecrets.set(
      RELAY_ISSUER_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* sharedSecrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-1"),
    );
    const completedAt = yield* DateTime.now;
    const terminalShell = shell({
      status: phase,
      latestRunId: RunId.make("run-1"),
      latestRunCompletedAt: completedAt,
      updatedAt: completedAt,
    });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const before = yield* makeTestRelay({ respond, sharedSecrets });
        yield* before.relay.publishThread(THREAD_ID);
        relayReachable = false;
        yield* Ref.set(before.currentShell, terminalShell);
        yield* before.relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* before.relay.drain;
        assert.equal(before.publications[0]?.state?.phase, "running");
        assert.equal(before.publications.at(-1)?.state?.phase, phase);
      }),
    );

    // Ensure the restarted relay initializes with startedAt > completedAt so startup
    // cannot rely on terminalWorkSinceStart and must reconcile from persisted state.
    yield* TestClock.adjust("1 second");
    relayReachable = true;
    const after = yield* makeTestRelay({ respond, sharedSecrets });
    yield* Ref.set(after.currentShell, terminalShell);
    yield* after.relay.start();
    yield* TestClock.adjust("1 second");
    yield* after.relay.drain;
    yield* TestClock.adjust("5 seconds");
    yield* after.relay.drain;
    assert.deepEqual(
      after.publications.map((publication) => publication.state?.phase ?? null),
      [phase],
    );

    const again = yield* makeTestRelay({ respond, sharedSecrets });
    yield* Ref.set(again.currentShell, terminalShell);
    yield* again.relay.start();
    yield* TestClock.adjust("6 seconds");
    yield* again.relay.drain;
    assert.equal(again.publications.length, 0);
  });

it.effect("sends an unconfirmed completed update after a restart", () =>
  runTerminalRestartCase("completed"),
);

it.effect("sends an unconfirmed failed update after a restart", () =>
  runTerminalRestartCase("failed"),
);

it.effect("catches up after startup without polling after success", () =>
  Effect.gen(function* () {
    const { relay, secrets, secretReads, catchUp, publications } = yield* makeTestRelay({
      catchUpThreads: [shell()],
    });
    yield* relay.start();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 1);
    assert.equal(publications.length, 1);
    assert.include(publications[0]?.state, {
      threadId: THREAD_ID,
      projectTitle: "Project",
      threadTitle: "Thread",
      phase: "running",
    });

    yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("false"));
    yield* relay.requestCatchUp();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 1);

    yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
    yield* relay.requestCatchUp();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 2);

    const readsBeforeIdle = secretReads.length;
    // Stay under the heartbeat interval: a running thread is re-published every few minutes.
    yield* TestClock.adjust("3 minutes");
    assert.equal(catchUp.activitySnapshotReads, 2);
    assert.equal(secretReads.length, readsBeforeIdle);

    yield* secrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-2"),
    );
    yield* relay.requestCatchUp();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 3);
    assert.equal(publications.length, 2);
    assert.equal(publications[1]?.state?.threadId, THREAD_ID);
  }),
);
