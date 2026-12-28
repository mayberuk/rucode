import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import type * as RestartGuard from "./RestartGuard.ts";

const READ_INTERVAL = "2 seconds";
// One read is not enough: an outbox row claimed before the hold was taken can still start a turn.
const SAFE_READS = 2;

type RestartBlockers = RestartGuard.RestartGuard["Service"]["restartBlockers"];

/**
 * Reads until nothing is left that a restart would cut off, then returns true. With `once`, the
 * first read that finds work returns false instead of waiting for it to end.
 */
export const awaitSafePoint = Effect.fn("restart.awaitSafePoint")(function* (input: {
  readonly restartBlockers: RestartBlockers;
  readonly onRead: (read: Effect.Success<RestartBlockers>) => Effect.Effect<void>;
  readonly once?: boolean;
  /** How long to wait after a read that found work, for a wait that can last hours. */
  readonly blockedInterval?: Duration.Input;
}) {
  let safeReads = 0;
  while (true) {
    const read = yield* input.restartBlockers;
    yield* input.onRead(read);
    const safe = read.blockers.length === 0 && read.unreadable.length === 0;
    if (!safe && input.once === true) return false;
    safeReads = safe ? safeReads + 1 : 0;
    if (safeReads === SAFE_READS) return true;
    yield* Effect.sleep(safe ? READ_INTERVAL : (input.blockedInterval ?? READ_INTERVAL));
  }
});
