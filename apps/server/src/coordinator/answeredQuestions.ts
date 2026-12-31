import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { WakeItem } from "@t3tools/contracts/coordinator";

/** A coordinator message that can have answered what a chat asked. */
export interface Answered {
  readonly threadId: ThreadId;
  readonly sentAt: number;
  /** When each of the chat's turns was requested. */
  readonly turns: ReadonlyArray<number>;
  /** A question card stays open until the card itself is answered. */
  readonly pendingCard: boolean;
}

const wordsOf = (item: WakeItem) =>
  JSON.stringify([item.fact.kind, item.fact.text, item.question?.text ?? null]);

/**
 * What an answer may quiet, judged by the questions the coordinator was shown. Other words, or the
 * same words in a later turn, count as a new question: a second wake costs less than a lost one.
 */
export function answeredQuestions(answered: Answered, delivered: ReadonlyArray<WakeItem>) {
  const isQuestionOf = (item: WakeItem) =>
    item.ruleId === "thread-asks-question" &&
    item.threadId === answered.threadId &&
    (item.fact.kind === "status-needs" || (item.fact.kind === "question" && !answered.pendingCard));
  const shown = delivered.filter(isQuestionOf);
  const sameTurn = (a: number, b: number) =>
    !answered.turns.some((turn) => turn > Math.min(a, b) && turn <= Math.max(a, b));
  return {
    closes: (item: WakeItem) => {
      const written = Date.parse(item.observedAt);
      return (
        written < answered.sentAt &&
        isQuestionOf(item) &&
        shown.some(
          (seen) =>
            wordsOf(seen) === wordsOf(item) && sameTurn(Date.parse(seen.observedAt), written),
        )
      );
    },
    /** Only a status wake written after the report can have shown it. */
    endsNeed: (reported: number) =>
      reported < answered.sentAt &&
      shown.some((seen) => {
        const at = Date.parse(seen.observedAt);
        return seen.fact.kind === "status-needs" && at >= reported && sameTurn(at, reported);
      }),
  };
}
