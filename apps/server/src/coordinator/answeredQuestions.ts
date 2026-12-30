import type { ThreadId, WakeItem } from "@t3tools/contracts";

/** A coordinator message that can have answered what a chat asked. */
export interface Answered {
  readonly threadId: ThreadId;
  readonly sentAt: number;
  /** An `answer` settles everything asked before it; anything else only a question already shown. */
  readonly explicit: boolean;
  /** When each of the chat's turns was requested. */
  readonly turns: ReadonlyArray<number>;
  /** A question card stays open until the card itself is answered. */
  readonly pendingCard: boolean;
}

export const isQuestionOf = (answered: Answered, item: WakeItem) =>
  item.ruleId === "thread-asks-question" &&
  item.threadId === answered.threadId &&
  (item.fact.kind === "status-needs" || (item.fact.kind === "question" && !answered.pendingCard));

/**
 * Whether a question written at a given time is answered. A chat tells one question in several
 * forms within a turn, so a form from another turn than the shown one counts as a new question.
 */
export const answeredBy = (answered: Answered, shown: ReadonlyArray<number>) => (written: number) =>
  written < answered.sentAt &&
  (answered.explicit ||
    shown.some(
      (at) =>
        !answered.turns.some(
          (turn) => turn > Math.min(at, written) && turn <= Math.max(at, written),
        ),
    ));
