import type {
  GlanceAccountRow,
  GlanceAccountState,
  GlanceForecast,
  GlancePool,
  GlanceWindow,
} from "@t3tools/client-runtime/state/account-glance";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  accountLabel,
  accountStateText,
  forecastText,
  machineNotReportingText,
  meterText,
  mixedAutomaticPress,
  mixedAutomaticText,
  partialUsageText,
  planName,
  poolSentence,
  poolTitle,
  type GlanceClock,
} from "./accountGlanceCopy.ts";

const days = { Mon: 21, Wed: 23, Thu: 24, Fri: 25, Sat: 26, Sun: 27, Tue: 29 } as const;

/** `"Thu 14:05"` in the mock's week of 21 December 2026, in UTC. */
function at(time: string): DateTime.Utc {
  const [day, clock] = time.split(" ") as [keyof typeof days, string];
  return DateTime.makeUnsafe(`2026-12-${days[day]}T${clock}:00Z`);
}

const clock: GlanceClock = {
  now: at("Thu 14:05"),
  locale: "en-GB",
  timeZone: "UTC",
  hour12: false,
};

const devbox = EnvironmentId.make("devbox-biruk");
const macBook = EnvironmentId.make("macbook");
const main = AccountKey.make("claudeAgent:0000000000000000:none");
const spare = AccountKey.make("claudeAgent:1111111111111111:none");

function machineLabel(environmentId: EnvironmentId): string {
  if (environmentId !== macBook) throw new Error(`unexpected machine ${environmentId}`);
  return "MacBook";
}

function row(overrides: Partial<GlanceAccountRow> = {}): GlanceAccountRow {
  return {
    accountKey: main,
    label: "Main",
    defaultLabel: { scope: "personal", ordinal: 1 },
    icon: "house",
    color: "#9a5bd8",
    plan: "max_20x",
    fiveHour: null,
    weekly: null,
    state: { _tag: "idle" },
    forecast: { _tag: "none" },
    signInTarget: null,
    ...overrides,
  };
}

function pool(overrides: Partial<GlancePool> = {}): GlancePool {
  return {
    key: AccountPoolKey.make("claudeAgent:personal"),
    provider: "claudeAgent",
    scope: "personal",
    name: null,
    defaultName: { scope: "personal", provider: "claudeAgent", ordinal: 1 },
    switching: "automatic",
    coverage: null,
    rows: [row(), row({ accountKey: spare, label: "Spare", plan: "max_5x" })],
    ...overrides,
  };
}

function window(overrides: Partial<GlanceWindow> = {}): GlanceWindow {
  return {
    windowId: "five_hour",
    kind: "session",
    leftPercent: 12,
    resetsAt: at("Thu 15:40"),
    pace: null,
    stale: false,
    ...overrides,
  };
}

describe("poolTitle", () => {
  it.each([
    {
      name: "personal Claude",
      scope: "personal",
      provider: "claudeAgent",
      ordinal: 1,
      title: "Personal Claude",
    },
    {
      name: "personal Codex",
      scope: "personal",
      provider: "codex",
      ordinal: 1,
      title: "Personal Codex",
    },
    {
      name: "work Claude",
      scope: "work",
      provider: "claudeAgent",
      ordinal: 1,
      title: "Work Claude",
    },
    { name: "work Codex", scope: "work", provider: "codex", ordinal: 1, title: "Work Codex" },
    {
      name: "a second work Claude",
      scope: "work",
      provider: "claudeAgent",
      ordinal: 2,
      title: "Work Claude 2",
    },
    {
      name: "a second personal Codex",
      scope: "personal",
      provider: "codex",
      ordinal: 2,
      title: "Personal Codex 2",
    },
  ] as const)("names an unnamed $name pool $title", ({ scope, provider, ordinal, title }) => {
    expect(poolTitle(pool({ name: null, defaultName: { scope, provider, ordinal } }))).toBe(title);
  });

  it("uses the name the owner gave the pool", () => {
    expect(poolTitle(pool({ name: "Night shift" as GlancePool["name"] }))).toBe("Night shift");
  });
});

describe("accountLabel", () => {
  it.each([
    { scope: "personal", ordinal: 1, label: "Personal" },
    { scope: "personal", ordinal: 2, label: "Personal 2" },
    { scope: "work", ordinal: 1, label: "Work" },
    { scope: "work", ordinal: 2, label: "Work 2" },
  ] as const)("names an unlabelled $scope account $ordinal $label", ({ scope, ordinal, label }) => {
    expect(accountLabel(row({ label: null, defaultLabel: { scope, ordinal } }))).toBe(label);
  });

  it("uses the account's own label", () => {
    expect(accountLabel(row({ label: "Spare" as GlanceAccountRow["label"] }))).toBe("Spare");
  });
});

describe("planName", () => {
  it.each([
    { provider: "claudeAgent", plan: "max_20x", name: "Max 20x" },
    { provider: "claudeAgent", plan: "team", name: "Team" },
    { provider: "codex", plan: "pro", name: "ChatGPT Pro" },
    { provider: "codex", plan: "plus", name: "ChatGPT Plus" },
    { provider: "codex", plan: null, name: null },
  ] as const)("reads $provider $plan as $name", ({ provider, plan, name }) => {
    expect(planName(provider, plan)).toBe(name);
  });
});

describe("accountStateText", () => {
  const state = (value: GlanceAccountState) => accountStateText(value, clock, machineLabel);
  const attention = (
    kind: "mismatch" | "expired" | "signedOut" | "expiring" | "unknown",
    environmentId: EnvironmentId,
    when: DateTime.Utc | null,
  ): GlanceAccountState => ({
    _tag: "attention",
    item: {
      kind,
      environmentId,
      instanceId: ProviderInstanceId.make("work"),
      accountKey: main,
      at: when,
    },
  });

  it.each([
    {
      name: "Main in use",
      value: { _tag: "inUse", agents: 9 },
      text: { tone: "neutral", text: "In use · 9 agents" },
    },
    {
      name: "one agent",
      value: { _tag: "inUse", agents: 1 },
      text: { tone: "neutral", text: "In use · 1 agent" },
    },
    { name: "Spare next", value: { _tag: "next" }, text: { tone: "muted", text: "Next" } },
    {
      name: "limited until today",
      value: { _tag: "limited", until: at("Thu 15:40") },
      text: { tone: "warning", text: "Limited until 15:40" },
    },
    {
      name: "limited until another day",
      value: { _tag: "limited", until: at("Fri 09:00") },
      text: { tone: "warning", text: "Limited until Fri 09:00" },
    },
    { name: "idle", value: { _tag: "idle" }, text: null },
  ] as const)("reads $name", ({ value, text }) => {
    expect(state(value)).toEqual(text);
  });

  it.each([
    {
      name: "a different account on MacBook",
      value: attention("mismatch", macBook, at("Thu 14:00")),
      text: "Different account on MacBook",
    },
    {
      name: "an expired sign-in",
      value: attention("expired", devbox, at("Wed 21:10")),
      text: "Sign-in expired",
    },
    {
      name: "a signed-out sign-in",
      value: attention("signedOut", devbox, null),
      text: "Signed out",
    },
    {
      name: "a sign-in expiring on Saturday",
      value: attention("expiring", devbox, at("Sat 09:00")),
      text: "Sign-in expires Sat",
    },
    {
      name: "a sign-in expiring later today",
      value: attention("expiring", devbox, at("Thu 18:00")),
      text: "Sign-in expires 18:00",
    },
    {
      name: "a sign-in expiring at an unknown time",
      value: attention("expiring", devbox, null),
      text: "Sign-in expires soon",
    },
    {
      name: "an unchecked sign-in",
      value: attention("unknown", devbox, null),
      text: "Sign-in not checked",
    },
  ])("reads $name in warning tone", ({ value, text }) => {
    expect(state(value)).toEqual({ tone: "warning", text });
  });
});

describe("forecastText", () => {
  const forecast = (value: GlanceForecast, inPool: GlancePool = pool()) =>
    forecastText(value, inPool, clock);
  const handsOff = (
    when: DateTime.Utc | null,
    refillsAt: DateTime.Utc | null,
    toAccountKey = spare,
  ): GlanceForecast => ({ _tag: "handsOff", toAccountKey, at: when, refillsAt });

  it.each([
    {
      name: "a hand-off with its time and refill",
      value: handsOff(at("Thu 14:45"), at("Thu 15:40")),
      text: "Hands off to Spare ~14:45 · refills 15:40",
    },
    {
      name: "a hand-off with no forecast time",
      value: handsOff(null, at("Thu 15:40")),
      text: "Hands off to Spare · refills 15:40",
    },
    {
      name: "a hand-off with no refill",
      value: handsOff(at("Thu 14:45"), null),
      text: "Hands off to Spare ~14:45",
    },
    { name: "a hand-off with neither", value: handsOff(null, null), text: "Hands off to Spare" },
    {
      name: "a hand-off to an account no longer in the pool",
      value: handsOff(at("Thu 14:45"), at("Thu 15:40"), AccountKey.make("claudeAgent:9:none")),
      text: "Hands off to another account ~14:45 · refills 15:40",
    },
  ])("reads $name in neutral tone", ({ value, text }) => {
    expect(forecast(value)).toEqual({ tone: "neutral", text });
  });

  it("names an unlabelled destination by its default label", () => {
    const unlabelled = pool({
      rows: [
        row(),
        row({ accountKey: spare, label: null, defaultLabel: { scope: "personal", ordinal: 2 } }),
      ],
    });
    expect(forecast(handsOff(at("Thu 14:45"), at("Thu 15:40")), unlabelled)).toEqual({
      tone: "neutral",
      text: "Hands off to Personal 2 ~14:45 · refills 15:40",
    });
  });

  it.each([
    {
      name: "Main running out into a gap with switching off",
      value: { _tag: "runsOut", at: at("Thu 15:10"), gapUntil: at("Thu 15:40") },
      text: { tone: "warning", text: "Runs out ~15:10 · gap until 15:40" },
    },
    {
      name: "Work running out in a one-account pool",
      value: { _tag: "runsOut", at: at("Thu 14:40"), gapUntil: null },
      text: { tone: "warning", text: "Runs out ~14:40" },
    },
    {
      name: "Pro lasting past reset",
      value: { _tag: "lastsPastReset" },
      text: { tone: "muted", text: "Lasts past reset" },
    },
    {
      name: "Spare's unused share",
      value: { _tag: "unusedAtReset", percent: 20 },
      text: { tone: "muted", text: "≈20% unused at reset" },
    },
    {
      name: "Plus's reading from yesterday",
      value: { _tag: "lastReading", leftPercent: 42, at: at("Wed 21:00") },
      text: { tone: "muted", text: "Last reading 42% left · yesterday" },
    },
    {
      name: "a reading from earlier today",
      value: { _tag: "lastReading", leftPercent: 42, at: at("Thu 09:30") },
      text: { tone: "muted", text: "Last reading 42% left · 09:30" },
    },
    {
      name: "a reading from earlier in the week",
      value: { _tag: "lastReading", leftPercent: 42, at: at("Mon 21:00") },
      text: { tone: "muted", text: "Last reading 42% left · Mon" },
    },
    { name: "nothing to forecast", value: { _tag: "none" }, text: null },
  ] as const)("reads $name", ({ value, text }) => {
    expect(forecast(value)).toEqual(text);
  });
});

describe("poolSentence", () => {
  it.each([
    {
      name: "Personal Claude covered to its weekly reset",
      coverage: { coveredUntil: at("Fri 09:00"), gap: null, waiting: [] },
      text: { tone: "muted", text: "Covered until Fri 09:00" },
    },
    {
      name: "Personal Codex covered to its weekly reset",
      coverage: { coveredUntil: at("Tue 08:00"), gap: null, waiting: [] },
      text: { tone: "muted", text: "Covered until Tue 08:00" },
    },
    {
      name: "Work Claude's gap",
      coverage: {
        coveredUntil: null,
        gap: { start: at("Thu 14:40"), end: at("Thu 16:20") },
        waiting: [],
      },
      text: { tone: "warning", text: "Gap 14:40–16:20 · 1h 40m" },
    },
    {
      name: "a gap that runs past midnight",
      coverage: {
        coveredUntil: null,
        gap: { start: at("Thu 23:30"), end: at("Fri 01:10") },
        waiting: [],
      },
      text: { tone: "warning", text: "Gap 23:30–Fri 01:10 · 1h 40m" },
    },
    {
      name: "Personal Claude's gap with switching off",
      coverage: {
        coveredUntil: null,
        gap: { start: at("Thu 15:10"), end: at("Thu 15:40") },
        waiting: [main],
      },
      text: { tone: "warning", text: "Gap 15:10–15:40 · 30m" },
    },
    {
      name: "a pool with nothing forecast",
      coverage: { coveredUntil: null, gap: null, waiting: [] },
      text: null,
    },
    { name: "a pool with no readings", coverage: null, text: null },
  ] as const)("reads $name", ({ coverage, text }) => {
    expect(poolSentence(pool({ coverage }), clock)).toEqual(text);
  });
});

describe("meterText", () => {
  it.each([
    {
      name: "Main's 5-hour window",
      window: window(),
      observedAt: null,
      text: { name: "5h", left: "12% left", when: "15:40" },
    },
    {
      name: "Main's weekly window, reset by weekday",
      window: window({
        windowId: "seven_day",
        kind: "weekly",
        leftPercent: 29,
        resetsAt: at("Fri 09:00"),
      }),
      observedAt: null,
      text: { name: "Week", left: "29% left", when: "Fri" },
    },
    {
      name: "a weekly window resetting later today",
      window: window({
        windowId: "seven_day",
        kind: "weekly",
        leftPercent: 3,
        resetsAt: at("Thu 22:00"),
      }),
      observedAt: null,
      text: { name: "Week", left: "3% left", when: "22:00" },
    },
    {
      name: "a 5-hour window resetting after midnight",
      window: window({ leftPercent: 88, resetsAt: at("Fri 01:00") }),
      observedAt: null,
      text: { name: "5h", left: "88% left", when: "Fri 01:00" },
    },
    {
      name: "a stale window",
      window: window({ stale: true }),
      observedAt: at("Thu 13:42"),
      text: { name: "5h", left: "12% left", when: "As of 13:42" },
    },
    {
      name: "an exhausted window",
      window: window({ leftPercent: 0, resetsAt: at("Thu 15:40") }),
      observedAt: null,
      text: { name: "5h", left: "0% left", when: "15:40" },
    },
    {
      name: "an untouched window",
      window: window({ leftPercent: 100, resetsAt: at("Thu 19:05") }),
      observedAt: null,
      text: { name: "5h", left: "100% left", when: "19:05" },
    },
    {
      name: "a window with no reset",
      window: window({ resetsAt: null }),
      observedAt: null,
      text: { name: "5h", left: "12% left", when: null },
    },
  ])("reads $name", ({ window: value, observedAt, text }) => {
    expect(meterText(value, observedAt, clock)).toEqual(text);
  });
});

describe("machine lines", () => {
  it("names a machine that is not reporting", () => {
    expect(machineNotReportingText("MacBook")).toBe("MacBook isn't reporting");
  });

  it("counts the machines a partial read heard from", () => {
    expect(partialUsageText(2, 3)).toBe("Usage from 2 of 3 machines");
  });
});

describe("mixed Automatic switching", () => {
  it("turns on everywhere on the first press", () => {
    expect(mixedAutomaticPress(null)).toBe(true);
    expect(mixedAutomaticText(null)).toBe("Mixed · Set on");
  });

  it("offers the opposite of the last pick while the machines still disagree", () => {
    expect(mixedAutomaticPress(true)).toBe(false);
    expect(mixedAutomaticText(true)).toBe("Mixed · Set off");
    expect(mixedAutomaticPress(false)).toBe(true);
    expect(mixedAutomaticText(false)).toBe("Mixed · Set on");
  });
});
