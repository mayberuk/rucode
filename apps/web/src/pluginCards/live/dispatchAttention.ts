import type {
  PluginCardId,
  PluginLiveDecision,
  PluginLiveState,
  ThreadId,
} from "@t3tools/contracts";

/** A dispatch decision that waits on a person and can be answered in one thread. */
export interface ThreadDispatchDecision {
  readonly cardId: PluginCardId;
  readonly decisionId: string;
  readonly initiative: string | null;
  readonly question: string;
  readonly raisedAt: string;
  /** Every waiting decision answerable in the same thread. */
  readonly cardIds: ReadonlyArray<PluginCardId>;
}

export interface DispatchAttention {
  /** Oldest waiting decision per thread, keyed by the thread that can answer it. */
  readonly decisionByThreadId: ReadonlyMap<ThreadId, ThreadDispatchDecision>;
  /** Waiting decisions that no thread can answer; drives the Board entry's dot. */
  readonly unthreadedDecisionCount: number;
}

export const EMPTY_DISPATCH_ATTENTION: DispatchAttention = {
  decisionByThreadId: new Map(),
  unthreadedDecisionCount: 0,
};

// A server from before the field existed sent only the inputs it was computed from.
const decisionWaits = (decision: PluginLiveDecision) =>
  decision.waitsOnPerson ?? (decision.needsPerson || decision.applyAfter === null);

function isOlder(left: PluginLiveDecision, right: PluginLiveDecision): boolean {
  const leftAt = Date.parse(left.raisedAt);
  const rightAt = Date.parse(right.raisedAt);
  if (Number.isFinite(leftAt) && Number.isFinite(rightAt) && leftAt !== rightAt) {
    return leftAt < rightAt;
  }
  return left.cardId < right.cardId;
}

export function deriveDispatchAttention(
  state: PluginLiveState | null | undefined,
): DispatchAttention {
  if (state === null || state === undefined) return EMPTY_DISPATCH_ATTENTION;
  const byThread = new Map<
    ThreadId,
    { oldest: PluginLiveDecision; cardIds: Array<PluginCardId> }
  >();
  let unthreaded = 0;
  for (const decision of state.decisions) {
    if (!decisionWaits(decision)) continue;
    if (decision.threadId === null) {
      unthreaded++;
      continue;
    }
    const entry = byThread.get(decision.threadId);
    if (entry === undefined) {
      byThread.set(decision.threadId, { oldest: decision, cardIds: [decision.cardId] });
    } else {
      entry.cardIds.push(decision.cardId);
      if (isOlder(decision, entry.oldest)) entry.oldest = decision;
    }
  }
  if (byThread.size === 0 && unthreaded === 0) return EMPTY_DISPATCH_ATTENTION;
  const decisionByThreadId = new Map<ThreadId, ThreadDispatchDecision>();
  for (const [threadId, { oldest, cardIds }] of byThread) {
    decisionByThreadId.set(threadId, {
      cardId: oldest.cardId,
      decisionId: oldest.decisionId,
      initiative: oldest.initiative,
      question: oldest.question,
      raisedAt: oldest.raisedAt,
      cardIds,
    });
  }
  return { decisionByThreadId, unthreadedDecisionCount: unthreaded };
}
