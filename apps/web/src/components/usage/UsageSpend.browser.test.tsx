import type { AccountSwitchRecord } from "@t3tools/contracts/accountSwitching";
import { AccountKey, AccountPoolKey, type AccountColor } from "@t3tools/contracts/accounts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  UsageActivityResult,
  UsageLedgerGroup,
  UsageLedgerQuery,
  UsageLedgerResult,
  UsageMachine,
  UsageTotals,
} from "@t3tools/contracts/usageLedger";
import type { AccountFleet, AccountFleetAccount } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import type { UsageFleetView } from "../../state/usageInsights";

const state = vi.hoisted(() => ({
  ledger: (() => null) as (query: UsageLedgerQuery) => unknown,
  activity: null as unknown,
  refreshUsageRead: vi.fn(),
  refreshAccountReads: vi.fn(),
  refreshProviders: vi.fn(),
  retryNow: vi.fn(),
  accountFleet: null as unknown,
  environments: [] as ReadonlyArray<unknown>,
  presentations: new Map<string, unknown>(),
  switches: [] as ReadonlyArray<unknown>,
  switchListArgs: [] as Array<readonly [unknown, unknown]>,
  failedSwitchEnvironments: [] as ReadonlyArray<EnvironmentId>,
}));

vi.mock(import("../../state/usageInsights"), async (original) => {
  const empty = {
    value: null,
    pending: false,
    asOf: null,
    machines: [],
    missingMachines: [],
    unavailable: [],
    allUnavailable: false,
    backfilling: false,
    failedEnvironments: [],
  };
  return {
    ...(await original()),
    useUsageLedger: ((_ids: unknown, query: UsageLedgerQuery) => state.ledger(query)) as never,
    useUsageAccounts: (() => empty) as never,
    useUsageActivity: (() => state.activity ?? empty) as never,
    refreshUsageRead: state.refreshUsageRead as never,
    refreshAccountReads: state.refreshAccountReads as never,
  };
});
vi.mock(import("../../state/accountSwitchList"), async (original) => ({
  ...(await original()),
  useAccountSwitchList: ((environmentIds: unknown, input: unknown) => {
    state.switchListArgs.push([environmentIds, input]);
    return {
      switches: state.switches,
      pending: false,
      failedEnvironments: state.failedSwitchEnvironments,
    };
  }) as never,
}));
vi.mock(import("../settings/accountsSettingsView"), async (original) => ({
  ...(await original()),
  useSwitchingRulesSource: (() => ({
    sourceId: null,
    settings: null,
    connected: true,
    loading: false,
    error: null,
  })) as never,
}));
vi.mock(import("../../state/accounts"), async (original) => ({
  ...(await original()),
  useAccountFleet: (() => state.accountFleet) as never,
}));

vi.mock(import("../../state/usage"), async (original) => ({
  ...(await original()),
  useUsage: (() => ({
    environments: state.environments,
    selectedEnvironments: state.environments,
  })) as never,
}));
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
vi.mock(import("../../state/use-atom-command"), async (original) => {
  const { environmentCatalog } = await import("../../connection/catalog");
  const { serverEnvironment } = await import("../../state/server");
  return {
    ...(await original()),
    useAtomCommand: ((command: unknown) =>
      command === environmentCatalog.retryNow
        ? state.retryNow
        : command === serverEnvironment.refreshProviders
          ? state.refreshProviders
          : async () => undefined) as never,
  };
});

import { UsageDetailBreadcrumb, UsageDetailView } from "./UsageDetailView";
import { UsagePage } from "./UsagePage";
import { parseUsageItemRef } from "./usageSearch";
import { ledgerWindow, type SelectedEnvironment } from "./usageSpend.logic";
import { UsageSpendView, useUsageSearch, type SpendFrame } from "./UsageSpendView";

const biruk = EnvironmentId.make("devbox-biruk");
const macbook = EnvironmentId.make("macbook");
const created = DateTime.makeUnsafe("2026-11-01T00:00:00Z");
const window = ledgerWindow(7, Date.parse("2026-12-17T12:00:00Z"));

const account = (
  key: string,
  label: string,
  color: AccountColor,
  organizationId: string | null = null,
): AccountFleetAccount => ({
  key: AccountKey.make(key),
  provider: "claudeAgent",
  organizationId,
  planKind: organizationId === null ? "individual" : "organization",
  plan: "max",
  scope: organizationId === null ? "personal" : "work",
  label: label as AccountFleetAccount["label"],
  icon: "house",
  color,
  poolOverride: null,
  createdAt: created,
  updatedAt: created,
  signIns: [],
});

// Work carries an organization the views must never print.
const fleet: AccountFleet = {
  machines: [],
  accounts: [
    account("acct-main", "Main", "#9a5bd8"),
    account("acct-spare", "Spare", "#4f7ee0"),
    account("acct-work", "Work", "#2f9e6e", "Acme Holdings"),
    account("acct-pro", "Pro", "#d9822b"),
    account("acct-plus", "Plus", "#c2417a"),
  ],
  pools: [],
};

const totals = (costUsd: number, tokens: number): UsageTotals => ({
  tokens: {
    input: tokens / 2,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheRead: tokens / 2,
    output: 0,
    reasoning: 0,
  },
  costUsd,
  requests: 10,
  unpricedRequests: 0,
  sessions: 2,
  activeHours: 2,
});
const group = (
  key: string,
  costUsd: number,
  tokens: number,
  label: string | null = null,
): UsageLedgerGroup => ({
  key,
  label,
  totals: totals(costUsd, tokens),
  latestContextTokens: null,
  compactions: null,
});
const result = (groups: ReadonlyArray<UsageLedgerGroup>): UsageLedgerResult => {
  const sum = (pick: (entry: UsageLedgerGroup) => number) =>
    groups.reduce((total, entry) => total + pick(entry), 0);
  return {
    totals: {
      ...totals(
        sum((entry) => entry.totals.costUsd),
        sum((entry) => entry.totals.tokens.input + entry.totals.tokens.cacheRead),
      ),
      requests: sum((entry) => entry.totals.requests),
    },
    previousTotals: null,
    groups,
    series: [
      {
        bucketStart: window.start,
        values: groups.map((entry) => ({
          key: entry.key,
          costUsd: entry.totals.costUsd,
          tokens: entry.totals.tokens.input + entry.totals.tokens.cacheRead,
        })),
      },
    ],
    oldestRecordAt: null,
  };
};

const answered = (label: string, environmentId: EnvironmentId): UsageMachine => ({
  environmentId,
  label,
  state: "answered",
  lastSeenAt: DateTime.makeUnsafe("2026-12-17T11:58:00Z"),
});
const view = (
  value: UsageLedgerResult | null,
  patch: Partial<UsageFleetView<UsageLedgerResult>> = {},
): UsageFleetView<UsageLedgerResult> => ({
  value,
  pending: false,
  asOf: value === null ? null : DateTime.makeUnsafe("2026-12-17T12:00:00Z"),
  machines: [answered("devbox · biruk", biruk)],
  missingMachines: [],
  unavailable: [],
  allUnavailable: false,
  backfilling: false,
  failedEnvironments: [],
  ...patch,
});

// Plus has the least cost but the most tokens, so the two views rank differently.
const byAccount = result([
  group("acct-main", 120, 400_000),
  group("acct-spare", 80, 300_000),
  group("acct-work", 60, 200_000),
  group("acct-pro", 40, 100_000),
  group("acct-plus", 20, 900_000),
]);
const byInitiative = result([
  group("payments-rework", 150, 900_000),
  group("usage-insights", 90, 600_000),
]);
const byModel = result([group("claude-opus-4-5", 100, 300_000)]);
const byThread = result([group("thread-1", 70, 200_000, "Fix checkout retries")]);

function fullFleet(query: UsageLedgerQuery) {
  const main = query.filter.accountKeys?.includes(AccountKey.make("acct-main")) ?? false;
  switch (query.groupBy) {
    case "account":
      return view(main ? result([group("acct-main", 120, 400_000)]) : byAccount);
    case "initiative":
      return view(byInitiative);
    case "model":
      return view(byModel);
    case "thread":
      return view(byThread);
    default:
      return view(result([]));
  }
}

function setup(ledger: (query: UsageLedgerQuery) => UsageFleetView<UsageLedgerResult>) {
  state.ledger = ledger;
  state.activity = null;
  state.refreshUsageRead.mockReset();
  state.refreshAccountReads.mockReset();
  state.refreshProviders.mockReset();
  state.retryNow.mockReset();
  state.environments = [];
  // Cleared, not replaced: the presentations atom can outlive a test still holding this map.
  state.presentations.clear();
  state.switches = [];
  state.switchListArgs = [];
  state.failedSwitchEnvironments = [];
  state.accountFleet = {
    fleet,
    load: { snapshots: [], loading: [], failed: [] },
    labelOf: (environmentId: EnvironmentId) => environmentId,
  };
}

const readable = (environmentId: EnvironmentId, label: string): SelectedEnvironment => ({
  environmentId,
  label,
  state: "readable",
  problem: null,
});
const devbox = readable(biruk, "devbox · biruk");

function UsageContent({
  selected = [devbox],
  retryEnvironments = () => {},
}: {
  readonly selected?: ReadonlyArray<SelectedEnvironment>;
  readonly retryEnvironments?: () => void;
}) {
  const search = useUsageSearch();
  const frame: SpendFrame = {
    view: search.view === "tokens" ? "tokens" : "cost",
    window,
    environmentIds: [biruk],
    selected,
    retryEnvironments,
    timeZone: "UTC",
    hour12: false,
  };
  const detail = parseUsageItemRef(search.detail);
  return detail === null ? (
    <UsageSpendView frame={frame} />
  ) : (
    <>
      <UsageDetailBreadcrumb frame={frame} itemRef={detail} />
      <UsageDetailView frame={frame} itemRef={detail} />
    </>
  );
}

function RefreshableContent() {
  const [shown, setShown] = useState(window);
  const move = (days: number) => setShown(ledgerWindow(days, Date.parse("2026-12-17T12:05:00Z")));
  const detail = parseUsageItemRef(useUsageSearch().detail);
  const frame: SpendFrame = {
    view: "cost",
    window: shown,
    environmentIds: [biruk],
    selected: [devbox],
    retryEnvironments: () => {},
    timeZone: "UTC",
    hour12: false,
  };
  return (
    <>
      <button type="button" data-move="7" onClick={() => move(7)} />
      <button type="button" data-move="30" onClick={() => move(30)} />
      {detail === null ? (
        <UsageSpendView frame={frame} />
      ) : (
        <UsageDetailView frame={frame} itemRef={detail} />
      )}
    </>
  );
}

const rowNames = (container: HTMLElement) =>
  Array.from(container.querySelectorAll("tbody a[aria-label]"), (link) =>
    link.getAttribute("aria-label"),
  );
const bandKeys = (container: HTMLElement) =>
  Array.from(
    new Set(
      Array.from(container.querySelectorAll("[data-band]"), (band) =>
        band.getAttribute("data-band"),
      ),
    ),
  );

it("stacks one band per account and ranks the table by cost", async () => {
  setup(fullFleet);
  await using screen = await render(<UsageContent />, { router: "/usage?view=cost" });
  await expect.element(screen.getByRole("link", { name: "Open Main's insights" })).toBeVisible();
  expect(bandKeys(screen.container).toSorted()).toEqual([
    "acct-main",
    "acct-plus",
    "acct-pro",
    "acct-spare",
    "acct-work",
  ]);
  expect(rowNames(screen.container)).toEqual([
    "Open Main's insights",
    "Open Spare's insights",
    "Open Work's insights",
    "Open Pro's insights",
    "Open Plus's insights",
  ]);
  expect(screen.container.querySelector("[data-usage-view]")?.getAttribute("data-usage-view")).toBe(
    "cost",
  );
});

it("prints each band's total beside its name in the chart legend", async () => {
  setup(fullFleet);
  await using screen = await render(<UsageContent />, { router: "/usage?view=cost" });
  await expect.element(screen.getByRole("link", { name: "Open Main's insights" })).toBeVisible();
  const names = screen.container.querySelector("[data-band-names]");
  expect(Array.from(names?.children ?? [], (entry) => entry.textContent).toSorted()).toEqual([
    "Main$120.00",
    "Plus$20.00",
    "Pro$40.00",
    "Spare$80.00",
    "Work$60.00",
  ]);
});

const costByType = { input: 10, cacheRead: 20.25, cacheWrite: 30, output: 37.25, other: 2.5 };
const splitCost = (query: UsageLedgerQuery) => {
  const answer = fullFleet(query);
  return answer.value === null
    ? answer
    : { ...answer, value: { ...answer.value, totals: { ...answer.value.totals, costByType } } };
};

it("shows Cost by type as bars with their amounts when the totals carry the split", async () => {
  setup(splitCost);
  await using screen = await render(<UsageContent />, { router: "/usage?view=cost" });
  await expect.element(screen.getByRole("list", { name: "Cost by type" })).toBeVisible();
  const legend = screen.container.querySelector('ul[aria-label="Cost by type"]');
  expect(Array.from(legend?.querySelectorAll("li") ?? [], (item) => item.textContent)).toEqual([
    "Input $10.00, 10.0%",
    "Cache read $20.25, 20.3%",
    "Cache write $30.00, 30.0%",
    "Output $37.25, 37.3%",
    "Other $2.50, 2.5%",
  ]);
  const bar = legend?.previousElementSibling;
  expect(
    Array.from(bar?.children ?? [], (segment) => Number((segment as HTMLElement).style.flexGrow)),
  ).toEqual([10, 20.25, 30, 37.25, 2.5]);
  expect(screen.container.querySelector('ul[aria-label="Tokens by type"]')).not.toBeNull();
});

it("hides Cost by type for totals from a peer that predates the split", async () => {
  setup(fullFleet);
  await using screen = await render(<UsageContent />, { router: "/usage?view=cost" });
  await expect.element(screen.getByRole("link", { name: "Open Main's insights" })).toBeVisible();
  expect(screen.container.textContent).not.toContain("Cost by type");
  expect(screen.container.querySelector('ul[aria-label="Tokens by type"]')).not.toBeNull();
});

it("keeps Cost by type out of the Tokens view", async () => {
  setup(splitCost);
  await using screen = await render(<UsageContent />, { router: "/usage?view=tokens" });
  await expect.element(screen.getByRole("list", { name: "Tokens by type" })).toBeVisible();
  expect(screen.container.textContent).not.toContain("Cost by type");
});

it("redraws the chart and table when Group by changes to Initiative", async () => {
  setup(fullFleet);
  await using screen = await render(<UsageContent />, { router: "/usage?view=cost" });
  await screen.getByRole("combobox", { name: "Group by" }).click();
  await page.getByRole("option", { name: "Initiative" }).click();
  await expect
    .element(screen.getByRole("link", { name: "Open insights for payments-rework" }))
    .toBeVisible();
  expect(bandKeys(screen.container).toSorted()).toEqual(["payments-rework", "usage-insights"]);
  expect(rowNames(screen.container)).toEqual([
    "Open insights for payments-rework",
    "Open insights for usage-insights",
  ]);
});

it("lists days newest first under Group by Day, not by cost", async () => {
  setup((query) =>
    query.groupBy === "day"
      ? view(
          result([
            group("2026-12-15", 90, 10),
            group("2026-12-17", 1, 10),
            group("2026-12-16", 40, 10),
          ]),
        )
      : fullFleet(query),
  );
  await using screen = await render(<UsageContent />, { router: "/usage?view=cost&group=day" });
  await expect
    .element(screen.getByRole("link", { name: "Open insights for Dec 17" }))
    .toBeVisible();
  expect(rowNames(screen.container)).toEqual([
    "Open insights for Dec 17",
    "Open insights for Dec 16",
    "Open insights for Dec 15",
  ]);
});

it("opens Main's detail from its row and Back returns to the list", async () => {
  setup(fullFleet);
  await using screen = await render(<UsageContent />, { router: "/usage?view=cost" });
  await screen.getByRole("link", { name: "Open Main's insights" }).click();
  await expect.element(screen.getByRole("heading", { name: "By model" })).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "By token type" })).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "Top threads" })).toBeVisible();
  await expect.element(screen.getByText("Cost on Main", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Fix checkout retries")).toBeVisible();
  expect(
    screen.container.querySelector("[data-usage-detail]")?.getAttribute("data-usage-detail"),
  ).toBe("account");

  await screen.getByText("Back", { exact: true }).click();
  await expect.element(screen.getByRole("link", { name: "Open Spare's insights" })).toBeVisible();
  expect(screen.container.querySelector("[data-usage-detail]")).toBeNull();
});

it("ranks by processed tokens in the Tokens view", async () => {
  setup(fullFleet);
  await using screen = await render(<UsageContent />, { router: "/usage?view=tokens" });
  await expect.element(screen.getByRole("link", { name: "Open Plus's insights" })).toBeVisible();
  expect(rowNames(screen.container)[0]).toBe("Open Plus's insights");
  expect(screen.container.querySelector("[data-usage-view]")?.getAttribute("data-usage-view")).toBe(
    "tokens",
  );
});

it("says how many machines are reporting beside partial figures", async () => {
  setup((query) => ({
    ...fullFleet(query),
    machines: [
      answered("devbox · biruk", biruk),
      { environmentId: macbook, label: "MacBook", state: "offline", lastSeenAt: null },
    ],
    missingMachines: [
      { environmentId: macbook, label: "MacBook", state: "offline", lastSeenAt: null },
    ],
  }));
  await using screen = await render(<UsageContent />, { router: "/usage" });
  await expect.element(screen.getByText("1 of 2 machines reporting")).toBeVisible();
  await expect.element(screen.getByText("MacBook has not reported")).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Open Main's insights" })).toBeVisible();
});

it("shows the skeleton while the first read is pending", async () => {
  setup(() => view(null, { pending: true }));
  await using screen = await render(<UsageContent />, { router: "/usage" });
  await vi.waitFor(() =>
    expect(screen.container.querySelector('[data-slot="skeleton"]')).not.toBeNull(),
  );
  expect(rowNames(screen.container)).toEqual([]);
});

it("names the period when it has no usage", async () => {
  setup(() => view(result([])));
  await using screen = await render(<UsageContent />, { router: "/usage" });
  await expect.element(screen.getByText("No usage in the past 7 days.")).toBeVisible();
});

it("says the history is being read, never that there is no usage, while backfilling", async () => {
  setup(() => view(result([]), { backfilling: true }));
  await using screen = await render(<UsageContent />, { router: "/usage" });
  await expect.element(screen.getByText("Reading your history…")).toBeVisible();
  expect(screen.container.textContent).not.toContain("No usage in the past");
});

it("puts the reading line above figures that are still growing", async () => {
  setup((query) => ({ ...fullFleet(query), backfilling: true }));
  await using screen = await render(<UsageContent />, { router: "/usage" });
  await expect.element(screen.getByText("Reading your history…")).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "Open Main's insights" })).toBeVisible();
});

it("says usage history is unavailable, with the reason, when no machine has a ledger", async () => {
  setup(() =>
    view(null, {
      allUnavailable: true,
      unavailable: [{ environmentId: biruk, label: "devbox · biruk", reason: "openFailed" }],
    }),
  );
  await using screen = await render(<UsageContent />, { router: "/usage" });
  await expect
    .element(
      screen.getByText("Usage history is unavailable on devbox · biruk. It could not be opened."),
    )
    .toBeVisible();
});

it("shows a failed read with Try again, which asks the machines again", async () => {
  setup(() => view(null, { failedEnvironments: [biruk] }));
  await using screen = await render(<UsageContent />, { router: "/usage" });
  await expect.element(screen.getByText("Usage could not be read.")).toBeVisible();
  await screen.getByRole("button", { name: "Try again" }).click();
  expect(state.refreshUsageRead).toHaveBeenCalledTimes(1);
});

it("offers Try again when a read neither answers nor fails within 30 seconds", async () => {
  setup(() => view(null, { pending: true }));
  using _timers = fakeTimers();
  await using screen = await render(<UsageContent />, { router: "/usage" });
  await act(() => vi.advanceTimersByTimeAsync(29_999));
  expect(screen.container.textContent).not.toContain("No machine answered within 30 seconds.");
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(screen.container.textContent).toContain("No machine answered within 30 seconds.");
  expect(screen.container.querySelector("button")?.textContent).toBe("Try again");
});

const answersOnlyFirstWindow = (query: UsageLedgerQuery) =>
  DateTime.toEpochMillis(query.end) === DateTime.toEpochMillis(window.end)
    ? fullFleet(query)
    : view(null, { pending: true });

it.each([
  ["a refresh that starts a new window", 7],
  ["a period change", 30],
])(
  "keeps the last figures, says they are not refreshed and offers Try again when %s never answers",
  async (_name, windowDays) => {
    setup(answersOnlyFirstWindow);
    using _timers = fakeTimers();
    await using screen = await render(<RefreshableContent />, {
      router: "/usage?view=cost",
    });
    await expect.element(screen.getByRole("link", { name: "Open Main's insights" })).toBeVisible();
    await act(() =>
      screen.container.querySelector<HTMLElement>(`[data-move="${windowDays}"]`)?.click(),
    );
    await act(() => vi.advanceTimersByTimeAsync(29_999));
    expect(screen.container.textContent).not.toContain("Not refreshed");
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(rowNames(screen.container)).toContain("Open Main's insights");
    expect(screen.container.textContent).toContain("Not refreshed · figures from 12:00");
    await expect.element(screen.getByRole("button", { name: "Try again" })).toBeVisible();
  },
);

it("prints no email address or organization name in the list or a detail", async () => {
  setup(fullFleet);
  await using list = await render(<UsageContent />, { router: "/usage?view=cost" });
  await expect.element(list.getByRole("link", { name: "Open Work's insights" })).toBeVisible();
  expect(list.container.textContent).not.toMatch(/@|Acme/);
  await list.unmount();

  await using detail = await render(<UsageContent />, {
    router: "/usage?view=cost&detail=account%3Aacct-work",
  });
  await expect.element(detail.getByRole("heading", { name: "By model" })).toBeVisible();
  expect(detail.container.textContent).not.toMatch(/@|Acme/);
});

describe("machines the figures leave out", () => {
  it("counts a selected environment whose read failed and asks it again", async () => {
    setup((query) => ({ ...fullFleet(query), failedEnvironments: [macbook] }));
    const retryEnvironments = vi.fn();
    await using screen = await render(
      <UsageContent
        selected={[devbox, readable(macbook, "MacBook")]}
        retryEnvironments={retryEnvironments}
      />,
      { router: "/usage?view=cost" },
    );
    await expect.element(screen.getByText("1 of 2 machines reporting")).toBeVisible();
    await expect.element(screen.getByText("MacBook could not report usage")).toBeVisible();
    await screen.getByRole("button", { name: "Try again" }).click();
    expect(state.refreshUsageRead).toHaveBeenCalledTimes(1);
    expect(retryEnvironments).toHaveBeenCalledTimes(1);
  });

  it.each(["/usage?view=cost", "/usage?view=cost&detail=account%3Aacct-main"])(
    "says why a selected environment was not read at %s",
    async (router) => {
      setup(fullFleet);
      await using screen = await render(
        <UsageContent
          selected={[
            devbox,
            {
              environmentId: macbook,
              label: "MacBook",
              state: "unreadable",
              problem: "This environment is not connected.",
            },
          ]}
        />,
        { router },
      );
      await expect.element(screen.getByText("1 of 2 machines reporting")).toBeVisible();
      await expect
        .element(screen.getByText("MacBook: This environment is not connected."))
        .toBeVisible();
      await expect.element(screen.getByRole("button", { name: "Try again" })).toBeVisible();
    },
  );

  it("names a machine whose ledger is unavailable, with the reason", async () => {
    setup((query) => ({
      ...fullFleet(query),
      machines: [answered("devbox · biruk", biruk), answered("MacBook", macbook)],
      unavailable: [{ environmentId: macbook, label: "MacBook", reason: "newerFormat" }],
    }));
    await using screen = await render(<UsageContent />, { router: "/usage?view=cost" });
    await expect.element(screen.getByText("1 of 2 machines reporting")).toBeVisible();
    await expect
      .element(
        screen.getByText(
          "Usage history is unavailable on MacBook. A newer version of RuCode wrote it.",
        ),
      )
      .toBeVisible();
    await expect.element(screen.getByRole("link", { name: "Open Main's insights" })).toBeVisible();
  });
});

describe("the period a comparison names", () => {
  const comparedDay = () =>
    view({ ...result([group("2026-12-16", 120, 400_000)]), previousTotals: totals(100, 400_000) });

  it.each(["detail=day%3A2026-12-16", "filter=day%3A2026-12-16"])(
    "compares one day with the previous day, by the hour, for %s",
    async (item) => {
      setup(comparedDay);
      await using screen = await render(<UsageContent />, {
        router: `/usage?view=cost&group=day&${item}`,
      });
      await expect.element(screen.getByText("+20% vs previous day")).toBeVisible();
      await expect.element(screen.getByRole("heading", { name: "Hourly cost" })).toBeVisible();
      expect(screen.container.textContent).not.toContain("Daily cost");
    },
  );

  it("does not call a day without usage an empty period", async () => {
    setup(() => view({ ...result([]), totals: { ...totals(0, 0), requests: 0 } }));
    await using screen = await render(<UsageContent />, {
      router: "/usage?view=cost&detail=day%3A2026-12-16",
    });
    await expect.element(screen.getByText("No usage on this day.")).toBeVisible();
  });

  const compared = (query: UsageLedgerQuery) => {
    const answer = answersOnlyFirstWindow(query);
    return answer.value === null
      ? answer
      : { ...answer, value: { ...answer.value, previousTotals: totals(100, 400_000) } };
  };

  it.each([
    ["list", ""],
    ["detail", "&detail=account%3Aacct-main"],
  ])("keeps the old period on kept figures in the %s after a period change", async (_, item) => {
    setup(compared);
    using _timers = fakeTimers();
    await using screen = await render(<RefreshableContent />, {
      router: `/usage?view=cost${item}`,
    });
    await expect.element(screen.getByText(/vs previous 7 days/)).toBeVisible();
    const days = () =>
      Array.from(
        screen.container.querySelectorAll(".sr-only tbody th"),
        (header) => header.textContent,
      );
    const firstDays = days();
    expect(firstDays).toHaveLength(7);
    const byModelRows = rowNames(screen.container);
    await act(() => screen.container.querySelector<HTMLElement>('[data-move="30"]')?.click());
    expect(screen.container.textContent).toContain("vs previous 7 days");
    expect(screen.container.textContent).not.toContain("30 days");
    expect(days()).toEqual(firstDays);
    expect(rowNames(screen.container)).toEqual(byModelRows);
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.container.textContent).toContain(
      "Not refreshed · figures from 12:00 for the past 7 days",
    );
  });
});

describe("an initiative's agents right now", () => {
  const detail = { router: "/usage?view=cost&detail=initiative%3Apayments-rework" };
  const activityView = (value: UsageActivityResult | null, pending = false) => ({
    ...view(null),
    value,
    pending,
  });

  it("claims nothing while the activity read is loading", async () => {
    setup(fullFleet);
    state.activity = activityView(null, true);
    await using screen = await render(<UsageContent />, detail);
    await expect.element(screen.getByText("Right now")).toBeVisible();
    expect(screen.container.textContent).not.toContain("No agents running");
    expect(screen.container.textContent).not.toContain("per hour in all");
  });

  it("says the activity could not be read and reads it again", async () => {
    setup(fullFleet);
    state.activity = activityView(null);
    await using screen = await render(<UsageContent />, detail);
    await expect.element(screen.getByText("Running agents could not be read.")).toBeVisible();
    expect(screen.container.textContent).not.toContain("No agents running");
    expect(screen.container.textContent).not.toContain("per hour in all");
    await screen.getByRole("button", { name: "Try again" }).click();
    expect(state.refreshUsageRead).toHaveBeenCalledWith([biruk], { _tag: "activity" });
  });

  it("says no agents are running once the read says so", async () => {
    setup(fullFleet);
    state.activity = activityView({ windows: [], rows: [] });
    await using screen = await render(<UsageContent />, detail);
    await expect.element(screen.getByText("No agents running")).toBeVisible();
    await expect.element(screen.getByText("$0.00 per hour in all")).toBeVisible();
  });

  it("names a machine missing from the activity read alone", async () => {
    const machines = [answered("devbox · biruk", biruk), answered("MacBook", macbook)];
    setup((query) => ({ ...fullFleet(query), machines }));
    state.activity = {
      ...activityView({ windows: [], rows: [] }),
      failedEnvironments: [macbook],
    };
    await using screen = await render(
      <UsageContent selected={[devbox, readable(macbook, "MacBook")]} />,
      detail,
    );
    await expect.element(screen.getByText("MacBook could not report usage")).toBeVisible();
  });
});

it("numbers a removed account in its detail as the list does", async () => {
  const removed = result([
    group("acct-gone-a", 50, 100),
    group("acct-gone-b", 40, 100),
    group("acct-main", 30, 100),
  ]);
  setup((query) => {
    const [key] = query.filter.accountKeys ?? [];
    if (query.groupBy !== "account") return fullFleet(query);
    return view(key === undefined ? removed : result([group(key, 40, 100)]));
  });
  await using screen = await render(<UsageContent />, { router: "/usage?view=cost" });
  await screen.getByRole("link", { name: "Open Removed account 2's insights" }).click();
  await expect
    .element(screen.getByText("Cost on Removed account 2", { exact: true }))
    .toBeVisible();
  expect(screen.container.querySelector('li[aria-current="page"]:last-child')?.textContent).toBe(
    "Removed account 2",
  );
});

describe("the page's environments", () => {
  const environment = (
    environmentId: EnvironmentId,
    label: string,
    phase: string,
    error: string | null = null,
  ) => {
    state.environments = [
      ...state.environments,
      {
        environmentId,
        label,
        pinned: false,
        isPending: false,
        canReadDiagnostics: phase === "connected" && error === null,
        accessRequests: [],
        isConnected: phase === "connected",
        error,
        summary: null,
      },
    ];
    state.presentations.set(environmentId, {
      entry: { enabled: true },
      connection: { phase, error: null, traceId: null },
      serverConfig: null,
      refusedRouteIds: [],
    });
  };

  it("settles on why a disconnected environment has no figures and reconnects it", async () => {
    setup(fullFleet);
    environment(biruk, "devbox · biruk", "offline", "This environment is not connected.");
    await using _screen = await render(<UsagePage />, { router: "/usage?view=cost" });
    await expect.element(page.getByText("This environment is not connected.")).toBeVisible();
    await page.getByRole("button", { name: "Try again" }).click();
    expect(state.retryNow).toHaveBeenCalledWith(biruk);
    await page.getByRole("button", { name: "Refresh usage" }).click();
    expect(state.retryNow).toHaveBeenCalledTimes(2);
  });

  it("stops showing the skeleton when connecting takes longer than 30 seconds", async () => {
    setup(fullFleet);
    environment(biruk, "devbox · biruk", "connecting");
    using _timers = fakeTimers();
    await using _screen = await render(<UsagePage />, { router: "/usage?view=cost" });
    await act(() => vi.advanceTimersByTimeAsync(29_999));
    expect(document.querySelector('[data-slot="skeleton"]')).not.toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(document.querySelector('[data-slot="skeleton"]')).toBeNull();
    expect(document.body.textContent).toContain("Try again");
  });

  it("marks an unread environment in the header and its menu", async () => {
    setup(fullFleet);
    environment(biruk, "devbox · biruk", "connected");
    environment(
      macbook,
      "MacBook",
      "connected",
      "This connection does not have access to diagnostics and usage.",
    );
    await using _screen = await render(<UsagePage />, { router: "/usage?view=cost" });
    await expect.element(page.getByText("1 of 2 machines reporting")).toBeVisible();
    const filter = page.getByRole("button", { name: /^All environments/ });
    await expect
      .element(filter.getByLabelText("Some environments could not report usage"))
      .toBeVisible();
    await filter.click();
    await expect
      .element(page.getByRole("menuitemcheckbox", { name: /MacBook/ }))
      .toHaveTextContent("MacBookUnavailable");
    await expect
      .element(
        page
          .getByRole("menu")
          .getByText("MacBook: This connection does not have access to diagnostics and usage."),
      )
      .toBeVisible();
  });

  it.each([
    ["an open day detail", "detail=day%3A2026-12-16", ["day", "model", "thread"]],
    ["a day filter", "filter=day%3A2026-12-16", ["account"]],
  ])("reads %s again on Refresh", async (_, item, groups) => {
    setup(fullFleet);
    environment(biruk, "devbox · biruk", "connected");
    await using _screen = await render(<UsagePage />, { router: `/usage?view=cost&${item}` });
    await page.getByRole("button", { name: "Refresh usage" }).click();
    const queries = state.refreshUsageRead.mock.calls.map(
      ([, request]) => (request as { readonly query: UsageLedgerQuery }).query,
    );
    expect(queries.map((query) => query.groupBy).toSorted()).toEqual(groups);
    for (const query of queries) {
      expect(DateTime.formatIso(query.start)).toBe("2026-12-16T00:00:00.000Z");
      expect(DateTime.formatIso(query.end)).toBe("2026-12-17T00:00:00.000Z");
    }
  });

  const switchRecord = (
    switchId: string,
    iso: string,
    from: string,
    to: string,
    threadTitle: string,
  ): AccountSwitchRecord => ({
    switchId,
    threadId: ThreadId.make(`thread-${switchId}`),
    environmentId: biruk,
    runId: null,
    threadTitle,
    provider: "claudeAgent",
    poolKey: AccountPoolKey.make("claudeAgent:personal"),
    fromAccountKey: AccountKey.make(from),
    toAccountKey: AccountKey.make(to),
    fromInstanceId: ProviderInstanceId.make(`claude-${from}`),
    toInstanceId: ProviderInstanceId.make(`claude-${to}`),
    at: DateTime.makeUnsafe(iso),
    reason: "fiveHourLow",
    trigger: null,
    method: "nativeResume",
    contextTokens: null,
    compactedFromTokens: null,
    savedMinutes: null,
    firstTurnCacheWriteTokens: null,
    settledAt: null,
  });
  // The mock's switch history up to Thursday 14:05, and a Codex move Main took no part in.
  const switchHistory = [
    switchRecord(
      "upstream",
      "2026-12-17T10:41:00Z",
      "acct-spare",
      "acct-main",
      "Upstream sync dry run",
    ),
    switchRecord(
      "docs",
      "2026-12-17T09:30:00Z",
      "acct-plus",
      "acct-pro",
      "Fix the docs link checker",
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
  ];
  const switchRows = () =>
    Array.from(document.querySelectorAll("tr[data-switch]"), (row) =>
      Array.from(row.querySelectorAll("td"), (cell) => cell.textContent?.trim() ?? ""),
    );

  it("lists an account's switches this week in its Cost detail, each linking to its thread", async () => {
    setup(fullFleet);
    environment(biruk, "devbox · biruk", "connected");
    state.switches = switchHistory;
    using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-17T14:05:00Z"));
    await using _screen = await render(<UsagePage />, {
      router: "/usage?view=cost&detail=account%3Aacct-main",
    });
    await expect.element(page.getByRole("heading", { name: "Switches this week" })).toBeVisible();
    await expect.element(page.getByText("3 switches", { exact: true })).toBeVisible();
    const rows = switchRows();
    expect(rows.map(([, thread, move]) => [thread, move])).toEqual([
      ["Upstream sync dry run", "Spare → Main"],
      ["Review the usage ledger migration", "Main → Spare"],
      ["account-fleet · wave 1, phase 4", "Main → Spare"],
    ]);
    // The page formats in the browser's own zone and clock, so only the shape is fixed.
    for (const [time] of rows) expect(time).toMatch(/\d{1,2}:\d{2}( [AP]M)?$/);
    await expect
      .element(page.getByRole("link", { name: "Review the usage ledger migration" }))
      .toHaveAttribute("href", "/devbox-biruk/thread-migration");
    expect(state.switchListArgs.at(-1)).toEqual([
      [biruk],
      {
        since: DateTime.makeUnsafe("2026-12-10T14:05:00Z"),
        accountKeys: [AccountKey.make("acct-main")],
        limit: 200,
      },
    ]);
  });

  it("reads None under an account's empty period when it made no switch this week", async () => {
    setup(() => view({ ...result([]), totals: { ...totals(0, 0), requests: 0 } }));
    environment(biruk, "devbox · biruk", "connected");
    await using _screen = await render(<UsagePage />, {
      router: "/usage?view=cost&detail=account%3Aacct-main",
    });
    await expect.element(page.getByText(/^No usage in the past/)).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "Switches this week" })).toBeVisible();
    await expect.element(page.getByText("None", { exact: true })).toBeVisible();
    expect(switchRows()).toEqual([]);
  });

  it("names the machine that failed instead of an empty table when no switch was read", async () => {
    setup(() => view({ ...result([]), totals: { ...totals(0, 0), requests: 0 } }));
    environment(biruk, "devbox · biruk", "connected");
    state.failedSwitchEnvironments = [biruk];
    await using _screen = await render(<UsagePage />, {
      router: "/usage?view=cost&detail=account%3Aacct-main",
    });
    await expect.element(page.getByRole("heading", { name: "Switches this week" })).toBeVisible();
    await expect.element(page.getByText(/^Switches on .* could not be read\.$/)).toBeVisible();
    expect(document.querySelectorAll("table th")).toHaveLength(0);
  });

  it("lists no switches in a detail that is not an account's", async () => {
    setup(() => view(result([group("2026-12-16", 120, 400_000)])));
    environment(biruk, "devbox · biruk", "connected");
    state.switches = switchHistory;
    await using _screen = await render(<UsagePage />, {
      router: "/usage?view=cost&group=day&detail=day%3A2026-12-16",
    });
    await expect.element(page.getByRole("heading", { name: "Hourly cost" })).toBeVisible();
    expect(page.getByRole("heading", { name: "Switches this week" }).elements()).toEqual([]);
  });

  it("reads the accounts again only after a machine has new limits", async () => {
    setup(fullFleet);
    environment(biruk, "devbox · biruk", "connected");
    state.presentations.set(biruk, {
      entry: { enabled: true, target: { label: "devbox · biruk" } },
      connection: { phase: "connected", error: null, traceId: null },
      serverConfig: { providers: [], usageLimitSources: [] },
      refusedRouteIds: [],
    });
    const checks: Array<PromiseWithResolvers<unknown>> = [];
    state.refreshProviders.mockImplementation(() => {
      const check = Promise.withResolvers<unknown>();
      checks.push(check);
      return check.promise;
    });
    await using _screen = await render(<UsagePage />, { router: "/usage?view=accounts" });
    await vi.waitFor(() => expect(checks).toHaveLength(1));
    expect(state.refreshAccountReads).not.toHaveBeenCalled();
    await act(() => checks[0]!.resolve({ _tag: "Success" }));
    await vi.waitFor(() => expect(state.refreshAccountReads.mock.calls).toEqual([[[biruk]]]));

    await page.getByRole("button", { name: "Refresh limits" }).click();
    await vi.waitFor(() => expect(checks).toHaveLength(2));
    expect(state.refreshAccountReads).toHaveBeenCalledTimes(1);
    await act(() => checks[1]!.resolve({ _tag: "Failure" }));
    await vi.waitFor(() => expect(state.refreshAccountReads).toHaveBeenCalledTimes(2));
  });
});
