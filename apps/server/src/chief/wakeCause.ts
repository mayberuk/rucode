import {
  chiefTellKey,
  type ChiefWakeCause,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import type { CoordinatorStore } from "../persistence/CoordinatorStore.ts";

export type ThreadReader = Pick<ThreadManagementService["Service"], "getThreadRecords">;

export interface WakeOrigin {
  readonly cause: ChiefWakeCause;
  readonly ownAct: boolean;
  readonly typed: boolean;
  readonly tellKey: string | null;
}

const unknownOrigin: WakeOrigin = { cause: "person", ownAct: true, typed: false, tellKey: null };

const fromPerson = (message: OrchestrationV2ConversationMessage) =>
  message.createdBy === "user" &&
  message.senderThreadId === undefined &&
  message.linkedSender === undefined;

const carriesAct = (key: string) =>
  key.startsWith("chief-setting:") ||
  key.startsWith("reply-refused:") ||
  (key.startsWith("chief-answer:") &&
    !key.startsWith("chief-answer:by-time:") &&
    !key.startsWith("chief-answer:by-chief:"));

export const readWakeOrigin = Effect.fn("ChiefWakes.readWakeOrigin")(
  function* (
    { threads, store }: { threads: ThreadReader; store: CoordinatorStore["Service"] },
    run: OrchestrationV2Run,
  ) {
    let turn = run;
    let typed = false;
    let ownAct = false;
    while (true) {
      const { messages } = yield* threads.getThreadRecords(turn.threadId, ["messages"], {
        messageRunIds: [turn.id],
        messageRoles: ["user"],
      });
      const prompt = messages.find((message) => message.id === turn.userMessageId);
      if (!prompt) return unknownOrigin;
      if (turn === run) {
        typed =
          fromPerson(prompt) &&
          (prompt.creationSource === "web" || prompt.creationSource === "mobile") &&
          prompt.scheduledTaskId === undefined;
      }
      ownAct ||= messages.some(fromPerson);
      const parentId =
        turn.restartContinuationOfRunId ??
        turn.manualContinuationOfRunId ??
        turn.usageLimitContinuationOfRunId ??
        prompt.delegatedCompletion?.parentRunId ??
        prompt.notification?.sourceRunId;
      if (parentId === undefined) break;
      const { runs } = yield* threads.getThreadRecords(turn.threadId, ["runs"], {
        runIds: [parentId],
      });
      const parent = runs.find((candidate) => candidate.id === parentId);
      if (!parent || parent.ordinal >= turn.ordinal || parent.startedAt === null)
        return unknownOrigin;
      turn = parent;
    }

    const tellKey = chiefTellKey(turn.userMessageId, turn.threadId);
    ownAct ||= tellKey !== null && carriesAct(tellKey);
    let awaited = tellKey?.startsWith("reply-for-person:") === true;
    if (!ownAct && !awaited) {
      const held = Option.getOrNull(yield* store.getRecord("chief-held", turn.userMessageId));
      awaited = held?.status === "passed" && held.body.awaited === "person";
    }
    return {
      cause: ownAct || awaited ? "person" : "agent",
      ownAct,
      typed,
      tellKey,
    } satisfies WakeOrigin;
  },
  Effect.catch(() =>
    Effect.logWarning("Chief could not read what started the turn.").pipe(Effect.as(unknownOrigin)),
  ),
);
