import {
  AccountKey,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type AccountColor,
  type AccountSignInStatus,
  type UsageAccountReading,
  type UsageActivityResult,
  type UsageConsumer,
  type UsageWindowForecast,
  type UsageWindowResult,
} from "@t3tools/contracts";
import type {
  AccountFleet,
  AccountFleetAccount,
  AccountFleetSignIn,
} from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  accountRowState,
  accountsPageState,
  activityRows,
  consumerTarget,
  contributorRows,
  gapWaitText,
  liveReadings,
  poolSentence,
  readingStatusText,
  windowMovementText,
} from "./usageAccounts.logic";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const now = at("2026-12-17T14:05:00Z");
const clock = { timeZone: "UTC", hour12: false, locale: "en" };
const devbox = EnvironmentId.make("devbox-biruk");
const macbook = EnvironmentId.make("macbook");
const created = at("2026-11-01T00:00:00Z");

const signIn = (
  environmentId: EnvironmentId,
  instanceId: string,
  status: AccountSignInStatus,
  accountKey = "acct-main",
): AccountFleetSignIn => ({
  environmentId,
  instanceId: ProviderInstanceId.make(instanceId),
  accountKey: AccountKey.make(accountKey),
  origin: "addAccount",
  status,
  mismatchKind: status === "mismatch" ? "otherOrganization" : null,
  observedAccountKey: null,
  loginExpiresAt: null,
  boundaryOverride: false,
  eligibleForAutomatic: status === "signedIn",
  checkedAt: null,
});

const account = (
  key: string,
  label: string,
  signIns: ReadonlyArray<AccountFleetSignIn>,
  color: AccountColor = "#9a5bd8",
): AccountFleetAccount => ({
  key: AccountKey.make(key),
  provider: "claudeAgent",
  organizationId: null,
  planKind: "individual",
  plan: "max",
  scope: "personal",
  label: label as AccountFleetAccount["label"],
  icon: "house",
  color,
  poolOverride: null,
  createdAt: created,
  updatedAt: created,
  signIns,
});

const fleetOf = (...accounts: AccountFleetAccount[]): AccountFleet => ({
  machines: [],
  accounts,
  pools: [],
});

const forecast = (patch: Partial<UsageWindowForecast>): UsageWindowForecast => ({
  windowId: "five_hour",
  kind: "session",
  label: "5-hour",
  usedPercent: 50,
  resetsAt: at("2026-12-17T15:40:00Z"),
  windowDurationMins: 300,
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
  activeSessions = 0,
): UsageAccountReading => ({
  accountKey: AccountKey.make(key),
  providerInstanceIds: [],
  windows,
  limitedUntil: null,
  activeSessions,
  lastReadingAt: at("2026-12-17T14:04:00Z"),
});

describe("accountRowState", () => {
  const healthy = account("acct-main", "Main", [signIn(devbox, "claude-main", "signedIn")]);

  it("asks to sign in again on the first machine in attention order when every sign-in is lost", () => {
    // signedOut sorts after expired, so the MacBook's expired sign-in is the one to redo.
    const plus = account("acct-main", "Plus", [
      signIn(devbox, "codex-plus", "signedOut"),
      signIn(macbook, "codex-plus-mac", "expired"),
    ]);
    expect(accountRowState(plus, null, fleetOf(plus), now)).toEqual({
      kind: "signInAgain",
      environmentId: macbook,
      instanceId: ProviderInstanceId.make("codex-plus-mac"),
    });
  });

  it("keeps the reading when only some sign-ins are lost", () => {
    const partly = account("acct-main", "Main", [
      signIn(devbox, "claude-main", "signedIn"),
      signIn(macbook, "claude-main-mac", "expired"),
    ]);
    const main = reading("acct-main", [forecast({ usedPercent: 88 })], 9);
    expect(accountRowState(partly, main, fleetOf(partly), now).kind).toBe("live");
  });

  it.each([
    ["mismatch", [signIn(devbox, "a", "signedIn"), signIn(macbook, "b", "mismatch")]],
    ["unknown", [signIn(devbox, "a", "unknown")]],
    ["no sign-in", []],
  ] as const)("points to Settings for a %s sign-in", (_name, signIns) => {
    const work = account("acct-main", "Work", signIns);
    const live = reading("acct-main", [forecast({})], 2);
    expect(accountRowState(work, live, fleetOf(work), now)).toEqual({ kind: "signInProblem" });
  });

  it("meters the window with the least left", () => {
    const fiveHour = forecast({ usedPercent: 12 });
    const weekly = forecast({ windowId: "seven_day", kind: "weekly", usedPercent: 38 });
    const spare = reading("acct-main", [fiveHour, weekly]);
    const state = accountRowState(healthy, spare, fleetOf(healthy), now);
    expect(state.kind === "live" && state.window.windowId).toBe("seven_day");
  });

  it("is stale when the meter's reading is older than the stale limit", () => {
    const old = forecast({ stale: true, observedAt: at("2026-12-16T21:10:00Z") });
    const state = accountRowState(healthy, reading("acct-main", [old]), fleetOf(healthy), now);
    expect(state.kind).toBe("stale");
  });

  it("has no reading without windows", () => {
    expect(accountRowState(healthy, null, fleetOf(healthy), now)).toEqual({ kind: "noReading" });
    const empty = reading("acct-main", []);
    expect(accountRowState(healthy, empty, fleetOf(healthy), now)).toEqual({ kind: "noReading" });
  });

  it.each([
    [
      "runs out before its reset",
      forecast({ pointsPerHour: 30, runsOutAt: at("2026-12-17T14:40:00Z") }),
      7,
      { kind: "runsOut", at: at("2026-12-17T14:40:00Z") },
    ],
    [
      "lasts past its reset while in use",
      forecast({ pointsPerHour: 4, unusedAtResetPercent: 60 }),
      2,
      { kind: "lastsPastReset" },
    ],
    [
      "leaves part unused while idle",
      forecast({ pointsPerHour: 0, unusedAtResetPercent: 20 }),
      0,
      { kind: "unused", percent: 20 },
    ],
    ["has no pace yet", forecast({ unusedAtResetPercent: null }), 3, null],
  ] as const)("forecasts a window that %s", (_name, window, active, expected) => {
    const state = accountRowState(
      healthy,
      reading("acct-main", [window], active),
      fleetOf(healthy),
      now,
    );
    expect(state.kind === "live" ? state.forecast : "not live").toEqual(expected);
  });
});

describe("readingStatusText", () => {
  const window = forecast({ usedPercent: 91 });
  it.each([
    [
      "in use and running out",
      { activeSessions: 7, forecast: { kind: "runsOut", at: at("2026-12-17T14:40:00Z") } },
      "In use · 7 · Runs out ~14:40",
    ],
    [
      "idle with room left",
      { activeSessions: 0, forecast: { kind: "unused", percent: 19.6 } },
      "≈20% unused at reset",
    ],
    [
      "in use and lasting",
      { activeSessions: 2, forecast: { kind: "lastsPastReset" } },
      "In use · 2 · Lasts past reset",
    ],
    ["idle with no forecast", { activeSessions: 0, forecast: null }, ""],
  ] as const)("reads %s", (_name, patch, expected) => {
    expect(readingStatusText({ kind: "live", window, ...patch }, now, clock, false)).toBe(expected);
  });

  it("says when a stale reading was taken, in the owner's terms", () => {
    const stale = {
      kind: "stale" as const,
      window: forecast({ usedPercent: 58, stale: true, observedAt: at("2026-12-16T21:10:00Z") }),
    };
    expect(readingStatusText(stale, now, clock, false)).toBe("Last 42% left, yesterday");
    expect(readingStatusText(stale, now, clock, true)).toBe("Last 58% used, yesterday");
    const today = { ...stale, window: { ...stale.window, observedAt: at("2026-12-17T11:30:00Z") } };
    expect(readingStatusText(today, now, clock, false)).toBe("Last 42% left, 11:30");
  });
});

describe("poolSentence", () => {
  it("names a gap with its span in warning tone", () => {
    const coverage = {
      coveredUntil: null,
      gap: { start: at("2026-12-17T14:40:00Z"), end: at("2026-12-17T16:20:00Z") },
      waiting: [AccountKey.make("acct-work")],
    };
    expect(poolSentence(coverage, now, clock)).toEqual({
      tone: "gap",
      text: "Gap 14:40–16:20 · 1h 40m",
    });
  });

  it("names the weekly reset when nothing runs out", () => {
    const coverage = { coveredUntil: at("2026-12-18T09:00:00Z"), gap: null, waiting: [] };
    expect(poolSentence(coverage, now, clock)).toEqual({
      tone: "covered",
      text: "Covered until the weekly reset · Fri 09:00",
    });
  });

  it("says nothing without a reading", () => {
    expect(poolSentence({ coveredUntil: null, gap: null, waiting: [] }, now, clock)).toBeNull();
  });
});

describe("gapWaitText", () => {
  const gap = { start: at("2026-12-17T14:40:00Z"), end: at("2026-12-17T16:20:00Z") };
  const labelOf = (key: string) => (key === "acct-work" ? "Work" : "Main");

  it("counts the agents on every waiting account", () => {
    const coverage = { coveredUntil: null, gap, waiting: [AccountKey.make("acct-work")] };
    const readings = [reading("acct-work", [], 7), reading("acct-main", [], 9)];
    expect(gapWaitText(coverage, readings, labelOf, clock)).toBe(
      "7 agents on Work wait until 16:20",
    );
    const both = {
      ...coverage,
      waiting: [AccountKey.make("acct-work"), AccountKey.make("acct-main")],
    };
    expect(gapWaitText(both, readings, labelOf, clock)).toBe(
      "16 agents on Work and Main wait until 16:20",
    );
    expect(gapWaitText(coverage, [reading("acct-work", [], 1)], labelOf, clock)).toBe(
      "1 agent on Work waits until 16:20",
    );
  });

  it("is absent without a gap", () => {
    expect(
      gapWaitText({ coveredUntil: null, gap: null, waiting: [] }, [], labelOf, clock),
    ).toBeNull();
  });
});

const consumer = (
  kind: UsageConsumer["kind"],
  key: string,
  patch: Partial<UsageConsumer> = {},
): UsageConsumer => ({ kind, key, label: null, threadId: null, initiative: null, ...patch });

const share = (accountKey: string, windowCostUsd: number, costPerHourUsd: number) => ({
  accountKey: AccountKey.make(accountKey),
  windowCostUsd,
  costPerHourUsd,
});

describe("activityRows", () => {
  // The mock's Thursday: Main's 5-hour window is 88% used and Work's 91%.
  const readings = [
    reading("acct-main", [forecast({ usedPercent: 88 })]),
    reading("acct-work", [forecast({ usedPercent: 91 })]),
    reading("acct-pro", [forecast({ usedPercent: 22 })]),
  ];
  const activity: UsageActivityResult = {
    windows: [],
    rows: [
      {
        consumer: consumer("initiative", "account-fleet"),
        accounts: [share("acct-main", 41, 9.8)],
        activeSessions: 6,
      },
      {
        consumer: consumer("initiative", "checkout-retries"),
        accounts: [share("acct-work", 52, 11.2)],
        activeSessions: 5,
      },
      {
        consumer: consumer("coordinator", "personal"),
        accounts: [share("acct-main", 14, 2.1)],
        activeSessions: 1,
      },
      {
        consumer: consumer("terminal", "~/dev/homebase"),
        accounts: [share("acct-main", 9, 1.6)],
        activeSessions: 1,
      },
      {
        consumer: consumer("coordinator", "work"),
        accounts: [share("acct-work", 5, 1.4)],
        activeSessions: 1,
      },
      {
        consumer: consumer("unknown", "unknown"),
        accounts: [share("acct-main", 9, 0)],
        activeSessions: 0,
      },
      {
        consumer: consumer("thread", "t-1", { label: "Refactor the usage ledger reader" }),
        accounts: [share("acct-main", 12, 2)],
        activeSessions: 1,
      },
      {
        consumer: consumer("thread", "t-2"),
        accounts: [share("acct-work", 6, 0.9)],
        activeSessions: 1,
      },
      {
        consumer: consumer("thread", "t-3"),
        accounts: [share("acct-pro", 9, 1)],
        activeSessions: 1,
      },
      {
        consumer: consumer("thread", "t-4"),
        accounts: [share("acct-pro", 1, 0.75)],
        activeSessions: 1,
      },
    ],
  };

  it("ranks by estimated points and keeps four on top", () => {
    const { top } = activityRows(activity, readings);
    // checkout-retries: 52/63 of Work's 91 points ≈ 75.1; account-fleet: 41/85 of Main's 88 ≈ 42.4.
    // The terminal and unattributed rows tie on points; the terminal costs more per hour.
    expect(top.map((row) => row.consumer?.key)).toEqual([
      "checkout-retries",
      "account-fleet",
      "personal",
      "~/dev/homebase",
    ]);
    expect(top[0]!.points).toBeCloseTo((52 / 63) * 91, 6);
    expect(top[0]!.shares).toEqual([
      { accountKey: AccountKey.make("acct-work"), sharePercent: (52 / 63) * 100 },
    ]);
    expect(top[0]!.costPerHourUsd).toBe(11.2);
  });

  it("folds threads outside initiatives into one row among the rest", () => {
    const { top, rest } = activityRows(activity, readings);
    expect(top.length + rest.length).toBe(7);
    const folded = rest.find((row) => row.consumer === null);
    expect(folded?.foldedThreads).toBe(4);
    expect(folded?.costPerHourUsd).toBeCloseTo(4.65, 6);
    expect(folded?.activeSessions).toBe(4);
    expect(folded?.shares.map((entry) => entry.accountKey)).toEqual([
      "acct-pro",
      "acct-main",
      "acct-work",
    ]);
    expect(rest.map((row) => row.consumer?.key ?? "folded")).toEqual(["folded", "unknown", "work"]);
  });
});

describe("contributorRows", () => {
  const window = (contributors: UsageWindowResult["contributors"]): UsageWindowResult => ({
    accountKey: AccountKey.make("acct-main"),
    windowId: "five_hour",
    since: at("2026-12-17T10:10:00Z"),
    until: at("2026-12-17T15:10:00Z"),
    startUsedPercent: 42,
    currentUsedPercent: 81,
    observedAt: at("2026-12-17T14:04:00Z"),
    contributors,
  });
  const entry = (c: UsageConsumer, costUsd: number) => ({ consumer: c, costUsd, tokens: 1000 });

  it("ranks by points and keeps unattributed use last as its own row", () => {
    const rows = contributorRows(
      window([
        entry(consumer("thread", "t-1", { threadId: ThreadId.make("t-1") }), 6),
        entry(consumer("unknown", "unknown"), 30),
        entry(consumer("initiative", "account-fleet"), 24),
      ]),
    );
    expect(rows.map((row) => row.consumer.kind)).toEqual(["initiative", "thread", "unknown"]);
    // 39 points moved; shares of $60 are 24, 6 and 30.
    expect(rows.map((row) => row.points)).toEqual([15.6, 3.9, 19.5]);
    expect(rows.map((row) => row.share)).toEqual([0.4, 0.1, 0.5]);
  });

  it("has no points when the window has no priced use", () => {
    const rows = contributorRows(window([entry(consumer("terminal", "~/dev"), 0)]));
    expect(rows).toEqual([{ consumer: consumer("terminal", "~/dev"), points: null, share: 0 }]);
  });

  it("states the window's movement since it began", () => {
    expect(windowMovementText(window([]), clock, false)).toBe("58% → 19% left since 10:10");
    expect(windowMovementText(window([]), clock, true)).toBe("42% → 81% used since 10:10");
    expect(windowMovementText({ ...window([]), startUsedPercent: null }, clock, false)).toBeNull();
  });
});

describe("consumerTarget", () => {
  it.each([
    [consumer("initiative", "checkout-retries"), { kind: "initiative", slug: "checkout-retries" }],
    [
      consumer("thread", "t-1", { threadId: ThreadId.make("t-1") }),
      { kind: "thread", threadId: "t-1" },
    ],
    [
      consumer("coordinator", "work", { threadId: ThreadId.make("t-9") }),
      { kind: "thread", threadId: "t-9" },
    ],
    [consumer("terminal", "~/dev/homebase"), null],
    [consumer("unknown", "unknown"), null],
    [consumer("textGeneration", "textGeneration"), null],
  ] as const)("links %j", (input, expected) => {
    expect(consumerTarget(input)).toEqual(expected);
  });
});

describe("accountsPageState", () => {
  const main = account("acct-main", "Main", []);
  const load = (loading: number, failed: number, snapshots: number) => ({
    snapshots: Array.from({ length: snapshots }, () => ({}) as never),
    loading: Array.from({ length: loading }, () => devbox),
    failed: Array.from({ length: failed }, () => macbook),
  });
  it.each([
    ["an account anywhere", load(1, 1, 1), [main], "ready"],
    ["a machine still loading", load(1, 0, 1), [], "loading"],
    ["every machine failing", load(0, 1, 0), [], "failed"],
    ["some machines answering with none", load(0, 1, 1), [], "empty"],
    ["every machine answering with none", load(0, 0, 2), [], "empty"],
  ] as const)("settles on %s", (_name, input, accounts, expected) => {
    expect(accountsPageState(input, accounts)).toBe(expected);
  });
});

describe("liveReadings", () => {
  it("takes each window's newest live check and forecasts nothing", () => {
    const main = account("acct-main", "Main", [
      signIn(devbox, "claude-main", "signedIn"),
      signIn(macbook, "claude-main-mac", "signedIn"),
    ]);
    const limits = (checkedAt: string, usedPercent: number) => ({
      checkedAt,
      windows: [
        {
          id: "five_hour",
          kind: "session" as const,
          label: "5-hour",
          usedPercent,
          resetsAt: "2026-12-17T15:40:00.000Z",
          windowDurationMins: 300,
        },
      ],
    });
    const [only, ...others] = liveReadings(
      fleetOf(main),
      [
        {
          environmentId: devbox,
          providers: [
            {
              instanceId: ProviderInstanceId.make("claude-main"),
              usageLimits: limits("2026-12-17T14:00:00.000Z", 80),
            },
          ],
        },
        {
          environmentId: macbook,
          providers: [
            {
              instanceId: ProviderInstanceId.make("claude-main-mac"),
              usageLimits: limits("2026-12-17T14:03:00.000Z", 88),
            },
          ],
        },
      ],
      now,
    );
    expect(others).toEqual([]);
    expect(
      only?.windows.map((window) => [window.usedPercent, window.pointsPerHour, window.runsOutAt]),
    ).toEqual([[88, null, null]]);
    expect(only?.lastReadingAt).toEqual(at("2026-12-17T14:03:00.000Z"));
    expect(only?.providerInstanceIds.toSorted()).toEqual(["claude-main", "claude-main-mac"]);
  });
});
