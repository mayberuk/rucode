import { afterEach, assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import type { AccountPoolBook } from "@t3tools/contracts/accountPools";
import {
  threadAccountChoice,
  type ThreadAccountChoice,
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  type AccountSwitchingSettings,
  type ThreadAccountMode,
} from "@t3tools/contracts/accountSwitching";
import {
  AccountKey,
  AccountPoolKey,
  type AccountRegistryEntry,
  type AccountRegistrySnapshot,
  type AccountSignIn,
} from "@t3tools/contracts/accounts";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceEnvironment,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import type { UsageAccountReading, UsageWindowForecast } from "@t3tools/contracts/usageLedger";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ClaudePoolMemory from "../pools/ClaudePoolMemory.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as UsageLimitRecoveryWorker from "../../orchestration-v2/UsageLimitRecoveryWorker.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as UsageLedgerStore from "../../usage/ledger/UsageLedgerStore.ts";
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

const stamp = { at: 0, by: environmentId };
const existence = { removed: false, stamp };
const bookOf = (
  snapshot: AccountRegistrySnapshot = registry(),
  automatic = true,
): AccountPoolBook => ({
  version: 1,
  accounts: snapshot.accounts.map(({ key, label, provider, icon, color, organizationId }) => ({
    key,
    owner: organizationId ? "org:work" : "personal",
    kind: "plan",
    provider,
    existence,
    settings: { name: label, icon, color, stamp },
  })),
  pools: snapshot.pools.map(({ key, provider, organizationId }) => ({
    id: key,
    provider,
    existence: { ...existence, replacedBy: null },
    settings: {
      name: null,
      owner: organizationId ? "org:work" : "personal",
      keep: { _tag: "percent", left: 2 },
      switchAutomatically: automatic,
      stamp,
    },
  })),
  memberships: snapshot.pools.flatMap((pool) =>
    pool.accountKeys.map((accountKey) => ({
      accountKey,
      poolId: pool.key,
      existence: { ...existence, crossingAcceptedAt: null },
      settings: { order: 0, backup: false, keep: null, stamp },
    })),
  ),
  machineDefaults: [],
  instances: [],
});
const parentId = ThreadId.make("parent");
const layerFor = (input: {
  readonly registry?: AccountRegistrySnapshot;
  readonly readings: ReadonlyArray<UsageAccountReading>;
  readonly settings?: AccountSwitchingSettings;
  readonly book?: AccountPoolBook;
  readonly parentChoice?: ThreadAccountChoice;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly prepare?: ClaudePoolMemory.ClaudePoolMemory["Service"]["prepare"];
  readonly instances?: ServerSettingsValue["providerInstances"];
  readonly machineSwitchOff?: boolean;
}) =>
  AccountTurnPlanner.layerWithServices.pipe(
    Layer.provide(
      Layer.mock(ProjectionStore.ProjectionStoreV2)({
        findThread: (id) => {
          assert.equal(id, parentId);
          return Effect.succeed({ accountChoice: input.parentChoice } as never);
        },
      }),
    ),
    Layer.provide(Layer.mock(ProjectStore.ProjectStoreV2)({})),
    Layer.provide(
      Layer.mock(UsageLedgerStore.UsageLedgerStore)({
        midTurnWait: (id) => {
          assert.equal(id, limitedRunId);
          return Effect.succeed(null);
        },
        saveMidTurnWait: (id, wait) => {
          assert.equal(id, limitedRunId);
          assert.deepEqual(wait, { until: null, blockedAccountKeys: [mainKey, plusKey] });
          return Effect.void;
        },
      }),
    ),
    Layer.provide(
      Layer.succeed(ClaudePoolMemory.ClaudePoolMemory, {
        prepare:
          input.prepare ??
          (({ instanceId, poolId, cwd }) => {
            assert.include(
              [mainInstance, spareInstance, plusInstance, driverInstance, spareDriverInstance],
              instanceId,
            );
            assert.equal(poolId, "claudeAgent:personal");
            assert.equal(cwd, "/project");
            return Effect.succeed(null);
          }),
      }),
    ),
    Layer.provide(
      ServerSettings.layerTest({
        providerInstances: input.instances ?? {},
        accountSwitching: { automatic: !input.machineSwitchOff },
      }),
    ),
    Layer.provide(
      Layer.succeed(AccountSwitchingState.AccountSwitchingState, {
        snapshot: Effect.succeed({
          registry: input.registry ?? registry(),
          book: input.book ?? bookOf(input.registry, input.settings?.automatic),
          providers: input.providers ?? [],
          readings: input.readings,
          settings: input.settings ?? DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
          ...(input.machineSwitchOff && { machineSwitchDecides: true }),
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
    name: "uses the first regular account by reset even without automatic moves",
    mode: undefined,
    settings: { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, automatic: false },
    expected: spareInstance,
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
      assert.deepEqual(planned, {
        modelSelection: selection(expected),
        accountMode: mode,
        accountPool: { poolId: poolKey, from: "account" },
      });
    }),
  ),
);

it.effect("a pick overrides the automatic starting account", () =>
  withPlanner(layerFor({ readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      const modelSelection = selection(mainInstance);
      const accountChoice = { _tag: "picked", accountKey: mainKey } as const;
      yield* planner.checkCrossing!({
        modelSelection,
        choice: { _tag: "picked", accountKey: workKey },
        poolId: otherPoolKey,
        crossings: [
          {
            target: { _tag: "pool", poolId: otherPoolKey },
            fromOwner: "personal",
            toOwner: "org:work",
          },
        ],
      });
      const planned = yield* planner.planThreadCreate({
        isInstanceDisabled: noneDisabled,
        modelSelection,
        accountMode: undefined,
        accountChoice,
      });
      assert.deepEqual(planned, {
        modelSelection: selection(mainInstance),
        accountChoice,
        accountPool: { poolId: poolKey, from: "account" },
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
    name: "avoids a mismatched login with automatic moves off",
    automatic: false,
    expected: spareInstance,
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
    reason: "crossingNotAccepted",
    message: "crossingNotAccepted",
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
      worktreePath: "/project",
      title: "Fix the flaky test",
      activeProviderThreadId: providerThreadId,
      ...(input.mode === undefined ? {} : { accountMode: input.mode }),
    },
    runs: (input.runs ?? []).map((run) => ({
      userMessageId: MessageId.make(`message:${run.id}`),
      startedAt: run.completedAt,
      modelSelection: selection(mainInstance),
      providerInstanceId: mainInstance,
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

// 2% left on Main's 5-hour window is its move point; Spare has room.
const mainAtMovePoint = [reading(mainKey, 98, 30), reading(spareKey, 10, 10)];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterEach(() => {
  nativeSwitch.codex = false;
  nativeSwitch.claude = false;
});

it.effect.each([
  { name: "a summary handoff", native: false, method: "summaryHandoff" },
  { name: "a native resume once its probe passes", native: true, method: "nativeResume" },
] as const)(
  "turn start moves a Codex thread at 2% left to Spare with a filled switch record planned as $name",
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
          assignPool: { poolId: poolKey, from: "account" },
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
            cause: "keepReached",
            crossedOwner: false,
            trigger: { windowKind: "session", leftPercent: 2, resetsAt: sessionReset },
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
])("a running preset thread at 2% left moves to $name", ({ spareHasPreset, expected }) =>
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
] as const)("a Claude move at 2% left is planned as $name", ({ native, method }) =>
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
  { name: "moves at 2% left with no pin", mode: undefined, expected: "move" },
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
  { name: "waits at 2% left", mainStatus: "signedIn", expected: "wait" },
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
          reading(
            mainKey,
            sessionUsed,
            30,
            limitedUntil === undefined
              ? {}
              : {
                  limitedUntil,
                  confirmedLimits: [
                    {
                      accountKey: mainKey,
                      windowId: null,
                      modelIds: null,
                      until: limitedUntil,
                      confirmedAt: now,
                    },
                  ],
                },
          ),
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
  "turn start stays at 2% left for $name",
  ({ mode, text }) =>
    withPlanner(layerFor({ readings: mainAtMovePoint }), (planner) =>
      Effect.gen(function* () {
        const decision = yield* planner.planTurnStart({
          isInstanceDisabled: noneDisabled,
          thread: turnThread(mode === undefined ? {} : { mode }),
          run: turnRun({ message: { text } }),
        });
        assert.deepEqual(decision, {
          _tag: "stay",
          assignPool: { poolId: poolKey, from: "account" },
        });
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

it.effect("turn start waits at keep with the pool switch off", () =>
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
        assert.deepEqual(decision, {
          _tag: "wait",
          assignPool: { poolId: poolKey, from: "account" },
          wait: { reason: "limit", accountKey: mainKey, until: sessionReset, canSpendKept: true },
        });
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

const mainIdleLow = [reading(mainKey, 92, 30), reading(spareKey, 10, 10)];

it.effect.each([
  { name: "moves after an hour idle", endedMinutesAgo: 61, expected: "move" },
  { name: "stays when the last run ended recently", endedMinutesAgo: 10, expected: "stay" },
] as const)("turn start $name since the latest run ended", ({ endedMinutesAgo, expected }) =>
  withPlanner(layerFor({ readings: mainIdleLow, registry: asClaude(registry()) }), (planner) =>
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
    withPlanner(layerFor({ readings: mainIdleLow, registry: asClaude(registry()) }), (planner) =>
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
    name: "waits for a continuation of a run that was itself a move after a limit",
    turnItems: [
      usageLimitError,
      item("account_switch", limitedRunId, {
        switch: { runId: limitedRunId, reason: "limited" },
      }),
    ],
    expected: "wait",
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
  { name: "automatic after a sign-out", instance: unboundInstance, mode: { _tag: "automatic" } },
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
    reason: "crossingNotAccepted",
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
    name: "a pin on an unbound thread",
    instance: unboundInstance,
    mode: { _tag: "pinned", accountKey: spareKey },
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

const createInput = {
  modelSelection: selection(mainInstance),
  accountMode: undefined,
  isInstanceDisabled: noneDisabled,
};
const personal = { poolId: poolKey, from: "thread" } as const;
const crossing = {
  target: { _tag: "account", accountKey: workKey },
  fromOwner: "personal",
  toOwner: "org:work",
} as const;
const workPick = { _tag: "picked", accountKey: workKey } as const;
const turnWith = (changes: Partial<AccountTurnPlanner.TurnStartInput["thread"]["thread"]>) => {
  const base = turnThread({});
  return {
    thread: { ...base, thread: { ...base.thread, accountPool: personal, ...changes } },
    run: turnRun(),
    isInstanceDisabled: noneDisabled,
  };
};

it.effect("an old scheduled copy names its pool while a delegated pick names its account", () => {
  const old = ProviderInstanceId.make("old");
  const book = {
    ...bookOf(),
    instances: [
      {
        environmentId,
        instanceId: old,
        accountKey: mainKey,
        poolId: poolKey,
        sharesLoginOf: null,
        stamp,
      },
    ],
    machineDefaults: [{ environmentId, provider: "codex" as const, poolId: otherPoolKey, stamp }],
  };
  return withPlanner(layerFor({ book, readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      const input = { ...createInput, modelSelection: selection(old) };
      assert.deepEqual(yield* planner.planThreadCreate(input), {
        modelSelection: selection(spareInstance),
        accountMode: undefined,
        accountPool: { poolId: poolKey, from: "account" },
      });
      const accountChoice = { _tag: "picked", accountKey: mainKey } as const;
      assert.deepEqual(
        yield* planner.planThreadCreate({
          ...input,
          accountChoice,
          person: false,
          parentPoolId: poolKey,
        }),
        {
          modelSelection: selection(mainInstance),
          accountMode: undefined,
          accountChoice,
          accountPool: { poolId: poolKey, from: "parent" },
        },
      );
    }),
  );
});

it.effect(
  "orders by the earlier week and keeps pre-conversion company threads in their own pool",
  () => {
    const book = {
      ...bookOf(),
      machineDefaults: [{ environmentId, provider: "codex" as const, poolId: poolKey, stamp }],
    };
    return withPlanner(
      layerFor({
        book,
        readings: [
          reading(mainKey, 10, 90, { windows: [window("weekly", 90, { resetsAt: sessionReset })] }),
          reading(spareKey, 10, 5),
        ],
      }),
      (planner) =>
        Effect.gen(function* () {
          assert.deepEqual(
            yield* planner.planThreadCreate({
              ...createInput,
              modelSelection: selection(spareInstance),
            }),
            {
              modelSelection: selection(mainInstance),
              accountMode: undefined,
              accountPool: { poolId: poolKey, from: "machine" },
            },
          );
          assert.deepEqual(
            yield* planner.planTurnStart({
              thread: turnThread({}),
              run: turnRun({ modelSelection: selection(workInstance) }),
              isInstanceDisabled: noneDisabled,
            }),
            { _tag: "stay", assignPool: { poolId: otherPoolKey, from: "account" } },
          );
        }),
    );
  },
);

it.effect.each([
  { person: true, used: 98, expected: mainInstance, spend: true },
  { person: true, used: 99, expected: mainInstance, spend: true },
  { person: true, used: 97, expected: mainInstance, spend: false },
  { person: false, used: 98, expected: spareInstance, spend: false },
])("pick at $used% used with person=$person", ({ person, used, expected, spend }) =>
  withPlanner(
    layerFor({ readings: [reading(mainKey, used, 10), reading(spareKey, 1, 1)] }),
    (planner) =>
      Effect.gen(function* () {
        const pick = { _tag: "picked", accountKey: mainKey } as const;
        const result = yield* planner.planThreadCreate({
          ...createInput,
          person,
          accountChoice: pick,
        });
        assert.deepEqual(result.modelSelection, selection(expected));
        assert.deepEqual(
          result.accountChoice,
          spend ? { ...pick, spendKept: true } : person ? pick : { _tag: "automatic" },
        );
      }),
  ),
);

it.effect.each([
  ["missing", undefined],
  ["stale source", { ...crossing, fromOwner: "org:other" }],
  ["stale target", { ...crossing, toOwner: "org:other" }],
  ["wrong account", { ...crossing, target: { _tag: "account", accountKey: spareKey } }],
] as const)("refuses a %s crossing", ([_, answer]) =>
  withPlanner(layerFor({ readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      const result = yield* Effect.flip(
        planner.checkCrossing!({
          modelSelection: selection(mainInstance),
          choice: workPick,
          poolId: poolKey,
          crossings: answer && [answer],
        }),
      );
      assert.equal(result.reason, "crossingNotAccepted");
      const decision = yield* planner.planTurnStart(
        turnWith({
          accountChoice: workPick,
          acceptedCrossings: answer ? [{ ...answer, at: now }] : [],
        }),
      );
      if (decision._tag !== "refuse") return assert.fail(decision._tag);
      assert.equal(decision.error.reason, "crossingNotAccepted");
    }),
  ),
);

it.effect("an accepted outside account moves by summary", () =>
  withPlanner(layerFor({ readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      nativeSwitch.codex = true;
      yield* planner.checkCrossing!({
        modelSelection: selection(mainInstance),
        choice: workPick,
        poolId: poolKey,
        crossings: [crossing],
      });
      const decision = yield* planner.planTurnStart(
        turnWith({ accountChoice: workPick, acceptedCrossings: [{ ...crossing, at: now }] }),
      );
      if (decision._tag !== "move") return assert.fail(decision._tag);
      assert.deepEqual(decision.modelSelection, selection(workInstance));
      assert.deepInclude(decision.record, {
        cause: "picked",
        reason: "pinned",
        crossedOwner: true,
        method: "summaryHandoff",
      });
    }),
  ),
);

it.effect("an unaccepted foreign membership cannot run automatically", () => {
  const book = bookOf();
  const member = { ...book.memberships[0]!, accountKey: workKey };
  return withPlanner(
    layerFor({ book: { ...book, memberships: [member] }, readings: mainLowWeek }),
    (planner) =>
      Effect.gen(function* () {
        assert.deepEqual(yield* planner.planTurnStart(turnWith({})), {
          _tag: "wait",
          wait: { reason: "notAllowedHere", accountKey: workKey, until: null, canSpendKept: false },
        });
      }),
  );
});

it.effect.each([true, false])("a child follows its parent's current pin (pinned=%s)", (pinned) =>
  withPlanner(
    layerFor({
      readings: mainLowWeek,
      parentChoice: pinned ? { _tag: "pinned", accountKey: workKey } : { _tag: "automatic" },
    }),
    (planner) =>
      Effect.gen(function* () {
        const decision = yield* planner.planTurnStart(
          turnWith({
            accountChoice: { _tag: "pinned", inheritedFrom: parentId, accountKey: workKey },
          }),
        );
        assert.deepEqual(
          decision,
          pinned
            ? {
                _tag: "wait",
                wait: {
                  reason: "crossingNeedsYes",
                  accountKey: workKey,
                  until: null,
                  canSpendKept: false,
                },
              }
            : { _tag: "stay", clearsMode: true },
        );
      }),
  ),
);

it.effect.each([true, false])("replans when Claude memory fails (spare fails=%s)", (both) => {
  const prepared: ProviderInstanceId[] = [];
  return withPlanner(
    layerFor({
      registry: asClaude(registry()),
      readings: mainLowWeek,
      prepare: ({ instanceId, cwd, poolId, environmentId: env }) => {
        assert.deepEqual([env, cwd, poolId], [environmentId, "/project", "claudeAgent:personal"]);
        prepared.push(instanceId);
        return instanceId === mainInstance || both
          ? Effect.fail(new ClaudePoolMemory.PoolMemoryUnavailable({ reason: "folder" }))
          : Effect.succeed(null);
      },
    }),
    (planner) =>
      Effect.gen(function* () {
        const decision = yield* planner.planTurnStart({
          thread: turnThread({}),
          run: turnRun(),
          isInstanceDisabled: noneDisabled,
        });
        assert.deepEqual(prepared, [mainInstance, spareInstance]);
        if (both)
          assert.deepEqual(decision, {
            _tag: "wait",
            assignPool: { poolId: AccountPoolKey.make("claudeAgent:personal"), from: "account" },
            wait: {
              reason: "memoryUnavailable",
              accountKey: null,
              until: null,
              canSpendKept: false,
            },
          });
        else if (decision._tag === "move")
          assert.deepEqual(
            [decision.record.cause, decision.modelSelection],
            ["memoryUnavailable", selection(spareInstance)],
          );
        else assert.fail(decision._tag);
      }),
  );
});

it.effect("skips a copy without the model and a copy disabled for this project", () => {
  const other = ProviderInstanceId.make("other");
  const base = registry();
  return withPlanner(
    layerFor({
      registry: { ...base, signIns: [...base.signIns, signIn(other, spareKey)] },
      readings: mainAtMovePoint,
      providers: [
        {
          instanceId: spareInstance,
          enabled: true,
          models: [{ slug: "other" }],
        } as unknown as ServerProvider,
      ],
    }),
    (planner) =>
      Effect.gen(function* () {
        const decision = yield* planner.planTurnStart(turnWith({}));
        if (decision._tag !== "move") return assert.fail(decision._tag);
        assert.deepEqual(decision.modelSelection, selection(other));
        assert.deepEqual(
          yield* planner.planTurnStart({
            ...turnWith({}),
            isInstanceDisabled: (id) => id === other,
          }),
          {
            _tag: "wait",
            wait: { reason: "limit", accountKey: mainKey, until: sessionReset, canSpendKept: true },
          },
        );
      }),
  );
});

it.effect.each([false, true])(
  "a work-only machine respects the local boundary override=%s",
  (override) => {
    const base = registry();
    const snapshot = {
      ...base,
      machineScope: "work" as const,
      signIns: base.signIns.map((s) => ({
        ...s,
        boundaryOverride: override && s.accountKey === mainKey,
      })),
    };
    return withPlanner(layerFor({ registry: snapshot, readings: mainLowWeek }), (planner) =>
      Effect.gen(function* () {
        const decision = yield* planner.planTurnStart(turnWith({}));
        assert.deepEqual(
          decision,
          override
            ? { _tag: "stay" }
            : {
                _tag: "wait",
                wait: { reason: "signedOut", accountKey: null, until: null, canSpendKept: false },
              },
        );
      }),
    );
  },
);

it.effect("an expiring sign-in is usable until it expires", () => {
  const base = registry();
  const snapshot = {
    ...base,
    signIns: base.signIns.map((s) =>
      s.accountKey === spareKey ? { ...s, status: "expiring" as const } : s,
    ),
  };
  return withPlanner(layerFor({ registry: snapshot, readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      const mode = { _tag: "pinned", accountKey: spareKey } as const;
      const plan = yield* planner.planThreadCreate({ ...createInput, accountMode: mode });
      assert.deepEqual(plan.modelSelection, selection(spareInstance));
    }),
  );
});

it.effect("a new thread cannot submit a stale pool answer or change owners without a yes", () =>
  withPlanner(layerFor({ readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      const input = { ...createInput, poolId: otherPoolKey };
      const answer = { ...crossing, target: { _tag: "pool" as const, poolId: otherPoolKey } };
      for (const invalid of [undefined, { ...answer, toOwner: "org:old" }]) {
        const error = yield* Effect.flip(
          planner.planThreadCreate({ ...input, crossings: invalid && [invalid] }),
        );
        assert.equal(error.reason, "crossingNotAccepted");
      }
      assert.deepEqual(yield* planner.planThreadCreate({ ...input, crossings: [answer] }), {
        modelSelection: selection(workInstance),
        accountMode: undefined,
        accountPool: { poolId: otherPoolKey, from: "thread" },
      });
      // A personal account outside the company pool needs its own yes beside the pool's.
      const outside = {
        target: { _tag: "account" as const, accountKey: mainKey },
        fromOwner: "org:work",
        toOwner: "personal",
      };
      const picked = { ...input, accountChoice: { _tag: "picked" as const, accountKey: mainKey } };
      for (const crossings of [[answer], [outside]]) {
        const error = yield* Effect.flip(planner.planThreadCreate({ ...picked, crossings }));
        assert.equal(error.reason, "crossingNotAccepted");
      }
      const both = yield* planner.planThreadCreate({ ...picked, crossings: [answer, outside] });
      assert.deepEqual(both.accountPool, { poolId: otherPoolKey, from: "thread" });
      assert.deepEqual(both.accountChoice, { _tag: "picked", accountKey: mainKey });
      assert.deepEqual(both.modelSelection, selection(mainInstance));
    }),
  ),
);

it.effect("an agent cannot supply a yes or spendKept", () =>
  withPlanner(layerFor({ readings: mainAtMovePoint }), (planner) =>
    Effect.gen(function* () {
      for (const input of [
        { accountChoice: workPick, crossings: [crossing] },
        {
          accountChoice: { _tag: "picked" as const, accountKey: mainKey, spendKept: true as const },
        },
      ]) {
        const error = yield* Effect.flip(
          planner.planThreadCreate({ ...createInput, ...input, person: false }),
        );
        assert.equal(error.reason, "personRequired");
      }
    }),
  ),
);

const removedPoolBook = (changes: Partial<AccountPoolBook> = {}): AccountPoolBook => {
  const base = bookOf();
  return {
    ...base,
    pools: base.pools.map((pool) =>
      pool.id === poolKey ? { ...pool, existence: { ...pool.existence, removed: true } } : pool,
    ),
    ...changes,
  };
};
const spareSignedOut = {
  ...registry(),
  signIns: registry().signIns.filter((row) => row.accountKey === workKey),
};

it.effect.each([
  { name: "moves to a pool account", input: {}, to: spareInstance },
  {
    name: "moves with pool switching off",
    input: { book: bookOf(registry(), false) },
    to: spareInstance,
  },
  {
    name: "moves with machine switching off",
    input: { machineSwitchOff: true },
    to: spareInstance,
  },
  { name: "waits with no account signed in", input: { registry: spareSignedOut }, to: null },
  { name: "waits with its pool removed too", input: { book: removedPoolBook() }, to: null },
  {
    name: "asks before a replacement pool of another owner",
    input: {
      book: removedPoolBook({
        machineDefaults: [{ environmentId, provider: "codex", poolId: otherPoolKey, stamp }],
      }),
    },
    to: null,
    reason: "crossingNeedsYes" as const,
  },
  {
    name: "waits on a provider the pool is not for",
    input: {
      providers: [{ instanceId: unboundInstance, driver: "opencode", enabled: true } as never],
    },
    to: null,
  },
])(
  "a signed-out copy of a saved pool cannot fall through to the unbound provider: $name",
  ({ input, to, reason }) =>
    withPlanner(layerFor({ readings: mainLowWeek, ...input }), (planner) =>
      Effect.gen(function* () {
        const decision = yield* planner.planTurnStart({
          ...turnWith({ accountChoice: { _tag: "automatic" } }),
          run: turnRun({ modelSelection: selection(unboundInstance) }),
        });
        if (to === null) {
          assert.deepEqual(decision, {
            _tag: "wait",
            wait: {
              reason: reason ?? "signedOut",
              accountKey: null,
              until: null,
              canSpendKept: false,
            },
          });
          return;
        }
        if (decision._tag !== "move") return assert.fail(decision._tag);
        assert.equal(decision.modelSelection.instanceId, spareInstance);
        assert.include(decision.record, {
          toAccountKey: spareKey,
          cause: "signInLost",
          method: "summaryHandoff",
        });
        assert.notProperty(decision.record, "fromAccountKey");
        assert.notProperty(decision.record, "crossedOwner");
      }),
    ),
);

it.effect.each([
  { name: "runs in its account's other pool", own: true, expected: { _tag: "stay" as const } },
  {
    name: "waits when its account is in no pool",
    own: false,
    expected: {
      _tag: "wait" as const,
      wait: {
        reason: "removedFromPool" as const,
        accountKey: mainKey,
        until: null,
        canSpendKept: false,
      },
    },
  },
  {
    name: "waits on its pinned account, though that has another pool",
    own: true,
    pinned: true,
    expected: {
      _tag: "wait" as const,
      wait: {
        reason: "removedFromPool" as const,
        accountKey: mainKey,
        until: null,
        canSpendKept: false,
      },
    },
  },
])("a thread whose pool was removed $name", ({ own, pinned, expected }) => {
  const base = bookOf();
  const next = AccountPoolKey.make("next");
  const removed = removedPoolBook();
  const book = own
    ? {
        ...removed,
        pools: [...removed.pools, { ...base.pools.find((row) => row.id === poolKey)!, id: next }],
        memberships: [
          ...base.memberships,
          { ...base.memberships.find((row) => row.accountKey === mainKey)!, poolId: next },
        ],
      }
    : removed;
  return withPlanner(layerFor({ book, readings: [] }), (planner) =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* planner.planTurnStart(
          turnWith({
            accountChoice: pinned ? { _tag: "pinned", accountKey: mainKey } : { _tag: "automatic" },
          }),
        ),
        expected,
      );
    }),
  );
});

it.effect("a removed account moves to its pool with machine switching off", () => {
  const base = bookOf();
  const gone = { ...existence, removed: true };
  const book: AccountPoolBook = {
    ...base,
    accounts: base.accounts.map((row) => (row.key === mainKey ? { ...row, existence: gone } : row)),
    memberships: base.memberships.map((row) =>
      row.accountKey === mainKey ? { ...row, existence: { ...row.existence, ...gone } } : row,
    ),
  };
  return withPlanner(layerFor({ book, readings: mainLowWeek, machineSwitchOff: true }), (planner) =>
    Effect.gen(function* () {
      const decision = yield* planner.planTurnStart(
        turnWith({ accountChoice: { _tag: "automatic" } }),
      );
      if (decision._tag !== "move") return assert.fail(decision._tag);
      assert.equal(decision.modelSelection.instanceId, spareInstance);
    }),
  );
});

it.effect("the planner compares login owners across provider copies", () =>
  withPlanner(layerFor({ readings: [] }), (planner) =>
    Effect.gen(function* () {
      assert.isTrue(yield* planner.crossesOwner!(mainInstance, workInstance));
      assert.isFalse(yield* planner.crossesOwner!(mainInstance, spareInstance));
    }),
  ),
);

it.effect("a person's accepted pick outside the pool can spend the default keep", () =>
  withPlanner(layerFor({ readings: [reading(workKey, 98, 10)] }), (planner) =>
    Effect.gen(function* () {
      const result = yield* planner.planThreadCreate({
        ...createInput,
        accountChoice: workPick,
        person: true,
        crossings: [crossing],
      });
      assert.deepEqual(result.accountChoice, { ...workPick, spendKept: true });
      assert.deepEqual(result.modelSelection, selection(workInstance));
    }),
  ),
);

it.effect("a child with a foreign inherited pin waits for its own yes at creation", () =>
  withPlanner(layerFor({ readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      const accountChoice = {
        _tag: "pinned" as const,
        accountKey: workKey,
        inheritedFrom: parentId,
      };
      const result = yield* planner.planThreadCreate({
        ...createInput,
        parentPoolId: poolKey,
        accountChoice,
        person: false,
      });
      assert.deepEqual(result, {
        accountMode: undefined,
        modelSelection: selection(mainInstance),
        accountChoice,
        accountPool: { poolId: poolKey, from: "parent" },
        wait: { reason: "crossingNeedsYes", accountKey: workKey, until: null, canSpendKept: false },
      });
    }),
  ),
);

it.effect("a stale pool answer refuses the first turn after a change of owner", () =>
  withPlanner(layerFor({ readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      const input = turnWith({
        accountPool: { poolId: otherPoolKey, from: "thread" },
        acceptedCrossings: [
          {
            target: { _tag: "pool", poolId: otherPoolKey },
            fromOwner: "personal",
            toOwner: "org:old",
            at: now,
          },
        ],
      });
      const result = yield* planner.planTurnStart(input);
      if (result._tag !== "refuse") return assert.fail(result._tag);
      assert.equal(result.error.reason, "crossingNotAccepted");
    }),
  ),
);

it.effect("a project pool takes precedence over a person's default provider copy", () => {
  const book = {
    ...bookOf(),
    instances: [
      {
        environmentId,
        instanceId: mainInstance,
        accountKey: mainKey,
        poolId: poolKey,
        stamp,
        sharesLoginOf: null,
      },
    ],
  };
  return withPlanner(layerFor({ book, readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* planner.planThreadCreate({
          ...createInput,
          person: true,
          projectPoolId: otherPoolKey,
        }),
        {
          accountMode: undefined,
          modelSelection: selection(workInstance),
          accountPool: { poolId: otherPoolKey, from: "project" },
        },
      );
      const pick = { _tag: "picked", accountKey: spareKey } as const;
      const answer = {
        target: { _tag: "account", accountKey: spareKey },
        fromOwner: "org:work",
        toOwner: "personal",
      } as const;
      const input = {
        ...createInput,
        person: true,
        projectPoolId: otherPoolKey,
        accountChoice: pick,
      };
      for (const poolId of [undefined, otherPoolKey]) {
        const planned = yield* planner.planThreadCreate({ ...input, poolId, crossings: [answer] });
        assert.deepEqual(planned.accountPool, {
          poolId: otherPoolKey,
          from: poolId ? "thread" : "project",
        });
        assert.deepEqual(planned.modelSelection, selection(spareInstance));
        const stale = yield* Effect.flip(
          planner.planThreadCreate({
            ...input,
            poolId,
            crossings: [{ ...answer, fromOwner: "org:old" }],
          }),
        );
        assert.equal(stale.reason, "crossingNotAccepted");
      }
    }),
  );
});

const personalLoginBook = (changes: Partial<AccountPoolBook> = {}): AccountPoolBook => ({
  ...bookOf(),
  instances: [
    {
      environmentId,
      instanceId: mainInstance,
      accountKey: mainKey,
      poolId: poolKey,
      sharesLoginOf: null,
      stamp,
    },
  ],
  ...changes,
});
const inWorkProject = { ...createInput, person: false, projectPoolId: otherPoolKey };
const workProjectPool = { poolId: otherPoolKey, from: "project" } as const;

it.effect("a thread an agent creates on a personal login runs on the work project's account", () =>
  withPlanner(layerFor({ book: personalLoginBook(), readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      assert.deepEqual(yield* planner.planThreadCreate(inWorkProject), {
        modelSelection: selection(workInstance),
        accountMode: undefined,
        accountPool: workProjectPool,
      });
    }),
  ),
);

it.effect("a thread an agent creates waits when the work project's account is used up", () =>
  withPlanner(
    layerFor({ book: personalLoginBook(), readings: [...mainLowWeek, reading(workKey, 100, 10)] }),
    (planner) =>
      Effect.gen(function* () {
        const planned = yield* planner.planThreadCreate(inWorkProject);
        assert.deepEqual(planned.accountPool, workProjectPool);
        assert.equal(planned.wait?.reason, "limit");
        const turn = yield* planner.planTurnStart(turnWith({ accountPool: planned.accountPool }));
        assert.equal(turn._tag === "wait" ? turn.wait.reason : turn._tag, "limit");
      }),
  ),
);

it.effect("with switching off, an agent's thread on a personal login needs a yes for work", () =>
  withPlanner(
    layerFor({ book: personalLoginBook(), readings: mainLowWeek, machineSwitchOff: true }),
    (planner) =>
      Effect.gen(function* () {
        const { accountPool } = yield* planner.planThreadCreate(inWorkProject);
        assert.deepEqual(accountPool, workProjectPool);
        const turn = yield* planner.planTurnStart(turnWith({ accountPool }));
        assert.equal(turn._tag === "refuse" ? turn.error.reason : turn._tag, "crossingNotAccepted");
      }),
  ),
);

it.effect("an agent's thread asks before leaving a deleted project pool for another owner", () => {
  const book = personalLoginBook({
    pools: bookOf().pools.map((pool) =>
      pool.id === otherPoolKey
        ? { ...pool, existence: { ...pool.existence, removed: true } }
        : pool,
    ),
    machineDefaults: [{ environmentId, provider: "codex", poolId: poolKey, stamp }],
  });
  return withPlanner(layerFor({ book, readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(planner.planThreadCreate(inWorkProject));
      assert.equal(error.reason, "crossingNotAccepted");
    }),
  );
});

it.effect.each([
  { name: "the project has no pool", projectId: ProjectId.make("project"), projectPoolId: null },
  { name: "there is no project", projectId: undefined, projectPoolId: undefined },
  {
    name: "this machine does not know the project's pool",
    projectId: undefined,
    projectPoolId: AccountPoolKey.make("codex:elsewhere"),
  },
])(
  "an agent's thread starts in its login's own pool when $name",
  ({ projectId, projectPoolId }) => {
    const book = personalLoginBook({
      machineDefaults: [{ environmentId, provider: "codex", poolId: otherPoolKey, stamp }],
    });
    return withPlanner(layerFor({ book, readings: mainLowWeek }), (planner) =>
      Effect.gen(function* () {
        assert.deepEqual(
          yield* planner.planThreadCreate({ ...inWorkProject, projectId, projectPoolId }),
          {
            modelSelection: selection(spareInstance),
            accountMode: undefined,
            accountPool: { poolId: poolKey, from: "account" },
          },
        );
      }),
    );
  },
);

it.effect.each([{ _tag: "automatic" }, { _tag: "pinned", accountKey: workKey }] as const)(
  "a deleted pool's replacement takes a yes from the old owner: $_tag",
  (choice) => {
    const base = bookOf();
    const book = {
      ...base,
      pools: base.pools.map((pool) =>
        pool.id === poolKey
          ? { ...pool, existence: { ...pool.existence, removed: true, replacedBy: otherPoolKey } }
          : pool,
      ),
    };
    return withPlanner(layerFor({ book, readings: mainLowWeek }), (planner) =>
      planner.checkCrossing!({
        modelSelection: createInput.modelSelection,
        choice,
        keepsPin: true,
        poolId: otherPoolKey,
        crossings: [
          {
            target: { _tag: "pool", poolId: otherPoolKey },
            fromOwner: "personal",
            toOwner: "org:work",
          },
        ],
        thread: { accountPool: personal },
        person: true,
      }),
    );
  },
);

it.effect.each([
  ["since removed from RuCode", spareKey, "Spare"],
  ["nobody remembers", AccountKey.make("gone"), "Account"],
] as const)("refuses to move a thread pinned to an account %s", ([_, accountKey, name]) => {
  const base = bookOf();
  const book: AccountPoolBook = {
    ...base,
    accounts: base.accounts.map((account) =>
      account.key === spareKey
        ? { ...account, existence: { ...account.existence, removed: true } }
        : account,
    ),
    pools: base.pools.map((pool) =>
      pool.id === otherPoolKey ? { ...pool, settings: { ...pool.settings, name: "Work" } } : pool,
    ),
  };
  return withPlanner(layerFor({ book, readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        planner.checkCrossing!({
          modelSelection: selection(mainInstance),
          choice: { _tag: "pinned", accountKey },
          poolId: otherPoolKey,
          keepsPin: true,
          person: true,
          thread: { accountPool: personal },
        }),
      );
      assert.equal(error.message, `${name} is pinned to this thread. Unpin it first.`);
    }),
  );
});

it.effect("an unknown pool cannot silently select a default", () =>
  withPlanner(layerFor({ readings: mainLowWeek }), (planner) =>
    Effect.gen(function* () {
      const poolId = AccountPoolKey.make("missing");
      const error = yield* Effect.flip(
        planner.checkCrossing!({
          modelSelection: createInput.modelSelection,
          choice: undefined,
          poolId,
        }),
      );
      assert.equal(error.reason, "poolNotFound");
      const failed = yield* Effect.flip(planner.planThreadCreate({ ...createInput, poolId }));
      assert.equal(failed.reason, "outsidePool");
    }),
  ),
);

it.effect.each([99, 100])(
  "a compact turn stays below keep until exhaustion at %s percent used",
  (used) =>
    withPlanner(layerFor({ readings: [reading(mainKey, used, 10)] }), (planner) =>
      Effect.gen(function* () {
        const decision = yield* planner.planTurnStart({
          ...turnWith({}),
          run: turnRun({ message: { text: "/compact" } }),
        });
        assert.equal(
          decision._tag === "move" ? decision.record.toAccountKey : decision._tag,
          used === 99 ? "stay" : spareKey,
        );
      }),
    ),
);

const workProject = ProjectId.make("project:work");
const adapterFor = (instanceId: ProviderInstanceId) =>
  ({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
    openSession: () => Effect.die("The effect worker is off, so no provider session opens"),
  }) as ProviderAdapter.ProviderAdapter["Service"];

it.effect("with the switch off, work created on a personal login is refused until a yes", () =>
  withPlanner(layerFor({ readings: [], machineSwitchOff: true }), () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const by = { threadId, createdBy: "user", creationSource: "web" } as const;
      const send = (id: string) =>
        orchestrator.dispatch({
          ...by,
          type: "message.dispatch",
          commandId: CommandId.make(id),
          messageId: MessageId.make(id),
          text: "Start",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
      yield* orchestrator.dispatch({
        ...by,
        type: "thread.create",
        commandId: CommandId.make("create"),
        projectId: workProject,
        title: "Work",
        modelSelection: selection(mainInstance),
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/project",
      });
      yield* send("first");
      const { thread } = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(thread.accountPool, { poolId: otherPoolKey, from: "project" });
      assert.equal(thread.providerInstanceId, mainInstance);
      yield* orchestrator.dispatch({
        ...by,
        type: "thread.account-choice.set",
        commandId: CommandId.make("yes"),
        choice: { _tag: "picked", accountKey: mainKey },
        crossings: [
          {
            target: { _tag: "account", accountKey: mainKey },
            fromOwner: "org:work",
            toOwner: "personal",
          },
        ],
      });
      yield* send("second");
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        runs.map((run) => [run.status, run.providerInstanceId]),
        [
          ["failed", mainInstance],
          ["starting", mainInstance],
        ],
      );
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "account-turn-planner" },
          ProviderAdapterRegistry.layerFromAdapters([
            adapterFor(mainInstance),
            adapterFor(workInstance),
          ]),
          {
            databaseLayer: SqlitePersistence.layerMemory,
            runEffectWorker: false,
            settings: {
              projectSettingsOverrides: {
                [workProject]: { accountPools: { codex: otherPoolKey } },
              },
            },
          },
        ),
      ),
    ),
  ),
);

const teamPool = AccountPoolKey.make("codex:team");
const unpinFirst = "Spare is pinned to this thread. Unpin it first.";
const pinnedToSpare = { _tag: "pinned", accountKey: spareKey } as const;
const toTeam = {
  poolId: teamPool,
  pool: teamPool,
  choice: pinnedToSpare,
  refused: null,
  yes: false,
  sent: undefined,
};

it.effect.each([
  { ...toTeam, name: "a pool that holds it", owner: "personal", refused: unpinFirst },
  {
    ...toTeam,
    name: "another owner's pool that holds it, with a yes",
    owner: "org:work",
    refused: unpinFirst,
    yes: true,
  },
  { ...toTeam, name: "the pool it is on", owner: "personal", poolId: poolKey, pool: poolKey },
  {
    ...toTeam,
    name: "another pool together with Automatic",
    owner: "personal",
    sent: { _tag: "automatic" as const },
    choice: { _tag: "automatic" as const },
  },
])("naming $name on a pinned thread", ({ poolId, pool, choice, owner, refused, yes, sent }) => {
  const base = bookOf();
  const book: AccountPoolBook = {
    ...base,
    pools: [
      ...base.pools,
      {
        id: teamPool,
        provider: "codex",
        existence: { ...existence, replacedBy: null },
        settings: { ...base.pools[0]!.settings, name: "Team", owner },
      },
    ],
    memberships: [
      ...base.memberships,
      ...[mainKey, spareKey].map((accountKey) => ({
        accountKey,
        poolId: teamPool,
        existence: { ...existence, crossingAcceptedAt: 0 },
        settings: { order: 0, backup: false, keep: null, stamp },
      })),
    ],
  };
  const readings = [reading(mainKey, 10, 10), reading(spareKey, 100, 10)];
  return withPlanner(layerFor({ book, readings }), () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const by = { threadId, createdBy: "user", creationSource: "web" } as const;
      yield* orchestrator.dispatch({
        ...by,
        type: "thread.create",
        commandId: CommandId.make("create"),
        projectId: workProject,
        title: "Pinned",
        modelSelection: selection(mainInstance),
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/project",
      });
      yield* orchestrator.dispatch({
        ...by,
        type: "thread.account-choice.set",
        commandId: CommandId.make("pin"),
        choice: { _tag: "pinned", accountKey: spareKey },
      });
      yield* orchestrator.dispatch({
        ...by,
        type: "message.dispatch",
        commandId: CommandId.make("send"),
        messageId: MessageId.make("send"),
        text: "Start",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const result = yield* orchestrator
        .dispatch({
          ...by,
          type: "thread.account-choice.set",
          commandId: CommandId.make("move"),
          poolId,
          ...(sent && { choice: sent }),
          ...(yes && {
            crossings: [
              {
                target: { _tag: "pool" as const, poolId: teamPool },
                fromOwner: "personal",
                toOwner: "org:work",
              },
            ],
          }),
        })
        .pipe(Effect.result);
      const { thread, runs } = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(result._tag, refused ? "Failure" : "Success");
      if (result._tag === "Failure") {
        assert.include(String((result.failure as { cause?: unknown }).cause), refused!);
      }
      assert.deepEqual(thread.accountChoice, choice);
      assert.equal(thread.accountPool?.poolId, refused ? poolKey : pool);
      if (!sent) {
        assert.deepEqual(
          runs.map((run) => [run.status, run.accountWait?.reason]),
          [["queued", "pinnedLimit"]],
        );
      }
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "account-turn-planner" },
          ProviderAdapterRegistry.layerFromAdapters([
            adapterFor(mainInstance),
            adapterFor(spareInstance),
          ]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
        ),
      ),
    ),
  );
});

it.effect.each([
  { name: "after a finished turn", limited: false },
  { name: "after a turn that used up the old account", limited: true },
])(
  "a pinned thread's message waits for the old account's jobs and their wake $name",
  ({ limited }) =>
    withPlanner(
      layerFor({ readings: [reading(mainKey, 10, 10), reading(spareKey, 10, 10)] }),
      () => {
        let sweep: Effect.Effect<void> = Effect.die(
          "The resume worker has not registered its sweep",
        );
        return Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const events = yield* EventSink.EventSinkV2;
          const by = { threadId, createdBy: "user", creationSource: "web" } as const;
          const send = (id: string) =>
            orchestrator.dispatch({
              ...by,
              type: "message.dispatch",
              commandId: CommandId.make(id),
              messageId: MessageId.make(id),
              text: id,
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
          const runOf = (messageId: string) =>
            Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) =>
              runs.find((run) => run.userMessageId === messageId)!,
            );
          const stateOf = (messageId: string) =>
            Effect.map(
              runOf(messageId),
              (run) => [run.status, run.providerInstanceId, run.accountWait?.reason] as const,
            );
          const end = (messageId: string, status: "completed" | "failed" = "completed") =>
            Effect.gen(function* () {
              const run = yield* runOf(messageId);
              yield* events.write({
                events: [
                  {
                    id: EventId.make(`event:ended:${messageId}`),
                    type: "run.updated",
                    threadId,
                    runId: run.id,
                    occurredAt: now,
                    payload: { ...run, status, completedAt: now },
                  },
                ],
              });
            });
          const jobs = (...taskIds: ReadonlyArray<string>) =>
            Effect.gen(function* () {
              const { providerThreads } = yield* orchestrator.getThreadProjection(threadId);
              const old = providerThreads.find(
                (entry) => entry.providerInstanceId === mainInstance,
              )!;
              yield* events.write({
                events: [
                  {
                    id: EventId.make(`event:jobs:${taskIds.join()}`),
                    type: "provider-thread.updated",
                    threadId,
                    occurredAt: now,
                    payload: {
                      ...old,
                      pendingBackgroundTasks: taskIds.map((taskId) => ({
                        taskId,
                        kind: "command",
                      })),
                    },
                  },
                ],
              });
            });
          yield* orchestrator.dispatch({
            ...by,
            type: "thread.create",
            commandId: CommandId.make("create"),
            projectId: workProject,
            title: "Pinned",
            modelSelection: selection(mainInstance),
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: "/project",
          });
          yield* orchestrator.dispatch({
            ...by,
            type: "thread.account-choice.set",
            commandId: CommandId.make("pick"),
            choice: { _tag: "picked", accountKey: mainKey },
          });
          yield* send("first");
          if (limited) {
            const first = yield* runOf("first");
            yield* events.write({
              events: [
                {
                  id: EventId.make("event:limit"),
                  type: "turn-item.updated",
                  threadId,
                  occurredAt: now,
                  payload: {
                    id: TurnItemId.make("item:limit"),
                    threadId,
                    runId: first.id,
                    nodeId: first.rootNodeId,
                    providerThreadId: null,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 50,
                    status: "failed",
                    title: "Usage limit reached",
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                    type: "error",
                    failure: {
                      class: "usage_limit",
                      message: "Plan limit reached.",
                      code: "usageLimitExceeded",
                      retryable: null,
                    },
                  },
                },
              ],
            });
          }
          yield* end("first", limited ? "failed" : "completed");
          yield* jobs("build", "tests");
          yield* orchestrator.dispatch({
            ...by,
            type: "thread.account-choice.set",
            commandId: CommandId.make("pin"),
            choice: pinnedToSpare,
          });
          yield* send("second");
          yield* sweep;
          const waiting = ["queued", mainInstance, "backgroundWork"] as const;
          assert.deepEqual(yield* stateOf("second"), waiting);

          // The adapter keeps a finished job listed until the run that delivers its output starts.
          yield* TestClock.adjust("1 minute");
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("wake"),
            threadId,
            messageId: MessageId.make("wake"),
            text: "Background activity updated",
            notification: {
              source: { kind: "background_task" },
              outcome: "updated",
              summary: "Background activity updated",
            },
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "provider",
          });
          yield* sweep;
          assert.deepEqual(yield* stateOf("wake"), ["starting", mainInstance, undefined]);
          yield* jobs("tests");
          yield* end("wake");
          yield* sweep;
          assert.deepEqual(yield* stateOf("second"), waiting);

          yield* jobs();
          yield* sweep;
          if (limited) {
            // The turn the limit stopped goes on first.
            const { runs } = yield* orchestrator.getThreadProjection(threadId);
            const continued = runs.find((run) => run.usageLimitContinuationOfRunId !== undefined)!;
            assert.deepEqual(
              [continued.status, continued.providerInstanceId],
              ["starting", spareInstance],
            );
            yield* end(continued.userMessageId);
          }
          yield* sweep;
          yield* sweep;
          assert.deepEqual(yield* stateOf("second"), ["starting", spareInstance, undefined]);
          const { turnItems } = yield* orchestrator.getThreadProjection(threadId);
          const moves = turnItems.flatMap((item) =>
            item.type === "account_switch" ? [item.runId] : [],
          );
          // After a limit the continued turn makes the move, so the waiting message finds the chat
          // already there and adds no line of its own.
          const second = yield* runOf("second");
          const { runs } = yield* orchestrator.getThreadProjection(threadId);
          const moved = limited
            ? runs.find((run) => run.usageLimitContinuationOfRunId !== undefined)!
            : second;
          assert.deepEqual(moves, [moved.id]);
        }).pipe(
          Effect.provide(
            UsageLimitRecoveryWorker.layer.pipe(
              Layer.provide(
                Layer.succeed(Scheduler.Scheduler, {
                  register: <E, R>(_: string, work: Effect.Effect<void, E, R>) =>
                    Effect.map(Effect.context<R>(), (context) => {
                      sweep = work.pipe(Effect.provideContext(context), Effect.orDie);
                    }),
                }),
              ),
              Layer.provide(ServerSettings.layerTest()),
              Layer.provideMerge(
                ProviderReplayHarness.layerWithRegistry(
                  { name: "account-turn-planner" },
                  ProviderAdapterRegistry.layerFromAdapters([
                    adapterFor(mainInstance),
                    adapterFor(spareInstance),
                  ]),
                  { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
                ),
              ),
            ),
          ),
        );
      },
    ),
);

/** A real orchestrator and planner over one chat, pinned to Main after its first run there. */
const withPinnedChat = <A, E, R>(
  readings: UsageAccountReading[],
  body: (chat: {
    readonly choose: (choice: ThreadAccountChoice) => Effect.Effect<unknown, unknown>;
    /** Sends a message, then reports and ends the run it started. */
    readonly turn: (
      id: string,
      extra?: {
        readonly modelSelection?: ModelSelection;
        readonly createdBy?: "agent";
        readonly creationSource?: "mcp";
        readonly scheduledTaskId?: ScheduledTaskId;
      },
    ) => Effect.Effect<
      {
        readonly account: ProviderInstanceId;
        readonly choice: ThreadAccountChoice;
        readonly moved: boolean;
      },
      unknown
    >;
  }) => Effect.Effect<A, E, R>,
) =>
  withPlanner(layerFor({ readings }), () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const events = yield* EventSink.EventSinkV2;
      const by = { threadId, createdBy: "user", creationSource: "web" } as const;
      let commands = 0;
      const choose = (choice: ThreadAccountChoice) =>
        orchestrator.dispatch({
          ...by,
          type: "thread.account-choice.set",
          commandId: CommandId.make(`choose:${++commands}`),
          choice,
        });
      const turn = (id: string, extra = {}) =>
        Effect.gen(function* () {
          yield* orchestrator.dispatch({
            ...by,
            type: "message.dispatch",
            commandId: CommandId.make(id),
            messageId: MessageId.make(id),
            text: id,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            ...extra,
          });
          const { runs, thread, turnItems } = yield* orchestrator.getThreadProjection(threadId);
          const run = runs.find((entry) => entry.userMessageId === id)!;
          assert.strictEqual(run.accountWait, undefined);
          const at = yield* DateTime.now;
          yield* events.write({
            events: [
              {
                id: EventId.make(`event:ended:${id}`),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "completed", startedAt: at, completedAt: at },
              },
            ],
          });
          yield* TestClock.adjust("1 second");
          return {
            account: run.providerInstanceId,
            choice: threadAccountChoice(thread),
            moved: turnItems.some(
              (entry) => entry.type === "account_switch" && entry.runId === run.id,
            ),
          };
        });
      yield* orchestrator.dispatch({
        ...by,
        type: "thread.create",
        commandId: CommandId.make("create"),
        projectId: workProject,
        title: "Pinned",
        modelSelection: selection(mainInstance),
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/project",
      });
      yield* choose({ _tag: "pinned", accountKey: mainKey });
      yield* turn("first");
      return yield* body({ choose, turn });
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "account-turn-planner" },
          ProviderAdapterRegistry.layerFromAdapters([
            adapterFor(mainInstance),
            adapterFor(spareInstance),
          ]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
        ),
      ),
    ),
  );

const roomy = () => [reading(mainKey, 10, 10), reading(spareKey, 10, 10)];
const onMain = { account: mainInstance, moved: false };

it.effect("a pinned chat stays put, with no moved line, unless the pin itself changes", () =>
  withPinnedChat(roomy(), ({ choose, turn }) =>
    Effect.gen(function* () {
      const spare = { modelSelection: selection(spareInstance) };
      const unchanged = { ...onMain, choice: { _tag: "pinned", accountKey: mainKey } };
      for (const [id, extra] of [
        ["agent", { ...spare, createdBy: "agent", creationSource: "mcp" }],
        ["schedule", { ...spare, scheduledTaskId: ScheduledTaskId.make("task:nightly") }],
        ["stale draft", spare],
        ["other model", { modelSelection: { instanceId: mainInstance, model: "gpt-5.1-mini" } }],
      ] as const) {
        assert.deepInclude(yield* turn(id, extra), unchanged, id);
      }
      yield* choose({ _tag: "pinned", accountKey: spareKey });
      assert.deepInclude(yield* turn("real move"), { account: spareInstance, moved: true });
    }),
  ),
);

it.effect(
  "a person's pick ends the pin and the picked chat moves on when that account fills",
  () => {
    const readings = roomy();
    return withPinnedChat(readings, ({ choose, turn }) =>
      Effect.gen(function* () {
        // What a model-button pick sends: the choice at once, the account with the next message.
        const choice = { _tag: "picked", accountKey: spareKey } as const;
        yield* choose(choice);
        assert.deepInclude(yield* turn("picked", { modelSelection: selection(spareInstance) }), {
          account: spareInstance,
          choice,
          moved: false,
        });
        readings[1] = reading(spareKey, 100, 100);
        assert.deepInclude(yield* turn("full"), {
          account: mainInstance,
          choice: { _tag: "automatic" },
          moved: true,
        });
      }),
    );
  },
);
