import type {
  EnvironmentId,
  MessageId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { AgentReport } from "@t3tools/contracts/chief";
import type { CoordinatorError } from "@t3tools/contracts/coordinator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import type { ThreadManagementSendMode } from "../orchestration-v2/ThreadManagementService.ts";
import { CoordinatorRegistry } from "./CoordinatorRegistry.ts";
import { WakeRules } from "./WakeRules.ts";
import { WakeScheduler } from "./WakeScheduler.ts";

export interface Send {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly createdBy: "agent" | "user";
  readonly linked: boolean;
  readonly mode: ThreadManagementSendMode;
  /** The sender is the coordinator of the linked environment it sends from. */
  readonly senderCoordinates: boolean;
  /** The sender is Chief, here or in the linked environment it sends from. */
  readonly senderChief?: boolean;
  /** The send asks for a fresh session or a result, so it queues a turn instead of joining one. */
  readonly startsNewTurn: boolean;
  readonly selfRefresh: boolean;
  readonly senderThreadId: ThreadId | null;
  readonly senderEnvironmentId?: EnvironmentId;
  readonly senderTitle: string;
  readonly environmentLabel: string;
  /** What a chat without an inbox gets: the message with its report written in. */
  readonly text: string;
  /** The report's fields, and the message as its sender wrote it. */
  readonly report?: { readonly fields: AgentReport; readonly text: string };
  readonly hasAttachments?: true;
}

export type Offered =
  | null
  | { queue: true }
  | { note: string }
  | { changed: true }
  | { retry: string };

export interface ChiefGate {
  readonly offer: (
    send: Send,
    alreadySent: Effect.Effect<"yes" | "no" | "unknown">,
  ) => Effect.Effect<Offered>;
  readonly mark: (input: {
    readonly callerThreadId: ThreadId;
    readonly targets: ReadonlyArray<{ environmentId: EnvironmentId; threadId: ThreadId }>;
    readonly text: string;
  }) => Effect.Effect<void>;
  /** Waiting messages that go along with a turn of Chief's that is about to start. */
  readonly ride: (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly attemptId: RunAttemptId;
    /** The person started the turn, so what they wait for may answer them in it. */
    readonly forPerson: boolean;
  }) => Effect.Effect<ReadonlyArray<{ readonly key: string; readonly text: string }>>;
}

export interface ChiefCopyGate {
  /**
   * Takes a chat's message to Chief as background for a message the person tagged Chief in. Null
   * when no such message waits for it, so it goes to Chief as usual.
   */
  readonly notes: (input: {
    readonly threadId: ThreadId;
    readonly chief: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
    readonly text: string;
  }) => Effect.Effect<MessageId | null>;
}

interface Holder {
  chief?: ChiefGate | null;
  copies?: ChiefCopyGate;
  batch: (send: Send) => Effect.Effect<string | null, CoordinatorError>;
  coordinates: (threadId: ThreadId) => Effect.Effect<boolean>;
}

export class AgentMessageGate extends Context.Reference<Holder>("t3/coordinator/AgentMessageGate", {
  defaultValue: () => ({
    chief: null,
    batch: () => Effect.succeed(null),
    coordinates: () => Effect.succeed(false),
  }),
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
        // Not `restart`: only a steer is checked for an open question before it stops a turn.
        ((send.senderCoordinates || send.senderChief) &&
          send.mode === "steer" &&
          !send.startsNewTurn) ||
        send.selfRefresh ||
        (send.createdBy !== "agent" && !send.linked) ||
        send.threadId !== (yield* registry.coordinatorThreadId)
      )
        return null;
      const observedAt = DateTime.formatIso(yield* DateTime.now);
      const { senderThreadId, senderTitle, environmentLabel, text } = send;
      yield* rules.agentMessage(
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
      const at = (yield* scheduler.nextBatchAt) ?? observedAt;
      return `Queued for the coordinator's next wake (about ${at.slice(11, 16)}Z). For a blocking question use coordinator_report_status with a question. Routine messages need no mode.`;
    });
    const coordinates = (threadId: ThreadId) =>
      registry.coordinatorThreadId.pipe(Effect.map((coordinator) => coordinator === threadId));
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const previous = { batch: holder.batch, coordinates: holder.coordinates };
        holder.batch = batch;
        holder.coordinates = coordinates;
        return previous;
      }),
      (previous) =>
        Effect.sync(() => {
          holder.batch = previous.batch;
          holder.coordinates = previous.coordinates;
        }),
    );
  }),
);
