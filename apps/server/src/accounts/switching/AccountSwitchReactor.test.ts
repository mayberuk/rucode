import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  type AccountSwitchRecord,
  type AccountSwitchingSettings,
} from "@t3tools/contracts/accountSwitching";
import {
  AccountKey,
  AccountPoolKey,
  type AccountRegistryEntry,
  type AccountRegistrySnapshot,
  type AccountSignIn,
} from "@t3tools/contracts/accounts";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type {
  UsageAccountReading,
  UsageTokenSplit,
  UsageWindowForecast,
} from "@t3tools/contracts/usageLedger";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ClaudePoolMemory from "../pools/ClaudePoolMemory.ts";
import * as ServerConfig from "../../config.ts";
import { CoordinatorThread } from "../../orchestration-v2/IdleCompaction.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as UsageLedgerIngest from "../../usage/ledger/UsageLedgerIngest.ts";
import * as UsageLedgerStore from "../../usage/ledger/UsageLedgerStore.ts";
import * as AccountSwitchingState from "./AccountSwitchingState.ts";
import * as AccountSwitchReactor from "./AccountSwitchReactor.ts";
import * as AccountTurnPlanner from "./AccountTurnPlanner.ts";

const MINUTE = 60_000;
const nowMs = Date.parse("2026-12-22T10:00:00.000Z");
const at = (offsetMs = 0) => DateTime.makeUnsafe(nowMs + offsetMs);
const environmentId = EnvironmentId.make("environment:devbox");
const poolKey = AccountPoolKey.make("codex:personal");
const mainKey = AccountKey.make("codex:main");
const spareKey = AccountKey.make("codex:spare");
const mainInstance = ProviderInstanceId.make("codex");
const spareInstance = ProviderInstanceId.make("codex_account_1");
const threadId = ThreadId.make("thread:reactor");
const otherRootId = ThreadId.make("thread:parent");
const projectId = ProjectId.make("project:reactor");
const providerThreadId = ProviderThreadId.make("provider-thread:reactor");
const runId = RunId.make("run:reactor:1");
const messageId = MessageId.make("message:reactor:1");

const entry = (key: AccountKey, label: string): AccountRegistryEntry => ({
  key,
  provider: "codex",
  organizationId: null,
  planKind: "individual",
  plan: "pro",
  scope: "personal",
  label,
  icon: "house",
  color: "#9a5bd8",
  poolOverride: null,
  createdAt: at(),
  updatedAt: at(),
});

const signIn = (
  instanceId: ProviderInstanceId,
  accountKey: AccountKey,
  status: AccountSignIn["status"],
): AccountSignIn => ({
  instanceId,
  accountKey,
  origin: "addAccount",
  status,
  mismatchKind: status === "mismatch" ? "otherAccount" : null,
  observedAccountKey: null,
  loginExpiresAt: null,
  boundaryOverride: false,
  eligibleForAutomatic: status === "signedIn",
  checkedAt: at(),
});

const registry = (mainStatus: AccountSignIn["status"] = "signedIn"): AccountRegistrySnapshot => ({
  environmentId,
  machineScope: "any",
  accounts: [entry(mainKey, "Main"), entry(spareKey, "Spare")],
  pools: [
    {
      key: poolKey,
      provider: "codex",
      scope: "personal",
      organizationId: null,
      name: null,
      nameUpdatedAt: null,
      accountKeys: [mainKey, spareKey],
    },
  ],
  signIns: [signIn(mainInstance, mainKey, mainStatus), signIn(spareInstance, spareKey, "signedIn")],
});

const window = (kind: "session" | "weekly", usedPercent: number): UsageWindowForecast => ({
  windowId: kind,
  kind,
  label: kind === "session" ? "5-hour" : "Weekly",
  usedPercent,
  resetsAt: kind === "session" ? at(90 * MINUTE) : at(4 * 24 * 60 * MINUTE),
  windowDurationMins: kind === "session" ? 300 : 10_080,
  observedAt: at(),
  stale: false,
  pointsPerHour: null,
  pace: null,
  runsOutAt: null,
  unusedAtResetPercent: null,
});

const reading = (
  accountKey: AccountKey,
  sessionUsed: number,
  weeklyUsed: number,
  limitedUntil: DateTime.Utc | null = null,
): UsageAccountReading => ({
  accountKey,
  providerInstanceIds: [],
  windows: [window("session", sessionUsed), window("weekly", weeklyUsed)],
  limitedUntil,
  activeSessions: 0,
  lastReadingAt: at(),
});

// Main is at its 5-hour move point (2% left); Spare has room.
const mainAtKeep = [reading(mainKey, 98, 30), reading(spareKey, 10, 10)];

const run = (
  id: RunId,
  ordinal: number,
  fields: { status?: string; userMessageId?: MessageId; instanceId?: ProviderInstanceId } = {},
) => ({
  id,
  threadId,
  ordinal,
  providerInstanceId: fields.instanceId ?? mainInstance,
  modelSelection: { instanceId: fields.instanceId ?? mainInstance, model: "gpt-5.1-codex" },
  providerThreadId,
  userMessageId: fields.userMessageId ?? MessageId.make(`message:${id}`),
  rootNodeId: null,
  activeAttemptId: null,
  status: fields.status ?? "completed",
  requestedAt: at(-10 * MINUTE),
  startedAt: at(-10 * MINUTE),
  completedAt: fields.status === "queued" ? null : at(),
  checkpointId: null,
  contextHandoffId: null,
});

interface ThreadSpec {
  readonly contextTokens?: number;
  /** Omitted: the provider reported no cache expiry. */
  readonly cacheExpiresInMs?: number | null;
  readonly text?: string;
  readonly queued?: boolean;
  readonly instanceId?: ProviderInstanceId;
  readonly turnItems?: ReadonlyArray<unknown>;
  /** How long before now the last turn's usage was recorded. */
  readonly usageAgeMs?: number;
  readonly driver?: string;
  readonly thread?: Record<string, unknown>;
  readonly runtimeRequests?: ReadonlyArray<unknown>;
  readonly contextTransfers?: ReadonlyArray<unknown>;
  readonly backgroundTasks?: ReadonlyArray<unknown>;
  readonly coordinator?: boolean;
}

const threadData = (spec: ThreadSpec) => {
  const instanceId = spec.instanceId ?? mainInstance;
  const completed = run(runId, 1, { userMessageId: messageId, instanceId });
  const cacheExpiresInMs =
    spec.cacheExpiresInMs === undefined ? 30 * MINUTE : spec.cacheExpiresInMs;
  const usage = {
    usedTokens: spec.contextTokens ?? 231_000,
    ...(cacheExpiresInMs === null
      ? {}
      : { promptCacheExpiresAt: DateTime.formatIso(at(cacheExpiresInMs)) }),
    updatedAt: DateTime.formatIso(at(-(spec.usageAgeMs ?? 0))),
  };
  const thread = {
    id: threadId,
    projectId,
    title: "Fix the flaky test",
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "gpt-5.1-codex" },
    activeProviderThreadId: providerThreadId,
    archivedAt: null,
    deletedAt: null,
    settledAt: null,
    settledOverride: null,
    snoozedUntil: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    ...spec.thread,
  };
  return {
    completed,
    thread,
    records: {
      thread,
      runs: spec.queued
        ? [completed, run(RunId.make("run:reactor:2"), 2, { status: "queued", instanceId })]
        : [completed],
      messages: [
        {
          id: messageId,
          threadId,
          runId,
          role: "user",
          text: spec.text ?? "Explain this code",
          attachments: [],
        },
      ],
      providerThreads: [
        {
          id: providerThreadId,
          driver: ProviderDriverKind.make(spec.driver ?? "codex"),
          providerInstanceId: instanceId,
          contextUsage: { usedTokens: usage.usedTokens },
          pendingBackgroundTasks: spec.backgroundTasks ?? [],
        },
      ],
      providerTurns: [{ providerThreadId, tokenUsage: usage }],
      turnItems: spec.turnItems ?? [],
      runtimeRequests: spec.runtimeRequests ?? [],
      contextTransfers: spec.contextTransfers ?? [],
    },
  };
};

const settingsWithAccounts = {
  ...DEFAULT_SERVER_SETTINGS,
  providerInstances: {
    [mainInstance]: { driver: ProviderDriverKind.make("codex"), enabled: true, config: {} },
    [spareInstance]: { driver: ProviderDriverKind.make("codex"), enabled: true, config: {} },
  },
} as unknown as typeof DEFAULT_SERVER_SETTINGS;

const REACTOR_SPANS = new Set([
  "AccountSwitchReactor.compactBeforeMove",
  "AccountSwitchReactor.settle",
]);

/** Runs the reactor over one completed or failed run and returns what it dispatched. */
const runReactor = (input: {
  readonly data: ReturnType<typeof threadData>;
  readonly providers?: ReadonlyArray<import("@t3tools/contracts/server").ServerProvider>;
  readonly event?: ReturnType<typeof run>;
  readonly readings: ReadonlyArray<UsageAccountReading>;
  readonly registry?: AccountRegistrySnapshot;
  readonly switching?: AccountSwitchingSettings;
  readonly ledger?: Layer.Layer<UsageLedgerStore.UsageLedgerStore>;
  readonly ingested?: Effect.Effect<void>;
  readonly coordinator?: boolean;
  /** Every run the store holds; the reactor's own read keeps only the latest executed one. */
  readonly storedRuns?: ReadonlyArray<ReturnType<typeof run>>;
}) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(nowMs);
    const completed = input.event ?? input.data.completed;
    const dispatched: Array<OrchestrationV2ServerCommand> = [];
    const done = yield* Deferred.make<void>();
    // Every completed run is checked for both a compaction and a settle; a failed one only settles.
    let pendingSpans = completed.status === "completed" ? 2 : 1;
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (REACTOR_SPANS.has(span.name) && --pendingSpans === 0) {
            Deferred.doneUnsafe(done, Effect.void);
          }
        };
        return span;
      },
    });
    const stamp = { by: environmentId, at: 0 };
    const existence = { removed: false, stamp };
    const state = Layer.succeed(AccountSwitchingState.AccountSwitchingState, {
      snapshot: Effect.succeed<AccountSwitchingState.AccountSwitchingSnapshot>({
        registry: input.registry ?? registry(),
        providers: input.providers ?? [],
        book: {
          version: 1,
          instances: [],
          machineDefaults: [],
          accounts: registry().accounts.map(({ key, provider, icon, color, label }) => ({
            key,
            provider,
            owner: "personal",
            kind: "plan",
            existence,
            settings: { icon, color, name: label, stamp },
          })),
          memberships: [mainKey, spareKey].map((accountKey) => ({
            poolId: poolKey,
            accountKey,
            existence: { ...existence, crossingAcceptedAt: null },
            settings: { keep: null, order: 0, backup: false, stamp },
          })),
          pools: [
            {
              id: poolKey,
              provider: "codex",
              existence: { ...existence, replacedBy: null },
              settings: {
                owner: "personal",
                name: null,
                stamp,
                switchAutomatically: true,
                keep: { _tag: "percent", left: 2 },
              },
            },
          ],
        },
        readings: input.readings,
        settings: input.switching ?? DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
        readAt: at(),
      }),
      refresh: (reason) => (reason === "confirmedLimit" ? Effect.void : Effect.die(reason)),
    });
    const projections = Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThread: () => Effect.succeed(input.data.thread as never),
      getThreadRecords: (_threadId, fields) =>
        Effect.succeed(
          (fields.join() === "runs"
            ? { runs: input.storedRuns ?? input.data.records.runs }
            : input.data.records) as never,
        ),
    });
    const dependencies = Layer.mergeAll(
      AccountTurnPlanner.layerWithServices.pipe(
        Layer.provide(Layer.mock(ProjectStore.ProjectStoreV2)({})),
        Layer.provide(Layer.mock(ClaudePoolMemory.ClaudePoolMemory)({})),
        Layer.provide(input.ledger ?? Layer.mock(UsageLedgerStore.UsageLedgerStore)({})),
        Layer.provide(SecureRandom.layerWebCrypto),
        Layer.provide(projections),
        Layer.provide(
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed(settingsWithAccounts),
          }),
        ),
      ),
      projections,
      Layer.mock(Orchestrator.OrchestratorV2)({
        streamDomainEvents: Stream.make({
          id: EventId.make(`updated-${completed.id}`),
          type: "run.updated",
          threadId,
          runId: completed.id,
          occurredAt: at(),
          payload: completed,
        } as unknown as OrchestrationV2DomainEvent),
        dispatch: (command) =>
          Effect.sync(() => {
            dispatched.push(command);
            return { sequence: dispatched.length, storedEvents: [] };
          }),
      }),
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.succeed(settingsWithAccounts),
      }),
      Layer.succeed(UsageLedgerIngest.UsageLedgerIngest, {
        ingestNow: () => input.ingested ?? Effect.void,
        status: () => Effect.die("The reactor never reads the ingest status."),
      }),
      input.ledger ??
        Layer.mock(UsageLedgerStore.UsageLedgerStore)({
          query: () => Effect.die("A compaction check never reads the ledger."),
        }),
    ).pipe(Layer.provideMerge(state));
    yield* Effect.gen(function* () {
      yield* Layer.build(AccountSwitchReactor.layer);
      yield* Deferred.await(done);
    }).pipe(
      Effect.scoped,
      Effect.provide(dependencies),
      Effect.withTracer(tracer),
      Effect.provideService(AccountTurnPlanner.AccountTurnPlannerSlot, { current: null }),
      Effect.provideService(CoordinatorThread, {
        read: Effect.succeed(input.coordinator === true ? threadId : null),
      }),
    );
    return dispatched;
  });

const compactCommand = {
  type: "message.dispatch",
  commandId: `server:switch-compact:${threadId}:${runId}`,
  messageId: `switch-compact:${threadId}:${runId}`,
  threadId,
  text: "/compact",
  attachments: [],
  createdBy: "agent",
  creationSource: "server",
  idleCompaction: "beforeAccountSwitch",
  dispatchMode: { type: "start_immediately" },
};

it.effect("does not compact on a forecast from the thread's earlier turns", () =>
  Effect.gen(function* () {
    const data = threadData({});
    // 12% left and 20 points an hour: a 30-minute turn reaches the 5% move point, the 10-minute
    // one the reactor's own read holds does not.
    const burning = {
      ...reading(mainKey, 88, 30),
      windows: [{ ...window("session", 88), pointsPerHour: 20 }, window("weekly", 30)],
    };
    const earlier = (ordinal: number) => ({
      ...run(RunId.make(`run:earlier:${ordinal}`), ordinal),
      startedAt: at(-90 * MINUTE),
      completedAt: at(-60 * MINUTE),
    });
    const dispatched = yield* runReactor({
      data,
      readings: [burning, reading(spareKey, 10, 10)],
      storedRuns: [earlier(1), earlier(2), data.completed],
    });
    assert.deepEqual(dispatched as ReadonlyArray<unknown>, []);
  }),
);

it.effect.each([
  {
    name: "compacts a 231k thread on Main at 2% left with a warm cache",
    spec: {},
    readings: mainAtKeep,
    compacts: true,
  },
  {
    name: "compacts a thread exactly at the compaction size",
    spec: { contextTokens: 200_000 },
    readings: mainAtKeep,
    compacts: true,
  },
  {
    name: "does not compact one token under the compaction size",
    spec: { contextTokens: 199_999 },
    readings: mainAtKeep,
    compacts: false,
  },
  {
    name: "does not compact an 84k thread",
    spec: { contextTokens: 84_000 },
    readings: mainAtKeep,
    compacts: false,
  },
  {
    name: "compacts over the compaction size the Switching rules set",
    spec: { contextTokens: 120_000 },
    readings: mainAtKeep,
    switching: { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, compactOverTokens: 100_000 },
    compacts: true,
  },
  {
    name: "does not compact when the cache has expired",
    spec: { cacheExpiresInMs: -MINUTE },
    readings: mainAtKeep,
    compacts: false,
  },
  {
    name: "does not compact when the cache expires this instant",
    spec: { cacheExpiresInMs: 0 },
    readings: mainAtKeep,
    compacts: false,
  },
  {
    name: "compacts a Codex thread, which reports no cache expiry, within the idle window of its last turn",
    spec: { cacheExpiresInMs: null, usageAgeMs: 59 * MINUTE },
    readings: mainAtKeep,
    compacts: true,
  },
  {
    name: "does not compact a Codex thread whose last turn is past the idle window",
    spec: { cacheExpiresInMs: null, usageAgeMs: 61 * MINUTE },
    readings: mainAtKeep,
    compacts: false,
  },
  {
    name: "does not compact a Claude thread whose provider reported no cache expiry",
    spec: { cacheExpiresInMs: null, driver: "claudeAgent" },
    readings: mainAtKeep,
    compacts: false,
  },
  {
    name: "compacts a Claude thread with a warm reported cache",
    spec: { driver: "claudeAgent" },
    readings: mainAtKeep,
    compacts: true,
  },
  {
    name: "does not compact a snoozed thread",
    spec: { thread: { snoozedUntil: at(MINUTE) } },
    readings: mainAtKeep,
    compacts: false,
  },
  {
    name: "compacts a thread whose snooze has ended",
    spec: { thread: { snoozedUntil: at(-MINUTE) } },
    readings: mainAtKeep,
    compacts: true,
  },
  {
    name: "does not compact a settled thread",
    spec: { thread: { settledAt: at() } },
    readings: mainAtKeep,
    compacts: false,
  },
  {
    name: "does not compact a thread settled by hand",
    spec: { thread: { settledOverride: "settled" } },
    readings: mainAtKeep,
    compacts: false,
  },
  {
    name: "does not compact an archived thread",
    spec: { thread: { archivedAt: at() } },
    readings: mainAtKeep,
    compacts: false,
  },
  {
    name: "does not compact a thread with a pending runtime request",
    spec: { runtimeRequests: [{ id: "request:1", status: "pending" }] },
    readings: mainAtKeep,
    compacts: false,
  },
  {
    name: "does not compact a thread with a pending merge-back",
    spec: {
      contextTransfers: [{ type: "merge_back", targetThreadId: threadId, status: "pending" }],
    },
    readings: mainAtKeep,
    compacts: false,
  },
  {
    name: "does not compact a subagent thread",
    spec: {
      thread: {
        lineage: {
          rootThreadId: otherRootId,
          parentThreadId: otherRootId,
          relationshipToParent: "subagent",
        },
      },
    },
    readings: mainAtKeep,
    compacts: false,
  },
  {
    name: "does not compact a side chat",
    spec: {
      thread: {
        lineage: {
          rootThreadId: threadId,
          parentThreadId: null,
          relationshipToParent: null,
          sideChat: true,
        },
      },
    },
    readings: mainAtKeep,
    compacts: false,
  },
  {
    name: "does not compact a workflow step",
    spec: {
      thread: {
        lineage: {
          rootThreadId: threadId,
          parentThreadId: null,
          relationshipToParent: null,
          workflowStep: true,
        },
      },
    },
    readings: mainAtKeep,
    compacts: false,
  },
  {
    name: "does not compact the coordinator thread",
    spec: {},
    coordinator: true,
    readings: mainAtKeep,
    compacts: false,
  },
  {
    name: "does not compact a thread with background work",
    spec: { backgroundTasks: [{ taskId: "task:1", kind: "command" }] },
    readings: mainAtKeep,
    compacts: false,
  },
  {
    name: "does not compact when the old account has no room left in a window",
    spec: {},
    readings: [reading(mainKey, 100, 30), reading(spareKey, 10, 10)],
    compacts: false,
  },
  {
    name: "does not compact through a confirmed limit after a healthy reading",
    spec: {},
    readings: [
      {
        ...reading(mainKey, 60, 30),
        confirmedLimits: [
          {
            accountKey: mainKey,
            windowId: null,
            modelIds: null,
            confirmedAt: at(-MINUTE),
            until: at(30 * MINUTE),
          },
        ],
      },
      reading(spareKey, 10, 10),
    ],
    compacts: false,
  },
  {
    name: "does not compact when the old account is limited",
    spec: {},
    readings: [reading(mainKey, 60, 30, at(30 * MINUTE)), reading(spareKey, 10, 10)],
    compacts: false,
  },
  {
    name: "does not compact when the old account has no reading",
    spec: {},
    readings: [reading(spareKey, 10, 10)],
    compacts: false,
  },
  {
    name: "does not compact a thread with a queued message",
    spec: { queued: true },
    readings: mainAtKeep,
    compacts: false,
  },
  {
    name: "does not compact when the next turn stays",
    spec: {},
    readings: [reading(mainKey, 50, 30), reading(spareKey, 10, 10)],
    compacts: false,
  },
  {
    name: "does not compact after a compaction",
    spec: { text: "/compact" },
    readings: mainAtKeep,
    compacts: false,
  },
  {
    name: "does not compact on a login that is signed in as another account",
    spec: {},
    readings: mainAtKeep,
    registry: registry("mismatch"),
    compacts: false,
  },
] satisfies ReadonlyArray<{
  name: string;
  spec: ThreadSpec;
  readings: ReadonlyArray<UsageAccountReading>;
  registry?: AccountRegistrySnapshot;
  switching?: AccountSwitchingSettings;
  coordinator?: boolean;
  compacts: boolean;
}>)("the reactor $name", ({ spec, readings, compacts, ...rest }) =>
  Effect.gen(function* () {
    const dispatched = yield* runReactor({
      data: threadData(spec),
      readings,
      ...("registry" in rest ? { registry: rest.registry } : {}),
      ...("switching" in rest ? { switching: rest.switching } : {}),
      ...("coordinator" in rest ? { coordinator: rest.coordinator } : {}),
    });
    assert.deepEqual(dispatched as ReadonlyArray<unknown>, compacts ? [compactCommand] : []);
  }),
);

const switchRunId = RunId.make("run:reactor:spare");
const switchId = "8a0c1d2e-3f40-4a5b-8c6d-7e8f9a0b1c2d";
const otherThreadId = ThreadId.make("thread:other");

const switchRecord = (settledAt: DateTime.Utc | null = null): AccountSwitchRecord => ({
  switchId,
  threadId,
  environmentId,
  runId: switchRunId,
  threadTitle: "Fix the flaky test",
  provider: "codex",
  poolKey,
  fromAccountKey: mainKey,
  toAccountKey: spareKey,
  fromInstanceId: mainInstance,
  toInstanceId: spareInstance,
  at: at(-10 * MINUTE),
  reason: "fiveHourLow",
  trigger: { windowKind: "session", leftPercent: 5, resetsAt: at(90 * MINUTE) },
  method: "nativeResume",
  contextTokens: 120_000,
  compactedFromTokens: null,
  savedMinutes: 100,
  firstTurnCacheWriteTokens: null,
  settledAt,
});

const switchItem = (settledAt: DateTime.Utc | null = null) => ({
  id: TurnItemId.make("item:account-switch"),
  threadId,
  runId: switchRunId,
  type: "account_switch",
  status: "completed",
  switch: switchRecord(settledAt),
});

// The first run on Spare ran from ten minutes ago until now.
const spareRun = (status: "completed" | "failed" = "completed") =>
  run(switchRunId, 2, { status, instanceId: spareInstance });

const settledThread = (settledAt: DateTime.Utc | null = null) =>
  threadData({ instanceId: spareInstance, turnItems: [switchItem(settledAt)] });

const settleCommand = (tokens: number | null) => ({
  type: "thread.account-switch.settle",
  commandId: `server:account-switch-settle:${switchId}`,
  threadId,
  switchId,
  firstTurnCacheWriteTokens: tokens,
  settledAt: at(),
});

const tokens = (split: Partial<UsageTokenSplit>): UsageTokenSplit => ({
  input: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  cacheRead: 0,
  output: 0,
  reasoning: 0,
  ...split,
});

const ledgerRecord = (
  requestId: string,
  offsetMs: number,
  fields: {
    readonly accountKey?: AccountKey;
    readonly threadId?: ThreadId;
    readonly tokens: UsageTokenSplit;
  },
): UsageLedgerStore.LedgerRecord => ({
  provider: "codex",
  requestId,
  at: at(offsetMs),
  model: "gpt-5.1-codex",
  sessionId: null,
  accountKey: fields.accountKey ?? spareKey,
  providerAccountHash: null,
  providerInstanceId: null,
  environmentId,
  origin: "transcript",
  source: "thread",
  projectId: null,
  threadId: fields.threadId ?? threadId,
  initiative: null,
  folder: null,
  tokens: fields.tokens,
  costUsd: 0,
  costSource: "modelPriced",
  rateModel: null,
  speed: "standard",
});

// 60k + 30k + 6k written on Spare in this thread during the run; the rest is outside it.
const spareRunRecords = [
  ledgerRecord("in-run-1", -9 * MINUTE, {
    tokens: tokens({ cacheWrite5m: 60_000, cacheWrite1h: 30_000 }),
  }),
  ledgerRecord("in-run-2", -5 * MINUTE, {
    tokens: tokens({ cacheWrite5m: 6_000, cacheRead: 80_000 }),
  }),
  ledgerRecord("main-account", -8 * MINUTE, {
    accountKey: mainKey,
    tokens: tokens({ cacheWrite5m: 50_000 }),
  }),
  ledgerRecord("other-thread", -7 * MINUTE, {
    threadId: otherThreadId,
    tokens: tokens({ cacheWrite5m: 70_000 }),
  }),
  ledgerRecord("before-start", -11 * MINUTE, { tokens: tokens({ cacheWrite5m: 20_000 }) }),
  ledgerRecord("at-end", 0, { tokens: tokens({ cacheWrite1h: 40_000 }) }),
];

const testEnv = ServerConfig.layerTest(process.cwd(), { prefix: "t3-switch-reactor-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

/** A real ledger on disk; the stub ingest pass writes `records` into it when asked. */
const withLedger = <A, E>(
  records: ReadonlyArray<UsageLedgerStore.LedgerRecord>,
  body: (
    ledger: Layer.Layer<UsageLedgerStore.UsageLedgerStore>,
    ingested: Effect.Effect<void>,
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const store = Context.get(
      yield* Layer.build(UsageLedgerStore.layer),
      UsageLedgerStore.UsageLedgerStore,
    );
    const ingested = store.insertRecords(records).pipe(Effect.orDie, Effect.asVoid);
    return yield* body(Layer.succeed(UsageLedgerStore.UsageLedgerStore, store), ingested);
  }).pipe(Effect.scoped, Effect.provide(testEnv));

it.effect.each(["completed", "failed"] as const)(
  "the settle fills 96k written on the new account when its first run %s",
  (status) =>
    withLedger(spareRunRecords, (ledger, ingested) =>
      Effect.gen(function* () {
        const dispatched = yield* runReactor({
          data: settledThread(),
          event: spareRun(status),
          readings: mainAtKeep,
          ledger,
          ingested,
        });
        assert.deepEqual(dispatched as ReadonlyArray<unknown>, [settleCommand(96_000)]);
      }),
    ),
);

it.effect("the settle records an unknown cost when the ledger has no record of the run", () =>
  withLedger([spareRunRecords[2]!, spareRunRecords[3]!], (ledger, ingested) =>
    Effect.gen(function* () {
      const dispatched = yield* runReactor({
        data: settledThread(),
        event: spareRun(),
        readings: mainAtKeep,
        ledger,
        ingested,
      });
      assert.deepEqual(dispatched as ReadonlyArray<unknown>, [settleCommand(null)]);
    }),
  ),
);

it.effect("the settle records an unknown cost when the ledger is unavailable", () =>
  Effect.gen(function* () {
    const dispatched = yield* runReactor({
      data: settledThread(),
      event: spareRun(),
      readings: mainAtKeep,
      ledger: Layer.mock(UsageLedgerStore.UsageLedgerStore)({
        query: () =>
          Effect.fail(new UsageLedgerStore.UsageLedgerUnavailableError({ reason: "openFailed" })),
      }),
    });
    assert.deepEqual(dispatched as ReadonlyArray<unknown>, [settleCommand(null)]);
  }),
);

it.effect("the settle leaves a switch that has already settled alone", () =>
  withLedger(spareRunRecords, (ledger, ingested) =>
    Effect.gen(function* () {
      const dispatched = yield* runReactor({
        data: settledThread(at(-MINUTE)),
        event: spareRun(),
        readings: mainAtKeep,
        ledger,
        ingested,
      });
      assert.deepEqual(dispatched, []);
    }),
  ),
);

it.effect.each([true, false])("records an uncontinued Codex limit with model scope=%s", (scoped) =>
  withLedger([], (ledger) =>
    Effect.gen(function* () {
      const until = at(60 * MINUTE);
      const modelIds = scoped ? ["gpt-5.1-codex"] : null;
      const resetAt = DateTime.formatIso(until);
      const data = threadData({
        turnItems: [{ type: "error", runId, failure: { class: "usage_limit", resetAt } }],
      });
      const providers = [
        {
          instanceId: mainInstance,
          usageLimits: {
            windows: [
              {
                id: "primary",
                resetsAt: resetAt,
                usedPercent: 100,
                modelIds: modelIds ?? undefined,
              },
            ],
          },
        },
      ] as unknown as ReadonlyArray<import("@t3tools/contracts/server").ServerProvider>;
      const commands = yield* runReactor({
        data,
        providers,
        event: run(runId, 1, { status: "failed" }),
        readings: [],
        ledger,
      });
      assert.deepEqual(commands, []);
      const store = yield* UsageLedgerStore.UsageLedgerStore;
      assert.deepEqual(yield* store.confirmedLimits(at()), [
        { accountKey: mainKey, windowId: "primary", modelIds, confirmedAt: at(), until },
      ]);
    }).pipe(Effect.provide(ledger)),
  ),
);
