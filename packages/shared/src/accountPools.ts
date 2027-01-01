import {
  DEFAULT_KEEP,
  type AccountKeepAmount,
  type AccountPoolBook,
  type PoolBookAccount,
  type PoolBookMembership,
  type PoolBookPool,
} from "@t3tools/contracts/accountPools";
import {
  threadAccountChoice,
  type AccountRunWait,
  type AccountSwitchCause,
  type CrossingTarget,
  type ThreadAccountChoice,
  type ThreadAccountMode,
  type ThreadCrossingAcceptance,
  type ThreadPoolChoice,
} from "@t3tools/contracts/accountSwitching";
import type {
  AccountKey,
  AccountPoolKey,
  AccountProvider,
  AccountSignIn,
  MachineAccountScope,
} from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ConfirmedLimit,
  UsageAccountReading,
  UsageWindowForecast,
} from "@t3tools/contracts/usageLedger";
import * as DateTime from "effect/DateTime";

import { poolResolver, primaryPools } from "./accountPoolBook.ts";
import { blockingWindows, resetPeriod, USAGE_STALE_AFTER_MINUTES } from "./usageInsights.ts";
import { windowLimitsModel } from "./usageLimits.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const CLAUDE_CACHE_IDLE = 60 * MINUTE;
/** Weekly resets this close count as the same, so what is left decides between those accounts. */
const SAME_RESET = 24 * HOUR;
/** A running chat isn't moved to an account with fewer points than this above its keep amount. */
const NEARLY_FULL_POINTS = 10;
const FORECAST_HORIZON = 7 * 24 * HOUR;
const FORECAST_MAX_STEPS = 2_000;
const NO_KEEP: AccountKeepAmount = { _tag: "percent", left: 0 };

const millis = (at: DateTime.Utc) => DateTime.toEpochMillis(at);
const utc = (ms: number): DateTime.Utc => DateTime.makeUnsafe(ms);
export const compareKeys = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;
const leftOf = (window: UsageWindowForecast) =>
  Math.max(0, Math.min(100, 100 - window.usedPercent));
// A dollar amount says nothing about a plan's percentages.
const keepPercent = (keep: AccountKeepAmount): number =>
  keep._tag === "percent" ? keep.left : keepPercent(DEFAULT_KEEP);

export type AccountBlock =
  | "signedOut"
  | "otherLogin"
  | "checking"
  | "notAllowedHere"
  | "modelMissing"
  | "limited"
  | "keepReached"
  | "memoryUnavailable"
  | "kindUnsupported";

/** The limit to name for an account: the last one to let it go again, else the closest to its end. */
export interface AccountLimit {
  /** Null when the provider refused a turn without naming the limit. */
  readonly kind: UsageWindowForecast["kind"] | null;
  readonly leftPercent: number;
  readonly resetsAt: DateTime.Utc | null;
  /** "kept" holds the account back while some of the limit is left. */
  readonly state: "open" | "kept" | "reached";
}

export interface PoolCandidate {
  readonly accountKey: AccountKey;
  readonly owner: string;
  /** Null when the account has no sign-in on the deciding machine. */
  readonly instanceId: ProviderInstanceId | null;
  readonly backup: boolean;
  readonly order: number;
  readonly keep: AccountKeepAmount;
  readonly block: AccountBlock | null;
  /** In the weekly window that orders the account for the thread's model. */
  readonly leftPercent: number | null;
  /** Of that window; null when unknown or when its week has not started. */
  readonly resetsAt: DateTime.Utc | null;
  /** When the limits that block it have all ended; null when not blocked by one or unknown. */
  readonly backAt: DateTime.Utc | null;
  /** Null without a reading. */
  readonly limit: AccountLimit | null;
  /** Points above the keep amount in the tightest limit for the model; null when unknown. */
  readonly headroom: number | null;
  /** The reading is recent. */
  readonly verified: boolean;
}

export interface PoolAccountFacts {
  readonly book: AccountPoolBook;
  readonly model: string | null;
  /** On the deciding machine. An account with several uses its first usable one. */
  readonly signIns: ReadonlyArray<AccountSignIn>;
  readonly readings: ReadonlyArray<UsageAccountReading>;
  /** Turned off for the thread's project or this machine. */
  readonly turnedOff: ReadonlySet<ProviderInstanceId>;
  readonly withoutModel: ReadonlySet<ProviderInstanceId>;
  /** Accounts whose memory folder for this pool cannot be used. */
  readonly withoutMemory: ReadonlySet<AccountKey>;
  readonly now: DateTime.Utc;
}

export interface PoolThread {
  readonly accountChoice?: ThreadAccountChoice | undefined;
  readonly accountMode?: ThreadAccountMode | undefined;
  readonly accountPool?: ThreadPoolChoice | undefined;
  readonly acceptedCrossings?: ReadonlyArray<ThreadCrossingAcceptance> | undefined;
}

export interface ThreadPoolInput {
  readonly book: AccountPoolBook;
  readonly environmentId: EnvironmentId;
  readonly provider: AccountProvider;
  readonly thread: Pick<PoolThread, "accountPool">;
  readonly parentPoolId: AccountPoolKey | null;
  readonly projectPoolId: AccountPoolKey | null;
}

/** A weekly limit of its own for `model`; false for limits of the whole account. */
const isOwnWindow = (id: string, model: string | null) =>
  !windowLimitsModel({ id }, null) && windowLimitsModel({ id }, model);

function windowsFor(
  reading: UsageAccountReading | undefined,
  model: string | null,
): ReadonlyArray<UsageWindowForecast> {
  if (reading === undefined) return [];
  // `blockingWindows` keeps only account-wide limits, so this model's own ones are added back.
  const own = reading.windows.filter(({ windowId }) => isOwnWindow(windowId, model));
  return [...own, ...blockingWindows(reading.windows)];
}

// A reading taken before a reset still reports the old period; the next one starts with use.
const currentWindow = (window: UsageWindowForecast, now: number): UsageWindowForecast =>
  window.resetsAt !== null && millis(window.resetsAt) <= now
    ? { ...window, usedPercent: 0, resetsAt: null }
    : window;

// Claude can name a family such as "fable"; any other id names exactly one model. A bracketed
// suffix such as "[1m]" only selects a context size of the same model.
function limitCovers(limit: ConfirmedLimit, model: string | null): boolean {
  if (limit.modelIds === null) return true;
  if (model === null) return false;
  if (limit.windowId !== null && isOwnWindow(limit.windowId, model)) return true;
  const plain = (id: string) => id.toLowerCase().replace(/\[[^\]]*\]$/, "");
  const name = plain(model);
  return limit.modelIds.some((id) => {
    const limited = plain(id);
    return (
      limited === name || (/^[a-z]+$/.test(limited) && name.split(/[^a-z]+/).includes(limited))
    );
  });
}

function allowanceOf(
  reading: UsageAccountReading | undefined,
  model: string | null,
  keep: AccountKeepAmount,
  now: number,
) {
  const windows = windowsFor(reading, model).map((window) => currentWindow(window, now));
  const weekly = windows.filter((window) => window.kind === "weekly");
  const ordering = weekly.find((window) => window.resetsAt !== null) ?? weekly[0];
  const low = windows.filter((window) => leftOf(window) <= keepPercent(keep));
  const confirmed = (reading?.confirmedLimits ?? []).filter(
    (limit) => millis(limit.until) > now && limitCovers(limit, model),
  );
  const blocking: ReadonlyArray<AccountLimit> = [
    ...confirmed.map(({ windowId, until }) => ({
      kind: windows.find((window) => window.windowId === windowId)?.kind ?? null,
      leftPercent: 0,
      resetsAt: until,
      state: "reached" as const,
    })),
    ...low.map((window) => ({
      kind: window.kind,
      leftPercent: leftOf(window),
      resetsAt: window.resetsAt,
      state: leftOf(window) <= 0 ? ("reached" as const) : ("kept" as const),
    })),
  ];
  const endOf = ({ resetsAt }: AccountLimit) => (resetsAt === null ? Infinity : millis(resetsAt));
  const last = [...blocking].sort((left, right) => endOf(right) - endOf(left))[0];
  const tightest = [...windows].sort((left, right) => leftOf(left) - leftOf(right))[0];
  const ends = blocking.map(({ resetsAt }) => resetsAt);
  const known = ends.flatMap((end) => (end === null ? [] : [millis(end)]));
  const limited = blocking.some(({ state }) => state === "reached");
  const block: AccountBlock | null = limited ? "limited" : last ? "keepReached" : null;
  const limit: AccountLimit | null =
    last ??
    (tightest
      ? {
          kind: tightest.kind,
          leftPercent: leftOf(tightest),
          resetsAt: tightest.resetsAt,
          state: "open",
        }
      : null);
  return {
    block,
    leftPercent: ordering === undefined ? null : leftOf(ordering),
    resetsAt: ordering?.resetsAt ?? null,
    backAt: known.length > 0 && known.length === ends.length ? utc(Math.max(...known)) : null,
    limit,
    headroom: windows.length === 0 ? null : Math.min(...windows.map(leftOf)) - keepPercent(keep),
    verified:
      windows.length > 0 &&
      windows.every(
        (window) => now - millis(window.observedAt) <= USAGE_STALE_AFTER_MINUTES * MINUTE,
      ),
  };
}

/** The sign-ins a machine kept to personal or work accounts may not use. */
export function signInsOutsideScope(
  book: AccountPoolBook,
  scope: MachineAccountScope,
  signIns: ReadonlyArray<AccountSignIn>,
) {
  const outside = new Set<ProviderInstanceId>();
  if (scope === "any") return outside;
  for (const { accountKey, instanceId, boundaryOverride } of signIns) {
    const owner = book.accounts.find((account) => account.key === accountKey)?.owner;
    const allowed = owner !== undefined && scope === (owner === "personal" ? "personal" : "work");
    if (!boundaryOverride && !allowed) outside.add(instanceId);
  }
  return outside;
}

function signInBlock(signIn: AccountSignIn, facts: PoolAccountFacts): AccountBlock | null {
  if (signIn.status === "mismatch") return "otherLogin";
  if (signIn.status === "signedOut" || signIn.status === "expired") return "signedOut";
  if (facts.turnedOff.has(signIn.instanceId)) return "notAllowedHere";
  if (facts.withoutModel.has(signIn.instanceId)) return "modelMissing";
  if (signIn.status === "unknown") return "checking";
  return signIn.eligibleForAutomatic ? null : "notAllowedHere";
}

const CLOSEST_TO_USABLE: ReadonlyArray<AccountBlock | null> = [
  null,
  "checking",
  "modelMissing",
  "notAllowedHere",
  "otherLogin",
  "signedOut",
];

function accountCandidate(
  facts: PoolAccountFacts,
  account: PoolBookAccount,
  place: Pick<PoolCandidate, "backup" | "order" | "keep">,
): PoolCandidate {
  const { accountKey, instanceId, block } = facts.signIns
    .filter((signIn) => signIn.accountKey === account.key)
    .map((signIn) => ({ ...signIn, block: signInBlock(signIn, facts) }))
    .sort(
      (left, right) =>
        CLOSEST_TO_USABLE.indexOf(left.block) - CLOSEST_TO_USABLE.indexOf(right.block),
    )[0] ?? { accountKey: account.key, instanceId: null, block: "signedOut" as const };
  const allowance = allowanceOf(
    facts.readings.find((reading) => reading.accountKey === account.key),
    facts.model,
    place.keep,
    millis(facts.now),
  );
  const lasting: AccountBlock | null =
    account.kind === "apiCredit"
      ? "kindUnsupported"
      : block !== null && block !== "checking"
        ? block
        : facts.withoutMemory.has(account.key)
          ? "memoryUnavailable"
          : null;
  return {
    accountKey,
    owner: account.owner,
    instanceId,
    backup: place.backup || account.kind === "apiCredit",
    order: place.order,
    keep: place.keep,
    ...allowance,
    // "checking" comes last, so it always means that nothing else is in the way.
    block: lasting ?? allowance.block ?? block,
    backAt: lasting === null ? allowance.backAt : null,
  };
}

const accountOf = (book: AccountPoolBook, key: AccountKey) =>
  book.accounts.find((account) => account.key === key && !account.existence.removed);

/** Rows of a deleted pool count for the pool that replaced it. */
function membershipRows(book: AccountPoolBook, poolId: AccountPoolKey) {
  const resolve = poolResolver(book);
  const pool = resolve(poolId);
  if (pool === undefined) return [];
  return book.memberships
    .filter((row) => resolve(row.poolId)?.id === pool.id)
    .sort(
      (left, right) =>
        Number(right.poolId === pool.id) - Number(left.poolId === pool.id) ||
        compareKeys(left.poolId, right.poolId),
    );
}

const activeMembership = (book: AccountPoolBook, poolId: AccountPoolKey, key: AccountKey) =>
  membershipRows(book, poolId).find((row) => row.accountKey === key && !row.existence.removed);

const ownersDiffer = (left: string | null | undefined, right: string | null | undefined) =>
  left != null && right != null && left !== right;

export function crossesOwner(
  book: AccountPoolBook,
  accountKey: AccountKey,
  poolId: AccountPoolKey,
): boolean {
  const account = book.accounts.find((row) => row.key === accountKey);
  const pool = poolResolver(book)(poolId) ?? book.pools.find((row) => row.id === poolId);
  return ownersDiffer(account?.owner, pool?.settings.owner);
}

function membershipAccepted(book: AccountPoolBook, row: PoolBookMembership, pool: PoolBookPool) {
  const accepted = row.existence.crossingAcceptedAt !== null;
  if (row.poolId === pool.id) return accepted;
  let source = book.pools.find((entry) => entry.id === row.poolId);
  const account = accountOf(book, row.accountKey);
  if (!accepted && source?.settings.owner !== account?.owner) return false;

  // membershipRows already resolved this path. A yes holds only between the owners it named.
  while (source && source.id !== pool.id) {
    if (source.settings.owner !== pool.settings.owner) return false;
    const next = source.existence.replacedBy;
    source = book.pools.find((entry) => entry.id === next);
  }
  return source !== undefined && pool.settings.owner !== null;
}

/** Whether a yes given for `target` still counts, judged by the owners in today's book. */
export function crossingAccepted(
  book: AccountPoolBook,
  thread: Pick<PoolThread, "accountPool" | "acceptedCrossings">,
  target: CrossingTarget,
): boolean {
  const recorded = book.pools.find((pool) => pool.id === thread.accountPool?.poolId);
  const current = recorded && poolResolver(book)(recorded.id);
  let fromOwner = recorded?.settings.owner;
  let toOwner: string | null | undefined;
  if (target._tag === "account") {
    if (current) {
      const member = activeMembership(book, current.id, target.accountKey);
      if (member && membershipAccepted(book, member, current)) return true;
      fromOwner = current.settings.owner;
    }
    toOwner = book.accounts.find((account) => account.key === target.accountKey)?.owner;
  } else {
    toOwner = book.pools.find((pool) => pool.id === target.poolId)?.settings.owner;
  }
  return (thread.acceptedCrossings ?? []).some(
    (saved) =>
      saved.fromOwner === fromOwner &&
      saved.toOwner === toOwner &&
      (target._tag === "account"
        ? saved.target._tag === "account" && saved.target.accountKey === target.accountKey
        : saved.target._tag === "pool" && saved.target.poolId === target.poolId),
  );
}

export function poolCandidates(
  input: PoolAccountFacts & { readonly poolId: AccountPoolKey; readonly keep?: AccountKeepAmount },
): ReadonlyArray<PoolCandidate> {
  const { book } = input;
  const pool = poolResolver(book)(input.poolId);
  if (pool === undefined) return [];
  const members = new Map<AccountKey, PoolCandidate>();
  for (const row of membershipRows(book, pool.id)) {
    const account = accountOf(book, row.accountKey);
    if (row.existence.removed || members.has(row.accountKey) || account === undefined) continue;
    const { backup, order, keep } = row.settings;
    const candidate = accountCandidate(input, account, {
      backup,
      order,
      keep: input.keep ?? keep ?? pool.settings.keep,
    });
    // Two machines can each add the first account of an empty pool; the merge then keeps one
    // owner, and nobody was asked about the other's account.
    const unasked =
      crossesOwner(book, account.key, pool.id) && !membershipAccepted(book, row, pool);
    members.set(
      account.key,
      unasked ? { ...candidate, block: "notAllowedHere", backAt: null } : candidate,
    );
  }
  return [...members.values()];
}

const mostLeftFirst = (left: PoolCandidate, right: PoolCandidate) =>
  Number(right.verified) - Number(left.verified) ||
  (right.leftPercent ?? -1) - (left.leftPercent ?? -1) ||
  compareKeys(left.accountKey, right.accountKey);

const soonestResetFirst = (left: PoolCandidate, right: PoolCandidate) => {
  if (left.backup !== right.backup) return left.backup ? 1 : -1;
  if (left.backup)
    return left.order - right.order || compareKeys(left.accountKey, right.accountKey);
  const leftReset = resetPeriod(left.resetsAt);
  const rightReset = resetPeriod(right.resetsAt);
  if (leftReset !== rightReset) {
    if (leftReset === null) return 1;
    if (rightReset === null) return -1;
    return leftReset - rightReset;
  }
  return mostLeftFirst(left, right);
};

/** Takes accounts soonest reset first. Those within a day of a group's first tie. */
function mostLeftPerDay(soonest: ReadonlyArray<PoolCandidate>): PoolCandidate[] {
  const result: PoolCandidate[] = [];
  for (let rest = soonest; rest.length > 0;) {
    const start = rest[0]!.resetsAt;
    if (!start) return [...result, ...rest];
    const later = rest.findIndex(
      ({ resetsAt }) => !resetsAt || millis(resetsAt) - millis(start) > SAME_RESET,
    );
    const day = later === -1 ? rest : rest.slice(0, later);
    result.push(...[...day].sort(mostLeftFirst));
    rest = rest.slice(day.length);
  }
  return result;
}

export function orderPool(candidates: ReadonlyArray<PoolCandidate>): ReadonlyArray<PoolCandidate> {
  const ordered = [...candidates].sort(soonestResetFirst);
  const ties = ({ backup, block }: PoolCandidate) => !backup && block === null;
  // A day's tie only trades places among one owner's usable accounts, so no other owner moves up.
  const queues = new Map<string, PoolCandidate[]>();
  for (const owner of new Set(ordered.filter(ties).map((candidate) => candidate.owner))) {
    const own = ordered.filter((candidate) => ties(candidate) && candidate.owner === owner);
    queues.set(owner, mostLeftPerDay(own));
  }
  return ordered.map((candidate) =>
    ties(candidate) ? queues.get(candidate.owner)!.shift()! : candidate,
  );
}

export function choosePoolAccount(candidates: ReadonlyArray<PoolCandidate>): PoolCandidate | null {
  return orderPool(candidates).find((candidate) => candidate.block === null) ?? null;
}

const nearlyFull = ({ headroom }: PoolCandidate) =>
  headroom !== null && headroom < NEARLY_FULL_POINTS;

/** Where a running chat moves: the first choice, or a roomier account of its kind. */
function chooseMoveAccount(candidates: ReadonlyArray<PoolCandidate>): PoolCandidate | null {
  const open = orderPool(candidates).filter((candidate) => candidate.block === null);
  const first = open[0];
  if (!first) return null;
  // Only its own kind, so this never reaches a Backup or another owner's account sooner.
  const peers = open.filter(
    (candidate) => candidate.backup === first.backup && candidate.owner === first.owner,
  );
  const roomy = peers.find((candidate) => !nearlyFull(candidate));
  return (
    roomy ?? peers.reduce((most, peer) => (peer.headroom! > most.headroom! ? peer : most), first)
  );
}

function matchThreadPool(input: ThreadPoolInput) {
  const { book, provider, environmentId } = input;
  const resolve = poolResolver(book);
  const { accountPool } = input.thread;
  const machine = book.machineDefaults.find(
    (row) => row.environmentId === environmentId && row.provider === provider,
  );
  const named: ReadonlyArray<ThreadPoolChoice | null | undefined> = [
    accountPool,
    input.parentPoolId && { poolId: input.parentPoolId, from: "parent" },
    input.projectPoolId && { poolId: input.projectPoolId, from: "project" },
    machine && { poolId: machine.poolId, from: "machine" },
  ];
  // The first deleted pool on the way is the one the conversation was meant for.
  let deleted: PoolBookPool | null = null;
  for (const choice of named) {
    if (!choice) continue;
    const recorded = book.pools.find((pool) => pool.id === choice.poolId);
    if (recorded?.provider !== provider) continue;
    if (recorded.existence.removed) deleted ??= recorded;
    const pool = resolve(recorded.id);
    if (pool?.provider !== provider) continue;
    return { pool, deleted, choice: { ...choice, poolId: pool.id } };
  }
  return null;
}

export function resolveThreadPool(input: ThreadPoolInput): ThreadPoolChoice | null {
  return matchThreadPool(input)?.choice ?? null;
}

/** The pool of a thread that has started: the recorded one, else the primary pool of its account. */
export function startedThreadPool(
  book: AccountPoolBook,
  thread: Pick<PoolThread, "accountPool">,
  accountKey: AccountKey | null,
): ThreadPoolChoice | undefined {
  if (thread.accountPool) return thread.accountPool;
  const primary = accountKey === null ? undefined : primaryPools(book).get(accountKey);
  return primary && { poolId: primary.id, from: "account" };
}

export type PoolTurnPlan = (
  | { readonly _tag: "stay" }
  | {
      readonly _tag: "move";
      readonly to: PoolCandidate;
      /** Null when the thread starts and had no account before. */
      readonly cause: AccountSwitchCause | null;
    }
  | { readonly _tag: "wait"; readonly wait: AccountRunWait }
) & {
  /** The thread's pick or return is over; store Automatic so it does not come back later. */
  readonly endsChoice?: true;
};

export interface PoolTurnInput extends PoolAccountFacts, ThreadPoolInput {
  readonly thread: PoolThread;
  /** Null for a thread that has not started. */
  readonly currentAccountKey: AccountKey | null;
  readonly lastRunEndedAt: DateTime.Utc | null;
  /** Work the last turn started is still running on the current account. */
  readonly backgroundWork: boolean;
  /**
   * Set when this run continues one that a confirmed limit stopped. `alreadyMoved` is true when
   * that run was itself a move away from a limit. A past `until` no longer counts.
   */
  readonly midTurnLimit: {
    readonly alreadyMoved: boolean;
    readonly until: DateTime.Utc | null;
    /** On retries, preserve the wait at the second stop. Fresh readings lose expired limits. */
    readonly wait?: {
      readonly until: DateTime.Utc | null;
      readonly blockedAccountKeys: ReadonlySet<AccountKey>;
    };
  } | null;
  /**
   * When the person made the thread's choice. It tells an account removed from the pool since
   * then from a former member picked again; when null, any removal ends the pick.
   */
  readonly choiceMadeAt: DateTime.Utc | null;
}

const STAY: PoolTurnPlan = { _tag: "stay" };

const move = (to: PoolCandidate, cause: AccountSwitchCause | null): PoolTurnPlan => ({
  _tag: "move",
  to,
  cause,
});

const waitFor = (
  reason: AccountRunWait["reason"],
  accountKey: AccountKey | null = null,
  until: DateTime.Utc | null = null,
  canSpendKept = false,
): PoolTurnPlan => ({ _tag: "wait", wait: { reason, accountKey, until, canSpendKept } });

const WAIT_REASONS: ReadonlyArray<
  readonly [AccountRunWait["reason"], ReadonlyArray<AccountBlock | null>]
> = [
  ["limit", ["limited", "keepReached"]],
  ["memoryUnavailable", ["memoryUnavailable"]],
  ["modelMissing", ["modelMissing"]],
  ["checking", ["checking"]],
  ["signedOut", ["signedOut"]],
  ["otherLogin", ["otherLogin"]],
  ["notAllowedHere", ["notAllowedHere", null]],
  ["kindUnsupported", ["kindUnsupported"]],
];

function waitForAny(candidates: ReadonlyArray<PoolCandidate>): PoolTurnPlan {
  const reason =
    WAIT_REASONS.find(([, blocks]) =>
      candidates.some(({ block }) => blocks.includes(block)),
    )?.[0] ?? "emptyPool";
  const first = candidates
    .filter((candidate) => candidate.backAt !== null)
    .sort(
      (left, right) =>
        millis(left.backAt!) - millis(right.backAt!) ||
        compareKeys(left.accountKey, right.accountKey),
    )[0];
  const only = candidates.length === 1 && candidates[0]!.block !== null ? candidates[0]! : null;
  return waitFor(
    reason,
    (first ?? only)?.accountKey ?? null,
    first?.backAt ?? null,
    candidates.some((candidate) => candidate.block === "keepReached"),
  );
}

function causeOfBlock(block: AccountBlock | null): AccountSwitchCause {
  switch (block) {
    case "signedOut":
    case "otherLogin":
      return "signInLost";
    case "modelMissing":
    case "limited":
    case "keepReached":
    case "memoryUnavailable":
      return block;
    default:
      return "notAllowedHere";
  }
}

function pinnedWait(target: PoolCandidate | null, accountKey: AccountKey): PoolTurnPlan {
  const block = target?.block;
  switch (block) {
    case "limited":
      return waitFor("pinnedLimit", accountKey, target?.backAt ?? null);
    case "signedOut":
      return waitFor("pinnedSignedOut", accountKey);
    case undefined:
    case null:
    case "keepReached":
      return waitFor("removedFromPool", accountKey);
    default:
      return waitFor(block, accountKey);
  }
}

export function planPoolTurn(input: PoolTurnInput): PoolTurnPlan {
  const { book, currentAccountKey, midTurnLimit } = input;
  const now = millis(input.now);
  const match = matchThreadPool(input);
  const pool = match?.pool ?? null;
  const thread = { ...input.thread, accountPool: match?.choice ?? input.thread.accountPool };
  if (match?.deleted && ownersDiffer(match.deleted.settings.owner, match.pool.settings.owner)) {
    const before = { ...thread, accountPool: { ...match.choice, poolId: match.deleted.id } };
    if (!crossingAccepted(book, before, { _tag: "pool", poolId: match.pool.id })) {
      return waitFor("crossingNeedsYes");
    }
  }

  const limitedMidTurn =
    midTurnLimit !== null && (midTurnLimit.until === null || millis(midTurnLimit.until) > now);
  const withMidTurnLimit = (candidate: PoolCandidate): PoolCandidate => {
    if (!limitedMidTurn || candidate.accountKey !== currentAccountKey) return candidate;
    const ends = [midTurnLimit.until, candidate.backAt].flatMap((end) =>
      end ? [millis(end)] : [],
    );
    return {
      ...candidate,
      block: "limited",
      backAt: ends.length === 0 ? null : utc(Math.max(...ends)),
    };
  };
  const single = (accountKey: AccountKey, keep?: AccountKeepAmount): PoolCandidate | null => {
    const account = accountOf(book, accountKey);
    if (account === undefined || account.provider !== input.provider) return null;
    const member = pool && activeMembership(book, pool.id, accountKey)?.settings;
    return withMidTurnLimit(
      accountCandidate(input, account, {
        backup: member?.backup ?? false,
        order: member?.order ?? 0,
        keep: keep ?? (member && pool ? (member.keep ?? pool.settings.keep) : DEFAULT_KEEP),
      }),
    );
  };
  const needsYes = (accountKey: AccountKey) =>
    thread.accountPool !== undefined &&
    crossesOwner(book, accountKey, thread.accountPool.poolId) &&
    !crossingAccepted(book, thread, { _tag: "account", accountKey });
  const choice = threadAccountChoice(thread);
  const removedFromPool = (accountKey: AccountKey) => {
    const rows = pool
      ? membershipRows(book, pool.id).filter((row) => row.accountKey === accountKey)
      : [];
    const pickedAt =
      choice._tag === "picked" && choice.accountKey === accountKey ? input.choiceMadeAt : null;
    return (
      rows.every((row) => row.existence.removed) &&
      rows.some((row) => pickedAt === null || row.existence.stamp.at > millis(pickedAt))
    );
  };
  const canStayOn = (candidate: PoolCandidate) =>
    candidate.accountKey === currentAccountKey &&
    // Every sign-in is unchecked after a restart, which is no lost sign-in to move away from.
    (candidate.block === null || candidate.block === "checking");
  /** The turn while background work holds the thread; null when nothing holds it. */
  const held = (): PoolTurnPlan | null => {
    if (!input.backgroundWork || currentAccountKey === null) return null;
    if (removedFromPool(currentAccountKey)) return waitFor("backgroundWork", currentAccountKey);
    const here = single(currentAccountKey);
    return here && (canStayOn(here) || here.block === "keepReached")
      ? STAY
      : waitFor("backgroundWork", currentAccountKey, here?.backAt ?? null);
  };

  if (choice._tag === "pinned") {
    const { accountKey } = choice;
    if (needsYes(accountKey)) return waitFor("crossingNeedsYes", accountKey);
    const target = single(accountKey, NO_KEEP);
    if (target && canStayOn(target)) return STAY;
    if (accountKey !== currentAccountKey && target?.block === null) {
      return input.backgroundWork ? waitFor("backgroundWork", accountKey) : move(target, "pinned");
    }
    return pinnedWait(target, accountKey);
  }

  let ends = false;
  const plan = (result: PoolTurnPlan): PoolTurnPlan =>
    ends ? { ...result, endsChoice: true } : result;

  if (choice._tag === "picked") {
    const { accountKey } = choice;
    const target = single(accountKey, choice.spendKept ? NO_KEEP : undefined);
    ends =
      target === null ||
      removedFromPool(accountKey) ||
      ["signedOut", "otherLogin", "limited", "keepReached"].includes(target.block ?? "");
    if (!ends && target) {
      if (needsYes(accountKey)) return waitFor("crossingNeedsYes", accountKey);
      if (canStayOn(target)) return STAY;
      if (target.block === null) return held() ?? move(target, "picked");
    }
  }

  const candidates = pool
    ? poolCandidates({ ...input, poolId: pool.id }).map(withMidTurnLimit)
    : [];
  const returning = choice._tag === "returnAtReset" && millis(choice.at) <= now ? choice : null;
  if (returning && returning.accountKey === currentAccountKey) ends = true;

  const hold = held();
  if (hold) return plan(hold);

  const switches = pool?.settings.switchAutomatically ?? true;
  if (switches && limitedMidTurn && midTurnLimit.alreadyMoved) {
    const { wait } = midTurnLimit;
    const elapsed = wait?.until != null && millis(wait.until) <= now;
    const stoppedAt = input.lastRunEndedAt;
    const returned = candidates.some(({ accountKey, block, keep }) => {
      if (block !== null) return false;
      if (wait) return wait.blockedAccountKeys.has(accountKey);
      if (stoppedAt === null) return false;
      const reading = input.readings.find((entry) => entry.accountKey === accountKey);
      return allowanceOf(reading, input.model, keep, millis(stoppedAt)).block !== null;
    });
    if (!elapsed && !returned) {
      const waiting = candidates.filter(
        ({ block }) => block === "limited" || block === "keepReached",
      );
      return plan(
        waiting.length > 0
          ? waitForAny(waiting)
          : waitFor("limit", currentAccountKey, midTurnLimit.until),
      );
    }
  }

  if (returning && !ends) {
    const target = candidates.find(({ accountKey }) => accountKey === returning.accountKey);
    if (target?.block === null) {
      ends = true;
      return plan(move(target, "returnedAfterReset"));
    }
  }

  const here = candidates.find(({ accountKey }) => accountKey === currentAccountKey);
  if (!switches && currentAccountKey !== null) {
    if (!here && removedFromPool(currentAccountKey))
      return plan(
        candidates.length === 0
          ? waitFor("emptyPool")
          : waitFor("removedFromPool", currentAccountKey),
      );
    const current = here ?? single(currentAccountKey);
    if (!current) return plan(waitFor("signedOut", currentAccountKey));
    if (!here && needsYes(currentAccountKey))
      return plan(waitFor("crossingNeedsYes", currentAccountKey));
    return plan(canStayOn(current) ? STAY : waitForAny([current]));
  }

  const pickedHere = choice._tag === "picked" && choice.accountKey === currentAccountKey;
  if (here === undefined) {
    const open = switches ? candidates : candidates.filter((candidate) => !candidate.backup);
    const to = currentAccountKey === null ? choosePoolAccount(open) : chooseMoveAccount(open);
    if (to === null) return plan(waitForAny(open.length > 0 ? open : candidates));
    if (currentAccountKey === null) return plan(move(to, null));
    const outside = single(currentAccountKey);
    if (outside === null || removedFromPool(currentAccountKey))
      return plan(move(to, "removedFromPool"));
    if (!pickedHere) return plan(move(to, "poolChanged"));
    return plan(move(to, limitedMidTurn ? "limitedMidTurn" : causeOfBlock(outside.block)));
  }

  const runs = canStayOn(here);
  const best = choosePoolAccount(candidates);
  const cause = ((): AccountSwitchCause | null => {
    if (limitedMidTurn) return "limitedMidTurn";
    if (here.backup && !pickedHere && best?.backup === false) return "leftBackup";
    if (!runs) return causeOfBlock(here.block);
    const idle =
      input.provider === "claudeAgent" &&
      input.lastRunEndedAt !== null &&
      now - millis(input.lastRunEndedAt) > CLAUDE_CACHE_IDLE;
    return idle && here.block === null ? "cacheExpired" : null;
  })();
  if (cause === null || best === here) return plan(STAY);
  if (best === null) return plan(runs ? STAY : waitForAny(candidates));
  const to = chooseMoveAccount(candidates)!;
  // An idle chat moves only to save allowance, so never from a running account to a nearly full one.
  if (to === here || (cause === "cacheExpired" && nearlyFull(to))) return plan(STAY);
  if (choice._tag === "returnAtReset" && to.accountKey === choice.accountKey) ends = true;
  return plan(move(to, cause));
}

/**
 * The accounts a pool runs on over the next week, if everything using the pool now moves together
 * and keeps its pace. An account can appear again after its limits reset.
 */
export function forecastPoolRuns(
  input: PoolAccountFacts & { readonly poolId: AccountPoolKey },
): ReadonlyArray<{ readonly accountKey: AccountKey; readonly from: DateTime.Utc }> {
  const pool = poolResolver(input.book)(input.poolId);
  if (pool === undefined) return [];
  const members = new Set(poolCandidates(input).map((candidate) => candidate.accountKey));
  const paces = new Map<string, number>();
  for (const reading of input.readings) {
    if (!members.has(reading.accountKey)) continue;
    for (const { windowId, pointsPerHour } of windowsFor(reading, input.model)) {
      paces.set(windowId, (paces.get(windowId) ?? 0) + (pointsPerHour ?? 0));
    }
  }

  const runs: Array<{ readonly accountKey: AccountKey; readonly from: DateTime.Utc }> = [];
  const horizon = millis(input.now) + FORECAST_HORIZON;
  let readings = input.readings;
  let at = millis(input.now);
  let current: AccountKey | null = null;
  for (let step = 0; step < FORECAST_MAX_STEPS && at < horizon; step++) {
    const all = poolCandidates({ ...input, readings, now: utc(at) });
    const candidates = pool.settings.switchAutomatically
      ? all
      : all.filter((candidate) => !candidate.backup);
    const best: PoolCandidate | null =
      current === null ? choosePoolAccount(candidates) : chooseMoveAccount(candidates);
    if (best === null) {
      const back = candidates.flatMap(({ backAt }) => (backAt ? [millis(backAt)] : []));
      if (back.length === 0) break;
      at = Math.min(...back);
      current = null;
      continue;
    }
    const here = candidates.find((candidate) => candidate.accountKey === current);
    const running: PoolCandidate =
      here?.block === null && (!here.backup || best.backup) ? here : best;
    if (running.accountKey !== current) {
      runs.push({ accountKey: running.accountKey, from: utc(at) });
      current = running.accountKey;
    }
    // Without automatic moves, only new threads go elsewhere, so what follows is not a sequence.
    if (!pool.settings.switchAutomatically) break;

    const reading = readings.find((entry) => entry.accountKey === current);
    const keep = keepPercent(running.keep);
    const windows = windowsFor(reading, input.model).map((window) => {
      const open = currentWindow(window, at);
      return open.resetsAt === null && open.windowDurationMins
        ? { ...open, resetsAt: utc(at + open.windowDurationMins * MINUTE) }
        : open;
    });
    const events = windows.flatMap((window) => {
      const pace = paces.get(window.windowId) ?? 0;
      return [
        ...(pace > 0 ? [at + Math.ceil(((leftOf(window) - keep) / pace) * HOUR)] : []),
        ...(window.resetsAt ? [millis(window.resetsAt)] : []),
      ];
    });
    if (running.backup) {
      for (const { backup, backAt } of candidates) {
        if (!backup && backAt) events.push(millis(backAt));
      }
    }
    if (events.length === 0) break;
    const next = Math.max(at + 1, Math.min(...events));
    const burned = new Map(
      windows.map((window) => {
        const left = leftOf(window) - ((paces.get(window.windowId) ?? 0) * (next - at)) / HOUR;
        return [window.windowId, { ...window, usedPercent: Math.min(100, 100 - left) }] as const;
      }),
    );
    readings = readings.map((entry) =>
      entry === reading
        ? { ...entry, windows: entry.windows.map((w) => burned.get(w.windowId) ?? w) }
        : entry,
    );
    at = next;
  }
  return runs;
}
