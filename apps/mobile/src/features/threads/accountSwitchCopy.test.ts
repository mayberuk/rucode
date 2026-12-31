import { AccountSwitchRecord, type ThreadAccountMode } from "@t3tools/contracts/accountSwitching";
import { AccountKey } from "@t3tools/contracts/accounts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AccountFleet } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  accountSwitchDetails,
  accountSwitchDivider,
  accountSwitchNames,
  type AccountSwitchThread,
} from "./accountSwitchCopy";

const days = { Wed: 23, Thu: 24, Fri: 25 } as const;

/** `"Thu 14:45"` in the mock's week of 21 December 2026, in UTC. */
function iso(time: string): string {
  const [day, clock] = time.split(" ") as [keyof typeof days, string];
  return `2026-12-${days[day]}T${clock}:00.000Z`;
}
const at = (time: string) => DateTime.makeUnsafe(iso(time));

/** Time alone on the mock's Thursday, day and month before it on any other day. */
function formatAt(value: DateTime.Utc): string {
  const text = DateTime.formatIso(value);
  const time = text.slice(11, 16);
  return text.startsWith("2026-12-24") ? time : `${text.slice(8, 10)}/12 ${time}`;
}

const devbox = EnvironmentId.make("devbox-biruk");
const macBook = EnvironmentId.make("macbook");
const main = AccountKey.make("claudeAgent:0000000000000000:none");
const spare = AccountKey.make("claudeAgent:1111111111111111:none");
const extra = AccountKey.make("claudeAgent:2222222222222222:none");
const threadId = ThreadId.make("thread-switching-rules");

function account(
  key: AccountKey,
  label: string | null,
  created: number,
  instance: string,
  environmentId = devbox,
) {
  return {
    key,
    label,
    scope: "personal",
    provider: "claudeAgent",
    createdAt: DateTime.makeUnsafe(created),
    signIns: [
      {
        environmentId,
        instanceId: ProviderInstanceId.make(instance),
        eligibleForAutomatic: true,
      },
    ],
  };
}

const MAIN = account(main, "Main", 1, "claude_main");
const SPARE = account(spare, "Spare", 2, "claude_spare");
const EXTRA = account(extra, null, 3, "claude_extra");
const fleetOf = (...accounts: ReadonlyArray<ReturnType<typeof account>>) =>
  ({ machines: [], pools: [], accounts }) as unknown as AccountFleet;
const fleet = fleetOf(MAIN, SPARE, EXTRA);

const decodeRecord = Schema.decodeUnknownSync(Schema.toCodecJson(AccountSwitchRecord));

/** The mock's Thursday 14:45 switch: Main to Spare at 5% left, moved as is. */
function record(overrides: Record<string, unknown> = {}) {
  return decodeRecord({
    switchId: "switch-4",
    threadId,
    environmentId: devbox,
    runId: "run-1",
    threadTitle: "Add switching rules to settings",
    provider: "claudeAgent",
    poolKey: "pool-personal",
    fromAccountKey: main,
    toAccountKey: spare,
    fromInstanceId: "claude_main",
    toInstanceId: "claude_spare",
    at: iso("Thu 14:45"),
    reason: "fiveHourLow",
    trigger: { windowKind: "session", leftPercent: 5, resetsAt: iso("Thu 15:40") },
    method: "nativeResume",
    contextTokens: 84_000,
    compactedFromTokens: null,
    savedMinutes: 55,
    firstTurnCacheWriteTokens: 96_000,
    settledAt: iso("Thu 14:52"),
    ...overrides,
  });
}

/** Wed 18:02: `account-fleet`, compacted before it moved. */
const COMPACTED = {
  switchId: "switch-1",
  at: iso("Wed 18:02"),
  contextTokens: 41_000,
  compactedFromTokens: 231_000,
  firstTurnCacheWriteTokens: 52_000,
};
/** Wed 21:14: the usage ledger migration review. */
const AS_IS = { switchId: "switch-2", at: iso("Wed 21:14"), savedMinutes: null };
/** Thu 10:41: the upstream sync dry run, back on Main at its reset. */
const RETURNED = {
  switchId: "switch-3",
  at: iso("Thu 10:41"),
  reason: "returnAtReset",
  trigger: null,
  fromAccountKey: spare,
  toAccountKey: main,
  savedMinutes: null,
  firstTurnCacheWriteTokens: 7_000,
};

const onSpare: AccountSwitchThread = {
  environmentId: devbox,
  instanceId: ProviderInstanceId.make("claude_spare"),
  accountMode: undefined,
};

function details(
  overrides: Record<string, unknown> = {},
  input: {
    readonly thread?: AccountSwitchThread | null;
    readonly now?: string;
    readonly fleet?: AccountFleet;
  } = {},
) {
  return accountSwitchDetails({
    record: record(overrides),
    fleet: input.fleet ?? fleet,
    fleetReported: true,
    thread: input.thread === undefined ? onSpare : input.thread,
    now: at(input.now ?? "Thu 15:15"),
    formatAt,
    locale: "en-GB",
  });
}

const rowValue = (result: ReturnType<typeof details>, key: string) =>
  result.rows.find((row) => row.key === key)?.value;

const divider = (
  overrides: Record<string, unknown>,
  accounts: AccountFleet = fleet,
  fleetReported = true,
) => {
  const switched = record(overrides);
  return accountSwitchDivider(
    switched,
    accountSwitchNames(switched, accounts, fleetReported),
    formatAt,
  );
};

describe("accountSwitchDivider", () => {
  const trigger = (windowKind: string, leftPercent: number) => ({
    windowKind,
    leftPercent,
    resetsAt: iso("Thu 15:40"),
  });

  it.each([
    [{}, "Moved from Main to Spare · Main had 5% left"],
    [
      { reason: "weeklyLow", trigger: trigger("weekly", 2) },
      "Moved from Main to Spare · Main had 2% left",
    ],
    [
      { reason: "idleLow", trigger: trigger("session", 10) },
      "Moved from Main to Spare · Main had 10% left",
    ],
    [{ reason: "forecastLow", trigger: null }, "Moved from Main to Spare"],
    [{ reason: "limited" }, "Moved from Main to Spare · Main ran out mid-turn"],
    [{ reason: "signInLost", trigger: null }, "Moved from Main to Spare · Main's sign-in ended"],
    [{ reason: "pinned", trigger: null }, "Moved from Main to Spare · pinned"],
    [RETURNED, "Back on Main · Main reset"],
  ])("labels %j", (overrides, label) => {
    expect(divider(overrides).label).toBe(label);
  });

  it.each([
    [{}, "Moved from Main to Spare at 14:45. Why this thread moved"],
    [AS_IS, "Moved from Main to Spare at 23/12 21:14. Why this thread moved"],
    [RETURNED, "Back on Main at 10:41. Why this thread moved"],
  ])("names the control for %j", (overrides, name) => {
    expect(divider(overrides).accessibilityLabel).toBe(name);
  });

  it.each([
    [true, "Moved from Main to Removed account · Main had 5% left"],
    [false, "Moved from Main to Account · Main had 5% left"],
  ])("names a missing account when the machine has reported: %s", (reported, label) => {
    expect(divider({}, fleetOf(MAIN), reported).label).toBe(label);
  });
});

describe("accountSwitchDetails", () => {
  it("lists why, context, first turn, time saved and the next step", () => {
    expect(details().rows).toEqual([
      {
        key: "why",
        label: "Why",
        value: "Main's 5-hour window had 5% left. It resets at 15:40.",
      },
      { key: "context", label: "Context", value: "Moved as is, 84k tokens." },
      { key: "firstTurn", label: "First turn", value: "96k written to Spare's cache" },
      { key: "saved", label: "Saved", value: "55 min of waiting for Main" },
      { key: "next", label: "Next", value: "Stays on Spare unless you choose." },
    ]);
  });

  it.each([
    [
      {
        reason: "weeklyLow",
        trigger: { windowKind: "weekly", leftPercent: 2, resetsAt: iso("Fri 09:00") },
      },
      "Main's weekly window had 2% left. It resets at 25/12 09:00.",
    ],
    [
      { reason: "idleLow" },
      "The thread was idle and Main's 5-hour window had 5% left. It resets at 15:40.",
    ],
    [{ reason: "forecastLow", trigger: null }, "Main was on pace to run out."],
    [{ reason: "limited" }, "Main ran out mid-turn. It resets at 15:40."],
    [{ reason: "signInLost", trigger: null }, "Main's sign-in ended."],
    [{ reason: "pinned", trigger: null }, "You pinned this thread to Spare."],
    [RETURNED, "You chose to return to Main once it reset."],
    [
      { trigger: { windowKind: "session", leftPercent: 5, resetsAt: null } },
      "Main's 5-hour window had 5% left.",
    ],
    [{ trigger: null }, "Main was running low."],
    [{ reason: "limited", trigger: null }, "Main ran out mid-turn."],
  ])("says why for %j", (overrides, why) => {
    expect(rowValue(details(overrides), "why")).toBe(why);
  });

  it.each([
    [COMPACTED, "Compacted first, 231k → 41k."],
    [
      { method: "summaryHandoff" },
      "Moved as a summary, 84k tokens, because a native resume was not possible.",
    ],
    [
      { ...COMPACTED, method: "summaryHandoff" },
      "Compacted first, 231k → 41k, then moved as a summary because a native resume was not possible.",
    ],
    [{ contextTokens: null }, "Moved as is."],
    [{ ...COMPACTED, contextTokens: null }, "Compacted first, from 231k."],
    [
      { method: "summaryHandoff", contextTokens: null },
      "Moved as a summary because a native resume was not possible.",
    ],
  ])("describes the context moved for %j", (overrides, context) => {
    expect(rowValue(details(overrides), "context")).toBe(context);
  });

  it.each([
    [COMPACTED, "52k written to Spare's cache"],
    [RETURNED, "7k written to Main's cache"],
    [{ firstTurnCacheWriteTokens: null, settledAt: null }, "Not known yet"],
    [{ firstTurnCacheWriteTokens: null }, "Not known"],
  ])("gives the first turn's cache cost for %j", (overrides, cost) => {
    expect(rowValue(details(overrides), "firstTurn")).toBe(cost);
  });

  it.each([
    [{ savedMinutes: 60 }, "1 h of waiting for Main"],
    [{ savedMinutes: 100 }, "1 h 40 min of waiting for Main"],
    [{ savedMinutes: 120 }, "2 h of waiting for Main"],
    [AS_IS, undefined],
  ])("gives the time saved for %j", (overrides, saved) => {
    expect(rowValue(details(overrides), "saved")).toBe(saved);
  });

  const returnToMain = {
    kind: "returnAtReset",
    label: "Return to Main at 15:40",
    mode: { _tag: "returnAtReset", accountKey: main, at: at("Thu 15:40") },
  };
  const pinToSpare = {
    kind: "pin",
    label: "Pin to Spare",
    mode: { _tag: "pinned", accountKey: spare },
  };
  const inMode = (accountMode: ThreadAccountMode) => ({ ...onSpare, accountMode });
  const onExtra = { ...onSpare, instanceId: ProviderInstanceId.make("claude_extra") };
  const elsewhere = (key: AccountKey, label: string, instance: string) =>
    account(key, label, key === main ? 1 : 2, instance, macBook);

  it.each([
    [
      "automatic on the new account",
      {},
      [returnToMain, pinToSpare],
      "Stays on Spare unless you choose.",
    ],
    [
      "pinned there",
      { thread: inMode({ _tag: "pinned", accountKey: spare }) },
      [],
      "Stays on Spare while pinned.",
    ],
    [
      "already returning",
      { thread: inMode({ _tag: "returnAtReset", accountKey: main, at: at("Thu 15:40") }) },
      [pinToSpare],
      "Returns to Main at 15:40.",
    ],
    ["at the reset", { now: "Thu 15:40" }, [pinToSpare], "Stays on Spare unless you choose."],
    ["moved on since", { thread: onExtra }, [pinToSpare], "Now on Personal 3."],
    [
      "old account signed in on another machine only",
      { fleet: fleetOf(elsewhere(main, "Main", "claude_main"), SPARE) },
      [pinToSpare],
      "Stays on Spare unless you choose.",
    ],
    [
      "old account's sign-in here cannot run",
      {
        fleet: fleetOf(
          { ...MAIN, signIns: [{ ...MAIN.signIns[0]!, eligibleForAutomatic: false }] },
          SPARE,
        ),
      },
      [pinToSpare],
      "Stays on Spare unless you choose.",
    ],
  ])("offers actions when %s", (_, input, actions, next) => {
    const result = details({}, input);
    expect(result.actions).toEqual(actions);
    expect(rowValue(result, "next")).toBe(next);
  });

  it("offers no pin to an account that is no longer registered", () => {
    const result = details({}, { thread: onExtra, fleet: fleetOf(MAIN, EXTRA) });
    expect(result.actions).toEqual([]);
  });

  it("offers nothing and no next step for a switch inherited from another thread", () => {
    const result = details({}, { thread: null });
    expect(result.actions).toEqual([]);
    expect(result.rows.map((row) => row.key)).toEqual(["why", "context", "firstTurn", "saved"]);
  });
});
