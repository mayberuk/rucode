import {
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  type AccountKey,
  type AccountPoolBook,
  type AccountPoolKey,
  type AccountRunWait,
  type AccountSwitchRecord,
} from "@t3tools/contracts";
import {
  orderPool,
  planPoolTurn,
  poolCandidates,
  resolveThreadPool,
  type PoolThread,
  type PoolTurnInput,
} from "@t3tools/shared/accountPools";
import {
  accountLeftPercent,
  accountViewIssue,
  poolUnrecorded,
  type AccountViewInput,
} from "./accountMenu.ts";
import type { ContextWindowSnapshot } from "./contextWindow.ts";

type WaitingThread = PoolThread & { readonly accountWait?: AccountRunWait | undefined };

const waitBanners = {
  limit: ["poolAtLimit", ["chooseAccount"]],
  pinnedLimit: ["pinnedWait", ["unpin"]],
  pinnedSignedOut: ["pinnedWait", ["signIn", "unpin"]],
  signedOut: ["noSignIn", ["signIn"]],
  emptyPool: ["emptyPool", ["addAccount"]],
  removedFromPool: ["emptyPool", ["addAccount"]],
  otherLogin: ["noSignIn", ["signIn"]],
  checking: ["noSignIn", ["signIn"]],
  notAllowedHere: ["noSignIn", ["signIn"]],
  kindUnsupported: ["noSignIn", ["signIn"]],
  modelMissing: ["modelMissing", ["chooseModel"]],
  backgroundWork: ["backgroundWork", []],
  memoryUnavailable: ["memoryUnavailable", ["retry"]],
  crossingNeedsYes: ["crossingNeedsYes", ["chooseAccount"]],
  spending: ["spending", []],
} as const satisfies Record<AccountRunWait["reason"], readonly [string, readonly string[]]>;

function useLast(input: PoolTurnInput, accountKey: AccountKey) {
  const percent = accountLeftPercent(input, accountKey);
  return percent !== null && percent > 0
    ? ({ _tag: "useLast", accountKey, percent } as const)
    : null;
}

function waitReserve(input: PoolTurnInput, wait: AccountRunWait, poolId: AccountPoolKey | null) {
  if (!wait.canSpendKept || poolId === null) return null;
  // The first account to reset can be empty while a different one has something left.
  const held = orderPool(poolCandidates({ ...input, poolId })).filter(
    (row) => row.block === "keepReached",
  );
  const account = held.find((row) => row.accountKey === wait.accountKey) ?? held[0];
  return account ? useLast(input, account.accountKey) : null;
}

/** Where the thread would go without its pin; null when it would still wait. */
function unpinTarget(input: PoolTurnInput, pinned: AccountKey | null) {
  const plan = planPoolTurn({
    ...input,
    thread: { ...input.thread, accountChoice: { _tag: "automatic" } },
  });
  // The server's wait outranks a reading that still shows room on the pinned account.
  return plan._tag === "move" && plan.to.accountKey !== pinned ? plan.to.accountKey : null;
}

/** The pinned account's candidate when the readings show the limit it waits on. */
function pinnedBlock(input: PoolTurnInput, wait: AccountRunWait, poolId: AccountPoolKey | null) {
  if (wait.reason !== "pinnedLimit" || poolId === null) return null;
  const row = poolCandidates({ ...input, poolId, keep: { _tag: "percent", left: 0 } }).find(
    (candidate) => candidate.accountKey === wait.accountKey,
  );
  return row?.limit && row.limit.state !== "open" ? row : null;
}

function waitingNotice(input: PoolTurnInput, wait: AccountRunWait) {
  const [tag, actions] = waitBanners[wait.reason];
  const poolId = resolveThreadPool(input)?.poolId ?? null;
  const signIn = wait.reason === "signedOut" || wait.reason === "pinnedSignedOut";
  return {
    _tag: "ready",
    banner: {
      _tag: tag,
      poolId,
      environmentId: input.environmentId,
      wait,
      actions,
      useLast: waitReserve(input, wait, poolId),
      ...(tag === "pinnedWait" && {
        unpinTo: unpinTarget(input, wait.accountKey),
        blocked: pinnedBlock(input, wait, poolId),
      }),
    },
    waitingBox: {
      action: "queue",
      line: signIn
        ? "sendsAfterSignIn"
        : (wait.reason === "limit" || wait.reason === "pinnedLimit") &&
            wait.accountKey !== null &&
            wait.until !== null
          ? "sendsWhenBack"
          : "reason",
      wait,
    },
  } as const;
}

export function threadAccountNotice(
  input: PoolTurnInput &
    AccountViewInput & {
      readonly draft?: boolean;
      readonly thread: WaitingThread;
      readonly conversation: Pick<ContextWindowSnapshot, "usedTokens"> | null;
      readonly shortenedSinceLastTurn: boolean;
    },
) {
  const issue = accountViewIssue(input);
  if (issue) return issue;
  if (input.thread.accountWait) return waitingNotice(input, input.thread.accountWait);
  if (poolUnrecorded(input)) return { _tag: "ready", banner: null, waitingBox: null } as const;
  const plan = planPoolTurn(input);
  if (plan._tag === "wait") return waitingNotice(input, plan.wait);
  const from = input.currentAccountKey;
  if (plan._tag === "stay" || from === null) {
    return { _tag: "ready", banner: null, waitingBox: null } as const;
  }

  const estimatedTokens = input.conversation?.usedTokens ?? null;
  const shorten =
    estimatedTokens !== null &&
    estimatedTokens >= DEFAULT_ACCOUNT_SWITCHING_SETTINGS.compactOverTokens &&
    !input.shortenedSinceLastTurn &&
    planPoolTurn({
      ...input,
      thread: { ...input.thread, accountChoice: { _tag: "pinned", accountKey: from } },
    })._tag === "stay"
      ? ({ message: "/compact", estimatedTokens } as const)
      : null;
  return {
    _tag: "ready",
    banner: {
      _tag: "nextTurnMoves",
      from,
      to: plan.to.accountKey,
      cause: plan.cause,
      percent: accountLeftPercent(input, from),
      useLast: plan.cause === "keepReached" ? useLast(input, from) : null,
      shorten,
    },
    waitingBox: null,
  } as const;
}

function accountName(book: AccountPoolBook, key: AccountKey | null) {
  return book.accounts.find((account) => account.key === key)?.settings.name ?? null;
}

const WAITS_ON_AN_ACCOUNT: ReadonlySet<AccountRunWait["reason"]> = new Set([
  "limit",
  "pinnedLimit",
  "signedOut",
  "pinnedSignedOut",
]);

export function accountWaitRow(
  input: AccountViewInput & {
    readonly book: AccountPoolBook;
    readonly thread: WaitingThread;
  },
) {
  const issue = accountViewIssue(input);
  if (issue) return issue;
  const wait = input.thread.accountWait;
  if (!wait) return { _tag: "ready", row: null } as const;
  // The other waits record the bound account, which is not what the thread is waiting for.
  const { accountKey, until } = WAITS_ON_AN_ACCOUNT.has(wait.reason)
    ? wait
    : { accountKey: null, until: null };
  return {
    _tag: "ready",
    row: {
      _tag: accountKey === null ? "waiting" : until === null ? "waitsFor" : "waitsUntil",
      accountKey,
      name: accountName(input.book, accountKey),
      until,
    },
  } as const;
}

function markerLine(record: AccountSwitchRecord, owner: string | undefined) {
  if (
    record.cause === "limitedMidTurn" ||
    (record.cause === undefined && record.reason === "limited")
  )
    return "continued";
  const trigger = record.cause === "cacheExpired" ? null : record.trigger;
  if (record.crossedOwner && owner?.startsWith("org:"))
    return trigger ? "companyAccount" : "movedToCompany";
  if (record.method === "summaryHandoff") return trigger ? "summary" : "movedWithSummary";
  if (!trigger) return "moved";
  return Math.round(trigger.leftPercent) === 0 ? "reachedLimit" : "downTo";
}

export function accountMoveMarker(
  input: AccountViewInput & {
    readonly book: AccountPoolBook;
    readonly record: AccountSwitchRecord;
  },
) {
  const issue = accountViewIssue(input);
  if (issue) return issue;
  const { book, record } = input;
  const to = book.accounts.find((account) => account.key === record.toAccountKey);
  return {
    _tag: "ready",
    line: markerLine(record, to?.owner),
    from: { accountKey: record.fromAccountKey, name: accountName(book, record.fromAccountKey) },
    to: { accountKey: record.toAccountKey, name: to?.settings.name ?? null },
    reason: record.cause ?? record.reason,
    record,
  } as const;
}
