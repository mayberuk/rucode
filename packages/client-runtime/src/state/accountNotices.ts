import type { AccountPoolBook } from "@t3tools/contracts/accountPools";
import {
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  type AccountRunWait,
  type AccountSwitchRecord,
} from "@t3tools/contracts/accountSwitching";
import type { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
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
import {
  candidateState,
  poolStoppedText,
  type AccountPoolWords,
  type AccountState,
} from "./accountPoolText.ts";
import type { ContextWindowSnapshot } from "./contextWindow.ts";

type WaitingThread = PoolThread & { readonly accountWait?: AccountRunWait | undefined };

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

/** The accounts the wait is about, when the readings agree with the server that none can run. */
function waitingRows(input: PoolTurnInput, wait: AccountRunWait, poolId: AccountPoolKey | null) {
  if (poolId === null) return null;
  if (wait.reason === "limit") {
    const rows = orderPool(poolCandidates({ ...input, poolId }));
    const stopped = rows.some((row) => row.block === "limited" || row.block === "keepReached");
    return stopped && rows.every((row) => row.block !== null) ? rows : null;
  }
  if (wait.reason !== "pinnedLimit") return null;
  // A pin runs past the amount the pool keeps, so only a real limit counts.
  const rows = poolCandidates({ ...input, poolId, keep: { _tag: "percent", left: 0 } }).filter(
    (row) => row.accountKey === wait.accountKey && row.limit && row.limit.state !== "open",
  );
  return rows.length ? rows : null;
}

/** Why the pool a thread waits for can't run it; null when the wait's own words say enough. */
export function waitCauseText(
  input: PoolTurnInput,
  wait: AccountRunWait,
  names: { readonly pool: string; readonly machine: string },
  words: Pick<AccountPoolWords, "resolve">,
) {
  const rows =
    wait.reason === "limit" && waitingRows(input, wait, resolveThreadPool(input)?.poolId ?? null);
  return rows ? poolStoppedText(rows, names, words).cause : null;
}

function waitingNotice(input: PoolTurnInput, wait: AccountRunWait) {
  const poolId = resolveThreadPool(input)?.poolId ?? null;
  const pinned = input.thread.accountChoice?._tag === "pinned";
  return {
    _tag: "ready",
    banner: {
      _tag: "waits",
      poolId,
      wait,
      pinned,
      rows: waitingRows(input, wait, poolId),
      useLast: waitReserve(input, wait, poolId),
      unpinTo: pinned ? unpinTarget(input, wait.accountKey) : null,
    },
  } as const;
}

/** Why the current account can't take the next turn; null when nothing is wrong with it. */
function leavingState(input: PoolTurnInput, from: AccountKey): AccountState | null {
  const poolId = resolveThreadPool(input)?.poolId;
  const row =
    poolId &&
    poolCandidates({ ...input, poolId }).find((candidate) => candidate.accountKey === from);
  // The readings can still show some left after the provider stopped the turn.
  if (input.midTurnLimit && row?.block !== "limited") return "limited";
  return row && row.block !== null ? candidateState(row) : null;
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
  if (poolUnrecorded(input)) return { _tag: "ready", banner: null } as const;
  const plan = planPoolTurn(input);
  if (plan._tag === "wait") return waitingNotice(input, plan.wait);
  const from = input.currentAccountKey;
  if (plan._tag === "stay" || from === null) {
    return { _tag: "ready", banner: null } as const;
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
      state: leavingState(input, from),
      useLast: plan.cause === "keepReached" ? useLast(input, from) : null,
      shorten,
    },
  } as const;
}

function accountName(book: AccountPoolBook, key: AccountKey | null | undefined) {
  return book.accounts.find((account) => account.key === key)?.settings.name ?? null;
}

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
  const { accountChoice, accountPool } = input.thread;
  return {
    _tag: "ready",
    row: {
      wait,
      pinned: accountChoice?._tag === "pinned",
      poolId: accountPool?.poolId ?? null,
      name: accountName(input.book, wait.accountKey),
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
