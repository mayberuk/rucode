import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_KEEP, type AccountPoolSnapshot } from "@t3tools/contracts/accountPools";
import {
  AccountKey,
  AccountPoolKey,
  type AccountRegistrySnapshot,
  type AccountSignInStatus,
} from "@t3tools/contracts/accounts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { PluginCardError, type PluginLiveState } from "@t3tools/contracts/pluginCards";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  UsageAccountReading,
  UsageActivityResult,
  UsageConsumer,
  UsageFleetRead,
  UsageLedgerQuery,
  UsageLedgerResult,
  UsageMachine,
  UsageReadBody,
  UsageReadRequest,
  UsageToolInput,
  UsageTotals,
  UsageWindowForecast,
} from "@t3tools/contracts/usageLedger";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { AccountPoolStore } from "../../../accounts/pools/AccountPoolStore.ts";
import * as AccountRegistry from "../../../accounts/AccountRegistry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PluginCards from "../../../pluginCards/core/PluginCards.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as UsageFederation from "../../../usage/ledger/UsageFederation.ts";
import { usageToolAnswer } from "./usageToolAnswer.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const NOW = at("2026-10-03T14:00:00Z");

const LOCAL = EnvironmentId.make("env-biruk");
const PEER = EnvironmentId.make("env-work");
const LAPTOP = EnvironmentId.make("env-macbook");

const MAIN = AccountKey.make("codex:main");
const SPARE = AccountKey.make("codex:spare");
const WORK = AccountKey.make("codex:work");
const PLUS = AccountKey.make("claudeAgent:plus");

const PERSONAL_POOL = AccountPoolKey.make("codex:personal");
const WORK_POOL = AccountPoolKey.make("codex:org:org-1");
const CLAUDE_POOL = AccountPoolKey.make("claudeAgent:personal");

const account = (
  key: AccountKey,
  label: string,
  provider: "codex" | "claudeAgent",
  organizationId: string | null,
): AccountRegistrySnapshot["accounts"][number] => ({
  key,
  provider,
  organizationId,
  planKind: organizationId === null ? "individual" : "organization",
  plan: "Max",
  scope: organizationId === null ? "personal" : "work",
  label,
  icon: "house",
  color: "#112233",
  poolOverride: null,
  createdAt: NOW,
  updatedAt: NOW,
});

const signIn = (
  accountKey: AccountKey,
  instanceId: string,
  status: AccountSignInStatus = "signedIn",
  observedAccountKey: AccountKey | null = accountKey,
): AccountRegistrySnapshot["signIns"][number] => ({
  instanceId: ProviderInstanceId.make(instanceId),
  accountKey,
  origin: "addAccount",
  status,
  mismatchKind: null,
  observedAccountKey,
  loginExpiresAt: null,
  boundaryOverride: false,
  eligibleForAutomatic: status === "signedIn" || status === "expiring",
  checkedAt: null,
});

const pool = (
  key: AccountPoolKey,
  name: string | null,
  provider: "codex" | "claudeAgent",
  organizationId: string | null,
): AccountRegistrySnapshot["pools"][number] => ({
  key,
  provider,
  scope: organizationId === null ? "personal" : "work",
  organizationId,
  name,
  nameUpdatedAt: null,
  accountKeys: [],
});

const registry: AccountRegistrySnapshot = {
  environmentId: LOCAL,
  machineScope: "any",
  accounts: [
    account(MAIN, "Main", "codex", null),
    account(SPARE, "Spare", "codex", null),
    account(WORK, "Work", "codex", "org-1"),
    account(PLUS, "Plus", "claudeAgent", null),
  ],
  pools: [
    pool(PERSONAL_POOL, "Pro", "codex", null),
    pool(WORK_POOL, "Work", "codex", "org-1"),
    pool(CLAUDE_POOL, null, "claudeAgent", null),
  ],
  signIns: [
    signIn(MAIN, "codex_main"),
    signIn(SPARE, "codex_spare"),
    signIn(WORK, "codex_work"),
    signIn(PLUS, "claude_plus"),
  ],
};

const CLAUDE_SPARE = AccountKey.make("claudeAgent:spare");
const twoClaudeAccounts: AccountRegistrySnapshot = {
  ...registry,
  accounts: [...registry.accounts, account(CLAUDE_SPARE, "Claude spare", "claudeAgent", null)],
  signIns: [...registry.signIns, signIn(CLAUDE_SPARE, "claude_spare")],
};

const window = (
  kind: "session" | "weekly",
  usedPercent: number,
  resetsAt: string,
  extra: Partial<UsageWindowForecast> = {},
): UsageWindowForecast => ({
  windowId: kind === "session" ? "five_hour" : "seven_day",
  kind,
  label: kind === "session" ? "5-hour" : "Weekly",
  usedPercent,
  resetsAt: at(resetsAt),
  windowDurationMins: kind === "session" ? 300 : 10_080,
  observedAt: at("2026-10-03T13:58:00Z"),
  stale: false,
  pointsPerHour: null,
  pace: null,
  runsOutAt: null,
  unusedAtResetPercent: null,
  ...extra,
});

const reading = (
  accountKey: AccountKey,
  windows: ReadonlyArray<UsageWindowForecast>,
  activeSessions = 0,
): UsageAccountReading => ({
  accountKey,
  providerInstanceIds: [],
  windows,
  limitedUntil: null,
  activeSessions,
  lastReadingAt: at("2026-10-03T13:58:00Z"),
});

const mainWindows = [
  window("session", 100, "2026-10-03T15:30:00Z"),
  window("weekly", 60, "2026-10-05T00:00:00Z"),
];
const spareWindows = [
  window("session", 10, "2026-10-03T17:00:00Z"),
  window("weekly", 70, "2026-10-04T12:00:00Z"),
];
const workWindows = [
  window("session", 80, "2026-10-03T16:20:00Z", {
    pointsPerHour: 30,
    pace: "ahead",
    runsOutAt: at("2026-10-03T14:40:00Z"),
  }),
];
const plusWindows = [
  window("session", 20, "2026-10-03T17:00:00Z"),
  window("weekly", 40, "2026-10-06T09:00:00Z"),
];

const localReadings = [
  reading(MAIN, mainWindows),
  reading(SPARE, spareWindows),
  reading(WORK, workWindows, 2),
];
const peerReadings = [reading(PLUS, plusWindows)];

const machine = (
  environmentId: EnvironmentId,
  label: string,
  state: UsageMachine["state"] = "answered",
  lastSeenAt: string | null = "2026-10-03T14:00:00Z",
): UsageMachine => ({
  environmentId,
  label,
  state,
  lastSeenAt: lastSeenAt === null ? null : at(lastSeenAt),
});

const answer = (environmentId: EnvironmentId, body: UsageReadBody) => ({
  environmentId,
  asOf: NOW,
  status: { state: "ready", reason: null, lastIngestAt: NOW, otelReceiver: "off" } as const,
  body,
});

const fleetRead = (
  bodies: ReadonlyArray<readonly [EnvironmentId, UsageReadBody]>,
  offline: ReadonlyArray<UsageMachine> = [],
): UsageFleetRead => ({
  asOf: NOW,
  partial: offline.length > 0,
  machines: [
    ...bodies.map(([id]) => machine(id, id === LOCAL ? "devbox · biruk" : "devbox · work")),
    ...offline,
  ],
  answers: bodies.map(([id, body]) => answer(id, body)),
});

const accountsRead = (
  local: ReadonlyArray<UsageAccountReading> = localReadings,
  peer: ReadonlyArray<UsageAccountReading> = peerReadings,
  offline: ReadonlyArray<UsageMachine> = [],
) =>
  fleetRead(
    [
      [LOCAL, { _tag: "accounts", result: local }],
      [PEER, { _tag: "accounts", result: peer }],
    ],
    offline,
  );

const totals = (costUsd: number, requests = 1, unpricedRequests = 0): UsageTotals => ({
  tokens: {
    input: costUsd * 10,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheRead: 0,
    output: requests,
    reasoning: 0,
  },
  costUsd,
  costByType: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, other: costUsd },
  requests,
  unpricedRequests,
  sessions: 1,
  activeHours: 0.5,
});

const ledger = (
  groups: ReadonlyArray<readonly [key: string, totals: UsageTotals]>,
  sum: UsageTotals,
): UsageReadBody => ({
  _tag: "ledger",
  result: {
    totals: sum,
    previousTotals: null,
    groups: groups.map(([key, value]) => ({
      key,
      label: null,
      totals: value,
      latestContextTokens: null,
      compactions: null,
    })),
    series: [],
    oldestRecordAt: null,
  } satisfies UsageLedgerResult,
});

interface World {
  readonly registry?: AccountRegistrySnapshot;
  readonly poolSnapshot?: AccountPoolSnapshot;
  readonly accounts?: UsageFleetRead;
  readonly onAccountsRead?: (refreshStale: boolean) => void;
  readonly activity?: UsageFleetRead;
  readonly ledger?: (query: UsageLedgerQuery) => UsageFleetRead;
  readonly shell?: ThreadManagementService.ThreadManagementService["Service"]["getThreadShell"];
  readonly children?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly unreadable?: ReadonlyArray<string>;
  /** Threads a task delegated to a linked machine runs in; the task has no local child thread. */
  readonly remoteChildren?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly live?: Stream.Stream<PluginLiveState, PluginCardError>;
  readonly settings?: ReturnType<typeof ServerSettings.layerTest>;
}

const summaryLive = (
  pauseCandidates: ReadonlyArray<{ initiative: string; command: string | null }>,
) =>
  Stream.make({
    summary: {
      pauseCandidates: pauseCandidates.map((row) => ({
        machine: "devbox",
        account: "biruk",
        usdPerHour: 1,
        ...row,
      })),
    },
  } as unknown as PluginLiveState);

const unexpected = (what: string) => Effect.die(new Error(`unexpected ${what}`));

const world = (input: World) =>
  Layer.mergeAll(
    // A test layer that cannot build is a broken test, not an answer under test.
    Layer.orDie(input.settings ?? ServerSettings.layerTest()),
    Layer.mock(UsageFederation.UsageFederation)({
      read: ({ request, reach }: { request: UsageReadRequest; reach: string }) => {
        if (reach !== "fleet") return unexpected(`reach ${reach}`);
        if (request._tag === "accounts") {
          input.onAccountsRead?.(request.refreshStale === true);
          return Effect.succeed(input.accounts ?? accountsRead());
        }
        if (request._tag === "activity" && input.activity) return Effect.succeed(input.activity);
        if (request._tag === "ledger" && input.ledger) {
          return Effect.sync(() => input.ledger!(request.query));
        }
        return unexpected(`${request._tag} read`);
      },
    }),
    Layer.mock(AccountRegistry.AccountRegistry)({
      subscribe: () => Stream.make(input.registry ?? registry),
    }),
    input.poolSnapshot
      ? Layer.mock(AccountPoolStore)({ read: Effect.succeed(input.poolSnapshot) })
      : Layer.empty,
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      getThreadShell: input.shell ?? (() => unexpected("thread shell read")),
      listAppOwnedChildThreadIds: (threadId) => {
        if (input.unreadable?.includes(threadId)) return Effect.fail("unreadable" as never);
        const found = input.children?.[threadId];
        return found === undefined
          ? unexpected(`children of ${threadId}`)
          : Effect.succeed(found.map((id) => ThreadId.make(id)));
      },
      getThreadRecords: ((threadId: ThreadId) =>
        Effect.succeed({
          subagents: (input.remoteChildren?.[threadId] ?? []).map((id) => ({
            origin: "app_owned",
            childThreadId: null,
            remoteChild: { environmentId: "environment-remote", threadId: id, label: "Remote" },
          })),
        })) as unknown as ThreadManagementService.ThreadManagementService["Service"]["getThreadRecords"],
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(input.providers ?? []),
    }),
    Layer.mock(PluginCards.PluginCards)({
      subscribeLive: input.live ?? Stream.die("unexpected plugin summary read"),
    }),
  );

const ask = (input: Parameters<typeof usageToolAnswer>[0], stubs: World = {}) =>
  TestClock.setTime(DateTime.toEpochMillis(NOW)).pipe(
    Effect.andThen(usageToolAnswer(input)),
    Effect.provide(world(stubs)),
  );

const toolWindow = ({
  kind,
  label,
  usedPercent,
  resetsAt,
  observedAt,
  stale,
  pace,
  pointsPerHour,
  runsOutAt,
}: UsageWindowForecast) => ({
  kind,
  label,
  usedPercent,
  resetsAt,
  observedAt,
  stale,
  pace,
  pointsPerHour,
  runsOutAt,
});

describe("usageToolAnswer pools", () => {
  it.effect("returns every pool with its accounts, windows and coverage", () =>
    Effect.gen(function* () {
      const result = yield* ask({});
      const entry = (
        accountKey: AccountKey,
        label: string,
        windows: ReadonlyArray<UsageWindowForecast>,
        extra: { state?: string; limitedUntil?: DateTime.Utc; activeSessions?: number } = {},
      ) => ({
        accountKey,
        label,
        state: "available",
        limitedUntil: null,
        windows: windows.map(toolWindow),
        activeSessions: 0,
        ...extra,
      });
      assert.deepStrictEqual(result, {
        asOf: NOW,
        partial: false,
        missingMachines: [],
        pools: [
          {
            poolKey: PERSONAL_POOL,
            name: "Pro",
            provider: "codex",
            scope: "personal",
            coveredUntil: at("2026-10-04T12:00:00Z"),
            gap: null,
            headroomAt: null,
            accounts: [
              entry(MAIN, "Main", mainWindows, {
                state: "limited",
                limitedUntil: at("2026-10-03T15:30:00Z"),
              }),
              entry(SPARE, "Spare", spareWindows),
            ],
          },
          {
            poolKey: WORK_POOL,
            name: "Work",
            provider: "codex",
            scope: "work",
            coveredUntil: null,
            gap: { start: at("2026-10-03T14:40:00Z"), end: at("2026-10-03T16:20:00Z") },
            headroomAt: null,
            accounts: [entry(WORK, "Work", workWindows, { activeSessions: 2 })],
          },
          {
            poolKey: CLAUDE_POOL,
            name: null,
            provider: "claudeAgent",
            scope: "personal",
            coveredUntil: at("2026-10-06T09:00:00Z"),
            gap: null,
            headroomAt: null,
            accounts: [entry(PLUS, "Plus", plusWindows)],
          },
        ] as never,
        burning: null,
        thread: null,
        spend: null,
      });
      assert.notMatch(JSON.stringify(result), /[\w.+-]+@[\w-]+\.\w+/);
    }),
  );

  it.effect("reports each account in every pool the person put it in", () =>
    Effect.gen(function* () {
      const stamp = { by: LOCAL, at: 0 };
      const focus = AccountPoolKey.make("pool:focus");
      const rotation = AccountPoolKey.make("pool:rotation");
      const result = yield* ask(
        {},
        {
          poolSnapshot: {
            state: "ready",
            conversion: null,
            book: {
              version: 1,
              accounts: registry.accounts
                .filter(({ key }) => key === MAIN || key === SPARE)
                .map(({ key, label, icon, color }) => ({
                  key,
                  provider: "codex",
                  kind: "plan",
                  owner: "personal",
                  existence: { removed: false, stamp },
                  settings: { name: label, icon, color, stamp },
                })),
              pools: [
                { id: focus, name: "Focus" },
                { id: rotation, name: "Rotation" },
              ].map(({ id, name }) => ({
                id,
                provider: "codex",
                existence: { removed: false, replacedBy: null, stamp },
                settings: {
                  name,
                  owner: "personal",
                  switchAutomatically: true,
                  keep: DEFAULT_KEEP,
                  stamp,
                },
              })),
              memberships: [
                { poolId: focus, accountKey: MAIN },
                { poolId: rotation, accountKey: MAIN },
                { poolId: rotation, accountKey: SPARE },
              ].map((row) => ({
                ...row,
                existence: { removed: false, crossingAcceptedAt: null, stamp },
                settings: { backup: false, order: 0, keep: null, stamp },
              })),
              machineDefaults: [],
              instances: [],
            },
          },
        },
      );
      assert.deepStrictEqual(
        result.pools?.map(({ poolKey, name, accounts, coveredUntil }) => [
          poolKey,
          name,
          accounts.map(({ accountKey }) => accountKey),
          coveredUntil,
        ]),
        [
          [focus, "Focus", [MAIN], at("2026-10-05T00:00:00Z")],
          [rotation, "Rotation", [MAIN, SPARE], at("2026-10-04T12:00:00Z")],
        ],
      );
    }),
  );

  // Main burns 30 points an hour with 35 left: out at 15:10, back at 15:40. Spare has room.
  const runningOut = [
    window("session", 65, "2026-10-03T15:40:00Z", {
      pointsPerHour: 30,
      runsOutAt: at("2026-10-03T15:10:00Z"),
    }),
    window("weekly", 60, "2026-10-05T00:00:00Z"),
  ];
  it.effect.each([{ automatic: true }, { automatic: false }])(
    "reports a pool's usage gap with automatic switching set to $automatic",
    ({ automatic }) =>
      Effect.gen(function* () {
        const result = yield* ask(
          { pool: PERSONAL_POOL },
          {
            settings: ServerSettings.layerTest({ accountSwitching: { automatic } }),
            accounts: accountsRead(
              [reading(MAIN, runningOut, 1), reading(SPARE, spareWindows)],
              [],
            ),
          },
        );
        assert.deepStrictEqual(
          [result.pools![0]!.coveredUntil, result.pools![0]!.gap],
          [null, { start: at("2026-10-03T15:10:00Z"), end: at("2026-10-03T15:40:00Z") }],
        );
      }),
  );

  it.effect("refuses when the switching rules cannot be read", () =>
    Effect.gen(function* () {
      const failure = yield* ask(
        {},
        {
          settings: Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.fail({ _tag: "ServerSettingsError" } as never),
          }),
        },
      ).pipe(Effect.flip);
      assert.strictEqual(failure.code, "orchestration_error");
    }),
  );

  const full = [window("session", 100, "2026-10-03T15:00:00Z")];
  const part = [window("session", 10, "2026-10-03T15:00:00Z")];
  it.effect.each<{
    name: string;
    statuses: ReadonlyArray<AccountSignInStatus>;
    windows: ReadonlyArray<UsageWindowForecast> | null;
    state: string;
  }>([
    {
      name: "every sign-in dead",
      statuses: ["expired", "signedOut"],
      windows: part,
      state: "signInNeeded",
    },
    { name: "dead and also full", statuses: ["mismatch"], windows: full, state: "signInNeeded" },
    {
      name: "one sign-in alive, full",
      statuses: ["expired", "signedIn"],
      windows: full,
      state: "limited",
    },
    { name: "no reading", statuses: ["signedIn"], windows: null, state: "unknown" },
    { name: "only unverified", statuses: ["unknown", "expired"], windows: part, state: "unknown" },
    {
      name: "unverified beside expiring",
      statuses: ["unknown", "expiring"],
      windows: part,
      state: "available",
    },
    { name: "signed in elsewhere only", statuses: [], windows: part, state: "available" },
  ])("marks an account $state when $name", ({ statuses, windows, state }) =>
    Effect.gen(function* () {
      const result = yield* ask(
        { pool: WORK_POOL },
        {
          registry: {
            ...registry,
            signIns: statuses.map((status, index) => signIn(WORK, `codex_${index}`, status)),
          },
          accounts: accountsRead(windows === null ? [] : [reading(WORK, windows)], []),
        },
      );
      assert.strictEqual(result.pools![0]!.accounts[0]!.state, state);
    }),
  );

  it.effect.each<{ percent: number; personal: string; work: string; claude: string }>([
    // Main is full until 15:30 with 40% of its week left; Spare has 30% of its week until 12:00.
    {
      percent: 50,
      personal: "2026-10-04T12:00:00Z",
      work: "2026-10-03T16:20:00Z",
      claude: "2026-10-03T14:00:00Z",
    },
    {
      percent: 1,
      personal: "2026-10-03T14:00:00Z",
      work: "2026-10-03T14:00:00Z",
      claude: "2026-10-03T14:00:00Z",
    },
    {
      percent: 100,
      personal: "2026-10-04T12:00:00Z",
      work: "2026-10-03T16:20:00Z",
      claude: "2026-10-06T09:00:00Z",
    },
  ])("finds when each pool has $percent% left", ({ percent, personal, work, claude }) =>
    Effect.gen(function* () {
      const result = yield* ask({ headroomPercent: percent });
      assert.deepStrictEqual(
        result.pools!.map((entry) => entry.headroomAt),
        [at(personal), at(work), at(claude)],
      );
    }),
  );

  it.effect.each([
    { name: "a headroom below 1", input: { headroomPercent: 0 }, message: /1 to 100/ },
    { name: "a headroom above 100", input: { headroomPercent: 101 }, message: /1 to 100/ },
    {
      name: "an unknown pool",
      input: { pool: AccountPoolKey.make("claudeAgent") },
      message: /claudeAgent:personal/,
    },
  ])("refuses $name", ({ input, message }) =>
    Effect.gen(function* () {
      const failure = yield* ask(input).pipe(Effect.flip);
      assert.strictEqual(failure.code, "invalid_request");
      assert.match(failure.message, message);
    }),
  );

  it.effect.each<{ name: string; input: Parameters<typeof ask>[0]; refreshStale: boolean }>([
    { name: "limits", input: {}, refreshStale: true },
    {
      name: "spend and limits",
      input: { spend: { groupBy: "model", range: "24h" }, headroomPercent: 20 },
      refreshStale: true,
    },
    {
      name: "spend only",
      input: { spend: { groupBy: "model", range: "24h" } },
      refreshStale: false,
    },
  ])("asks for new limits when they are part of the answer: $name", ({ input, refreshStale }) =>
    Effect.gen(function* () {
      const asked: Array<boolean> = [];
      yield* ask(input, {
        onAccountsRead: (value) => asked.push(value),
        ledger: () => fleetRead([[LOCAL, ledger([], totals(0, 0))]]),
      });
      assert.deepEqual(asked, [refreshStale]);
    }),
  );

  it.effect("lists a machine that missed any read with its last-seen time", () =>
    Effect.gen(function* () {
      const laptop = machine(LAPTOP, "MacBook", "offline", "2026-10-03T11:00:00Z");
      const result = yield* ask(
        { spend: { groupBy: "model", range: "24h" } },
        { ledger: () => fleetRead([[LOCAL, ledger([], totals(0, 0))]], [laptop]) },
      );
      assert.isTrue(result.partial);
      assert.deepStrictEqual(result.missingMachines, [
        { label: "MacBook", lastSeenAt: at("2026-10-03T11:00:00Z") },
      ]);
    }),
  );
});

const consumer = (kind: UsageConsumer["kind"], key: string): UsageConsumer => ({
  kind,
  key,
  label: null,
  threadId: null,
  initiative: kind === "initiative" ? key : null,
});

const row = (
  who: UsageConsumer,
  accountKey: AccountKey,
  windowCostUsd: number,
  costPerHourUsd: number,
  activeSessions = 1,
): UsageActivityResult["rows"][number] => ({
  consumer: who,
  accounts: [{ accountKey, windowCostUsd, costPerHourUsd }],
  activeSessions,
});

const checkout = consumer("initiative", "checkout");
const homebase = consumer("initiative", "homebase");
const chat = consumer("thread", "thread-chat");
const rollout = consumer("initiative", "rollout");

const activityBody = (rows: UsageActivityResult["rows"]): UsageReadBody => ({
  _tag: "activity",
  result: { windows: [], rows },
});

const activity = fleetRead([
  [
    LOCAL,
    activityBody([
      row(homebase, WORK, 3, 1),
      row(chat, WORK, 1, 9),
      row(checkout, WORK, 4, 3),
      row(rollout, PLUS, 5, 2),
    ]),
  ],
  [PEER, activityBody([row(checkout, WORK, 2, 1)])],
]);

const burning = (
  who: UsageConsumer,
  poolKey: AccountPoolKey,
  windowSharePercent: number,
  costPerHourUsd: number,
  extra: { activeSessions?: number; pauseCandidate?: boolean; pauseCommand?: string } = {},
) => ({
  consumer: who,
  poolKey,
  windowSharePercent,
  estimated: true as const,
  costPerHourUsd,
  activeSessions: 1,
  pauseCandidate: false,
  pauseCommand: null,
  ...extra,
});

describe("usageToolAnswer burning", () => {
  it.effect("ranks consumers per pool and marks the pause candidate on the gapped pool", () =>
    Effect.gen(function* () {
      const result = yield* ask(
        { burning: true },
        {
          activity,
          live: summaryLive([
            { initiative: "checkout", command: "dp pause checkout" },
            { initiative: "homebase", command: null },
            { initiative: "thread-chat", command: "dp pause thread-chat" },
          ]),
        },
      );
      assert.deepStrictEqual(result.burning, [
        burning(checkout, WORK_POOL, 60, 4, {
          activeSessions: 2,
          pauseCandidate: true,
          pauseCommand: "dp pause checkout",
        }),
        burning(homebase, WORK_POOL, 30, 1),
        // Spends faster than checkout, but only an initiative can be paused.
        burning(chat, WORK_POOL, 10, 9),
        burning(rollout, CLAUDE_POOL, 100, 2),
      ]);
    }),
  );

  it.effect("stops waiting for a plugin summary that is never published", () =>
    Effect.gen(function* () {
      const subscribed = yield* Deferred.make<void>();
      const never = Stream.fromEffect(
        Deferred.succeed(subscribed, undefined).pipe(Effect.andThen(Effect.never)),
      );
      const answer = yield* ask({ burning: true, pool: WORK_POOL }, { activity, live: never }).pipe(
        Effect.forkChild,
      );
      yield* Deferred.await(subscribed);
      yield* TestClock.adjust("2 seconds");
      const result = yield* Fiber.join(answer);
      assert.deepStrictEqual(
        result.burning!.map((entry) => [entry.consumer.key, entry.pauseCommand]),
        [
          ["checkout", null],
          ["homebase", null],
          ["thread-chat", null],
        ],
      );
    }),
  );

  it.effect("answers without pause commands when the plugin summary cannot be read", () =>
    Effect.gen(function* () {
      const result = yield* ask(
        { burning: true, pool: WORK_POOL },
        { activity, live: Stream.fail(new PluginCardError({ reason: "dp-failed" })) },
      );
      assert.deepStrictEqual(
        result.burning!.map((entry) => [entry.consumer.key, entry.pauseCommand]),
        [
          ["checkout", null],
          ["homebase", null],
          ["thread-chat", null],
        ],
      );
    }),
  );
});

const THREAD = ThreadId.make("thread-1");
const RESET = "2026-10-03T16:20:00.000Z";

const shell = (overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
  ({
    id: THREAD,
    providerInstanceId: ProviderInstanceId.make("codex_work"),
    latestRunId: "run-2",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: RESET,
    ...overrides,
  }) as OrchestrationV2ThreadShell;

const limitedProvider = {
  instanceId: ProviderInstanceId.make("codex_work"),
  driver: ProviderDriverKind.make("codex"),
  usageLimits: {
    checkedAt: "2026-10-03T13:59:00.000Z",
    windows: [
      { id: "five_hour", kind: "session", label: "5-hour", usedPercent: 100, resetsAt: RESET },
    ],
  },
} as unknown as ServerProvider;

const recovery = (overrides: object = {}) =>
  ({ runId: "run-2", resetAt: RESET, autoResume: true, ...overrides }) as NonNullable<
    OrchestrationV2ThreadShell["limitRecovery"]
  >;

const askThread = (stubs: World) =>
  ask(
    { threadId: THREAD },
    {
      providers: [limitedProvider],
      shell: (id) => (id === THREAD ? Effect.succeed(shell()) : unexpected(`shell ${id}`)),
      ...stubs,
    },
  );

it.effect("merges one Claude week across machines with different reset precision", () =>
  Effect.gen(function* () {
    const earlier = {
      accountKey: PLUS,
      resetsAt: at("2026-10-02T07:59:59.600Z"),
      leftPercent: 60,
      sampleAgeMs: 59_800,
    };
    const latest = {
      accountKey: PLUS,
      resetsAt: at("2026-10-02T08:00:00.000Z"),
      leftPercent: 15,
      sampleAgeMs: 60_000,
    };
    const fleet = accountsRead();
    const accounts = {
      ...fleet,
      answers: fleet.answers.map((machine) => ({
        ...machine,
        expiredAllowance: [machine.environmentId === LOCAL ? earlier : latest],
      })),
    };
    const result = yield* askThread({ accounts });
    assert.deepStrictEqual(result.expiredAllowance, [latest]);
  }),
);

describe("usageToolAnswer thread", () => {
  it.effect(
    "keeps confirmed limits across machines and reports the closest weekly sample per account",
    () =>
      Effect.gen(function* () {
        const until = at("2026-10-05T12:00:00Z");
        const resetsAt = at("2026-10-02T12:00:00Z");
        const limit = {
          accountKey: WORK,
          windowId: "secondary",
          modelIds: null,
          until,
          confirmedAt: at("2026-10-03T12:00:00Z"),
        };
        const best = { accountKey: WORK, resetsAt, leftPercent: 12.5, sampleAgeMs: 60_000 };
        const another = { ...best, accountKey: MAIN };
        const accounts = {
          ...accountsRead(),
          answers: [
            {
              ...answer(LOCAL, { _tag: "accounts", result: localReadings }),
              expiredAllowance: [best, { ...another, sampleAgeMs: 120_000, leftPercent: 91 }],
            },
            {
              ...answer(PEER, {
                _tag: "accounts",
                result: [{ ...reading(WORK, []), confirmedLimits: [limit], limitedUntil: until }],
              }),
              expiredAllowance: [{ ...best, leftPercent: 60, sampleAgeMs: 90_000 }, another],
            },
          ],
        };
        const result = yield* askThread({ accounts, providers: [] });
        assert.deepStrictEqual(result.thread?.limitedUntil, until);
        const account = result.pools?.find((pool) => pool.poolKey === WORK_POOL)?.accounts[0];
        assert.deepStrictEqual([account?.state, account?.limitedUntil], ["limited", until]);
        assert.deepStrictEqual(result.expiredAllowance, [best, another]);
        const scoped = yield* ask({ pool: WORK_POOL }, { accounts });
        assert.deepStrictEqual(scoped.expiredAllowance, [best]);
      }),
  );

  it.effect("returns a limited thread's account and reset; a one-account pool cannot switch", () =>
    Effect.gen(function* () {
      const result = yield* askThread({});
      assert.deepStrictEqual(result.thread, {
        threadId: THREAD,
        accountKey: WORK,
        limitedUntil: at(RESET),
        canSwitch: false,
        recoveryState: "waitingForReset",
      });
    }),
  );

  it.effect.each<{
    name: string;
    canSwitch: boolean;
    shell?: Partial<OrchestrationV2ThreadShell>;
    automatic?: boolean;
    spare?: AccountSignInStatus;
    spareUsed?: number;
  }>([
    { name: "another eligible account", canSwitch: true },
    {
      name: "a pinned thread",
      canSwitch: false,
      shell: { accountMode: { _tag: "pinned", accountKey: MAIN } },
    },
    { name: "switching off", canSwitch: false, automatic: false },
    { name: "the other sign-in expired", canSwitch: false, spare: "expired" },
    { name: "the other account limited", canSwitch: false, spareUsed: 100 },
  ])(
    "reports canSwitch $canSwitch with $name",
    ({ canSwitch, shell: overrides, automatic = true, spare = "signedIn", spareUsed = 10 }) =>
      Effect.gen(function* () {
        const onMain = shell({
          providerInstanceId: ProviderInstanceId.make("codex_main"),
          ...overrides,
        });
        const result = yield* askThread({
          shell: () => Effect.succeed(onMain),
          settings: ServerSettings.layerTest({ accountSwitching: { automatic } }),
          registry: {
            ...registry,
            signIns: [signIn(MAIN, "codex_main"), signIn(SPARE, "codex_spare", spare)],
          },
          accounts: accountsRead(
            [reading(SPARE, [window("session", spareUsed, "2026-10-03T17:00:00Z")])],
            [],
          ),
        });
        assert.strictEqual(result.thread!.canSwitch, canSwitch);
      }),
  );

  it.effect("reports canSwitch true for a Claude thread with another eligible account", () =>
    Effect.gen(function* () {
      const result = yield* askThread({
        shell: () =>
          Effect.succeed(shell({ providerInstanceId: ProviderInstanceId.make("claude_plus") })),
        settings: ServerSettings.layerTest({ accountSwitching: { automatic: true } }),
        registry: twoClaudeAccounts,
        accounts: accountsRead([], [reading(CLAUDE_SPARE, spareWindows)]),
      });
      assert.strictEqual(result.thread!.canSwitch, true);
    }),
  );

  it.effect("names the account the instance is actually signed into", () =>
    Effect.gen(function* () {
      const result = yield* askThread({
        registry: { ...registry, signIns: [signIn(WORK, "codex_work", "mismatch", SPARE)] },
      });
      assert.strictEqual(result.thread!.accountKey, SPARE);
    }),
  );

  it.effect("names a signed-in account the registry has no entry for", () =>
    Effect.gen(function* () {
      const stranger = AccountKey.make("codex:stranger");
      const result = yield* askThread({
        registry: { ...registry, signIns: [signIn(WORK, "codex_work", "mismatch", stranger)] },
      });
      assert.strictEqual(result.thread!.accountKey, stranger);
    }),
  );

  it.effect.each<{ name: string; shell: Partial<OrchestrationV2ThreadShell>; state: string }>([
    {
      name: "no failure",
      shell: { lastErrorClass: null, limitRecovery: recovery() },
      state: "none",
    },
    {
      name: "another failure",
      shell: { lastErrorClass: "transport_error", limitRecovery: recovery() },
      state: "none",
    },
    { name: "resume armed", shell: { limitRecovery: recovery() }, state: "resumeScheduled" },
    {
      name: "resume off",
      shell: { limitRecovery: recovery({ autoResume: false }) },
      state: "waitingForReset",
    },
    {
      name: "resume for an older run",
      shell: { limitRecovery: recovery({ runId: "run-1" }) },
      state: "waitingForReset",
    },
    {
      name: "resume for an older reset",
      shell: { limitRecovery: recovery({ resetAt: "2026-10-03T11:00:00.000Z" }) },
      state: "waitingForReset",
    },
  ])("reports recovery as $state with $name", ({ shell: overrides, state }) =>
    Effect.gen(function* () {
      const result = yield* askThread({ shell: () => Effect.succeed(shell(overrides)) });
      assert.strictEqual(result.thread!.recoveryState, state);
    }),
  );

  it.effect.each([
    { name: "a thread that does not exist", read: Effect.succeed(null), code: "thread_not_found" },
    {
      name: "a thread that cannot be read",
      read: Effect.fail({ _tag: "OrchestratorProjectionError" } as never),
      code: "orchestration_error",
    },
  ])("refuses $name", ({ read, code }) =>
    Effect.gen(function* () {
      const failure = yield* askThread({ shell: () => read }).pipe(Effect.flip);
      assert.strictEqual(failure.code, code);
    }),
  );
});

describe("usageToolAnswer spend", () => {
  it.effect("totals spend by initiative over 7 days as the sum of its groups", () =>
    Effect.gen(function* () {
      const result = yield* ask(
        { spend: { groupBy: "initiative", range: "7d" } },
        {
          ledger: (query) => {
            assert.deepStrictEqual(query, {
              start: at("2026-09-26T14:00:00Z"),
              end: NOW,
              bucket: "day",
              groupBy: "initiative",
              filter: {},
              compareWithPrevious: false,
            });
            return fleetRead([
              [
                LOCAL,
                ledger(
                  [
                    ["checkout", totals(5, 2)],
                    ["none", totals(1, 1, 1)],
                  ],
                  { ...totals(6, 3, 1), sessions: 2, activeHours: 1 },
                ),
              ],
              [PEER, ledger([["checkout", totals(2, 1, 1)]], totals(2, 1, 1))],
            ]);
          },
        },
      );
      const group = (key: string, value: UsageTotals, costSource: string) => ({
        key,
        label: null,
        totals: value,
        costSource,
        children: null,
      });
      const checkoutTotals = {
        ...totals(7, 3, 1),
        sessions: 2,
        activeHours: 1,
      };
      assert.deepStrictEqual(result.spend, {
        range: "7d",
        groupBy: "initiative",
        totals: { ...totals(8, 4, 2), sessions: 3, activeHours: 1.5 },
        groups: [
          group("checkout", checkoutTotals, "mixed"),
          group("none", totals(1, 1, 1), "unpriced"),
        ] as never,
      });
    }),
  );

  it.effect("folds everything past the 19 costliest groups into other", () =>
    Effect.gen(function* () {
      // Costs 25 down to 1, so the six cheapest (6..1) fold into one group of 21.
      const groups = Array.from(
        { length: 25 },
        (_, index) => [`model-${25 - index}`, totals(25 - index)] as const,
      );
      const result = yield* ask(
        { spend: { groupBy: "model", range: "30d" } },
        { ledger: () => fleetRead([[LOCAL, ledger(groups, totals(325, 25))]]) },
      );
      const spend = result.spend!;
      assert.strictEqual(spend.groups.length, 20);
      assert.strictEqual(spend.groups[18]!.key, "model-7");
      assert.strictEqual(spend.groups[19]!.key, "other");
      assert.strictEqual(spend.groups[19]!.totals.costUsd, 21);
      assert.strictEqual(spend.groups[19]!.totals.requests, 6);
      assert.strictEqual(spend.groups[19]!.costSource, "modelPriced");
    }),
  );

  it.effect.each([
    { range: "5h" as const, start: "2026-10-03T09:00:00Z", bucket: "hour" },
    { range: "24h" as const, start: "2026-10-02T14:00:00Z", bucket: "hour" },
    { range: "30d" as const, start: "2026-09-03T14:00:00Z", bucket: "day" },
  ])("reads $range back from now with the asked filters", ({ range, start, bucket }) =>
    Effect.gen(function* () {
      const seen: Array<UsageLedgerQuery> = [];
      yield* ask(
        { spend: { groupBy: "source", range, initiative: "checkout", threadId: THREAD } },
        {
          ledger: (query) => {
            seen.push(query);
            return fleetRead([[LOCAL, ledger([], totals(0, 0))]]);
          },
        },
      );
      assert.deepStrictEqual(seen, [
        {
          start: at(start),
          end: NOW,
          bucket: bucket as "hour" | "day",
          groupBy: "source",
          filter: { initiatives: ["checkout"], threadIds: [THREAD] },
          compareWithPrevious: false,
        },
      ]);
    }),
  );

  it.effect.each<{ name: string; extra: UsageToolInput; withPools: boolean }>([
    { name: "a bare spend question", extra: {}, withPools: false },
    { name: "spend with a pool named", extra: { pool: PERSONAL_POOL }, withPools: true },
    { name: "spend with headroom asked", extra: { headroomPercent: 20 }, withPools: true },
  ])("returns limit windows for $name only when asked", ({ extra, withPools }) =>
    Effect.gen(function* () {
      const result = yield* ask(
        { ...extra, spend: { groupBy: "model", range: "24h" } },
        {
          ledger: () => fleetRead([[LOCAL, ledger([], totals(0, 0))]]),
          accounts: {
            ...accountsRead(),
            answers: [
              {
                ...accountsRead().answers[0]!,
                expiredAllowance: [
                  {
                    accountKey: MAIN,
                    resetsAt: at("2026-10-02T08:00:00Z"),
                    leftPercent: 15,
                    sampleAgeMs: 60_000,
                  },
                ],
              },
            ],
          },
        },
      );
      assert.strictEqual(result.pools !== null, withPools);
      assert.deepStrictEqual(
        result.expiredAllowance,
        withPools
          ? [
              {
                accountKey: MAIN,
                resetsAt: at("2026-10-02T08:00:00Z"),
                leftPercent: 15,
                sampleAgeMs: 60_000,
              },
            ]
          : undefined,
      );
      assert.strictEqual(
        result.hint,
        withPools
          ? undefined
          : "No limit windows on a spend-only call. Omit `spend` for every pool, or pass `pool` beside it for one.",
      );
    }),
  );

  it.effect("adds delegated threads' requests beside a thread group, null when unknown", () =>
    Effect.gen(function* () {
      const result = yield* ask(
        { spend: { groupBy: "thread", range: "24h", initiative: "checkout" } },
        {
          children: { "thread-parent": ["child-1"], "thread-solo": [] },
          remoteChildren: { "thread-parent": ["child-2"] },
          unreadable: ["thread-peer"],
          ledger: (query) => {
            if (query.filter.threadIds === undefined) {
              return fleetRead([
                [
                  LOCAL,
                  ledger(
                    [
                      ["thread-parent", totals(9)],
                      ["thread-solo", totals(4)],
                      ["thread-peer", totals(2)],
                      ["none", totals(1)],
                    ],
                    totals(16, 4),
                  ),
                ],
              ]);
            }
            assert.deepStrictEqual(query.filter, {
              initiatives: ["checkout"],
              threadIds: ["child-1", "child-2"],
            });
            assert.strictEqual(query.groupBy, "thread");
            return fleetRead([
              [LOCAL, ledger([["child-1", totals(2)]], totals(2))],
              [PEER, ledger([["child-2", totals(3)]], totals(3))],
            ]);
          },
        },
      );
      assert.deepStrictEqual(
        result.spend!.groups.map((group) => [
          group.key,
          group.totals.costUsd,
          "own" in group,
          group.children?.costUsd ?? null,
          group.children?.requests ?? null,
        ]),
        [
          ["thread-parent", 9, false, 5, 2],
          ["thread-solo", 4, false, 0, 0],
          ["thread-peer", 2, false, null, null],
          ["none", 1, false, null, null],
        ],
      );
      assert.strictEqual(result.spend!.totals.costUsd, 16);
      assert.include(result.hint, "dispatch's workers and reviews");
    }),
  );
});
