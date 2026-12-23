import {
  AccountKey,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type AccountColor,
  type AccountIconName,
  type AccountRegistrySnapshot,
  type AccountSignInStatus,
  type ServerProviderUsageLimits,
  type UsageAccountReading,
  type UsageActivityResult,
  type UsageConsumer,
  type UsageMachine,
  type UsageWindowForecast,
  type UsageWindowQuery,
  type UsageWindowResult,
} from "@t3tools/contracts";
import type {
  AccountFleet,
  AccountFleetAccount,
  AccountFleetSignIn,
} from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, clickWithFakeTimers, fakeTimers, render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { accountEnvironment } from "../../state/accounts";
import type { UsageFleetView } from "../../state/usageInsights";

const state = vi.hoisted(() => ({
  accounts: null as unknown,
  activity: null as unknown,
  window: (() => null) as (query: unknown) => unknown,
  refreshAccountReads: vi.fn(),
  accountFleet: null as unknown,
  presentations: new Map<string, unknown>(),
  threadRefs: [] as ReadonlyArray<unknown>,
  canManage: true,
  dialogs: [] as Array<{ readonly open: boolean; readonly mode: unknown }>,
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

function setup({
  fleet = fleetWith(),
  accounts = fleetView(readings),
  loading = [] as ReadonlyArray<EnvironmentId>,
  failed = [] as ReadonlyArray<EnvironmentId>,
}: {
  readonly fleet?: AccountFleet;
  readonly accounts?: UsageFleetView<ReadonlyArray<UsageAccountReading>>;
  readonly loading?: ReadonlyArray<EnvironmentId>;
  readonly failed?: ReadonlyArray<EnvironmentId>;
} = {}) {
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
  state.accountFleet = {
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
      const [name, plan] = Array.from(button?.querySelectorAll("span.truncate") ?? []);
      expect(textOf(plan ?? null)).toBe("ChatGPT Self Serve Business Prolite");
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

  it("points to Settings → Accounts when no account is registered", async () => {
    setup({ fleet: { machines: [], pools: [], accounts: [] } });
    await using screen = await renderView();
    await expect
      .element(screen.getByText(/No account is registered on the selected machines/))
      .toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Settings → Accounts" }))
      .toHaveAttribute("href", "/settings/accounts");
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

  it("prints no email address or organization name in any view", async () => {
    setup({
      fleet: fleetWith([
        signIn("acct-work", devboxWork, "claude-work"),
        signIn("acct-work", macbook, "claude-work-mac", "mismatch"),
      ]),
    });
    await using screen = await renderView();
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
