import { DEFAULT_KEEP } from "@t3tools/contracts/accountPools";
import { DEFAULT_ACCOUNT_SWITCHING_SETTINGS } from "@t3tools/contracts/accountSwitching";
import {
  AccountKey,
  AccountPoolKey,
  type AccountColor,
  type AccountRegistrySnapshot,
  type AccountSignInStatus,
} from "@t3tools/contracts/accounts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type {
  UsageAccountReading,
  UsageActivityResult,
  UsageConsumer,
  UsageWindowForecast,
  UsageWindowResult,
} from "@t3tools/contracts/usageLedger";
import {
  effectivePoolKey,
  type AccountFleet,
  type AccountFleetAccount,
  type AccountFleetSignIn,
} from "@t3tools/shared/accountRegistry";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  accountLimitPresentations,
  accountResetCredits,
  accountRowState,
  accountsPageState,
  activityRows,
  consumerTarget,
  contributorRows,
  dayClockText,
  fleetPool,
  forecastLanes,
  gapWaitText,
  handOffText,
  liveReadings,
  poolSentence,
  poolSwitching,
  readingStatusText,
  redactAddresses,
  selectedLoad,
  windowMovementText,
  usagePlanName,
  usageAccountPools,
  withLiveReadings,
} from "./usageAccounts.logic";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const now = at("2026-12-17T14:05:00Z");
const clock = { timeZone: "UTC", hour12: false, locale: "en" };
const devbox = EnvironmentId.make("devbox-biruk");
const macbook = EnvironmentId.make("macbook");
const devboxWork = EnvironmentId.make("devbox-work");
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
    expect(accountRowState(plus, null, now)).toEqual({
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
    expect(accountRowState(partly, main, now).kind).toBe("live");
  });

  it.each([
    ["mismatch", [signIn(devbox, "a", "signedIn"), signIn(macbook, "b", "mismatch")]],
    ["unknown", [signIn(devbox, "a", "unknown")]],
    ["no sign-in", []],
  ] as const)("points to Settings for a %s sign-in and keeps the meter", (_name, signIns) => {
    const work = account("acct-main", "Work", signIns);
    const fiveHour = forecast({ usedPercent: 91 });
    const weekly = forecast({ windowId: "seven_day", kind: "weekly", usedPercent: 53 });
    expect(accountRowState(work, reading("acct-main", [weekly, fiveHour], 2), now)).toEqual({
      kind: "signInProblem",
      window: fiveHour,
    });
    expect(accountRowState(work, null, now)).toEqual({ kind: "signInProblem", window: null });
  });

  it("meters the window with the least left", () => {
    const fiveHour = forecast({ usedPercent: 12 });
    const weekly = forecast({ windowId: "seven_day", kind: "weekly", usedPercent: 38 });
    const spare = reading("acct-main", [fiveHour, weekly]);
    const state = accountRowState(healthy, spare, now);
    expect(state.kind === "live" && state.window.windowId).toBe("seven_day");
  });

  it("is stale when the meter's reading is older than the stale limit", () => {
    const old = forecast({ stale: true, observedAt: at("2026-12-16T21:10:00Z") });
    const state = accountRowState(healthy, reading("acct-main", [old]), now);
    expect(state.kind).toBe("stale");
  });

  it("has no reading without windows", () => {
    expect(accountRowState(healthy, null, now)).toEqual({ kind: "noReading" });
    const empty = reading("acct-main", []);
    expect(accountRowState(healthy, empty, now)).toEqual({ kind: "noReading" });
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
    const state = accountRowState(healthy, reading("acct-main", [window], active), now);
    expect(state.kind === "live" ? state.forecast : "not live").toEqual(expected);
  });

  it.each([2, 0])(
    "runs out when a window other than the tighter one does, with %s agents in use",
    (active) => {
      const session = forecast({
        usedPercent: 60,
        pointsPerHour: 20,
        runsOutAt: at("2026-12-17T14:40:00Z"),
      });
      const weekly = forecast({
        windowId: "seven_day",
        kind: "weekly",
        usedPercent: 90,
        resetsAt: at("2026-12-18T09:00:00Z"),
        windowDurationMins: 10_080,
        pointsPerHour: 1,
        unusedAtResetPercent: 5,
      });
      const state = accountRowState(healthy, reading("acct-main", [session, weekly], active), now);
      expect(state.kind === "live" ? state.window.windowId : "not live").toBe("seven_day");
      expect(state.kind === "live" ? state.forecast : "not live").toEqual({
        kind: "runsOut",
        at: at("2026-12-17T14:40:00Z"),
      });
    },
  );
});

describe("forecastLanes", () => {
  const lane = (accountKey: string) => ({
    accountKey: AccountKey.make(accountKey),
    segments: [
      { kind: "run" as const, start: now, end: at("2026-12-17T14:40:00Z") },
      { kind: "gap" as const, start: at("2026-12-17T14:40:00Z"), end: at("2026-12-17T16:20:00Z") },
      { kind: "run" as const, start: at("2026-12-17T16:20:00Z"), end: at("2026-12-17T20:05:00Z") },
    ],
    resets: [],
  });

  it("keeps the whole lane of an account with a ledger reading", () => {
    const lanes = [lane("acct-main")];
    expect(forecastLanes(lanes, [reading("acct-main", [forecast({})])])).toEqual(lanes);
  });

  it.each([
    ["no reading", []],
    ["a reading without windows", [reading("acct-main", [])]],
  ])("keeps only the wait of an account with %s", (_name, readings) => {
    const [only] = forecastLanes([lane("acct-main")], readings);
    expect(only?.segments.map((segment) => segment.kind)).toEqual(["gap"]);
  });
});

describe("redactAddresses", () => {
  it.each([
    [
      "CLI Proxy · hub.user@example.com: Could not read limits.",
      "CLI Proxy · Unknown account: Could not read limits.",
    ],
    ["legacy.user+tag@example.org", "Unknown account"],
    ["Could not read limits.", "Could not read limits."],
  ])("turns %s into %s", (text, expected) => {
    expect(redactAddresses(text)).toBe(expected);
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
      "running out on another day",
      { activeSessions: 7, forecast: { kind: "runsOut", at: at("2026-12-19T15:10:00Z") } },
      "In use · 7 · Runs out ~Sat 15:10",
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

  it.each([
    [
      "idle, where Next replaces the unused forecast",
      { activeSessions: 0, forecast: { kind: "unused", percent: 19.6 } },
      "Next",
    ],
    [
      "in use, keeping its agents before Next",
      { activeSessions: 9, forecast: { kind: "runsOut", at: at("2026-12-17T15:10:00Z") } },
      "In use · 9 · Next",
    ],
  ] as const)("reads the account new threads start on %s", (_name, patch, expected) => {
    expect(
      readingStatusText({ kind: "live", window, ...patch }, now, clock, false, undefined, true),
    ).toBe(expected);
  });

  it("keeps a stale reading's age before Next, or only Next where the row says the age itself", () => {
    const stale = {
      kind: "stale" as const,
      window: forecast({ usedPercent: 58, stale: true, observedAt: at("2026-12-16T21:10:00Z") }),
    };
    expect(readingStatusText(stale, now, clock, false, undefined, true)).toBe(
      "Last 42% left, yesterday · Next",
    );
    expect(readingStatusText(stale, now, clock, false, undefined, true, true)).toBe("Next");
    expect(readingStatusText(stale, now, clock, false, undefined, false, true)).toBe("");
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

describe("usagePlanName", () => {
  it.each([
    {
      provider: "codex" as const,
      plan: "self_serve_business_prolite",
      expected: "ChatGPT Self Serve Business Prolite",
    },
    { provider: "codex" as const, plan: "plus", expected: "ChatGPT Plus" },
    { provider: "claudeAgent" as const, plan: "max", expected: "Max" },
    { provider: "claudeAgent" as const, plan: null, expected: null },
  ])("names the $provider plan $plan", ({ provider, plan, expected }) => {
    expect(usagePlanName({ provider, plan })).toBe(expected);
  });
});

describe("dayClockText", () => {
  it.each([
    ["today", "2026-12-17T22:00:00Z", "22:00"],
    ["within the week", "2026-12-23T08:00:00Z", "Wed 08:00"],
    ["earlier this week", "2026-12-14T08:00:00Z", "Mon 08:00"],
    ["a week or more away, where a weekday is ambiguous", "2026-12-24T08:00:00Z", "Dec 24, 08:00"],
  ])("names the day of a time %s", (_name, iso, expected) => {
    expect(dayClockText(at(iso), now, clock)).toBe(expected);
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

  it("names the day of a gap that starts or ends on another one", () => {
    const gap = (start: string, end: string) =>
      poolSentence(
        { coveredUntil: null, gap: { start: at(start), end: at(end) }, waiting: [] },
        now,
        clock,
      )?.text;
    expect(gap("2026-12-17T14:05:00Z", "2026-12-20T22:00:00Z")).toBe("Gap 14:05–Sun 22:00 · 3d 7h");
    expect(gap("2026-12-19T15:10:00Z", "2026-12-20T22:00:00Z")).toBe(
      "Gap Sat 15:10–Sun 22:00 · 1d 6h",
    );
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

describe("poolSwitching", () => {
  // Thursday 14:05 as the mock draws Personal Claude, on Codex accounts because only Codex
  // switches automatically: Main runs out at 15:10 and refills at 15:40, Spare is idle.
  const codex = (entry: AccountFleetAccount): AccountFleetAccount => ({
    ...entry,
    provider: "codex",
  });
  const main = codex(
    account("acct-main", "Main", [signIn(devbox, "codex-main", "signedIn", "acct-main")]),
  );
  const spare = codex(
    account("acct-spare", "Spare", [signIn(devbox, "codex-spare", "signedIn", "acct-spare")]),
  );
  const fleet = fleetOf(main, spare);
  const pool = fleetPool(
    { key: effectivePoolKey(main), provider: "codex", scope: "personal" },
    fleet,
  );
  const weekly = (patch: Partial<UsageWindowForecast>) =>
    forecast({
      windowId: "seven_day",
      kind: "weekly",
      label: "Weekly",
      windowDurationMins: 10_080,
      ...patch,
    });
  const readings = [
    reading(
      "acct-main",
      [
        forecast({
          usedPercent: 88,
          pointsPerHour: 10.5,
          runsOutAt: at("2026-12-17T15:10:00Z"),
        }),
        weekly({
          usedPercent: 71,
          resetsAt: at("2026-12-18T09:00:00Z"),
          pointsPerHour: 1,
          unusedAtResetPercent: 10,
        }),
      ],
      9,
    ),
    reading("acct-spare", [
      forecast({
        usedPercent: 12,
        resetsAt: at("2026-12-17T18:10:00Z"),
        pointsPerHour: 0,
        unusedAtResetPercent: 88,
      }),
      weekly({
        usedPercent: 38,
        resetsAt: at("2026-12-21T11:00:00Z"),
        pointsPerHour: 0,
        unusedAtResetPercent: 20,
      }),
    ]),
  ];
  const gap = {
    coveredUntil: null,
    gap: { start: at("2026-12-17T15:10:00Z"), end: at("2026-12-17T15:40:00Z") },
    waiting: [AccountKey.make("acct-main")],
  };

  it("covers the pool until the weekly reset by moving Main's agents to Spare at 5% left", () => {
    const switching = poolSwitching(pool, fleet, readings, DEFAULT_ACCOUNT_SWITCHING_SETTINGS, now);
    expect(switching).toEqual({
      state: "automatic",
      coverage: { coveredUntil: at("2026-12-18T09:00:00Z"), gap: null, waiting: [] },
      next: AccountKey.make("acct-spare"),
      moves: [
        {
          fromAccountKey: AccountKey.make("acct-main"),
          toAccountKey: AccountKey.make("acct-spare"),
          moveAtLeftPercent: 5,
          at: at("2026-12-17T14:45:00Z"),
        },
      ],
    });
    expect(poolSentence(switching.coverage, now, clock)?.text).toBe(
      "Covered until the weekly reset · Fri 09:00",
    );
  });

  it("states Main's gap with switching off, and plans no move and no Next", () => {
    const switching = poolSwitching(
      pool,
      fleet,
      readings,
      { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, automatic: false },
      now,
    );
    expect(switching).toEqual({ state: "off", coverage: gap, next: null, moves: [] });
    expect(poolSentence(switching.coverage, now, clock)?.text).toBe("Gap 15:10–15:40 · 30m");
  });

  it("forecasts without switching until a machine sends its rules", () => {
    expect(poolSwitching(pool, fleet, readings, null, now)).toEqual({
      state: null,
      coverage: gap,
      next: null,
      moves: [],
    });
  });
});

describe("handOffText", () => {
  const move = {
    fromAccountKey: AccountKey.make("acct-main"),
    toAccountKey: AccountKey.make("acct-spare"),
    moveAtLeftPercent: 5,
    at: at("2026-12-17T14:45:00Z"),
  };

  it.each([
    ["with its time today", move, "Hands off to Spare at 5% left, about 14:45"],
    [
      "with its day when it falls on another",
      { ...move, moveAtLeftPercent: 2, at: at("2026-12-18T08:30:00Z") },
      "Hands off to Spare at 2% left, about Fri 08:30",
    ],
    [
      "without a time when the pace is unknown",
      { ...move, at: null },
      "Hands off to Spare at 5% left",
    ],
  ])("names the destination and threshold %s", (_name, entry, expected) => {
    expect(handOffText(entry, "Spare", now, clock)).toBe(expected);
  });
});

describe("gapWaitText", () => {
  const gap = { start: at("2026-12-17T14:40:00Z"), end: at("2026-12-17T16:20:00Z") };
  const labelOf = (key: string) => (key === "acct-work" ? "Work" : "Main");

  it("counts the agents on every waiting account", () => {
    const coverage = { coveredUntil: null, gap, waiting: [AccountKey.make("acct-work")] };
    const readings = [reading("acct-work", [], 7), reading("acct-main", [], 9)];
    expect(gapWaitText(coverage, readings, labelOf, now, clock)).toBe(
      "7 agents on Work wait until 16:20",
    );
    const untilSunday = { ...coverage, gap: { ...gap, end: at("2026-12-20T22:00:00Z") } };
    expect(gapWaitText(untilSunday, readings, labelOf, now, clock)).toBe(
      "7 agents on Work wait until Sun 22:00",
    );
    const both = {
      ...coverage,
      waiting: [AccountKey.make("acct-work"), AccountKey.make("acct-main")],
    };
    expect(gapWaitText(both, readings, labelOf, now, clock)).toBe(
      "16 agents on Work and Main wait until 16:20",
    );
    expect(gapWaitText(coverage, [reading("acct-work", [], 1)], labelOf, now, clock)).toBe(
      "1 agent on Work waits until 16:20",
    );
  });

  it("is absent without a gap", () => {
    expect(
      gapWaitText({ coveredUntil: null, gap: null, waiting: [] }, [], labelOf, now, clock),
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
  const contributor = (c: UsageConsumer, costUsd: number) => ({ consumer: c, costUsd, tokens: 1 });
  const sessionWindow = (
    accountKey: string,
    startUsedPercent: number | null,
    currentUsedPercent: number,
    contributors: UsageWindowResult["contributors"],
  ): UsageWindowResult => ({
    accountKey: AccountKey.make(accountKey),
    windowId: "five_hour",
    since: at("2026-12-17T10:40:00Z"),
    until: at("2026-12-17T15:40:00Z"),
    startUsedPercent,
    currentUsedPercent,
    observedAt: at("2026-12-17T14:04:00Z"),
    contributors,
  });
  // The mock's Thursday: each dollar on Main and Work moved its window by one point.
  const windows = [
    sessionWindow("acct-main", 0, 85, [
      contributor(consumer("initiative", "account-fleet"), 41),
      contributor(consumer("coordinator", "personal"), 14),
      contributor(consumer("thread", "t-1"), 12),
      contributor(consumer("terminal", "~/dev/homebase"), 9),
      contributor(consumer("unknown", "unknown"), 9),
    ]),
    sessionWindow("acct-work", 28, 91, [
      contributor(consumer("initiative", "checkout-retries"), 52),
      contributor(consumer("thread", "t-2"), 6),
      contributor(consumer("coordinator", "work"), 5),
    ]),
    // Pro moved 5 points for $10, so half a point a dollar.
    sessionWindow("acct-pro", 17, 22, [
      contributor(consumer("thread", "t-3"), 9),
      contributor(consumer("thread", "t-4"), 1),
    ]),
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

  it("states each row in points of the window, the same as the window's own breakdown", () => {
    const { top } = activityRows(activity, windows);
    // The terminal and unattributed rows tie on points; the terminal costs more per hour.
    expect(top.map((row) => [row.consumer?.key, row.points])).toEqual([
      ["checkout-retries", 52],
      ["account-fleet", 41],
      ["personal", 14],
      ["~/dev/homebase", 9],
    ]);
    expect(top[0]!.shares).toEqual([{ accountKey: AccountKey.make("acct-work"), points: 52 }]);
    expect(top[0]!.costPerHourUsd).toBe(11.2);
  });

  it("gives a lone consumer only the points its window moved", () => {
    const lone = consumer("initiative", "account-fleet");
    const { top } = activityRows(
      {
        windows: [],
        rows: [{ consumer: lone, accounts: [share("acct-main", 3, 1)], activeSessions: 1 }],
      },
      [sessionWindow("acct-main", 0, 10, [contributor(lone, 3)])],
    );
    expect(top[0]!.shares).toEqual([{ accountKey: AccountKey.make("acct-main"), points: 10 }]);
  });

  it("has no points where the window could not be read, and ranks those rows last", () => {
    const { top } = activityRows(activity, windows.slice(0, 1));
    expect(top.map((row) => row.consumer?.key)).toEqual([
      "account-fleet",
      "personal",
      "~/dev/homebase",
      "unknown",
    ]);
    const { rest } = activityRows(activity, windows.slice(0, 1));
    expect(rest.find((row) => row.consumer?.key === "checkout-retries")).toMatchObject({
      points: null,
      shares: [{ accountKey: "acct-work", points: null }],
    });
  });

  it("folds threads outside initiatives into one row among the rest", () => {
    const { top, rest } = activityRows(activity, windows);
    expect(top.length + rest.length).toBe(7);
    const folded = rest.find((row) => row.consumer === null);
    expect(folded?.foldedThreads).toBe(4);
    expect(folded?.costPerHourUsd).toBeCloseTo(4.65, 6);
    expect(folded?.activeSessions).toBe(4);
    expect(folded?.shares).toEqual([
      { accountKey: "acct-main", points: 12 },
      { accountKey: "acct-work", points: 6 },
      { accountKey: "acct-pro", points: 5 },
    ]);
    expect(rest.map((row) => row.consumer?.key ?? "folded")).toEqual(["folded", "unknown", "work"]);
  });

  it("shows the folded threads row at the top when it is the only row", () => {
    const { top, rest } = activityRows(
      {
        windows: [],
        rows: activity.rows.filter((row) => row.consumer.kind === "thread"),
      },
      windows,
    );
    expect(top.map((row) => row.consumer?.key ?? "folded")).toEqual(["folded"]);
    expect(top[0]!.foldedThreads).toBe(4);
    expect(rest).toEqual([]);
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
    expect(windowMovementText(window([]), now, clock, false)).toBe("58% → 19% left since 10:10");
    expect(windowMovementText(window([]), now, clock, true)).toBe("42% → 81% used since 10:10");
    const weekly = { ...window([]), since: at("2026-12-13T22:00:00Z") };
    expect(windowMovementText(weekly, now, clock, false)).toBe("58% → 19% left since Sun 22:00");
    expect(
      windowMovementText({ ...window([]), startUsedPercent: null }, now, clock, false),
    ).toBeNull();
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

const snapshot = (
  environmentId: EnvironmentId,
  ...accounts: AccountFleetAccount[]
): AccountRegistrySnapshot => ({
  environmentId,
  machineScope: "any",
  accounts: accounts.map(({ signIns: _signIns, ...entry }) => entry),
  signIns: [],
  pools: [],
});

describe("accountsPageState", () => {
  const main = account("acct-main", "Main", []);
  const nothing = { snapshots: [], loading: [], failed: [] };
  it.each([
    ["an account anywhere", { ...nothing, loading: [devbox] }, [main], [main], "ready"],
    ["accounts the provider filter hides", nothing, [main], [], "hidden"],
    ["a machine still loading", { ...nothing, loading: [devbox] }, [], [], "loading"],
    ["every machine failing", { ...nothing, failed: [macbook] }, [], [], "failed"],
    [
      "a failed machine beside one with none",
      { ...nothing, failed: [macbook], snapshots: [snapshot(devbox)] },
      [],
      [],
      "failed",
    ],
    [
      "every machine answering with none",
      { ...nothing, snapshots: [snapshot(devbox), snapshot(macbook)] },
      [],
      [],
      "empty",
    ],
  ] as const)("settles on %s", (_name, load, registered, visible, expected) => {
    expect(accountsPageState(load, registered, visible)).toBe(expected);
  });

  it("ignores machines that are not selected", () => {
    const load = { snapshots: [snapshot(devbox, main)], loading: [macbook], failed: [devboxWork] };
    expect(selectedLoad(load, null)).toBe(load);
    expect(selectedLoad(load, new Set([devbox]))).toEqual({
      snapshots: [snapshot(devbox, main)],
      loading: [],
      failed: [],
    });
    expect(selectedLoad(load, new Set([devboxWork]))).toEqual({
      snapshots: [],
      loading: [],
      failed: [devboxWork],
    });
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

  it("leaves out a sign-in that belongs to another account and a check that failed", () => {
    const work = account("acct-main", "Work", [
      signIn(devbox, "claude-work", "signedIn"),
      signIn(macbook, "claude-work-mac", "mismatch"),
      signIn(devboxWork, "claude-work-3", "signedIn"),
    ]);
    const limits = (checkedAt: string, usedPercent: number) => ({
      checkedAt,
      windows: [{ id: "five_hour", kind: "session" as const, label: "5-hour", usedPercent }],
    });
    const machine = (
      environmentId: EnvironmentId,
      instanceId: string,
      usageLimits: ServerProvider["usageLimits"],
    ) => ({
      environmentId,
      providers: [{ instanceId: ProviderInstanceId.make(instanceId), usageLimits }],
    });
    const [only] = liveReadings(
      fleetOf(work),
      [
        machine(devbox, "claude-work", limits("2026-12-17T14:00:00.000Z", 91)),
        machine(macbook, "claude-work-mac", limits("2026-12-17T14:04:00.000Z", 5)),
        machine(devboxWork, "claude-work-3", {
          ...limits("2026-12-17T14:04:00.000Z", 40),
          unavailable: { reason: "probeFailed" },
        }),
      ],
      now,
    );
    expect(only?.windows.map((window) => window.usedPercent)).toEqual([91]);
  });
});

describe("withLiveReadings", () => {
  it("fills in live windows only for accounts whose history has none", () => {
    const main = reading("acct-main", [forecast({ usedPercent: 88, pointsPerHour: 6 })], 9);
    const work = reading("acct-work", [], 7);
    const live = [
      reading("acct-main", [forecast({ usedPercent: 80 })]),
      reading("acct-work", [forecast({ usedPercent: 91 })]),
      reading("acct-pro", [forecast({ usedPercent: 22 })]),
    ];
    expect(withLiveReadings([main, work], live)).toEqual([
      main,
      { ...live[1], activeSessions: 7 },
      live[2],
    ]);
  });
});

describe("accountResetCredits", () => {
  const credits = (checkedAt: string, availableCount: number) => ({
    checkedAt,
    windows: [],
    resetCredits: { availableCount },
  });
  const machines = [
    {
      environmentId: devbox,
      providers: [
        {
          instanceId: ProviderInstanceId.make("codex-pro"),
          usageLimits: credits("2026-12-17T14:00:00.000Z", 2),
        },
      ],
    },
    {
      environmentId: macbook,
      providers: [
        {
          instanceId: ProviderInstanceId.make("codex-pro-mac"),
          usageLimits: credits("2026-12-17T14:03:00.000Z", 1),
        },
      ],
    },
  ];

  it("reads an account's credits once, from its newest check", () => {
    const pro = account("acct-pro", "Pro", [
      signIn(devbox, "codex-pro", "signedIn"),
      signIn(macbook, "codex-pro-mac", "signedIn"),
    ]);
    expect(accountResetCredits(pro, machines)).toEqual({
      environmentId: macbook,
      instanceId: "codex-pro-mac",
      credits: { availableCount: 1 },
    });
  });

  it("never offers the credits of the other account behind a mismatched sign-in", () => {
    const pro = account("acct-pro", "Pro", [signIn(macbook, "codex-pro-mac", "mismatch")]);
    expect(accountResetCredits(pro, machines)).toBeNull();
  });
});

describe("accountLimitPresentations", () => {
  it("keeps only the account's own provider instances, by machine", () => {
    const provider = (instanceId: string): ServerProvider => ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-12-17T14:00:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
    });
    const entry = (label: string) => ({ target: { label } });
    const presentations = new Map([
      [
        devbox,
        {
          entry: entry("devbox"),
          serverConfig: { providers: [provider("codex-pro"), provider("codex-loose")] },
        },
      ],
      [
        macbook,
        { entry: entry("MacBook"), serverConfig: { providers: [provider("codex-pro-mac")] } },
      ],
      [devboxWork, { entry: entry("work"), serverConfig: null }],
    ]);
    const pro = account("acct-pro", "Pro", [
      signIn(devbox, "codex-pro", "signedIn"),
      signIn(macbook, "codex-pro-mac", "mismatch"),
    ]);
    expect(
      [...accountLimitPresentations(pro, presentations)].map(([environmentId, shown]) => [
        environmentId,
        shown.serverConfig?.providers.map(({ instanceId }) => instanceId),
      ]),
    ).toEqual([[devbox, ["codex-pro"]]]);
  });
});

it("reads memberships from the book, follows replacements, and keeps a unique account roster", () => {
  const accountRow = account("acct-unique", "Old name", []);
  const stamp = { at: 1, by: devbox };
  const existence = { removed: false, stamp };
  const removed = AccountPoolKey.make("removed");
  const first = AccountPoolKey.make("first");
  const second = AccountPoolKey.make("second");
  const settings = { owner: "personal", keep: DEFAULT_KEEP, switchAutomatically: true, stamp };
  const result = usageAccountPools(
    {
      ...emptyPoolBook(),
      accounts: [
        {
          key: accountRow.key,
          provider: "claudeAgent",
          kind: "plan",
          owner: "personal",
          existence,
          settings: { name: "New name", icon: "house", color: "#135790", stamp },
        },
      ],
      pools: [
        {
          id: removed,
          provider: "claudeAgent",
          existence: { removed: true, replacedBy: first, stamp },
          settings: { ...settings, name: "Removed" },
        },
        {
          id: first,
          provider: "claudeAgent",
          existence: { ...existence, replacedBy: null },
          settings: { ...settings, name: "First" },
        },
        {
          id: second,
          provider: "claudeAgent",
          existence: { ...existence, replacedBy: null },
          settings: { ...settings, name: "Second" },
        },
      ],
      memberships: [removed, second].map((poolId) => ({
        poolId,
        accountKey: accountRow.key,
        existence: { ...existence, crossingAcceptedAt: null },
        settings: { backup: false, order: 0, keep: null, stamp },
      })),
    },
    fleetOf(accountRow),
    [],
    now,
  );
  expect(
    result.groups.map(({ key, name, accounts }) => ({
      key,
      name,
      accounts: accounts.map(({ key, label }) => [key, label]),
    })),
  ).toEqual([
    { key: first, name: "First", accounts: [[accountRow.key, "New name"]] },
    { key: second, name: "Second", accounts: [[accountRow.key, "New name"]] },
  ]);
  expect(result.accounts.map(({ key, label }) => [key, label])).toEqual([
    [accountRow.key, "New name"],
  ]);
});
