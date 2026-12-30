import type { MessageId, RunId, ThreadId } from "@t3tools/contracts";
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
  /** The handover to put before that turn's prompt. */
  text: (threadId: ThreadId) => Effect.Effect<string>;
}

// A holder instead of a service dependency: the handover is built above the orchestrator.
export class CoordinatorFreshStart extends Context.Reference<FreshStartHolder>(
  "t3/mcp/toolkits/coordinator/CoordinatorFreshStart",
  { defaultValue: () => ({ claim: () => Effect.succeed(false), text: () => Effect.succeed("") }) },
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

export const text = (threadId: ThreadId) =>
  CoordinatorFreshStart.pipe(
    Effect.flatMap((holder) => holder.text(threadId)),
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not write the coordinator handover.", { cause }).pipe(Effect.as("")),
    ),
  );
