import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export interface FreshStartClaim {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly runId: RunId;
}

interface FreshStartHolder {
  /** Whether this message's turn is the one that starts the coordinator's fresh session. */
  claim: (claim: FreshStartClaim) => Effect.Effect<boolean>;
  /** Whether a fresh start is waiting for the thread's next message. */
  pending: (threadId: ThreadId) => Effect.Effect<boolean>;
  /** The handover to put before a claimed run's prompt; reading it uses the fresh start up. */
  text: (run: Pick<FreshStartClaim, "threadId" | "runId">) => Effect.Effect<string>;
  /** Whether size forced this handover out while a turn was still running. */
  sentMidTurn: (claim: Pick<FreshStartClaim, "threadId" | "messageId">) => Effect.Effect<boolean>;
}

// A holder instead of a service dependency: the handover is built above the orchestrator.
export class CoordinatorFreshStart extends Context.Reference<FreshStartHolder>(
  "t3/mcp/toolkits/coordinator/CoordinatorFreshStart",
  {
    defaultValue: () => ({
      claim: () => Effect.succeed(false),
      pending: () => Effect.succeed(false),
      text: () => Effect.succeed(""),
      sentMidTurn: () => Effect.succeed(false),
    }),
  },
) {}

/** Never fails: a coordinator fault must not stop a message from starting. */
export const claim = (input: FreshStartClaim) =>
  CoordinatorFreshStart.pipe(
    Effect.flatMap((holder) => holder.claim(input)),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not tell whether a coordinator fresh start is due.", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

export const pending = (threadId: ThreadId) =>
  CoordinatorFreshStart.pipe(
    Effect.flatMap((holder) => holder.pending(threadId)),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not tell whether a coordinator fresh start waits.", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

export const text = (run: Pick<FreshStartClaim, "threadId" | "runId">) =>
  CoordinatorFreshStart.pipe(
    Effect.flatMap((holder) => holder.text(run)),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not write the coordinator handover.", { cause }).pipe(Effect.as("")),
    ),
  );

export const sentMidTurn = (input: Pick<FreshStartClaim, "threadId" | "messageId">) =>
  CoordinatorFreshStart.pipe(
    Effect.flatMap((holder) => holder.sentMidTurn(input)),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not tell whether a fresh start was forced mid-turn.", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );
