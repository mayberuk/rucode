import type { AccountRunWait } from "@t3tools/contracts/accountSwitching";
import {
  choosePoolAccount,
  compareKeys,
  type AccountBlock,
  type PoolCandidate,
} from "@t3tools/shared/accountPools";
import { usageLimitDisplayPercent } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import { mSource, msg, type M } from "gt-i18n";

import type { AccountPoolMachine } from "./accountPools.ts";

export type AccountPoolStep =
  | "addAccount"
  | "chooseAccount"
  | "chooseModel"
  | "choosePool"
  | "moveIntoPools"
  | "openAccounts"
  | "openEnvironments"
  | "openPool"
  | "restart"
  | "retry"
  | "signIn"
  | "unpin"
  | "useLast"
  | "wait";

/** One state in the same words on every screen. `short` is null where a screen shows nothing. */
export interface AccountPoolStateText {
  readonly short: string | null;
  /** Also the tooltip and the screen-reader text of `short`. */
  readonly long: string;
  readonly next: readonly AccountPoolStep[];
  /** "resets T" or "back T", for the rows that show the time beside `short`. */
  readonly when?: string | null;
}

export interface AccountPoolWords {
  readonly time: (at: DateTime.Utc) => string;
  /** The "Show usage consumed" setting. Amounts someone sets or spends ignore it. */
  readonly showUsed?: boolean;
  readonly resolve?: M;
}

type Limit = NonNullable<PoolCandidate["limit"]>;

function openShort(kind: Limit["kind"], percent: number, used: boolean) {
  switch (kind) {
    case "session":
      return used ? msg`5 hours: ${{ percent }}% used` : msg`5 hours: ${{ percent }}% left`;
    case "weekly":
      return used ? msg`Week: ${{ percent }}% used` : msg`Week: ${{ percent }}% left`;
    case "monthly":
      return used ? msg`Month: ${{ percent }}% used` : msg`Month: ${{ percent }}% left`;
    default:
      return used ? msg`${{ percent }}% used` : msg`${{ percent }}% left`;
  }
}

function openLong(kind: Limit["kind"], percent: number, used: boolean) {
  switch (kind) {
    case "session":
      return used
        ? msg`${{ percent }}% of the 5 hours used.`
        : msg`${{ percent }}% of the 5 hours left.`;
    case "weekly":
      return used ? msg`${{ percent }}% of the week used.` : msg`${{ percent }}% of the week left.`;
    case "monthly":
      return used
        ? msg`${{ percent }}% of the month used.`
        : msg`${{ percent }}% of the month left.`;
    default:
      return used ? msg`${{ percent }}% used.` : msg`${{ percent }}% left.`;
  }
}

function pausedLong(kind: Limit["kind"], percent: number, used: boolean) {
  switch (kind) {
    case "session":
      return used
        ? msg`Paused at ${{ percent }}% of the 5 hours used.`
        : msg`Paused with ${{ percent }}% of the 5 hours left.`;
    case "weekly":
      return used
        ? msg`Paused at ${{ percent }}% of the week used.`
        : msg`Paused with ${{ percent }}% of the week left.`;
    case "monthly":
      return used
        ? msg`Paused at ${{ percent }}% of the month used.`
        : msg`Paused with ${{ percent }}% of the month left.`;
    default:
      return used ? msg`Paused at ${{ percent }}% used.` : msg`Paused with ${{ percent }}% left.`;
  }
}

function reached(kind: Limit["kind"]) {
  switch (kind) {
    case "session":
      return [msg("At 5-hour limit"), msg("5-hour limit reached.")] as const;
    case "weekly":
      return [msg("At weekly limit"), msg("Weekly limit reached.")] as const;
    case "monthly":
      return [msg("At monthly limit"), msg("Monthly limit reached.")] as const;
    default:
      return [msg("At limit"), msg("Limit reached.")] as const;
  }
}

const sentences = (...parts: ReadonlyArray<string | null>) =>
  parts.filter((part) => part !== null).join(" ");

function limitText(
  { limit, backAt }: { readonly limit: Limit; readonly backAt: DateTime.Utc | null },
  { time, showUsed = false, resolve = mSource }: AccountPoolWords,
): AccountPoolStateText {
  const percent = Math.round(usageLimitDisplayPercent(Math.round(limit.leftPercent), showUsed));
  const back = backAt && resolve(msg`Back ${{ time: time(backAt) }}.`);
  const backShort = backAt && resolve(msg`back ${{ time: time(backAt) }}`);
  switch (limit.state) {
    case "open":
      return {
        short: resolve(openShort(limit.kind, percent, showUsed)),
        long: sentences(
          resolve(openLong(limit.kind, percent, showUsed)),
          limit.resetsAt && resolve(msg`Resets ${{ time: time(limit.resetsAt) }}.`),
        ),
        next: [],
        when: limit.resetsAt && resolve(msg`resets ${{ time: time(limit.resetsAt) }}`),
      };
    case "kept":
      return {
        short: resolve(
          showUsed ? msg`Paused, ${{ percent }}% used` : msg`Paused, ${{ percent }}% left`,
        ),
        long: sentences(resolve(pausedLong(limit.kind, percent, showUsed)), back),
        next: ["useLast"],
        when: backShort,
      };
    case "reached": {
      const [short, long] = reached(limit.kind);
      return {
        short: resolve(short),
        long: sentences(resolve(long), back),
        next: ["wait"],
        when: backShort,
      };
    }
  }
}

export type AccountState =
  | Exclude<AccountBlock, "keepReached">
  | "expiring"
  | "loading"
  | "signInUnknown"
  | (Pick<PoolCandidate, "limit" | "backAt"> & {
      /** Set when the reading is old. */
      readonly readAt?: DateTime.Utc | null;
    });

/** `machine` is null when the state holds on every machine. */
export function accountStateText(
  state: AccountState,
  { account, machine }: { readonly account: string; readonly machine: string | null },
  words: AccountPoolWords,
): AccountPoolStateText {
  const { time, resolve = mSource } = words;
  if (typeof state === "object") {
    const { limit, backAt, readAt } = state;
    if (limit === null) {
      return {
        short: resolve(msg("Usage unknown")),
        long: resolve(msg`${{ account }}'s usage has not been read yet. It can still run.`),
        next: ["retry"],
      };
    }
    const text = limitText({ limit, backAt }, words);
    if (!readAt) return text;
    return {
      short: text.short,
      long: resolve(msg`Last read ${{ time: time(readAt) }}: ${{ reading: text.long }}`),
      next: ["retry"],
      when: text.when ?? null,
    };
  }
  switch (state) {
    case "limited":
      return {
        short: resolve(msg("At limit")),
        long: resolve(msg`${{ account }} is at its limit.`),
        next: ["wait"],
      };
    case "loading":
      return {
        short: resolve(msg("Loading usage…")),
        long: resolve(msg`Loading ${{ account }}'s usage.`),
        next: [],
      };
    case "signedOut":
      return {
        short: resolve(msg("Not signed in")),
        long: resolve(
          machine === null
            ? msg`${{ account }} is not signed in on any machine.`
            : msg`${{ account }} is not signed in on ${{ machine }}.`,
        ),
        next: ["signIn"],
      };
    case "expiring":
      return {
        short: resolve(msg("Sign-in ends soon")),
        long: resolve(
          machine === null
            ? msg`${{ account }}'s sign-in ends soon.`
            : msg`${{ account }}'s sign-in on ${{ machine }} ends soon.`,
        ),
        next: ["signIn"],
      };
    case "otherLogin":
      return {
        short: resolve(msg("Different account")),
        long: resolve(
          machine === null
            ? msg`This machine is signed in to a different account than ${{ account }}.`
            : msg`${{ machine }} is signed in to a different account than ${{ account }}.`,
        ),
        next: ["signIn"],
      };
    case "checking":
      return {
        short: resolve(msg("Checking sign-in…")),
        long: resolve(
          machine === null
            ? msg`Checking ${{ account }}'s sign-in.`
            : msg`Checking ${{ account }}'s sign-in on ${{ machine }}.`,
        ),
        next: ["retry"],
      };
    case "signInUnknown":
      return {
        short: resolve(msg("Sign-in not checked")),
        long: resolve(
          machine === null
            ? msg`Some machines have not said if ${{ account }} is signed in.`
            : msg`${{ machine }} has not said if ${{ account }} is signed in.`,
        ),
        next: [],
      };
    case "notAllowedHere":
      return {
        short: resolve(msg("Not allowed here")),
        long: resolve(
          machine === null
            ? msg`${{ account }} is not allowed on this machine.`
            : msg`${{ account }} is not allowed on ${{ machine }}.`,
        ),
        next: ["openAccounts"],
      };
    case "modelMissing":
      return {
        short: resolve(msg("Can't use this model")),
        long: resolve(msg`${{ account }} can't use this model.`),
        next: ["chooseModel"],
      };
    case "memoryUnavailable":
      return {
        short: resolve(msg("No memory folder")),
        long: resolve(msg("The pool's memory folder could not be used.")),
        next: ["retry"],
      };
    case "kindUnsupported":
      return {
        short: resolve(msg("Can't run threads")),
        long: resolve(msg("RuCode can't run threads on this kind of account.")),
        next: [],
      };
  }
}

/** The state of a pool member. The limit counts only when nothing else blocks the account. */
export function candidateState(
  { block, limit, backAt }: Pick<PoolCandidate, "block" | "limit" | "backAt">,
  { loading = false, readAt = null }: { loading?: boolean; readAt?: DateTime.Utc | null } = {},
): AccountState {
  if (block !== null && block !== "limited" && block !== "keepReached") return block;
  if (block === "limited" && limit === null) return block;
  if (limit === null && loading) return "loading";
  return { limit, backAt, readAt };
}

/** Why a machine's pools cannot be shown or changed now; null when nothing is in the way. */
export function machineStateText(
  { snapshot }: Pick<AccountPoolMachine, "snapshot">,
  machine: string,
  resolve: M = mSource,
): AccountPoolStateText | null {
  const state = typeof snapshot === "string" ? snapshot : snapshot.state;
  switch (state) {
    case "offline":
      return {
        short: resolve(msg("Offline")),
        long: resolve(msg`${{ machine }} is offline. This is what it last reported.`),
        next: [],
      };
    case "loading":
      return {
        short: resolve(msg("Loading…")),
        long: resolve(msg`Loading ${{ machine }}'s pools.`),
        next: [],
      };
    case "failed":
      return {
        short: resolve(msg("Could not load")),
        long: resolve(msg`Could not load ${{ machine }}'s pools.`),
        next: ["retry"],
      };
    case "olderVersion":
    case "incompatible":
      return {
        short: resolve(msg("Needs an update")),
        long: resolve(
          msg`RuCode on ${{ machine }} needs an update before its accounts can be in pools.`,
        ),
        next: ["openEnvironments"],
      };
    case "converting":
      return {
        short: resolve(msg("Moving into pools…")),
        long: resolve(msg`${{ machine }}'s accounts are moving into pools.`),
        next: [],
      };
    case "readOnly":
      return {
        short: resolve(msg("View only")),
        long: resolve(msg`${{ machine }}'s pools can't be changed now.`),
        next: [],
      };
    case "undone":
      return {
        short: resolve(msg("Not in pools")),
        long: resolve(
          msg`Accounts on ${{ machine }} are not in pools. Here you can only sign them out.`,
        ),
        next: ["moveIntoPools"],
      };
    case "notConverted":
      return {
        short: resolve(msg("Not in pools")),
        long: resolve(
          typeof snapshot !== "string" && snapshot.conversion?.notes.length
            ? msg`Could not move the accounts on ${{ machine }} into pools. Restart RuCode there to try again.`
            : msg`Accounts on ${{ machine }} have not moved into pools yet.`,
        ),
        next: ["restart"],
      };
    case "ready":
      return null;
  }
}

export type MachinePoolState =
  /** `account` is null when the machine has not said which account it would use. */
  | { readonly _tag: "runs"; readonly pool: string; readonly account: string | null }
  | { readonly _tag: "stuck"; readonly pool: string }
  | { readonly _tag: "noPool" }
  /** The machine never said which pool it uses. */
  | { readonly _tag: "unknown" };

/** What one provider's new threads use on a machine. */
export function machinePoolText(
  state: MachinePoolState,
  { machine, provider }: { readonly machine: string; readonly provider: string },
  resolve: M = mSource,
): AccountPoolStateText {
  switch (state._tag) {
    case "runs": {
      const { pool, account } = state;
      return {
        short: pool,
        long: resolve(
          account === null
            ? msg`New ${{ provider }} threads on ${{ machine }} use ${{ pool }}.`
            : msg`New ${{ provider }} threads on ${{ machine }} start on ${{ account }}, in ${{ pool }}.`,
        ),
        next: ["choosePool"],
      };
    }
    case "stuck":
      return {
        short: resolve(msg("No account can run")),
        long: resolve(msg`No account in ${{ pool: state.pool }} can run on ${{ machine }} now.`),
        next: ["openPool"],
      };
    case "noPool":
      return {
        short: resolve(msg("No pool chosen")),
        long: resolve(msg`Choose the pool new ${{ provider }} threads on ${{ machine }} use.`),
        next: ["choosePool"],
      };
    case "unknown":
      return {
        short: resolve(msg("Pool not known")),
        long: resolve(msg`${{ machine }} has not said which pool new ${{ provider }} threads use.`),
        next: [],
      };
  }
}

/** Why no account in a pool runs, for rows where at least one is paused or at its limit. */
export function poolStoppedText(
  rows: readonly Pick<PoolCandidate, "block">[],
  { pool, machine }: { readonly pool: string; readonly machine: string | null },
  { resolve = mSource }: Pick<AccountPoolWords, "resolve">,
) {
  const paused = rows.some((row) => row.block === "keepReached");
  const limited = rows.some((row) => row.block === "limited");
  if (!rows.every((row) => row.block === "keepReached" || row.block === "limited")) {
    return {
      short: resolve(msg("No account can run")),
      cause: resolve(
        machine === null
          ? msg`No account in ${{ pool }} can run now.`
          : msg`No account in ${{ pool }} can run on ${{ machine }} now.`,
      ),
    };
  }
  const [short, cause] =
    paused && limited
      ? [msg("Paused or at limit"), msg`Every account in ${{ pool }} is paused or at its limit.`]
      : paused
        ? [msg("Paused"), msg`Every account in ${{ pool }} is paused.`]
        : [msg("At limit"), msg`Every account in ${{ pool }} is at its limit.`];
  return { short: resolve(short), cause: resolve(cause) };
}

export function poolStateText(
  rows: readonly PoolCandidate[],
  {
    pool,
    machine,
    accountName,
    loading = false,
  }: {
    readonly pool: string;
    readonly machine: string | null;
    readonly accountName: (key: PoolCandidate["accountKey"]) => string;
    readonly loading?: boolean;
  },
  words: AccountPoolWords,
): AccountPoolStateText {
  const { time, resolve = mSource } = words;
  if (rows.length === 0) {
    return {
      short: resolve(msg("No accounts")),
      long: resolve(msg("This pool has no accounts yet.")),
      next: ["addAccount"],
    };
  }
  if (rows.every((row) => row.block === "signedOut" || row.block === "otherLogin")) {
    return {
      short: resolve(msg("Not signed in")),
      long: resolve(
        machine === null
          ? msg`No account in ${{ pool }} is signed in on any machine.`
          : msg`No account in ${{ pool }} is signed in on ${{ machine }}.`,
      ),
      next: ["signIn"],
    };
  }
  const running = choosePoolAccount(rows);
  if (running) {
    if (rows.every((row) => row.limit === null)) {
      return accountStateText(
        loading ? "loading" : { limit: null, backAt: null },
        { account: pool, machine },
        words,
      );
    }
    return {
      short: null,
      long: resolve(msg`Runs on ${{ account: accountName(running.accountKey) }} now.`),
      next: [],
    };
  }
  const paused = rows.some((row) => row.block === "keepReached");
  const { short, cause } = poolStoppedText(rows, { pool, machine }, words);
  if (!paused && !rows.some((row) => row.block === "limited")) {
    return { short, long: cause, next: [] };
  }
  const first = rows
    .filter((row) => row.backAt !== null)
    .sort(
      (a, b) =>
        DateTime.toEpochMillis(a.backAt!) - DateTime.toEpochMillis(b.backAt!) ||
        compareKeys(a.accountKey, b.accountKey),
    )[0];
  const back =
    first?.backAt &&
    resolve(
      msg`${{ account: accountName(first.accountKey) }} is back ${{ time: time(first.backAt) }}.`,
    );
  return {
    short,
    long: sentences(cause, back ?? null),
    next: [paused ? "useLast" : "wait"],
  };
}

export function noRunForTwoDaysText(resolve: M = mSource): AccountPoolStateText {
  return {
    short: resolve(msg("No account can run")),
    long: resolve(msg("No account here can run in the next two days.")),
    next: [],
  };
}

export interface ThreadWaitText extends AccountPoolStateText {
  /** Why it waits, without what sends it. */
  readonly cause: string;
  /** What sends the message by itself; null when nothing will until someone acts. */
  readonly sends: string | null;
  /** "Until T", for a row whose clock already says that it waits; null without a time. */
  readonly until: string | null;
}

/** Why a message waits. `account` is the one the wait names, and `now` ends a passed `until`. */
export function threadWaitText(
  wait: Pick<AccountRunWait, "reason" | "until" | "canSpendKept">,
  {
    account,
    pool,
    machine,
    now,
    pinned = false,
    state = null,
  }: {
    readonly account: string | null;
    readonly pool: string | null;
    readonly machine: string;
    readonly now: DateTime.Utc;
    readonly pinned?: boolean;
    /** The pool's or the pinned account's long form when its usage is known. */
    readonly state?: string | null;
  },
  words: AccountPoolWords,
): ThreadWaitText {
  const { time, resolve = mSource } = words;
  const until =
    wait.until !== null && DateTime.isGreaterThan(wait.until, now) ? time(wait.until) : null;
  const make = (
    short: string,
    cause: string,
    sends: string | null,
    ...next: AccountPoolStep[]
  ): ThreadWaitText => ({
    short,
    long: sentences(cause, sends),
    next,
    cause,
    sends,
    until: null,
  });
  const blocked = (block: Exclude<AccountState, object>) =>
    accountStateText(block, { account: account ?? "", machine }, words);
  const poolCannotRun = () =>
    resolve(
      pool === null
        ? msg`No account can run on ${{ machine }} now.`
        : msg`No account in ${{ pool }} can run on ${{ machine }} now.`,
    );
  const noneSignedIn = () =>
    resolve(
      pool === null
        ? msg`No account is signed in on ${{ machine }}.`
        : msg`No account in ${{ pool }} is signed in on ${{ machine }}.`,
    );

  switch (wait.reason) {
    case "limit":
    case "pinnedLimit": {
      const onPin = wait.reason === "pinnedLimit";
      const cause =
        state ??
        resolve(
          onPin
            ? account === null
              ? msg("The pinned account is at its limit.")
              : msg`${{ account }} is at its limit.`
            : pool === null
              ? msg("Every account that can run here is at its limit.")
              : wait.canSpendKept
                ? msg`Every account in ${{ pool }} is paused or at its limit.`
                : msg`Every account in ${{ pool }} is at its limit.`,
        );
      const sends = resolve(
        account === null
          ? msg("Sends when an account is back.")
          : until === null
            ? msg`Sends when ${{ account }} is back.`
            : msg`Sends when ${{ account }} is back, ${{ time: until }}.`,
      );
      return {
        ...make(
          resolve(until === null ? msg("Waits for usage") : msg`Waits until ${{ time: until }}`),
          cause,
          sends,
          onPin ? "unpin" : "chooseAccount",
        ),
        until: until === null ? null : resolve(msg`Until ${{ time: until }}`),
      };
    }
    case "signedOut":
      return make(
        resolve(msg("Sign-in needed")),
        noneSignedIn(),
        resolve(msg("Sends after you sign in.")),
        "signIn",
      );
    case "pinnedSignedOut":
      return make(
        resolve(msg("Pinned can't run")),
        account === null
          ? resolve(msg`The pinned account is not signed in on ${{ machine }}.`)
          : blocked("signedOut").long,
        null,
        "signIn",
        "unpin",
      );
    case "emptyPool":
      return make(
        resolve(msg("No account")),
        resolve(msg("This pool has no accounts yet.")),
        resolve(msg("Sends by itself once the pool has an account.")),
        "addAccount",
      );
    case "removedFromPool": {
      const cause =
        account === null
          ? msg("The pinned account is not in this pool.")
          : pool === null
            ? msg`${{ account }} is not in a pool.`
            : msg`${{ account }} is not in ${{ pool }}.`;
      return make(
        resolve(pinned ? msg("Pinned can't run") : msg("Not in this pool")),
        resolve(cause),
        null,
        pinned ? "unpin" : "chooseAccount",
      );
    }
    case "otherLogin":
    case "checking":
    case "notAllowedHere":
    case "kindUnsupported": {
      const { short, long, next } = blocked(wait.reason);
      const cause =
        account !== null ? long : wait.reason === "otherLogin" ? noneSignedIn() : poolCannotRun();
      return make(short!, cause, null, ...next, ...(pinned ? (["unpin"] as const) : []));
    }
    case "modelMissing": {
      const { short, long } = blocked("modelMissing");
      const cause =
        pinned && account !== null
          ? long
          : resolve(
              pool === null
                ? msg("No account can use this model.")
                : msg`No account in ${{ pool }} can use this model.`,
            );
      return make(short!, cause, null, "chooseModel");
    }
    case "memoryUnavailable": {
      const { short, long } = blocked("memoryUnavailable");
      return make(short!, long, null, "retry");
    }
    case "backgroundWork": {
      const sends = resolve(msg("Sends by itself when the background work ends."));
      return { ...make(resolve(msg("Finishing work")), sends, null), sends };
    }
    case "crossingNeedsYes": {
      const target = account ?? pool;
      return make(
        resolve(msg("Needs your OK")),
        resolve(
          target === null
            ? msg("This thread needs your OK before it can use that account.")
            : msg`This thread needs your OK before it can use ${{ account: target }}.`,
        ),
        null,
        "chooseAccount",
      );
    }
    case "spending":
      return make(
        resolve(msg("Spending not allowed")),
        resolve(msg("This turn is waiting for spending to be allowed.")),
        null,
      );
  }
}
