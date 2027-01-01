import type {
  AccountKeepAmount,
  AccountPoolBook,
  PoolBookAccount,
  PoolBookMembership,
  PoolBookPool,
} from "@t3tools/contracts/accountPools";
import type {
  AccountRunWait,
  AccountSwitchCause,
  ThreadAccountChoice,
} from "@t3tools/contracts/accountSwitching";
import { AccountKey, AccountPoolKey, type AccountSignIn } from "@t3tools/contracts/accounts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ConfirmedLimit,
  UsageAccountReading,
  UsageWindowForecast,
} from "@t3tools/contracts/usageLedger";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  choosePoolAccount,
  crossesOwner,
  crossingAccepted,
  forecastPoolRuns,
  orderPool,
  planPoolTurn,
  poolCandidates,
  resolveThreadPool,
  type PoolTurnInput,
  type PoolTurnPlan,
} from "@t3tools/shared/accountPools";

const now = DateTime.makeUnsafe("2026-12-24T12:00:00Z");
const hours = (count: number) => DateTime.add(now, { milliseconds: Math.round(count * 3_600_000) });
const minutesAgo = (count: number) => hours(-count / 60);

const devbox = EnvironmentId.make("devbox");
const laptop = EnvironmentId.make("laptop");
const home = AccountPoolKey.make("home");
const second = AccountPoolKey.make("second");
const office = AccountPoolKey.make("office");
const codexPool = AccountPoolKey.make("codex-pool");
const unknownPool = AccountPoolKey.make("unknown");
const a = AccountKey.make("a");
const b = AccountKey.make("b");
const c = AccountKey.make("c");
const work = AccountKey.make("work");
const instance = (key: string) => ProviderInstanceId.make(`on-${key}`);
const fable = "claude-fable-5-2";
const opus = "claude-opus-5-6";

const stamp = { at: 5, by: devbox };
const percent = (left: number): AccountKeepAmount => ({ _tag: "percent", left });

const account = (key: AccountKey, extra: Partial<PoolBookAccount> = {}): PoolBookAccount => ({
  key,
  provider: "claudeAgent",
  kind: "plan",
  owner: key === work ? "org:acme" : "personal",
  existence: { removed: false, stamp },
  settings: { name: null, icon: "leaf", color: "#9a5bd8", stamp },
  ...extra,
});

function pool(
  id: AccountPoolKey,
  extra: Partial<PoolBookPool["settings"]> & {
    readonly provider?: "codex";
    readonly replacedBy?: AccountPoolKey | null;
  } = {},
): PoolBookPool {
  const { provider = "claudeAgent", replacedBy, ...settings } = extra;
  return {
    id,
    provider,
    existence: { removed: replacedBy !== undefined, replacedBy: replacedBy ?? null, stamp },
    settings: {
      name: null,
      owner: "personal",
      switchAutomatically: true,
      keep: percent(2),
      stamp,
      ...settings,
    },
  };
}

function member(
  accountKey: AccountKey,
  extra: Partial<PoolBookMembership["settings"]> & {
    readonly poolId?: AccountPoolKey;
    readonly removedAt?: number;
    readonly accepted?: boolean;
  } = {},
): PoolBookMembership {
  const { poolId = home, removedAt, accepted, ...settings } = extra;
  return {
    poolId,
    accountKey,
    existence: {
      removed: removedAt !== undefined,
      crossingAcceptedAt: accepted ? 5 : null,
      stamp: { ...stamp, at: removedAt ?? 5 },
    },
    settings: { backup: false, order: 0, keep: null, stamp, ...settings },
  };
}

const bookOf = (extra: Partial<AccountPoolBook> = {}): AccountPoolBook => ({
  version: 1,
  accounts: [account(a), account(b), account(c), account(work)],
  pools: [pool(home), pool(office, { owner: "org:acme" })],
  memberships: [member(a), member(b), member(c, { backup: true })],
  machineDefaults: [],
  instances: [],
  ...extra,
});

function window(
  windowId: string,
  left: number,
  resetsAt: DateTime.Utc | null,
  extra: Partial<UsageWindowForecast> = {},
): UsageWindowForecast {
  const session = windowId === "five_hour" || windowId === "primary";
  return {
    windowId,
    kind: session ? "session" : "weekly",
    label: windowId,
    usedPercent: 100 - left,
    resetsAt,
    windowDurationMins: session ? 300 : 10_080,
    observedAt: minutesAgo(1),
    stale: false,
    pointsPerHour: null,
    pace: null,
    runsOutAt: null,
    unusedAtResetPercent: null,
    ...extra,
  };
}
const session = (left: number, reset = 2, extra?: Partial<UsageWindowForecast>) =>
  window("five_hour", left, hours(reset), extra);
const weekly = (left: number, reset: number, extra?: Partial<UsageWindowForecast>) =>
  window("seven_day", left, hours(reset), extra);

const reading = (
  accountKey: AccountKey,
  windows: ReadonlyArray<UsageWindowForecast>,
  limits: ReadonlyArray<Partial<ConfirmedLimit>> = [],
): UsageAccountReading => ({
  accountKey,
  providerInstanceIds: [instance(accountKey)],
  windows,
  confirmedLimits: limits.map((limit) => ({
    accountKey,
    windowId: null,
    modelIds: null,
    until: hours(3),
    confirmedAt: minutesAgo(5),
    ...limit,
  })),
  limitedUntil: null,
  activeSessions: 0,
  lastReadingAt: minutesAgo(1),
});

const signIn = (accountKey: AccountKey, extra: Partial<AccountSignIn> = {}): AccountSignIn => ({
  instanceId: instance(accountKey),
  accountKey,
  origin: "addAccount",
  status: "signedIn",
  mismatchKind: null,
  observedAccountKey: accountKey,
  loginExpiresAt: null,
  boundaryOverride: false,
  eligibleForAutomatic: true,
  checkedAt: minutesAgo(1),
  ...extra,
});

// Resets: a in 20 hours, b in 60, c (Backup) in 10.
const healthy = {
  [a]: reading(a, [session(80), weekly(50, 20)]),
  [b]: reading(b, [session(80), weekly(90, 60)]),
  [c]: reading(c, [session(80), weekly(90, 10)]),
  [work]: reading(work, [session(80), weekly(90, 5)]),
};
const readingsWith = (...changed: ReadonlyArray<UsageAccountReading>) =>
  Object.values({
    ...healthy,
    ...Object.fromEntries(changed.map((entry) => [entry.accountKey, entry])),
  });
const signInsWith = (...changed: ReadonlyArray<AccountSignIn>) => [
  ...changed,
  ...[a, b, c, work]
    .filter((key) => !changed.some((entry) => entry.accountKey === key))
    .map((key) => signIn(key)),
];

const facts = {
  book: bookOf(),
  model: opus,
  signIns: signInsWith(),
  readings: readingsWith(),
  turnedOff: new Set<ProviderInstanceId>(),
  withoutModel: new Set<ProviderInstanceId>(),
  withoutMemory: new Set<AccountKey>(),
  now,
};

const orderOf = (input: Partial<typeof facts>) =>
  orderPool(poolCandidates({ ...facts, ...input, poolId: home })).map((entry) => entry.accountKey);
const candidateOf = (accountKey: AccountKey, input: Partial<typeof facts>) =>
  poolCandidates({ ...facts, ...input, poolId: home }).find(
    (entry) => entry.accountKey === accountKey,
  );

const turn: PoolTurnInput = {
  ...facts,
  environmentId: devbox,
  provider: "claudeAgent",
  thread: { accountPool: { poolId: home, from: "thread" } },
  parentPoolId: null,
  projectPoolId: null,
  currentAccountKey: a,
  lastRunEndedAt: minutesAgo(5),
  backgroundWork: false,
  midTurnLimit: null,
  choiceMadeAt: null,
};
const choosing = (
  accountChoice: ThreadAccountChoice,
  extra: Partial<PoolTurnInput["thread"]> = {},
) => ({ thread: { ...turn.thread, accountChoice, ...extra } });
const picked = (accountKey: AccountKey) => choosing({ _tag: "picked", accountKey });
const pinned = (accountKey: AccountKey) => choosing({ _tag: "pinned", accountKey });

/** The plan with the destination cut down to its account. */
const brief = (plan: PoolTurnPlan) =>
  plan._tag === "move" ? { ...plan, to: plan.to.accountKey } : plan;
const planned = (input: Partial<PoolTurnInput>) => brief(planPoolTurn({ ...turn, ...input }));

const stay = { _tag: "stay" };
const moves = (to: AccountKey, cause: AccountSwitchCause | null) => ({ _tag: "move", to, cause });
const waits = (
  reason: AccountRunWait["reason"],
  accountKey: AccountKey | null = null,
  until: DateTime.Utc | null = null,
  canSpendKept = false,
) => ({ _tag: "wait", wait: { reason, accountKey, until, canSpendKept } });
const ends = <T extends object>(plan: T) => ({ ...plan, endsChoice: true });

const low = (key: AccountKey, left: number, reset: number) =>
  reading(key, [session(80), weekly(left, reset)]);
const out = (key: AccountKey, reset: number) => low(key, 0, reset);
const signedOut = (key: AccountKey) => signIn(key, { status: "signedOut" });

describe("orderPool", () => {
  it.each([
    ["soonest weekly reset first, Backup last whatever it resets", {}, [a, b, c]],
    [
      "the model's own weekly window decides over the account's",
      {
        model: fable,
        readings: readingsWith(
          reading(a, [weekly(50, 20), window("seven_day_fable", 50, hours(60))]),
          reading(b, [weekly(50, 40), window("seven_day_fable", 50, hours(30))]),
        ),
      },
      [b, a, c],
    ],
    [
      "the account's week decides while the model's own has not started",
      {
        model: fable,
        readings: readingsWith(reading(a, [window("seven_day_fable", 100, null), weekly(50, 20)])),
      },
      [a, b, c],
    ],
    [
      "another model's weekly window does not count",
      {
        readings: readingsWith(
          reading(b, [weekly(50, 40), window("seven_day_fable", 50, hours(1))]),
        ),
      },
      [a, b, c],
    ],
    [
      "an account whose week has not started goes last, however much it has left",
      { readings: readingsWith(reading(a, [window("seven_day", 100, null)])) },
      [b, a, c],
    ],
    [
      "a week that ended since the reading has not started again",
      { readings: readingsWith(reading(a, [weekly(1, -1)])) },
      [b, a, c],
    ],
    [
      "an unknown reset goes last from any position",
      { readings: readingsWith(reading(b, [window("seven_day", 100, null)])) },
      [a, b, c],
    ],
    [
      "an account without a reading goes last",
      { readings: readingsWith().filter((entry) => entry.accountKey !== a) },
      [b, a, c],
    ],
    [
      "equal resets put more left first, ignoring sub-second differences between readings",
      { readings: readingsWith(low(a, 50, 40), low(b, 60, 40 + 0.2 / 3600)) },
      [b, a, c],
    ],
    [
      "equal resets put a recent reading before one that claims more left",
      {
        readings: readingsWith(
          reading(a, [weekly(90, 40, { observedAt: minutesAgo(16) })]),
          low(b, 60, 40),
        ),
      },
      [b, a, c],
    ],
    [
      "a reading of exactly 15 minutes is still recent",
      {
        readings: readingsWith(
          reading(a, [weekly(90, 40, { observedAt: minutesAgo(15) })]),
          low(b, 60, 40),
        ),
      },
      [a, b, c],
    ],
    [
      "an old reading keeps its place by reset",
      { readings: readingsWith(reading(a, [weekly(50, 20, { observedAt: minutesAgo(600) })])) },
      [a, b, c],
    ],
    [
      "Backup follows the person's order, not the reset",
      {
        book: bookOf({
          memberships: [
            member(b, { backup: true, order: 1 }),
            member(c, { backup: true, order: 0 }),
            member(a),
          ],
        }),
      },
      [a, c, b],
    ],
    [
      "weeks ending within a day of the soonest count as the same, so most left goes first",
      { readings: readingsWith(low(a, 40, 20), low(b, 90, 44)) },
      [b, a, c],
    ],
    [
      "a week ending more than a day later waits its turn, however much it has left",
      { readings: readingsWith(low(a, 40, 20), low(b, 90, 45)) },
      [a, b, c],
    ],
    [
      "another owner's account never moves up for having more left",
      {
        book: bookOf({ memberships: [member(a), member(work, { accepted: true })] }),
        readings: readingsWith(low(a, 40, 20), low(work, 90, 40)),
      },
      [a, work],
    ],
    [
      "a limited account does not decide where the day starts",
      {
        readings: readingsWith(out(a, 1), low(b, 15, 20), low(c, 90, 30)),
        book: bookOf({ memberships: [member(a), member(b), member(c)] }),
      },
      [a, c, b],
    ],
    [
      "full ties go by key",
      {
        book: bookOf({ memberships: [member(b), member(c), member(a)] }),
        readings: [low(b, 50, 9), low(c, 50, 9), low(a, 50, 9)],
      },
      [a, b, c],
    ],
  ])("%s", (_name, input, expected) => {
    expect(orderOf(input)).toStrictEqual(expected);
  });
});

describe("poolCandidates", () => {
  const twoWindows = (fiveHour: number, week: number) => ({
    readings: readingsWith(reading(a, [session(fiveHour), weekly(week, 20)])),
  });
  const limitedBy = (limit: Partial<ConfirmedLimit>, model = opus) => ({
    model,
    readings: readingsWith(reading(a, [session(80), weekly(50, 20)], [limit])),
  });
  const kept = (own: AccountKeepAmount | null, left: number) => ({
    book: bookOf({
      pools: [pool(home, { keep: percent(10) })],
      memberships: [member(a, { keep: own })],
    }),
    ...twoWindows(80, left),
  });
  it.each([
    ["nothing in the way", {}, null, null],
    ["just above the keep amount in both windows", twoWindows(2.5, 2.5), null, null],
    ["at the keep amount for 5 hours", twoWindows(2, 50), "keepReached", hours(2)],
    ["at the keep amount for the week", twoWindows(80, 2), "keepReached", hours(20)],
    ["at both, it is back after the later reset", twoWindows(1, 1), "keepReached", hours(20)],
    ["nothing left is a limit", twoWindows(0, 50), "limited", hours(2)],
    ["the pool's keep amount applies", kept(null, 10), "keepReached", hours(20)],
    ["the membership's keep amount wins when lower", kept(percent(5), 6), null, null],
    [
      "the membership's keep amount wins when higher",
      kept(percent(30), 30),
      "keepReached",
      hours(20),
    ],
    [
      "an old reading still says what is used up",
      { readings: readingsWith(reading(a, [weekly(1, 20, { observedAt: minutesAgo(600) })])) },
      "keepReached",
      hours(20),
    ],
    [
      "a window that reset since the reading is full again",
      { readings: readingsWith(reading(a, [session(0, 0), weekly(50, 20)])) },
      null,
      null,
    ],
    ["a missing reading blocks nothing", { readings: [] }, null, null],
    [
      "a limit without a known reset has no return time",
      { readings: readingsWith(reading(a, [session(0), window("seven_day", 0, null)])) },
      "limited",
      null,
    ],
    [
      "this model's weekly limit",
      {
        model: fable,
        readings: readingsWith(
          reading(a, [weekly(50, 20), window("seven_day_fable", 0, hours(30))]),
        ),
      },
      "limited",
      hours(30),
    ],
    [
      "another model's weekly limit",
      {
        readings: readingsWith(
          reading(a, [weekly(50, 20), window("seven_day_fable", 0, hours(30))]),
        ),
      },
      null,
      null,
    ],
    ["a confirmed limit beside a healthy reading", limitedBy({}), "limited", hours(3)],
    ["a confirmed limit ends at its time", limitedBy({ until: now }), null, null],
    [
      "a confirmed limit of the thread's model",
      limitedBy({ modelIds: [fable] }, `${fable}[1m]`),
      "limited",
      hours(3),
    ],
    ["of its model family", limitedBy({ modelIds: ["fable"] }, fable), "limited", hours(3)],
    [
      "of the weekly window its model has",
      limitedBy({ windowId: "seven_day_fable", modelIds: ["Fable 5.2"] }, fable),
      "limited",
      hours(3),
    ],
    ["of another model", limitedBy({ modelIds: ["fable"] }), null, null],
    [
      "of a model whose id only starts the same",
      limitedBy({ modelIds: ["claude-opus-5"] }),
      null,
      null,
    ],
    ["no sign-in here", { signIns: [signIn(b)] }, "signedOut", null],
    ["signed out", { signIns: [signedOut(a)] }, "signedOut", null],
    ["an expired login", { signIns: [signIn(a, { status: "expired" })] }, "signedOut", null],
    ["a login that expires soon", { signIns: [signIn(a, { status: "expiring" })] }, null, null],
    ["another login", { signIns: [signIn(a, { status: "mismatch" })] }, "otherLogin", null],
    [
      "an unchecked login",
      { signIns: [signIn(a, { status: "unknown", eligibleForAutomatic: false })] },
      "checking",
      null,
    ],
    ["turned off for the project", { turnedOff: new Set([instance(a)]) }, "notAllowedHere", null],
    [
      "not allowed on the machine",
      { signIns: [signIn(a, { eligibleForAutomatic: false })] },
      "notAllowedHere",
      null,
    ],
    ["without the model", { withoutModel: new Set([instance(a)]) }, "modelMissing", null],
    ["without a memory folder", { withoutMemory: new Set([a]) }, "memoryUnavailable", null],
    [
      "API credit",
      { book: bookOf({ accounts: [account(a, { kind: "apiCredit" })] }) },
      "kindUnsupported",
      null,
    ],
    [
      "a lasting block hides the limit, whose end would not help",
      { ...twoWindows(80, 0), signIns: [signedOut(a)] },
      "signedOut",
      null,
    ],
    [
      "a limit shows although the login is unchecked",
      {
        ...twoWindows(80, 0),
        signIns: [signIn(a, { status: "unknown", eligibleForAutomatic: false })],
      },
      "limited",
      hours(20),
    ],
    [
      "the first of two memberships, its own and one from a deleted pool",
      {
        ...twoWindows(80, 10),
        book: bookOf({
          pools: [pool(home), pool(second, { replacedBy: home })],
          memberships: [
            member(a, { keep: percent(30) }),
            member(a, { poolId: second, keep: percent(0) }),
          ],
        }),
      },
      "keepReached",
      hours(20),
    ],
    [
      "an account handed over to another owner by a deleted pool",
      {
        book: bookOf({
          pools: [pool(home, { owner: "org:acme" }), pool(second, { replacedBy: home })],
          memberships: [member(a, { poolId: second })],
        }),
      },
      "notAllowedHere",
      null,
    ],
    [
      "another owner's account agreed to in a pool whose replacement has a third owner",
      {
        book: bookOf({
          pools: [
            pool(home, { owner: "org:other" }),
            pool(second, { owner: "org:acme", replacedBy: home }),
          ],
          memberships: [member(a, { poolId: second, accepted: true })],
        }),
      },
      "notAllowedHere",
      null,
    ],
    [
      "another owner's account agreed to in a pool replaced by one of the same owner",
      {
        book: bookOf({
          pools: [
            pool(home, { owner: "org:acme" }),
            pool(second, { owner: "org:acme", replacedBy: home }),
          ],
          memberships: [member(a, { poolId: second, accepted: true })],
        }),
      },
      null,
      null,
    ],
    [
      "another owner's account nobody agreed to, in a deleted pool",
      {
        book: bookOf({
          accounts: [account(a, { owner: "org:acme" })],
          pools: [pool(home), pool(second, { replacedBy: home })],
          memberships: [member(a, { poolId: second })],
        }),
      },
      "notAllowedHere",
      null,
    ],
    [
      "another owner's account that nobody agreed to",
      { book: bookOf({ accounts: [account(a, { owner: "org:acme" })] }) },
      "notAllowedHere",
      null,
    ],
    [
      "another owner's account that was agreed to",
      {
        book: bookOf({
          accounts: [account(a, { owner: "org:acme" })],
          memberships: [member(a, { accepted: true })],
        }),
      },
      null,
      null,
    ],
  ])("%s", (_name, input, block, backAt) => {
    expect(candidateOf(a, input)).toMatchObject({ block, backAt });
  });

  it("describes a member in full, on the first of its sign-ins that can run", () => {
    const spare = ProviderInstanceId.make("spare");
    expect(
      candidateOf(a, {
        book: bookOf({
          memberships: [member(a, { backup: true, order: 3, keep: percent(7) })],
        }),
        signIns: [signedOut(a), signIn(a, { instanceId: spare })],
      }),
    ).toStrictEqual({
      accountKey: a,
      owner: "personal",
      instanceId: spare,
      backup: true,
      order: 3,
      keep: percent(7),
      block: null,
      leftPercent: 50,
      resetsAt: hours(20),
      backAt: null,
      limit: { kind: "weekly", leftPercent: 50, resetsAt: hours(20), state: "open" },
      headroom: 43,
      verified: true,
    });
  });

  it.each([
    [
      "the tighter window while both are open",
      [session(30), weekly(50, 20)],
      [],
      "session",
      "open",
    ],
    [
      "the 5 hours when they alone are used up",
      [session(0), weekly(50, 20)],
      [],
      "session",
      "reached",
    ],
    [
      "the later return of two used up windows",
      [session(0), weekly(0, 20)],
      [],
      "weekly",
      "reached",
    ],
    [
      "the kept week that outlasts used up hours",
      [session(0), weekly(28, 20)],
      [],
      "weekly",
      "kept",
    ],
    [
      "a refused window whatever its reading says",
      [session(40), weekly(50, 20)],
      [{ windowId: "five_hour" }],
      "session",
      "reached",
    ],
    ["no window when the refusal names none", [weekly(50, 20)], [{}], null, "reached"],
  ] as const)("names %s", (_name, windows, limits, kind, state) => {
    const book = bookOf({ memberships: [member(a, { keep: percent(29) })] });
    expect(
      candidateOf(a, { book, readings: readingsWith(reading(a, windows, limits)) })?.limit,
    ).toMatchObject({ kind, state });
  });

  it("names no limit without a reading", () => {
    expect(candidateOf(a, { readings: [] })?.limit).toBeNull();
  });

  it("counts members of a deleted pool in its replacement, and drops removed ones", () => {
    const book = bookOf({
      accounts: [account(a), account(b, { existence: { removed: true, stamp } }), account(c)],
      pools: [pool(home), pool(second, { replacedBy: home })],
      memberships: [member(a, { removedAt: 9 }), member(b), member(c, { poolId: second })],
    });
    expect(orderOf({ book })).toStrictEqual([c]);
  });

  it("applies its own settings over a deleted pool's, whichever row comes first", () => {
    const rows = [
      member(a, { backup: true, keep: percent(30) }),
      member(a, { poolId: second, keep: percent(0) }),
    ];
    for (const memberships of [rows, rows.toReversed()]) {
      const book = bookOf({ pools: [pool(home), pool(second, { replacedBy: home })], memberships });
      expect(candidateOf(a, { book })).toMatchObject({ backup: true, keep: percent(30) });
    }
  });

  it("keeps API credit in Backup even when it is saved above it", () => {
    const book = bookOf({ accounts: [account(a, { kind: "apiCredit" })] });
    expect(candidateOf(a, { book })?.backup).toBe(true);
  });
});

describe("choosePoolAccount", () => {
  it.each([
    ["the first that can run", {}, a],
    ["the next above Backup when the first cannot", { readings: readingsWith(out(a, 20)) }, b],
    ["Backup only when nothing above can", { readings: readingsWith(out(a, 20), out(b, 40)) }, c],
    ["nobody", { signIns: [] }, undefined],
  ])("%s", (_name, input, expected) => {
    const chosen = choosePoolAccount(poolCandidates({ ...facts, ...input, poolId: home }));
    expect(chosen?.accountKey).toBe(expected);
  });
});

describe("planPoolTurn on Automatic", () => {
  const off = bookOf({ pools: [pool(home, { switchAutomatically: false })] });
  const idle = (minutes: number) => ({
    currentAccountKey: b,
    lastRunEndedAt: minutesAgo(minutes),
  });
  const midTurn = (alreadyMoved: boolean, until: DateTime.Utc | null = hours(4)) => ({
    midTurnLimit: { alreadyMoved, until },
  });
  const unchecked = signIn(a, { status: "unknown", eligibleForAutomatic: false });
  it.each<[string, Partial<PoolTurnInput>, object]>([
    ["starts on the best account", { currentAccountKey: null }, moves(a, null)],
    ["stays although another resets sooner", { currentAccountKey: b }, stay],
    [
      "leaves at the keep amount",
      { readings: readingsWith(low(a, 2, 20)) },
      moves(b, "keepReached"),
    ],
    ["leaves at a limit", { readings: readingsWith(out(a, 20)) }, moves(b, "limited")],
    ["leaves a lost sign-in", { signIns: signInsWith(signedOut(a)) }, moves(b, "signInLost")],
    [
      "leaves another login",
      { signIns: signInsWith(signIn(a, { status: "mismatch" })) },
      moves(b, "signInLost"),
    ],
    ["stays while its sign-in is unchecked", { signIns: signInsWith(unchecked) }, stay],
    [
      "never starts on an unchecked sign-in",
      { currentAccountKey: null, signIns: [unchecked] },
      waits("checking"),
    ],
    [
      "leaves without the model",
      { withoutModel: new Set([instance(a)]) },
      moves(b, "modelMissing"),
    ],
    ["leaves when turned off", { turnedOff: new Set([instance(a)]) }, moves(b, "notAllowedHere")],
    ["leaves without memory", { withoutMemory: new Set([a]) }, moves(b, "memoryUnavailable")],
    [
      "leaves an account removed from the pool",
      { book: bookOf({ memberships: [member(a, { removedAt: 9 }), member(b)] }) },
      moves(b, "removedFromPool"),
    ],
    [
      "leaves an account of the earlier pool",
      { book: bookOf({ memberships: [member(b)] }) },
      moves(b, "poolChanged"),
    ],
    ["leaves Backup once one above can run", { currentAccountKey: c }, moves(a, "leftBackup")],
    [
      "stays on Backup while nothing above can run",
      { currentAccountKey: c, readings: readingsWith(out(a, 20), out(b, 40)) },
      stay,
    ],
    ["keeps a Claude cache of exactly 60 minutes", idle(60), stay],
    ["chooses again after more than 60 minutes", idle(61), moves(a, "cacheExpired")],
    ["stays after a pause when already on the best", { lastRunEndedAt: minutesAgo(600) }, stay],
    [
      "stays after a pause while its sign-in is unchecked",
      { ...idle(61), signIns: signInsWith({ ...unchecked, accountKey: b }) },
      stay,
    ],
    ["stays through a pause before any run ended", { ...idle(61), lastRunEndedAt: null }, stay],
    ["moves once when limited in a turn", midTurn(false), moves(b, "limitedMidTurn")],
    ["waits when that move was limited too", midTurn(true), waits("limit", a, hours(4))],
    ["goes on once that limit has ended", midTurn(true, now), stay],
    [
      "waits for the later end when the reading knows a longer limit",
      { ...midTurn(true), readings: readingsWith(out(a, 20)) },
      waits("limit", a, hours(20)),
    ],
    ["waits without a time when the limit gave none", midTurn(true, null), waits("limit", a)],
    ["background work holds it on Backup", { currentAccountKey: c, backgroundWork: true }, stay],
    ["background work holds it after a pause", { ...idle(61), backgroundWork: true }, stay],
    [
      "background work may use what is kept",
      { backgroundWork: true, readings: readingsWith(low(a, 1, 20)) },
      stay,
    ],
    [
      "background work waits at a limit although another can run",
      { backgroundWork: true, readings: readingsWith(out(a, 20)) },
      waits("backgroundWork", a, hours(20)),
    ],
    [
      "background work waits when limited in the turn",
      { backgroundWork: true, ...midTurn(false) },
      waits("backgroundWork", a, hours(4)),
    ],
    [
      "background work does not hold a removed account",
      {
        backgroundWork: true,
        book: bookOf({ memberships: [member(a, { removedAt: 9 }), member(b)] }),
      },
      waits("backgroundWork", a),
    ],
    [
      "waits for the earliest return, and says what is kept",
      { readings: readingsWith(out(a, 20), low(b, 1, 40), out(c, 10)) },
      waits("limit", c, hours(10), true),
    ],
    [
      "waits with nothing kept",
      { readings: readingsWith(out(a, 20), out(b, 40), out(c, 30)) },
      waits("limit", a, hours(20)),
    ],
    ["waits for a sign-in", { signIns: [] }, waits("signedOut")],
    [
      "waits for the model",
      { withoutModel: new Set([a, b, c].map(instance)) },
      waits("modelMissing"),
    ],
    ["waits for memory", { withoutMemory: new Set([a, b, c]) }, waits("memoryUnavailable")],
    [
      "waits in an empty pool even on an account that works",
      { book: bookOf({ memberships: [] }) },
      waits("emptyPool"),
    ],
    [
      "waits for the sign-in check",
      { currentAccountKey: null, signIns: [unchecked], book: bookOf({ memberships: [member(a)] }) },
      waits("checking", a),
    ],
    [
      "waits when signed in to someone else",
      {
        signIns: [signIn(a, { status: "mismatch" })],
        book: bookOf({ memberships: [member(a)] }),
      },
      waits("otherLogin", a),
    ],
    [
      "waits when no account is allowed here",
      { turnedOff: new Set([a, b, c].map(instance)) },
      waits("notAllowedHere"),
    ],
    [
      "waits when the only kind of account cannot run",
      {
        book: bookOf({
          accounts: [account(a, { kind: "apiCredit" })],
          memberships: [member(a)],
        }),
      },
      waits("kindUnsupported", a),
    ],
    [
      "a limit in the turn still counts when no account in the pool is at one",
      {
        ...midTurn(true),
        signIns: [signIn(a)],
        book: bookOf({ memberships: [member(b)] }),
      },
      waits("limit", a, hours(4)),
    ],
    [
      "switch off: an account taken out of a pool with others",
      {
        book: bookOf({
          pools: [pool(home, { switchAutomatically: false })],
          memberships: [member(a, { removedAt: 9 }), member(b)],
        }),
      },
      waits("removedFromPool", a),
    ],
    [
      "switch off: a new thread in a pool with only Backup accounts",
      {
        currentAccountKey: null,
        book: bookOf({
          pools: [pool(home, { switchAutomatically: false })],
          memberships: [member(c, { backup: true })],
        }),
      },
      waits("notAllowedHere"),
    ],
    [
      "switch off: starts above Backup",
      { book: off, currentAccountKey: null, readings: readingsWith(out(a, 20)) },
      moves(b, null),
    ],
    [
      "switch off: never starts on Backup",
      {
        book: off,
        currentAccountKey: null,
        readings: readingsWith(out(a, 20), out(b, 40)),
      },
      waits("limit", a, hours(20)),
    ],
    [
      "switch off: waits at a limit for its own account",
      { book: off, readings: readingsWith(out(a, 20), out(c, 10)) },
      waits("limit", a, hours(20)),
    ],
    [
      "switch off: waits at the keep amount",
      { book: off, readings: readingsWith(low(a, 2, 20)) },
      waits("limit", a, hours(20), true),
    ],
    ["switch off: stays on Backup", { book: off, currentAccountKey: c }, stay],
    ["switch off: stays after a pause", { book: off, ...idle(61) }, stay],
  ])("%s", (_name, input, expected) => {
    expect(planned(input)).toStrictEqual(expected);
  });

  it("switch off: does not keep running on a removed account", () => {
    const book = bookOf({
      pools: [pool(home, { switchAutomatically: false })],
      memberships: [member(a, { removedAt: 9 }), member(b)],
    });
    expect(planned({ book })).toMatchObject({ _tag: "wait" });
  });

  it("after one move waits for the earliest return, not the later limit, then uses it", () => {
    const input = {
      currentAccountKey: b,
      lastRunEndedAt: now,
      ...midTurn(true, hours(40)),
      readings: readingsWith(out(a, 20), out(b, 40), out(c, 30)),
    };
    expect(planned(input)).toStrictEqual(waits("limit", a, hours(20)));
    expect(planned({ ...input, now: hours(20) })).toStrictEqual(moves(a, "limitedMidTurn"));
  });

  it("resumes when the saved wait ends and a fresh reading has lost the old limit", () => {
    const input = {
      currentAccountKey: b,
      lastRunEndedAt: now,
      ...midTurn(true, hours(40)),
      readings: readingsWith(out(a, 20), out(b, 40)),
    };
    expect(planned(input)).toStrictEqual(waits("limit", a, hours(20)));
    expect(
      planned({
        ...input,
        now: hours(20),
        midTurnLimit: {
          ...input.midTurnLimit,
          wait: { until: hours(20), blockedAccountKeys: new Set([a, b]) },
        },
        readings: readingsWith(low(a, 80, 188), out(b, 40)),
      }),
    ).toStrictEqual(moves(a, "limitedMidTurn"));
  });

  it("keeps a Codex thread through a pause", () => {
    const codex = (key: AccountKey) => account(key, { provider: "codex" });
    const book = bookOf({
      accounts: [codex(a), codex(b)],
      pools: [pool(home, { provider: "codex" })],
    });
    expect(planned({ ...idle(600), book, provider: "codex" })).toStrictEqual(stay);
  });
});

describe("a running chat and a nearly full account", () => {
  // The chat sits on a, which is out, so it has to move; b comes first in today's order.
  const leaving = (bLeft: number, cLeft: number, members = [member(a), member(b), member(c)]) => ({
    book: bookOf({ memberships: members }),
    readings: readingsWith(out(a, 1), low(b, bLeft, 30), low(c, cLeft, 90)),
  });
  it.each<[string, Partial<PoolTurnInput>, object]>([
    ["passes over the nearly full one", leaving(11, 60), moves(c, "limited")],
    ["takes one with exactly the margin", leaving(12, 60), moves(b, "limited")],
    ["takes the most left when all are nearly full", leaving(5, 9), moves(c, "limited")],
    [
      "still starts a new chat in today's order",
      { ...leaving(11, 60), currentAccountKey: null },
      moves(b, null),
    ],
    [
      "never reaches Backup sooner for it",
      leaving(5, 60, [member(a), member(b), member(c, { backup: true })]),
      moves(b, "limited"),
    ],
    [
      "stays where it is, nearly full or not, rather than move to a fuller account",
      {
        readings: readingsWith(low(a, 5, 20), low(b, 4, 90)),
        lastRunEndedAt: minutesAgo(90),
        book: bookOf({ memberships: [member(b), member(a)] }),
        currentAccountKey: b,
      },
      stay,
    ],
  ])("%s", (_name, input, expected) => {
    expect(planned(input)).toStrictEqual(expected);
  });
});

describe("planPoolTurn with a choice", () => {
  const spending = choosing({ _tag: "picked", accountKey: a, spendKept: true });
  const due = choosing({ _tag: "returnAtReset", accountKey: b, at: now });
  const removedA = bookOf({ memberships: [member(a, { removedAt: 1_000 }), member(b)] });
  const removedAt = (offset: number) => DateTime.makeUnsafe(1_000 + offset);
  const offWithoutA = bookOf({
    pools: [pool(home, { switchAutomatically: false })],
    memberships: [member(b)],
  });
  const keepsMore = bookOf({
    pools: [pool(home, { keep: percent(30) })],
    memberships: [member(b)],
  });
  it.each<[string, Partial<PoolTurnInput>, object]>([
    ["a pick moves there", picked(b), moves(b, "picked")],
    ["a pick keeps a Backup account", { ...picked(c), currentAccountKey: c }, stay],
    [
      "a pick outlasts the cache",
      { ...picked(b), currentAccountKey: b, lastRunEndedAt: null },
      stay,
    ],
    [
      "a pick stays after a long pause",
      { ...picked(b), currentAccountKey: b, lastRunEndedAt: minutesAgo(600) },
      stay,
    ],
    [
      "a pick ends at its keep amount",
      { ...picked(a), readings: readingsWith(low(a, 2, 20)) },
      ends(moves(b, "keepReached")),
    ],
    [
      "a pick of Backup names its keep amount as the cause",
      { ...picked(c), currentAccountKey: c, readings: readingsWith(low(c, 2, 10)) },
      ends(moves(a, "keepReached")),
    ],
    [
      "a pick at its keep amount ends even when the thread must wait",
      { ...picked(a), readings: readingsWith(low(a, 2, 20), out(b, 40), out(c, 30)) },
      ends(waits("limit", a, hours(20), true)),
    ],
    [
      "a pick ends when signed out",
      { ...picked(a), signIns: signInsWith(signedOut(a)) },
      ends(moves(b, "signInLost")),
    ],
    [
      "a pick ends when removed",
      { ...picked(a), book: removedA },
      ends(moves(b, "removedFromPool")),
    ],
    [
      "a pick ends when removed after it was made",
      { ...picked(a), book: removedA, choiceMadeAt: removedAt(-1) },
      ends(moves(b, "removedFromPool")),
    ],
    [
      "a former member can be picked again",
      { ...picked(a), book: removedA, choiceMadeAt: removedAt(1) },
      stay,
    ],
    [
      "a former member picked again ends at its keep amount, not as removed",
      {
        ...picked(a),
        book: removedA,
        choiceMadeAt: removedAt(1),
        readings: readingsWith(low(a, 2, 20)),
      },
      ends(moves(b, "keepReached")),
    ],
    [
      "a pick limited in the turn ends and moves",
      { ...picked(a), midTurnLimit: { alreadyMoved: false, until: hours(4) } },
      ends(moves(b, "limitedMidTurn")),
    ],
    [
      "a pick without this model goes on elsewhere but does not end",
      { ...picked(a), withoutModel: new Set([instance(a)]) },
      moves(b, "modelMissing"),
    ],
    ["background work delays a pick", { ...picked(b), backgroundWork: true }, stay],
    [
      "an outside pick keeps 2 percent, whatever the pool keeps",
      { ...picked(a), book: keepsMore, readings: readingsWith(low(a, 3, 20)) },
      stay,
    ],
    [
      "an outside pick ends at 2 percent",
      { ...picked(a), book: keepsMore, readings: readingsWith(low(a, 2, 20)) },
      ends(moves(b, "keepReached")),
    ],
    [
      "an outside pick limited in the turn ends and moves",
      {
        ...picked(a),
        book: keepsMore,
        midTurnLimit: { alreadyMoved: false, until: hours(4) },
      },
      ends(moves(b, "limitedMidTurn")),
    ],
    ["a pick may spend what is kept", { ...spending, readings: readingsWith(low(a, 1, 20)) }, stay],
    [
      "and ends when that is gone",
      { ...spending, readings: readingsWith(out(a, 20)) },
      ends(moves(b, "limited")),
    ],
    [
      "switch off: an outside pick waits at its limit",
      { ...picked(a), book: offWithoutA, readings: readingsWith(out(a, 20)) },
      ends(waits("limit", a, hours(20))),
    ],
    [
      "switch off: an outside pick waits at its keep amount",
      { ...picked(a), book: offWithoutA, readings: readingsWith(low(a, 2, 20)) },
      ends(waits("limit", a, hours(20), true)),
    ],
    ["a pin moves there", pinned(b), moves(b, "pinned")],
    ["a pin uses what is kept", { ...pinned(a), readings: readingsWith(low(a, 1, 20)) }, stay],
    ["a pin stays on Backup", { ...pinned(c), currentAccountKey: c }, stay],
    [
      "a pin waits at its limit",
      { ...pinned(a), readings: readingsWith(out(a, 20)) },
      waits("pinnedLimit", a, hours(20)),
    ],
    [
      "a pin on an account it has not reached waits for that one",
      { ...pinned(b), readings: readingsWith(out(b, 40)) },
      waits("pinnedLimit", b, hours(40)),
    ],
    [
      "a pin waits when limited in the turn",
      { ...pinned(a), midTurnLimit: { alreadyMoved: false, until: hours(4) } },
      waits("pinnedLimit", a, hours(4)),
    ],
    [
      "a pin waits for its sign-in",
      { ...pinned(a), signIns: signInsWith(signedOut(a)) },
      waits("pinnedSignedOut", a),
    ],
    [
      "a pin waits for its model",
      { ...pinned(a), withoutModel: new Set([instance(a)]) },
      waits("modelMissing", a),
    ],
    [
      "a pin waits for its memory",
      { ...pinned(a), withoutMemory: new Set([a]) },
      waits("memoryUnavailable", a),
    ],
    [
      "a pin never runs on another provider's account",
      { ...pinned(b), book: bookOf({ accounts: [account(a), account(b, { provider: "codex" })] }) },
      waits("removedFromPool", b),
    ],
    [
      "a pin waits while its machine has another login",
      { ...pinned(a), signIns: signInsWith(signIn(a, { status: "mismatch" })) },
      waits("otherLogin", a),
    ],
    [
      "a pin it has not reached waits for the sign-in check",
      {
        ...pinned(b),
        signIns: signInsWith(signIn(b, { status: "unknown", eligibleForAutomatic: false })),
      },
      waits("checking", b),
    ],
    [
      "a pin waits where its account is turned off",
      { ...pinned(a), turnedOff: new Set([instance(a)]) },
      waits("notAllowedHere", a),
    ],
    [
      "background work delays a pin",
      { ...pinned(b), backgroundWork: true },
      waits("backgroundWork", b),
    ],
    [
      "a pin says why its account can't run before it mentions background work",
      { ...pinned(b), backgroundWork: true, signIns: signInsWith(signedOut(b)) },
      waits("pinnedSignedOut", b),
    ],
    [
      "an inherited pin counts like the parent's",
      choosing({ _tag: "pinned", accountKey: b, inheritedFrom: ThreadId.make("parent") }),
      moves(b, "pinned"),
    ],
    [
      "an old thread's pin is read",
      { thread: { ...turn.thread, accountMode: { _tag: "pinned", accountKey: b } } },
      moves(b, "pinned"),
    ],
    ["a return moves once its time has come", due, ends(moves(b, "returnedAfterReset"))],
    [
      "a return does nothing before",
      choosing({ _tag: "returnAtReset", accountKey: b, at: hours(1) }),
      stay,
    ],
    [
      "a return that a limit brings early is over",
      {
        ...choosing({ _tag: "returnAtReset", accountKey: b, at: hours(1) }),
        readings: readingsWith(out(a, 20)),
      },
      ends(moves(b, "limited")),
    ],
    ["a return that has arrived ends", { ...due, currentAccountKey: b }, ends(stay)],
    [
      "a return to a limited account keeps waiting its turn",
      { ...due, readings: readingsWith(out(b, 40)) },
      stay,
    ],
    ["background work delays a return", { ...due, backgroundWork: true }, stay],
  ])("%s", (_name, input, expected) => {
    expect(planned(input)).toStrictEqual(expected);
  });

  it("runs a spent-down pick only for the thread that made it", () => {
    const readings = readingsWith(low(a, 1, 20));
    expect(planned({ ...spending, readings })).toStrictEqual(stay);
    expect(planned({ readings })).toStrictEqual(moves(b, "keepReached"));
  });
});

describe("crossing to another owner", () => {
  const yes = (target: AccountKey | "office", fromOwner = "personal", toOwner = "org:acme") => ({
    acceptedCrossings: [
      {
        target:
          target === "office"
            ? { _tag: "pool" as const, poolId: office }
            : { _tag: "account" as const, accountKey: target },
        fromOwner,
        toOwner,
        at: now,
      },
    ],
  });
  const pin = (accepted = {}) => choosing({ _tag: "pinned", accountKey: work }, accepted);
  const pick = (accepted = {}) => choosing({ _tag: "picked", accountKey: work }, accepted);
  const asks = waits("crossingNeedsYes", work);
  const ownerChanged = bookOf({ accounts: [account(a), account(work, { owner: "org:other" })] });
  const member2 = bookOf({ memberships: [member(a), member(work, { accepted: true })] });
  it.each<[string, Partial<PoolTurnInput>, object]>([
    ["a pin asks first", pin(), asks],
    ["a pin asks even where the thread already is", { ...pin(), currentAccountKey: work }, asks],
    ["a pin runs after a yes", pin(yes(work)), moves(work, "pinned")],
    ["a yes for another account does not count", pin(yes(b)), asks],
    ["a yes for a pool does not count for an account", pin(yes("office")), asks],
    ["a yes from another owner does not count", pin(yes(work, "org:x")), asks],
    ["a yes ends when the owner changed", { ...pin(yes(work)), book: ownerChanged }, asks],
    ["the membership's yes counts", { ...pin(), book: member2 }, moves(work, "pinned")],
    ["a pick asks first", pick(), asks],
    ["a pick runs after a yes", pick(yes(work)), moves(work, "picked")],
  ])("%s", (_name, input, expected) => {
    expect(planned(input)).toStrictEqual(expected);
  });

  // The thread's pool was deleted and handed to the company's, or ends in a loop beside it.
  const handedOver = bookOf({
    pools: [pool(home, { replacedBy: office }), pool(office, { owner: "org:acme" })],
    memberships: [member(work, { poolId: office })],
  });
  const looped = {
    ...handedOver,
    pools: [
      pool(home, { replacedBy: second }),
      pool(second, { replacedBy: home }),
      pool(office, { owner: "org:acme" }),
    ],
  };
  const sameOwner = {
    ...handedOver,
    pools: [pool(home, { replacedBy: second }), pool(second)],
    memberships: [member(b, { poolId: second })],
  };
  const twiceDeleted = {
    ...looped,
    pools: [...looped.pools, pool(unknownPool, { owner: "org:acme", replacedBy: office })],
  };
  const otherProvider = {
    ...facts.book,
    pools: [
      pool(home),
      pool(codexPool, { provider: "codex", owner: "org:acme", replacedBy: null }),
    ],
  };
  const accepted = (saved: object) => ({ thread: { ...turn.thread, ...saved } });
  it.each<[string, Partial<PoolTurnInput>, object]>([
    ["a replacement asks first", { book: handedOver }, waits("crossingNeedsYes")],
    [
      "a replacement runs after a yes",
      { book: handedOver, ...accepted(yes("office")) },
      moves(work, "poolChanged"),
    ],
    [
      "a yes to an earlier owner of the pool does not count",
      { book: handedOver, ...accepted(yes("office", "personal", "org:old")) },
      waits("crossingNeedsYes"),
    ],
    [
      "the next match after a loop asks first",
      { book: looped, projectPoolId: office },
      waits("crossingNeedsYes"),
    ],
    [
      "the next match after a loop runs after a yes",
      { book: looped, projectPoolId: office, ...accepted(yes("office")) },
      moves(work, "poolChanged"),
    ],
    [
      "a pin asks although its deleted pool leads nowhere",
      { book: looped, ...pin() },
      waits("crossingNeedsYes", work),
    ],
    [
      "the first deleted pool is the one compared",
      { book: twiceDeleted, projectPoolId: unknownPool },
      waits("crossingNeedsYes"),
    ],
    [
      "a deleted pool of another provider asks nothing",
      {
        book: otherProvider,
        projectPoolId: home,
        thread: { accountPool: { poolId: codexPool, from: "thread" } },
      },
      stay,
    ],
    ["a replacement of the same owner needs none", { book: sameOwner }, moves(b, "poolChanged")],
  ])("%s", (_name, input, expected) => {
    expect(planned(input)).toStrictEqual(expected);
  });

  it("compares the account with the pool's owner, and an unowned pool with nobody", () => {
    const book = bookOf({ pools: [pool(home), pool(second, { owner: null })] });
    expect(crossesOwner(book, work, home)).toBe(true);
    expect(crossesOwner(book, a, home)).toBe(false);
    expect(crossesOwner(book, work, second)).toBe(false);
  });

  it("judges a yes for an account by the owner of the pool that replaced the thread's", () => {
    const target = { _tag: "account", accountKey: a } as const;
    const answered = (fromOwner: string) => ({
      ...turn.thread,
      ...yes(a, fromOwner, "personal"),
    });
    expect(crossingAccepted(handedOver, answered("org:acme"), target)).toBe(true);
    expect(crossingAccepted(handedOver, answered("personal"), target)).toBe(false);
  });

  it("judges a yes for a pool by both owners of today", () => {
    const thread = { ...turn.thread, ...yes("office") };
    const target = { _tag: "pool", poolId: office } as const;
    const sold = bookOf({ pools: [pool(home), pool(office, { owner: "org:other" })] });
    expect(crossingAccepted(facts.book, thread, target)).toBe(true);
    expect(crossingAccepted(sold, thread, target)).toBe(false);
    expect(crossingAccepted(facts.book, turn.thread, target)).toBe(false);
  });
});

describe("resolveThreadPool", () => {
  const machine = { environmentId: devbox, provider: "claudeAgent", poolId: home, stamp } as const;
  const book = bookOf({
    pools: [pool(home), pool(second), pool(office), pool(codexPool, { provider: "codex" })],
    machineDefaults: [
      { ...machine, environmentId: laptop, poolId: office },
      { ...machine, provider: "codex", poolId: codexPool },
      machine,
    ],
  });
  const input = {
    book,
    environmentId: devbox,
    provider: "claudeAgent",
    thread: {},
    parentPoolId: null,
    projectPoolId: null,
  } as const;
  const threadIn = (poolId: AccountPoolKey) => ({
    thread: { accountPool: { poolId, from: "account" as const } },
  });
  const deleted = (...pools: ReadonlyArray<PoolBookPool>) => ({
    ...book,
    pools: [pool(home), pool(office), ...pools],
  });
  const all = { ...threadIn(second), parentPoolId: office, projectPoolId: home };
  it.each([
    ["the thread's own first, with where it came from", all, second, "account"],
    ["then the parent's", { ...all, thread: {} }, office, "parent"],
    ["then the project's", { projectPoolId: second }, second, "project"],
    ["then this machine's default", {}, home, "machine"],
    ["a parent of another provider is skipped", { parentPoolId: codexPool }, home, "machine"],
    ["an unknown pool is no match", threadIn(unknownPool), home, "machine"],
    [
      "a deleted pool leads to its replacement through several steps",
      {
        ...threadIn(second),
        book: deleted(
          pool(second, { replacedBy: codexPool }),
          pool(codexPool, { replacedBy: office }),
        ),
      },
      office,
      "account",
    ],
    [
      "pools that replace each other are no match",
      {
        ...all,
        book: deleted(
          pool(second, { replacedBy: codexPool }),
          pool(codexPool, { replacedBy: second }),
        ),
      },
      office,
      "parent",
    ],
    [
      "a pool deleted without a replacement is no match",
      { ...threadIn(second), book: deleted(pool(second, { replacedBy: null })) },
      home,
      "machine",
    ],
  ])("%s", (_name, change, poolId, from) => {
    expect(resolveThreadPool({ ...input, ...change })).toStrictEqual({ poolId, from });
  });

  it("finds nothing without a default for the provider", () => {
    expect(resolveThreadPool({ ...input, environmentId: laptop, provider: "codex" })).toBeNull();
  });
});

describe("forecastPoolRuns", () => {
  const paced = (left: number, reset: number, pointsPerHour: number) =>
    window("seven_day", left, hours(reset), { pointsPerHour });
  const runs = (input: Partial<typeof facts>) =>
    forecastPoolRuns({ ...facts, ...input, poolId: home });

  it("follows the pool's pace to each keep amount, then to the first return", () => {
    // 6 points an hour in total: a has 24 above its keep amount, b 48 and c 30.
    expect(
      runs({
        readings: [
          reading(a, [paced(26, 20, 4)]),
          reading(b, [paced(50, 50, 2)]),
          reading(c, [paced(32, 80, 0)]),
          reading(work, [paced(90, 60, 50)]),
        ],
      }).slice(0, 4),
    ).toStrictEqual([
      { accountKey: a, from: now },
      { accountKey: b, from: hours(4) },
      { accountKey: c, from: hours(12) },
      { accountKey: a, from: hours(20) },
    ]);
  });

  it("refills at a reset, and opens the next window when it is used again", () => {
    const only = bookOf({ memberships: [member(a)] });
    const fiveHour = (left: number, reset: DateTime.Utc | null, pointsPerHour: number) => [
      reading(a, [window("five_hour", left, reset, { pointsPerHour })]),
    ];
    // Unused: 98 points at 49 an hour, then back 5 hours after the start.
    expect(runs({ book: only, readings: fiveHour(100, null, 49) }).slice(0, 2)).toStrictEqual([
      { accountKey: a, from: now },
      { accountKey: a, from: hours(5) },
    ]);
    // Refilled at 2 hours, it lasts 2 more, and that window ends 5 hours after the refill.
    expect(runs({ book: only, readings: fiveHour(99, hours(2), 48) }).slice(0, 2)).toStrictEqual([
      { accountKey: a, from: now },
      { accountKey: a, from: hours(7) },
    ]);
  });

  it("leaves Backup as soon as one above returns", () => {
    expect(
      runs({
        book: bookOf({ memberships: [member(a), member(c, { backup: true })] }),
        readings: [reading(a, [paced(0, 6, 0)]), reading(c, [paced(90, 50, 1)])],
      }).slice(0, 2),
    ).toStrictEqual([
      { accountKey: c, from: now },
      { accountKey: a, from: hours(6) },
    ]);
  });

  it("names only the start when nothing is known to use the pool", () => {
    expect(runs({ readings: [] })).toStrictEqual([{ accountKey: a, from: now }]);
  });

  it("names only where new threads start when the pool does not switch", () => {
    const book = bookOf({ pools: [pool(home, { switchAutomatically: false })] });
    const readings = readingsWith(reading(a, [paced(26, 20, 4)]));
    expect(runs({ book, readings })).toStrictEqual([{ accountKey: a, from: now }]);
  });

  it("is empty when no account comes back", () => {
    expect(runs({ signIns: [] })).toStrictEqual([]);
  });
});
