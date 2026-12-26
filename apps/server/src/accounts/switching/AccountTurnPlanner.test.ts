import { afterEach, assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  AccountKey,
  AccountPoolKey,
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  EnvironmentId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type AccountRegistryEntry,
  type AccountRegistrySnapshot,
  type AccountSignIn,
  type AccountSwitchingSettings,
  type ModelSelection,
  type OrchestrationV2TurnItem,
  type ProviderInstanceEnvironment,
  type ServerSettings as ServerSettingsValue,
  type ThreadAccountMode,
  type UsageAccountReading,
  type UsageWindowForecast,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AccountSwitchingState from "./AccountSwitchingState.ts";
import * as AccountTurnPlanner from "./AccountTurnPlanner.ts";

const nativeSwitch = vi.hoisted(() => ({ codex: false, claude: false }));

vi.mock("@t3tools/shared/accountSwitching", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/shared/accountSwitching")>()),
  get CODEX_ACCOUNT_SWITCH_NATIVE() {
    return nativeSwitch.codex;
  },
  get CLAUDE_ACCOUNT_SWITCH_NATIVE() {
    return nativeSwitch.claude;
  },
}));

const environmentId = EnvironmentId.make("environment:devbox");
const poolKey = AccountPoolKey.make("codex:personal");
const otherPoolKey = AccountPoolKey.make("codex:org:work");
const mainKey = AccountKey.make("codex:main");
const spareKey = AccountKey.make("codex:spare");
const workKey = AccountKey.make("codex:work");
const plusKey = AccountKey.make("codex:plus");
const mainInstance = ProviderInstanceId.make("codex");
const spareInstance = ProviderInstanceId.make("codex_account_1");
const workInstance = ProviderInstanceId.make("codex_account_2");
const plusInstance = ProviderInstanceId.make("codex_account_3");
const unboundInstance = ProviderInstanceId.make("opencode");
const now = DateTime.makeUnsafe("2026-12-22T10:00:00.000Z");
const minutesFromNow = (minutes: number) =>
  DateTime.makeUnsafe(DateTime.toEpochMillis(now) + minutes * 60_000);
const sessionReset = DateTime.makeUnsafe("2026-12-22T11:30:30.000Z");
const weeklyReset = DateTime.makeUnsafe("2026-12-26T10:00:00.000Z");

const entry = (
  key: AccountKey,
  label: string | null,
  pool: "personal" | "work" = "personal",
): AccountRegistryEntry => ({
  key,
  provider: "codex",
  organizationId: pool === "personal" ? null : "work",
  planKind: pool === "personal" ? "individual" : "organization",
  plan: pool === "personal" ? "pro" : "team",
  scope: pool,
  label,
  icon: pool === "personal" ? "house" : "briefcase",
  color: "#9a5bd8",
  poolOverride: null,
  createdAt: now,
  updatedAt: now,
});

const signIn = (
  instanceId: ProviderInstanceId,
  accountKey: AccountKey,
  status: AccountSignIn["status"] = "signedIn",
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
  checkedAt: now,
});

const registry = (
  overrides: {
    readonly mainStatus?: AccountSignIn["status"];
    readonly spareStatus?: AccountSignIn["status"];
    readonly mainLabel?: string | null;
  } = {},
): AccountRegistrySnapshot => ({
  environmentId,
  machineScope: "any",
  accounts: [
    entry(mainKey, overrides.mainLabel === undefined ? "Main" : overrides.mainLabel),
    entry(spareKey, "Spare"),
    entry(workKey, "Work", "work"),
    // Registered in the pool but signed in on another machine only.
    entry(plusKey, "Plus"),
  ],
  pools: [
    {
      key: poolKey,
      provider: "codex",
      scope: "personal",
      organizationId: null,
      name: null,
      nameUpdatedAt: null,
      accountKeys: [mainKey, spareKey, plusKey],
    },
    {
      key: otherPoolKey,
      provider: "codex",
      scope: "work",
      organizationId: "work",
      name: null,
      nameUpdatedAt: null,
      accountKeys: [workKey],
    },
  ],
  signIns: [
    signIn(mainInstance, mainKey, overrides.mainStatus),
    signIn(spareInstance, spareKey, overrides.spareStatus),
    signIn(workInstance, workKey),
    signIn(plusInstance, plusKey, "signedOut"),
  ],
});

const window = (
  kind: "session" | "weekly",
  usedPercent: number,
  extra: Partial<UsageWindowForecast> = {},
): UsageWindowForecast => ({
  windowId: kind,
  kind,
  label: kind === "session" ? "5-hour" : "Weekly",
  usedPercent,
  resetsAt: kind === "session" ? sessionReset : weeklyReset,
  windowDurationMins: kind === "session" ? 300 : 10_080,
  observedAt: now,
  stale: false,
  pointsPerHour: null,
  pace: null,
  runsOutAt: null,
  unusedAtResetPercent: null,
  ...extra,
});

const reading = (
  accountKey: AccountKey,
  sessionUsed: number,
  weeklyUsed: number,
  extra: Partial<UsageAccountReading> = {},
): UsageAccountReading => ({
  accountKey,
  providerInstanceIds: [],
  windows: [window("session", sessionUsed), window("weekly", weeklyUsed)],
  limitedUntil: null,
  activeSessions: 0,
  lastReadingAt: now,
  ...extra,
});

/** What the store holds of the thread, which is more than a caller's command read passes in. */
interface StoredHistory {
  readonly runs: ReadonlyArray<{ readonly userMessageId: MessageId }>;
  readonly messages: ReadonlyArray<{ readonly id: MessageId }>;
}

const layerHistory = (
  history: StoredHistory | ProjectionStore.ProjectionStoreV2Error = { runs: [], messages: [] },
) =>
  Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getThreadRecords: ((
      requested: ThreadId,
      fields: ReadonlyArray<string>,
      filter?: { readonly messageIds?: ReadonlyArray<MessageId> },
    ) => {
      if (requested !== threadId) return Effect.die(`Unexpected thread ${requested}`);
      if ("_tag" in history) return Effect.fail(history);
      if (fields.join() === "runs" && filter === undefined) {
        return Effect.succeed({ runs: history.runs });
      }
      const ids = filter?.messageIds;
      if (fields.join() === "messages" && ids !== undefined && Object.keys(filter!).length === 1) {
        return Effect.succeed({
          messages: history.messages.filter((message) => ids.includes(message.id)),
        });
      }
      return Effect.die(`Unexpected read of ${fields.join()}`);
    }) as never,
  });

const layerFor = (input: {
  readonly registry?: AccountRegistrySnapshot;
  readonly readings: ReadonlyArray<UsageAccountReading>;
  readonly settings?: AccountSwitchingSettings;
  readonly history?: StoredHistory | ProjectionStore.ProjectionStoreV2Error;
  readonly instances?: ServerSettingsValue["providerInstances"];
}) =>
  AccountTurnPlanner.layer.pipe(
    Layer.provide(layerHistory(input.history)),
    Layer.provide(ServerSettings.layerTest({ providerInstances: input.instances ?? {} })),
    Layer.provide(
      Layer.succeed(AccountSwitchingState.AccountSwitchingState, {
        snapshot: Effect.succeed({
          registry: input.registry ?? registry(),
          readings: input.readings,
          settings: input.settings ?? DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
          readAt: now,
        }),
        refresh: () => Effect.die("The planner never asks the state to refresh."),
      }),
    ),
    Layer.provide(SecureRandom.layerWebCrypto),
  );

const atNow = TestClock.setTime(DateTime.toEpochMillis(now));
const withPlanner = <A, E>(
  layer: ReturnType<typeof layerFor>,
  body: (planner: AccountTurnPlanner.AccountTurnPlanner["Service"]) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    yield* atNow;
    return yield* body(yield* AccountTurnPlanner.AccountTurnPlanner);
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(AccountTurnPlanner.AccountTurnPlannerSlot, { current: null }),
  );

const selection = (instanceId: ProviderInstanceId): ModelSelection => ({
  instanceId,
  model: "gpt-5.1-codex",
  options: [{ id: "reasoningEffort", value: "high" }],
});

const noneDisabled = () => false;
const onlySpareDisabled = (instanceId: ProviderInstanceId) => instanceId === spareInstance;

// Main has used most of its week, Spare little of it.
const mainLowWeek = [reading(mainKey, 10, 80), reading(spareKey, 10, 10)];

it.effect.each([
  {
    name: "reassigns a default Main selection to Spare in an automatic pool",
    mode: undefined,
    settings: DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
    expected: spareInstance,
  },
  {
    name: "reassigns an explicitly automatic thread",
    mode: { _tag: "automatic" },
    settings: DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
    expected: spareInstance,
  },
  {
    name: "keeps the named instance with the kill switch off",
    mode: undefined,
    settings: { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, automatic: false },
    expected: mainInstance,
  },
  {
    name: "honours a pin to Main",
    mode: { _tag: "pinned", accountKey: mainKey },
    settings: DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
    expected: mainInstance,
  },
  {
    name: "honours a pin with the kill switch off",
    mode: { _tag: "pinned", accountKey: spareKey },
    settings: { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, automatic: false },
    expected: spareInstance,
  },
  {
    name: "keeps the named instance for a return at reset",
    mode: { _tag: "returnAtReset", accountKey: mainKey, at: minutesFromNow(30) },
    settings: DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
    expected: mainInstance,
  },
] satisfies ReadonlyArray<{
  name: string;
  mode: ThreadAccountMode | undefined;
  settings: AccountSwitchingSettings;
  expected: ProviderInstanceId;
}>)("thread creation $name", ({ mode, settings, expected }) =>
  withPlanner(layerFor({ readings: mainLowWeek, settings }), (planner) =>
    Effect.gen(function* () {
      const planned = yield* planner.planThreadCreate({
        isInstanceDisabled: noneDisabled,
        modelSelection: selection(mainInstance),
        accountMode: mode,
      });
      assert.deepEqual(planned, { modelSelection: selection(expected), accountMode: mode });
    }),
  ),
);

it.effect("a pick leaves the current planner's starting account unchanged", () =>
  withPlanner(layerFor({ readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      const modelSelection = selection(mainInstance);
      const accountChoice = { _tag: "picked", accountKey: mainKey } as const;
      yield* planner.checkCrossing!({
        modelSelection,
        choice: accountChoice,
        poolId: otherPoolKey,
        crossing: {
          target: { _tag: "pool", poolId: otherPoolKey },
          fromOwner: "personal",
          toOwner: "org:work",
        },
      });
      const planned = yield* planner.planThreadCreate({
        isInstanceDisabled: noneDisabled,
        modelSelection,
        accountMode: undefined,
        accountChoice,
      });
      assert.deepEqual(planned, {
        modelSelection: selection(spareInstance),
        accountMode: undefined,
      });
    }),
  ),
);

it.effect("thread creation leaves an instance with no registered account alone", () =>
  withPlanner(layerFor({ readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      const planned = yield* planner.planThreadCreate({
        isInstanceDisabled: noneDisabled,
        modelSelection: selection(unboundInstance),
        accountMode: undefined,
      });
      assert.deepEqual(planned, {
        modelSelection: selection(unboundInstance),
        accountMode: undefined,
      });
    }),
  ),
);

it.effect.each([
  {
    name: "moves off a mismatched login to another signed-in account",
    automatic: true,
    expected: spareInstance,
  },
  {
    name: "keeps a mismatched named instance with the kill switch off",
    automatic: false,
    expected: mainInstance,
  },
])("thread creation $name", ({ automatic, expected }) =>
  withPlanner(
    layerFor({
      registry: registry({ mainStatus: "mismatch" }),
      readings: mainLowWeek,
      settings: { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, automatic },
    }),
    (planner) =>
      Effect.gen(function* () {
        const planned = yield* planner.planThreadCreate({
          isInstanceDisabled: noneDisabled,
          modelSelection: selection(mainInstance),
          accountMode: undefined,
        });
        assert.deepEqual(planned.modelSelection, selection(expected));
      }),
  ),
);

it.effect("thread creation keeps the named instance when the project turned the other off", () =>
  withPlanner(layerFor({ readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      const planned = yield* planner.planThreadCreate({
        modelSelection: selection(mainInstance),
        accountMode: undefined,
        isInstanceDisabled: onlySpareDisabled,
      });
      assert.deepEqual(planned.modelSelection, selection(mainInstance));
    }),
  ),
);

it.effect("a pin to an account the project turned off is refused at creation and on a thread", () =>
  withPlanner(layerFor({ readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      const mode: ThreadAccountMode = { _tag: "pinned", accountKey: spareKey };
      const modelSelection = selection(mainInstance);
      const errors = [
        yield* Effect.flip(
          planner.planThreadCreate({
            modelSelection,
            accountMode: mode,
            isInstanceDisabled: onlySpareDisabled,
          }),
        ),
        yield* Effect.flip(
          planner.validateAccountMode({ modelSelection }, mode, onlySpareDisabled),
        ),
      ];
      for (const error of errors) {
        assert.strictEqual(error.reason, "disabledForProject");
        assert.strictEqual(
          error.message,
          "Spare is turned off for this project in Settings → Providers.",
        );
      }
    }),
  ),
);

it.effect.each([
  {
    name: "a mismatched login with no other signed-in account",
    registry: registry({ mainStatus: "mismatch", spareStatus: "signedOut" }),
    mode: undefined,
    reason: "signInMismatch",
    message: "Main is signed in as a different account on this machine.",
  },
  {
    name: "a pin to a mismatched login",
    registry: registry({ mainStatus: "mismatch" }),
    mode: { _tag: "pinned", accountKey: mainKey },
    reason: "signInMismatch",
    message: "Main is signed in as a different account on this machine.",
  },
  {
    name: "a pin to an account in another pool",
    registry: registry(),
    mode: { _tag: "pinned", accountKey: workKey },
    reason: "outsidePool",
    message: "Work is not in this thread's pool.",
  },
  {
    name: "a pin to an account signed in on another machine",
    registry: registry(),
    mode: { _tag: "pinned", accountKey: plusKey },
    reason: "notSignedInHere",
    message: "Plus is not signed in on this machine.",
  },
] satisfies ReadonlyArray<{
  name: string;
  registry: AccountRegistrySnapshot;
  mode: ThreadAccountMode | undefined;
  reason: AccountTurnPlanner.AccountSwitchRefusalReason;
  message: string;
}>)("thread creation refuses $name", ({ registry: snapshot, mode, reason, message }) =>
  withPlanner(layerFor({ registry: snapshot, readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        planner.planThreadCreate({
          isInstanceDisabled: noneDisabled,
          modelSelection: selection(mainInstance),
          accountMode: mode,
        }),
      );
      assert.strictEqual(error.reason, reason);
      assert.include(error.message, message);
    }),
  ),
);

const threadId = ThreadId.make("thread:planner");
const runId = RunId.make("run:planner:3");
const previousRunId = RunId.make("run:planner:2");
const limitedRunId = RunId.make("run:planner:1");
const providerThreadId = ProviderThreadId.make("provider-thread:planner");

interface RunSpec {
  readonly id: RunId;
  readonly status: "completed" | "failed" | "cancelled";
  readonly completedAt: DateTime.Utc;
  readonly startedAt?: DateTime.Utc | null;
  readonly userMessageId?: MessageId;
}

const turnThread = (input: {
  readonly mode?: ThreadAccountMode;
  readonly runs?: ReadonlyArray<RunSpec>;
  readonly turnItems?: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly messages?: ReadonlyArray<{
    readonly id: MessageId;
    readonly role?: "user";
    readonly text?: string;
    readonly idleCompaction?: string;
  }>;
}) =>
  ({
    thread: {
      id: threadId,
      title: "Fix the flaky test",
      activeProviderThreadId: providerThreadId,
      ...(input.mode === undefined ? {} : { accountMode: input.mode }),
    },
    runs: (input.runs ?? []).map((run) => ({
      userMessageId: MessageId.make(`message:${run.id}`),
      startedAt: run.completedAt,
      ...run,
    })),
    messages: input.messages ?? [],
    providerThreads: [{ id: providerThreadId, contextUsage: { usedTokens: 120_000 } }],
    providerTurns: [],
    turnItems: input.turnItems ?? [],
  }) as unknown as AccountTurnPlanner.TurnStartInput["thread"];

const turnRun = (
  extra: Partial<AccountTurnPlanner.TurnStartInput["run"]> = {},
): AccountTurnPlanner.TurnStartInput["run"] => ({
  id: runId,
  modelSelection: selection(mainInstance),
  message: { text: "Keep going" },
  ...extra,
});

const item = (
  type: "error" | "account_switch" | "compaction",
  run: RunId,
  fields: Record<string, unknown>,
) =>
  ({
    id: TurnItemId.make(`item:${type}:${run}`),
    threadId,
    runId: run,
    nodeId: null,
    providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
    type,
    ...fields,
  }) as unknown as OrchestrationV2TurnItem;

// 5% left on Main's 5-hour window is its move point; Spare has room.
const mainAtMovePoint = [reading(mainKey, 95, 30), reading(spareKey, 10, 10)];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterEach(() => {
  nativeSwitch.codex = false;
  nativeSwitch.claude = false;
});

it.effect.each([
  { name: "a summary handoff", native: false, method: "summaryHandoff" },
  { name: "a native resume once its probe passes", native: true, method: "nativeResume" },
] as const)(
  "turn start moves a Codex thread at 5% left to Spare with a filled switch record planned as $name",
  ({ native, method }) =>
    withPlanner(layerFor({ readings: mainAtMovePoint }), (planner) =>
      Effect.gen(function* () {
        nativeSwitch.codex = native;
        const decision = yield* planner.planTurnStart({
          isInstanceDisabled: noneDisabled,
          thread: turnThread({}),
          run: turnRun(),
        });
        if (decision._tag !== "move") return assert.fail(`expected a move, got ${decision._tag}`);
        assert.match(decision.record.switchId, UUID);
        assert.deepEqual(decision, {
          _tag: "move",
          modelSelection: selection(spareInstance),
          clearsMode: false,
          canStay: true,
          record: {
            switchId: decision.record.switchId,
            threadId,
            environmentId,
            runId,
            threadTitle: "Fix the flaky test",
            provider: "codex",
            poolKey,
            fromAccountKey: mainKey,
            toAccountKey: spareKey,
            fromInstanceId: mainInstance,
            toInstanceId: spareInstance,
            at: now,
            reason: "fiveHourLow",
            trigger: { windowKind: "session", leftPercent: 5, resetsAt: sessionReset },
            method,
            contextTokens: 120_000,
            compactedFromTokens: null,
            // 10:00 to 11:30:30 is 90 whole minutes.
            savedMinutes: 90,
            firstTurnCacheWriteTokens: null,
            settledAt: null,
          },
        });
      }),
    ),
);

const asClaude = (snapshot: AccountRegistrySnapshot): AccountRegistrySnapshot => ({
  ...snapshot,
  accounts: snapshot.accounts.map((account) => ({ ...account, provider: "claudeAgent" })),
  pools: snapshot.pools.map((pool) => ({
    ...pool,
    provider: "claudeAgent",
    key: AccountPoolKey.make(pool.key.replace("codex:", "claudeAgent:")),
  })),
});

const driverInstance = ProviderInstanceId.make("driver");
const spareDriverInstance = ProviderInstanceId.make("driver_account_1");
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const driverConfig = { launchArgs: "--disallowedTools Workflow", autoCompactWindow: "333000" };

// Main is signed in as a plain login and as the Driver preset; Spare as a plain login, then
// optionally as the same preset.
const presets = (spareHasPreset: boolean, environment: ProviderInstanceEnvironment = []) => {
  const base = asClaude(registry());
  return {
    registry: {
      ...base,
      signIns: [
        ...base.signIns,
        signIn(driverInstance, mainKey),
        ...(spareHasPreset ? [signIn(spareDriverInstance, spareKey)] : []),
      ],
    },
    instances: {
      [mainInstance]: { driver: claudeDriver, config: { homePath: "", launchArgs: "" } },
      [spareInstance]: { driver: claudeDriver, config: { homePath: "/homes/spare" } },
      [driverInstance]: {
        driver: claudeDriver,
        environment,
        config: { homePath: "", ...driverConfig },
      },
      [spareDriverInstance]: {
        driver: claudeDriver,
        config: { homePath: "/homes/spare", ...driverConfig },
      },
    },
  };
};
const spareLowWeek = [reading(mainKey, 10, 10), reading(spareKey, 10, 80)];

it.effect.each([
  {
    name: "stays on its preset when its own account is picked",
    spareHasPreset: true,
    readings: spareLowWeek,
    expected: driverInstance,
  },
  {
    name: "takes the picked account's instance of the same preset",
    spareHasPreset: true,
    readings: mainLowWeek,
    expected: spareDriverInstance,
  },
  {
    name: "carries its preset to an account with none like it",
    spareHasPreset: false,
    readings: mainLowWeek,
    expected: spareInstance,
    launchInstanceId: driverInstance,
  },
  {
    name: "stays when a login variable keeps its preset from being carried",
    spareHasPreset: false,
    environment: [{ name: "ANTHROPIC_API_KEY", value: "", sensitive: true, valueRedacted: true }],
    readings: mainLowWeek,
    expected: driverInstance,
  },
] satisfies ReadonlyArray<{
  name: string;
  spareHasPreset: boolean;
  environment?: ProviderInstanceEnvironment;
  readings: ReadonlyArray<UsageAccountReading>;
  expected: ProviderInstanceId;
  launchInstanceId?: ProviderInstanceId;
}>)(
  "a new thread on a preset $name",
  ({ spareHasPreset, environment, readings, expected, launchInstanceId }) =>
    withPlanner(layerFor({ ...presets(spareHasPreset, environment), readings }), (planner) =>
      Effect.gen(function* () {
        const planned = yield* planner.planThreadCreate({
          isInstanceDisabled: noneDisabled,
          modelSelection: selection(driverInstance),
          accountMode: undefined,
        });
        assert.deepEqual(planned.modelSelection, selection(expected));
        assert.strictEqual(planned.launchInstanceId, launchInstanceId);
      }),
    ),
);

// Plus is signed in through one instance, which launches like none of the others.
it.effect.each([
  {
    name: "remembers the preset it leaves",
    on: driverInstance,
    to: spareKey,
    expected: { instanceId: spareInstance, launchInstanceId: driverInstance },
  },
  {
    name: "remembers nothing when the destination launches alike",
    spareHasPreset: true,
    on: driverInstance,
    to: spareKey,
    expected: { instanceId: spareDriverInstance },
  },
  {
    name: "keeps the first preset when it moves again",
    on: spareInstance,
    remembered: driverInstance,
    to: plusKey,
    expected: { instanceId: plusInstance, launchInstanceId: driverInstance },
  },
  {
    name: "goes back to the preset's own instance",
    on: spareInstance,
    remembered: driverInstance,
    to: mainKey,
    expected: { instanceId: driverInstance },
  },
  {
    name: "remembers a hand-picked instance over the preset before it",
    on: spareInstance,
    remembered: driverInstance,
    picked: mainInstance,
    to: plusKey,
    expected: { instanceId: plusInstance, launchInstanceId: mainInstance },
  },
  {
    name: "remembers the settings in use once the preset was deleted",
    on: spareInstance,
    remembered: ProviderInstanceId.make("deleted"),
    to: plusKey,
    expected: { instanceId: plusInstance, launchInstanceId: spareInstance },
  },
] satisfies ReadonlyArray<{
  name: string;
  spareHasPreset?: boolean;
  on: ProviderInstanceId;
  remembered?: ProviderInstanceId;
  picked?: ProviderInstanceId;
  to: AccountKey;
  expected: { instanceId: ProviderInstanceId; launchInstanceId?: ProviderInstanceId };
}>)("an account move $name", ({ spareHasPreset = false, on, remembered, picked, to, expected }) => {
  const { registry: base, instances } = presets(spareHasPreset);
  const { thread, ...records } = turnThread({ mode: { _tag: "pinned", accountKey: to } });
  return withPlanner(
    layerFor({
      registry: {
        ...base,
        signIns: base.signIns.map((entry) =>
          entry.instanceId === plusInstance ? signIn(plusInstance, plusKey) : entry,
        ),
      },
      instances: {
        ...instances,
        [plusInstance]: {
          driver: claudeDriver,
          config: { homePath: "/homes/plus", launchArgs: "--verbose" },
        },
      },
      readings: [mainKey, spareKey, plusKey].map((key) => reading(key, 10, 10)),
    }),
    (planner) =>
      Effect.gen(function* () {
        const decision = yield* planner.planTurnStart({
          isInstanceDisabled: noneDisabled,
          thread: {
            ...records,
            thread: { ...thread, providerInstanceId: on, launchInstanceId: remembered },
          },
          run: turnRun({ modelSelection: selection(picked ?? on) }),
        });
        if (decision._tag !== "move") return assert.fail(`expected a move, got ${decision._tag}`);
        assert.strictEqual(decision.modelSelection.instanceId, expected.instanceId);
        assert.strictEqual(decision.launchInstanceId, expected.launchInstanceId);
      }),
  );
});

it.effect.each([
  { name: "the same preset", spareHasPreset: true, expected: spareDriverInstance },
  {
    name: "a plain login when that is all there is",
    spareHasPreset: false,
    expected: spareInstance,
  },
])("a running preset thread at 5% left moves to $name", ({ spareHasPreset, expected }) =>
  withPlanner(layerFor({ ...presets(spareHasPreset), readings: mainAtMovePoint }), (planner) =>
    Effect.gen(function* () {
      const decision = yield* planner.planTurnStart({
        isInstanceDisabled: noneDisabled,
        thread: turnThread({}),
        run: turnRun({ modelSelection: selection(driverInstance) }),
      });
      if (decision._tag !== "move") return assert.fail(`expected a move, got ${decision._tag}`);
      assert.deepEqual(decision.modelSelection, selection(expected));
    }),
  ),
);

it.effect.each([
  { name: "a summary handoff", native: false, method: "summaryHandoff" },
  { name: "a native resume once its probe passes", native: true, method: "nativeResume" },
] as const)("a Claude move at 5% left is planned as $name", ({ native, method }) =>
  withPlanner(layerFor({ registry: asClaude(registry()), readings: mainAtMovePoint }), (planner) =>
    Effect.gen(function* () {
      nativeSwitch.claude = native;
      const decision = yield* planner.planTurnStart({
        isInstanceDisabled: noneDisabled,
        thread: turnThread({ mode: { _tag: "pinned", accountKey: spareKey } }),
        run: turnRun(),
      });
      if (decision._tag !== "move") return assert.fail(`expected a move, got ${decision._tag}`);
      assert.strictEqual(decision.record.provider, "claudeAgent");
      assert.strictEqual(decision.record.method, method);
    }),
  ),
);

it.effect.each([
  { name: "moves at 5% left with no pin", mode: undefined, expected: "move" },
  { name: "stays on its pin", mode: { _tag: "pinned", accountKey: mainKey }, expected: "stay" },
  { name: "moves to its pin", mode: { _tag: "pinned", accountKey: spareKey }, expected: "move" },
] satisfies ReadonlyArray<{
  name: string;
  mode: ThreadAccountMode | undefined;
  expected: "stay" | "move";
}>)("turn start for a Claude thread $name", ({ mode, expected }) =>
  withPlanner(layerFor({ registry: asClaude(registry()), readings: mainAtMovePoint }), (planner) =>
    Effect.gen(function* () {
      const decision = yield* planner.planTurnStart({
        isInstanceDisabled: noneDisabled,
        thread: turnThread(mode === undefined ? {} : { mode }),
        run: turnRun(),
      });
      assert.strictEqual(decision._tag, expected);
    }),
  ),
);

it.effect.each([
  { name: "picks Spare with no pin", mode: undefined, expected: spareInstance },
  {
    name: "honours a pin to Main",
    mode: { _tag: "pinned", accountKey: mainKey },
    expected: mainInstance,
  },
] satisfies ReadonlyArray<{
  name: string;
  mode: ThreadAccountMode | undefined;
  expected: ProviderInstanceId;
}>)("thread creation for a Claude account $name", ({ mode, expected }) =>
  withPlanner(layerFor({ registry: asClaude(registry()), readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      const planned = yield* planner.planThreadCreate({
        isInstanceDisabled: noneDisabled,
        modelSelection: selection(mainInstance),
        accountMode: mode,
      });
      assert.deepEqual(planned.modelSelection, selection(expected));
    }),
  ),
);

it.effect.each([
  { name: "stays at 5% left", mainStatus: "signedIn", expected: "stay" },
  { name: "refuses a mismatched login", mainStatus: "mismatch", expected: "refuse" },
] as const)("turn start $name when the project turned Spare off", ({ mainStatus, expected }) =>
  withPlanner(
    layerFor({ registry: registry({ mainStatus }), readings: mainAtMovePoint }),
    (planner) =>
      Effect.gen(function* () {
        const decision = yield* planner.planTurnStart({
          thread: turnThread({}),
          run: turnRun(),
          isInstanceDisabled: onlySpareDisabled,
        });
        assert.strictEqual(decision._tag, expected);
      }),
  ),
);

it.effect.each([
  { name: "a pin to Spare", mode: { _tag: "pinned", accountKey: spareKey } },
  { name: "a mismatched login", mainStatus: "mismatch" },
  { name: "a limited account", limitedUntil: weeklyReset },
  { name: "a 5-hour window with nothing left", sessionUsed: 100 },
  {
    name: "a due return off a limited account",
    mode: { _tag: "returnAtReset", accountKey: spareKey, at: minutesFromNow(-1) },
    limitedUntil: weeklyReset,
  },
] satisfies ReadonlyArray<{
  name: string;
  mode?: ThreadAccountMode;
  mainStatus?: AccountSignIn["status"];
  limitedUntil?: DateTime.Utc;
  sessionUsed?: number;
}>)(
  "turn start cannot stay instead of moving for $name",
  ({ mode, mainStatus, limitedUntil, sessionUsed = 50 }) =>
    withPlanner(
      layerFor({
        registry: registry(mainStatus === undefined ? {} : { mainStatus }),
        readings: [
          reading(mainKey, sessionUsed, 30, limitedUntil === undefined ? {} : { limitedUntil }),
          reading(spareKey, 10, 10),
        ],
      }),
      (planner) =>
        Effect.gen(function* () {
          const decision = yield* planner.planTurnStart({
            thread: turnThread(mode === undefined ? {} : { mode }),
            run: turnRun(),
            isInstanceDisabled: noneDisabled,
          });
          if (decision._tag !== "move") return assert.fail(`expected a move, got ${decision._tag}`);
          assert.isFalse(decision.canStay);
        }),
    ),
);

it.effect("turn start takes the moved context from the compaction just before the move", () =>
  withPlanner(layerFor({ readings: mainAtMovePoint }), (planner) =>
    Effect.gen(function* () {
      const compactionMessageId = MessageId.make(`message:${previousRunId}`);
      const decision = yield* planner.planTurnStart({
        isInstanceDisabled: noneDisabled,
        thread: turnThread({
          runs: [{ id: previousRunId, status: "completed", completedAt: minutesFromNow(-1) }],
          messages: [{ id: compactionMessageId, idleCompaction: "beforeAccountSwitch" }],
          turnItems: [
            item("compaction", previousRunId, {
              driver: "codex",
              beforeTokenCount: 250_000,
              afterTokenCount: 40_000,
            }),
          ],
        }),
        run: turnRun(),
      });
      if (decision._tag !== "move") return assert.fail(`expected a move, got ${decision._tag}`);
      assert.strictEqual(decision.record.contextTokens, 40_000);
      assert.strictEqual(decision.record.compactedFromTokens, 250_000);
    }),
  ),
);

it.effect("turn start ignores a compaction that was not made for the move", () =>
  withPlanner(layerFor({ readings: mainAtMovePoint }), (planner) =>
    Effect.gen(function* () {
      const decision = yield* planner.planTurnStart({
        isInstanceDisabled: noneDisabled,
        thread: turnThread({
          runs: [{ id: previousRunId, status: "completed", completedAt: minutesFromNow(-1) }],
          messages: [
            {
              id: MessageId.make(`message:${previousRunId}`),
              idleCompaction: "beforeCacheExpires",
            },
          ],
          turnItems: [
            item("compaction", previousRunId, {
              driver: "codex",
              beforeTokenCount: 250_000,
              afterTokenCount: 40_000,
            }),
          ],
        }),
        run: turnRun(),
      });
      if (decision._tag !== "move") return assert.fail(`expected a move, got ${decision._tag}`);
      assert.strictEqual(decision.record.contextTokens, 120_000);
      assert.isNull(decision.record.compactedFromTokens);
    }),
  ),
);

it.effect.each([
  { name: "pinned to Main", mode: { _tag: "pinned", accountKey: mainKey }, text: "Keep going" },
  { name: "a compaction run", mode: undefined, text: "/compact" },
] satisfies ReadonlyArray<{ name: string; mode: ThreadAccountMode | undefined; text: string }>)(
  "turn start stays at 5% left for $name",
  ({ mode, text }) =>
    withPlanner(layerFor({ readings: mainAtMovePoint }), (planner) =>
      Effect.gen(function* () {
        const decision = yield* planner.planTurnStart({
          isInstanceDisabled: noneDisabled,
          thread: turnThread(mode === undefined ? {} : { mode }),
          run: turnRun({ message: { text } }),
        });
        assert.deepEqual(decision, { _tag: "stay" });
      }),
    ),
);

it.effect("turn start keeps buffered provider output on the account that holds it", () =>
  withPlanner(layerFor({ readings: mainAtMovePoint }), (planner) =>
    Effect.gen(function* () {
      const decision = yield* planner.planTurnStart({
        isInstanceDisabled: noneDisabled,
        thread: turnThread({}),
        run: turnRun({
          message: {
            text: "The command finished",
            createdBy: "agent",
            creationSource: "provider",
            notification: {
              source: { kind: "background_task" },
              outcome: "updated",
              summary: "Finished",
            },
          },
        }),
      });
      assert.deepEqual(decision, { _tag: "stay" });
    }),
  ),
);

it.effect("turn start stays with the kill switch off", () =>
  withPlanner(
    layerFor({
      readings: mainAtMovePoint,
      settings: { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, automatic: false },
    }),
    (planner) =>
      Effect.gen(function* () {
        const decision = yield* planner.planTurnStart({
          isInstanceDisabled: noneDisabled,
          thread: turnThread({}),
          run: turnRun(),
        });
        assert.deepEqual(decision, { _tag: "stay" });
      }),
  ),
);

it.effect("turn start refuses a pinned mismatched login, naming the account", () =>
  withPlanner(
    layerFor({ registry: registry({ mainStatus: "mismatch" }), readings: mainAtMovePoint }),
    (planner) =>
      Effect.gen(function* () {
        const decision = yield* planner.planTurnStart({
          isInstanceDisabled: noneDisabled,
          thread: turnThread({ mode: { _tag: "pinned", accountKey: mainKey } }),
          run: turnRun(),
        });
        if (decision._tag !== "refuse")
          return assert.fail(`expected a refusal, got ${decision._tag}`);
        assert.strictEqual(decision.error.reason, "signInMismatch");
        assert.strictEqual(
          decision.error.message,
          "Main is signed in as a different account on this machine. Sign in to Main again in Settings → Accounts.",
        );
      }),
  ),
);

it.effect("a refusal names an unlabelled account by its provider", () =>
  withPlanner(
    layerFor({
      registry: registry({ mainStatus: "mismatch", mainLabel: null }),
      readings: mainAtMovePoint,
    }),
    (planner) =>
      Effect.gen(function* () {
        const decision = yield* planner.planTurnStart({
          isInstanceDisabled: noneDisabled,
          thread: turnThread({ mode: { _tag: "pinned", accountKey: mainKey } }),
          run: turnRun(),
        });
        if (decision._tag !== "refuse")
          return assert.fail(`expected a refusal, got ${decision._tag}`);
        assert.include(decision.error.message, "this Codex account is signed in");
      }),
  ),
);

it.effect("turn start moves an automatic thread off a mismatched login", () =>
  withPlanner(
    layerFor({ registry: registry({ mainStatus: "mismatch" }), readings: mainLowWeek }),
    (planner) =>
      Effect.gen(function* () {
        const decision = yield* planner.planTurnStart({
          isInstanceDisabled: noneDisabled,
          thread: turnThread({}),
          run: turnRun(),
        });
        if (decision._tag !== "move") return assert.fail(`expected a move, got ${decision._tag}`);
        assert.strictEqual(decision.record.reason, "signInLost");
        assert.deepEqual(decision.modelSelection, selection(spareInstance));
      }),
  ),
);

it.effect("turn start returns at reset and clears the mode", () =>
  withPlanner(layerFor({ readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      const decision = yield* planner.planTurnStart({
        isInstanceDisabled: noneDisabled,
        thread: turnThread({
          mode: { _tag: "returnAtReset", accountKey: mainKey, at: minutesFromNow(-1) },
        }),
        run: turnRun({ modelSelection: selection(spareInstance) }),
      });
      if (decision._tag !== "move") return assert.fail(`expected a move, got ${decision._tag}`);
      assert.strictEqual(decision.record.reason, "returnAtReset");
      assert.isTrue(decision.clearsMode);
      assert.isNull(decision.record.trigger);
      assert.isNull(decision.record.savedMinutes);
      assert.deepEqual(decision.modelSelection, selection(mainInstance));
    }),
  ),
);

// 8% left on the 5-hour window: above its move point, below the idle one.
const mainIdleLow = [reading(mainKey, 92, 30), reading(spareKey, 10, 10)];

it.effect.each([
  { name: "moves after an hour idle", endedMinutesAgo: 61, expected: "move" },
  { name: "stays when the last run ended recently", endedMinutesAgo: 10, expected: "stay" },
] as const)("turn start $name since the latest run ended", ({ endedMinutesAgo, expected }) =>
  withPlanner(layerFor({ readings: mainIdleLow }), (planner) =>
    Effect.gen(function* () {
      const decision = yield* planner.planTurnStart({
        isInstanceDisabled: noneDisabled,
        thread: turnThread({
          runs: [
            { id: limitedRunId, status: "completed", completedAt: minutesFromNow(-300) },
            {
              id: previousRunId,
              status: "completed",
              completedAt: minutesFromNow(-endedMinutesAgo),
            },
          ],
        }),
        run: turnRun(),
      });
      assert.strictEqual(decision._tag, expected);
      if (decision._tag === "move") assert.strictEqual(decision.record.reason, "idleLow");
    }),
  ),
);

it.effect(
  "turn start counts idle time from the last run that started, not a cancelled queued one",
  () =>
    withPlanner(layerFor({ readings: mainIdleLow }), (planner) =>
      Effect.gen(function* () {
        const decision = yield* planner.planTurnStart({
          isInstanceDisabled: noneDisabled,
          thread: turnThread({
            runs: [
              { id: previousRunId, status: "completed", completedAt: minutesFromNow(-120) },
              {
                id: limitedRunId,
                status: "cancelled",
                startedAt: null,
                completedAt: minutesFromNow(-1),
              },
            ],
          }),
          run: turnRun(),
        });
        if (decision._tag !== "move") return assert.fail(`expected a move, got ${decision._tag}`);
        assert.strictEqual(decision.record.reason, "idleLow");
      }),
    ),
);

it.effect(
  "turn start reads the compaction of the last run that started after a cancelled queued one",
  () =>
    withPlanner(layerFor({ readings: mainAtMovePoint }), (planner) =>
      Effect.gen(function* () {
        const decision = yield* planner.planTurnStart({
          isInstanceDisabled: noneDisabled,
          thread: turnThread({
            runs: [
              { id: previousRunId, status: "completed", completedAt: minutesFromNow(-2) },
              {
                id: limitedRunId,
                status: "cancelled",
                startedAt: null,
                completedAt: minutesFromNow(-1),
              },
            ],
            messages: [
              {
                id: MessageId.make(`message:${previousRunId}`),
                idleCompaction: "beforeAccountSwitch",
              },
            ],
            turnItems: [
              item("compaction", previousRunId, {
                driver: "codex",
                beforeTokenCount: 250_000,
                afterTokenCount: 40_000,
              }),
            ],
          }),
          run: turnRun(),
        });
        if (decision._tag !== "move") return assert.fail(`expected a move, got ${decision._tag}`);
        assert.strictEqual(decision.record.contextTokens, 40_000);
        assert.strictEqual(decision.record.compactedFromTokens, 250_000);
      }),
    ),
);

// Main has room on both windows, so only a mid-turn limit moves it.
const mainWithRoom = [reading(mainKey, 50, 30), reading(spareKey, 10, 10)];
const limitedRun: RunSpec = { id: limitedRunId, status: "failed", completedAt: minutesFromNow(-1) };
const usageLimitError = item("error", limitedRunId, {
  failure: { class: "usage_limit", message: "Usage limit reached", code: null, retryable: null },
});

it.effect.each([
  {
    name: "moves a continuation of a run that hit its usage limit",
    turnItems: [usageLimitError],
    expected: "move",
  },
  {
    name: "stays for a continuation of a run that was itself a move after a limit",
    turnItems: [
      usageLimitError,
      item("account_switch", limitedRunId, {
        switch: { runId: limitedRunId, reason: "limited" },
      }),
    ],
    expected: "stay",
  },
  {
    name: "moves when the limited run had moved for another reason",
    turnItems: [
      usageLimitError,
      item("account_switch", limitedRunId, {
        switch: { runId: limitedRunId, reason: "fiveHourLow" },
      }),
    ],
    expected: "move",
  },
  {
    name: "stays when the continued run failed for another reason",
    turnItems: [
      item("error", limitedRunId, {
        failure: { class: "provider_error", message: "Failed", code: null, retryable: null },
      }),
    ],
    expected: "stay",
  },
] as const)("turn start $name", ({ turnItems, expected }) =>
  withPlanner(layerFor({ readings: mainWithRoom }), (planner) =>
    Effect.gen(function* () {
      const decision = yield* planner.planTurnStart({
        isInstanceDisabled: noneDisabled,
        thread: turnThread({ runs: [limitedRun], turnItems }),
        run: turnRun({ usageLimitContinuationOfRunId: limitedRunId }),
      });
      assert.strictEqual(decision._tag, expected);
      if (decision._tag === "move") assert.strictEqual(decision.record.reason, "limited");
    }),
  ),
);

// 12% left on Main's 5-hour window, burning 20 points an hour: it reaches the 5% move point
// within any turn of 21 minutes or more.
const mainBurning = [
  reading(mainKey, 88, 30, {
    windows: [window("session", 88, { pointsPerHour: 20 }), window("weekly", 30)],
  }),
  reading(spareKey, 10, 10),
];

// Turns end 70 minutes apart, the first entry longest ago.
const turns = (
  ...specs: ReadonlyArray<{
    readonly minutes: number | null;
    readonly status?: RunSpec["status"];
    readonly compaction?: boolean;
  }>
) => {
  const built = specs.map(({ minutes, status = "completed", compaction = false }, index) => {
    const id = RunId.make(`run:turn:${index}`);
    const endedMinutesAgo = (specs.length - index) * 70;
    return {
      run: {
        id,
        status,
        completedAt: minutesFromNow(-endedMinutesAgo),
        startedAt: minutes === null ? null : minutesFromNow(-endedMinutesAgo - minutes),
      },
      message: {
        id: MessageId.make(`message:${id}`),
        role: "user" as const,
        text: compaction ? "/compact" : "Keep going",
      },
    };
  });
  return { runs: built.map(({ run }) => run), messages: built.map(({ message }) => message) };
};

type History = Pick<ReturnType<typeof turns>, "messages"> & {
  readonly runs: ReadonlyArray<RunSpec>;
};

// A command read passes in no more than the latest run; the rest is only in the store.
const planWithHistory = (input: {
  readonly history: History;
  readonly readings?: ReadonlyArray<UsageAccountReading>;
  readonly settings?: AccountSwitchingSettings;
  readonly storeError?: ProjectionStore.ProjectionStoreV2Error;
}) => {
  const { history, readings = mainBurning, settings } = input;
  const stored = turnThread(history);
  return withPlanner(
    layerFor({
      readings,
      history: input.storeError ?? stored,
      ...(settings === undefined ? {} : { settings }),
    }),
    (planner) =>
      planner.planTurnStart({
        isInstanceDisabled: noneDisabled,
        thread: turnThread({ runs: history.runs.slice(-1), messages: history.messages.slice(-1) }),
        run: turnRun(),
      }),
  );
};

const typicalTurns = turns({ minutes: 20 }, { minutes: 30 }, { minutes: 25 });

it.effect("turn start moves a thread early when its typical turn would run the account low", () =>
  Effect.gen(function* () {
    const decision = yield* planWithHistory({ history: typicalTurns });
    if (decision._tag !== "move") return assert.fail(`expected a move, got ${decision._tag}`);
    assert.deepEqual(decision.modelSelection, selection(spareInstance));
    assert.strictEqual(decision.record.reason, "forecastLow");
    assert.deepEqual(decision.record.trigger, {
      windowKind: "session",
      leftPercent: 12,
      resetsAt: sessionReset,
    });
  }),
);

it.effect.each([
  {
    name: "stays with forecast moves off",
    history: typicalTurns,
    settings: { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, moveOnForecast: false },
    expected: "stay",
  },
  { name: "stays on a first turn", history: turns(), expected: "stay" },
  {
    name: "does not count the run being started",
    history: {
      runs: [
        {
          id: runId,
          status: "completed" as const,
          startedAt: minutesFromNow(-40),
          completedAt: minutesFromNow(-10),
        },
      ],
      messages: [],
    },
    expected: "stay",
  },
  {
    name: "leaves compaction runs out of the typical turn",
    history: turns(
      { minutes: 10 },
      { minutes: 60, compaction: true },
      { minutes: 60, compaction: true },
    ),
    expected: "stay",
  },
  {
    // The last five have a median of 30 minutes; the two among the newest five runs, 10.
    name: "looks past compaction runs for its five turns",
    history: turns(
      { minutes: 30 },
      { minutes: 30 },
      { minutes: 30 },
      { minutes: 10 },
      { minutes: 10 },
      { minutes: 60, compaction: true },
      { minutes: 60, compaction: true },
      { minutes: 60, compaction: true },
    ),
    expected: "move",
  },
  {
    name: "leaves failed and cancelled runs out of the typical turn",
    history: turns(
      { minutes: 10 },
      { minutes: 60, status: "failed" },
      { minutes: 60, status: "cancelled" },
    ),
    expected: "stay",
  },
  {
    name: "leaves a completed run that never started out of the typical turn",
    history: turns({ minutes: 30 }, { minutes: null }, { minutes: null }),
    expected: "move",
  },
  {
    // The last five have a median of 10 minutes; all six, or the first five, do not. Listed
    // newest first because a reordered queue ends runs out of list order.
    name: "takes the last five turns by the time they ended",
    history: (() => {
      const history = turns(
        { minutes: 60 },
        { minutes: 60 },
        { minutes: 60 },
        { minutes: 10 },
        { minutes: 10 },
        { minutes: 10 },
      );
      return { ...history, runs: history.runs.toReversed() };
    })(),
    expected: "stay",
  },
] satisfies ReadonlyArray<{
  name: string;
  history: History;
  settings?: AccountSwitchingSettings;
  expected: "stay" | "move";
}>)("turn start $name", ({ history, settings, expected }) =>
  Effect.gen(function* () {
    const decision = yield* planWithHistory({
      history,
      ...(settings === undefined ? {} : { settings }),
    });
    assert.strictEqual(decision._tag, expected);
  }),
);

it.effect.each([
  new ProjectionStore.ProjectionStoreReadError({ threadId }),
  new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }),
])("turn start still decides, without a forecast, on $_tag", (storeError) =>
  Effect.gen(function* () {
    const forecast = yield* planWithHistory({ history: typicalTurns, storeError });
    assert.strictEqual(forecast._tag, "stay");
    const low = yield* planWithHistory({
      history: typicalTurns,
      storeError,
      readings: mainAtMovePoint,
    });
    assert.strictEqual(low._tag === "move" ? low.record.reason : low._tag, "fiveHourLow");
  }),
);

it.effect("turn start stays on an instance with no registered account", () =>
  withPlanner(layerFor({ readings: mainAtMovePoint }), (planner) =>
    Effect.gen(function* () {
      const decision = yield* planner.planTurnStart({
        isInstanceDisabled: noneDisabled,
        thread: turnThread({}),
        run: turnRun({ modelSelection: selection(unboundInstance) }),
      });
      assert.deepEqual(decision, { _tag: "stay" });
    }),
  ),
);

it.effect.each([
  {
    name: "a pin to Spare",
    instance: mainInstance,
    mode: { _tag: "pinned", accountKey: spareKey },
  },
  { name: "automatic", instance: mainInstance, mode: { _tag: "automatic" } },
  {
    name: "a return to Main",
    instance: spareInstance,
    mode: { _tag: "returnAtReset", accountKey: mainKey, at: minutesFromNow(30) },
  },
] satisfies ReadonlyArray<{ name: string; instance: ProviderInstanceId; mode: ThreadAccountMode }>)(
  "accepts $name",
  ({ instance, mode }) =>
    withPlanner(layerFor({ readings: mainLowWeek }), (planner) =>
      planner.validateAccountMode({ modelSelection: selection(instance) }, mode, noneDisabled),
    ),
);

it.effect.each([
  {
    name: "a pin outside the thread's pool",
    instance: mainInstance,
    mode: { _tag: "pinned", accountKey: workKey },
    reason: "outsidePool",
  },
  {
    name: "a return to an account not signed in here",
    instance: mainInstance,
    mode: { _tag: "returnAtReset", accountKey: plusKey, at: minutesFromNow(30) },
    reason: "notSignedInHere",
  },
  {
    name: "a pin to an unknown account",
    instance: mainInstance,
    mode: { _tag: "pinned", accountKey: AccountKey.make("codex:unknown") },
    reason: "outsidePool",
  },
  {
    name: "any mode on an unbound thread",
    instance: unboundInstance,
    mode: { _tag: "automatic" },
    reason: "unboundThread",
  },
] satisfies ReadonlyArray<{
  name: string;
  instance: ProviderInstanceId;
  mode: ThreadAccountMode;
  reason: AccountTurnPlanner.AccountSwitchRefusalReason;
}>)("refuses $name", ({ instance, mode, reason }) =>
  withPlanner(layerFor({ readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        planner.validateAccountMode({ modelSelection: selection(instance) }, mode, noneDisabled),
      );
      assert.strictEqual(error.reason, reason);
    }),
  ),
);

it.effect("fills the slot while the layer lives and restores it after", () =>
  Effect.gen(function* () {
    const slot: { current: AccountTurnPlanner.AccountTurnPlanner["Service"] | null } = {
      current: null,
    };
    const scope = yield* Scope.make();
    const context = yield* Layer.buildWithScope(layerFor({ readings: [] }), scope).pipe(
      Effect.provideService(AccountTurnPlanner.AccountTurnPlannerSlot, slot),
    );
    const planner = Context.get(context, AccountTurnPlanner.AccountTurnPlanner);
    assert.strictEqual(slot.current, planner);
    yield* Scope.close(scope, Exit.void);
    assert.isNull(slot.current);
  }),
);
