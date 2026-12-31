import type { AccountSwitchRecord, ThreadAccountMode } from "@t3tools/contracts/accountSwitching";
import { AccountKey, AccountPoolKey, type AccountRegistryEntry } from "@t3tools/contracts/accounts";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { mergeAccountFleet } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  accountSwitchActions,
  accountSwitchLabeler,
  accountSwitchPill,
  accountSwitchRows,
  accountSwitchThreadState,
  switchTimeFormatter,
  type AccountSwitchThreadState,
} from "./accountSwitchDivider.logic";
import type { AccountChip } from "./composerAccountChip.logic";

const utc = (hour: number, minute: number) =>
  DateTime.makeUnsafe(
    `2026-12-17T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00.000Z`,
  );
// The formatter is the caller's; a fixed one keeps the expected copy readable.
const hhmm = (at: DateTime.Utc) => DateTime.formatIso(at).slice(11, 16);
const tokens = (value: number) => `${Math.round(value / 1000)}k`;

const DEVBOX = EnvironmentId.make("devbox-biruk");
// The keys carry an email address, which no label may show.
const MAIN = AccountKey.make("codex:ada.lovelace@analytical.example");
const SPARE = AccountKey.make("codex:charles.babbage@analytical.example");
const PERSONAL_POOL = AccountPoolKey.make("codex:personal");

function account(key: AccountKey, label: string): AccountRegistryEntry {
  return {
    key,
    provider: "codex",
    organizationId: null,
    planKind: "individual",
    plan: null,
    scope: "personal",
    label,
    icon: "house",
    color: "#9a5bd8",
    poolOverride: null,
    createdAt: utc(9, 0),
    updatedAt: utc(9, 0),
  };
}

const fleet = mergeAccountFleet([
  {
    environmentId: DEVBOX,
    machineScope: "any",
    accounts: [account(MAIN, "Main"), account(SPARE, "Spare")],
    pools: [],
    signIns: [],
  },
]);
const labelOf = accountSwitchLabeler(fleet, PERSONAL_POOL);

// The mock's 14:45 switch: Main had 5% of its 5-hour window left, which resets at 15:40.
const RECORD: AccountSwitchRecord = {
  switchId: "switch-1445",
  threadId: ThreadId.make("add-switching-rules"),
  environmentId: DEVBOX,
  runId: RunId.make("run-on-spare"),
  threadTitle: "Add switching rules to settings",
  provider: "codex",
  poolKey: PERSONAL_POOL,
  fromAccountKey: MAIN,
  toAccountKey: SPARE,
  fromInstanceId: ProviderInstanceId.make("codex-main"),
  toInstanceId: ProviderInstanceId.make("codex-spare"),
  at: utc(14, 45),
  reason: "fiveHourLow",
  trigger: { windowKind: "session", leftPercent: 5, resetsAt: utc(15, 40) },
  method: "nativeResume",
  contextTokens: 84_000,
  compactedFromTokens: null,
  savedMinutes: 55,
  firstTurnCacheWriteTokens: 96_000,
  settledAt: utc(14, 52),
};

// Main had 12% of its 5-hour window left when the thread moved ahead of the turn.
const FORECAST: AccountSwitchRecord = {
  ...RECORD,
  reason: "forecastLow",
  trigger: { windowKind: "session", leftPercent: 12, resetsAt: utc(15, 40) },
};

const AUTOMATIC: ThreadAccountMode = { _tag: "automatic" };
const ON_SPARE: AccountSwitchThreadState = {
  accountKey: SPARE,
  mode: AUTOMATIC,
  destinationSignedInHere: true,
  sourceSignedInHere: true,
};

describe("accountSwitchPill", () => {
  it.each([
    {
      name: "five-hour low",
      record: RECORD,
      label: "Moved from Main to Spare",
      detail: "Main had 5% left",
    },
    {
      name: "weekly low",
      record: {
        ...RECORD,
        reason: "weeklyLow",
        trigger: { windowKind: "weekly", leftPercent: 2, resetsAt: utc(9, 0) },
      },
      label: "Moved from Main to Spare",
      detail: "Main had 2% left",
    },
    {
      name: "idle low, rounding the reading",
      record: {
        ...RECORD,
        reason: "idleLow",
        trigger: { windowKind: "session", leftPercent: 7.6, resetsAt: null },
      },
      label: "Moved from Main to Spare",
      detail: "Main had 8% left",
    },
    {
      name: "limited",
      record: { ...RECORD, reason: "limited" },
      label: "Moved from Main to Spare",
      detail: "Main ran out mid-turn",
    },
    {
      name: "forecast low",
      record: FORECAST,
      label: "Moved from Main to Spare",
      detail: "Main would have run out mid-turn",
    },
    {
      name: "forecast low with no reading",
      record: { ...FORECAST, trigger: null },
      label: "Moved from Main to Spare",
      detail: "Main would have run out mid-turn",
    },
    {
      name: "forecast low in the other direction",
      record: { ...FORECAST, fromAccountKey: SPARE, toAccountKey: MAIN },
      label: "Moved from Spare to Main",
      detail: "Spare would have run out mid-turn",
    },
    {
      name: "sign-in lost",
      record: { ...RECORD, reason: "signInLost", trigger: null },
      label: "Moved from Main to Spare",
      detail: "Main's sign-in ended",
    },
    {
      name: "pinned",
      record: { ...RECORD, reason: "pinned", trigger: null },
      label: "Moved from Main to Spare",
      detail: "pinned",
    },
    {
      name: "a low reason recorded without its reading",
      record: { ...RECORD, trigger: null },
      label: "Moved from Main to Spare",
      detail: null,
    },
  ] satisfies ReadonlyArray<{
    name: string;
    record: AccountSwitchRecord;
    label: string;
    detail: string | null;
  }>)("$name", ({ record, label, detail }) => {
    expect(accountSwitchPill(record, labelOf, hhmm)).toEqual({
      label,
      detail,
      title: `${label} at 14:45`,
      accessibleName: `${label} at 14:45. Why this thread moved`,
    });
  });

  it("names a return at reset by the account the thread is back on", () => {
    const back: AccountSwitchRecord = {
      ...RECORD,
      fromAccountKey: SPARE,
      toAccountKey: MAIN,
      reason: "returnAtReset",
      trigger: null,
    };
    expect(accountSwitchPill(back, labelOf, hhmm)).toEqual({
      label: "Back on Main",
      detail: "Main reset",
      title: "Back on Main at 14:45",
      accessibleName: "Back on Main at 14:45. Why this thread moved",
    });
  });

  it("tells two accounts apart when neither is registered, as on a timeline whose fleet is unreadable", () => {
    const first = AccountKey.make("codex:first@analytical.example");
    const second = AccountKey.make("codex:second@analytical.example");
    const unreadable = mergeAccountFleet([]);
    const names = accountSwitchLabeler(unreadable, PERSONAL_POOL, undefined, [first, second]);
    expect([names(first), names(second)]).toEqual(["Personal", "Personal 2"]);
    const workNames = accountSwitchLabeler(
      unreadable,
      AccountPoolKey.make("codex:org:org-7f3a9c2e"),
      undefined,
      [first, second],
    );
    expect([workNames(first), workNames(second)]).toEqual(["Work", "Work 2"]);
    const record = { ...RECORD, fromAccountKey: first, toAccountKey: second };
    expect(accountSwitchPill(record, names, hhmm).label).toBe("Moved from Personal to Personal 2");
  });

  it("gives an unregistered account a default its registered counterpart does not already hold", () => {
    const gone = AccountKey.make("codex:former@analytical.example");
    const plain = mergeAccountFleet([
      {
        environmentId: DEVBOX,
        machineScope: "any",
        accounts: [{ ...account(MAIN, "Main"), label: null }],
        pools: [],
        signIns: [],
      },
    ]);
    const names = accountSwitchLabeler(plain, PERSONAL_POOL, undefined, [MAIN, gone]);
    expect([names(MAIN), names(gone)]).toEqual(["Personal", "Personal 2"]);
  });

  it("labels an account no longer registered with its pool's translated default, never its key", () => {
    const gone = AccountKey.make("codex:former@analytical.example");
    const personal = { ...RECORD, fromAccountKey: gone };
    expect(accountSwitchPill(personal, labelOf, hhmm).label).toBe("Moved from Personal to Spare");
    const workPool = AccountPoolKey.make("codex:org:org-7f3a9c2e");
    const work = { ...RECORD, poolKey: workPool, fromAccountKey: gone };
    expect(accountSwitchPill(work, accountSwitchLabeler(fleet, workPool), hhmm).label).toBe(
      "Moved from Work to Spare",
    );
  });
});

describe("switchTimeFormatter", () => {
  const clock = (at: DateTime.Utc) => `clock ${hhmm(at)}`;
  const dated = (at: DateTime.Utc) => `dated ${DateTime.formatIso(at).slice(0, 16)}`;
  const at = (day: number, hour: number) => DateTime.makeUnsafe(new Date(2026, 11, day, hour, 0));
  const formatter = switchTimeFormatter({ now: at(17, 15), clock, dated });

  it("writes a time on the same day as its clock time", () => {
    expect(formatter(at(17, 9))).toMatch(/^clock /);
  });

  it.each([
    { name: "yesterday", day: 16 },
    { name: "tomorrow", day: 18 },
    { name: "a week ago", day: 10 },
  ])("writes a time $name with its date, never as a relative day", ({ day }) => {
    expect(formatter(at(day, 14))).toMatch(/^dated /);
  });
});

const rowsFor = (
  record: AccountSwitchRecord,
  thread: AccountSwitchThreadState | null = ON_SPARE,
  visibility: "local" | "inherited" | "synthetic" = "local",
) =>
  accountSwitchRows({
    record,
    thread,
    visibility,
    labelOf,
    formatReset: hhmm,
    formatTokens: tokens,
  });
const valueOf = (rows: ReturnType<typeof rowsFor>, key: string) =>
  rows.find((row) => row.key === key)?.value;

describe("accountSwitchRows", () => {
  it("explains the mock's 14:45 switch row by row", () => {
    expect(rowsFor(RECORD)).toEqual([
      { key: "why", label: "Why", value: "Main's 5-hour window had 5% left. It resets at 15:40." },
      {
        key: "context",
        label: "Context",
        value: "Moved as is, 84k tokens.",
      },
      { key: "firstTurn", label: "First turn", value: "96k written to Spare's cache" },
      { key: "saved", label: "Saved", value: "55 min of waiting for Main" },
      { key: "next", label: "Next", value: "Stays on Spare unless you choose." },
    ]);
  });

  it("explains an early move and counts what it saved", () => {
    expect(rowsFor(FORECAST)).toEqual([
      {
        key: "why",
        label: "Why",
        value:
          "Main's 5-hour window had 12% left and was running out faster than this thread's turns take. It resets at 15:40.",
      },
      {
        key: "context",
        label: "Context",
        value: "Moved as is, 84k tokens.",
      },
      { key: "firstTurn", label: "First turn", value: "96k written to Spare's cache" },
      { key: "saved", label: "Saved", value: "55 min of waiting for Main" },
      { key: "next", label: "Next", value: "Stays on Spare unless you choose." },
    ]);
  });

  it.each([
    {
      name: "weekly window",
      record: {
        ...RECORD,
        reason: "weeklyLow",
        trigger: { windowKind: "weekly", leftPercent: 2, resetsAt: utc(9, 0) },
      },
      why: "Main's weekly window had 2% left. It resets at 09:00.",
    },
    {
      name: "a window with no known reset",
      record: { ...RECORD, trigger: { windowKind: "session", leftPercent: 5, resetsAt: null } },
      why: "Main's 5-hour window had 5% left.",
    },
    {
      name: "an early move on the weekly window",
      record: {
        ...FORECAST,
        trigger: { windowKind: "weekly", leftPercent: 6.4, resetsAt: utc(9, 0) },
      },
      why: "Main's weekly window had 6% left and was running out faster than this thread's turns take. It resets at 09:00.",
    },
    {
      name: "an early move with no known reset",
      record: {
        ...FORECAST,
        trigger: { windowKind: "session", leftPercent: 12, resetsAt: null },
      },
      why: "Main's 5-hour window had 12% left and was running out faster than this thread's turns take.",
    },
    {
      name: "an early move with no reading",
      record: { ...FORECAST, trigger: null },
      why: "Main was on pace to run out.",
    },
    {
      name: "idle",
      record: { ...RECORD, reason: "idleLow" },
      why: "The thread was idle and Main's 5-hour window had 5% left. It resets at 15:40.",
    },
    {
      name: "limited",
      record: { ...RECORD, reason: "limited" },
      why: "Main ran out mid-turn. It resets at 15:40.",
    },
    {
      name: "limited with no reading or reset",
      record: { ...RECORD, reason: "limited", trigger: null },
      why: "Main ran out mid-turn.",
    },
    {
      name: "sign-in lost",
      record: { ...RECORD, reason: "signInLost", trigger: null },
      why: "Main's sign-in ended.",
    },
    {
      name: "pinned",
      record: { ...RECORD, reason: "pinned", trigger: null },
      why: "You pinned this thread to Spare.",
    },
    {
      name: "returned at reset",
      record: {
        ...RECORD,
        fromAccountKey: SPARE,
        toAccountKey: MAIN,
        reason: "returnAtReset",
        trigger: null,
      },
      why: "You chose to return to Main once it reset.",
    },
  ] satisfies ReadonlyArray<{ name: string; record: AccountSwitchRecord; why: string }>)(
    "says why: $name",
    ({ record, why }) => {
      expect(valueOf(rowsFor(record), "why")).toBe(why);
    },
  );

  it.each([
    {
      name: "compacted on the old account first",
      record: { ...RECORD, contextTokens: 41_000, compactedFromTokens: 231_000 },
      context: "Compacted first, 231k → 41k.",
    },
    {
      name: "a summary handoff",
      record: { ...RECORD, method: "summaryHandoff" },
      context: "Moved as a summary, 84k tokens, because a native resume was not possible.",
    },
    {
      name: "a summary handoff after compaction",
      record: {
        ...RECORD,
        method: "summaryHandoff",
        contextTokens: 41_000,
        compactedFromTokens: 231_000,
      },
      context:
        "Compacted first, 231k → 41k, then moved as a summary because a native resume was not possible.",
    },
    {
      name: "a summary handoff after compaction, the size after it unknown",
      record: {
        ...RECORD,
        method: "summaryHandoff",
        contextTokens: null,
        compactedFromTokens: 231_000,
      },
      context:
        "Compacted first, from 231k, then moved as a summary because a native resume was not possible.",
    },
    {
      name: "compaction with the size after it unknown, moved natively",
      record: { ...RECORD, contextTokens: null, compactedFromTokens: 231_000 },
      context: "Compacted first, from 231k.",
    },
    {
      name: "a summary handoff of unknown size",
      record: { ...RECORD, method: "summaryHandoff", contextTokens: null },
      context: "Moved as a summary because a native resume was not possible.",
    },
    {
      name: "a context of unknown size",
      record: { ...RECORD, contextTokens: null },
      context: "Moved as is.",
    },
    {
      name: "a context at the compaction line, which was not compacted",
      record: { ...RECORD, contextTokens: 200_000 },
      context: "Moved as is, 200k tokens.",
    },
  ] satisfies ReadonlyArray<{ name: string; record: AccountSwitchRecord; context: string }>)(
    "says what moved: $name",
    ({ record, context }) => {
      expect(valueOf(rowsFor(record), "context")).toBe(context);
    },
  );

  it("says the first-turn cost is not known yet until the turn ends, and not known after", () => {
    const unsettled = { ...RECORD, firstTurnCacheWriteTokens: null, settledAt: null };
    expect(valueOf(rowsFor(unsettled), "firstTurn")).toBe("Not known yet");
    const unreported = { ...RECORD, firstTurnCacheWriteTokens: null };
    expect(valueOf(rowsFor(unreported), "firstTurn")).toBe("Not known");
  });

  it("reports a settled first turn that wrote nothing as a known cost", () => {
    const wroteNothing = { ...RECORD, firstTurnCacheWriteTokens: 0 };
    expect(valueOf(rowsFor(wroteNothing), "firstTurn")).toBe("0k written to Spare's cache");
  });

  it.each([
    { minutes: 59, saved: "59 min of waiting for Main" },
    { minutes: 60, saved: "1 h of waiting for Main" },
    { minutes: 90, saved: "1 h 30 min of waiting for Main" },
  ])("counts $minutes saved minutes", ({ minutes, saved }) => {
    expect(valueOf(rowsFor({ ...RECORD, savedMinutes: minutes }), "saved")).toBe(saved);
  });

  it("shows a recorded saving of zero minutes", () => {
    expect(valueOf(rowsFor({ ...RECORD, savedMinutes: 0 }), "saved")).toBe(
      "0 min of waiting for Main",
    );
  });

  it("omits Saved without a saving", () => {
    expect(rowsFor({ ...RECORD, savedMinutes: null }).map((row) => row.key)).toEqual([
      "why",
      "context",
      "firstTurn",
      "next",
    ]);
  });

  it.each([
    { name: "not known", thread: null, next: "Stays on Spare unless you choose." },
    {
      name: "pinned",
      thread: { ...ON_SPARE, mode: { _tag: "pinned", accountKey: SPARE } },
      next: "Stays on Spare while pinned.",
    },
    {
      name: "returning at reset",
      thread: { ...ON_SPARE, mode: { _tag: "returnAtReset", accountKey: MAIN, at: utc(15, 40) } },
      next: "Returns to Main at 15:40.",
    },
    {
      name: "moved again since",
      thread: { ...ON_SPARE, accountKey: MAIN },
      next: "Now on Main.",
    },
  ] satisfies ReadonlyArray<{
    name: string;
    thread: AccountSwitchThreadState | null;
    next: string;
  }>)("says what happens next: $name", ({ thread, next }) => {
    expect(valueOf(rowsFor(RECORD, thread), "next")).toBe(next);
  });
});

describe("accountSwitchRows of a switch a fork inherited", () => {
  it.each(["inherited", "synthetic"] as const)(
    "keeps the recorded facts and leaves out Next when the row is %s",
    (visibility) => {
      const rows = rowsFor(RECORD, ON_SPARE, visibility);
      expect(rows.map((row) => row.key)).toEqual(["why", "context", "firstTurn", "saved"]);
      expect(rows).toEqual(rowsFor(RECORD).filter((row) => row.key !== "next"));
    },
  );
});

const RETURN_TO_MAIN = {
  kind: "returnAtReset",
  label: "Return to Main at 15:40",
  mode: { _tag: "returnAtReset", accountKey: MAIN, at: utc(15, 40) },
} as const;
const PIN_TO_SPARE = {
  kind: "pin",
  label: "Pin to Spare",
  mode: { _tag: "pinned", accountKey: SPARE },
} as const;

describe("accountSwitchActions", () => {
  const actionsFor = (
    thread: AccountSwitchThreadState | null,
    now = utc(15, 15),
    record = RECORD,
  ) => accountSwitchActions({ record, thread, now, labelOf, formatReset: hhmm });

  it.each([
    {
      name: "automatic on Spare before the reset",
      thread: ON_SPARE,
      now: utc(15, 15),
      actions: [RETURN_TO_MAIN, PIN_TO_SPARE],
    },
    {
      name: "a minute before the reset",
      thread: ON_SPARE,
      now: utc(15, 39),
      actions: [RETURN_TO_MAIN, PIN_TO_SPARE],
    },
    { name: "at the reset", thread: ON_SPARE, now: utc(15, 40), actions: [PIN_TO_SPARE] },
    {
      name: "long after the reset",
      thread: ON_SPARE,
      now: utc(16, 15),
      actions: [PIN_TO_SPARE],
    },
    {
      name: "Main outside the thread's pool or not signed in here",
      thread: { ...ON_SPARE, sourceSignedInHere: false },
      now: utc(15, 15),
      actions: [PIN_TO_SPARE],
    },
    {
      name: "pinned to Spare",
      thread: { ...ON_SPARE, mode: { _tag: "pinned", accountKey: SPARE } },
      now: utc(15, 15),
      actions: [],
    },
    {
      name: "pinned to Main while still on Spare",
      thread: { ...ON_SPARE, mode: { _tag: "pinned", accountKey: MAIN } },
      now: utc(15, 15),
      actions: [PIN_TO_SPARE],
    },
    {
      name: "already set to return",
      thread: { ...ON_SPARE, mode: { _tag: "returnAtReset", accountKey: MAIN, at: utc(15, 40) } },
      now: utc(15, 15),
      actions: [PIN_TO_SPARE],
    },
    {
      name: "moved off Spare since",
      thread: { ...ON_SPARE, accountKey: MAIN },
      now: utc(15, 15),
      actions: [PIN_TO_SPARE],
    },
    {
      name: "Spare not signed in on the thread's machine",
      thread: { ...ON_SPARE, destinationSignedInHere: false },
      now: utc(15, 15),
      actions: [RETURN_TO_MAIN],
    },
    { name: "the thread's account not known", thread: null, now: utc(15, 15), actions: [] },
  ] satisfies ReadonlyArray<{
    name: string;
    thread: AccountSwitchThreadState | null;
    now: DateTime.Utc;
    actions: ReadonlyArray<unknown>;
  }>)("$name", ({ thread, now, actions }) => {
    expect(actionsFor(thread, now)).toEqual(actions);
  });

  it("offers no return for a move with no trigger reset", () => {
    expect(
      actionsFor(ON_SPARE, utc(15, 15), { ...RECORD, reason: "pinned", trigger: null }),
    ).toEqual([PIN_TO_SPARE]);
  });
});

describe("accountSwitchThreadState", () => {
  const chip = (overrides: Partial<AccountChip>): AccountChip => ({
    accountKey: SPARE,
    label: "Spare",
    icon: "leaf",
    color: "#4f7ee0",
    poolKey: PERSONAL_POOL,
    poolName: null,
    poolState: "automatic",
    mode: AUTOMATIC,
    announcement: null,
    options: [
      {
        accountKey: MAIN,
        label: "Main",
        icon: "house",
        color: "#9a5bd8",
        leftPercent: 3,
        resetsAt: utc(15, 40),
        limitedUntil: null,
        current: false,
        signedInHere: true,
        leftWindow: "session",
      },
      {
        accountKey: SPARE,
        label: "Spare",
        icon: "leaf",
        color: "#4f7ee0",
        leftPercent: 80,
        resetsAt: utc(18, 10),
        limitedUntil: null,
        current: true,
        signedInHere: false,
        leftWindow: "session",
      },
    ],
    ...overrides,
  });

  it("reads the thread's account, mode and whether the destination is signed in here", () => {
    expect(accountSwitchThreadState(chip({}), RECORD)).toEqual({
      accountKey: SPARE,
      mode: AUTOMATIC,
      destinationSignedInHere: false,
      sourceSignedInHere: true,
    });
    expect(accountSwitchThreadState(null, RECORD)).toBeNull();
  });

  it("treats accounts outside the thread's pool as not signed in here", () => {
    const state = accountSwitchThreadState(chip({ options: [] }), RECORD);
    expect(state?.destinationSignedInHere).toBe(false);
    expect(state?.sourceSignedInHere).toBe(false);
  });
});
