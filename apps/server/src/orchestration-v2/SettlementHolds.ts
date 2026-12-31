import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

/**
 * Threads that must not settle by themselves yet. `changes` names a thread whose holds changed.
 * The settlement worker is constructed before the layers that know the holds are available.
 */
export class SettlementHolds extends Context.Reference<{
  read: Effect.Effect<{
    readonly withOpenQuestion: ReadonlySet<ThreadId>;
    /** Only a merged or closed pull request waits for these; their idle rules still apply. */
    readonly awaitingReady: ReadonlySet<ThreadId>;
  }>;
  changes: Stream.Stream<ThreadId>;
}>("t3/orchestration-v2/SettlementHolds", {
  defaultValue: () => ({
    read: Effect.succeed({ withOpenQuestion: new Set(), awaitingReady: new Set() }),
    changes: Stream.empty,
  }),
}) {}

export const QUESTION_ANSWER_MESSAGE_ID_PREFIX = "message:question-answer:";
