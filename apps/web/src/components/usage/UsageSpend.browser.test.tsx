import {
  AccountKey,
  EnvironmentId,
  type AccountColor,
  type UsageLedgerGroup,
  type UsageLedgerQuery,
  type UsageLedgerResult,
  type UsageMachine,
  type UsageTotals,
} from "@t3tools/contracts";
import type { AccountFleet, AccountFleetAccount } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import type { UsageFleetView } from "../../state/usageInsights";

const state = vi.hoisted(() => ({
  ledger: (() => null) as (query: UsageLedgerQuery) => unknown,
  refreshUsageRead: vi.fn(),
  accountFleet: null as unknown,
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
    failedEnvironments: [],
  };
  return {
    ...(await original()),
    useUsageLedger: ((_ids: unknown, query: UsageLedgerQuery) => state.ledger(query)) as never,
    useUsageAccounts: (() => empty) as never,
    useUsageActivity: (() => empty) as never,
    refreshUsageRead: state.refreshUsageRead as never,
  };
});
vi.mock(import("../../state/accounts"), async (original) => ({
  ...(await original()),
  useAccountFleet: (() => state.accountFleet) as never,
}));

import { UsageDetailBreadcrumb, UsageDetailView } from "./UsageDetailView";
import { parseUsageItemRef } from "./usageSearch";
import { ledgerWindow } from "./usageSpend.logic";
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
  state.refreshUsageRead.mockReset();
  state.accountFleet = {
    fleet,
    load: { snapshots: [], loading: [], failed: [] },
    labelOf: (environmentId: EnvironmentId) => environmentId,
  };
}

function UsageContent() {
  const search = useUsageSearch();
  const frame: SpendFrame = {
    view: search.view === "tokens" ? "tokens" : "cost",
    windowDays: 7,
    window,
    environmentIds: [biruk],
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
  const [shown, setShown] = useState({ windowDays: 7, window });
  const move = (windowDays: number) =>
    setShown({ windowDays, window: ledgerWindow(windowDays, Date.parse("2026-12-17T12:05:00Z")) });
  const frame: SpendFrame = {
    view: "cost",
    windowDays: shown.windowDays,
    window: shown.window,
    environmentIds: [biruk],
    timeZone: "UTC",
    hour12: false,
  };
  return (
    <>
      <button type="button" data-move="7" onClick={() => move(7)} />
      <button type="button" data-move="30" onClick={() => move(30)} />
      <UsageSpendView frame={frame} />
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
