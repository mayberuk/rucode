import * as DateTime from "effect/DateTime";

const QUESTION_DISMISSED_TAG_PREFIX = "question-dismissed:";

/** Names the run whose possible question was dismissed, so a later run's question counts again. */
export function questionDismissedTag(latestRunCompletedAt: DateTime.Utc): string {
  return `${QUESTION_DISMISSED_TAG_PREFIX}${DateTime.formatIso(latestRunCompletedAt)}`;
}

export function isQuestionDismissedTag(tag: string): boolean {
  return tag.startsWith(QUESTION_DISMISSED_TAG_PREFIX);
}
