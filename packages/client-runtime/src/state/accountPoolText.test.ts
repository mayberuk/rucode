import { describe, expect, it } from "@effect/vitest";
import type { AccountPoolSnapshot } from "@t3tools/contracts/accountPools";
import type { AccountRunWait } from "@t3tools/contracts/accountSwitching";
import { AccountKey } from "@t3tools/contracts/accounts";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import type { PoolCandidate } from "@t3tools/shared/accountPools";
import * as DateTime from "effect/DateTime";

import type { AccountPoolMachine } from "./accountPools.ts";
import {
  accountStateText,
  candidateState,
  machinePoolText,
  machineStateText,
  noRunForTwoDaysText,
  poolStateText,
  threadWaitText,
  type AccountState,
  type MachinePoolState,
} from "./accountPoolText.ts";

const at = DateTime.makeUnsafe("2026-12-30T09:44:00Z");
const now = DateTime.makeUnsafe("2026-12-27T09:44:00Z");
const words = { time: () => "Wed 9:44 AM" };
const used = { ...words, showUsed: true };

type Limit = NonNullable<PoolCandidate["limit"]>;
const limit = (
  kind: Limit["kind"],
  state: Limit["state"],
  leftPercent = 28,
  backAt: DateTime.Utc | null = state === "open" ? null : at,
) => ({ limit: { kind, state, leftPercent, resetsAt: at }, backAt });
const nothingRead = { limit: null, backAt: null };

// One row per row of the approved table: state, short, long, next.
type Row<S> = readonly [S, string | null, string, readonly string[]];

describe("an account", () => {
  const names = { account: "Acme", machine: "laptop" };
  it.each<Row<AccountState>>([
    [limit("weekly", "open"), "Week: 28% left", "28% of the week left. Resets Wed 9:44 AM.", []],
    [
      limit("session", "open"),
      "5 hours: 28% left",
      "28% of the 5 hours left. Resets Wed 9:44 AM.",
      [],
    ],
    [
      limit("weekly", "kept"),
      "Paused, 28% left",
      "Paused with 28% of the week left. Back Wed 9:44 AM.",
      ["useLast"],
    ],
    [
      limit("weekly", "reached", 0),
      "At weekly limit",
      "Weekly limit reached. Back Wed 9:44 AM.",
      ["wait"],
    ],
    [
      limit("session", "reached", 0),
      "At 5-hour limit",
      "5-hour limit reached. Back Wed 9:44 AM.",
      ["wait"],
    ],
    [limit("monthly", "reached", 0, null), "At monthly limit", "Monthly limit reached.", ["wait"]],
    [
      nothingRead,
      "Usage unknown",
      "Acme's usage has not been read yet. It can still run.",
      ["retry"],
    ],
    [
      { ...limit("weekly", "open"), readAt: at },
      "Week: 28% left",
      "Last read Wed 9:44 AM: 28% of the week left. Resets Wed 9:44 AM.",
      ["retry"],
    ],
    ["limited", "At limit", "Acme is at its limit.", ["wait"]],
    ["loading", "Loading usage…", "Loading Acme's usage.", []],
    ["signedOut", "Not signed in", "Acme is not signed in on laptop.", ["signIn"]],
    ["expiring", "Sign-in ends soon", "Acme's sign-in on laptop ends soon.", ["signIn"]],
    [
      "otherLogin",
      "Different account",
      "laptop is signed in to a different account than Acme.",
      ["signIn"],
    ],
    ["checking", "Checking sign-in…", "Checking Acme's sign-in on laptop.", ["retry"]],
    ["signInUnknown", "Sign-in not checked", "laptop has not said if Acme is signed in.", []],
    ["notAllowedHere", "Not allowed here", "Acme is not allowed on laptop.", ["openAccounts"]],
    ["modelMissing", "Can't use this model", "Acme can't use this model.", ["chooseModel"]],
    [
      "memoryUnavailable",
      "No memory folder",
      "The pool's memory folder could not be used.",
      ["retry"],
    ],
    [
      "kindUnsupported",
      "Can't run threads",
      "RuCode can't run threads on this kind of account.",
      [],
    ],
  ])("%o", (state, short, long, next) => {
    expect(accountStateText(state, names, words)).toMatchObject({ short, long, next });
  });

  it.each([
    [limit("weekly", "open"), "resets Wed 9:44 AM"],
    [{ ...limit("weekly", "open"), readAt: at }, "resets Wed 9:44 AM"],
    [limit("weekly", "kept"), "back Wed 9:44 AM"],
    [limit("weekly", "reached", 0), "back Wed 9:44 AM"],
    [limit("weekly", "reached", 0, null), null],
    ["signedOut" as const, undefined],
  ])("gives a row its time apart from the amount: %o", (state, when) => {
    expect(accountStateText(state, names, words).when).toBe(when);
  });

  it.each([
    [limit("weekly", "open"), "Week: 72% used", "72% of the week used. Resets Wed 9:44 AM."],
    [
      limit("weekly", "kept"),
      "Paused, 72% used",
      "Paused at 72% of the week used. Back Wed 9:44 AM.",
    ],
    [limit("weekly", "reached", 0), "At weekly limit", "Weekly limit reached. Back Wed 9:44 AM."],
  ])("counts what is used when the setting asks for it: %o", (state, short, long) => {
    expect(accountStateText(state, names, used)).toMatchObject({ short, long });
  });

  it("names the block before the limit, and loading only without a reading", () => {
    const row = limit("weekly", "open");
    expect(candidateState({ ...row, block: "signedOut" })).toBe("signedOut");
    expect(candidateState({ ...row, block: null }, { loading: true })).toMatchObject(row);
    expect(candidateState({ ...nothingRead, block: null }, { loading: true })).toBe("loading");
  });
});

describe("a machine", () => {
  const inState = (state: AccountPoolSnapshot["state"]) =>
    ({ state, book: emptyPoolBook(), conversion: null }) as AccountPoolSnapshot;
  it.each<Row<AccountPoolMachine["snapshot"]>>([
    ["offline", "Offline", "laptop is offline. This is what it last reported.", []],
    ["loading", "Loading…", "Loading laptop's pools.", []],
    ["failed", "Could not load", "Could not load laptop's pools.", ["retry"]],
    [
      "olderVersion",
      "Needs an update",
      "RuCode on laptop needs an update before its accounts can be in pools.",
      ["openEnvironments"],
    ],
    [
      "incompatible",
      "Needs an update",
      "RuCode on laptop needs an update before its accounts can be in pools.",
      ["openEnvironments"],
    ],
    [inState("converting"), "Moving into pools…", "laptop's accounts are moving into pools.", []],
    [inState("readOnly"), "View only", "laptop's pools can't be changed now.", []],
    [
      inState("undone"),
      "Not in pools",
      "Accounts on laptop are not in pools. Here you can only sign them out.",
      ["moveIntoPools"],
    ],
    [
      inState("notConverted"),
      "Not in pools",
      "Accounts on laptop have not moved into pools yet.",
      ["restart"],
    ],
  ])("%o", (snapshot, short, long, next) => {
    expect(machineStateText({ snapshot }, "laptop")).toEqual({ short, long, next });
  });

  it("has nothing to say when its pools can be used", () => {
    expect(machineStateText({ snapshot: inState("ready") }, "laptop")).toBeNull();
  });

  it.each<Row<MachinePoolState>>([
    [
      { _tag: "runs", pool: "Personal", account: "Max" },
      "Personal",
      "New Claude threads on laptop start on Max, in Personal.",
      ["choosePool"],
    ],
    [
      { _tag: "stuck", pool: "Personal" },
      "No account can run",
      "No account in Personal can run on laptop now.",
      ["openPool"],
    ],
    [
      { _tag: "noPool" },
      "No pool chosen",
      "Choose the pool new Claude threads on laptop use.",
      ["choosePool"],
    ],
    [
      { _tag: "unknown" },
      "Pool not known",
      "laptop has not said which pool new Claude threads use.",
      [],
    ],
  ])("%o", (state, short, long, next) => {
    const names = { machine: "laptop", provider: "Claude" };
    expect(machinePoolText(state, names)).toEqual({ short, long, next });
  });
});

describe("a pool", () => {
  const row = (
    name: string,
    block: PoolCandidate["block"],
    reading: Pick<PoolCandidate, "limit" | "backAt">,
    order: Partial<PoolCandidate> = {},
  ): PoolCandidate => ({
    accountKey: AccountKey.make(name),
    owner: "personal",
    instanceId: null,
    backup: false,
    order: 0,
    keep: { _tag: "percent", left: 2 },
    leftPercent: reading.limit?.leftPercent ?? null,
    resetsAt: reading.limit?.resetsAt ?? null,
    headroom: null,
    verified: true,
    block,
    ...reading,
    ...order,
  });
  const open = row("Max", null, limit("weekly", "open"));
  const kept = row("Max", "keepReached", limit("weekly", "kept"));
  const reached = row("Acme", "limited", limit("weekly", "reached", 0, null));
  const unread = row("Max", null, nothingRead);
  const out = row("Max", "signedOut", nothingRead);
  const names = {
    pool: "Personal",
    machine: "laptop",
    accountName: (key: AccountKey) => key,
  };
  it.each<Row<ReadonlyArray<typeof open>>>([
    [[reached, open], null, "Runs on Max now.", []],
    [
      [kept],
      "Paused",
      "Every account in Personal is paused. Max is back Wed 9:44 AM.",
      ["useLast"],
    ],
    [
      [{ ...reached, backAt: at }],
      "At limit",
      "Every account in Personal is at its limit. Acme is back Wed 9:44 AM.",
      ["wait"],
    ],
    [
      [reached, kept],
      "Paused or at limit",
      "Every account in Personal is paused or at its limit. Max is back Wed 9:44 AM.",
      ["useLast"],
    ],
    [[out], "Not signed in", "No account in Personal is signed in on laptop.", ["signIn"]],
    [[], "No accounts", "This pool has no accounts yet.", ["addAccount"]],
    [
      [unread],
      "Usage unknown",
      "Personal's usage has not been read yet. It can still run.",
      ["retry"],
    ],
  ])("%o", (rows, short, long, next) => {
    expect(poolStateText(rows, names, words)).toEqual({ short, long, next });
  });

  it("names the account the planner picks, whatever order the rows come in", () => {
    const later = DateTime.add(at, { days: 2 });
    const second = row("Acme", null, limit("weekly", "open"), { resetsAt: later });
    const backup = row("Spare", null, limit("weekly", "open"), { backup: true });
    expect(poolStateText([backup, second, open], names, words).long).toBe("Runs on Max now.");
    expect(poolStateText([backup, second], names, words).long).toBe("Runs on Acme now.");
  });

  it.each([
    [{ ...reached, backAt: at }, "Acme", "wait"],
    [kept, "Max", "useLast"],
  ] as const)("does not call a signed-out account used up (%#)", (used, name, next) => {
    const other = row("Spare", "signedOut", nothingRead);
    const state = poolStateText([used, other], names, words);
    expect(state).toEqual({
      short: "No account can run",
      long: `No account in Personal can run on laptop now. ${name} is back Wed 9:44 AM.`,
      next: [next],
    });
    expect(poolStateText([used, other], { ...names, machine: null }, words).long).toBe(
      `No account in Personal can run now. ${name} is back Wed 9:44 AM.`,
    );
  });

  it("names the account a waiting thread waits for when two are back at once", () => {
    const rows = [kept, { ...reached, backAt: at }];
    expect(poolStateText(rows, names, words).long).toBe(
      "Every account in Personal is paused or at its limit. Acme is back Wed 9:44 AM.",
    );
  });

  it("loads, and says when nothing runs for two days", () => {
    expect(poolStateText([unread], { ...names, loading: true }, words)).toEqual({
      short: "Loading usage…",
      long: "Loading Personal's usage.",
      next: [],
    });
    expect(noRunForTwoDaysText()).toEqual({
      short: "No account can run",
      long: "No account here can run in the next two days.",
      next: [],
    });
  });
});

describe("a waiting thread", () => {
  const names = { account: "Acme", pool: "Personal", machine: "laptop", now };
  const wait = (reason: AccountRunWait["reason"], until: DateTime.Utc | null = null) => ({
    reason,
    until,
    canSpendKept: false,
  });
  it.each<Row<AccountRunWait["reason"]>>([
    [
      "limit",
      "Waits for usage",
      "Every account in Personal is at its limit. Sends when Acme is back.",
      ["chooseAccount"],
    ],
    ["pinnedLimit", "Waits for usage", "Acme is at its limit. Sends when Acme is back.", ["unpin"]],
    [
      "signedOut",
      "Sign-in needed",
      "No account in Personal is signed in on laptop. Sends after you sign in.",
      ["signIn"],
    ],
    [
      "pinnedSignedOut",
      "Pinned can't run",
      "Acme is not signed in on laptop.",
      ["signIn", "unpin"],
    ],
    [
      "emptyPool",
      "No account",
      "This pool has no accounts yet. Sends by itself once the pool has an account.",
      ["addAccount"],
    ],
    ["removedFromPool", "Not in this pool", "Acme is not in Personal.", ["chooseAccount"]],
    [
      "otherLogin",
      "Different account",
      "laptop is signed in to a different account than Acme.",
      ["signIn"],
    ],
    ["checking", "Checking sign-in…", "Checking Acme's sign-in on laptop.", ["retry"]],
    ["notAllowedHere", "Not allowed here", "Acme is not allowed on laptop.", ["openAccounts"]],
    [
      "kindUnsupported",
      "Can't run threads",
      "RuCode can't run threads on this kind of account.",
      [],
    ],
    [
      "modelMissing",
      "Can't use this model",
      "No account in Personal can use this model.",
      ["chooseModel"],
    ],
    [
      "memoryUnavailable",
      "No memory folder",
      "The pool's memory folder could not be used.",
      ["retry"],
    ],
    ["backgroundWork", "Finishing work", "Sends by itself when the background work ends.", []],
    [
      "crossingNeedsYes",
      "Needs your OK",
      "This thread needs your OK before it can use Acme.",
      ["chooseAccount"],
    ],
    ["spending", "Spending not allowed", "This turn is waiting for spending to be allowed.", []],
  ])("%s", (reason, short, long, next) => {
    expect(threadWaitText(wait(reason), names, words)).toMatchObject({ short, long, next });
  });

  it("says when it sends, from the state it is given", () => {
    const state = "Every account in Personal is paused. Acme is back Wed 9:44 AM.";
    expect(threadWaitText(wait("limit", at), { ...names, state }, words)).toMatchObject({
      short: "Waits until Wed 9:44 AM",
      long: `${state} Sends when Acme is back, Wed 9:44 AM.`,
    });
    expect(threadWaitText(wait("limit", now), names, words).short).toBe("Waits for usage");
  });

  it("offers to unpin when the pinned account is what cannot run", () => {
    const pinned = { ...names, pinned: true };
    expect(threadWaitText(wait("removedFromPool"), pinned, words)).toMatchObject({
      short: "Pinned can't run",
      long: "Acme is not in Personal.",
      next: ["unpin"],
    });
    expect(threadWaitText(wait("modelMissing"), pinned, words).long).toBe(
      "Acme can't use this model.",
    );
  });

  it("names the pool when no single account is to blame", () => {
    const nobody = { ...names, account: null };
    expect(threadWaitText(wait("notAllowedHere"), nobody, words).long).toBe(
      "No account in Personal can run on laptop now.",
    );
    expect(threadWaitText(wait("otherLogin"), nobody, words).long).toBe(
      "No account in Personal is signed in on laptop.",
    );
  });
});
