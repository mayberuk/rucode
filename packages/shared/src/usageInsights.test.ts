import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type {
  UsageAccountReading,
  UsageActivityResult,
  UsageConsumer,
  UsageFleetRead,
  UsageLedgerGroup,
  UsageLedgerResult,
  UsageMachine,
  UsageMachineAnswer,
  UsageReadBody,
  UsageTotals,
  UsageWindowForecast,
  UsageWindowResult,
} from "@t3tools/contracts/usageLedger";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import type { AccountFleet, AccountFleetPool } from "@t3tools/shared/accountRegistry";
import {
  apportionWindowPoints,
  cacheHitRate,
  forecastPoolCoverage,
  forecastWindow,
  headroomAt,
  limitedUntilFor,
  mergeAccountReadings,
  mergeActivity,
  mergeLedgerAnswers,
  mergeUsageFleetReads,
  mergeWindow,
  pickPauseCandidate,
  poolLanes,
  stackTopGroups,
  tighterWindow,
} from "@t3tools/shared/usageInsights";

const devbox = EnvironmentId.make("devbox-biruk");
const macBook = EnvironmentId.make("macbook");
const main = AccountKey.make("claudeAgent:0000000000000000:none");
const spare = AccountKey.make("claudeAgent:1111111111111111:none");
const work = AccountKey.make("claudeAgent:2222222222222222:org-1");
const pro = AccountKey.make("codex:3333333333333333:none");
const plus = AccountKey.make("codex:4444444444444444:none");

/** `"14:40"` is on 21 December 2026; `"24 08:00"` names another December day. */
function utc(time: string): DateTime.Utc {
  const [clock, day = "21"] = time.split(" ").reverse();
  return DateTime.makeUnsafe(`2026-12-${day}T${clock}:00Z`);
}
const iso = (time: string) => DateTime.formatIso(utc(time));
const format = (value: DateTime.Utc | null) => (value === null ? null : DateTime.formatIso(value));
const now = utc("12:00");

function providerWindow(
  usedPercent: number,
  resetsAt?: string,
  extra: Partial<ServerProviderUsageWindow> = {},
): ServerProviderUsageWindow {
  return {
    id: "five_hour",
    kind: "session",
    label: "5h",
    usedPercent,
    windowDurationMins: 300,
    ...(resetsAt === undefined ? {} : { resetsAt: iso(resetsAt) }),
    ...extra,
  };
}

function window(
  usedPercent: number,
  input: {
    readonly id?: string;
    readonly kind?: UsageWindowForecast["kind"];
    readonly resetsAt?: string;
    readonly runsOutAt?: string;
    readonly observedAt?: string;
    readonly mins?: number;
  } = {},
): UsageWindowForecast {
  const kind = input.kind ?? "session";
  return {
    windowId: input.id ?? (kind === "weekly" ? "seven_day" : "five_hour"),
    kind,
    label: kind,
    usedPercent,
    resetsAt: input.resetsAt === undefined ? null : utc(input.resetsAt),
    windowDurationMins: input.mins ?? (kind === "weekly" ? 10_080 : 300),
    observedAt: utc(input.observedAt ?? "11:55"),
    stale: false,
    pointsPerHour: null,
    pace: null,
    runsOutAt: input.runsOutAt === undefined ? null : utc(input.runsOutAt),
    unusedAtResetPercent: null,
  };
}

function reading(
  accountKey: AccountKey,
  windows: ReadonlyArray<UsageWindowForecast>,
  activeSessions = 0,
): UsageAccountReading {
  return {
    accountKey,
    providerInstanceIds: [],
    windows,
    limitedUntil: null,
    activeSessions,
    lastReadingAt: utc("11:55"),
  };
}

const workPoolKey = AccountPoolKey.make("claudeAgent:org:org-1");
const personalPoolKey = AccountPoolKey.make("claudeAgent:personal");
const codexPoolKey = AccountPoolKey.make("codex:personal");

function pool(key: AccountPoolKey, accountKeys: ReadonlyArray<AccountKey> = []): AccountFleetPool {
  return {
    key,
    provider: key.startsWith("codex") ? "codex" : "claudeAgent",
    scope: key.includes(":org:") ? "work" : "personal",
    organizationId: key.includes(":org:") ? "org-1" : null,
    name: null,
    nameUpdatedAt: null,
    accountKeys,
  };
}

function fleetAccount(
  key: AccountKey,
  input: { readonly eligible?: boolean; readonly poolOverride?: AccountPoolKey } = {},
): AccountFleet["accounts"][number] {
  const organization = key === work;
  return {
    key,
    provider: key.startsWith("codex") ? "codex" : "claudeAgent",
    organizationId: organization ? "org-1" : null,
    planKind: organization ? "organization" : "individual",
    plan: null,
    scope: organization ? "work" : "personal",
    label: null,
    icon: "house",
    color: "#9a5bd8",
    poolOverride: input.poolOverride ?? null,
    createdAt: utc("10:00"),
    updatedAt: utc("10:00"),
    signIns: [
      {
        environmentId: devbox,
        instanceId: ProviderInstanceId.make("claude"),
        accountKey: key,
        origin: "addAccount",
        status: input.eligible === false ? "expired" : "signedIn",
        mismatchKind: null,
        observedAccountKey: key,
        loginExpiresAt: null,
        boundaryOverride: false,
        eligibleForAutomatic: input.eligible !== false,
        checkedAt: utc("11:00"),
      },
    ],
  };
}

const fleet = (...accounts: ReadonlyArray<AccountFleet["accounts"][number]>): AccountFleet => ({
  machines: [],
  accounts,
  pools: [],
});

function totals(costUsd: number, input = 0): UsageTotals {
  return {
    tokens: { input, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0, reasoning: 0 },
    costUsd,
    requests: 1,
    unpricedRequests: 0,
    sessions: 1,
    activeHours: 0.5,
  };
}

function group(
  key: string,
  costUsd: number,
  extra: Partial<UsageLedgerGroup> = {},
): UsageLedgerGroup {
  return {
    key,
    label: null,
    totals: totals(costUsd),
    latestContextTokens: null,
    compactions: null,
    ...extra,
  };
}

function ledger(
  groups: ReadonlyArray<UsageLedgerGroup>,
  extra: Partial<UsageLedgerResult> = {},
): UsageLedgerResult {
  return {
    totals: totals(groups.reduce((sum, entry) => sum + entry.totals.costUsd, 0)),
    previousTotals: null,
    groups,
    series: [
      {
        bucketStart: utc("11:00"),
        values: groups.map((entry) => ({
          key: entry.key,
          costUsd: entry.totals.costUsd,
          tokens: entry.totals.tokens.input,
        })),
      },
    ],
    oldestRecordAt: null,
    ...extra,
  };
}

function answer(
  environmentId: EnvironmentId,
  asOf: string,
  body: UsageReadBody,
): UsageMachineAnswer {
  return {
    environmentId,
    asOf: utc(asOf),
    status: { state: "ready", reason: null, lastIngestAt: null, otelReceiver: "off" },
    body,
  };
}

function consumer(kind: UsageConsumer["kind"], key: string): UsageConsumer {
  return {
    kind,
    key,
    label: null,
    threadId: kind === "thread" ? ThreadId.make(key) : null,
    initiative: kind === "initiative" ? key : null,
  };
}

describe("limitedUntilFor", () => {
  it.each([
    [
      "takes the exhausted window still to reset",
      [providerWindow(100, "16:20"), providerWindow(100, "11:00"), providerWindow(99, "24 08:00")],
      "16:20",
    ],
    [
      "takes the latest of two exhausted windows",
      [providerWindow(100, "24 08:00"), providerWindow(100, "16:20")],
      "24 08:00",
    ],
    ["ignores a window that already reset", [providerWindow(100, "11:00")], null],
    ["ignores a window resetting right now", [providerWindow(100, "12:00")], null],
    ["ignores a window with room left", [providerWindow(99, "16:20")], null],
    ["ignores a window with no reset time", [providerWindow(100)], null],
  ])("%s", (_name, windows, expected) => {
    const limits = { checkedAt: iso("11:55"), windows };
    expect(format(limitedUntilFor(limits, now))).toBe(expected === null ? null : iso(expected));
  });

  it("is null without a reading", () => {
    expect(limitedUntilFor(undefined, now)).toBeNull();
  });
});

describe("forecastWindow", () => {
  const sample = (time: string, usedPercent: number, resetsAt = "17:00") => ({
    at: utc(time),
    usedPercent,
    resetsAt: utc(resetsAt),
  });
  const forecast = (
    samples: ReadonlyArray<ReturnType<typeof sample>>,
    usedPercent = 46,
    observedAt = "11:55",
  ) => forecastWindow(samples, providerWindow(usedPercent, "17:00"), utc(observedAt), now);

  it("projects the run-out time when it comes before the reset", () => {
    // 6 points in 30 minutes is 12 an hour, so the 54 left last 4.5 hours.
    const result = forecast([sample("11:30", 40), sample("12:00", 46)]);
    expect({
      ...result,
      resetsAt: format(result.resetsAt),
      runsOutAt: format(result.runsOutAt),
      observedAt: format(result.observedAt),
    }).toEqual({
      windowId: "five_hour",
      kind: "session",
      label: "5h",
      usedPercent: 46,
      resetsAt: iso("17:00"),
      windowDurationMins: 300,
      observedAt: iso("11:55"),
      stale: false,
      pointsPerHour: 12,
      pace: "ahead",
      runsOutAt: iso("16:30"),
      unusedAtResetPercent: null,
    });
  });

  it("keeps samples whose reset differs from the window's only below the minute", () => {
    // Both resets round to 17:00, so the pair is one period: 6 points in 30 minutes is 12 an hour.
    const result = forecast([
      {
        at: utc("11:30"),
        usedPercent: 40,
        resetsAt: DateTime.makeUnsafe("2026-12-21T16:59:59.700Z"),
      },
      {
        at: utc("12:00"),
        usedPercent: 46,
        resetsAt: DateTime.makeUnsafe("2026-12-21T17:00:00.400Z"),
      },
    ]);
    expect([result.pointsPerHour, format(result.runsOutAt)]).toEqual([12, iso("16:30")]);
  });

  it("reports what is left unused when the reset comes first", () => {
    // 4 an hour for 5 hours adds 20 to the 46 already used.
    const result = forecast([sample("11:30", 44), sample("12:00", 46)]);
    expect(result.pointsPerHour).toBe(4);
    expect(result.runsOutAt).toBeNull();
    expect(result.unusedAtResetPercent).toBe(34);
  });

  it.each([
    ["one sample", [sample("12:00", 46)]],
    [
      "only one sample of the current period",
      [sample("11:10", 10, "11:30"), sample("11:20", 90, "11:30"), sample("11:40", 46)],
    ],
    ["only one sample in the last hour", [sample("10:59", 1), sample("12:00", 46)]],
    ["two samples at one instant", [sample("12:00", 40), sample("12:00", 46)]],
  ])("has no pace with %s", (_name, samples) => {
    const result = forecast(samples);
    expect([result.pointsPerHour, result.runsOutAt, result.unusedAtResetPercent]).toEqual([
      null,
      null,
      null,
    ]);
  });

  it("counts a sample exactly an hour old and drops an older one", () => {
    const result = forecast([
      sample("10:00", 0),
      sample("11:00", 34),
      sample("11:30", 40),
      sample("12:00", 46),
    ]);
    expect(result.pointsPerHour).toBeCloseTo(12);
  });

  it("fits a least-squares slope rather than joining the ends", () => {
    const result = forecast(
      [sample("11:00", 0), sample("11:20", 0), sample("11:40", 0), sample("12:00", 10)],
      10,
    );
    expect(result.pointsPerHour).toBeCloseTo(9);
  });

  it("never reports a falling pace", () => {
    const result = forecast([sample("11:30", 50), sample("12:00", 46)]);
    expect([result.pointsPerHour, result.runsOutAt, result.unusedAtResetPercent]).toEqual([
      0,
      null,
      54,
    ]);
  });

  it("has run out now when a full window stops moving", () => {
    const result = forecast([sample("11:30", 100), sample("12:00", 100)], 100);
    expect(format(result.runsOutAt)).toBe(iso("12:00"));
  });

  it.each([
    ["11:45", false],
    ["11:44", true],
  ])("marks a reading observed at %s stale: %s", (observedAt, stale) => {
    expect(forecast([], 46, observedAt).stale).toBe(stale);
  });
});

describe("tighterWindow", () => {
  it("picks the window with the least left", () => {
    expect(tighterWindow([window(20), window(90, { kind: "weekly" })])?.kind).toBe("weekly");
  });

  it("gives a tie to the shorter window", () => {
    const tied = [window(80, { kind: "weekly" }), window(80), window(10)];
    expect(tighterWindow(tied)).toBe(tied[1]);
  });

  it("is null without windows", () => {
    expect(tighterWindow([])).toBeNull();
  });
});

describe("mergeUsageFleetReads", () => {
  const machine = (
    environmentId: EnvironmentId,
    state: UsageMachine["state"],
    lastSeenAt: string,
  ): UsageMachine => ({
    environmentId,
    label: environmentId === devbox ? "devbox · biruk" : "MacBook",
    state,
    lastSeenAt: utc(lastSeenAt),
  });
  const read = (
    asOf: string,
    machines: ReadonlyArray<UsageMachine>,
    answers: ReadonlyArray<UsageMachineAnswer> = [],
  ): UsageFleetRead => ({ asOf: utc(asOf), partial: true, machines, answers });
  const accountsAnswer = (environmentId: EnvironmentId, asOf: string) =>
    answer(environmentId, asOf, { _tag: "accounts", result: [] });

  it("counts a machine as answered when any read reached it", () => {
    const merged = mergeUsageFleetReads([
      read(
        "12:00",
        [machine(devbox, "answered", "12:00"), machine(macBook, "offline", "09:00")],
        [accountsAnswer(devbox, "12:00")],
      ),
      read(
        "12:01",
        [machine(devbox, "offline", "09:00"), machine(macBook, "answered", "12:01")],
        [accountsAnswer(macBook, "12:01")],
      ),
    ]);
    expect(format(merged.asOf)).toBe(iso("12:01"));
    expect(merged.partial).toBe(false);
    expect(merged.machines.map((m) => [m.environmentId, m.state, format(m.lastSeenAt)])).toEqual([
      [devbox, "answered", iso("12:00")],
      [macBook, "answered", iso("12:01")],
    ]);
    expect(merged.answers.map((a) => a.environmentId)).toEqual([devbox, macBook]);
  });

  it.each([
    ["failed over offline", ["failed", "offline"], "failed"],
    ["offline over unsupported", ["offline", "unsupported"], "offline"],
  ] as const)("prefers %s", (_name, states, expected) => {
    const merged = mergeUsageFleetReads(
      states.map((state, index) => read(`12:0${index}`, [machine(macBook, state, "09:00")])),
    );
    expect(merged.machines.map((m) => m.state)).toEqual([expected]);
    expect(merged.partial).toBe(true);
  });

  it("keeps the newest answer of a machine reached twice", () => {
    const merged = mergeUsageFleetReads([
      read("12:05", [machine(devbox, "answered", "12:05")], [accountsAnswer(devbox, "12:05")]),
      read("12:00", [machine(devbox, "answered", "12:00")], [accountsAnswer(devbox, "12:00")]),
    ]);
    expect(merged.machines.map((m) => format(m.lastSeenAt))).toEqual([iso("12:05")]);
    expect(merged.answers.map((a) => format(a.asOf))).toEqual([iso("12:05")]);
  });
});

describe("mergeLedgerAnswers", () => {
  const onDevbox = (result: UsageLedgerResult) =>
    answer(devbox, "12:00", { _tag: "ledger", result });
  const onMacBook = (result: UsageLedgerResult) =>
    answer(macBook, "11:00", { _tag: "ledger", result });
  const nineteen = Array.from({ length: 19 }, (_, index) => `thread-${index + 10}`);

  it("folds a group that drops below the series limit only after merging", () => {
    const merged = mergeLedgerAnswers([
      onDevbox(ledger([...nineteen.map((key) => group(key, 10)), group("small", 1)])),
      onMacBook(ledger([group("thread-10", 2), group("other-machine", 5)])),
    ]);
    expect(merged.groups.map((g) => [g.key, g.totals.costUsd])).toEqual([
      ["thread-10", 12],
      ...nineteen.slice(1).map((key) => [key, 10]),
      ["other-machine", 5],
      ["small", 1],
    ]);
    expect(merged.series).toHaveLength(1);
    expect(merged.series[0]!.values.map((v) => [v.key, v.costUsd])).toEqual([
      ["thread-10", 12],
      ...nineteen.slice(1).map((key) => [key, 10]),
      ["other-machine", 5],
      ["other", 1],
    ]);
  });

  it("adds groups past the group limit to the other group", () => {
    const merged = mergeLedgerAnswers([
      onDevbox(ledger(Array.from({ length: 200 }, (_, index) => group(`thread-${index}`, 10)))),
      onMacBook(ledger([group("small", 1), group("other", 30)])),
    ]);
    expect(merged.groups).toHaveLength(201);
    expect(merged.groups.some((g) => g.key === "small")).toBe(false);
    expect(merged.groups.at(-1)).toMatchObject({
      key: "other",
      totals: { costUsd: 31, requests: 2 },
    });
  });

  it("sums totals and keeps the newest thread details", () => {
    const merged = mergeLedgerAnswers([
      onMacBook(
        ledger(
          [
            group("t1", 2, {
              label: "Old title",
              latestContextTokens: 100,
              compactions: 1,
            }),
          ],
          { previousTotals: totals(3, 30), oldestRecordAt: utc("01 08:00") },
        ),
      ),
      onDevbox(
        ledger([group("t1", 4, { label: "New title", latestContextTokens: 900, compactions: 2 })], {
          previousTotals: totals(5, 50),
          oldestRecordAt: utc("09 08:00"),
        }),
      ),
    ]);
    const summed = (costUsd: number, input: number) => ({
      tokens: { input, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0, reasoning: 0 },
      costUsd,
      costByType: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, other: costUsd },
      requests: 2,
      unpricedRequests: 0,
      sessions: 2,
      activeHours: 1,
    });
    expect(merged.totals).toEqual(summed(6, 0));
    expect(merged.previousTotals).toEqual(summed(8, 80));
    expect(merged.groups).toEqual([
      {
        key: "t1",
        label: "New title",
        totals: summed(6, 0),
        latestContextTokens: 900,
        compactions: 3,
      },
    ]);
    expect(format(merged.oldestRecordAt)).toBe(iso("01 08:00"));
  });

  it("sums costByType across machines, counting a peer that omits it as all other", () => {
    const split = { input: 1, cacheRead: 0.5, cacheWrite: 0.25, output: 2, other: 0.25 };
    const withSplit = (costUsd: number, costByType: UsageTotals["costByType"]) => ({
      ...totals(costUsd),
      costByType,
    });
    const merged = mergeLedgerAnswers([
      onDevbox(
        ledger([group("t1", 4, { totals: withSplit(4, split) })], {
          totals: withSplit(4, split),
          previousTotals: withSplit(4, split),
        }),
      ),
      onMacBook(ledger([group("t1", 3)], { totals: totals(3), previousTotals: totals(3) })),
    ]);
    const expected = { input: 1, cacheRead: 0.5, cacheWrite: 0.25, output: 2, other: 3.25 };
    expect(merged.totals.costByType).toEqual(expected);
    expect(merged.previousTotals?.costByType).toEqual(expected);
    expect(merged.groups[0]?.totals.costByType).toEqual(expected);
    expect(merged.totals.costUsd).toBe(7);
  });

  it("sums the series per bucket in time order", () => {
    const point = (time: string, costUsd: number) => ({
      bucketStart: utc(time),
      values: [{ key: "t1", costUsd, tokens: costUsd * 10 }],
    });
    const merged = mergeLedgerAnswers([
      onDevbox(ledger([group("t1", 4)], { series: [point("11:00", 4)] })),
      onMacBook(ledger([group("t1", 3)], { series: [point("10:00", 1), point("11:00", 2)] })),
    ]);
    expect(merged.series.map((p) => [format(p.bucketStart), p.values])).toEqual([
      [iso("10:00"), [{ key: "t1", costUsd: 1, tokens: 10 }]],
      [iso("11:00"), [{ key: "t1", costUsd: 6, tokens: 60 }]],
    ]);
  });

  it("has no previous totals when no machine compared", () => {
    expect(mergeLedgerAnswers([onDevbox(ledger([group("t1", 1)]))]).previousTotals).toBeNull();
  });
});

describe("mergeAccountReadings", () => {
  const accounts = (
    environmentId: EnvironmentId,
    asOf: string,
    result: ReadonlyArray<UsageAccountReading>,
  ) => answer(environmentId, asOf, { _tag: "accounts", result });

  it("keeps the newest reading of each window and sums active sessions", () => {
    const merged = mergeAccountReadings([
      accounts(devbox, "12:00", [
        {
          ...reading(
            main,
            [
              window(40, { resetsAt: "16:20", observedAt: "11:30" }),
              window(10, { kind: "weekly", observedAt: "11:30" }),
            ],
            1,
          ),
          providerInstanceIds: [ProviderInstanceId.make("claude")],
          lastReadingAt: utc("11:30"),
        },
      ]),
      accounts(macBook, "11:59", [
        {
          ...reading(main, [window(100, { resetsAt: "16:20", observedAt: "11:55" })], 2),
          providerInstanceIds: [
            ProviderInstanceId.make("claude"),
            ProviderInstanceId.make("claude_main"),
          ],
        },
      ]),
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.windows.map((w) => [w.windowId, w.usedPercent])).toEqual([
      ["five_hour", 100],
      ["seven_day", 10],
    ]);
    expect(merged[0]!.activeSessions).toBe(3);
    expect(merged[0]!.providerInstanceIds).toEqual(["claude", "claude_main"]);
    expect(format(merged[0]!.lastReadingAt)).toBe(iso("11:55"));
    expect(format(merged[0]!.limitedUntil)).toBe(iso("16:20"));
  });

  it("drops a limit that a newer reading no longer shows", () => {
    const [merged] = mergeAccountReadings([
      accounts(devbox, "12:00", [
        {
          ...reading(main, [window(100, { resetsAt: "16:20", observedAt: "11:00" })]),
          limitedUntil: utc("16:20"),
        },
      ]),
      accounts(macBook, "12:00", [
        reading(main, [window(10, { resetsAt: "16:20", observedAt: "11:55" })]),
      ]),
    ]);
    expect(merged!.limitedUntil).toBeNull();
    expect(merged!.windows.map((w) => w.usedPercent)).toEqual([10]);
  });
});

describe("mergeActivity", () => {
  it("sums each consumer's cost per account across machines", () => {
    const result = (windowEnd: string, rows: UsageActivityResult["rows"]): UsageActivityResult => ({
      windows: [{ accountKey: main, windowStart: utc("10:00"), windowEnd: utc(windowEnd) }],
      rows,
    });
    const row = (
      kind: UsageConsumer["kind"],
      costs: ReadonlyArray<readonly [AccountKey, number, number]>,
    ) => ({
      consumer: consumer(kind, "checkout"),
      accounts: costs.map(([accountKey, windowCostUsd, costPerHourUsd]) => ({
        accountKey,
        windowCostUsd,
        costPerHourUsd,
      })),
      activeSessions: 1,
    });
    const merged = mergeActivity([
      answer(devbox, "12:00", {
        _tag: "activity",
        result: result("15:00", [row("initiative", [[main, 4, 2]])]),
      }),
      answer(macBook, "12:00", {
        _tag: "activity",
        result: result("16:00", [
          row("initiative", [
            [main, 1, 1],
            [spare, 7, 3],
          ]),
          row("thread", [[main, 9, 9]]),
        ]),
      }),
    ]);
    expect(merged.windows.map((w) => [w.accountKey, format(w.windowEnd)])).toEqual([
      [main, iso("16:00")],
    ]);
    expect(merged.rows).toEqual([
      {
        consumer: consumer("initiative", "checkout"),
        accounts: [
          { accountKey: main, windowCostUsd: 5, costPerHourUsd: 3 },
          { accountKey: spare, windowCostUsd: 7, costPerHourUsd: 3 },
        ],
        activeSessions: 2,
      },
      {
        consumer: consumer("thread", "checkout"),
        accounts: [{ accountKey: main, windowCostUsd: 9, costPerHourUsd: 9 }],
        activeSessions: 1,
      },
    ]);
  });
});

function windowResult(
  observedAt: string,
  start: number | null,
  current: number | null,
  contributors: ReadonlyArray<readonly [string, number]>,
): UsageWindowResult {
  return {
    accountKey: main,
    windowId: "five_hour",
    since: utc("10:00"),
    until: utc("15:00"),
    startUsedPercent: start,
    currentUsedPercent: current,
    observedAt: utc(observedAt),
    contributors: contributors.map(([key, costUsd]) => ({
      consumer: consumer("thread", key),
      costUsd,
      tokens: costUsd * 100,
    })),
  };
}

describe("mergeWindow", () => {
  it("takes the newest percents and sums contributors", () => {
    const merged = mergeWindow([
      answer(devbox, "12:00", {
        _tag: "window",
        result: windowResult("11:00", 40, 50, [["a", 1]]),
      }),
      answer(macBook, "11:00", {
        _tag: "window",
        result: windowResult("11:50", 42, 81, [
          ["b", 5],
          ["a", 2],
        ]),
      }),
    ]);
    expect([merged?.startUsedPercent, merged?.currentUsedPercent]).toEqual([42, 81]);
    expect(format(merged!.observedAt)).toBe(iso("11:50"));
    expect(merged?.contributors.map((c) => [c.consumer.key, c.costUsd, c.tokens])).toEqual([
      ["b", 5, 500],
      ["a", 3, 300],
    ]);
  });

  it("is null without a window answer", () => {
    expect(mergeWindow([])).toBeNull();
  });
});

describe("apportionWindowPoints", () => {
  const points = (result: UsageWindowResult) => apportionWindowPoints(result).map((r) => r.points);

  it("splits the points moved in proportion to cost", () => {
    const rows = apportionWindowPoints(
      windowResult("11:00", 42, 81, [
        ["a", 6],
        ["b", 3],
        ["c", 4],
      ]),
    );
    expect(rows.map((r) => [r.consumer.key, r.points, r.costUsd])).toEqual([
      ["a", 18, 6],
      ["b", 9, 3],
      ["c", 12, 4],
    ]);
  });

  it.each([
    ["the window cost nothing", windowResult("11:00", 42, 81, [["a", 0]]), [null]],
    ["the first sample is unknown", windowResult("11:00", null, 81, [["a", 1]]), [null]],
    ["the window fell", windowResult("11:00", 81, 42, [["a", 1]]), [0]],
  ])("handles when %s", (_name, result, expected) => {
    expect(points(result)).toEqual(expected);
  });
});

describe("forecastPoolCoverage", () => {
  const cover = (
    key: AccountPoolKey,
    accounts: AccountFleet,
    readings: ReadonlyArray<UsageAccountReading>,
  ) => {
    const result = forecastPoolCoverage(pool(key), accounts, readings, now);
    return {
      coveredUntil: format(result.coveredUntil),
      gap: result.gap && [format(result.gap.start), format(result.gap.end)],
      waiting: result.waiting,
    };
  };
  const running = (key: AccountKey, runsOutAt: string, resetsAt: string, sessions = 1) =>
    reading(key, [window(91, { runsOutAt, resetsAt })], sessions);

  it("has a gap from the run-out time to the 5-hour reset", () => {
    const readings = [
      reading(
        work,
        [
          window(91, { runsOutAt: "14:40", resetsAt: "16:20" }),
          window(50, { kind: "weekly", resetsAt: "24 08:00" }),
        ],
        2,
      ),
    ];
    expect(cover(workPoolKey, fleet(fleetAccount(work)), readings)).toEqual({
      coveredUntil: null,
      gap: [iso("14:40"), iso("16:20")],
      waiting: [work],
    });
  });

  it("is covered until the earliest weekly reset when nothing runs out", () => {
    const readings = [
      reading(pro, [window(20, { kind: "weekly", resetsAt: "25 09:00" })], 1),
      reading(plus, [
        window(30, { resetsAt: "13:00" }),
        window(60, { kind: "weekly", resetsAt: "24 08:00" }),
      ]),
    ];
    expect(cover(codexPoolKey, fleet(fleetAccount(pro), fleetAccount(plus)), readings)).toEqual({
      coveredUntil: iso("24 08:00"),
      gap: null,
      waiting: [],
    });
  });

  it("ignores an account with no active session", () => {
    const readings = [running(work, "14:40", "16:20", 0)];
    expect(cover(workPoolKey, fleet(fleetAccount(work)), readings).gap).toBeNull();
  });

  it("merges overlapping waits and leaves a later one out", () => {
    const third = AccountKey.make("claudeAgent:5555555555555555:none");
    const readings = [
      running(main, "14:00", "16:00"),
      running(spare, "13:00", "15:00"),
      running(third, "17:00", "18:00"),
    ];
    const accounts = fleet(fleetAccount(main), fleetAccount(spare), fleetAccount(third));
    expect(cover(personalPoolKey, accounts, readings)).toEqual({
      coveredUntil: null,
      gap: [iso("13:00"), iso("16:00")],
      waiting: [main, spare],
    });
  });

  it("is already waiting on a full window that has no pace yet", () => {
    const readings = [reading(work, [window(100, { resetsAt: "16:20" })], 1)];
    expect(cover(workPoolKey, fleet(fleetAccount(work)), readings).gap).toEqual([
      iso("12:00"),
      iso("16:20"),
    ]);
  });

  it("reads membership from the fleet rather than the pool's key list", () => {
    const moved = fleet(fleetAccount(main, { poolOverride: workPoolKey }));
    const result = forecastPoolCoverage(
      pool(personalPoolKey, [main]),
      moved,
      [running(main, "14:00", "16:00")],
      now,
    );
    expect(result.gap).toBeNull();
  });
});

describe("poolLanes", () => {
  const lanes = (hours?: number) =>
    poolLanes(
      pool(personalPoolKey, [main, spare, work]),
      fleet(
        fleetAccount(main),
        fleetAccount(spare),
        fleetAccount(work, { poolOverride: workPoolKey }),
      ),
      [
        reading(main, [
          window(91, { runsOutAt: "14:40", resetsAt: "16:20" }),
          window(50, { kind: "weekly", resetsAt: "24 08:00" }),
        ]),
        reading(spare, [window(20, { resetsAt: "13:00" })]),
      ],
      now,
      hours,
    ).map((lane) => ({
      account: lane.accountKey,
      segments: lane.segments.map((s) => [s.kind, format(s.start), format(s.end)]),
      resets: lane.resets.map(format),
    }));

  it("draws run, gap and run across a reset in the next 6 hours", () => {
    expect(lanes()).toEqual([
      {
        account: main,
        segments: [
          ["run", iso("12:00"), iso("14:40")],
          ["gap", iso("14:40"), iso("16:20")],
          ["run", iso("16:20"), iso("18:00")],
        ],
        resets: [iso("16:20")],
      },
      { account: spare, segments: [["run", iso("12:00"), iso("18:00")]], resets: [iso("13:00")] },
    ]);
  });

  it("cuts lanes at the requested span", () => {
    expect(lanes(3)).toEqual([
      {
        account: main,
        segments: [
          ["run", iso("12:00"), iso("14:40")],
          ["gap", iso("14:40"), iso("15:00")],
        ],
        resets: [],
      },
      { account: spare, segments: [["run", iso("12:00"), iso("15:00")]], resets: [iso("13:00")] },
    ]);
  });
});

describe("pickPauseCandidate", () => {
  const row = (
    kind: UsageConsumer["kind"],
    key: string,
    accountKey: AccountKey,
    costPerHourUsd: number,
  ) => ({
    consumer: consumer(kind, key),
    accounts: [{ accountKey, windowCostUsd: 100 - costPerHourUsd, costPerHourUsd }],
    activeSessions: 1,
  });
  const activity: UsageActivityResult = {
    windows: [],
    rows: [
      row("initiative", "rucode", work, 3),
      row("initiative", "checkout", work, 5),
      row("initiative", "homebase", spare, 50),
      row("thread", "t1", work, 80),
    ],
  };

  it("picks the initiative costing most per hour on a waiting account", () => {
    const coverage = { coveredUntil: null, gap: null, waiting: [work] };
    expect(pickPauseCandidate(coverage, activity)).toEqual(consumer("initiative", "checkout"));
  });

  it("picks nothing when no account is waiting", () => {
    expect(pickPauseCandidate({ coveredUntil: null, gap: null, waiting: [] }, activity)).toBeNull();
  });
});

describe("headroomAt", () => {
  const at = (accounts: AccountFleet, readings: ReadonlyArray<UsageAccountReading>, percent = 20) =>
    format(headroomAt(pool(personalPoolKey), accounts, readings, percent, now));
  const both = fleet(fleetAccount(main), fleetAccount(spare));

  it("waits for the first reset that leaves every window with room", () => {
    expect(
      at(both, [
        reading(main, [window(95, { resetsAt: "16:20" }), window(10, { kind: "weekly" })]),
        reading(spare, [
          window(100, { resetsAt: "15:00" }),
          window(97, { kind: "weekly", resetsAt: "24 08:00" }),
        ]),
      ]),
    ).toBe(iso("16:20"));
  });

  it.each([
    ["has exactly the room asked for", window(80, { resetsAt: "16:20" }), "12:00"],
    ["is one point short", window(81, { resetsAt: "16:20" }), "16:20"],
    ["has already reset", window(100, { resetsAt: "11:00" }), "12:00"],
  ])("when the window %s", (_name, only, expected) => {
    expect(at(both, [reading(main, [only])])).toBe(iso(expected));
  });

  it("ignores an account that cannot be used", () => {
    const accounts = fleet(fleetAccount(main, { eligible: false }), fleetAccount(spare));
    const readings = [
      reading(main, [window(0)]),
      reading(spare, [window(90, { resetsAt: "16:20" })]),
    ];
    expect(at(accounts, readings)).toBe(iso("16:20"));
  });

  it("is null when no reset will bring the room", () => {
    expect(at(both, [reading(main, [window(90)]), reading(spare, [])])).toBeNull();
  });
});

describe("model-scoped weekly windows", () => {
  const scoped = (percent: number) =>
    window(percent, { id: "seven_day_fable", kind: "weekly", resetsAt: "24 08:00" });

  it("do not make an account wait", () => {
    const accounts = fleet(fleetAccount(work));
    const readings = [reading(work, [window(20, { resetsAt: "16:20" }), scoped(100)], 1)];
    const coverage = forecastPoolCoverage(pool(workPoolKey), accounts, readings, now);
    expect([coverage.gap, coverage.waiting]).toEqual([null, []]);
    const [lane] = poolLanes(pool(workPoolKey), accounts, readings, now, 2);
    expect(lane!.segments.map((s) => [s.kind, format(s.start), format(s.end)])).toEqual([
      ["run", iso("12:00"), iso("14:00")],
    ]);
  });

  it("do not delay headroom", () => {
    const accounts = fleet(fleetAccount(main));
    const readings = [reading(main, [window(10, { resetsAt: "16:20" }), scoped(100)])];
    expect(format(headroomAt(pool(personalPoolKey), accounts, readings, 20, now))).toBe(
      iso("12:00"),
    );
  });

  it("do not limit the account", () => {
    expect(
      limitedUntilFor(
        {
          checkedAt: iso("11:55"),
          windows: [providerWindow(100, "24 08:00", { id: "seven_day_fable", kind: "weekly" })],
        },
        now,
      ),
    ).toBeNull();
    const [merged] = mergeAccountReadings([
      answer(devbox, "12:00", { _tag: "accounts", result: [reading(main, [scoped(100)])] }),
    ]);
    expect(merged!.limitedUntil).toBeNull();
  });
});

describe("windows spent only past the plan windows", () => {
  const primary = (percent: number, resetsAt = "16:20") =>
    window(percent, { id: "primary", resetsAt });
  const secondary = (percent: number) =>
    window(percent, { id: "secondary", kind: "weekly", resetsAt: "24 08:00" });
  const credit = (percent: number) =>
    window(percent, { id: "individual", kind: "monthly", resetsAt: "24 08:00" });
  const spend = (percent: number) => window(percent, { id: "monthly_spend", kind: "monthly" });
  const codexAccounts = fleet(fleetAccount(pro));
  const codexPool = pool(codexPoolKey);
  const claudeAccounts = fleet(fleetAccount(main));
  const claudePool = pool(personalPoolKey);
  const limitedUntil = (windows: ReadonlyArray<UsageWindowForecast>) =>
    format(
      mergeAccountReadings([
        answer(devbox, "12:00", { _tag: "accounts", result: [reading(pro, windows, 1)] }),
      ])[0]!.limitedUntil,
    );
  const headroom = (
    accounts: AccountFleet,
    target: AccountFleetPool,
    windows: ReadonlyArray<UsageWindowForecast>,
  ) => format(headroomAt(target, accounts, [reading(accounts.accounts[0]!.key, windows)], 20, now));

  it("do not limit an account whose plan windows have room", () => {
    expect(limitedUntil([primary(40), secondary(30), credit(100)])).toBeNull();
    expect(
      limitedUntilFor(
        {
          checkedAt: iso("11:55"),
          windows: [
            providerWindow(40, "16:20", { id: "primary" }),
            providerWindow(100, "24 08:00", { id: "individual", kind: "monthly" }),
          ],
        },
        now,
      ),
    ).toBeNull();
  });

  it("limit through an exhausted plan window or an account with only the credit window", () => {
    expect(limitedUntil([primary(100), secondary(30), credit(100)])).toBe(iso("16:20"));
    expect(limitedUntil([credit(100)])).toBe(iso("24 08:00"));
  });

  it("do not make an account wait", () => {
    const readings = [reading(pro, [primary(40), secondary(30), credit(100)], 1)];
    const coverage = forecastPoolCoverage(codexPool, codexAccounts, readings, now);
    expect([coverage.gap, coverage.waiting]).toEqual([null, []]);
    const [lane] = poolLanes(codexPool, codexAccounts, readings, now, 2);
    expect(lane!.segments.map((s) => [s.kind, format(s.start), format(s.end)])).toEqual([
      ["run", iso("12:00"), iso("14:00")],
    ]);
  });

  it("do not delay headroom while plan windows have room", () => {
    expect(headroom(codexAccounts, codexPool, [primary(10), secondary(10), credit(100)])).toBe(
      iso("12:00"),
    );
    const plan = [window(0), window(0, { kind: "weekly" })];
    expect(headroom(claudeAccounts, claudePool, [...plan, spend(85)])).toBe(iso("12:00"));
  });

  it("delay headroom through an exhausted plan window or an account with no plan window", () => {
    expect(headroom(codexAccounts, codexPool, [primary(100), secondary(30), credit(100)])).toBe(
      iso("16:20"),
    );
    const exhausted = window(100, { resetsAt: "16:20" });
    expect(headroom(claudeAccounts, claudePool, [exhausted, spend(100)])).toBe(iso("16:20"));
    expect(headroom(codexAccounts, codexPool, [credit(100)])).toBe(iso("24 08:00"));
    expect(headroom(claudeAccounts, claudePool, [spend(85)])).toBeNull();
    expect(headroom(claudeAccounts, claudePool, [spend(50)])).toBe(iso("12:00"));
  });
});

describe("stackTopGroups", () => {
  // Costs fall from a to g while tokens rise, so each metric ranks them the other way round.
  const seven = ledger(
    ["a", "b", "c", "d", "e", "f", "g"].map((key, index) => ({
      ...group(key, 0),
      totals: totals(70 - index * 10, index + 1),
    })),
  );

  it("keeps the five costliest groups and folds the rest", () => {
    const stacked = stackTopGroups(seven, "cost");
    expect(stacked.keys).toEqual(["a", "b", "c", "d", "e", "other"]);
    expect(stacked.series[0]!.values.map((v) => [v.key, v.costUsd, v.tokens])).toEqual([
      ["a", 70, 1],
      ["b", 60, 2],
      ["c", 50, 3],
      ["d", 40, 4],
      ["e", 30, 5],
      ["other", 30, 13],
    ]);
  });

  it("ranks by tokens when asked", () => {
    expect(stackTopGroups(seven, "tokens", 2).keys).toEqual(["g", "f", "other"]);
  });
});

describe("cacheHitRate", () => {
  const tokens = (input: number, write: number, cacheRead: number) => ({
    input,
    cacheWrite5m: write,
    cacheWrite1h: write,
    cacheRead,
    output: 500,
    reasoning: 0,
  });

  it("is the share of all input served from cache", () => {
    expect(cacheHitRate(tokens(100, 50, 600))).toBe(0.75);
  });

  it("is null without input", () => {
    expect(cacheHitRate(tokens(0, 0, 0))).toBeNull();
  });
});
