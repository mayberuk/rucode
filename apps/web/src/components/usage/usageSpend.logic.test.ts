import {
  AccountKey,
  EnvironmentId,
  type AccountColor,
  type UsageLedgerGroup,
  type UsageLedgerResult,
  type UsageMachine,
  type UsageTotals,
} from "@t3tools/contracts";
import type { AccountFleet, AccountFleetAccount } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  bandColor,
  detailSections,
  groupPresentation,
  itemSelection,
  ledgerWindow,
  machineCoverage,
  previousChange,
  rankGroups,
  remainder,
  removedAccountOrdinals,
  rowLinkName,
  stackedSeries,
  topRows,
  type LabelContext,
  type SelectedEnvironment,
} from "./usageSpend.logic";

const created = DateTime.makeUnsafe("2026-11-01T00:00:00Z");
const account = (
  key: string,
  label: string | null,
  color: AccountColor,
  scope: "personal" | "work" = "personal",
): AccountFleetAccount => ({
  key: AccountKey.make(key),
  provider: "claudeAgent",
  organizationId: null,
  planKind: "individual",
  plan: "max",
  scope,
  label: label as AccountFleetAccount["label"],
  icon: "house",
  color,
  poolOverride: null,
  createdAt: created,
  updatedAt: created,
  signIns: [],
});

const main = account("acct-main", "Main", "#9a5bd8");
const spare = account("acct-spare", "Spare", "#4f7ee0");
const fleet: AccountFleet = { machines: [], accounts: [main, spare], pools: [] };

const context = (registry: LabelContext["registry"], keys: string[] = []): LabelContext => ({
  fleet,
  registry,
  removedOrdinals: removedAccountOrdinals(keys, fleet),
});
const ready = { loading: false, failed: false };

const totals = (costUsd: number, tokens = 0): UsageTotals => ({
  tokens: {
    input: tokens,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheRead: 0,
    output: 0,
    reasoning: 0,
  },
  costUsd,
  requests: 1,
  unpricedRequests: 0,
  sessions: 1,
  activeHours: 1,
});
const group = (key: string, costUsd: number, tokens = 0): UsageLedgerGroup => ({
  key,
  label: null,
  totals: totals(costUsd, tokens),
  latestContextTokens: null,
  compactions: null,
});

describe("account labels", () => {
  it("uses the fleet's label for a known account and keeps its colour", () => {
    expect(groupPresentation("account", { key: "acct-main", label: null }, context(ready))).toEqual(
      { name: "Main", muted: false, account: main },
    );
  });

  it("numbers removed accounts in key order and never prints the key", () => {
    const keys = ["acct-zeta", "acct-alpha", "acct-main"];
    const labels = ["acct-zeta", "acct-alpha"].map((key) =>
      groupPresentation("account", { key, label: null }, context(ready, keys)),
    );
    expect(labels).toEqual([
      { name: "Removed account 2", muted: true, account: null },
      { name: "Removed account", muted: true, account: null },
    ]);
  });

  it.each([
    ["loading", { loading: true, failed: true }, "Loading account…"],
    ["failed", { loading: false, failed: true }, "Unknown account"],
  ])("does not call an account removed while a registry is %s", (_state, registry, name) => {
    expect(
      groupPresentation(
        "account",
        { key: "acct-gone", label: null },
        context(registry, ["acct-gone"]),
      ),
    ).toEqual({ name, muted: true, account: null });
  });

  it.each([
    ["account", "none", "No account"],
    ["initiative", "none", "Not in an initiative"],
    ["thread", "other", "Other"],
    ["source", "textGeneration", "Titles and commits"],
    ["source", "thread", "RuCode thread"],
    ["source", "dispatch", "Dispatch run"],
    ["initiative", "checkout-retries", "checkout-retries"],
    ["model", "claude-opus-5-5", "claude-opus-5-5"],
  ] as const)("labels %s %s as %s", (groupBy, key, name) => {
    expect(groupPresentation(groupBy, { key, label: null }, context(ready)).name).toBe(name);
  });
});

describe("row links", () => {
  it("names an account row by whose insights it opens and any other row by what it opens", () => {
    expect(rowLinkName("account", "Main")).toBe("Open Main's insights");
    expect(rowLinkName("initiative", "checkout-retries")).toBe(
      "Open insights for checkout-retries",
    );
  });

  it("selects one item for its detail view and refuses what is not one item", () => {
    expect(itemSelection({ groupBy: "account", key: "acct-main" })).toEqual({
      filter: { accountKeys: ["acct-main"] },
    });
    expect(itemSelection({ groupBy: "account", key: "none" })).toEqual({
      filter: { accountKeys: ["none"] },
    });
    expect(itemSelection({ groupBy: "initiative", key: "none" })).toBeNull();
    expect(itemSelection({ groupBy: "thread", key: "other" })).toBeNull();
    expect(itemSelection({ groupBy: "source", key: "carrier-pigeon" })).toBeNull();
    expect(itemSelection({ groupBy: "day", key: "2026-12-17" })).toEqual({
      filter: {},
      window: {
        start: DateTime.makeUnsafe("2026-12-17T00:00:00Z"),
        end: DateTime.makeUnsafe("2026-12-18T00:00:00Z"),
        bucket: "hour",
        span: "day",
      },
    });
  });
});

describe("stacking", () => {
  const window = ledgerWindow(3, Date.parse("2026-12-17T14:05:00Z"));
  const day = (iso: string) => DateTime.makeUnsafe(`${iso}T00:00:00Z`);
  const result: UsageLedgerResult = {
    totals: totals(0),
    previousTotals: null,
    groups: [],
    series: [
      {
        bucketStart: day("2026-12-15"),
        values: ["a", "b", "c", "d", "e", "f"].map((key, index) => ({
          key,
          costUsd: 60 - index * 10,
          tokens: index,
        })),
      },
      { bucketStart: day("2026-12-17"), values: [{ key: "g", costUsd: 1, tokens: 0 }] },
    ],
    oldestRecordAt: null,
  };

  it("covers whole UTC days up to now", () => {
    expect(window).toEqual({
      start: day("2026-12-15"),
      end: DateTime.makeUnsafe("2026-12-17T14:05:00Z"),
      bucket: "day",
      span: 3,
    });
  });

  it("keeps the top five by the metric, folds the rest into Other and fills empty days", () => {
    expect(stackedSeries(result, "cost", window)).toEqual({
      buckets: [day("2026-12-15"), day("2026-12-16"), day("2026-12-17")],
      bands: [
        { key: "a", values: [60, 0, 0] },
        { key: "b", values: [50, 0, 0] },
        { key: "c", values: [40, 0, 0] },
        { key: "d", values: [30, 0, 0] },
        { key: "e", values: [20, 0, 0] },
        { key: "other", values: [10, 0, 1] },
      ],
    });
  });

  it("colours account bands with the account and every other band with neutral ink", () => {
    expect(bandColor("account", "acct-spare", 0, fleet)).toBe("#4f7ee0");
    expect(bandColor("account", "acct-gone", 0, fleet)).toBe(
      "color-mix(in oklab, var(--foreground) 100%, var(--background))",
    );
    expect(bandColor("initiative", "checkout-retries", 1, fleet)).toBe(
      "color-mix(in oklab, var(--foreground) 80%, var(--background))",
    );
    expect(bandColor("account", "other", 0, fleet)).toBe(
      "color-mix(in oklab, var(--foreground) 30%, var(--background))",
    );
  });
});

describe("ranking", () => {
  it("ranks by tokens in the Tokens view and keeps Other last", () => {
    const ranked = rankGroups(
      [group("other", 900, 900), group("cheap", 1, 500), group("dear", 100, 10)],
      "tokens",
    );
    expect(ranked.map((entry) => entry.key)).toEqual(["cheap", "dear", "other"]);
  });

  it("lists days newest first whatever they cost, with Other last", () => {
    const ranked = rankGroups(
      [
        group("2026-12-15", 90, 10),
        group("2026-12-17", 1, 10),
        group("other", 500, 10),
        group("2026-12-16", 40, 10),
      ],
      "cost",
      "day",
    );
    expect(ranked.map((entry) => entry.key)).toEqual([
      "2026-12-17",
      "2026-12-16",
      "2026-12-15",
      "other",
    ]);
  });

  it("sums the rows past the limit into one row", () => {
    expect(topRows([group("a", 3, 30), group("b", 2, 20), group("c", 1, 10)], 1).rest).toEqual({
      count: 2,
      costUsd: 3,
      tokens: 30,
    });
    expect(topRows([group("a", 3)], 1).rest).toBeNull();
  });

  it("gives the part of a total its listed rows leave out", () => {
    const rest = remainder(totals(512.4, 100), [group("a", 71.35, 40), group("b", 64.1, 10)]);
    expect(rest?.costUsd).toBeCloseTo(376.95);
    expect(rest?.tokens).toBe(50);
    expect(remainder(totals(5, 5), [group("a", 5, 5)])).toBeNull();
  });
});

describe("previous period", () => {
  it("is the change against the equally long period before", () => {
    expect(previousChange(totals(118), totals(100), "cost")).toBeCloseTo(0.18);
    expect(previousChange(totals(0, 88), totals(0, 100), "tokens")).toBeCloseTo(-0.12);
  });

  it("has nothing to compare against an empty or missing period", () => {
    expect(previousChange(totals(10), totals(0), "cost")).toBeNull();
    expect(previousChange(totals(10), null, "cost")).toBeNull();
  });
});

describe("detail sections", () => {
  it.each([
    [
      "account",
      { topList: "threads", topListGroupBy: "thread", costOnAccount: true, agentHours: false },
    ],
    [
      "initiative",
      { topList: "agents", topListGroupBy: "session", costOnAccount: false, agentHours: true },
    ],
    [
      "thread",
      { topList: "sessions", topListGroupBy: "session", costOnAccount: false, agentHours: false },
    ],
    [
      "model",
      { topList: "threads", topListGroupBy: "thread", costOnAccount: false, agentHours: false },
    ],
    [
      "day",
      { topList: "threads", topListGroupBy: "thread", costOnAccount: false, agentHours: false },
    ],
  ] as const)("%s", (groupBy, sections) => {
    expect(detailSections(groupBy)).toEqual(sections);
  });
});

describe("machine coverage", () => {
  const devbox = EnvironmentId.make("devbox");
  const work = EnvironmentId.make("work");
  const macbook = EnvironmentId.make("macbook");
  const machine = (environmentId: EnvironmentId, state: UsageMachine["state"]): UsageMachine => ({
    environmentId,
    label: environmentId,
    state,
    lastSeenAt: null,
  });
  const readable = (environmentId: EnvironmentId): SelectedEnvironment => ({
    environmentId,
    label: environmentId,
    state: "readable",
    problem: null,
  });
  const offline: SelectedEnvironment = {
    environmentId: macbook,
    label: "macbook",
    state: "unreadable",
    problem: "This environment is not connected.",
  };
  const read = (machines: ReadonlyArray<UsageMachine>) => ({
    machines,
    missingMachines: machines.filter((entry) => entry.state !== "answered"),
    unavailable: [],
    failedEnvironments: [],
  });

  it("counts a selected environment that failed, cannot be read or has yet to answer", () => {
    const coverage = machineCoverage(
      { ...read([machine(devbox, "answered")]), failedEnvironments: [work] },
      [readable(devbox), readable(work), offline, readable(EnvironmentId.make("slow"))],
    );
    expect(coverage).toMatchObject({ reporting: 1, total: 4 });
    expect(coverage.missing.map(({ label, cause }) => [label, cause])).toEqual([
      ["work", "failed"],
      ["macbook", "unreadable"],
      ["slow", "waiting"],
    ]);
  });

  it("counts an environment this client cannot reach once, by what a linked machine says", () => {
    const selected = [readable(devbox), offline];
    expect(
      machineCoverage(read([machine(devbox, "answered"), machine(macbook, "answered")]), selected),
    ).toEqual({ reporting: 2, total: 2, missing: [] });
    expect(
      machineCoverage(read([machine(devbox, "answered"), machine(macbook, "offline")]), selected),
    ).toMatchObject({ reporting: 1, total: 2, missing: [{ label: "macbook", cause: "silent" }] });
  });
});
