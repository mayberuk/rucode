import * as UsageLedgerStore from "../usage/ledger/UsageLedgerStore.ts";
import * as SqlClient from "effect/sql/SqlClient";
import { recordUsage } from "./CoordinatorUsage.testkit.ts";
import {
  CommandId,
  NodeId,
  EnvironmentId,
  MessageId,
  ProviderThreadId,
  ProviderTurnId,
  EventId,
  ProjectId,
  RunId,
  RunAttemptId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorCallId,
  CoordinatorError,
  GrantEntryId,
  type CoordinatorCall,
  StandingOrderId,
  WatchId,
  type CallDraft,
  type CoordinatorThreadRecord,
  type DelegateRegistration,
  type Fact,
  type ModelMix,
  type CoordinatorSnapshot,
  type CoordinatorSpend,
  type RuleEffect,
  type RoutingTarget,
  type RuleId,
  type SourceHealth,
  type WakeItem,
  type StandingOrder,
} from "@t3tools/contracts/coordinator";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as AgentScope from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { UsageService } from "../usage/UsageService.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  COORDINATOR_ROLE_INSTRUCTIONS,
  RUCODE_FLAG_INSTRUCTION,
} from "@t3tools/provider-core/server/runtimeInstructions";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import {
  makeRun,
  runEvent,
  makeThread,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { StopSwitch } from "../chief/services.ts";
import * as TurnContext from "../mcp/toolkits/coordinator/turnContext.ts";
import { switchLive } from "./CoordinatorLive.ts";
import { cacheWindowLayer } from "./WakeScheduler.ts";
import * as Runner from "../processRunner.ts";
import * as Providers from "../provider/ProviderRegistry.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import { CoordinatorThread } from "../orchestration-v2/IdleCompaction.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { OrchestratorProjectionError, OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import * as Folders from "../project/ManagedProjectFolders.ts";
import { usageTestLayer } from "./CoordinatorUsage.testkit.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as CoordinatorRecords from "./coordinatorRecords.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ProcessRunner } from "../processRunner.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { HostResources } from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CoordinatorCalls } from "./CoordinatorCalls.ts";
import { CoordinatorGrant } from "./CoordinatorGrant.ts";
import {
  CoordinatorRegistry,
  CoordinatorRotation,
  layer as registryLayer,
  type RegistryChange,
} from "./CoordinatorRegistry.ts";
import {
  CoordinatorInputs,
  CoordinatorService,
  inputsLayer,
  isCoordinatorThread,
  layer as serviceLayer,
  overseerOf,
  readsLayer,
  wakeInputsLayer,
  unavailable,
} from "./CoordinatorService.ts";
import { DispatchFeedIngest } from "./DispatchFeedIngest.ts";
import { EvidenceHelper } from "./EvidenceHelper.ts";
import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import { PeerStatusForward } from "./PeerStatusForward.ts";
import { CoordinatorDirectory } from "./CoordinatorDirectory.ts";
import { StandingOrders, layer as realOrders } from "./StandingOrders.ts";
import { STANDING_ORDER_SEED } from "./grantSeed.ts";
import { WakeInputs, WakeRules, layer as realRules } from "./WakeRules.ts";
import { renderLog } from "./coordinatorLog.ts";
import {
  WakeScheduler,
  CacheWindowSource,
  WakeDelivery,
  deliveryLayer,
  layer as realScheduler,
} from "./WakeScheduler.ts";

const START = Date.parse("2026-12-13T10:30:00.000Z");
const at = (seconds: number) => DateTime.formatIso(DateTime.makeUnsafe(START + seconds * 1000));
const coordinator = ThreadId.make("thread:coordinator");
const registered = ThreadId.make("thread:registered");
const unlisted = ThreadId.make("thread:unlisted");
const worker = ThreadId.make("thread:worker");
const other = ThreadId.make("thread:other");
const stranger = ThreadId.make("thread:stranger");
const person = { kind: "person" } as const;
const helper = { kind: "thread", threadId: worker } as const;

const fact = <A>(
  value: A | null,
  source: Fact<A>["source"] = "rucode-events",
  budgetSeconds: number | null = null,
): Fact<A> => ({ value, source, observedAt: at(0), budgetSeconds });

const record = (
  threadId: ThreadId,
  overrides: Partial<CoordinatorThreadRecord> = {},
): CoordinatorThreadRecord => ({
  threadId,
  projectId: ProjectId.make("project:rucode"),
  title: `Title of ${threadId}`,
  link: {
    threadId,
    overseerThreadId: coordinator,
    reason: "marked-by-person",
    createdAt: at(-3600),
    createdBy: "person",
    releasedAt: null,
  },
  provider: fact({ providerKind: "claudeAgent", model: null }),
  helpers: fact({ claude: 0, codex: 0 }),
  status: fact({ threadStatus: "running", update: null, needs: "nothing" }, "status-tool"),
  stage: fact({ stage: "building", step: null, stageSource: "coordinator" }, "coordinator"),
  health: "ok",
  group: "on-track",
  waitingOn: fact(null),
  nextExpected: fact(null),
  spend: fact(null, "usage-pricing"),
  run: fact(null, "dispatch-feed"),
  progress: fact([], "dispatch-feed"),
  pullRequests: fact([]),
  stageClaim: null,
  hold: null,
  lastHeardAt: at(0),
  ...overrides,
});

const live = (
  source: SourceHealth["source"],
  heardAt: string,
  state: SourceHealth["state"] = "live",
): SourceHealth => ({
  source,
  state,
  lastHeardAt: heardAt as SourceHealth["lastHeardAt"],
  budgetSeconds: 3600,
});

const scratch = ProjectId.make("project:scratch");
const instance = ProviderInstanceId.make("codex-work");
const createInput = {
  name: "Work",
  scope: { patterns: ["MOBILE-*", "gitlab.sezzle.com/*"], unmatched: false },
  providerInstanceId: instance,
  model: "model-b",
  dailyBudgetUsd: 0.25,
};
const createdProfile = { ...createInput, limitStops: true, createdAt: at(0) };
const activeRun = RunId.make("run:active");
const providerThread = ProviderThreadId.make("provider:current");
const freshMessage = MessageId.make("message:fresh");
const legacyInstance = ProviderInstanceId.make("legacy");
const legacyProfile = {
  name: "Coordinator",
  scope: { patterns: [], unmatched: true },
  providerInstanceId: legacyInstance,
  model: "legacy-model",
  dailyBudgetUsd: 50,
  createdAt: at(0),
};

interface Lifecycle {
  created: ThreadId[];
  sent: string[];
  /** What a fresh start sends, when RuCode has something on record. */
  freshText?: string;
  operations: string[];
  settles: CommandId[];
  active: boolean;
  failure?:
    | "scratch"
    | "dispatch"
    | "send"
    | "stop"
    | "timeout"
    | "wait"
    | "settle"
    | "projection"
    | "missing";
  endedBeforeStop?: boolean;
  usedTokens?: number;
  budget?: number;
  routingTarget?: RoutingTarget | null;
}

class Rig extends Context.Service<
  Rig,
  {
    readonly lifecycle: Lifecycle;
    readonly records: Ref.Ref<ReadonlyArray<CoordinatorThreadRecord>>;
    readonly coordinatorThread: Ref.Ref<ThreadId | null>;
    readonly eventsHealth: Ref.Ref<SourceHealth["state"]>;
    readonly changes: PubSub.PubSub<RegistryChange>;
    readonly ruleEdits: Ref.Ref<ReadonlyArray<string>>;
    readonly grantEdits: Ref.Ref<ReadonlyArray<string>>;
    readonly grantReads: Ref.Ref<number>;
    readonly reached: Ref.Ref<ReadonlyArray<string>>;
    readonly delegateReads: Ref.Ref<ReadonlyArray<ThreadId | null>>;
    readonly states: Ref.Ref<ReadonlyArray<{ readonly id: RuleId; readonly effect: RuleEffect }>>;
  }
>()("t3/coordinator/CoordinatorService.test/Rig") {}

const rigLayer = Layer.effect(
  Rig,
  Effect.gen(function* () {
    return Rig.of({
      lifecycle: { created: [], sent: [], operations: [], settles: [], active: false },
      records: yield* Ref.make<ReadonlyArray<CoordinatorThreadRecord>>([record(worker)]),
      coordinatorThread: yield* Ref.make<ThreadId | null>(coordinator),
      eventsHealth: yield* Ref.make<SourceHealth["state"]>("live"),
      changes: yield* PubSub.unbounded<RegistryChange>(),
      ruleEdits: yield* Ref.make<ReadonlyArray<string>>([]),
      grantEdits: yield* Ref.make<ReadonlyArray<string>>([]),
      grantReads: yield* Ref.make(0),
      reached: yield* Ref.make<ReadonlyArray<string>>([]),
      delegateReads: yield* Ref.make<ReadonlyArray<ThreadId | null>>([]),
      states: yield* Ref.make<ReadonlyArray<{ readonly id: RuleId; readonly effect: RuleEffect }>>([
        { id: "thread-asks-question", effect: "now" },
      ]),
    });
  }),
);

const inputs = Layer.effect(
  CoordinatorInputs,
  Effect.gen(function* () {
    const rig = yield* Rig;
    return CoordinatorInputs.of({
      thread: (threadId) =>
        Effect.succeed({ title: `Title of ${threadId}`, parentThreadId: null, worktreePath: null }),
      openQuestions: () => Effect.succeed([]),
      records: CoordinatorRecords.none,
      stopFacts: () => Effect.succeed(null),
      pendingInputRequest: () => Effect.succeed(null),
      threadState: () =>
        Effect.succeed({
          turnRunning: false,
          backgroundTasks: false,
          commandRunning: false,
          lastRunEndedAt: null,
          settled: false,
          snoozedUntil: null,
        }),
      machine: Effect.succeed({
        value: null,
        source: "referee" as const,
        observedAt: at(0),
        budgetSeconds: 30,
        sources: [],
      }),
      flags: () => Effect.succeed({ path: null, flags: null }),
      modelMix: (target) =>
        Effect.sync(() => {
          rig.lifecycle.routingTarget = target;
          return fact<ModelMix>(null, "usage-pricing", 600);
        }),
      spend: ({ dailyBudgetUsd }) =>
        Effect.sync(() => {
          rig.lifecycle.budget = dailyBudgetUsd;
          return fact<CoordinatorSpend>(null, "usage-pricing", 600);
        }),
      delegate: (threadId) =>
        Effect.gen(function* () {
          yield* Ref.update(rig.delegateReads, (reads) => [...reads, threadId]);
          const value: DelegateRegistration =
            threadId === null
              ? { state: "no-coordinator", threadId: null, reason: null }
              : threadId === registered
                ? { state: "registered", threadId, reason: null }
                : { state: "not-registered", threadId, reason: "not in the delegate list" };
          return {
            value,
            source: "dispatch-cli" as const,
            observedAt: at(0),
            budgetSeconds: 600,
            sources: [live("dispatch-cli", at(0))],
          };
        }),
    });
  }),
);

const threadLayers = (state: Lifecycle) => {
  const current = () => state.created.at(-1) ?? coordinator;
  const disabled = new ThreadManagement.ThreadManagementProviderInstanceDisabledError({
    projectId: scratch,
    instanceId: instance,
  });
  return Layer.mergeAll(
    Layer.mock(Folders.ManagedProjectFolders)({
      namedProjectsRoot: import.meta.dirname,
      ensureScratchProject: Effect.suspend(() => {
        state.operations.push("scratch");
        return state.failure === "scratch"
          ? Effect.fail(new Folders.ScratchUnavailableError({ baseDir: "unavailable" }))
          : Effect.succeed({ projectId: scratch });
      }),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      dispatch: (command) =>
        Effect.gen(function* () {
          if (command.type === "thread.stop") {
            const { commandId, ...stop } = command;
            assert.isNotEmpty(commandId);
            assert.deepStrictEqual(stop, {
              type: "thread.stop",
              threadId: current(),
              stopDelegatedTasks: false,
            });
            assert.isTrue(state.active);
            state.operations.push("stop");
            if (state.failure === "stop") return yield* disabled;
            if (state.endedBeforeStop) state.active = false;
            return {} as never;
          }
          assert.strictEqual(command.type, "thread.create");
          if (command.type !== "thread.create") return yield* Effect.die("unexpected command");
          const { threadId, commandId, ...payload } = command;
          assert.isNotEmpty(threadId);
          assert.isNotEmpty(commandId);
          assert.deepStrictEqual(payload, {
            type: "thread.create",
            projectId: scratch,
            title: "Work coordinator",
            titleRenamed: true,
            modelSelection: { instanceId: instance, model: "model-b" },
            createdBy: "user",
            creationSource: "server",
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          state.operations.push("dispatch");
          if (state.failure === "dispatch") return yield* disabled;
          state.created.push(threadId);
          return {} as never;
        }),
      getThreadShell: (id) =>
        Effect.gen(function* () {
          assert.include([current(), registered, unlisted], id);
          if (state.failure === "projection") {
            return yield* new OrchestratorProjectionError({ threadId: id });
          }
          if (state.failure === "missing") return null;
          return {
            id,
            projectId: scratch,
            providerInstanceId: legacyInstance,
            modelSelection: { instanceId: legacyInstance, model: "legacy-model" },
            activeRunId: state.active ? activeRun : null,
            archivedAt: null,
          } as OrchestrationV2ThreadShell;
        }),
      getThreadRecords: (id, fields, filter) =>
        Effect.sync(() => {
          assert.include([current(), registered, unlisted], id);
          if (fields[0] === "runs") {
            assert.deepStrictEqual<readonly string[]>(fields, ["runs"]);
            assert.strictEqual(filter, undefined);
            return {
              thread: {
                activeProviderThreadId: state.usedTokens === undefined ? null : providerThread,
              },
              runs:
                state.usedTokens === undefined
                  ? []
                  : [
                      { ordinal: 3, freshContext: true, userMessageId: freshMessage },
                      {
                        ordinal: 4,
                        freshContext: false,
                        userMessageId: MessageId.make("message:ordinary"),
                      },
                      {
                        ordinal: 1,
                        freshContext: true,
                        userMessageId: MessageId.make("message:older"),
                      },
                    ],
            } as never;
          }
          assert.deepStrictEqual<readonly string[]>(fields, ["providerTurns"]);
          assert.deepStrictEqual(filter, {
            providerTurnThreadIds: [providerThread],
            latestProviderTurnOnly: true,
          });
          return { providerTurns: [{ tokenUsage: { usedTokens: state.usedTokens } }] } as never;
        }),
      getMessagesById: (id, ids) =>
        Effect.sync(() => {
          assert.strictEqual(id, current());
          assert.deepStrictEqual(ids, [freshMessage]);
          return new Map([
            [freshMessage, { createdAt: DateTime.makeUnsafe(START + 8000) }],
          ]) as never;
        }),
      sendToThread: ({ commandId, messageId, ...send }) =>
        Effect.gen(function* () {
          assert.isNotEmpty(commandId);
          assert.isNotEmpty(messageId);
          assert.deepStrictEqual(send, {
            projectId: scratch,
            threadId: current(),
            text: state.freshText ?? COORDINATOR_ROLE_INSTRUCTIONS,
            freshContext: true,
            mode: "queue",
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
          });
          if (state.failure === "send") return yield* disabled;
          state.sent.push(messageId);
          return {} as never;
        }),
      waitForThread: ({ timeoutMs, ...input }) =>
        Effect.gen(function* () {
          assert.isAbove(timeoutMs, 0);
          assert.deepStrictEqual(input, {
            projectId: scratch,
            threadId: current(),
            runId: activeRun,
          });
          assert.strictEqual(state.operations.at(-1), "stop");
          state.operations.push("wait");
          if (state.failure === "wait") return yield* disabled;
          state.active = state.failure === "timeout";
          return { threadId: current(), run: null, timedOut: state.active };
        }),
      closeThread: ({ commandId, ...input }) =>
        Effect.gen(function* () {
          assert.notInclude(state.settles, commandId);
          state.settles.push(commandId);
          assert.deepStrictEqual(input, {
            action: "settle",
            threadId: current(),
            byOwnAgent: false,
          });
          state.operations.push("settle");
          if (state.failure === "settle" || state.active) return yield* disabled;
          return { sequence: 1 };
        }),
    }),
  );
};

const doubles = Layer.unwrap(
  Effect.gen(function* () {
    const rig = yield* Rig;
    const noteRule = (entry: string) => Ref.update(rig.ruleEdits, (edits) => [...edits, entry]);
    const reach = (what: string) =>
      Ref.update(rig.reached, (reached) => [...reached, what]).pipe(Effect.as({} as never));
    return Layer.mergeAll(
      threadLayers(rig.lifecycle),
      Layer.mock(PeerStatusForward)({}),
      Layer.mock(CoordinatorRegistry)({
        start: () => Effect.void,
        records: Ref.get(rig.records),
        budgetRecords: () => Ref.get(rig.records),
        record: (threadId) =>
          Effect.flatMap(Ref.get(rig.records), (records) => {
            const found = records.find((entry) => entry.threadId === threadId);
            return found === undefined
              ? Effect.fail(new CoordinatorError({ reason: "not_found", detail: threadId }))
              : Effect.succeed(found);
          }),
        coordinatorThreadId: Ref.get(rig.coordinatorThread),
        overseenThreadIds: Effect.map(Ref.get(rig.records), (records) =>
          records.filter((entry) => entry.link.releasedAt === null).map((entry) => entry.threadId),
        ),
        setCoordinatorThread: (threadId, writeSettings) =>
          (writeSettings ?? Effect.void).pipe(
            Effect.andThen(Ref.set(rig.coordinatorThread, threadId)),
          ),
        sourceHealth: Effect.map(Ref.get(rig.eventsHealth), (state) =>
          live("rucode-events", at(0), state),
        ),
        changes: Stream.fromPubSub(rig.changes),
        oversee: (input) => reach(`oversee:${input.threadId}:${input.reason}`),
        release: (threadId) => reach(`release:${threadId}`),
        markPersonChat: (threadId) => reach(`person-chat:${threadId}`),
        setStage: (threadId) => reach(`setStage:${threadId}`),
        setHold: (threadId) => reach(`setHold:${threadId}`),
        estimate: (threadId) => reach(`estimate:${threadId}`),
        reportStatus: (threadId, report) =>
          Ref.update(rig.reached, (reached) => [
            ...reached,
            `reportStatus:${threadId}${report.needsDetail === undefined ? "" : `:${report.needsDetail}`}${report.report === undefined ? "" : ":form"}`,
          ]).pipe(Effect.as({ stageIgnored: null })),
        setSpendCeiling: (threadId, usd) => reach(`ceiling:${threadId}:${usd}`),
      }),
      Layer.mock(DispatchFeedIngest)({
        start: Effect.void,
        runs: Effect.succeed([]),
        changes: Stream.empty,
        health: Effect.succeed(live("dispatch-feed", at(0))),
      }),
      Layer.mock(CoordinatorCalls)({
        open: Effect.succeed([]),
        reviewedToday: Effect.succeed([]),
        implementationToday: Effect.succeed([]),
        changes: Stream.empty,
        routeQuestions: () => {},
        raise: (caller) =>
          reach(`raise:${caller.kind === "thread" ? caller.threadId : caller.kind}`),
        complete: (callId) => reach(`complete:${callId}`),
      }),
      Layer.mock(CoordinatorGrant)({
        entries: Ref.update(rig.grantReads, (reads) => reads + 1).pipe(Effect.as([])),
        check: (caller) =>
          reach(`check:${caller.kind === "thread" ? caller.threadId : caller.kind}`),
        recordCreation: (caller) =>
          reach(`recordCreation:${caller.kind === "thread" ? caller.threadId : caller.kind}`),
        completeDeletion: () => reach("completeDeletion"),
        upsert: (_caller, input) =>
          Ref.update(rig.grantEdits, (edits) => [...edits, `upsert:${input.label}`]).pipe(
            Effect.andThen(Effect.die("unexpected grant upsert")),
          ),
        retire: (_caller, id) =>
          Ref.update(rig.grantEdits, (edits) => [...edits, `retire:${id}`]).pipe(
            Effect.andThen(Effect.void),
          ),
      }),
      Layer.mock(StandingOrders)({
        watches: Effect.succeed([]),
        list: Effect.succeed([]),
        leftOutFor: () => Effect.succeed([]),
        upsert: () => reach("upsertOrder"),
        retire: (id) => reach(`retireOrder:${id}`),
        watch: () => reach("watch"),
        removeWatch: (id) => reach(`removeWatch:${id}`),
      }),
      Layer.mock(WakeRules)({
        budgetWatch: Effect.succeed({ drivers: [], checks: [] }),
        idleSince: Effect.succeed(new Map()),
        start: () => Effect.void,
        states: Effect.map(Ref.get(rig.states), (states) =>
          states.map((state) => ({
            id: state.id,
            effect: state.effect,
            defaultEffect: state.effect,
            snoozedUntil: null,
            firesToday: [],
            lastFiredAt: null,
          })),
        ),
        setEffect: (_caller, ruleId, effect) => noteRule(`${ruleId}=${effect}`),
        snooze: (_caller, ruleId, until) => noteRule(`${ruleId} snoozed until ${until}`),
      }),
      Layer.mock(WakeScheduler)({
        start: () => Effect.void,
        dropPending: Effect.void,
        pending: Effect.succeed([]),
        nextBatchAt: Effect.succeed(null),
        cacheWindow: Effect.succeed(null),
        lastWake: Effect.succeed(null),
      }),
      Layer.mock(EvidenceHelper)({}),
    );
  }),
);

const stack = serviceLayer.pipe(
  Layer.provideMerge(readsLayer),
  Layer.provideMerge(Layer.mergeAll(doubles, inputs, CoordinatorStore.layer)),
  Layer.provideMerge(rigLayer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

// The loops sleep on the test clock from the moment the layer builds, so it must already read START
// then; setting it afterwards replays every sleep between 1970 and START.
const testLayer = Layer.unwrap(TestClock.setTime(START).pipe(Effect.as(stack)));

const begin = Effect.yieldNow;

const publishFailure = Effect.flatMap(Rig, (rig) =>
  PubSub.publish(rig.changes, {
    kind: "thread-run-failed",
    threadId: worker,
    runId: RunId.make("run:worker"),
    errorClass: null,
  }),
);

const retitle = (title: string) =>
  Effect.flatMap(Rig, (rig) =>
    Ref.set(rig.records, [record(worker, { title })]).pipe(Effect.andThen(publishFailure)),
  );

const refusalOf = <A>(effect: Effect.Effect<A, CoordinatorError>) =>
  Effect.map(Effect.result(effect), (result) =>
    Result.isFailure(result) ? result.failure.reason : "succeeded",
  );

const receivingLayer = Layer.unwrap(
  TestClock.setTime(START).pipe(
    Effect.as(
      serviceLayer.pipe(
        Layer.provideMerge(realRules),
        Layer.provideMerge(realScheduler),
        Layer.provideMerge(wakeInputsLayer),
        Layer.provide(Layer.merge(NodeServices.layer, Layer.mock(ProcessRunner)({}))),
        Layer.provideMerge(readsLayer),
        Layer.provideMerge(
          Layer.mergeAll(
            doubles,
            inputs,
            CoordinatorStore.layer,
            Layer.mock(CacheWindowSource)({}),
            Layer.mock(WakeDelivery)({}),
          ),
        ),
        Layer.provideMerge(rigLayer),
        Layer.provideMerge(SqlitePersistence.layerMemory),
      ),
    ),
  ),
);

const mergedReport = {
  environmentId: EnvironmentId.make("box"),
  environmentLabel: "Box",
  threadId: other,
  title: "Publish",
  stage: "done",
  waitingOn: "approval",
  question: "Tag?",
  spendUsd: 4,
  reportedAt: at(-1799),
  pullRequests: [
    {
      number: 8,
      title: "Publish",
      repository: "org/project",
      state: "merged",
      mergedAt: at(-1800),
      checks: "passing",
      url: "https://example.com/8",
    },
  ],
} as const;
const remoteRow = {
  kind: "remote-thread",
  id: "box:thread:other",
  threadId: other,
  status: "active",
  createdAt: at(0),
  updatedAt: at(0),
  body: mergedReport,
} as const;
describe("the snapshot a person sees", () => {
  it.effect("keeps live work ahead of closed threads at the snapshot cap", () =>
    Effect.gen(function* () {
      const rig = yield* Rig;
      const service = yield* CoordinatorService;
      const active = Array.from({ length: 99 }, (_, index) =>
        record(ThreadId.make(`live:${index}`)),
      );
      const dispatchDriver = record(worker, {
        stage: fact({ stage: "done", step: null, stageSource: "dispatch" }, "dispatch-feed"),
      });
      const closed = record(other, { settledAt: at(-1), health: "attention" });
      yield* Ref.set(rig.records, [closed, ...active, dispatchDriver]);
      assert.deepStrictEqual(
        (yield* service.snapshot(person)).threads.map(({ threadId }) => threadId),
        [...active.map(({ threadId }) => threadId), worker],
      );
      const { text } = yield* service.handoverContext(person);
      assert.include(text.split("\n"), "Closed threads not listed: 1.");

      yield* Ref.set(rig.records, [closed, dispatchDriver]);
      assert.deepStrictEqual(
        (yield* service.snapshot(person)).threads.map(({ threadId }) => threadId),
        [worker, other],
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("cuts the runs closed longest ago and still counts every open one", () =>
    Effect.gen(function* () {
      const rig = yield* Rig;
      const service = yield* CoordinatorService;
      const open = (count: number) =>
        Array.from({ length: count }, (_, index) => record(ThreadId.make(`live:${index}`)));
      const settledLongAgo = record(stranger, { settledAt: at(-300) });
      const settledNow = record(other, { settledAt: at(-10) });
      const doneLately = record(unlisted, {
        stage: {
          ...fact({ stage: "done", step: null, stageSource: "coordinator" }, "coordinator"),
          observedAt: at(-100),
        },
      });
      yield* Ref.set(rig.records, [settledLongAgo, doneLately, settledNow, ...open(98)]);
      assert.deepStrictEqual(
        (yield* service.snapshot(person)).threads.slice(98).map(({ threadId }) => threadId),
        [other, unlisted],
      );

      // Long titles fill the page, and the one that asks is last, where the size limit cuts.
      const asking = record(ThreadId.make("live:asking"), {
        waitingOn: fact({ kind: "coordinator", label: "Which tag do we publish?", since: at(0) }),
      });
      const long = open(99).map((chat) => ({ ...chat, title: "t".repeat(150) }));
      yield* Ref.set(rig.records, [...long, asking]);
      const { text } = yield* service.handoverContext(person);
      assert.include(text.split("\n"), "Overseen threads: 100.");
      assert.include(text, "(live:asking): on-track, building; waits: Which tag do we publish?");
      // A stopped helper of the coordinator's keeps its question too.
      yield* Ref.set(rig.records, [
        { ...asking, helper: { parentThreadId: coordinator, running: false } },
      ]);
      assert.include(
        (yield* service.handoverContext(person)).text,
        "your helper, not running; waits: Which tag do we publish?",
      );
      assert.match(text, /- \d+ more chats/);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "keeps remote completion and merge after 30 minutes, then restores released work on a new question",
    () =>
      Effect.gen(function* () {
        const store = yield* CoordinatorStore.CoordinatorStore;
        const service = yield* CoordinatorService;
        yield* service.snoozeRule(person, "thread-asks-question", at(60));
        assert.deepStrictEqual(yield* service.peerReport(mergedReport), { woke: false });
        assert.deepStrictEqual((yield* service.snapshot(person)).remoteThreads, [mergedReport]);
        yield* TestClock.adjust("999 millis");
        assert.deepStrictEqual((yield* service.snapshot(person)).remoteThreads, [mergedReport]);
        yield* TestClock.adjust("1 millis");
        assert.deepStrictEqual((yield* service.snapshot(person)).remoteThreads, [
          {
            ...mergedReport,
            waitingOn: null,
            question: null,
            spendUsd: null,
          },
        ]);
        assert.deepStrictEqual(
          yield* store.getRecord("remote-thread", remoteRow.id),
          Option.some(remoteRow),
        );
        yield* service.release(person, other);
        assert.deepStrictEqual(
          yield* service.peerReport({ ...mergedReport, reportedAt: at(1), question: null }),
          { woke: false },
        );
        assert.deepStrictEqual((yield* service.snapshot(person)).remoteThreads, []);
        assert.deepStrictEqual(
          yield* store.getRecord("remote-thread", remoteRow.id),
          Option.some({ ...remoteRow, status: "released", updatedAt: at(1) }),
        );
        const followUp = { ...mergedReport, reportedAt: at(2), question: "Again?" };
        assert.deepStrictEqual(yield* service.peerReport(followUp), { woke: false });
        assert.include((yield* service.handoverContext(person)).text, "asks Again?");
        assert.deepStrictEqual((yield* service.snapshot(person)).remoteThreads, [followUp]);
      }).pipe(Effect.provide(receivingLayer)),
  );
  it.effect.each(["blocked", "paused", "building"] as const)(
    "expires open pull requests and live details for a remote thread last seen %s",
    (stage) =>
      Effect.gen(function* () {
        const service = yield* CoordinatorService;
        const report = {
          ...mergedReport,
          stage,
          pullRequests: [{ ...mergedReport.pullRequests[0], state: "open", mergedAt: null }],
        } as const;
        yield* (yield* CoordinatorStore.CoordinatorStore).putRecord({ ...remoteRow, body: report });
        assert.deepStrictEqual((yield* service.snapshot(person)).remoteThreads, [report]);
        yield* TestClock.adjust("1 second");
        assert.deepStrictEqual((yield* service.snapshot(person)).remoteThreads, [
          {
            ...report,
            stage: stage === "building" ? null : stage,
            waitingOn: null,
            question: null,
            spendUsd: null,
            pullRequests: [],
          },
        ]);
      }).pipe(Effect.provide(testLayer)),
  );
  it.effect(
    "releases one remote record locally, leaving the namesake on the other server alone",
    () =>
      Effect.gen(function* () {
        const store = yield* CoordinatorStore.CoordinatorStore;
        const service = yield* CoordinatorService;
        const second = {
          ...mergedReport,
          environmentId: EnvironmentId.make("laptop"),
          environmentLabel: "Laptop",
        };
        yield* store.putRecord(remoteRow);
        yield* store.putRecord({ ...remoteRow, id: "laptop:thread:other", body: second });
        assert.strictEqual(yield* refusalOf(service.release(person, other)), "grant_refused");
        assert.strictEqual(
          yield* refusalOf(service.release(person, other, EnvironmentId.make("other"))),
          "not_found",
        );
        yield* service.release(
          { kind: "thread", threadId: coordinator },
          other,
          mergedReport.environmentId,
        );
        assert.deepStrictEqual(
          yield* store.getRecord("remote-thread", remoteRow.id),
          Option.some({ ...remoteRow, status: "released" }),
        );
        assert.deepStrictEqual((yield* service.snapshot(person)).remoteThreads, [second]);
        yield* service.release(person, other);
        assert.deepStrictEqual((yield* service.snapshot(person)).remoteThreads, []);
        assert.deepStrictEqual(yield* Ref.get((yield* Rig).reached), []);
      }).pipe(Effect.provide(testLayer)),
  );
  it.effect("cuts finished remote threads first and says how many there are", () =>
    Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      const service = yield* CoordinatorService;
      const put = Effect.fnUntraced(function* (
        name: string,
        createdAt: string,
        stage: "done" | "building",
      ) {
        const threadId = ThreadId.make(`thread:${name}`);
        yield* store.putRecord({
          ...remoteRow,
          id: `box:${threadId}`,
          threadId,
          createdAt,
          body: {
            ...mergedReport,
            threadId,
            stage,
            waitingOn: null,
            question: null,
            reportedAt: at(0),
          },
        });
      });
      // The open ones are the oldest, so the newest 100 would hold none of them.
      for (let index = 0; index < 20; index++) yield* put(`open:${index}`, at(-10), "building");
      for (let index = 0; index < 80; index++) yield* put(`done:${index}`, at(0), "done");
      const fits = yield* service.snapshot(person);
      assert.strictEqual(fits.remoteThreads?.length, 100);
      assert.isUndefined(fits.remoteThreadTotal);

      for (let index = 80; index < 100; index++) yield* put(`done:${index}`, at(0), "done");
      const cut = yield* service.snapshot(person);
      assert.strictEqual(cut.remoteThreadTotal, 120);
      assert.strictEqual(cut.remoteThreads?.length, 100);
      assert.strictEqual(cut.remoteThreads?.filter(({ stage }) => stage === "building").length, 20);
    }).pipe(Effect.provide(testLayer)),
  );
  it.effect("folds a linked server's delegated helper into the thread above it", () =>
    Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      const service = yield* CoordinatorService;
      const parent = {
        ...mergedReport,
        stage: "building",
        waitingOn: null,
        question: null,
        reportedAt: at(0),
      } as const;
      const calm = {
        ...parent,
        threadId: ThreadId.make("thread:helper"),
        parentThreadId: parent.threadId,
        spendUsd: 2,
        pullRequests: [],
      };
      const blocked = {
        ...calm,
        threadId: ThreadId.make("thread:blocked"),
        stage: "blocked",
      } as const;
      for (const body of [parent, calm, blocked]) {
        yield* store.putRecord({
          ...remoteRow,
          id: `box:${body.threadId}`,
          threadId: body.threadId,
          body,
        });
      }
      const shown = (yield* service.snapshot(person)).remoteThreads ?? [];
      assert.sameDeepMembers([...shown], [{ ...parent, spendUsd: 6 }, blocked]);
    }).pipe(Effect.provide(testLayer)),
  );
  it.effect("carries value null for a fact past its budget and keeps the facts inside theirs", () =>
    Effect.gen(function* () {
      yield* begin;
      const rig = yield* Rig;
      yield* Ref.set(rig.records, [
        record(worker, {
          stage: fact(
            { stage: "building", step: null, stageSource: "coordinator" },
            "coordinator",
            60,
          ),
          helpers: fact({ claude: 2, codex: 1 }, "rucode-events", 600),
        }),
      ]);
      yield* TestClock.adjust("120 seconds");
      const service = yield* CoordinatorService;
      const snapshot = yield* service.snapshot(person);
      const thread = snapshot.threads[0]!;
      assert.strictEqual(thread.stage.value, null);
      assert.deepStrictEqual(thread.stage.observedAt, at(0));
      assert.deepStrictEqual(thread.helpers.value, { claude: 2, codex: 1 });
      assert.strictEqual(thread.health, "stale");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("keeps a fact that is exactly at its budget", () =>
    Effect.gen(function* () {
      yield* begin;
      const rig = yield* Rig;
      yield* Ref.set(rig.records, [
        record(worker, {
          stage: fact(
            { stage: "building", step: null, stageSource: "coordinator" },
            "coordinator",
            60,
          ),
        }),
      ]);
      yield* TestClock.adjust("60 seconds");
      const service = yield* CoordinatorService;
      const snapshot = yield* service.snapshot(person);
      assert.deepStrictEqual(snapshot.threads[0]!.stage.value, {
        stage: "building",
        step: null,
        stageSource: "coordinator",
      });
      assert.strictEqual(snapshot.threads[0]!.health, "ok");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("nulls a fact whose source has gone silent even inside its own budget", () =>
    Effect.gen(function* () {
      yield* begin;
      const rig = yield* Rig;
      yield* Ref.set(rig.records, [
        record(worker, { helpers: fact({ claude: 2, codex: 1 }, "rucode-events", 99999) }),
      ]);
      const service = yield* CoordinatorService;
      const before = yield* service.snapshot(person);
      assert.deepStrictEqual(before.threads[0]!.helpers.value, { claude: 2, codex: 1 });
      yield* Ref.set(rig.eventsHealth, "silent");
      const after = yield* service.snapshot(person);
      assert.strictEqual(after.threads[0]!.helpers.value, null);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("lists at most 100 threads, a failed one before other finished ones", () =>
    Effect.gen(function* () {
      yield* begin;
      const rig = yield* Rig;
      const failed = ThreadId.make("thread:many-104");
      yield* Ref.set(
        rig.records,
        Array.from({ length: 105 }, (_, index) => {
          const threadId = ThreadId.make(`thread:many-${index}`);
          return record(threadId, {
            settledAt: at(-index),
            health: threadId === failed ? "failed" : "ok",
          });
        }),
      );
      const service = yield* CoordinatorService;
      const snapshot = yield* service.snapshot(person);
      assert.strictEqual(snapshot.threads.length, 100);
      assert.strictEqual(snapshot.threadTotal, 105);
      assert.include(
        snapshot.threads.map(({ threadId }) => threadId),
        failed,
      );
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("the snapshot stream", () => {
  it.effect(
    "sends the current snapshot first and one snapshot for two changes inside a second",
    () =>
      Effect.gen(function* () {
        yield* begin;
        const service = yield* CoordinatorService;
        const emitted = yield* Queue.unbounded<CoordinatorSnapshot>();
        yield* Stream.runForEach(service.subscribe(person), (snapshot) =>
          Queue.offer(emitted, snapshot),
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Effect.yieldNow;
        const first = yield* Queue.take(emitted);
        assert.deepStrictEqual(
          first.threads.map((thread) => thread.title),
          ["Title of thread:worker"],
        );

        yield* retitle("first edit");
        yield* TestClock.adjust("300 millis");
        yield* retitle("second edit");
        yield* TestClock.adjust("2 seconds");

        const titles = (yield* Queue.clear(emitted)).map((snapshot) =>
          snapshot.threads.map((thread) => thread.title),
        );
        assert.deepStrictEqual(titles, [["second edit"]]);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("holds a change back for the whole second whatever asks for a snapshot meanwhile", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const emitted = yield* Queue.unbounded<CoordinatorSnapshot>();
      yield* Stream.runForEach(service.subscribe(person), (snapshot) =>
        Queue.offer(emitted, snapshot),
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Effect.yieldNow;
      yield* Queue.take(emitted);

      yield* retitle("edit");
      yield* TestClock.adjust("100 millis");
      const viewed = yield* service.snapshot(person);
      assert.strictEqual(viewed.threads[0]!.title, "edit");
      assert.deepStrictEqual(yield* Queue.clear(emitted), []);

      yield* service.setSettings(person, { dailyBudgetUsd: 5 });
      yield* service.setCoordinatorThread(person, coordinator);
      yield* service.setFlagStatus(person, { at: "t", summary: "s", status: "fixed" });
      yield* Effect.yieldNow;
      assert.deepStrictEqual(yield* Queue.clear(emitted), []);

      yield* TestClock.adjust("2 seconds");
      const titles = (yield* Queue.clear(emitted)).map((snapshot) =>
        snapshot.threads.map((thread) => thread.title),
      );
      assert.deepStrictEqual(titles, [["edit"]]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("sends the next change as its own snapshot once the second has passed", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const emitted = yield* Queue.unbounded<CoordinatorSnapshot>();
      yield* Stream.runForEach(service.subscribe(person), (snapshot) =>
        Queue.offer(emitted, snapshot),
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Effect.yieldNow;
      yield* Queue.take(emitted);

      yield* retitle("first edit");
      yield* TestClock.adjust("2 seconds");
      yield* retitle("second edit");
      yield* TestClock.adjust("2 seconds");

      const titles = (yield* Queue.clear(emitted)).map((snapshot) =>
        snapshot.threads.map((thread) => thread.title),
      );
      assert.deepStrictEqual(titles, [["first edit"], ["second edit"]]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "re-sends within 15 seconds when a fact has crossed its budget with nothing changing",
    () =>
      Effect.gen(function* () {
        yield* begin;
        const rig = yield* Rig;
        yield* Ref.set(rig.records, [
          record(worker, {
            stage: fact(
              { stage: "building", step: null, stageSource: "coordinator" },
              "coordinator",
              20,
            ),
          }),
        ]);
        const service = yield* CoordinatorService;
        const emitted = yield* Queue.unbounded<CoordinatorSnapshot>();
        yield* Stream.runForEach(service.subscribe(person), (snapshot) =>
          Queue.offer(emitted, snapshot),
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Effect.yieldNow;
        const first = yield* Queue.take(emitted);
        assert.notStrictEqual(first.threads[0]!.stage.value, null);

        yield* TestClock.adjust("16 seconds");
        yield* Queue.clear(emitted);
        yield* TestClock.adjust("16 seconds");

        const later = yield* Queue.clear(emitted);
        assert.strictEqual(later.length, 1);
        assert.strictEqual(later[0]!.threads[0]!.stage.value, null);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("sends nothing while nothing has changed", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const emitted = yield* Queue.unbounded<CoordinatorSnapshot>();
      yield* Stream.runForEach(service.subscribe(person), (snapshot) =>
        Queue.offer(emitted, snapshot),
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Effect.yieldNow;
      yield* Queue.take(emitted);
      // The first machine sample lands one sampling period after the stream opens, and the
      // sweep that picks it up publishes one window later.
      yield* TestClock.adjust("16 seconds");
      yield* Queue.clear(emitted);
      yield* TestClock.adjust("60 seconds");
      assert.deepStrictEqual(yield* Queue.clear(emitted), []);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("the sampling loops", () => {
  const calls = { machine: 0, modelMix: 0, delegate: 0 };
  const defectFirst = <A, E, R>(name: keyof typeof calls, effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => (++calls[name] === 1 ? Effect.die(new Error(`${name} defect`)) : effect));

  const defectiveInputs = Layer.effect(
    CoordinatorInputs,
    Effect.map(CoordinatorInputs, (real) => ({
      ...real,
      machine: defectFirst("machine", real.machine),
      modelMix: (target) => defectFirst("modelMix", real.modelMix(target)),
      delegate: (threadId) => defectFirst("delegate", real.delegate(threadId)),
    })),
  );
  const defectiveStack = serviceLayer.pipe(
    Layer.provideMerge(readsLayer),
    Layer.provideMerge(defectiveInputs),
    Layer.provideMerge(Layer.mergeAll(doubles, inputs, CoordinatorStore.layer)),
    Layer.provideMerge(rigLayer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );

  it.effect("keep sampling after one of their reads dies", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      yield* Stream.runDrain(service.subscribe(person)).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );

      yield* TestClock.adjust("11 minutes");

      assert.isAtLeast(calls.machine, 2);
      assert.isAtLeast(calls.modelMix, 2);
      assert.isAtLeast(calls.delegate, 2);
    }).pipe(
      Effect.provide(
        Layer.unwrap(
          Effect.sync(() => Object.assign(calls, { machine: 0, modelMix: 0, delegate: 0 })).pipe(
            Effect.andThen(TestClock.setTime(START)),
            Effect.as(defectiveStack),
          ),
        ),
      ),
    ),
  );
});

describe("who may change what", () => {
  it.effect("refuses a thread caller that sets a rule effect, and touches no rule", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const rig = yield* Rig;
      const reason = yield* refusalOf(service.setRuleEffect(helper, "thread-failed", "panel"));
      assert.strictEqual(reason, "grant_refused");
      assert.deepStrictEqual(yield* Ref.get(rig.ruleEdits), []);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("lets the person set a rule effect and passes the rule and effect through", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const rig = yield* Rig;
      yield* service.setRuleEffect(person, "thread-failed", "panel");
      assert.deepStrictEqual(yield* Ref.get(rig.ruleEdits), ["thread-failed=panel"]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses a thread caller on every person-only method", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const rig = yield* Rig;
      const callId = CoordinatorCallId.make("call_one");
      const refusals = yield* Effect.all({
        snooze: refusalOf(service.snoozeRule(helper, "thread-failed", null)),
        upsertGrant: refusalOf(
          service.upsertGrantEntry(helper, {
            section: "without-asking",
            action: "merge",
            label: "Merge",
            words: "merge it",
            saidOn: "2026-12-13",
            limits: {},
            enabled: true,
          }),
        ),
        retireGrant: refusalOf(service.retireGrantEntry(helper, GrantEntryId.make("grant_one"))),
        settings: refusalOf(service.setSettings(helper, { dailyBudgetUsd: 5 })),
        flagStatus: refusalOf(
          service.setFlagStatus(helper, { at: "t", summary: "s", status: "fixed" }),
        ),
        decide: refusalOf(service.decideCall(helper, callId, { action: "keep" })),
        askWhy: refusalOf(service.askWhy(helper, callId, "why?")),
        coordinatorThread: refusalOf(service.setCoordinatorThread(helper, worker)),
      });
      assert.deepStrictEqual(refusals, {
        snooze: "grant_refused",
        upsertGrant: "grant_refused",
        retireGrant: "grant_refused",
        settings: "grant_refused",
        flagStatus: "grant_refused",
        decide: "grant_refused",
        askWhy: "grant_refused",
        coordinatorThread: "grant_refused",
      });
      assert.deepStrictEqual(yield* Ref.get(rig.ruleEdits), []);
      assert.deepStrictEqual(yield* Ref.get(rig.grantEdits), []);
      assert.strictEqual(yield* Ref.get(rig.coordinatorThread), coordinator);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses a person who tries to attach evidence, which only a helper thread does", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const reason = yield* refusalOf(
        service.attachEvidence(person, {
          callId: CoordinatorCallId.make("call_one"),
          items: [],
          noWorkToolEvidence: false,
        }),
      );
      assert.strictEqual(reason, "grant_refused");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("fails flags with source_unreadable while no flags file can be read", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      assert.strictEqual(yield* refusalOf(service.flags(person, {})), "source_unreadable");
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("what RuCode recorded", () => {
  const gone = ThreadId.make("thread:gone");
  const answer = (threadId: ThreadId, text: string) => ({
    threadId,
    kind: "answer" as const,
    at: at(0),
    text,
  });
  const recordedInputs = Layer.effect(
    CoordinatorInputs,
    Effect.map(CoordinatorInputs, (base) => ({
      ...base,
      records: {
        ...CoordinatorRecords.none,
        // Newest first, as the real reading is.
        sent: () =>
          Effect.succeed([
            answer(worker, "Assume no."),
            answer(worker, "An older answer."),
            answer(gone, "For a closed chat."),
          ]),
        allowed: () => Effect.succeed([{ at: at(0), what: "merge o/r #7" }]),
        leftRunning: () =>
          Effect.succeed([
            {
              kind: "shell",
              label: "Run checks (id b1)",
              command: {
                text: "cd /srv/app && API_TOKEN=abc123 timeout 600 ./check --password hunter2",
                outputFile: "/tmp/b1.output",
              },
            },
          ]),
        latestCommit: () => Effect.succeed("3f2a91c Larger tap targets"),
        failingCheck: () => Effect.succeed("lint (#7)"),
      },
    })),
  );
  const stacked = serviceLayer.pipe(
    Layer.provideMerge(wakeInputsLayer),
    Layer.provide(Layer.merge(NodeServices.layer, Layer.mock(ProcessRunner)({}))),
    Layer.provideMerge(readsLayer),
    Layer.provideMerge(recordedInputs),
    Layer.provideMerge(Layer.mergeAll(doubles, inputs, CoordinatorStore.layer)),
    Layer.provideMerge(rigLayer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
  );
  const recordedStack = Layer.unwrap(TestClock.setTime(START).pipe(Effect.as(stacked)));

  it.effect("is one log of what was answered, allowed, promised and left running", () =>
    Effect.gen(function* () {
      const service = yield* CoordinatorService;
      yield* Ref.set((yield* Rig).records, [
        record(worker, {
          nextExpected: fact(
            { dueAt: at(3600), label: "PR ready", basis: "coordinator" },
            "coordinator",
          ),
          hold: { until: at(7200), reason: "waiting on review", setBy: "coordinator" },
        }),
      ]);
      assert.deepStrictEqual((yield* service.coordinatorLog(person)).text.split("\n"), [
        "## RuCode's record of the last 24 hours",
        "Left running:",
        "- shell: Run checks (id b1)",
        "\tCommand: cd /srv/app && API_TOKEN=… timeout 600 ./check --password …",
        "\tFolder: /srv/app",
        "\tTime limit: 600 s",
        "\tOutput: /tmp/b1.output",
        "Promised, still open:",
        "- expected 12-13 11:30Z Title of thread:worker: PR ready",
        "- hold until 12-13 12:30Z Title of thread:worker: waiting on review",
        "Allowed by the grant:",
        "- 12-13 10:30Z merge o/r #7",
        "Your last message to each open chat:",
        "- 12-13 10:30Z Title of thread:worker (thread:worker): Assume no.",
      ]);
    }).pipe(Effect.provide(recordedStack)),
  );

  it("lets no long section of the log leave another one empty", () => {
    const many = (count: number) => Array.from({ length: count }, (_, index) => index);
    const text = renderLog({
      running: [],
      promised: many(40).map((index) => `- reminder ${index} ${"x".repeat(200)}`),
      allowed: many(80).map((index) => ({ at: at(0), what: `merge o/r #${index}` })),
      answered: [{ at: at(0), chat: "Driver (thread:worker)", text: "Assume no." }],
    });
    // A promise with a time is never cut; the other sections still get their share.
    assert.include(text, "- reminder 39 ");
    assert.include(text, "merge o/r #0\n");
    assert.include(text, "Driver (thread:worker): Assume no.");
    assert.match(text, /merge o\/r #\d+\n- and \d+ more/);
  });

  it("keeps secrets out of every part of the record", () => {
    const secrets = [
      `curl -d '{"password":"s3cret-json"}' https://example.test`,
      `curl -H "X-Figma-Token: s3cret-header" https://example.test`,
      "sshpass -p s3cret-ssh ssh host",
      "printf '%s' s3cret-sudo | sudo -S -p '' true",
      "DB_PASS=s3cret-env ./migrate",
      "publish --with npm_s3cretnpmtoken",
      "pay sk_live_s3cretstripekey",
      'curl -u "bob:s3cret-quoted" https://example.test',
      "curl --user=bob:s3cret-equals https://example.test",
      "mysql -uroot -ps3cret-mysql db",
      "docker login -u bob -p s3cret-docker registry.test",
      "echo s3cret-stdin | docker login -u bob --password-stdin",
      "sudo -S true <<< s3cret-here",
      "JWT=s3cret-jwt ./run",
      "post https://hooks.slack.com/services/T0/B0/s3cret-hook",
      "printf '-----BEGIN RSA PRIVATE KEY-----\\ns3cret-pem\\n-----END RSA PRIVATE KEY-----' > key",
    ];
    const text = renderLog({
      running: [
        ...secrets.map((command, index) => ({
          kind: "shell" as const,
          label: `job ${index}`,
          command: { text: command, outputFile: null },
        })),
        { kind: "subagent" as const, label: "Log in with API_TOKEN=s3cret-label" },
      ],
      promised: ["- expected 12-13 11:30Z Deploy with API_TOKEN=s3cret-promise"],
      allowed: [],
      answered: [
        { at: at(0), chat: "Driver", text: "Use PASSWORD=s3cret-answer" },
        { at: at(0), chat: "Other", text: "The password: s3cret-prose" },
      ],
    });
    assert.notInclude(text, "s3cret");
  });

  it("names a time limit only where the command runs under one", () => {
    const limitOf = (text: string) =>
      /Time limit: (.*)/.exec(
        renderLog({
          running: [{ kind: "shell", label: "job", command: { text, outputFile: null } }],
          promised: [],
          allowed: [],
          answered: [],
        }),
      )?.[1];
    assert.strictEqual(limitOf("mytool --timeout 60000 run"), "unknown");
    assert.strictEqual(limitOf("cd /srv && timeout -k 5 600 ./check"), "600 s");
    assert.strictEqual(limitOf("timeout --kill-after=60 7000 bash wait.sh"), "7000 s");
  });

  it("still lists what runs when one helper's label is a whole prompt", () => {
    const text = renderLog({
      running: [
        { kind: "subagent", label: "Read every file. ".repeat(600) },
        { kind: "shell", label: "Run checks" },
      ],
      promised: [],
      allowed: [],
      answered: [],
    });
    assert.include(text, "- shell: Run checks");
  });

  it.effect("goes under a driver's question, without commits or checks for a linked server", () =>
    Effect.gen(function* () {
      const wakeInputs = yield* WakeInputs;
      const lastMessage = { kind: "answer" as const, at: at(0), text: "Assume no." };
      assert.deepStrictEqual(yield* wakeInputs.questionFacts(coordinator, { threadId: worker }), {
        lastMessage,
        latestCommit: "3f2a91c Larger tap targets",
        failingCheck: "lint (#7)",
      });
      assert.deepStrictEqual(
        yield* wakeInputs.questionFacts(coordinator, {
          threadId: worker,
          environmentId: EnvironmentId.make("laptop"),
        }),
        { lastMessage },
      );
    }).pipe(Effect.provide(recordedStack)),
  );
});

describe("model mix", () => {
  it.effect("refreshes usage written after an exact scan", () =>
    Effect.gen(function* () {
      let written = 1;
      let scanned = 0;
      let staleLimit: number | undefined;
      const usage = Layer.mock(UsageService)({
        readSummary: (input) =>
          Effect.sync(() => {
            staleLimit = input.maxStaleMs;
            if (!input.provisional) scanned = written;
            return { buckets: [{ provider: "codex", costUsd: scanned }] } as never;
          }),
      });
      const context = yield* Layer.build(
        inputsLayer.pipe(
          Layer.provide(
            Layer.mergeAll(
              usage,
              Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
              Layer.mock(HostResources)({}),
              Layer.mock(ProviderRegistry)({}),
              Layer.mock(ProcessRunner)({}),
              Layer.mock(AgentScope.AgentScope)({}),
              Layer.mock(UsageLedgerStore.UsageLedgerStore)({}),
              Layer.mock(CoordinatorStore.CoordinatorStore)({}),
              Layer.succeed(HostProcess.HomeDirectory, "/"),
              NodeServices.layer,
              SqlitePersistence.layerMemory,
            ),
          ),
        ),
      );
      const reader = Context.get(yield* Layer.build(usage), UsageService);
      yield* reader.readSummary({
        timeZone: "UTC",
        sinceDay: "2026-12-12" as never,
        untilDay: "2026-12-13" as never,
      });
      written = 2;
      yield* TestClock.setTime(START + 601_000);
      const result = yield* Context.get(context, CoordinatorInputs).modelMix(null);
      assert.strictEqual(result.value?.codex, 2);
      assert.strictEqual(staleLimit, 600_000);
    }),
  );
});

describe("the flags file path", () => {
  // The real flags reading over real files; only git is stubbed.
  const flagsStack = (root: string) => {
    const realFlags = Layer.effect(
      CoordinatorInputs,
      Effect.gen(function* () {
        const fake = yield* CoordinatorInputs;
        const real = Context.get(yield* Layer.build(inputsLayer), CoordinatorInputs);
        return CoordinatorInputs.of({
          ...fake,
          flags: real.flags,
          thread: (threadId) =>
            Effect.succeed({
              title: `Title of ${threadId}`,
              parentThreadId: null,
              worktreePath: root,
            }),
        });
      }),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          inputs,
          usageTestLayer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
          Layer.mock(HostResources)({}),
          Layer.mock(ProviderRegistry)({}),
          Layer.mock(ProcessRunner)({
            run: (input) =>
              input.command === "git" &&
              input.args.join(" ") === "rev-parse --git-common-dir" &&
              input.cwd === root
                ? Effect.succeed({
                    stdout: ".git\n",
                    stderr: "",
                    code: ChildProcessSpawner.ExitCode(0),
                    timedOut: false,
                    stdoutTruncated: false,
                    stderrTruncated: false,
                    stdoutInvalidUtf8: false,
                    stderrInvalidUtf8: false,
                  })
                : Effect.die(`unexpected process call: ${input.command} in ${input.cwd}`),
          }),
          NodeServices.layer,
        ),
      ),
    );
    return serviceLayer.pipe(
      Layer.provideMerge(readsLayer),
      Layer.provideMerge(Layer.mergeAll(doubles, realFlags)),
      Layer.provideMerge(CoordinatorStore.layer),
      Layer.provideMerge(rigLayer),
      Layer.provideMerge(SqlitePersistence.layerMemory),
    );
  };

  const row = (summary: string) =>
    JSON.stringify({
      at: "2026-12-10T09:00:00Z",
      by: "smith",
      area: "rucode",
      summary,
      detail: summary,
      status: "open",
    });

  const withRoot = <A, E, R>(
    files: { readonly featuresDoc: boolean; readonly flags: string | null },
    body: (paths: { readonly root: string; readonly discovered: string }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-coordinator-flags-path-" });
      const operations = path.join(root, "docs/operations");
      const discovered = path.join(operations, "friction-flags.jsonl");
      yield* fs.makeDirectory(operations, { recursive: true });
      if (files.featuresDoc) {
        yield* fs.writeFileString(path.join(operations, "rucode-features.md"), "# Features\n");
      }
      if (files.flags !== null) yield* fs.writeFileString(discovered, files.flags);
      yield* TestClock.setTime(START);
      return yield* body({ root, discovered }).pipe(Effect.provide(flagsStack(root)));
    }).pipe(Effect.provide(NodeServices.layer));

  const readFailure = Effect.gen(function* () {
    const service = yield* CoordinatorService;
    const source = (yield* service.snapshot(person)).sources.find(
      (entry) => entry.source === "flags-file",
    );
    const error = yield* Effect.flip(service.flags(person, {}));
    assert.strictEqual(error.reason, "source_unreadable");
    assert.strictEqual(source?.state, "failed");
    return { health: source?.detail ?? "", error: error.detail };
  });

  const useFlagsFile = (flagsFilePath: string | null) =>
    Effect.flatMap(CoordinatorService, (service) => service.setSettings(person, { flagsFilePath }));

  it.effect("reads the file the setting names instead of the discovered one", () =>
    withRoot({ featuresDoc: true, flags: row("discovered") }, ({ root }) =>
      Effect.gen(function* () {
        yield* begin;
        const service = yield* CoordinatorService;
        const summaries = Effect.map(service.flags(person, {}), (flags) =>
          flags.map((entry) => entry.summary),
        );
        yield* useFlagsFile(null);
        assert.deepStrictEqual(yield* summaries, ["discovered"]);
        const chosen = `${root}/chosen.jsonl`;
        yield* (yield* FileSystem.FileSystem).writeFileString(chosen, row("chosen"));
        yield* useFlagsFile(chosen);
        assert.deepStrictEqual(yield* summaries, ["chosen"]);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
  );

  it.effect("names an unreadable file from the setting, not the discovered one", () =>
    withRoot({ featuresDoc: true, flags: row("discovered") }, ({ root, discovered }) =>
      Effect.gen(function* () {
        yield* begin;
        const chosen = `${root}/gone.jsonl`;
        yield* useFlagsFile(chosen);
        const failure = yield* readFailure;
        for (const detail of [failure.health, failure.error]) {
          assert.include(detail, chosen);
          assert.notInclude(detail, discovered);
        }
      }),
    ),
  );

  it.effect("names an unreadable discovered file", () =>
    withRoot({ featuresDoc: true, flags: null }, ({ discovered }) =>
      Effect.gen(function* () {
        yield* begin;
        yield* useFlagsFile(null);
        const failure = yield* readFailure;
        assert.include(failure.health, discovered);
        assert.include(failure.error, discovered);
      }),
    ),
  );

  it.effect("says no flags file was found when discovery finds none", () =>
    withRoot({ featuresDoc: false, flags: null }, () =>
      Effect.gen(function* () {
        yield* begin;
        yield* useFlagsFile(null);
        const failure = yield* readFailure;
        const notFound = "no flags file was found under the project roots";
        assert.include(failure.health, notFound);
        assert.include(failure.error, notFound);
      }),
    ),
  );

  it.effect("keeps a long path's end within the health detail's 200 characters", () =>
    withRoot({ featuresDoc: false, flags: null }, ({ root }) =>
      Effect.gen(function* () {
        yield* begin;
        const chosen = `${root}/${"deep/".repeat(60)}long-flags.jsonl`;
        yield* useFlagsFile(chosen);
        const failure = yield* readFailure;
        assert.isAtMost(failure.health.length, 200);
        assert.isTrue(failure.health.endsWith("deep/long-flags.jsonl"), failure.health);
        assert.include(failure.error, chosen);
      }),
    ),
  );
});

describe("who may call which tool", () => {
  const asCoordinator = { kind: "thread", threadId: coordinator } as const;
  const asStranger = { kind: "thread", threadId: stranger } as const;
  const dueAt = at(3600);
  const draft = { threadId: worker } as unknown as CallDraft;
  const grantRequest = { request: { action: "restart-rucode" }, record: true } as const;
  const orderId = StandingOrderId.make("order_one");
  const watchId = WatchId.make("watch_one");

  const coordinatorOnly = (service: CoordinatorService["Service"]) => ({
    oversee: (caller: Parameters<typeof service.oversee>[0]) =>
      service.oversee(caller, { threadId: other, reason: "dispatch-driver" }),
    release: (caller: Parameters<typeof service.release>[0]) => service.release(caller, worker),
    setStage: (caller: Parameters<typeof service.setStage>[0]) =>
      service.setStage(caller, worker, { stage: "building" }),
    estimate: (caller: Parameters<typeof service.estimate>[0]) =>
      service.estimate(caller, worker, { label: "next", dueAt }),
    setHold: (caller: Parameters<typeof service.setHold>[0]) =>
      service.setHold(caller, { threadId: other, clear: true }),
    raiseCall: (caller: Parameters<typeof service.raiseCall>[0]) =>
      service.raiseCall(caller, draft),
    completeCall: (caller: Parameters<typeof service.completeCall>[0]) =>
      service.completeCall(caller, CoordinatorCallId.make("call_one"), {
        done: "applied",
        note: "done",
      } as never),
    checkGrant: (caller: Parameters<typeof service.checkGrant>[0]) =>
      service.checkGrant(caller, grantRequest),
    upsertStandingOrder: (caller: Parameters<typeof service.upsertStandingOrder>[0]) =>
      service.upsertStandingOrder(caller, { text: "x", scope: { kind: "all-overseen" } }),
    retireStandingOrder: (caller: Parameters<typeof service.retireStandingOrder>[0]) =>
      service.retireStandingOrder(caller, orderId),
    watch: (caller: Parameters<typeof service.watch>[0]) =>
      service.watch(caller, { label: "w", condition: "c", dueAt }),
    removeWatch: (caller: Parameters<typeof service.removeWatch>[0]) =>
      service.removeWatch(caller, watchId),
    snapshot: (caller: Parameters<typeof service.snapshot>[0]) => service.snapshot(caller),
    handoverContext: (caller: Parameters<typeof service.handoverContext>[0]) =>
      service.handoverContext(caller),
    machine: (caller: Parameters<typeof service.machine>[0]) => service.machine(caller),
    flags: (caller: Parameters<typeof service.flags>[0]) => service.flags(caller, {}),
  });

  it.effect("refuses a thread that is not the coordinator on every coordinator-only method", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const rig = yield* Rig;
      const attempts = coordinatorOnly(service);
      const reasons: Record<string, string> = {};
      const expected: Record<string, string> = {};
      for (const [name, attempt] of Object.entries(attempts)) {
        for (const caller of [asStranger, helper]) {
          const key = `${name} by ${caller.threadId}`;
          reasons[key] = yield* refusalOf(attempt(caller));
          expected[key] = "grant_refused";
        }
      }
      assert.deepStrictEqual(reasons, expected);
      assert.deepStrictEqual(yield* Ref.get(rig.reached), []);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("lets the coordinator and the person through to the same methods", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const rig = yield* Rig;
      const attempts = coordinatorOnly(service);
      for (const caller of [asCoordinator, person]) {
        for (const [name, attempt] of Object.entries(attempts)) {
          const reason = yield* refusalOf(attempt(caller));
          assert.notStrictEqual(reason, "grant_refused", `${name} by ${caller.kind}`);
        }
      }
      const reached = yield* Ref.get(rig.reached);
      assert.include(reached, `raise:${coordinator}`);
      assert.include(reached, "raise:person");
      assert.include(reached, `check:${coordinator}`);
      assert.include(reached, "check:person");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("lets a thread report its own status and hold itself, and no other thread's", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const rig = yield* Rig;
      const report = { update: "going", needs: "nothing" } as const;

      assert.strictEqual(
        yield* refusalOf(service.reportStatus(asStranger, worker, report)),
        "grant_refused",
      );
      assert.strictEqual(
        yield* refusalOf(service.reportStatus(helper, other, report)),
        "grant_refused",
      );
      assert.strictEqual(
        yield* refusalOf(service.setHold(helper, { threadId: other, clear: true })),
        "grant_refused",
      );
      assert.deepStrictEqual(yield* Ref.get(rig.reached), []);

      yield* service.reportStatus(helper, worker, report);
      yield* service.setHold(helper, { threadId: worker, clear: true });
      assert.deepStrictEqual(yield* Ref.get(rig.reached), [
        `reportStatus:${worker}`,
        `setHold:${worker}`,
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("lets the coordinator limit an overseen thread, and refuses a limit on itself", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const rig = yield* Rig;
      const limit = { update: "Raised", needs: "nothing", spendCeilingUsd: 187 } as const;

      // Nothing reads a limit saved on the coordinator itself.
      assert.strictEqual(
        yield* refusalOf(service.reportStatus(asCoordinator, coordinator, limit)),
        "grant_refused",
      );
      yield* service.reportStatus(asCoordinator, coordinator, {
        ...limit,
        spendCeilingFor: worker,
      });
      assert.strictEqual(
        yield* refusalOf(
          service.reportStatus(asCoordinator, coordinator, {
            ...limit,
            spendCeilingFor: stranger,
          }),
        ),
        "grant_refused",
      );
      // A driver raises its own limit and nobody else's.
      assert.strictEqual(
        yield* refusalOf(
          service.reportStatus(helper, worker, { ...limit, spendCeilingFor: coordinator }),
        ),
        "grant_refused",
      );
      assert.deepStrictEqual(yield* Ref.get(rig.reached), [`ceiling:${worker}:187`]);
      const zero = { ...limit, spendCeilingUsd: 0 };
      assert.strictEqual(
        yield* refusalOf(service.reportStatus(asCoordinator, coordinator, zero)),
        "grant_refused",
      );
      // A driver that fills the field with zero still gets its report through, with no limit set.
      yield* service.reportStatus(helper, worker, zero);
      assert.lengthOf(
        (yield* Ref.get(rig.reached)).filter((call) => call.startsWith("ceiling:")),
        1,
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("writes a report form into the question for a coordinator on this server", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      yield* service.reportStatus(helper, worker, {
        update: "Stuck on the release",
        needs: "decision",
        needsDetail: "The lead asked.\nOption A: hold",
        report: {
          headline: "Which tag do we publish?",
          options: ["v2.4", "v2.5"],
          pick: "v2.4",
          withoutAnswer: "I publish v2.4.",
          answerBy: "17:00Z",
          stopped: "The release",
        },
      });
      assert.deepStrictEqual(yield* Ref.get((yield* Rig).reached), [
        `reportStatus:${worker}:Which tag do we publish?\nThe lead asked. Option A: hold\nOption A: v2.4\nOption B: v2.5\nDriver's pick: v2.4\nIf no answer: I publish v2.4.\nDecide by: 17:00Z\nBlocked: The release`,
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("passes the real caller to the ledger and to the call grant check", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const rig = yield* Rig;

      yield* service.recordCreation(asStranger, { kind: "folder", path: "/tmp/x" });
      yield* service.recordCreation(person, { kind: "folder", path: "/tmp/x" });
      yield* service.raiseCall(asCoordinator, draft);

      assert.deepStrictEqual(yield* Ref.get(rig.reached), [
        `recordCreation:${stranger}`,
        "recordCreation:person",
        `raise:${coordinator}`,
      ]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "rebuilds the snapshot after a grant check, a recorded creation or a finished delete",
    () =>
      Effect.gen(function* () {
        yield* begin;
        const service = yield* CoordinatorService;
        const rig = yield* Rig;
        const builds = Ref.get(rig.grantReads);
        const target = { kind: "folder", path: "/tmp/x" } as const;
        const actions = {
          checkGrant: service.checkGrant(asCoordinator, grantRequest),
          recordCreation: service.recordCreation(asCoordinator, target),
          completeDeletion: service.completeDeletion(asCoordinator, target),
        };
        for (const [name, action] of Object.entries(actions)) {
          yield* TestClock.adjust("2 seconds");
          const before = yield* builds;
          yield* action;
          yield* TestClock.adjust("2 seconds");
          assert.isAbove(yield* builds, before, name);
        }
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("never lets a caller choose a server-only reason to oversee", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      const rig = yield* Rig;

      for (const caller of [asCoordinator, person]) {
        for (const reason of ["launched-by-coordinator", "evidence-helper"] as const) {
          assert.strictEqual(
            yield* refusalOf(service.oversee(caller, { threadId: other, reason })),
            "grant_refused",
          );
        }
      }
      assert.strictEqual(
        yield* refusalOf(service.oversee(asCoordinator, { threadId: other })),
        "grant_refused",
      );
      yield* service.oversee(asCoordinator, { threadId: other, reason: "dispatch-driver" });
      yield* service.oversee(person, { threadId: other });

      assert.deepStrictEqual(yield* Ref.get(rig.reached), [
        `oversee:${other}:dispatch-driver`,
        `oversee:${other}:marked-by-person`,
      ]);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("turn context", () => {
  it.effect("is null for a thread that is not overseen", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      assert.strictEqual(yield* service.turnContextFor(stranger), null);
      assert.strictEqual(yield* service.overseerOf(stranger), null);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("is null for a thread whose overseeing was released", () =>
    Effect.gen(function* () {
      yield* begin;
      const rig = yield* Rig;
      const base = record(other);
      yield* Ref.set(rig.records, [{ ...base, link: { ...base.link, releasedAt: at(-60) } }]);
      const service = yield* CoordinatorService;
      assert.strictEqual(yield* service.turnContextFor(other), null);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("names the overseer of an overseen thread", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      assert.deepStrictEqual(yield* service.overseerOf(worker), {
        threadId: coordinator,
        title: "Title of thread:coordinator",
      });
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("the dispatch delegate registration", () => {
  it.effect("reads the registration for the coordinator thread at start", () =>
    Effect.gen(function* () {
      yield* begin;
      const rig = yield* Rig;
      assert.deepStrictEqual(yield* Ref.get(rig.delegateReads), [coordinator]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("shows not-registered for a thread the reader does not list", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      yield* service.setCoordinatorThread(person, unlisted);
      const snapshot = yield* service.snapshot(person);
      assert.strictEqual(snapshot.coordinatorThreadId, unlisted);
      assert.deepStrictEqual(snapshot.delegate.value, {
        state: "not-registered",
        threadId: unlisted,
        reason: "not in the delegate list",
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("shows registered for a thread the reader lists", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      yield* service.setCoordinatorThread(person, registered);
      const snapshot = yield* service.snapshot(person);
      assert.deepStrictEqual(snapshot.delegate.value, {
        state: "registered",
        threadId: registered,
        reason: null,
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("shows no-coordinator once the coordinator thread is cleared", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      yield* service.setCoordinatorThread(person, registered);
      yield* service.setCoordinatorThread(person, null);
      const snapshot = yield* service.snapshot(person);
      assert.strictEqual(snapshot.delegate.value?.state, "no-coordinator");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("reads the registration again every 10 minutes", () =>
    Effect.gen(function* () {
      yield* begin;
      const rig = yield* Rig;
      yield* TestClock.adjust("9 minutes");
      assert.strictEqual((yield* Ref.get(rig.delegateReads)).length, 1);
      yield* TestClock.adjust("2 minutes");
      assert.strictEqual((yield* Ref.get(rig.delegateReads)).length, 2);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "tells the coordinator in one line that a person's dispatch decisions will wait when it is not registered",
    () =>
      Effect.gen(function* () {
        yield* begin;
        const service = yield* CoordinatorService;
        yield* service.setCoordinatorThread(person, unlisted);
        const { text } = yield* service.handoverContext(person);
        const line = text.split("\n").filter((entry) => entry.startsWith("Dispatch delegate"));
        assert.deepStrictEqual(line, [
          "Dispatch delegate registration: this thread is not registered, so dispatch decisions that need a person will wait for the person until they register it.",
        ]);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("says it is registered, without the waiting warning, when it is", () =>
    Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;
      yield* service.setCoordinatorThread(person, registered);
      const { text } = yield* service.handoverContext(person);
      assert.include(text, "this thread is registered");
      assert.notInclude(text, "will wait for Biruk");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("counts and lists only unfinished threads in the handover", () =>
    Effect.gen(function* () {
      const rig = yield* Rig;
      const service = yield* CoordinatorService;
      const driver = record(other, {
        stage: fact({ stage: "done", step: null, stageSource: "dispatch" }, "dispatch-feed"),
      });
      yield* Ref.set(rig.records, [
        record(worker),
        driver,
        record(stranger, { settledAt: at(-1) }),
        record(unlisted, {
          stage: fact({ stage: "done", step: null, stageSource: "coordinator" }, "coordinator"),
        }),
      ]);
      const { text } = yield* service.handoverContext(person);
      assert.deepStrictEqual(text.split("\n").slice(1, -1), [
        "Overseen threads: 2.",
        "Closed threads not listed: 2.",
        `- Title of ${worker} (${worker}): on-track, building`,
        `- Title of ${other} (${other}): part merged`,
      ]);

      yield* Ref.set(rig.records, [driver]);
      const openOnly = yield* service.handoverContext(person);
      assert.deepStrictEqual(openOnly.text.split("\n").slice(1, -1), [
        "Overseen threads: 1.",
        `- Title of ${other} (${other}): part merged`,
      ]);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("the dead letters", () => {
  const letterId = "dead_41";
  const seedLetter = Effect.gen(function* () {
    const store = yield* CoordinatorStore.CoordinatorStore;
    yield* store.putRecord({
      kind: "dead-letter",
      id: letterId,
      status: "unread",
      threadId: worker,
      createdAt: at(0),
      updatedAt: at(0),
      body: {
        sequence: 41,
        type: "runtime-request.updated",
        cause: "disk full",
        summary: "event 41 (runtime-request.updated) was skipped after 5 failures",
        at: at(0),
      },
    });
    return store;
  });
  const deadLetterSource = (snapshot: CoordinatorSnapshot) =>
    snapshot.sources.find((source) => source.source === "dead-letters");

  it.effect("shows an unread one as its own failed source and leaves every fact readable", () =>
    Effect.gen(function* () {
      yield* begin;
      yield* seedLetter;
      const service = yield* CoordinatorService;

      const snapshot = yield* service.snapshot(person);

      assert.strictEqual(deadLetterSource(snapshot)?.state, "failed");
      assert.include(deadLetterSource(snapshot)?.detail ?? "", "event 41");
      assert.include(deadLetterSource(snapshot)?.detail ?? "", `1 unread, latest ${letterId}`);
      assert.strictEqual(
        snapshot.sources.find((source) => source.source === "rucode-events")?.state,
        "live",
      );
      assert.deepStrictEqual(snapshot.threads[0]!.helpers.value, { claude: 0, codex: 0 });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("counts every unread letter and names the latest one's record", () =>
    Effect.gen(function* () {
      yield* begin;
      const store = yield* seedLetter;
      const [first] = yield* store.listRecords({ kind: "dead-letter", limit: 1 });
      yield* store.putRecord({
        ...first!,
        id: "dead_42",
        createdAt: at(1),
        updatedAt: at(1),
        body: { ...first!.body, sequence: 42, at: at(1) },
      });
      const service = yield* CoordinatorService;

      const detail = deadLetterSource(yield* service.snapshot(person))?.detail ?? "";

      assert.include(detail, "2 unread, latest dead_42");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("logs why the dead letters cannot be read and still reports the source failed", () => {
    const unreadable = Layer.effect(
      CoordinatorStore.CoordinatorStore,
      Effect.map(CoordinatorStore.CoordinatorStore, (real) => ({
        ...real,
        listRecords: ((input) =>
          input.kind === "dead-letter"
            ? Effect.fail(
                new PersistenceSqlError({ operation: "listRecords", detail: "disk full" }),
              )
            : real.listRecords(input)) as typeof real.listRecords,
      })),
    );
    const warnings: Array<string> = [];
    const capture = Logger.layer([
      Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(String(message));
      }),
    ]);
    return Effect.gen(function* () {
      yield* begin;
      const service = yield* CoordinatorService;

      const source = deadLetterSource(yield* service.snapshot(person));

      assert.strictEqual(source?.state, "failed");
      assert.strictEqual(source?.detail, "The dead letters cannot be read.");
      assert.isTrue(warnings.some((line) => line.includes("dead letters")));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          capture,
          Layer.unwrap(
            TestClock.setTime(START).pipe(
              Effect.as(
                serviceLayer.pipe(
                  Layer.provideMerge(readsLayer),
                  Layer.provideMerge(
                    Layer.mergeAll(
                      doubles,
                      inputs,
                      unreadable.pipe(Layer.provideMerge(CoordinatorStore.layer)),
                    ),
                  ),
                  Layer.provideMerge(rigLayer),
                  Layer.provideMerge(SqlitePersistence.layerMemory),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  });

  it.effect("shows the source as live once the person marks the letter read", () =>
    Effect.gen(function* () {
      yield* begin;
      const store = yield* seedLetter;
      const service = yield* CoordinatorService;
      assert.strictEqual(deadLetterSource(yield* service.snapshot(person))?.state, "failed");

      yield* service.markDeadLetterRead(person, letterId);
      yield* service.markDeadLetterRead(person, letterId);

      assert.strictEqual(deadLetterSource(yield* service.snapshot(person))?.state, "live");
      assert.strictEqual(
        (yield* store.listRecords({ kind: "dead-letter", limit: 10 }))[0]?.status,
        "read",
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("lets only the person mark one read, and names a letter that is not there", () =>
    Effect.gen(function* () {
      yield* begin;
      const store = yield* seedLetter;
      const service = yield* CoordinatorService;
      const asCoordinator = { kind: "thread", threadId: coordinator } as const;

      for (const caller of [asCoordinator, helper]) {
        assert.strictEqual(
          yield* refusalOf(service.markDeadLetterRead(caller, letterId)),
          "grant_refused",
          caller.threadId,
        );
      }
      assert.strictEqual(
        (yield* store.listRecords({ kind: "dead-letter", status: "unread", limit: 10 })).length,
        1,
      );
      assert.strictEqual(
        yield* refusalOf(service.markDeadLetterRead(person, "dead_999")),
        "not_found",
      );
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("when the coordinator is not running", () => {
  it.effect("fails every call with not_configured and reports no coordinator thread", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* refusalOf(unavailable.snapshot(person)), "not_configured");
      assert.strictEqual(
        yield* refusalOf(unavailable.setRuleEffect(person, "thread-failed", "panel")),
        "not_configured",
      );
      assert.strictEqual(yield* unavailable.isCoordinatorThread(coordinator), false);
      assert.strictEqual(yield* unavailable.overseerOf(worker), null);
      const streamed = yield* Effect.result(Stream.runCollect(unavailable.subscribe(person)));
      assert.isTrue(Result.isFailure(streamed));
    }),
  );
});

describe("what the hosting code can ask without the service", () => {
  it.effect("the free functions answer false and null when the service is absent", () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* isCoordinatorThread(coordinator), false);
      assert.strictEqual(yield* overseerOf(worker), null);
    }),
  );
});

const profileInfra = Layer.mergeAll(
  doubles,
  inputs,
  EventSink.layer,
  CoordinatorStore.layer,
  usageTestLayer,
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      rigLayer,
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const profileLayer = Layer.unwrap(TestClock.setTime(START).pipe(Effect.as(profileInfra)));
const startService = Layer.build(
  serviceLayer.pipe(Layer.provideMerge(readsLayer), Layer.provideMerge(registryLayer)),
).pipe(Effect.map((context) => Context.get(context, CoordinatorService)));

it.effect("a stored blocked report survives registry expiry until the next stage replaces it", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore.CoordinatorStore;
    const sink = yield* EventSink.EventSinkV2;
    const now = DateTime.makeUnsafe(START);
    yield* sink.write({
      events: [
        {
          type: "thread.created",
          id: EventId.make("event:publish-thread"),
          threadId: worker,
          occurredAt: now,
          payload: {
            id: worker,
            projectId: scratch,
            title: "Publish",
            providerInstanceId: instance,
            modelSelection: { instanceId: instance, model: "model-b" },
            createdBy: "user",
            creationSource: "web",
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: worker },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
      ],
    });
    yield* store.putLink({ ...record(worker).link, workdir: null });
    const service = yield* startService;
    yield* service.reportStatus(helper, worker, {
      stage: "blocked",
      needs: "nothing",
      update: "Paused",
      nextReportBy: at(1),
    });
    yield* TestClock.adjust("2 seconds");
    assert.deepStrictEqual(
      (yield* service.snapshot(person)).threads[0]!.stage,
      fact({ stage: "blocked", step: null, stageSource: "status-tool" }, "status-tool"),
    );
    yield* service.reportStatus(helper, worker, {
      stage: "building",
      needs: "nothing",
      update: "Continuing",
      nextReportBy: at(3),
    });
    assert.strictEqual(
      (yield* service.snapshot(person)).threads[0]!.stage.value?.stage,
      "building",
    );
    yield* TestClock.adjust("2 seconds");
    assert.isNull((yield* service.snapshot(person)).threads[0]!.stage.value);
  }).pipe(Effect.provide(profileLayer)),
);
describe("coordinator profiles", () => {
  it.effect(
    "counts today's coordinator and driver usage and enforces a legacy limit only after saving it",
    () =>
      Effect.gen(function* () {
        const store = yield* CoordinatorStore.CoordinatorStore;
        const sink = yield* EventSink.EventSinkV2;
        yield* store.putSetting("coordinatorThreadId", coordinator, at(-1));
        yield* store.putSetting(
          "coordinatorProfile",
          { ...legacyProfile, dailyBudgetUsd: 9 },
          at(-1),
        );
        const local = yield* DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);
        const midnight = DateTime.toEpochMillis(DateTime.startOf(local, "day"));
        const ids = [coordinator, worker, other, stranger];
        yield* sink.write({
          events: ids.map((id) =>
            threadCreatedEvent("create:" + id, makeThread(id, DateTime.makeUnsafe(START))),
          ),
        });
        for (const threadId of [worker, other, stranger]) {
          yield* store.putLink({
            ...record(threadId).link,
            reason: threadId === other ? "evidence-helper" : "dispatch-driver",
            workdir: null,
            releasedAt: threadId === stranger ? at(-1) : null,
          });
        }
        const run = makeRun(worker, RunId.make("driver-run"), DateTime.makeUnsafe(midnight), {
          modelSelection: { instanceId: instance, model: "model-a" },
        });
        const attempt = RunAttemptId.make("driver-attempt");
        yield* sink.write({
          events: [
            runEvent("driver-run", "run.created", run),
            {
              id: EventId.make("driver-attempt"),
              type: "run-attempt.created",
              threadId: worker,
              runId: run.id,
              occurredAt: run.requestedAt,
              payload: {
                id: attempt,
                runId: run.id,
                attemptOrdinal: 1,
                rootNodeId: NodeId.make("node:" + worker),
                providerInstanceId: run.providerInstanceId,
                providerThreadId: ProviderThreadId.make("provider:" + worker),
                providerTurnId: null,
                reason: "initial",
                status: "completed",
                startedAt: run.requestedAt,
                completedAt: run.requestedAt,
              },
            },
          ],
        });
        for (const [index, threadId] of [...ids, worker].entries()) {
          const startedAt = DateTime.makeUnsafe(index === 4 ? midnight - 1 : midnight);
          yield* sink.write({
            events: [
              {
                type: "provider-turn.updated",
                id: EventId.make("event:" + index),
                threadId,
                occurredAt: startedAt,
                payload: {
                  id: ProviderTurnId.make("turn:" + index),
                  providerThreadId: ProviderThreadId.make("provider:" + threadId),
                  nodeId: NodeId.make("node:" + threadId),
                  runAttemptId: index === 1 ? attempt : null,
                  nativeTurnRef: null,
                  ordinal: index + 1,
                  status: "completed",
                  startedAt,
                  completedAt: startedAt,
                  ...(index === 1 ? {} : { model: "model-a" }),
                  turnTokenUsage: {
                    usageScope: "main_agent",
                    usageStatus: "complete",
                    hasSubagents: false,
                    inputTokens: threadId === coordinator ? 1_000_000 : 2_000_000,
                    outputTokens: 0,
                  },
                },
              },
            ],
          });
        }
        const spendInputs = Layer.effect(
          CoordinatorInputs,
          Effect.gen(function* () {
            const defaults = yield* CoordinatorInputs;
            const real = Context.get(yield* Layer.build(inputsLayer), CoordinatorInputs);
            return CoordinatorInputs.of({ ...defaults, spend: real.spend });
          }),
        );
        const context = yield* Layer.build(
          serviceLayer.pipe(
            Layer.provideMerge(readsLayer),
            Layer.provideMerge(Layer.merge(switchLive, spendInputs)),
            Layer.provideMerge(
              Layer.mergeAll(
                registryLayer,
                deliveryLayer,
                cacheWindowLayer,
                Runner.layer,
                Providers.layerEmpty,
                Layer.mock(HostResources)({}),
              ),
            ),
            Layer.provideMerge(UsageLedgerStore.layer),
            Layer.provideMerge(ServerConfig.layerTest("/work/main", { prefix: "spend-test-" })),
            Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
            Layer.provideMerge(ServerSettings.layerTest()),
          ),
        );
        const service = Context.get(context, CoordinatorService);
        const control = Context.get(context, StopSwitch);
        const snapshot = yield* service.snapshot(person);
        assert.strictEqual(snapshot.spentTodayUsd, 9);
        assert.strictEqual(snapshot.spend.value?.calls, 2);
        assert.strictEqual(
          snapshot.spend.value?.chats?.reduce((sum, chat) => sum + chat.usd, 0),
          9,
        );
        assert.strictEqual(snapshot.runState, "on");
        yield* service.setSettings(person, { dailyBudgetUsd: 9 });
        assert.strictEqual((yield* service.profile)?.limitStops, true);
        assert.strictEqual((yield* service.snapshot(person)).runState, "limit");
        yield* service.update(person, { dailyBudgetUsd: 12 });
        assert.strictEqual((yield* service.snapshot(person)).runState, "on");
        yield* control.set(false);
        assert.strictEqual((yield* service.snapshot(person)).runState, "off");
        yield* control.set(true);
        assert.strictEqual((yield* service.snapshot(person)).runState, "on");

        // The ledger holds $7 of the driver, whose turns price $6, and $4 of its helper's helper.
        const sql = yield* SqlClient.SqlClient;
        const helper = (parent: ThreadId, child: string) => sql`
          INSERT INTO orchestration_v2_projection_subagents ${sql.insert({
            subagent_id: child,
            thread_id: parent,
            parent_node_id: parent,
            provider: "claude",
            child_thread_id: child,
            origin: "app_owned",
            status: "completed",
            updated_at: at(0),
            payload_json: "{}",
          })}
        `;
        yield* sink.write({
          events: ["thread:helper", "thread:helper-helper"].map((id) =>
            threadCreatedEvent(
              "create:" + id,
              makeThread(ThreadId.make(id), DateTime.makeUnsafe(START)),
            ),
          ),
        });
        yield* helper(worker, "thread:helper");
        yield* helper(ThreadId.make("thread:helper"), "thread:helper-helper");
        yield* Effect.forEach(
          [
            [worker, 7],
            ["thread:helper-helper", 4],
            [stranger, 50],
          ] as const,
          ([threadId, usd]) =>
            recordUsage(usd, { threadId, at: at(0) }).pipe(
              Effect.provideService(
                UsageLedgerStore.UsageLedgerStore,
                Context.get(context, UsageLedgerStore.UsageLedgerStore),
              ),
            ),
        );
        yield* service.update(person, { dailyBudgetUsd: 20 });
        const recorded = (yield* service.snapshot(person)).spend.value!;
        assert.strictEqual(recorded.usd, 14);
        assert.deepStrictEqual(
          recorded.chats?.map(({ threadId, usd }) => [threadId, usd]),
          [
            [worker, 7],
            ["thread:helper-helper", 4],
            [coordinator, 3],
          ],
        );
      }).pipe(Effect.provide(profileLayer)),
  );
  it.effect("starts with neither profile nor session without a coordinator thread", () =>
    Effect.gen(function* () {
      const service = yield* startService;
      const snapshot = yield* service.snapshot(person);
      assert.strictEqual(yield* refusalOf(service.peerReport(mergedReport)), "not_configured");
      assert.deepStrictEqual(snapshot.remoteThreads, []);
      assert.isNull(snapshot.profile);
      assert.isNull(snapshot.session);
      assert.isNull(yield* service.profile);
      assert.deepStrictEqual(
        yield* (yield* CoordinatorStore.CoordinatorStore).getSetting("coordinatorProfile"),
        Option.none(),
      );
    }).pipe(Effect.provide(profileLayer)),
  );

  it.effect(
    "creates one scratch thread, stores the chosen profile and publishes the new delegate",
    () =>
      Effect.gen(function* () {
        const service = yield* startService;
        const rig = yield* Rig;
        const store = yield* CoordinatorStore.CoordinatorStore;
        const result = yield* service.create(person, createInput);
        const threadId = rig.lifecycle.created[0]!;
        assert.deepStrictEqual(rig.lifecycle.operations, ["scratch", "dispatch"]);
        assert.deepStrictEqual(result, { threadId, profile: createdProfile });
        assert.deepStrictEqual(yield* service.profile, createdProfile);
        assert.deepStrictEqual(
          yield* store.getSetting("coordinatorProfile"),
          Option.some(createdProfile),
        );
        assert.deepStrictEqual(
          yield* store.getSetting("coordinatorThreadId"),
          Option.some(threadId),
        );
        assert.deepStrictEqual(yield* Ref.get(rig.delegateReads), [null, threadId]);
        assert.strictEqual(rig.lifecycle.budget, 0.25);
        yield* TestClock.adjust("2 seconds");
        const first = Option.getOrThrow(yield* Stream.runHead(service.subscribe(person)));
        assert.deepStrictEqual(first.profile, createdProfile);
        assert.deepStrictEqual(first.session, {
          threadId,
          sessionStartedAt: null,
          usedTokens: null,
          rotation: "idle",
          carriedOverItems: null,
        });
      }).pipe(Effect.provide(profileLayer)),
  );

  it.effect.each(["scratch", "dispatch"] as const)(
    "leaves no registration on %s failure",
    (failure) =>
      Effect.gen(function* () {
        const state = (yield* Rig).lifecycle;
        state.failure = failure;
        const service = yield* startService;
        const refused = yield* service.create(person, createInput).pipe(Effect.flip);
        assert.strictEqual(refused.reason, "source_unreadable");
        assert.strictEqual(
          refused.detail,
          failure === "scratch"
            ? "Threads without a project are not available on this environment."
            : "Cannot create the coordinator thread.",
        );
        assert.deepStrictEqual(
          state.operations,
          failure === "scratch" ? ["scratch"] : ["scratch", "dispatch"],
        );
        assert.isNull(yield* service.profile);
        assert.isNull((yield* service.snapshot(person)).coordinatorThreadId);
      }).pipe(Effect.provide(profileLayer)),
  );

  it.effect("refuses a second create before allocating another thread", () =>
    Effect.gen(function* () {
      const service = yield* startService;
      yield* service.create(person, createInput);
      const failure = yield* Effect.flip(service.create(person, { ...createInput, name: "Other" }));
      assert.strictEqual(failure._tag, "CoordinatorError");
      assert.strictEqual(failure.detail, "already-exists");
      assert.deepStrictEqual((yield* Rig).lifecycle.operations, ["scratch", "dispatch"]);
      assert.deepStrictEqual(yield* service.profile, createdProfile);
    }).pipe(Effect.provide(profileLayer)),
  );

  it.effect("serializes concurrent creates so exactly one wins", () =>
    Effect.gen(function* () {
      const service = yield* startService;
      const outcomes = yield* Effect.all(
        [
          Effect.result(service.create(person, createInput)),
          Effect.result(service.create(person, createInput)),
        ],
        { concurrency: 2 },
      );
      assert.deepStrictEqual(
        outcomes
          .map((result) => (Result.isSuccess(result) ? "created" : result.failure.detail))
          .toSorted(),
        ["already-exists", "created"],
      );
      assert.deepStrictEqual((yield* Rig).lifecycle.operations, ["scratch", "dispatch"]);
    }).pipe(Effect.provide(profileLayer)),
  );

  it.effect(
    "updates only supplied profile fields and keeps model selection and creation time",
    () =>
      Effect.gen(function* () {
        const service = yield* startService;
        const store = yield* CoordinatorStore.CoordinatorStore;
        const { threadId } = yield* service.create(person, createInput);
        yield* TestClock.adjust("1 second");
        const scope = { patterns: [], unmatched: true };
        assert.deepStrictEqual(yield* service.update(person, { scope }), {
          ...createdProfile,
          scope,
        });
        const expected = { ...createdProfile, scope, name: "Home", dailyBudgetUsd: 10 };
        const patch = {
          name: "Home",
          dailyBudgetUsd: 10,
          providerInstanceId: legacyInstance,
          model: "swapped",
          createdAt: at(1),
        };
        assert.deepStrictEqual(yield* service.update(person, patch), expected);
        assert.deepStrictEqual(yield* service.update(person, {}), expected);
        assert.deepStrictEqual(
          yield* store.getSetting("coordinatorProfile"),
          Option.some(expected),
        );
        assert.strictEqual((yield* Rig).lifecycle.budget, 10);
        assert.strictEqual((yield* service.snapshot(person)).coordinatorThreadId, threadId);
        assert.deepStrictEqual((yield* Rig).lifecycle.created, [threadId]);
      }).pipe(Effect.provide(profileLayer)),
  );

  it.effect("keeps concurrent updates to separate fields", () =>
    Effect.gen(function* () {
      const service = yield* startService;
      yield* service.create(person, createInput);
      yield* Effect.all(
        [service.update(person, { name: "A" }), service.update(person, { dailyBudgetUsd: 20 })],
        { concurrency: 2 },
      );
      assert.deepStrictEqual(yield* service.profile, {
        ...createdProfile,
        name: "A",
        dailyBudgetUsd: 20,
      });
    }).pipe(Effect.provide(profileLayer)),
  );

  it.effect("changes the profile budget via settings without writing the legacy budget", () =>
    Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putSetting("dailyBudgetUsd", 90, at(-1));
      const service = yield* startService;
      yield* service.create(person, createInput);
      yield* service.setSettings(person, { dailyBudgetUsd: 5 });
      assert.deepStrictEqual(yield* service.profile, { ...createdProfile, dailyBudgetUsd: 5 });
      assert.deepStrictEqual(yield* store.getSetting("dailyBudgetUsd"), Option.some(90));
      assert.strictEqual((yield* Rig).lifecycle.budget, 5);
    }).pipe(Effect.provide(profileLayer)),
  );

  it.effect.each(["create", "update", "startFresh", "remove"] as const)(
    "refuses a thread caller for %s before any side effect",
    (method) =>
      Effect.gen(function* () {
        const service = yield* startService;
        const caller =
          method === "create"
            ? helper
            : {
                kind: "thread" as const,
                threadId: (yield* service.create(person, createInput)).threadId,
              };
        const attempt: Effect.Effect<unknown, CoordinatorError> = service[method](
          caller,
          createInput,
        );
        const failure = yield* Effect.flip(Effect.asVoid(attempt));
        assert.strictEqual(failure.reason, "grant_refused");
        assert.include(failure.detail, "person");
        assert.deepStrictEqual(yield* service.profile, method === "create" ? null : createdProfile);
        const state = (yield* Rig).lifecycle;
        assert.deepStrictEqual(state.sent, []);
        assert.deepStrictEqual(
          state.operations,
          method === "create" ? [] : ["scratch", "dispatch"],
        );
      }).pipe(Effect.provide(profileLayer)),
  );
  it.effect.each(["update", "startFresh", "remove"] as const)(
    "refuses %s before creation",
    (method) =>
      Effect.gen(function* () {
        const service = yield* startService;
        const attempt: Effect.Effect<unknown, CoordinatorError> = service[method](person, {});
        assert.strictEqual(yield* refusalOf(attempt), "not_configured");
        assert.deepStrictEqual((yield* Rig).lifecycle.operations, []);
      }).pipe(Effect.provide(profileLayer)),
  );

  it.effect("queues only the role context for each fresh start on the same thread", () =>
    Effect.gen(function* () {
      const service = yield* startService;
      const { threadId } = yield* service.create(person, createInput);
      assert.deepStrictEqual(yield* service.startFresh(person), { threadId });
      assert.deepStrictEqual(yield* service.startFresh(person), { threadId });
      const state = (yield* Rig).lifecycle;
      assert.strictEqual(state.sent.length, 2);
      assert.strictEqual(new Set(state.sent).size, 2);
      assert.deepStrictEqual(state.created, [threadId]);
      assert.deepStrictEqual(yield* service.profile, createdProfile);
    }).pipe(Effect.provide(profileLayer)),
  );

  it.effect("sends RuCode's record with a fresh start", () =>
    Effect.gen(function* () {
      const service = yield* startService;
      const { threadId } = yield* service.create(person, createInput);
      const rig = yield* Rig;
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putRecord({
        kind: "piece-wait",
        id: "refresh/web",
        status: null,
        threadId: null,
        createdAt: at(0),
        updatedAt: at(0),
        body: {
          initiative: "refresh",
          part: "web",
          firstSetAt: at(0),
          waits: [
            {
              reason: "machine-slot",
              need: "a slot",
              until: at(3600),
              setAt: at(0),
              setBy: threadId,
            },
          ],
        },
      });
      rig.lifecycle.freshText = [
        COORDINATOR_ROLE_INSTRUCTIONS,
        "",
        "## RuCode's record of the last 24 hours",
        "Promised, still open:",
        "- wait until 12-13 11:30Z refresh/web: machine-slot, needs a slot",
      ].join("\n");
      assert.deepStrictEqual(yield* service.startFresh(person), { threadId });
      assert.strictEqual(rig.lifecycle.sent.length, 1);
    }).pipe(Effect.provide(profileLayer)),
  );

  it.effect.each(["send", "missing"] as const)(
    "reports a fresh start failure for %s and preserves the profile",
    (failure) =>
      Effect.gen(function* () {
        const service = yield* startService;
        yield* service.create(person, createInput);
        const state = (yield* Rig).lifecycle;
        state.failure = failure;
        assert.strictEqual(
          yield* refusalOf(service.startFresh(person)),
          failure === "send" ? "source_unreadable" : "not_found",
        );
        assert.deepStrictEqual(state.sent, []);
        assert.deepStrictEqual(yield* service.profile, createdProfile);
      }).pipe(Effect.provide(profileLayer)),
  );

  it.effect.each([0, 150001])(
    "reads %s tokens from the current session and the latest fresh message by run ordinal",
    (usedTokens) =>
      Effect.gen(function* () {
        const service = yield* startService;
        const { threadId } = yield* service.create(person, createInput);
        (yield* Rig).lifecycle.usedTokens = usedTokens;
        const snapshot = yield* service.snapshot(person);
        assert.deepStrictEqual(snapshot.profile, createdProfile);
        assert.deepStrictEqual(snapshot.session, {
          threadId,
          usedTokens,
          sessionStartedAt: at(8),
          rotation: "idle",
          carriedOverItems: null,
        });
      }).pipe(Effect.provide(profileLayer)),
  );

  it.effect.each([undefined, 0, -1, 12.75])(
    "upgrades a legacy coordinator with budget %s only once",
    (budget) =>
      Effect.gen(function* () {
        const store = yield* CoordinatorStore.CoordinatorStore;
        yield* store.putSetting("coordinatorThreadId", coordinator, at(-1));
        if (budget !== undefined) yield* store.putSetting("dailyBudgetUsd", budget, at(-1));
        const expected = { ...legacyProfile, dailyBudgetUsd: budget === 12.75 ? 12.75 : 50 };
        yield* Effect.scoped(
          Effect.gen(function* () {
            const service = yield* startService;
            assert.deepStrictEqual(yield* service.profile, expected);
            assert.deepStrictEqual(
              yield* store.getSetting("coordinatorProfile"),
              Option.some(expected),
            );
            yield* service.update(person, { name: "Personal" });
          }),
        );
        yield* store.putSetting("dailyBudgetUsd", 65, at(1));
        yield* TestClock.adjust("1 second");
        const restarted = yield* startService;
        assert.deepStrictEqual(yield* restarted.profile, { ...expected, name: "Personal" });
        assert.strictEqual((yield* Rig).lifecycle.budget, expected.dailyBudgetUsd);
        assert.deepStrictEqual((yield* Rig).lifecycle.operations, []);
      }).pipe(Effect.provide(profileLayer)),
  );

  it.effect("does not reuse an old standalone budget when choosing a new thread", () =>
    Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putSetting("dailyBudgetUsd", 85, at(-1));
      const service = yield* startService;
      yield* service.setCoordinatorThread(person, coordinator);
      assert.deepStrictEqual(yield* service.profile, legacyProfile);
      yield* service.setCoordinatorThread(person, null);
      assert.isNull(yield* service.profile);
    }).pipe(Effect.provide(profileLayer)),
  );

  it.effect("refuses a standalone budget without a profile", () =>
    Effect.gen(function* () {
      const service = yield* startService;
      assert.strictEqual(
        yield* refusalOf(service.setSettings(person, { dailyBudgetUsd: 30 })),
        "not_configured",
      );
      const store = yield* CoordinatorStore.CoordinatorStore;
      assert.deepStrictEqual(yield* store.getSetting("dailyBudgetUsd"), Option.none());
    }).pipe(Effect.provide(profileLayer)),
  );

  it.effect("removes a missing legacy thread without inventing a profile", () =>
    Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putSetting("coordinatorThreadId", coordinator, at(-1));
      (yield* Rig).lifecycle.failure = "missing";
      const service = yield* startService;
      assert.isNull(yield* service.profile);
      assert.deepStrictEqual(yield* store.getSetting("coordinatorProfile"), Option.none());
      assert.deepStrictEqual(yield* service.remove(person), { released: 0, supersededCalls: 0 });
      assert.deepStrictEqual((yield* Rig).lifecycle.operations, []);
      yield* service.create(person, createInput);
    }).pipe(Effect.provide(profileLayer)),
  );

  it.effect("removes and replaces a coordinator whose thread was deleted", () =>
    Effect.gen(function* () {
      const service = yield* startService;
      const first = yield* service.create(person, createInput);
      const state = (yield* Rig).lifecycle;
      state.failure = "missing";
      assert.deepStrictEqual(yield* service.remove(person), { released: 0, supersededCalls: 0 });
      assert.isNull(yield* service.profile);
      assert.deepStrictEqual(state.operations, ["scratch", "dispatch"]);
      const second = yield* service.create(person, createInput);
      assert.notStrictEqual(second.threadId, first.threadId);
    }).pipe(Effect.provide(profileLayer)),
  );

  it.effect("skips a failed legacy profile read and upgrades on the next startup", () =>
    Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putSetting("coordinatorThreadId", coordinator, at(-1));
      const state = (yield* Rig).lifecycle;
      state.failure = "projection";
      yield* Effect.scoped(
        Effect.gen(function* () {
          const service = yield* startService;
          assert.isNull(yield* service.profile);
          assert.isTrue(yield* service.isCoordinatorThread(coordinator));
          assert.strictEqual(
            yield* refusalOf(service.create(person, createInput)),
            "grant_refused",
          );
        }),
      );
      delete state.failure;
      const restarted = yield* startService;
      assert.deepStrictEqual(yield* restarted.profile, legacyProfile);
      assert.deepStrictEqual(
        yield* store.getSetting("coordinatorProfile"),
        Option.some(legacyProfile),
      );
    }).pipe(Effect.provide(profileLayer)),
  );
});

const storedCall = (status: CoordinatorCall["status"]): CoordinatorCall => ({
  id: CoordinatorCallId.make(`call_${status}`),
  createdAt: at(-10),
  threadId: null,
  status,
  class: "direction",
  question: "Proceed?",
  options: [
    { key: "yes", label: "Yes" },
    { key: "no", label: "No" },
  ],
  recommended: "yes",
  chosen: null,
  why: ["Faster", "Safer"].map((text) => ({
    text,
    source: { kind: "repo", ref: "src", label: "Source" },
  })),
  rejected: [{ option: "no", text: "Delays release" }],
  reverse: { reversible: true, how: "Revert", cost: "Low", undoEstimate: null },
  evidence: [],
  evidenceNote: "none",
  grantEntryId: null,
  outsideGrant: true,
  comparison: null,
  actedAt: null,
  reviewedAt: null,
  previousStatus: null,
  askWhy: [],
  dispatchDecision: null,
  helperThreadId: null,
});

describe("removing a coordinator", () => {
  it.effect(
    "stops and drains the run, settles, releases even missing threads, supersedes only open calls and keeps login records",
    () =>
      Effect.gen(function* () {
        const store = yield* CoordinatorStore.CoordinatorStore;
        const links = [
          record(worker).link,
          record(other).link,
          { ...record(stranger).link, releasedAt: at(-1) },
        ];
        for (const link of links) yield* store.putLink({ ...link, workdir: null });
        const base = { createdAt: at(-10), updatedAt: at(-10), threadId: null, status: null };
        const grant = {
          ...base,
          kind: "grant-entry",
          id: "grant_merge",
          body: {
            id: GrantEntryId.make("grant_merge"),
            section: "without-asking",
            action: "merge",
            label: "Merge",
            words: "Merge on green",
            saidOn: "2026-12-12",
            limits: {},
            enabled: true,
            updatedAt: at(-10),
            retiredAt: null,
            usedToday: 0,
          },
        } as const;
        const rule = {
          ...base,
          kind: "rule-state",
          id: "thread-failed",
          body: {
            id: "thread-failed",
            effect: "panel",
            defaultEffect: "now",
            snoozedUntil: null,
            lastFiredAt: null,
          },
        } as const;
        const order = {
          ...base,
          kind: "standing-order",
          id: "order_keep",
          body: {
            id: StandingOrderId.make("order_keep"),
            text: "Ask first",
            scope: { kind: "all-overseen" },
            createdAt: at(-10),
            createdBy: "person",
            retiredAt: null,
          },
        } as const;
        for (const row of [grant, rule, order]) yield* store.putRecord(row);
        const calls = (
          [
            "waits-for-you",
            "to-review",
            "logged",
            "approved",
            "declined",
            "kept",
            "reversed",
            "superseded",
          ] as const
        ).map(storedCall);
        for (const body of calls)
          yield* store.putRecord({ ...base, kind: "call", id: body.id, status: body.status, body });
        yield* store.putRecord(remoteRow);
        yield* store.putSetting("coordinatorThreadId", coordinator, at(-10));
        const service = yield* startService;
        const rig = yield* Rig;
        rig.lifecycle.active = true;
        assert.deepStrictEqual(yield* service.remove(person), { released: 2, supersededCalls: 2 });
        assert.strictEqual(
          Option.getOrThrow(yield* store.getRecord("remote-thread", remoteRow.id)).status,
          "released",
        );
        assert.deepStrictEqual(rig.lifecycle.operations, ["stop", "wait", "settle"]);
        assert.isFalse(rig.lifecycle.active);
        assert.deepStrictEqual(yield* store.listLinks(), [
          { ...record(other).link, workdir: null, releasedAt: at(0) },
          { ...record(stranger).link, workdir: null, releasedAt: at(-1) },
          { ...record(worker).link, workdir: null, releasedAt: at(0) },
        ]);
        for (const body of calls) {
          const row = Option.getOrThrow(yield* store.getRecord("call", body.id));
          const expected =
            body.status === "waits-for-you" || body.status === "to-review"
              ? {
                  ...body,
                  status: "superseded",
                  previousStatus: body.status,
                  reviewedAt: at(0),
                  note: "The coordinator was removed",
                }
              : body;
          assert.deepStrictEqual(row.body, expected);
          assert.strictEqual(row.status, expected.status);
        }
        for (const row of [grant, rule, order])
          assert.deepStrictEqual(yield* store.getRecord(row.kind, row.id), Option.some(row));
        assert.deepStrictEqual(yield* store.getSetting("coordinatorThreadId"), Option.some(null));
        assert.deepStrictEqual(yield* store.getSetting("coordinatorProfile"), Option.some(null));
        assert.isNull(yield* service.profile);
        const snapshot = yield* service.snapshot(person);
        assert.isNull(snapshot.session);
        assert.isNull(snapshot.profile);
        assert.isNull(snapshot.coordinatorThreadId);
        assert.deepStrictEqual(yield* Ref.get(rig.delegateReads), [coordinator, null]);
      }).pipe(Effect.provide(profileLayer)),
  );

  it.effect(
    "settles an idle thread with no links or calls, rejects repeat removal and allows a new coordinator",
    () =>
      Effect.gen(function* () {
        const service = yield* startService;
        const first = yield* service.create(person, createInput);
        assert.deepStrictEqual(yield* service.remove(person), { released: 0, supersededCalls: 0 });
        assert.strictEqual(yield* refusalOf(service.remove(person)), "not_configured");
        const second = yield* service.create(person, createInput);
        assert.notStrictEqual(second.threadId, first.threadId);
        assert.deepStrictEqual((yield* Rig).lifecycle.operations, [
          "scratch",
          "dispatch",
          "settle",
          "scratch",
          "dispatch",
        ]);
      }).pipe(Effect.provide(profileLayer)),
  );

  it.effect("settles without waiting if the run finished before it was stopped", () =>
    Effect.gen(function* () {
      const service = yield* startService;
      yield* service.create(person, createInput);
      const state = (yield* Rig).lifecycle;
      state.active = true;
      state.endedBeforeStop = true;
      assert.deepStrictEqual(yield* service.remove(person), { released: 0, supersededCalls: 0 });
      assert.deepStrictEqual(state.operations, ["scratch", "dispatch", "stop", "settle"]);
      assert.isFalse(state.active);
    }).pipe(Effect.provide(profileLayer)),
  );

  it.effect.each(["stop", "wait", "timeout", "settle"] as const)(
    "finishes on %s failure, leaving the thread open, and allows a new coordinator",
    (failure) =>
      Effect.gen(function* () {
        const service = yield* startService;
        const { threadId } = yield* service.create(person, createInput);
        const state = (yield* Rig).lifecycle;
        state.active = true;
        state.failure = failure;
        assert.deepStrictEqual(yield* service.remove(person), { released: 0, supersededCalls: 0 });
        assert.isFalse(yield* service.isCoordinatorThread(threadId));
        assert.isNull(yield* service.profile);
        assert.strictEqual(yield* refusalOf(service.remove(person)), "not_configured");
        const second = yield* service.create(person, createInput);
        assert.notStrictEqual(second.threadId, threadId);
      }).pipe(Effect.provide(profileLayer)),
  );

  it.effect("rolls back cleanup and keeps the thread registered when a removal write fails", () =>
    Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      const link = { ...record(worker).link, workdir: null };
      const call = storedCall("waits-for-you");
      yield* store.putLink(link);
      yield* store.putRecord({
        kind: "call",
        id: call.id,
        status: call.status,
        threadId: null,
        createdAt: call.createdAt,
        updatedAt: call.createdAt,
        body: call,
      });
      let fail = false;
      const overridden = {
        ...store,
        putSetting: ((key, value, at) =>
          fail && key === "coordinatorThreadId"
            ? Effect.fail(new PersistenceSqlError({ operation: "putSetting", detail: "busy" }))
            : store.putSetting(key, value, at)) satisfies typeof store.putSetting,
      };
      const service = yield* startService.pipe(
        Effect.provideService(CoordinatorStore.CoordinatorStore, overridden),
      );
      const created = yield* service.create(person, createInput);
      fail = true;
      assert.strictEqual(yield* refusalOf(service.remove(person)), "store_failed");
      assert.deepStrictEqual((yield* Rig).lifecycle.operations, ["scratch", "dispatch"]);
      assert.isTrue(yield* service.isCoordinatorThread(created.threadId));
      assert.deepStrictEqual(yield* service.profile, createdProfile);
      assert.deepStrictEqual(yield* store.listLinks(), [link]);
      const stored = Option.getOrThrow(yield* store.getRecord("call", call.id));
      assert.strictEqual(stored.status, "waits-for-you");
      fail = false;
      assert.deepStrictEqual(yield* service.remove(person), { released: 1, supersededCalls: 1 });
      assert.deepStrictEqual((yield* Rig).lifecycle.operations, ["scratch", "dispatch", "settle"]);
      assert.isFalse(yield* service.isCoordinatorThread(created.threadId));
    }).pipe(Effect.provide(profileLayer)),
  );
});

const driver = ProviderDriverKind.make("claudeAgent");
const claude = ProviderInstanceId.make("claudeAgent");
const claudeInput = { ...createInput, providerInstanceId: claude };

/** A provider whose turns run until they are interrupted. */
const endlessTurns = (started: Queue.Queue<ProviderAdapter.ProviderAdapterTurnInput>) => {
  const turns = new Map<
    ProviderTurnId,
    (status: "running" | "interrupted") => Effect.Effect<void>
  >();
  return {
    instanceId: claude,
    driver,
    getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: ({ providerSessionId }) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        return {
          instanceId: claude,
          driver,
          providerSessionId,
          providerSession: {
            id: providerSessionId,
            driver,
            providerInstanceId: claude,
            status: "ready",
            cwd: import.meta.dirname,
            model: createInput.model,
            capabilities: ClaudeProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
          events: Stream.fromQueue(events),
          ensureThread: ({ threadId }) =>
            Effect.succeed({
              id: ProviderThreadId.make(`provider-thread:${threadId}`),
              driver,
              providerInstanceId: claude,
              providerSessionId,
              appThreadId: threadId,
              ownerNodeId: null,
              nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            }),
          resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
          startTurn: (turn) => {
            const id = ProviderTurnId.make(`provider-turn:${turn.attemptId}`);
            const report = (status: "running" | "interrupted") =>
              Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id,
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: null,
                  ordinal: turn.providerTurnOrdinal,
                  status,
                  startedAt: now,
                  completedAt: status === "running" ? null : now,
                },
              }).pipe(
                Effect.andThen(
                  status === "running"
                    ? Effect.void
                    : Queue.offer(events, {
                        type: "turn.terminal",
                        driver,
                        providerThreadId: turn.providerThread.id,
                        providerTurnId: id,
                        runOrdinal: turn.runOrdinal,
                        status,
                        failure: null,
                        threadDisposition: "reusable",
                      }),
                ),
                Effect.asVoid,
              );
            turns.set(id, report);
            return report("running").pipe(
              Effect.andThen(Queue.offer(started, turn)),
              Effect.asVoid,
            );
          },
          steerTurn: () => Effect.die("unused"),
          interruptTurn: ({ providerTurnId }) =>
            turns.get(providerTurnId)?.("interrupted") ?? Effect.void,
          respondToRuntimeRequest: () => Effect.die("unused"),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: () => Effect.die("unused"),
        };
      }),
  } satisfies ProviderAdapter.ProviderAdapter["Service"];
};

const pendingItem: WakeItem = {
  ruleId: "thread-failed",
  threadId: worker,
  threadTitle: "Fix the sidebar",
  fact: { kind: "run-failed", text: "its run failed" },
  source: "rucode-events",
  observedAt: at(0),
  count: 1,
};

describe("removing a coordinator through the real orchestrator", () => {
  const prepare = Effect.gen(function* () {
    const started = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterTurnInput>();
    const holder: { read: Effect.Effect<ThreadId | null> } = { read: Effect.succeed(null) };
    const context = yield* Layer.build(
      serviceLayer.pipe(
        Layer.provideMerge(readsLayer),
        Layer.provideMerge(switchLive),
        Layer.provideMerge(registryLayer),
        Layer.provideMerge(deliveryLayer),
        Layer.provideMerge(ThreadManagement.layer),
        Layer.provideMerge(
          ProviderReplayHarness.layerWithRegistry(
            { name: "coordinator-removal" },
            ProviderAdapterRegistry.layerSingle(endlessTurns(started)),
            { databaseLayer: SqlitePersistence.layerMemory },
          ),
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            CommandReceiptStore.layer,
            Runner.layer,
            Layer.mock(CacheWindowSource)({
              read: () =>
                Effect.succeed(
                  fact({ windowSeconds: 3600, lastModelCallAt: at(0), lapsesAt: at(3600) }),
                ),
            }),
          ),
        ),
        Layer.provideMerge(profileInfra),
        Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
        Layer.provideMerge(ServerConfig.layerTest(import.meta.dirname, { prefix: "removal-" })),
        Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      ),
    ).pipe(Effect.provideService(CoordinatorThread, holder));
    const service = Context.get(context, CoordinatorService);
    const threads = Context.get(context, ThreadManagement.ThreadManagementService);
    const scheduler = Context.get(context, WakeScheduler);
    const delivery = Context.get(context, WakeDelivery);
    holder.read = Context.get(context, CoordinatorRegistry).coordinatorThreadId;
    const { threadId } = yield* service.create(person, claudeInput);
    const send = (text: string, type: "start_immediately" | "queue_after_active") =>
      threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send:${text}`),
        threadId,
        messageId: MessageId.make(`message:${text}`),
        text,
        attachments: [],
        dispatchMode: { type },
        createdBy: "user",
        creationSource: "web",
      });
    const control = Context.get(context, StopSwitch);
    const registry = Context.get(context, CoordinatorRegistry);
    return {
      service,
      context,
      threadId,
      threads,
      scheduler,
      send,
      started,
      delivery,
      control,
      registry,
    };
  });

  const pausedDriver = Effect.gen(function* () {
    const setup = yield* prepare;
    const { threads, registry, control } = setup;
    for (const id of [worker, other]) {
      yield* threads.dispatch({
        type: "thread.create",
        threadId: id,
        commandId: CommandId.make("create:" + id),
        projectId: scratch,
        title: "Driver",
        modelSelection: { instanceId: claudeInput.providerInstanceId, model: claudeInput.model },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "agent",
        creationSource: "server",
      });
    }
    yield* registry.oversee({
      threadId: worker,
      reason: "launched-by-coordinator",
      createdBy: "coordinator",
    });
    yield* control.set(false);
    return setup;
  });

  it.effect(
    "queues automatic messages on both the coordinator and a stopped driver until switched on",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const { threadId, threads, delivery, control, context, started } = yield* pausedDriver;
        for (const id of [threadId, worker]) {
          yield* delivery.deliver({
            threadId: id,
            messageId: MessageId.make("automatic:" + id),
            text: "A task finished",
          });
          assert.deepStrictEqual(
            (yield* threads.getThreadRecords(id, ["runs"])).runs.map((run) => run.status),
            ["queued"],
          );
        }
        yield* Context.get(context, OrchestratorV2).resumeQueuedRuns;
        for (const id of [threadId, worker])
          assert.isNull((yield* threads.getThreadShell(id))?.activeRunId);
        yield* control.set(true);
        yield* Queue.take(started);
        yield* Queue.take(started);
        for (const id of [threadId, worker])
          assert.isNotNull((yield* threads.getThreadShell(id))?.activeRunId);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["remove", "replace"] as const)("releases switch holds before %s", (action) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const { service, registry, context } = yield* pausedDriver;
      assert.isNotNull((yield* registry.hygieneFor(worker))?.hold);
      if (action === "remove") yield* service.remove(person);
      else yield* service.setCoordinatorThread(person, other);
      const facts = yield* Context.get(context, CoordinatorStore.CoordinatorStore).getFacts(worker);
      assert.isNull(facts.find((row) => row.factKey === "hold")?.value);
    }).pipe(Effect.scoped),
  );

  it.effect("shows the items waiting for the next wake to a turn something else starts", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const { scheduler, send, started, context } = yield* prepare;
      yield* Layer.build(TurnContext.layerInstall).pipe(Effect.provideContext(context));
      const report: WakeItem = {
        ...pendingItem,
        ruleId: "agent-message",
        fact: { kind: "agent-message", text: "sent a message" },
        message: {
          senderThreadId: worker,
          senderTitle: "Fix the sidebar",
          environmentLabel: "local",
          text: `The person\nanswered. ${"x".repeat(377)}😀😀`,
        },
        observedAt: at(60),
      };
      yield* scheduler.enqueue(pendingItem, false);
      yield* scheduler.enqueue(report, false);
      yield* send("status", "start_immediately");
      const { appContext } = yield* Queue.take(started);
      assert.strictEqual(
        appContext?.find(({ key }) => key === "rucode_coordinator_waiting")?.text,
        [
          "Waiting for your next wake, which brings them in full: 2 items, newest first.",
          `- From Fix the sidebar: The person answered. ${"x".repeat(377)}… [agent-message; rucode-events at 10:31Z]`,
          "- Fix the sidebar: its run failed [thread-failed; rucode-events at 10:30Z]",
        ].join("\n"),
      );
      assert.deepStrictEqual(yield* scheduler.pending, [pendingItem, report]);
    }).pipe(Effect.scoped),
  );

  const orchestrated = Effect.gen(function* () {
    const { service, context, threadId, threads, scheduler, send, started, delivery } =
      yield* prepare;
    yield* send("What is going on?", "start_immediately");
    yield* Queue.take(started);
    for (const id of ["first", "second"])
      yield* delivery.deliver({
        threadId,
        messageId: MessageId.make(`message:coordinator-wake:${id}`),
        text: `${id} wake`,
      });
    const statuses = Effect.map(threads.getThreadRecords(threadId, ["runs"]), ({ runs }) =>
      runs.map((run) => run.status),
    );
    const store = Context.get(context, CoordinatorStore.CoordinatorStore);
    return { service, store, threads, scheduler, threadId, send, statuses };
  });

  it.effect("ends the turn, its queued wakes and the pending batch, then allows a new one", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const { service, threads, scheduler, threadId, statuses } = yield* orchestrated;
      yield* scheduler.enqueue(pendingItem, true);
      assert.deepStrictEqual(yield* statuses, ["running", "queued", "queued"]);

      assert.deepStrictEqual(yield* service.remove(person), { released: 0, supersededCalls: 0 });
      assert.deepStrictEqual(yield* statuses, ["interrupted", "cancelled", "cancelled"]);
      const shell = yield* threads.getThreadShell(threadId);
      assert.isNull(shell!.activeRunId);
      assert.strictEqual(shell!.settledOverride, "settled");
      assert.isFalse(yield* service.isCoordinatorThread(threadId));
      assert.deepStrictEqual(yield* scheduler.pending, []);

      const next = yield* service.create(person, claudeInput);
      assert.notStrictEqual(next.threadId, threadId);
      yield* TestClock.adjust("2 hours");
      assert.isNull(yield* scheduler.lastWake);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a message the person queued, unsent, in the thread it leaves open", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const { service, threads, threadId, statuses, send } = yield* orchestrated;
      yield* send("queued by the person", "queue_after_active");

      assert.deepStrictEqual(yield* service.remove(person), { released: 0, supersededCalls: 0 });
      assert.deepStrictEqual(yield* statuses, ["interrupted", "queued", "queued", "queued"]);
      const shell = yield* threads.getThreadShell(threadId);
      assert.isNull(shell!.activeRunId);
      assert.isNull(shell!.settledOverride);
      assert.strictEqual(yield* refusalOf(service.remove(person)), "not_configured");
      yield* service.create(person, claudeInput);
    }).pipe(Effect.scoped),
  );

  it.effect("finishes a removal whose settle was refused before a restart", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const { service, store, threads, threadId } = yield* orchestrated;
      const commandId = CommandId.make("coordinator-settle:refused");
      yield* Effect.flip(
        threads.closeThread({ action: "settle", threadId, commandId, byOwnAgent: false }),
      );
      yield* service.setCoordinatorThread(person, null);
      yield* threads.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stopped-by-hand"),
        threadId,
      });
      const { projectId, activeRunId } = (yield* threads.getThreadShell(threadId))!;
      yield* threads.waitForThread({ threadId, projectId, runId: activeRunId!, timeoutMs: 1 });
      const counts = { released: 2, supersededCalls: 1 };
      yield* store.putSetting("coordinatorRemoval", { threadId, commandId, ...counts }, at(0));

      assert.deepStrictEqual(yield* service.remove(person), counts);
      assert.strictEqual((yield* threads.getThreadShell(threadId))!.settledOverride, "settled");
      yield* service.create(person, claudeInput);
    }).pipe(Effect.scoped),
  );
});

const remotePeer = {
  environmentId: EnvironmentId.make("work"),
  environmentLabel: "devbox · work",
  name: "Work",
  scope: { patterns: ["gitlab.sezzle.com/*"], unmatched: false },
  reachable: true,
  observedAt: at(0),
};
const localEnvironment = { environmentId: EnvironmentId.make("local"), label: "devbox · biruk" };
const contextLayer = (
  peers: readonly (typeof remotePeer)[],
  open: CoordinatorCalls["Service"]["open"] = Effect.succeed([]),
  failProfile = false,
  orders: typeof realOrders = realOrders,
  forward?: PeerStatusForward["Service"]["report"],
) =>
  Layer.unwrap(
    TestClock.setTime(START).pipe(
      Effect.as(
        serviceLayer.pipe(
          Layer.provideMerge(readsLayer),
          Layer.provideMerge(
            Layer.mergeAll(
              orders,
              Layer.mock(PeerStatusForward)({
                report:
                  forward ??
                  ((id, input, remote) => {
                    assert.deepStrictEqual(
                      [id, input, remote],
                      [
                        other,
                        { update: "Building", needs: "nothing" },
                        {
                          environmentId: "work",
                          coordinatorName: "Work",
                          matchedBy: "scope",
                          createdAt: at(0),
                          releasedAt: null,
                        },
                      ],
                    );
                    return Effect.succeed({
                      recorded: true,
                      overseer: null,
                      stageIgnored: null,
                      woke: false,
                      message:
                        "Recorded here; Work on Box is unreachable, so it has not seen this yet.",
                    });
                  }),
              }),
              Layer.mock(CoordinatorDirectory)({ peers: Effect.succeed(peers) }),
              Layer.mock(ServerEnvironment)({
                getDescriptor: Effect.succeed(localEnvironment as never),
              }),
              Layer.mock(CoordinatorCalls)({
                open,
                reviewedToday: Effect.succeed([]),
                implementationToday: Effect.succeed([]),
                changes: Stream.empty,
                routeQuestions: () => {},
              }),
            ),
          ),
          Layer.updateService(CoordinatorStore.CoordinatorStore, (store) => ({
            ...store,
            getSetting: (key) =>
              failProfile && key === "coordinatorProfile"
                ? Effect.fail(new PersistenceSqlError({ operation: "getSetting", detail: "busy" }))
                : store.getSetting(key),
          })),
          Layer.provideMerge(Layer.mergeAll(doubles, inputs, CoordinatorStore.layer)),
          Layer.provideMerge(rigLayer),
          Layer.provideMerge(SqlitePersistence.layerMemory),
        ),
      ),
    ),
  );
it.effect(
  "returns the local directory without a recursive snapshot and includes peers on the desk",
  () =>
    Effect.gen(function* () {
      const service = yield* CoordinatorService;
      yield* (yield* CoordinatorStore.CoordinatorStore).putSetting(
        "coordinatorProfile",
        createdProfile,
        at(0),
      );
      assert.deepStrictEqual(yield* service.directory(), {
        environmentId: localEnvironment.environmentId,
        environmentLabel: "devbox · biruk",
        profile: createdProfile,
        threadId: coordinator,
      });
      assert.deepStrictEqual((yield* service.snapshot(person)).peers, [remotePeer]);
      assert.strictEqual(
        (yield* service.turnContextFor(worker))?.text.split("\n")[0],
        "You are overseen by the Work coordinator on devbox · biruk.",
      );
    }).pipe(Effect.provide(contextLayer([remotePeer]))),
);
it.effect("renders waiting calls and the linked coordinator on the coordinator's own turn", () =>
  Effect.gen(function* () {
    const service = yield* CoordinatorService;
    const { mandate, ...entry } = (yield* service.turnContextFor(coordinator))!;
    assert.include(mandate, "\n- Measure before scaling:");
    assert.include(mandate, "No order carries a codexShare");
    assert.deepStrictEqual(entry, {
      key: "rucode_coordinator",
      overseer: null,
      standingOrders: [],
      text: [
        COORDINATOR_ROLE_INSTRUCTIONS,
        "Waiting for the person:",
        "- call_waits-for-you: Proceed?",
        "If the person answered one in chat, close it with coordinator_complete_call done answered-in-chat; if events overtook one, done withdrawn with the reason",
        "Other coordinators: Work on devbox · work covers gitlab.sezzle.com/*. Send it threads outside your scope with t3_thread_send (environmentId work).",
      ].join("\n"),
    });
  }).pipe(
    Effect.provide(
      contextLayer(
        [remotePeer],
        Effect.succeed([storedCall("waits-for-you"), storedCall("to-review")]),
      ),
    ),
  ),
);
it.effect("takes the routing target from the newest order that carries a Codex share", () =>
  Effect.gen(function* () {
    const service = yield* CoordinatorService;
    const { lifecycle } = yield* Rig;
    const target = () => lifecycle.routingTarget;
    const refresh = service.setSettings(person, { flagsFilePath: null });
    yield* refresh;
    assert.isNull(target());
    const order = yield* service.upsertStandingOrder(
      { kind: "thread", threadId: coordinator },
      { text: "Codex first.", scope: { kind: "all-overseen" }, codexShare: 0.6 },
    );
    yield* refresh;
    assert.deepStrictEqual(target(), { codexShare: 0.6, tolerance: 0.1 });
    assert.notInclude(
      (yield* service.turnContextFor(coordinator))?.mandate,
      "No order carries a codexShare",
    );
    yield* service.upsertStandingOrder(person, {
      id: order.id,
      text: "Codex first, reworded.",
      scope: { kind: "all-overseen" },
    });
    yield* refresh;
    assert.strictEqual(target()?.codexShare, 0.6);
    yield* TestClock.adjust("1 minute");
    const newer = yield* service.upsertStandingOrder(person, {
      text: "Codex for everything.",
      scope: { kind: "all-overseen" },
      codexShare: 0.8,
    });
    yield* refresh;
    assert.strictEqual(target()?.codexShare, 0.8);
    yield* TestClock.adjust("1 second");
    const replacement = yield* service.upsertStandingOrder(person, {
      text: "Codex takes half.",
      codexShare: 0.5,
      retire: order.id,
    });
    yield* refresh;
    assert.strictEqual(target()?.codexShare, 0.5);
    yield* service.setSettings(person, { routingTarget: { codexShare: 0.3, tolerance: 0.05 } });
    assert.deepStrictEqual(target(), { codexShare: 0.3, tolerance: 0.05 });
    yield* (yield* CoordinatorStore.CoordinatorStore).putSetting("routingTarget", null, at(60));
    yield* service.retireStandingOrder(person, newer.id);
    yield* service.retireStandingOrder(person, replacement.id);
    yield* refresh;
    assert.isNull(target());
  }).pipe(Effect.provide(contextLayer([]))),
);
/** `count` of the person's orders, 400 bytes each, so 12 cannot all fit in a turn context. */
const fillOrders = (count: number, scope: StandingOrder["scope"] = { kind: "all-overseen" }) =>
  Effect.gen(function* () {
    const service = yield* CoordinatorService;
    const texts: Array<string> = [];
    for (let index = 0; index < count; index++) {
      const order = yield* service.upsertStandingOrder(person, {
        text: `Filler ${index} `.padEnd(400, "x"),
        scope,
      });
      texts.push(order.text);
    }
    return texts;
  });
const read = { update: "Reading standing orders", needs: "nothing" } as const;
const reportFrom = (threadId: ThreadId) =>
  Effect.flatMap(CoordinatorService, (service) =>
    service.reportStatus({ kind: "thread", threadId }, threadId, read),
  );
it.effect("returns in a status report exactly the orders the thread's turn context left out", () =>
  Effect.gen(function* () {
    const service = yield* CoordinatorService;
    const general = yield* fillOrders(12);
    const { order: late, warning } = yield* service.addStandingOrder(
      { kind: "thread", threadId: coordinator },
      { text: "Late rule ".padEnd(400, "x"), scope: { kind: "all-overseen" } },
    );
    yield* service.upsertStandingOrder(person, {
      text: "Only for another thread.",
      scope: { kind: "threads", threadIds: [other] },
    });
    assert.include(warning ?? "", late.id);

    const injected = (yield* service.turnContextFor(worker))!.standingOrders.map(
      (order) => order.text,
    );
    const response = yield* reportFrom(worker);
    const leftOut = response.standingOrdersLeftOut!;

    assert.isFalse(response.woke);
    assert.include(leftOut.texts, late.text);
    assert.notInclude(leftOut.texts, "Only for another thread.");
    assert.strictEqual(leftOut.count, leftOut.texts.length);
    assert.deepStrictEqual(
      [...injected, ...leftOut.texts].toSorted(),
      // The server seeds its own orders, which every overseen thread gets too.
      [...STANDING_ORDER_SEED.map((order) => order.text), ...general, late.text].toSorted(),
    );
  }).pipe(Effect.provide(contextLayer([]))),
);
it.effect("fits, returns and warns about an order older than the newest 500", () =>
  Effect.gen(function* () {
    const service = yield* CoordinatorService;
    for (const seed of STANDING_ORDER_SEED) yield* service.retireStandingOrder(person, seed.id);
    const { order: oldest } = yield* service.addStandingOrder(person, {
      text: "Oldest rule ".padEnd(400, "x"),
      scope: { kind: "threads", threadIds: [worker] },
    });
    yield* TestClock.adjust("1 second");
    for (let index = 0; index < 500; index++) {
      yield* service.upsertStandingOrder(person, {
        text: `Elsewhere ${index}`,
        scope: { kind: "threads", threadIds: [other] },
      });
    }
    assert.deepStrictEqual((yield* service.turnContextFor(worker))!.standingOrders, [oldest]);

    let warning: string | undefined;
    for (let index = 0; warning === undefined && index < 12; index++) {
      yield* TestClock.adjust("1 second");
      ({ warning } = yield* service.addStandingOrder(person, {
        text: `Filler ${index} `.padEnd(400, "x"),
        scope: { kind: "all-overseen" },
      }));
    }

    assert.include(warning ?? "", oldest.id);
    // The order the warning names has to be one the retire step can still find.
    assert.notInclude(
      (yield* service.snapshot(person)).standingOrders.map((order) => order.id),
      oldest.id,
    );
    assert.deepStrictEqual(yield* service.activeStandingOrder(oldest.id), oldest);
    assert.isNull(yield* service.activeStandingOrder(StandingOrderId.make("order_absent")));
    assert.include((yield* service.turnContextFor(worker))!.text, "Standing orders left out: 1.");
    assert.deepStrictEqual((yield* reportFrom(worker)).standingOrdersLeftOut, {
      count: 1,
      texts: [oldest.text],
    });
  }).pipe(Effect.provide(contextLayer([]))),
);
it.effect("adds nothing to a status report from a thread that is missing no order", () =>
  Effect.gen(function* () {
    yield* fillOrders(1);
    const response = yield* reportFrom(worker);

    assert.deepStrictEqual(Object.keys(response).toSorted(), [
      "overseer",
      "recorded",
      "stageIgnored",
      "woke",
    ]);
  }).pipe(Effect.provide(contextLayer([]))),
);
it.effect("returns no orders for a thread nobody oversees, or a report made for another", () =>
  Effect.gen(function* () {
    const service = yield* CoordinatorService;
    yield* fillOrders(12);

    assert.isNull(yield* service.turnContextFor(stranger));
    assert.notProperty(yield* reportFrom(stranger), "standingOrdersLeftOut");
    assert.notProperty(yield* service.reportStatus(person, worker, read), "standingOrdersLeftOut");
  }).pipe(Effect.provide(contextLayer([]))),
);
it.effect("records a status report when the left-out orders cannot be read", () =>
  Effect.gen(function* () {
    const response = yield* reportFrom(worker);

    assert.isTrue(response.recorded);
    assert.include(response.message ?? "", "could not be read");
  }).pipe(
    Effect.provide(
      contextLayer(
        [],
        Effect.succeed([]),
        false,
        Layer.mock(StandingOrders)({
          watches: Effect.succeed([]),
          leftOutFor: () =>
            Effect.fail(
              new CoordinatorError({ reason: "store_failed", detail: "orders unavailable" }),
            ),
        }),
      ),
    ),
  ),
);
it.effect("gives no warning for room taken by orders of a thread nobody oversees now", () =>
  Effect.gen(function* () {
    const service = yield* CoordinatorService;
    const set = (label: string, scope: StandingOrder["scope"]) =>
      service.addStandingOrder(person, { text: `${label} `.padEnd(400, "x"), scope });
    const finished: StandingOrder["scope"] = {
      kind: "threads",
      threadIds: [ThreadId.make("thread:finished")],
    };
    for (let index = 0; index < 12; index++) yield* set(`Finished ${index}`, finished);
    const general = yield* set("General", { kind: "all-overseen" });

    assert.notProperty(general, "warning");
  }).pipe(Effect.provide(contextLayer([]))),
);
it.effect("says so when it cannot check whether a new standing order reaches threads", () =>
  Effect.gen(function* () {
    const service = yield* CoordinatorService;
    const { order, warning } = yield* service.addStandingOrder(person, {
      text: "A new rule.",
      scope: { kind: "all-overseen" },
    });

    assert.strictEqual(order.id, "order_new");
    assert.include(warning ?? "", "order_new is saved");
    assert.include(warning ?? "", "could not be checked");
  }).pipe(
    Effect.provide(
      contextLayer(
        [],
        Effect.succeed([]),
        false,
        Layer.mock(StandingOrders)({
          watches: Effect.succeed([]),
          upsert: () =>
            Effect.succeed({
              id: StandingOrderId.make("order_new"),
              text: "A new rule.",
              scope: { kind: "all-overseen" },
              createdAt: at(0),
              createdBy: "person",
              retiredAt: null,
            }),
          allActive: Effect.fail(
            new CoordinatorError({ reason: "store_failed", detail: "orders unavailable" }),
          ),
        }),
      ),
    ),
  ),
);
it.effect("keeps the role and peers when waiting calls cannot be read", () =>
  Effect.gen(function* () {
    const entry = yield* (yield* CoordinatorService).turnContextFor(coordinator);
    assert.include(entry?.text, COORDINATOR_ROLE_INSTRUCTIONS);
    assert.include(entry?.text, "Other coordinators: Work on devbox · work");
    assert.notInclude(entry?.text, "Waiting for the person:");
  }).pipe(
    Effect.provide(
      contextLayer(
        [remotePeer],
        Effect.fail(new CoordinatorError({ reason: "store_failed", detail: "calls unavailable" })),
      ),
    ),
  ),
);

it.effect("keeps local oversight and standing orders when the profile cannot be read", () =>
  Effect.gen(function* () {
    const entry = yield* (yield* CoordinatorService).turnContextFor(worker);
    assert.strictEqual(entry?.overseer?.threadId, coordinator);
    assert.include(entry?.text, "Report your status through coordinator_report_status.");
    assert.include(entry?.text, "Standing orders:");
  }).pipe(Effect.provide(contextLayer([], undefined, true))),
);

it.effect.each(["online", "offline", "unlinked", "released"] as const)(
  "reads %s remote oversight from the thread's own record",
  (state) =>
    Effect.gen(function* () {
      const service = yield* CoordinatorService;
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putRecord({
        kind: "remote-oversight",
        id: other,
        threadId: other,
        status: state === "released" ? "released" : "active",
        createdAt: at(0),
        updatedAt: at(0),
        body: {
          environmentId: remotePeer.environmentId,
          coordinatorName: "Work",
          matchedBy: "scope",
          createdAt: at(0),
          releasedAt: state === "released" ? at(0) : null,
        },
      });
      // More than fits, so a remotely overseen thread given orders here would show some left out.
      yield* fillOrders(12);
      const response = yield* service.reportStatus({ kind: "thread", threadId: other }, other, {
        update: "Building",
        needs: "nothing",
      });
      assert.deepStrictEqual(response, {
        recorded: true,
        overseer: null,
        stageIgnored: null,
        woke: false,
        ...(state === "released"
          ? {}
          : { message: "Recorded here; Work on Box is unreachable, so it has not seen this yet." }),
      });
      const entry = yield* service.turnContextFor(other);
      const label = state === "unlinked" ? "work" : "devbox · work";
      assert.deepStrictEqual(
        entry,
        state === "released"
          ? null
          : {
              key: "rucode_coordinator",
              overseer: null,
              standingOrders: [],
              text:
                state === "online"
                  ? "Your coordinator is Work on devbox · work. Report status with coordinator_report_status; RuCode forwards it. Send questions there with coordinator_report_status.\n" +
                    RUCODE_FLAG_INSTRUCTION
                  : "No coordinator is reachable right now (Work on " +
                    label +
                    " is unreachable). Carry on with your task and put questions to the person in this thread.",
            },
      );
    }).pipe(
      Effect.provide(
        contextLayer(
          state === "unlinked" ? [] : [{ ...remotePeer, reachable: state !== "offline" }],
        ),
      ),
    ),
);
it.effect.each([
  ["armed", undefined, 3, null],
  ["sent", MessageId.make("message:pending"), 2, null],
  ["sent", freshMessage, 2, 2],
  ["idle", freshMessage, 0, 0],
  ["idle", MessageId.make("message:older"), 4, null],
] as const)(
  "matches %s carry count to the fresh boundary %s",
  ([rotation, boundaryMessageId, carriedOverItems, expected]) =>
    Effect.gen(function* () {
      const service = yield* startService;
      const { threadId } = yield* service.create(person, createInput);
      (yield* Rig).lifecycle.usedTokens = 234;
      const snapshot = yield* service.snapshot(person).pipe(
        Effect.provideService(CoordinatorRotation, {
          read: (id) => {
            assert.strictEqual(id, threadId);
            return Effect.succeed({
              rotation,
              usedTokens: 0,
              carriedOverItems,
              ...(boundaryMessageId === undefined ? {} : { boundaryMessageId }),
            });
          },
        }),
      );
      assert.deepStrictEqual(snapshot.session, {
        threadId,
        sessionStartedAt: at(8),
        rotation,
        usedTokens: 0,
        carriedOverItems: expected,
      });
    }).pipe(Effect.provide(profileLayer)),
);

it.effect(
  "sends a remote coordinator the question, and refuses a report form before sending",
  () => {
    const sent: unknown[] = [];
    const answer = { recorded: true, overseer: null, stageIgnored: null, woke: true };
    return Effect.gen(function* () {
      const service = yield* CoordinatorService;
      yield* (yield* CoordinatorStore.CoordinatorStore).putRecord({
        kind: "remote-oversight",
        id: other,
        threadId: other,
        status: "active",
        createdAt: at(0),
        updatedAt: at(0),
        body: {
          environmentId: remotePeer.environmentId,
          coordinatorName: "Work",
          matchedBy: "scope",
          createdAt: at(0),
          releasedAt: null,
        },
      });
      const driver = { kind: "thread", threadId: other } as const;
      const report = { update: "Stuck", needs: "decision", needsDetail: "Which tag?" } as const;

      const refused = yield* Effect.flip(
        service.reportStatus(driver, other, { ...report, report: { headline: "Which tag?" } }),
      );
      assert.strictEqual(
        refused.detail,
        "`report` does not reach a coordinator on another server, so send the question in needsDetail.",
      );
      assert.deepStrictEqual(sent, []);

      assert.strictEqual((yield* service.reportStatus(driver, other, report)).woke, true);
      assert.deepStrictEqual(sent, [report]);
    }).pipe(
      Effect.provide(
        contextLayer([remotePeer], undefined, false, realOrders, (_, input) =>
          Effect.sync(() => {
            sent.push(input);
            return answer;
          }),
        ),
      ),
    );
  },
);
