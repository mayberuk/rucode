/**
 * Seat threads of supervisor pairs stay in the database with nothing driving them, so oversight and
 * restart continuation must not pick one up.
 */
export function isPairSeatThreadId(threadId: string): boolean {
  return threadId.startsWith("thread:dp-pair:");
}
