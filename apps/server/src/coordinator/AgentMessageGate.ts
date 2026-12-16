import type { CoordinatorError, MessageId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { CoordinatorRegistry } from "./CoordinatorRegistry.ts";
import { WakeRules } from "./WakeRules.ts";
import { WakeScheduler } from "./WakeScheduler.ts";

interface Send {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly createdBy: "agent" | "user";
  readonly linked: boolean;
  readonly freshContext: boolean;
  readonly senderThreadId: ThreadId | null;
  readonly senderTitle: string;
  readonly environmentLabel: string;
  readonly text: string;
}

interface Holder {
  batch: (send: Send) => Effect.Effect<string | null, CoordinatorError>;
}

export class AgentMessageGate extends Context.Reference<Holder>("t3/coordinator/AgentMessageGate", {
  defaultValue: () => ({ batch: () => Effect.succeed(null) }),
}) {}

const MESSAGE_LIMIT = 4000;

export const layerInstall = Layer.effectDiscard(
  Effect.gen(function* () {
    const holder = yield* AgentMessageGate;
    const scheduler = yield* WakeScheduler;
    const rules = yield* WakeRules;
    const registry = yield* CoordinatorRegistry;
    const batch = Effect.fn("AgentMessageGate.batch")(function* (send: Send) {
      if (
        send.freshContext ||
        (send.createdBy !== "agent" && !send.linked) ||
        send.threadId !== (yield* registry.coordinatorThreadId)
      )
        return null;
      const observedAt = DateTime.formatIso(yield* DateTime.now);
      const { senderThreadId, senderTitle, environmentLabel, text } = send;
      const queued = yield* rules.agentMessage(
        {
          ruleId: "agent-message",
          threadId: senderThreadId,
          threadTitle: senderTitle,
          fact: { kind: "agent-message", text: "sent a message" },
          message: {
            senderThreadId,
            senderTitle,
            environmentLabel,
            text: text.slice(0, MESSAGE_LIMIT),
            ...(text.length > MESSAGE_LIMIT
              ? { omittedCharacters: text.length - MESSAGE_LIMIT }
              : {}),
          },
          source: "rucode-events",
          observedAt,
          count: 1,
        },
        send.messageId,
      );
      if (!queued) return null;
      const at = (yield* scheduler.nextBatchAt) ?? observedAt;
      return `Queued for the coordinator's next wake (about ${at.slice(11, 16)}Z). For a blocking question use coordinator_report_status with a question.`;
    });
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const previous = holder.batch;
        holder.batch = batch;
        return previous;
      }),
      (previous) =>
        Effect.sync(() => {
          holder.batch = previous;
        }),
    );
  }),
);
