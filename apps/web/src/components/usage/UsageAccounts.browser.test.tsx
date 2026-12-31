import { DEFAULT_KEEP, type AccountPoolBook } from "@t3tools/contracts/accountPools";
import {
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  type AccountSwitchingSettings,
  type AccountSwitchRecord,
} from "@t3tools/contracts/accountSwitching";
import {
  AccountKey,
  AccountPoolKey,
  type AccountColor,
  type AccountIconName,
  type AccountRegistrySnapshot,
  type AccountSignInStatus,
} from "@t3tools/contracts/accounts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type {
  UsageAccountReading,
  UsageActivityResult,
  UsageConsumer,
  UsageMachine,
  UsageWindowForecast,
  UsageWindowQuery,
  UsageWindowResult,
} from "@t3tools/contracts/usageLedger";
import type {
  AccountFleet,
  AccountFleetAccount,
  AccountFleetSignIn,
} from "@t3tools/shared/accountRegistry";
import { syncPoolBooks } from "@t3tools/client-runtime/state/accountPools";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, clickWithFakeTimers, fakeTimers, render } from "../../../test/render";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import { coarsePointer } from "../settings/accountPools/testkit/phone";
import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { accountPools } from "../../state/accountPools";
import { accountEnvironment } from "../../state/accounts";
import type { AccountSwitchListView } from "../../state/accountSwitchList";
import type { UsageFleetView } from "../../state/usageInsights";

const devboxId = vi.hoisted(() => "devbox-biruk");
const state = vi.hoisted(() => ({
  book: null as AccountPoolBook | null,
  accounts: null as unknown,
  activity: null as unknown,
  window: (() => null) as (query: unknown) => unknown,
  refreshAccountReads: vi.fn(),
  accountFleet: null as unknown,
  presentations: new Map<string, unknown>(),
  threadRefs: [] as ReadonlyArray<unknown>,
  canManage: true,
  dialogs: [] as Array<{ readonly open: boolean; readonly mode: unknown }>,
  switchList: null as unknown,
  switchListArgs: [] as Array<readonly [unknown, unknown]>,
  refreshSwitchList: vi.fn(),
  rules: null as unknown,
  rulesConnected: true,
  updateRules: vi.fn(),
}));

vi.mock(import("../../state/usageInsights"), async (original) => ({
  ...(await original()),
  useUsageAccounts: (() => state.accounts) as never,
  useUsageActivity: (() => state.activity) as never,
  useUsageWindow: ((_ids: unknown, query: unknown) => state.window(query)) as never,
  useUsageWindows: ((_ids: unknown, queries: ReadonlyArray<unknown>) =>
    queries.map((query) => state.window(query))) as never,
  refreshAccountReads: state.refreshAccountReads as never,
}));
vi.mock(import("../../state/accounts"), async (original) => {
  const actual = await original();
  const allowed = Atom.make(() => state.canManage).pipe(Atom.setIdleTTL(0));
  return {
    ...actual,
    useAccountFleet: (() => state.accountFleet) as never,
    accountEnvironment: {
      ...actual.accountEnvironment,
      update: { ...actual.accountEnvironment.update, permissionAtom: () => allowed },
    } as never,
  };
});
vi.mock(import("../../state/presentation"), async (original) => {
  const actual = await original();
  const presentationsAtom = Atom.make(() => state.presentations).pipe(Atom.setIdleTTL(0));
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom,
      presentationsWithProvidersAtom: presentationsAtom,
    } as never,
  };
});
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useThreadRefs: (() => state.threadRefs) as never,
}));
vi.mock(import("../../state/accountSwitchList"), async (original) => ({
  ...(await original()),
  useAccountSwitchList: ((environmentIds: unknown, input: unknown) => {
    state.switchListArgs.push([environmentIds, input]);
    return state.switchList;
  }) as never,
  refreshAccountSwitchList: state.refreshSwitchList as never,
}));
vi.mock(import("../settings/accountsSettingsView"), async (original) => ({
  ...(await original()),
  useSwitchingRulesSource: (() => ({
    sourceId: devboxId,
    settings: state.rules,
    connected: state.rulesConnected,
    loading: false,
    error: null,
  })) as never,
}));
vi.mock(import("../../state/accountSwitching"), async (original) => ({
  ...(await original()),
  useUpdateAccountSwitchingSettings: (() => state.updateRules) as never,
}));
vi.mock(import("../settings/AddAccountDialog"), async (original) => ({
  ...(await original()),
  AddAccountDialog: ((props: { readonly open: boolean; readonly mode: unknown }) => {
    state.dialogs.push({ open: props.open, mode: props.mode });
    return props.open ? <div role="dialog" aria-label="Sign in again dialog" /> : null;
  }) as never,
}));

import { UsageAccountsView, type AccountsFrame } from "./UsageAccountsView";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const NOW = Date.parse("2026-12-17T14:05:00Z");
const devbox = EnvironmentId.make("devbox-biruk");
const devboxWork = EnvironmentId.make("devbox-work");
const macbook = EnvironmentId.make("macbook");
const created = (minute: number) => at(`2026-11-01T00:${String(minute).padStart(2, "0")}:00Z`);
// Work's organization; no view may print it.
const WORK_ORG = "org-acme-holdings";

const signIn = (
  accountKey: string,
  environmentId: EnvironmentId,
  instanceId: string,
  status: AccountSignInStatus = "signedIn",
): AccountFleetSignIn => ({
  environmentId,
  instanceId: ProviderInstanceId.make(instanceId),
  accountKey: AccountKey.make(accountKey),
  origin: "addAccount",
  status,
  mismatchKind: status === "mismatch" ? "otherOrganization" : null,
  observedAccountKey: null,
  loginExpiresAt: status === "expired" ? at("2026-12-16T21:10:00Z") : null,
  boundaryOverride: false,
  eligibleForAutomatic: status === "signedIn",
  checkedAt: null,
});

const account = (
  key: string,
  label: string,
  provider: "claudeAgent" | "codex",
  plan: string,
  color: AccountColor,
  icon: AccountIconName,
  order: number,
  signIns: ReadonlyArray<AccountFleetSignIn>,
  organizationId: string | null = null,
): AccountFleetAccount => ({
  key: AccountKey.make(key),
  provider,
  organizationId,
  planKind: organizationId === null ? "individual" : "organization",
  plan,
  scope: organizationId === null ? "personal" : "work",
  label: label as AccountFleetAccount["label"],
  icon,
  color,
  poolOverride: null,
  createdAt: created(order),
  updatedAt: created(order),
  signIns,
});

const fleetWith = (workSignIns?: ReadonlyArray<AccountFleetSignIn>): AccountFleet => ({
  machines: [],
  pools: [],
  accounts: [
    account("acct-main", "Main", "claudeAgent", "max", "#9a5bd8", "house", 1, [
      signIn("acct-main", devbox, "claude-main"),
    ]),
    account("acct-spare", "Spare", "claudeAgent", "max", "#4f7ee0", "leaf", 2, [
      signIn("acct-spare", devbox, "claude-spare"),
    ]),
    account(
      "acct-work",
      "Work",
      "claudeAgent",
      "team",
      "#c2569a",
      "briefcase",
      3,
      workSignIns ?? [signIn("acct-work", devboxWork, "claude-work")],
      WORK_ORG,
    ),
    account("acct-pro", "Pro", "codex", "pro", "#1597a6", "zap", 4, [
      signIn("acct-pro", devbox, "codex-pro"),
    ]),
    account("acct-plus", "Plus", "codex", "plus", "#737a96", "feather", 5, [
      signIn("acct-plus", devbox, "codex-plus", "expired"),
    ]),
  ],
});

const window = (
  kind: "session" | "weekly",
  usedPercent: number,
  resetsAt: string,
  patch: Partial<UsageWindowForecast> = {},
): UsageWindowForecast => ({
  windowId: kind === "session" ? "five_hour" : "seven_day",
  kind,
  label: kind === "session" ? "5-hour" : "Weekly",
  usedPercent,
  resetsAt: at(resetsAt),
  windowDurationMins: kind === "session" ? 300 : 10_080,
  observedAt: at("2026-12-17T14:04:00Z"),
  stale: false,
  pointsPerHour: null,
  pace: null,
  runsOutAt: null,
  unusedAtResetPercent: null,
  ...patch,
});

const reading = (
  key: string,
  windows: ReadonlyArray<UsageWindowForecast>,
  activeSessions: number,
): UsageAccountReading => ({
  accountKey: AccountKey.make(key),
  providerInstanceIds: [],
  windows,
  limitedUntil: null,
  activeSessions,
  lastReadingAt: at("2026-12-17T14:04:00Z"),
});

// Thursday 14:05 as the mock draws it, with switching off: only Work runs out before its reset.
const readings: ReadonlyArray<UsageAccountReading> = [
  reading(
    "acct-main",
    [
      window("session", 88, "2026-12-17T15:40:00Z", { pointsPerHour: 6, unusedAtResetPercent: 2 }),
      window("weekly", 71, "2026-12-18T09:00:00Z", { pointsPerHour: 1 }),
    ],
    9,
  ),
  reading(
    "acct-spare",
    [
      window("session", 12, "2026-12-17T18:10:00Z", { pointsPerHour: 0, unusedAtResetPercent: 88 }),
      window("weekly", 38, "2026-12-21T11:00:00Z", { pointsPerHour: 0, unusedAtResetPercent: 20 }),
    ],
    0,
  ),
  reading(
    "acct-work",
    [
      window("session", 91, "2026-12-17T16:20:00Z", {
        pointsPerHour: 15.4,
        runsOutAt: at("2026-12-17T14:40:00Z"),
      }),
      window("weekly", 53, "2026-12-20T22:00:00Z", { pointsPerHour: 1 }),
    ],
    7,
  ),
  reading(
    "acct-pro",
    [
      window("session", 22, "2026-12-17T17:55:00Z", { pointsPerHour: 3, unusedAtResetPercent: 67 }),
      window("weekly", 28, "2026-12-22T08:00:00Z", {
        pointsPerHour: 0.5,
        unusedAtResetPercent: 20,
      }),
    ],
    2,
  ),
  reading(
    "acct-plus",
    [
      window("weekly", 58, "2026-12-23T08:00:00Z", {
        stale: true,
        observedAt: at("2026-12-16T21:10:00Z"),
      }),
    ],
    0,
  ),
];

const consumer = (
  kind: UsageConsumer["kind"],
  key: string,
  patch: Partial<UsageConsumer> = {},
): UsageConsumer => ({ kind, key, label: null, threadId: null, initiative: null, ...patch });
const on = (accountKey: string, windowCostUsd: number, costPerHourUsd: number) => ({
  accountKey: AccountKey.make(accountKey),
  windowCostUsd,
  costPerHourUsd,
});
const coordinator = consumer("coordinator", "personal", {
  label: "Personal coordinator",
  threadId: ThreadId.make("thread-coordinator"),
});
const refactor = consumer("thread", "thread-refactor", {
  label: "Refactor the usage ledger reader",
  threadId: ThreadId.make("thread-refactor"),
});
const activity: UsageActivityResult = {
  windows: [],
  rows: [
    {
      consumer: consumer("initiative", "account-fleet"),
      accounts: [on("acct-main", 41, 9.8)],
      activeSessions: 6,
    },
    { consumer: coordinator, accounts: [on("acct-main", 14, 2.1)], activeSessions: 1 },
    { consumer: refactor, accounts: [on("acct-main", 12, 2)], activeSessions: 1 },
    {
      consumer: consumer("terminal", "~/dev/homebase"),
      accounts: [on("acct-main", 9, 1.6)],
      activeSessions: 1,
    },
    {
      consumer: consumer("unknown", "unknown"),
      accounts: [on("acct-main", 9, 0)],
      activeSessions: 0,
    },
    {
      consumer: consumer("initiative", "checkout-retries"),
      accounts: [on("acct-work", 52, 11.2)],
      activeSessions: 5,
    },
    {
      consumer: consumer("coordinator", "work", { label: "Work coordinator" }),
      accounts: [on("acct-work", 5, 1.4)],
      activeSessions: 1,
    },
    {
      consumer: consumer("thread", "thread-retry", { label: "Retry policy for card declines" }),
      accounts: [on("acct-work", 6, 0.9)],
      activeSessions: 1,
    },
    {
      consumer: consumer("thread", "thread-theme", { label: "Port the theme script" }),
      accounts: [on("acct-pro", 9, 1)],
      activeSessions: 1,
    },
    {
      consumer: consumer("thread", "thread-docs", { label: "Fix the docs link checker" }),
      accounts: [on("acct-pro", 1, 0.75)],
      activeSessions: 1,
    },
  ],
};

// Main's window opened at 10:40 and is 88% used, so 88 points are shared by cost ($44 in all).
const mainWindow: UsageWindowResult = {
  accountKey: AccountKey.make("acct-main"),
  windowId: "five_hour",
  since: at("2026-12-17T10:40:00Z"),
  until: at("2026-12-17T15:40:00Z"),
  startUsedPercent: 0,
  currentUsedPercent: 88,
  observedAt: at("2026-12-17T14:04:00Z"),
  contributors: [
    { consumer: consumer("unknown", "unknown"), costUsd: 4.5, tokens: 1 },
    { consumer: consumer("initiative", "account-fleet"), costUsd: 20.5, tokens: 1 },
    { consumer: coordinator, costUsd: 7, tokens: 1 },
    { consumer: refactor, costUsd: 6, tokens: 1 },
    { consumer: consumer("terminal", "~/dev/homebase"), costUsd: 4.5, tokens: 1 },
    { consumer: consumer("textGeneration", "textGeneration"), costUsd: 1.5, tokens: 1 },
  ],
};

const sessionWindow = (
  accountKey: string,
  currentUsedPercent: number,
  contributors: ReadonlyArray<readonly [UsageConsumer, number]>,
): UsageWindowResult => ({
  accountKey: AccountKey.make(accountKey),
  windowId: "five_hour",
  since: at("2026-12-17T11:20:00Z"),
  until: at("2026-12-17T16:20:00Z"),
  startUsedPercent: 0,
  currentUsedPercent,
  observedAt: at("2026-12-17T14:04:00Z"),
  contributors: contributors.map(([entry, costUsd]) => ({
    consumer: entry,
    costUsd,
    tokens: 1,
  })),
});
const consumerOf = (key: string) => activity.rows.find((row) => row.consumer.key === key)!.consumer;
// Two points of the window per dollar, as on Main.
const windows: Record<string, UsageWindowResult> = {
  "acct-main": mainWindow,
  "acct-work": sessionWindow("acct-work", 91, [
    [consumerOf("checkout-retries"), 26],
    [consumer("unknown", "unknown"), 12.5],
    [consumerOf("work"), 4],
    [consumerOf("thread-retry"), 3],
  ]),
  "acct-pro": sessionWindow("acct-pro", 22, [
    [consumer("unknown", "unknown"), 6],
    [consumerOf("thread-theme"), 4.5],
    [consumerOf("thread-docs"), 0.5],
  ]),
};

const machine = (
  environmentId: EnvironmentId,
  label: string,
  machineState: UsageMachine["state"] = "answered",
  lastSeenAt = "2026-12-17T14:05:00Z",
): UsageMachine => ({ environmentId, label, state: machineState, lastSeenAt: at(lastSeenAt) });

function fleetView<A>(value: A | null, patch: Partial<UsageFleetView<A>> = {}): UsageFleetView<A> {
  return {
    value,
    pending: false,
    asOf: value === null ? null : at("2026-12-17T14:05:00Z"),
    machines: [machine(devbox, "devbox · biruk")],
    missingMachines: [],
    unavailable: [],
    allUnavailable: false,
    backfilling: false,
    failedEnvironments: [],
    ...patch,
  };
}

const LABELS: Record<string, string> = {
  [devbox]: "devbox · biruk",
  [devboxWork]: "devbox · work",
  [macbook]: "MacBook",
};

const registrySnapshots = (fleet: AccountFleet): ReadonlyArray<AccountRegistrySnapshot> =>
  [devbox, devboxWork, macbook].flatMap((environmentId) => {
    const held = fleet.accounts.filter((entry) =>
      entry.signIns.some((bound) => bound.environmentId === environmentId),
    );
    return held.length === 0
      ? []
      : [
          {
            environmentId,
            machineScope: "any",
            accounts: held.map(({ signIns: _signIns, ...entry }) => entry),
            signIns: held.flatMap((entry) =>
              entry.signIns
                .filter((bound) => bound.environmentId === environmentId)
                .map(({ environmentId: _environmentId, ...bound }) => bound),
            ),
            pools: [],
          },
        ];
  });

const presentation = (
  label: string,
  providers: ReadonlyArray<{
    readonly instanceId: string;
    readonly driver: string;
    readonly displayName?: string;
    readonly usageLimits: ServerProviderUsageLimits;
  }>,
  usageLimitSources: ReadonlyArray<unknown> = [],
) => ({
  entry: { enabled: true, target: { label } },
  connection: { phase: "connected", error: null },
  serverConfig: {
    providers: providers.map((provider) => ({
      enabled: true,
      installed: true,
      status: "ready",
      auth: { status: "authenticated" },
      models: [],
      ...provider,
    })),
    usageLimitSources,
  },
});
const fiveHourLimits = (
  usedPercent: number,
  patch: Partial<ServerProviderUsageLimits> = {},
): ServerProviderUsageLimits => ({
  checkedAt: "2026-12-17T14:03:00.000Z",
  windows: [
    {
      id: "five_hour",
      kind: "session",
      label: "5-hour",
      usedPercent,
      resetsAt: "2026-12-17T15:40:00.000Z",
      windowDurationMins: 300,
    },
  ],
  ...patch,
});

// Personal Claude's numbers from the mock on Codex accounts: Main hands off at 5% left at 14:45, and without switching runs out at 15:10.
const switchingFleet = (): AccountFleet => {
  const fleet = fleetWith();
  return {
    ...fleet,
    accounts: fleet.accounts
      .filter((entry) => entry.provider === "claudeAgent")
      .map((entry) =>
        entry.key === "acct-main" || entry.key === "acct-spare"
          ? { ...entry, provider: "codex" as const }
          : entry,
      ),
  };
};
const switchingReadings: ReadonlyArray<UsageAccountReading> = readings.map((entry) =>
  entry.accountKey === "acct-main"
    ? reading(
        "acct-main",
        [
          window("session", 88, "2026-12-17T15:40:00Z", {
            pointsPerHour: 10.5,
            runsOutAt: at("2026-12-17T15:10:00Z"),
          }),
          window("weekly", 71, "2026-12-18T09:00:00Z", {
            pointsPerHour: 1,
            unusedAtResetPercent: 10,
          }),
        ],
        9,
      )
    : entry,
);

const switchRecord = (
  switchId: string,
  iso: string,
  from: string,
  to: string,
  threadTitle: string | null,
): AccountSwitchRecord => ({
  switchId,
  threadId: ThreadId.make(`thread-${switchId}`),
  environmentId: devbox,
  runId: null,
  threadTitle,
  provider: "claudeAgent",
  poolKey: AccountPoolKey.make("claudeAgent:personal"),
  fromAccountKey: AccountKey.make(from),
  toAccountKey: AccountKey.make(to),
  fromInstanceId: ProviderInstanceId.make(`claude-${from}`),
  toInstanceId: ProviderInstanceId.make(`claude-${to}`),
  at: at(iso),
  reason: "fiveHourLow",
  trigger: null,
  method: "nativeResume",
  contextTokens: null,
  compactedFromTokens: null,
  savedMinutes: null,
  firstTurnCacheWriteTokens: null,
  settledAt: null,
});
// The mock's switch history up to Thursday 14:05, newest first, plus an older move on Monday.
const switchHistory: ReadonlyArray<AccountSwitchRecord> = [
  switchRecord(
    "upstream",
    "2026-12-17T10:41:00Z",
    "acct-spare",
    "acct-main",
    "Upstream sync dry run",
  ),
  switchRecord(
    "migration",
    "2026-12-16T21:14:00Z",
    "acct-main",
    "acct-spare",
    "Review the usage ledger migration",
  ),
  switchRecord(
    "wave",
    "2026-12-16T18:02:00Z",
    "acct-main",
    "acct-spare",
    "account-fleet · wave 1, phase 4",
  ),
  switchRecord("monday", "2026-12-14T16:30:00Z", "acct-spare", "acct-main", null),
];
function switchListView(
  switches: ReadonlyArray<AccountSwitchRecord>,
  patch: Partial<AccountSwitchListView> = {},
): AccountSwitchListView {
  return { switches, pending: false, failedEnvironments: [], ...patch };
}

function setup({
  fleet = fleetWith(),
  accounts = fleetView(readings),
  loading = [] as ReadonlyArray<EnvironmentId>,
  failed = [] as ReadonlyArray<EnvironmentId>,
  rules = null as AccountSwitchingSettings | null,
  switchList = switchListView([]),
}: {
  readonly fleet?: AccountFleet;
  readonly accounts?: UsageFleetView<ReadonlyArray<UsageAccountReading>>;
  readonly loading?: ReadonlyArray<EnvironmentId>;
  readonly failed?: ReadonlyArray<EnvironmentId>;
  /** Null until a machine sends its switching rules. */
  readonly rules?: AccountSwitchingSettings | null;
  readonly switchList?: AccountSwitchListView;
} = {}) {
  state.book = null;
  state.accounts = accounts;
  state.activity = fleetView(activity);
  state.window = (query) => fleetView(windows[(query as UsageWindowQuery).accountKey] ?? null);
  state.refreshAccountReads.mockReset();
  state.presentations = new Map();
  state.threadRefs = [
    { environmentId: devbox, threadId: ThreadId.make("thread-refactor") },
    { environmentId: devbox, threadId: ThreadId.make("thread-coordinator") },
  ];
  state.canManage = true;
  state.dialogs = [];
  state.rules = rules;
  state.rulesConnected = true;
  state.updateRules.mockReset();
  state.switchList = switchList;
  state.switchListArgs = [];
  state.refreshSwitchList.mockReset();
  state.accountFleet = {
    enabled: [{ environmentId: devbox, label: LABELS[devbox], connection: { phase: "connected" } }],
    manageable: new Set(state.canManage ? [devbox] : []),
    fleet,
    load: { snapshots: registrySnapshots(fleet), loading, failed },
    labelOf: (environmentId: EnvironmentId) => LABELS[environmentId] ?? environmentId,
  };
}

const frame: AccountsFrame = {
  environmentIds: [devbox],
  selected: [{ environmentId: devbox, label: "devbox · biruk", state: "readable", problem: null }],
  selectedEnvironmentIds: null,
  hiddenProviders: new Set(),
  retryEnvironments: () => {},
  refreshing: false,
  timeZone: "UTC",
  hour12: false,
  now: NOW,
};

const renderView = (patch: Partial<AccountsFrame> = {}) =>
  render(<UsageAccountsView frame={{ ...frame, ...patch }} />, { router: "/usage" });

const narrowContainer = () => {
  const container = document.createElement("div");
  container.style.width = "420px";
  document.body.append(container);
  return container;
};

const textOf = (element: Element | null) => element?.textContent?.trim() ?? "";
const warningTexts = (container: HTMLElement) =>
  Array.from(container.querySelectorAll(".text-warning-foreground"), textOf).filter(Boolean);
const accountRow = (container: HTMLElement, key: string) =>
  container.querySelector(`[data-account-row="${key}"]`) as HTMLElement;

describe("UsageAccountsView", () => {
  it("shows each pool with one sentence and one meter row per account, the gap alone in warning", async () => {
    setup();
    await using screen = await renderView();
    await expect.element(screen.getByRole("heading", { name: "Work Claude" })).toBeVisible();
    const pools = Array.from(screen.container.querySelectorAll("[data-pool]"), (pool) => [
      textOf(pool.querySelector("h2")),
      textOf(pool.querySelector("[data-pool-sentence]")),
      Array.from(pool.querySelectorAll("[data-account-row]"), (row) =>
        row.getAttribute("data-account-row"),
      ),
    ]);
    expect(pools).toEqual([
      [
        "Personal Claude",
        "Covered until the weekly reset · Fri 09:00",
        ["acct-main", "acct-spare"],
      ],
      ["Personal Codex", "Covered until the weekly reset · Tue 08:00", ["acct-pro", "acct-plus"]],
      ["Work Claude", "Gap 14:40–16:20 · 1h 40m", ["acct-work"]],
    ]);
    expect(warningTexts(screen.container)).toEqual(["Gap 14:40–16:20 · 1h 40m"]);

    // One meter per row, on the window with the least left.
    const meters = ["acct-main", "acct-spare", "acct-work", "acct-pro"].map((key) =>
      accountRow(screen.container, key).querySelector("button[aria-label^='What used']"),
    );
    expect(meters.map((meter) => meter?.getAttribute("aria-label"))).toEqual([
      "What used Main's 5-hour window? 12% left",
      "What used Spare's Weekly window? 62% left",
      "What used Work's 5-hour window? 9% left",
      "What used Pro's Weekly window? 72% left",
    ]);
    expect(
      ["acct-main", "acct-spare", "acct-work", "acct-pro", "acct-plus"].map(
        (key) =>
          accountRow(screen.container, key).querySelectorAll("button[aria-label^='What used']")
            .length,
      ),
    ).toEqual([1, 1, 1, 1, 0]);
    expect(textOf(accountRow(screen.container, "acct-work"))).toContain(
      "In use · 7 · Runs out ~14:40",
    );
    expect(textOf(accountRow(screen.container, "acct-spare"))).toContain("≈20% unused at reset");
    expect(textOf(accountRow(screen.container, "acct-pro"))).toContain(
      "In use · 2 · Lasts past reset",
    );
  });

  it("names who waits through the gap and links the pause candidate to the Board", async () => {
    setup();
    await using screen = await renderView();
    const work = screen.getByRole("region", { name: "Work Claude" });
    await expect.element(work.getByText("7 agents on Work wait until 16:20")).toBeVisible();
    await expect.element(work.getByText("Pause candidate")).toBeVisible();
    await expect.element(work.getByText("checkout-retries")).toBeVisible();
    const board = work.getByRole("link", { name: "Open in Board" });
    await expect.element(board).toHaveAttribute("href", "/board?slug=checkout-retries");
    const personal = screen.getByRole("region", { name: "Personal Claude" });
    expect(personal.element().textContent).not.toContain("Pause candidate");
  });

  it("expands Main's row to both windows, what runs on it, its machine and the window question", async () => {
    setup();
    await using screen = await renderView();
    const main = screen.getByRole("button", { name: /^Main/, expanded: false });
    await main.click();
    await expect
      .element(screen.getByRole("button", { name: /^Main/, expanded: true }))
      .toBeVisible();
    const row = accountRow(screen.container, "acct-main");
    expect(row.textContent).toContain("12% left");
    expect(row.textContent).toContain("29% left");
    expect(row.textContent).toContain("devbox · biruk · Signed in");
    expect(row.textContent).toContain("On Main now");
    expect(Array.from(row.querySelectorAll("li a"), textOf)).toEqual([
      "account-fleet",
      "Personal coordinator",
      "Refactor the usage ledger reader",
    ]);
    await expect
      .element(screen.getByRole("button", { name: "What used this 5-hour window?" }))
      .toBeVisible();
    expect(accountRow(screen.container, "acct-spare").textContent).not.toContain("On Spare now");
  });

  it("opens What used this window from a meter with contributors by points and Unknown last", async () => {
    setup();
    await using screen = await renderView();
    await screen.getByRole("button", { name: "What used Main's 5-hour window? 12% left" }).click();
    const popup = page.getByRole("dialog");
    await expect.element(popup.getByText("What used Main's 5-hour window")).toBeVisible();
    await expect.element(popup.getByText("100% → 12% left since 10:40")).toBeVisible();
    const rows = Array.from(
      document.querySelectorAll("[data-consumer]"),
      (row) => [row.getAttribute("data-consumer"), textOf(row)] as const,
    );
    expect(rows).toEqual([
      ["initiative", "account-fleet41%"],
      ["coordinator", "Personal coordinator14%"],
      ["thread", "Refactor the usage ledger reader12%"],
      ["terminal", "~/dev/homebase9%"],
      ["textGeneration", "Titles and commits3%"],
      ["unknown", "Not attributed9%"],
    ]);
    await expect
      .element(popup.getByRole("link", { name: "account-fleet" }))
      .toHaveAttribute(
        "href",
        "/usage?view=cost&group=initiative&filter=initiative%3Aaccount-fleet",
      );
    await expect
      .element(popup.getByRole("link", { name: "Refactor the usage ledger reader" }))
      .toHaveAttribute("href", "/devbox-biruk/thread-refactor");
    expect(popup.getByRole("link", { name: "~/dev/homebase" }).elements()).toEqual([]);
    expect(popup.getByRole("link", { name: "Not attributed" }).elements()).toEqual([]);
  });

  it("draws Work's next six hours with its run, gap and reset on one axis", async () => {
    setup();
    await using screen = await renderView();
    const work = screen.getByRole("region", { name: "Work Claude" });
    expect(screen.container.querySelector("[data-lane]")).toBeNull();
    await work.getByRole("button", { name: "Next 6 hours" }).click();
    await expect
      .element(work.getByRole("img", { name: /^Work:/ }))
      .toHaveAttribute(
        "aria-label",
        "Work: runs 14:05–14:40, waits 14:40–16:20, runs 16:20–20:05, resets 16:20",
      );
    await expect.element(work.getByText("Work waits 14:40–16:20")).toBeVisible();
    const lane = screen.container.querySelector('[data-lane="acct-work"]');
    expect(
      Array.from(lane?.querySelectorAll("[data-segment]") ?? [], (s) =>
        s.getAttribute("data-segment"),
      ),
    ).toEqual(["run", "gap", "run"]);
    expect(lane?.querySelectorAll("[data-reset]").length).toBe(1);
  });

  it("keeps the next-six-hours tick labels on one line", async () => {
    setup();
    await using screen = await renderView({ hour12: true });
    const work = screen.getByRole("region", { name: "Work Claude" });
    await work.getByRole("button", { name: "Next 6 hours" }).click();
    await expect.element(work.getByRole("img", { name: /^Work:/ })).toBeVisible();
    const ticks = Array.from(screen.container.querySelectorAll("[data-lane-tick]"));
    expect(ticks.length).toBeGreaterThan(0);
    for (const tick of ticks) {
      expect(tick.getBoundingClientRect().height).toBeLessThan(
        parseFloat(getComputedStyle(tick).lineHeight) * 1.5,
      );
    }
  });

  it("writes a provider's snake_case plan as words and keeps the name whole beside it", async () => {
    const base = fleetWith();
    setup({
      fleet: {
        ...base,
        accounts: base.accounts.map((entry) =>
          entry.key === "acct-pro"
            ? {
                ...entry,
                label: "Research account" as typeof entry.label,
                plan: "self_serve_business_prolite",
              }
            : entry,
        ),
      },
    });
    await page.viewport(700, 900);
    try {
      await using screen = await render(<UsageAccountsView frame={{ ...frame, hour12: true }} />, {
        router: "/usage",
        container: narrowContainer(),
      });
      const row = accountRow(screen.container, "acct-pro");
      const button = row.querySelector("button[aria-expanded]");
      const name = button?.querySelector("span[dir=auto]");
      expect(textOf(name ?? null)).toBe("Research account");
      expect(button?.textContent).toContain("ChatGPT Self Serve Business Prolite");
      expect(name?.scrollWidth).toBeLessThanOrEqual((name?.clientWidth ?? 0) + 1);
    } finally {
      await page.viewport(1280, 800);
    }
  });

  it("wraps the meter text rather than cutting it when the page is narrow", async () => {
    await page.viewport(700, 900);
    try {
      setup();
      await using screen = await render(<UsageAccountsView frame={{ ...frame, hour12: true }} />, {
        router: "/usage",
        container: narrowContainer(),
      });
      await expect.element(screen.getByRole("heading", { name: "Work Claude" })).toBeVisible();
      const meter = accountRow(screen.container, "acct-spare").querySelector(
        "button[aria-label^='What used']",
      );
      expect(meter).not.toBeNull();
      for (const part of Array.from(meter?.querySelectorAll("span") ?? [])) {
        expect(part.scrollWidth).toBeLessThanOrEqual(part.clientWidth + 1);
      }
      expect(textOf(meter)).toContain("62% left");
    } finally {
      await page.viewport(1280, 800);
    }
  });

  it("draws no run for an account with no reading and a wait for one whose live limit is full", async () => {
    setup({ accounts: fleetView(readings.filter((entry) => entry.accountKey !== "acct-spare")) });
    state.presentations = new Map([
      [
        devbox,
        presentation("devbox · biruk", [
          { instanceId: "claude-spare", driver: "claudeAgent", usageLimits: fiveHourLimits(100) },
        ]),
      ],
    ]);
    await using screen = await renderView();
    const personal = screen.getByRole("region", { name: "Personal Claude" });
    await personal.getByRole("button", { name: "Next 6 hours" }).click();
    await expect
      .element(personal.getByRole("img", { name: /^Spare:/ }))
      .toHaveAttribute("aria-label", "Spare: waits 14:05–15:40, resets 15:40");
    const lane = screen.container.querySelector('[data-lane="acct-spare"]');
    expect(
      Array.from(lane?.querySelectorAll("[data-segment]") ?? [], (s) =>
        s.getAttribute("data-segment"),
      ),
    ).toEqual(["gap"]);
  });

  it("draws nothing for an account with no reading and says so", async () => {
    setup({ accounts: fleetView(readings.filter((entry) => entry.accountKey !== "acct-spare")) });
    await using screen = await renderView();
    const personal = screen.getByRole("region", { name: "Personal Claude" });
    await personal.getByRole("button", { name: "Next 6 hours" }).click();
    await expect.element(personal.getByRole("img", { name: /^Main:/ })).toBeVisible();
    expect(screen.container.querySelector('[data-lane="acct-spare"]')).toBeNull();
    expect(personal.getByRole("img", { name: /^Spare/ }).elements()).toEqual([]);
    const lanes = screen.container.querySelector("[data-slot=collapsible-panel]");
    expect(textOf(lanes)).toContain("Spare");
    expect(textOf(lanes)).toContain("No reading yet");
  });

  it("says Runs out on a row whose other window leaves its pool a gap", async () => {
    const main = reading(
      "acct-main",
      [
        window("session", 60, "2026-12-17T15:40:00Z", {
          pointsPerHour: 20,
          runsOutAt: at("2026-12-17T14:40:00Z"),
        }),
        window("weekly", 90, "2026-12-18T09:00:00Z", { pointsPerHour: 1 }),
      ],
      2,
    );
    setup({
      accounts: fleetView(
        readings.map((entry) => (entry.accountKey === "acct-main" ? main : entry)),
      ),
    });
    await using screen = await renderView();
    const personal = screen.getByRole("region", { name: "Personal Claude" });
    await expect.element(personal.getByText("Gap 14:40–15:40 · 1h 0m")).toBeVisible();
    const row = textOf(accountRow(screen.container, "acct-main"));
    expect(row).toContain("In use · 2 · Runs out ~14:40");
    expect(row).not.toContain("Lasts past reset");
  });

  it("lists seven consumers under Show all, folding the four loose threads into one row", async () => {
    setup();
    const viewport = { width: globalThis.innerWidth, height: globalThis.innerHeight };
    await page.viewport(390, 844);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await using screen = await renderView();
    const rowKeys = () =>
      Array.from(screen.container.querySelectorAll("[data-activity-row]"), textOf);
    await expect
      .element(screen.getByRole("heading", { name: "What's using your accounts" }))
      .toBeVisible();
    // The mock's figures, and for Main the same ones its "What used this window" states.
    expect(rowKeys()).toEqual([
      "checkout-retriesPause candidate52% of Work's 5-hour window$11.20/h",
      "account-fleet41% of Main's 5-hour window$9.80/h",
      "Personal coordinator14% of Main's 5-hour window$2.10/h",
      "~/dev/homebase9% of Main's 5-hour window$1.60/h",
    ]);
    await screen.getByRole("button", { name: "Show all 7" }).click();
    await vi.waitFor(() => expect(rowKeys()).toHaveLength(7));
    expect(rowKeys().filter((text) => text.includes("4 threads outside initiatives"))).toEqual([
      "4 threads outside initiatives12% of Main · 10% of Pro · 6% of Work$4.65/h",
    ]);
    expect(rowKeys().some((text) => text.includes("Refactor the usage ledger reader"))).toBe(false);
    for (const text of ["52% of Work's 5-hour window", "12% of Main · 10% of Pro · 6% of Work"]) {
      const reason = screen.getByText(text, { exact: true }).element();
      expect(reason.scrollWidth).toBeLessThanOrEqual(reason.clientWidth + 1);
      expect(getComputedStyle(reason).whiteSpace).toBe("normal");
    }
  });

  it("offers Sign in again on Plus and opens the dialog for its expired sign-in", async () => {
    setup();
    await using screen = await renderView();
    const plus = accountRow(screen.container, "acct-plus");
    expect(plus.textContent).toContain("Sign-in expired");
    await screen.getByRole("button", { name: "Sign in again to Plus" }).click();
    await expect
      .element(page.getByRole("dialog", { name: "Sign in again dialog" }))
      .toBeInTheDocument();
    expect(state.dialogs.at(-1)).toEqual({
      open: true,
      mode: {
        kind: "signInAgain",
        environmentId: devbox,
        instanceId: ProviderInstanceId.make("codex-plus"),
        accountKey: AccountKey.make("acct-plus"),
      },
    });
  });

  it("disables Sign in again where the session cannot manage accounts", async () => {
    setup();
    state.canManage = false;
    await using screen = await renderView();
    await expect
      .element(screen.getByRole("button", { name: "Sign in again to Plus" }))
      .toBeDisabled();
  });

  it.each([
    ["a different organization", "mismatch", "Different organization"],
    ["a sign-in it could not check", "unknown", "Couldn't check"],
  ] as const)("points to Settings for %s instead of Sign in again", async (_name, status, text) => {
    setup({
      fleet: fleetWith([
        signIn("acct-work", devboxWork, "claude-work"),
        signIn("acct-work", macbook, "claude-work-mac", status),
      ]),
    });
    await using screen = await renderView();
    const work = accountRow(screen.container, "acct-work");
    await expect
      .element(screen.getByRole("link", { name: "Review Work in Settings" }))
      .toHaveAttribute("href", "/settings/accounts");
    expect(work.textContent).toContain(text);
    expect(work.querySelector("button[aria-label^='Sign in again']")).toBeNull();
    await expect
      .element(screen.getByRole("button", { name: "What used Work's 5-hour window? 9% left" }))
      .toBeVisible();
  });

  it("signs in again on a selected machine, not on one the filter leaves out", async () => {
    const fleet = fleetWith([
      signIn("acct-work", devboxWork, "claude-work", "expired"),
      signIn("acct-work", macbook, "claude-work-mac", "mismatch"),
    ]);
    setup({ fleet });
    await using screen = await renderView({ selectedEnvironmentIds: new Set([devboxWork]) });
    await screen.getByRole("button", { name: "Sign in again to Work" }).click();
    expect(state.dialogs.at(-1)).toMatchObject({
      open: true,
      mode: { environmentId: devboxWork, instanceId: "claude-work" },
    });
  });

  it("names a machine that did not answer with its last-seen time", async () => {
    setup({
      accounts: fleetView(readings, {
        machines: [
          machine(devbox, "devbox · biruk"),
          machine(macbook, "MacBook", "offline", "2026-12-17T12:05:00Z"),
        ],
        missingMachines: [machine(macbook, "MacBook", "offline", "2026-12-17T12:05:00Z")],
      }),
    });
    await using screen = await renderView();
    await expect.element(screen.getByText("1 of 2 machines reporting")).toBeVisible();
    // The machines line reads times to the hour, as on the Cost and Tokens views.
    expect(screen.container.textContent).toContain("MacBook last reported Dec 17, 12:00");
  });

  it.each([
    [
      "the readings load",
      { accounts: fleetView<ReadonlyArray<UsageAccountReading>>(null, { pending: true }) },
    ],
    ["the registry loads", { fleet: { machines: [], pools: [], accounts: [] }, loading: [devbox] }],
  ] as const)("shows the skeleton while %s", async (_name, options) => {
    setup(options);
    await using screen = await renderView();
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[data-slot="skeleton"]')).not.toBeNull(),
    );
    expect(screen.container.querySelector("[data-account-row]")).toBeNull();
  });

  it("settles a registry that never answers on what is known with Try again after 30 seconds", async () => {
    setup({ fleet: { machines: [], pools: [], accounts: [] }, loading: [devbox] });
    state.presentations = new Map([
      [
        devbox,
        presentation("devbox · biruk", [
          { instanceId: "claude-main", driver: "claudeAgent", usageLimits: fiveHourLimits(88) },
        ]),
      ],
    ]);
    using _timers = fakeTimers();
    await using screen = await renderView();
    await act(() => vi.advanceTimersByTimeAsync(29_999));
    expect(screen.container.querySelector('[data-slot="skeleton"]')).not.toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.container.querySelector('[data-slot="skeleton"]')).toBeNull();
    expect(screen.container.textContent).toContain("No machine answered within 30 seconds.");
    expect(screen.container.textContent).toContain("12%");
    using refresh = vi.spyOn(appAtomRegistry, "refresh");
    await clickWithFakeTimers(screen.getByRole("button", { name: "Try again" }));
    expect(refresh).toHaveBeenCalledWith(accountEnvironment.snapshot(devbox));
    expect(state.refreshAccountReads.mock.calls).toEqual([[[devbox]]]);
  });

  it("offers to add an account when none is registered", async () => {
    setup({ fleet: { machines: [], pools: [], accounts: [] } });
    await using screen = await renderView();
    await expect
      .element(screen.getByText(/No account is registered on the selected machines/))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Add account" })).toBeVisible();
    expect(screen.container.querySelector('[data-slot="skeleton"]')).toBeNull();
  });

  it("asks the machines whose accounts could not be read again on Try again", async () => {
    setup({ fleet: { machines: [], pools: [], accounts: [] }, failed: [devbox] });
    await using screen = await renderView();
    await expect.element(screen.getByText("Your accounts could not be read.")).toBeVisible();
    using refresh = vi.spyOn(appAtomRegistry, "refresh");
    await screen.getByRole("button", { name: "Try again" }).click();
    expect(refresh).toHaveBeenCalledWith(accountEnvironment.snapshot(devbox));
  });

  it("says the provider filter hides the accounts instead of that none is registered", async () => {
    setup();
    await using screen = await renderView({ hiddenProviders: new Set(["claude", "codex"]) });
    await expect
      .element(screen.getByText("Every registered account is hidden by the provider filter."))
      .toBeVisible();
    expect(screen.container.textContent).not.toContain("No account is registered");
  });

  it("keeps showing limits to a session that cannot read usage history", async () => {
    setup();
    state.presentations = new Map([
      [
        devbox,
        presentation("devbox · biruk", [
          { instanceId: "claude-main", driver: "claudeAgent", usageLimits: fiveHourLimits(88) },
        ]),
      ],
    ]);
    const problem = "This connection does not have access to diagnostics and usage.";
    await using screen = await renderView({
      environmentIds: [],
      selected: [{ environmentId: devbox, label: "devbox · biruk", state: "unreadable", problem }],
    });
    await expect.element(screen.getByText(problem)).toBeVisible();
    await expect.element(screen.getByRole("heading", { name: "Claude" })).toBeVisible();
    expect(screen.container.textContent).toContain("12%");
  });

  it("reads an account live when only a machine without usage access holds it", async () => {
    setup({ accounts: fleetView(readings.filter((entry) => entry.accountKey !== "acct-work")) });
    state.presentations = new Map([
      [
        devboxWork,
        presentation("devbox · work", [
          { instanceId: "claude-work", driver: "claudeAgent", usageLimits: fiveHourLimits(91) },
        ]),
      ],
    ]);
    await using screen = await renderView();
    await expect
      .element(screen.getByRole("button", { name: "What used Work's 5-hour window? 9% left" }))
      .toBeVisible();
    // Nothing here knows Work's pace, so its pool makes no promise.
    expect(screen.container.querySelectorAll("[data-pool-sentence]")).toHaveLength(2);
  });

  it("keeps an account's reset credits, notices and usage link in its expanded row, once each", async () => {
    const fleet = fleetWith();
    setup({
      fleet: {
        ...fleet,
        accounts: fleet.accounts.map((entry) =>
          entry.key === "acct-pro"
            ? {
                ...entry,
                signIns: [...entry.signIns, signIn("acct-pro", macbook, "codex-pro-mac")],
              }
            : entry,
        ),
      },
    });
    const externalUsage = { label: "ChatGPT usage", url: "https://chatgpt.com/usage" };
    state.presentations = new Map([
      [
        devbox,
        presentation("devbox · biruk", [
          {
            instanceId: "codex-pro",
            driver: "codex",
            displayName: "Codex Pro",
            usageLimits: fiveHourLimits(22, {
              resetCredits: { availableCount: 2 },
              externalUsage,
              unavailable: { reason: "probeFailed" },
            }),
          },
        ]),
      ],
      [
        macbook,
        presentation("MacBook", [
          {
            instanceId: "codex-pro-mac",
            driver: "codex",
            displayName: "Codex Pro",
            usageLimits: fiveHourLimits(22, {
              checkedAt: "2026-12-17T14:04:00.000Z",
              resetCredits: { availableCount: 1 },
              externalUsage,
            }),
          },
        ]),
      ],
    ]);
    await using screen = await renderView();
    await screen.getByRole("button", { name: /^Pro/, expanded: false }).click();
    await expect.element(screen.getByText("1 reset credit banked")).toBeVisible();
    const row = accountRow(screen.container, "acct-pro");
    expect(row.textContent).not.toContain("2 reset credits banked");
    expect(row.textContent).toContain("devbox · biruk · Codex Pro: Could not read limits.");
    expect(row.textContent).toContain("Codex Pro on devbox · biruk, Codex Pro on MacBook");
    expect(screen.getByRole("button", { name: "Manage usage" }).elements()).toHaveLength(1);
  });

  it("redacts an address a provider names itself in an expanded row's notice and usage link", async () => {
    setup();
    state.presentations = new Map([
      [
        devbox,
        presentation("devbox · biruk", [
          {
            instanceId: "codex-pro",
            driver: "codex",
            displayName: "ana@example.com",
            usageLimits: fiveHourLimits(22, {
              externalUsage: { label: "ChatGPT usage", url: "https://chatgpt.com/usage" },
              unavailable: { reason: "probeFailed" },
            }),
          },
        ]),
      ],
    ]);
    await using screen = await renderView();
    await screen.getByRole("button", { name: /^Pro/, expanded: false }).click();
    const row = accountRow(screen.container, "acct-pro");
    expect(row.textContent).toContain("Unknown account: Could not read limits.");
    expect(row.textContent).toContain("Unknown account on devbox · biruk");
    expect(row.textContent).not.toContain("@");
    expect(document.body.textContent).not.toContain("@");
  });

  it("shows live meters with forecasts marked unavailable when no ledger can be read", async () => {
    setup({
      accounts: fleetView<ReadonlyArray<UsageAccountReading>>(null, {
        allUnavailable: true,
        unavailable: [{ environmentId: devbox, label: "devbox · biruk", reason: "newerFormat" }],
      }),
    });
    state.presentations = new Map([
      [
        devbox,
        presentation("devbox · biruk", [
          { instanceId: "claude-main", driver: "claudeAgent", usageLimits: fiveHourLimits(88) },
        ]),
      ],
    ]);
    await using screen = await renderView();
    await expect
      .element(
        screen.getByText(/Forecasts are unavailable: no machine could read its usage history/),
      )
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "What used Main's 5-hour window? 12% left" }))
      .toBeVisible();
    const sentences = Array.from(screen.container.querySelectorAll("[data-pool]"), (pool) =>
      textOf(pool.querySelector("h2")?.nextElementSibling ?? null),
    );
    expect(sentences).toEqual([
      "Forecast unavailable",
      "Forecast unavailable",
      "Forecast unavailable",
    ]);
    expect(screen.container.textContent).not.toContain("Gap ");
  });

  it("settles a failed read on a failure with Try again", async () => {
    setup({
      accounts: fleetView<ReadonlyArray<UsageAccountReading>>(null, {
        failedEnvironments: [devbox],
      }),
    });
    await using screen = await renderView();
    await expect.element(screen.getByText("Usage could not be read.")).toBeVisible();
    await screen.getByRole("button", { name: "Try again" }).click();
    expect(state.refreshAccountReads.mock.calls).toEqual([[[devbox]]]);
  });

  it.each([
    ["the readings", { pending: true, refreshing: false }],
    ["the providers behind them", { pending: false, refreshing: true }],
  ])(
    "keeps the last readings when %s do not answer a refresh within 30 seconds",
    async (...row) => {
      const { pending, refreshing } = row[1];
      setup({ accounts: fleetView(readings, { pending }) });
      using _timers = fakeTimers();
      await using screen = await renderView({ refreshing });
      await act(() => vi.advanceTimersByTimeAsync(29_999));
      expect(screen.container.textContent).not.toContain("Not refreshed");
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(screen.container.textContent).toContain("Not refreshed · readings from 14:05");
      expect(screen.container.querySelector('[data-account-row="acct-main"]')).not.toBeNull();
      expect(
        Array.from(screen.container.querySelectorAll("button"), textOf).filter(
          (text) => text === "Try again",
        ),
      ).toHaveLength(1);
    },
  );

  it("covers a switching pool until the weekly reset, marks Spare Next and names Main's hand-off", async () => {
    setup({
      fleet: switchingFleet(),
      accounts: fleetView(switchingReadings),
      rules: DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
    });
    await using screen = await renderView();
    const personal = screen.getByRole("region", { name: "Personal Codex" });
    await expect.element(personal).toBeVisible();
    expect(textOf(personal.element().querySelector("[data-pool-sentence]"))).toBe(
      "Covered until the weekly reset · Fri 09:00",
    );
    expect(warningTexts(personal.element() as HTMLElement)).toEqual([]);
    expect(textOf(accountRow(screen.container, "acct-spare"))).toContain("Next");
    expect(textOf(accountRow(screen.container, "acct-spare"))).not.toContain("unused at reset");
    expect(textOf(accountRow(screen.container, "acct-main"))).not.toContain("Next");
    // Work's pool has one account, so it switches nowhere.
    expect(textOf(accountRow(screen.container, "acct-work"))).not.toContain("Next");
    expect(screen.getByRole("button", { name: "Turn on switching" }).elements()).toEqual([]);
    expect(screen.container.textContent).not.toContain("Hands off");

    await screen.getByRole("button", { name: /^Main/, expanded: false }).click();
    await expect
      .element(screen.getByText("Hands off to Spare at 5% left, about 14:45"))
      .toBeVisible();
    expect(accountRow(screen.container, "acct-main").textContent).toContain(
      "Hands off to Spare at 5% left, about 14:45",
    );
  });

  it("shows Main's gap with switching off and turns switching on everywhere from one button", async () => {
    const off = { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, automatic: false };
    setup({ fleet: switchingFleet(), accounts: fleetView(switchingReadings), rules: off });
    await using screen = await renderView();
    const personal = screen.getByRole("region", { name: "Personal Codex" });
    await expect.element(personal.getByText("9 agents on Main wait until 15:40")).toBeVisible();
    expect(textOf(personal.element().querySelector("[data-pool-sentence]"))).toBe(
      "Gap 15:10–15:40 · 30m",
    );
    expect(textOf(accountRow(screen.container, "acct-spare"))).not.toContain("Next");
    const turnOn = screen.getByRole("button", { name: "Turn on switching" });
    expect(turnOn.elements()).toHaveLength(1);
    expect(personal.getByRole("button", { name: "Turn on switching" }).elements()).toHaveLength(1);
    await turnOn.click();
    expect(state.updateRules.mock.calls).toEqual([
      [{ ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, automatic: true }],
    ]);
  });

  it("offers Turn on switching on each pool of two, and not while disconnected", async () => {
    setup({ rules: { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, automatic: false } });
    await using screen = await renderView();
    const codex = screen.getByRole("region", { name: "Personal Codex" });
    await expect.element(codex.getByRole("button", { name: "Turn on switching" })).toBeEnabled();
    await expect.element(codex.getByText("Switching is off")).toBeVisible();
    expect(screen.getByRole("button", { name: "Turn on switching" }).elements()).toHaveLength(2);

    // After a save cut off by a dropped connection, the rules the server reports decide.
    state.rulesConnected = false;
    await screen.rerender(<UsageAccountsView frame={frame} />);
    await expect.element(codex.getByRole("button", { name: "Turn on switching" })).toBeDisabled();
    state.rulesConnected = true;
    state.rules = DEFAULT_ACCOUNT_SWITCHING_SETTINGS;
    await screen.rerender(<UsageAccountsView frame={frame} />);
    expect(screen.getByRole("button", { name: "Turn on switching" }).elements()).toEqual([]);
    expect(state.updateRules).not.toHaveBeenCalled();
  });

  it("lists the newest two switches of the week under What's using your accounts, each linking to its thread", async () => {
    setup({ switchList: switchListView(switchHistory) });
    await using screen = await renderView();
    const recent = screen.getByRole("group", { name: "Recent switches" });
    await expect.element(recent).toBeVisible();
    expect(
      Array.from(recent.element().querySelectorAll("p [data-switch]"), (entry) => textOf(entry)),
    ).toEqual([
      "10:41Upstream sync dry runSpare → Main",
      "Wed 21:14Review the usage ledger migrationMain → Spare",
    ]);
    await expect
      .element(recent.getByRole("link", { name: "Upstream sync dry run" }))
      .toHaveAttribute("href", "/devbox-biruk/thread-upstream");
    const more = recent.getByRole("button", { name: "2 more" });
    await expect.element(more).toHaveAttribute("aria-expanded", "false");
    await more.click();
    const earlier = recent.getByRole("list", { name: "Earlier switches" });
    expect(
      Array.from(earlier.element().querySelectorAll("[data-switch]"), (entry) => textOf(entry)),
    ).toEqual([
      "Wed 18:02account-fleet · wave 1, phase 4Main → Spare",
      "Mon 16:30Untitled threadSpare → Main",
    ]);
    await expect
      .element(earlier.getByRole("link", { name: "Untitled thread" }))
      .toHaveAttribute("href", "/devbox-biruk/thread-monday");
    // The section reads one week back from the page's clock.
    expect(state.switchListArgs.at(-1)).toEqual([
      [devbox],
      { since: at("2026-12-10T14:05:00Z"), limit: 200 },
    ]);
  });

  it.each([
    ["while the lists load", switchListView([], { pending: true })],
    ["when no switch happened this week", switchListView([])],
  ])("shows no recent switches line %s and the rest of the page", async (_name, list) => {
    setup({ switchList: list });
    await using screen = await renderView();
    await expect.element(screen.getByRole("heading", { name: "Work Claude" })).toBeVisible();
    await expect
      .element(screen.getByRole("heading", { name: "What's using your accounts" }))
      .toBeVisible();
    expect(screen.getByRole("group", { name: "Recent switches" }).elements()).toEqual([]);
    expect(screen.container.textContent).not.toContain("could not be read");
  });

  it("adds the recent switches once the lists settle", async () => {
    setup({ switchList: switchListView([], { pending: true }) });
    await using screen = await renderView();
    await expect.element(screen.getByRole("heading", { name: "Work Claude" })).toBeVisible();
    state.switchList = switchListView(switchHistory.slice(0, 1));
    await screen.rerender(<UsageAccountsView frame={frame} />);
    const recent = screen.getByRole("group", { name: "Recent switches" });
    await expect.element(recent).toBeVisible();
    expect(
      Array.from(recent.element().querySelectorAll("p [data-switch]"), (entry) => textOf(entry)),
    ).toEqual(["10:41Upstream sync dry runSpare → Main"]);
  });

  it("names a machine whose switch list failed, shows the others' and asks it again", async () => {
    setup({
      switchList: switchListView(switchHistory.slice(0, 2), { failedEnvironments: [devboxWork] }),
    });
    await using screen = await renderView();
    const recent = screen.getByRole("group", { name: "Recent switches" });
    await expect
      .element(recent.getByText("Switches on devbox · work could not be read."))
      .toBeVisible();
    expect(recent.element().querySelectorAll("p [data-switch]")).toHaveLength(2);
    await recent.getByRole("button", { name: "Try again" }).click();
    expect(state.refreshSwitchList.mock.calls).toEqual([
      [[devboxWork], { since: at("2026-12-10T14:05:00Z"), limit: 200 }],
    ]);
  });

  it("names a failed machine even when no other machine logged a switch", async () => {
    setup({ switchList: switchListView([], { failedEnvironments: [devboxWork] }) });
    await using screen = await renderView();
    await expect
      .element(screen.getByText("Switches on devbox · work could not be read."))
      .toBeVisible();
  });

  it("lists Main's switch inside its 5-hour window under What used this window", async () => {
    setup({ switchList: switchListView(switchHistory) });
    await using screen = await renderView();
    await screen.getByRole("button", { name: "What used Main's 5-hour window? 12% left" }).click();
    const popup = page.getByRole("dialog");
    await expect.element(popup.getByText("Switches in this window")).toBeVisible();
    // The window opened at 10:40, so Wednesday's moves off Main fall before it.
    expect(
      Array.from(popup.element().querySelectorAll("[data-switch]"), (entry) => textOf(entry)),
    ).toEqual(["10:41Upstream sync dry runSpare → Main"]);
  });

  it("opens the linked account's row and the linked pool's next six hours", async () => {
    setup();
    await using screen = await render(<UsageAccountsView frame={frame} />, {
      router: "/usage?account=acct-main&lanes=claudeAgent%3Apersonal",
    });
    await expect
      .element(screen.getByRole("button", { name: /^Main/, expanded: true }))
      .toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /^Spare/, expanded: false }))
      .toBeVisible();
    const personal = screen.getByRole("region", { name: "Personal Claude" });
    await expect
      .element(personal.getByRole("button", { name: "Next 6 hours", expanded: true }))
      .toBeVisible();
    expect(screen.container.querySelector('[data-lane="acct-main"]')).not.toBeNull();
    expect(screen.container.querySelector('[data-lane="acct-work"]')).toBeNull();
  });

  it("shows a linked account and pool even when the provider filter hides their provider", async () => {
    setup();
    await using screen = await render(
      <UsageAccountsView frame={{ ...frame, hiddenProviders: new Set(["claude"]) }} />,
      { router: "/usage?account=acct-main&lanes=claudeAgent%3Apersonal" },
    );
    await expect
      .element(screen.getByRole("button", { name: /^Main/, expanded: true }))
      .toBeVisible();
    await expect
      .element(
        screen
          .getByRole("region", { name: "Personal Claude" })
          .getByRole("button", { name: "Next 6 hours", expanded: true }),
      )
      .toBeVisible();
  });

  it("prints no email address or organization name in any view", async () => {
    setup({
      fleet: fleetWith([
        signIn("acct-work", devboxWork, "claude-work"),
        signIn("acct-work", macbook, "claude-work-mac", "mismatch"),
      ]),
      rules: DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
      switchList: switchListView(switchHistory, { failedEnvironments: [devboxWork] }),
    });
    await using screen = await renderView();
    await screen.getByRole("button", { name: "2 more" }).click();
    for (const key of ["acct-main", "acct-work", "acct-plus"]) {
      const toggle = accountRow(screen.container, key).querySelector("button[aria-expanded]");
      await act(() => (toggle as HTMLElement).click());
    }
    await screen
      .getByRole("region", { name: "Work Claude" })
      .getByRole("button", { name: "Next 6 hours" })
      .click();
    await screen.getByRole("button", { name: "Show all 7" }).click();
    await screen.getByRole("button", { name: "What used Main's 5-hour window? 12% left" }).click();
    await expect.element(page.getByText("100% → 12% left since 10:40")).toBeVisible();
    const text = document.body.textContent ?? "";
    expect(text).not.toContain("@");
    expect(text).not.toContain(WORK_ORG);
  });

  it("prints no email address in the limits of other providers or a hub, failed accounts included", async () => {
    setup();
    const hubAccount = (id: string, email: string | undefined, usageLimits: unknown) => ({
      id,
      driver: "codex",
      ...(email === undefined ? {} : { email }),
      plan: "plus",
      usageLimits,
    });
    state.presentations = new Map([
      [
        devbox,
        presentation(
          "devbox · biruk",
          [
            {
              instanceId: "codex-loose",
              driver: "codex",
              displayName: "Loose Codex",
              usageLimits: fiveHourLimits(30, {
                unavailable: { reason: "probeFailed", message: "Could not read ana@example.com" },
              }),
            },
          ],
          [
            {
              id: "hub-one",
              kind: "cliproxy",
              label: "CLI Proxy",
              checkedAt: "2026-12-17T14:03:00.000Z",
              accounts: [
                hubAccount("ok.json", "ok.user@example.com", fiveHourLimits(40)),
                hubAccount("failed.json", "hub.user@example.com", {
                  checkedAt: "2026-12-17T14:03:00.000Z",
                  windows: [],
                  unavailable: { reason: "probeFailed" },
                }),
                hubAccount("named-legacy.user@example.org.json", undefined, fiveHourLimits(55)),
              ],
            },
          ],
        ),
      ],
    ]);
    await using screen = await renderView();
    await expect.element(screen.getByRole("heading", { name: "Codex" })).toBeVisible();
    expect(screen.container.textContent).toContain("Could not read limits.");
    expect(screen.container.textContent).not.toContain("@");
    expect(document.body.textContent).not.toContain("@");
    const notices = Array.from(
      screen.container.querySelectorAll("[data-slot=alert-title]"),
      textOf,
    );
    expect(notices.some((notice) => notice.startsWith("CLI Proxy"))).toBe(true);
  });
});

vi.mock(import("../../state/accountPools"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    accountPools: {
      ...actual.accountPools,
      fleetAtom: Atom.make(() =>
        syncPoolBooks(
          state.book
            ? [
                {
                  environmentId: devbox,
                  snapshot: { state: "ready", book: state.book, conversion: null },
                },
              ]
            : [],
        ),
      ).pipe(Atom.setIdleTTL(0)),
    },
  };
});

function setupSharedPools(backup: { readonly name: string } | null) {
  setup();
  const accountKey = AccountKey.make("acct-main");
  state.activity = fleetView({
    ...activity,
    rows: activity.rows.flatMap((row) => {
      const accounts = row.accounts.filter((account) => account.accountKey === accountKey);
      return accounts.length === 0 ? [] : [{ ...row, accounts }];
    }),
  });
  const stamp = { at: 1, by: devbox };
  const existence = { removed: false, stamp };
  const pools = ["Daily work", "Side projects"].map((name, index) => ({
    id: AccountPoolKey.make(`user-pool-${index}`),
    provider: "claudeAgent" as const,
    existence: { ...existence, replacedBy: null },
    settings: { name, owner: "personal", keep: DEFAULT_KEEP, switchAutomatically: true, stamp },
  }));
  const spareKey = AccountKey.make("acct-backup");
  state.book = {
    ...emptyPoolBook(),
    pools,
    accounts: [
      {
        key: accountKey,
        provider: "claudeAgent",
        kind: "plan",
        owner: "personal",
        existence,
        settings: { name: "Shared Claude", color: "#135790", icon: "house", stamp },
      },
      ...(backup
        ? [
            {
              key: spareKey,
              provider: "claudeAgent" as const,
              kind: "plan" as const,
              owner: "personal",
              existence,
              settings: { name: backup.name, color: "#975310", icon: "house" as const, stamp },
            },
          ]
        : []),
    ],
    memberships: [
      ...pools.map(({ id }) => ({ poolId: id, key: accountKey, isBackup: false })),
      ...(backup ? [{ poolId: pools[0]!.id, key: spareKey, isBackup: true }] : []),
    ].map(({ poolId, key, isBackup }) => ({
      poolId,
      accountKey: key,
      existence: { ...existence, crossingAcceptedAt: null },
      settings: { backup: isBackup, order: 0, keep: null, stamp },
    })),
  };
  return accountKey;
}

it("marks the Backup account of a pool", async () => {
  setupSharedPools({ name: "Reserve Claude" });
  await using screen = await renderView();
  const daily = screen.getByRole("region", { name: "Daily work" });
  await expect
    .element(daily.getByRole("button", { name: "Reserve Claude Backup", exact: true }))
    .toBeVisible();
});

it.each([
  [false, "Reserve Claude is not signed in on devbox · biruk and devbox · work."],
  [true, "Reserve Claude is not signed in on any machine."],
])("claims no sign-in anywhere only when every machine was read: %s", async (allRead, text) => {
  setupSharedPools({ name: "Reserve Claude" });
  if (!allRead) {
    const fleet = state.accountFleet as { readonly enabled: ReadonlyArray<unknown> };
    state.accountFleet = {
      ...fleet,
      enabled: [...fleet.enabled, { environmentId: macbook, label: LABELS[macbook] }],
    };
  }
  await using screen = await renderView();
  await expect.element(screen.getByText("Not signed in", { exact: true })).toBeVisible();
  await expect.element(screen.getByText(text, { exact: true })).toBeInTheDocument();
});

it("still lists an account that was removed from its only pool", async () => {
  setupSharedPools({ name: "Reserve Claude" });
  const book = state.book!;
  state.book = {
    ...book,
    memberships: book.memberships.map((row) =>
      row.accountKey === AccountKey.make("acct-backup")
        ? { ...row, existence: { ...row.existence, removed: true } }
        : row,
    ),
  };
  await using screen = await renderView();
  await expect
    .element(
      screen
        .getByRole("region", { name: "Claude, not in a pool" })
        .getByRole("button", { name: /Reserve Claude/ }),
    )
    .toBeVisible();
  expect(
    screen
      .getByRole("region", { name: "Daily work" })
      .element()
      .textContent?.includes("Reserve Claude"),
  ).toBe(false);
});

it("shows a pooled account's limit as used when usage consumed is on", async () => {
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, usageLimitsShowUsed: true });
  onTestFinished(() => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS));
  setupSharedPools(null);
  await using screen = await renderView();
  const daily = screen.getByRole("region", { name: "Daily work" });
  await expect.element(daily.getByText(/88% used/)).toBeVisible();
  await expect.element(daily.getByText(/12% left/)).not.toBeInTheDocument();
});

it("says in each pool's row what that pool keeps, on the matching bar", async () => {
  setupSharedPools(null);
  const book = state.book!;
  // The week has 29% left, all of it kept by Daily work; the 5 hours have 12% left.
  state.book = {
    ...book,
    memberships: book.memberships.map((row, index) => ({
      ...row,
      settings: {
        ...row.settings,
        keep: index === 0 ? { _tag: "percent" as const, left: 30 } : null,
      },
    })),
  };
  await using screen = await renderView();
  const daily = screen.getByRole("region", { name: "Daily work" });
  await expect.element(daily.getByText("Paused, 29% left", { exact: true })).toBeVisible();
  await expect.element(daily.getByText(/^back /)).toBeVisible();
  const side = screen.getByRole("region", { name: "Side projects" });
  await expect.element(side.getByText("5 hours: 12% left", { exact: true })).toBeVisible();
  const widths = [daily, side].map(
    (pool) => pool.element().querySelector<HTMLElement>("[style*='width']")?.style.width,
  );
  expect(widths).toEqual(["29%", "12%"]);
});

it.each([
  ["on its only machine", [], true],
  ["while another machine can run it", ["signedIn"], false],
] as const)(
  "warns about an unchecked sign-in with no reading %s: %s",
  async (_name, others, warns) => {
    setupSharedPools(null);
    const signIns = [
      signIn("acct-main", devbox, "claude-main", "unknown"),
      ...others.map((status) => signIn("acct-main", devboxWork, "claude-main", status)),
    ];
    const base = fleetWith();
    const fleet = {
      ...base,
      accounts: base.accounts.map((row) => (row.key === "acct-main" ? { ...row, signIns } : row)),
    };
    state.accountFleet = {
      ...(state.accountFleet as object),
      fleet,
      load: { snapshots: registrySnapshots(fleet), loading: [], failed: [] },
    };
    state.accounts = fleetView(readings.filter((row) => row.accountKey !== "acct-main"));
    await using screen = await renderView();
    const daily = screen.getByRole("region", { name: "Daily work" });
    await expect
      .element(daily.getByText(warns ? "Checking sign-in…" : "Usage unknown", { exact: true }))
      .toBeVisible();
    expect(
      daily.getByRole("link", { name: "Review Shared Claude in Settings" }).elements(),
    ).toHaveLength(warns ? 1 : 0);
  },
);

it("shows a shared account and its limits in both named pools", async () => {
  const accountKey = setupSharedPools(null);
  await using screen = await renderView();
  await expect
    .element(
      screen
        .getByRole("region", { name: "Daily work" })
        .getByRole("button", { name: "Shared Claude Max", exact: true }),
    )
    .toBeVisible();
  await expect
    .element(
      screen
        .getByRole("region", { name: "Side projects" })
        .getByRole("button", { name: "Shared Claude Max", exact: true }),
    )
    .toBeVisible();
  const daily = screen.getByRole("region", { name: "Daily work" });
  const side = screen.getByRole("region", { name: "Side projects" });
  await expect.element(daily.getByText("9 sessions", { exact: true })).toBeVisible();
  for (const pool of [daily, side]) {
    await expect.element(pool.getByText(/^5 hours: \d+% left$/)).toBeVisible();
    await expect.element(pool.getByText(/resets \d{1,2}:40/)).toBeVisible();
  }
  expect(
    [...screen.container.querySelectorAll("[data-account-row]")].map((row) =>
      row.getAttribute("data-account-row"),
    ),
  ).toEqual([accountKey, accountKey]);
});

function setupNoPools() {
  setup({ fleet: { machines: [], pools: [], accounts: [] } });
  state.book = emptyPoolBook();
}

const newAccountDialog = () => page.getByRole("dialog", { name: "Add a Claude account" });

it("opens the new Add dialog from a page with no pools", async () => {
  setupNoPools();
  await using screen = await renderView();
  await screen.getByRole("button", { name: "Add account" }).click();
  await expect.element(newAccountDialog().getByRole("textbox", { name: "Name" })).toBeVisible();
  await expect
    .element(newAccountDialog().getByRole("checkbox", { name: "devbox · biruk", exact: true }))
    .toBeVisible();
  expect(state.dialogs).toEqual([]);
});

it("keeps the Add dialog and what was typed when the first pool arrives", async () => {
  setupNoPools();
  const view = () => (
    <AppAtomRegistryProvider>
      <UsageAccountsView frame={frame} />
    </AppAtomRegistryProvider>
  );
  await using screen = await render(view(), { router: "/usage" });
  await screen.getByRole("button", { name: "Add account" }).click();
  await userEvent.fill(newAccountDialog().getByRole("textbox", { name: "Name" }), "Side account");

  setupSharedPools(null);
  await act(() => appAtomRegistry.refresh(accountPools.fleetAtom));
  await screen.rerender(view());

  await expect.element(page.getByText("Daily work", { exact: true })).toBeInTheDocument();
  await expect
    .element(newAccountDialog().getByRole("textbox", { name: "Name" }))
    .toHaveValue("Side account");
});

it("disables Add account where the session cannot manage accounts", async () => {
  setupNoPools();
  state.accountFleet = { ...(state.accountFleet as object), manageable: new Set() };
  await using screen = await renderView();
  await expect.element(screen.getByRole("button", { name: "Add account" })).toBeDisabled();
});

it("shows the Add dialog on a touch phone without sideways scrolling", async () => {
  const size = { width: globalThis.innerWidth, height: globalThis.innerHeight };
  await page.viewport(390, 844);
  using _touch = coarsePointer();
  try {
    setupNoPools();
    await using screen = await renderView();
    await screen.getByRole("button", { name: "Add account" }).click();
    await expect.element(newAccountDialog()).toBeVisible();
    expect(globalThis.matchMedia("(pointer: coarse)").matches).toBe(true);
    const popup = newAccountDialog().element();
    const viewport = popup.querySelector('[data-slot="scroll-area-viewport"]')!;
    expect(viewport.scrollWidth).toBe(viewport.clientWidth);
    await expect.poll(() => popup.getBoundingClientRect().left).toBeGreaterThanOrEqual(0);
    await expect.poll(() => popup.getBoundingClientRect().right).toBeLessThanOrEqual(390);
  } finally {
    await page.viewport(size.width, size.height);
  }
});
