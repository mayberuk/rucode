import {
  isDelegatedAppThread,
  isListedThreadLineage,
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";

/** At 150,000 more than half of ordinary chats would get the offer; at 250,000 about 40% do. */
const LONG_CHAT_MIN_TOKENS = 250_000;

export interface FreshChatOfferInput {
  /** Null for a draft, and until the server's copy of the thread has loaded. */
  readonly thread: Pick<
    OrchestrationV2AppThread,
    "lineage" | "delegatedFrom" | "handedOffTo" | "overseenByThreadId" | "longChatNoticeClosedAt"
  > | null;
  /** Null until the provider has reported how much the conversation holds. */
  readonly usedTokens: number | null;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "status">>;
  readonly hasBackgroundWork: boolean;
  readonly awaitsPerson: boolean;
  readonly isCoordinator: boolean;
}

/** Whether to offer a fresh chat: the thread is long, idle, and the person's own to continue. */
export function shouldOfferFreshChat(input: FreshChatOfferInput): boolean {
  const { thread, usedTokens } = input;
  if (thread === null || usedTokens === null || usedTokens < LONG_CHAT_MIN_TOKENS) return false;
  if (thread.longChatNoticeClosedAt != null || thread.handedOffTo != null) return false;
  // Coordinators and the threads they or other agents drive hand over by themselves.
  if (
    input.isCoordinator ||
    thread.overseenByThreadId != null ||
    isDelegatedAppThread(thread) ||
    !isListedThreadLineage(thread.lineage)
  ) {
    return false;
  }
  return (
    !input.awaitsPerson &&
    !input.hasBackgroundWork &&
    !input.runs.some((run) =>
      ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES.some((status) => status === run.status),
    )
  );
}
