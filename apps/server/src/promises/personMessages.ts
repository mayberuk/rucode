import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { chiefTellKey } from "@t3tools/contracts/chief";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import type { PersonMessage } from "@t3tools/contracts/promises";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProjectionRecords } from "../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";

/** @public Recognizes a message the person typed or a card they answered. */
export const isPersonsAct = (message: OrchestrationV2ConversationMessage): boolean => {
  if (message.createdBy === "agent" && message.creationSource === "server") {
    const key = chiefTellKey(message.id, message.threadId);
    return (
      key !== null &&
      key.startsWith("chief-answer:") &&
      !key.startsWith("chief-answer:by-time:") &&
      !key.startsWith("chief-answer:by-chief:")
    );
  }
  return (
    message.role === "user" &&
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    message.scheduledTaskId === undefined &&
    message.senderThreadId === undefined &&
    message.linkedSender === undefined &&
    message.context?.guest === undefined &&
    message.delegatedTaskPrompt === undefined &&
    message.delegatedCompletion === undefined &&
    message.notification === undefined
  );
};

export const personMessages = Effect.fn("personMessages")(
  function* (threadId: ThreadId, runId: RunId | null) {
    if (runId === null) return [];
    const threads = yield* Effect.serviceOption(ThreadManagementService);
    if (Option.isNone(threads)) return [];

    const groups: PersonMessage[][] = [];
    let previousOrdinal = Infinity;
    let id: RunId | undefined = runId;
    while (id !== undefined) {
      const { runs, messages }: ProjectionRecords<"runs" | "messages"> =
        yield* threads.value.getThreadRecords(threadId, ["runs", "messages"], {
          runIds: [id],
          messageRunIds: [id],
        });
      const run = runs.find((candidate) => candidate.id === id);
      if (run === undefined || run.ordinal >= previousOrdinal) return [];
      if (!messages.some((message) => message.id === run.userMessageId)) return [];

      groups.push(
        messages.filter(isPersonsAct).map((message) => ({
          threadId: message.threadId,
          messageId: message.id,
          text: message.text,
          at: DateTime.formatIso(message.createdAt),
        })),
      );
      previousOrdinal = run.ordinal;
      id =
        run.restartContinuationOfRunId ??
        run.usageLimitContinuationOfRunId ??
        run.manualContinuationOfRunId;
    }
    return groups.reverse().flat();
  },
  (effect): Effect.Effect<ReadonlyArray<PersonMessage>> =>
    effect.pipe(Effect.orElseSucceed(() => [])),
);
