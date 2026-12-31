import type { AccountSwitchRecord } from "@t3tools/contracts/accountSwitching";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  recentSwitchesSince,
  splitRecentSwitches,
  switchesInWindow,
  switchesOfAccount,
  switchMoveText,
  switchThreadName,
} from "./usageSwitches.logic";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const now = at("2026-12-17T14:05:00Z");
const main = AccountKey.make("acct-main");
const spare = AccountKey.make("acct-spare");
const pro = AccountKey.make("acct-pro");
const plus = AccountKey.make("acct-plus");

const record = (
  switchId: string,
  iso: string,
  from: AccountKey,
  to: AccountKey,
  threadTitle: string | null = "Upstream sync dry run",
): AccountSwitchRecord => ({
  switchId,
  threadId: ThreadId.make(`thread-${switchId}`),
  environmentId: EnvironmentId.make("devbox-biruk"),
  runId: null,
  threadTitle,
  provider: "codex",
  poolKey: AccountPoolKey.make("codex:personal"),
  fromAccountKey: from,
  toAccountKey: to,
  fromInstanceId: ProviderInstanceId.make(`codex-${from}`),
  toInstanceId: ProviderInstanceId.make(`codex-${to}`),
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

const ids = (records: ReadonlyArray<AccountSwitchRecord>) => records.map((entry) => entry.switchId);

describe("recentSwitchesSince", () => {
  it("reaches back seven days to the millisecond", () => {
    expect(recentSwitchesSince(DateTime.toEpochMillis(now))).toEqual(at("2026-12-10T14:05:00Z"));
  });
});

describe("splitRecentSwitches", () => {
  const four = [
    record("thu", "2026-12-17T10:41:00Z", spare, main),
    record("wed-late", "2026-12-16T21:14:00Z", main, spare),
    record("wed", "2026-12-16T18:02:00Z", main, spare),
    record("mon", "2026-12-14T16:30:00Z", spare, main),
  ];

  it.each([
    ["four", four, ["thu", "wed-late"], ["wed", "mon"]],
    ["exactly two", four.slice(0, 2), ["thu", "wed-late"], []],
    ["one", four.slice(0, 1), ["thu"], []],
    ["none", [], [], []],
  ])("shows the newest two of %s and folds the rest", (_name, records, shown, rest) => {
    const split = splitRecentSwitches(records);
    expect([ids(split.shown), ids(split.rest)]).toEqual([shown, rest]);
  });
});

describe("switchesOfAccount", () => {
  it("keeps the switches from or to the account, in their order", () => {
    const records = [
      record("to-main", "2026-12-17T10:41:00Z", spare, main),
      record("codex", "2026-12-17T09:00:00Z", plus, pro),
      record("from-main", "2026-12-16T21:14:00Z", main, spare),
    ];
    expect(ids(switchesOfAccount(records, main))).toEqual(["to-main", "from-main"]);
    expect(ids(switchesOfAccount(records, AccountKey.make("acct-work")))).toEqual([]);
  });
});

describe("switchesInWindow", () => {
  // Main's 5-hour window resets at 15:40, so its period began at 10:40.
  const window = { resetsAt: at("2026-12-17T15:40:00Z"), windowDurationMins: 300 };
  const records = [
    record("after-now", "2026-12-17T14:05:01Z", main, spare),
    record("at-now", "2026-12-17T14:05:00Z", spare, main),
    record("inside", "2026-12-17T10:41:00Z", spare, main),
    record("at-start", "2026-12-17T10:40:00Z", main, spare),
    record("before-start", "2026-12-17T10:39:59Z", spare, main),
    record("other-accounts", "2026-12-17T12:00:00Z", plus, pro),
  ];

  it("keeps the account's switches from the window's start to now, both ends included", () => {
    expect(ids(switchesInWindow(records, main, window, now))).toEqual([
      "at-now",
      "inside",
      "at-start",
    ]);
  });

  it.each([
    ["no reset", { ...window, resetsAt: null }],
    ["no length", { ...window, windowDurationMins: null }],
  ])("has none for a window with %s, whose period is not known", (_name, unknown) => {
    expect(switchesInWindow(records, main, unknown, now)).toEqual([]);
  });
});

describe("switchMoveText", () => {
  it("names the accounts the thread moved from and to", () => {
    const names: Record<string, string> = { [main]: "Main", [spare]: "Spare" };
    expect(
      switchMoveText(record("thu", "2026-12-17T10:41:00Z", spare, main), (key) => names[key!]!),
    ).toBe("Spare → Main");
  });
});

describe("switchThreadName", () => {
  it.each([
    ["its title", "Upstream sync dry run", "Upstream sync dry run"],
    ["a placeholder when it has none", null, "Untitled thread"],
  ])("names the thread by %s", (_name, title, expected) => {
    expect(switchThreadName(record("thu", "2026-12-17T10:41:00Z", spare, main, title))).toBe(
      expected,
    );
  });
});
