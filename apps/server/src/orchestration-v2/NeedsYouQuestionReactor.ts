import { CommandId, type OrchestrationV2Run, type ThreadId } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as EventSink from "./EventSink.ts";
import { detectAsks } from "./needsYouQuestions.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export class NeedsYouQuestionReactor extends Context.Service<
  NeedsYouQuestionReactor,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("t3/orchestration-v2/NeedsYouQuestionReactor") {}

const make = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const recordQuestions = Effect.fn("NeedsYouQuestionReactor.recordQuestions")(
    function* (run: OrchestrationV2Run, completedAt: DateTime.Utc) {
      const { thread, turnItems } = yield* projections.getThreadRecords(
        run.threadId,
        ["turnItems"],
        { turnItemRunId: run.id, turnItemTypes: ["assistant_message"] },
      );
      // The parent agent answers a delegated child, whose open question would keep it from settling.
      if (thread.lineage.relationshipToParent === "subagent") return;
      const messages = turnItems.filter((item) => item.type === "assistant_message");
      const answer =
        messages.findLast((item) => item.phase === "final_answer") ??
        messages.findLast((item) => item.delivery !== "async");
      const completionTime = DateTime.formatIso(completedAt);
      yield* engine.dispatch({
        type: "thread.questions.record",
        commandId: CommandId.make(`server:record-questions:${run.id}:${completionTime}`),
        threadId: run.threadId,
        runId: run.id,
        completedAt: completionTime,
        ...detectAsks(answer?.text ?? ""),
        noReply: !answer?.text.trim(),
      });
    },
    (effect, run) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to record questions from a completed run", {
            threadId: run.threadId,
            runId: run.id,
            cause,
          }),
        ),
      ),
  );

  const start = Effect.fn("NeedsYouQuestionReactor.start")(function* () {
    const afterSequence = yield* eventSink.latestSequence().pipe(Effect.orDie);
    const reactions = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      eventSink.stream({ afterSequence, eventType: "run.updated" }).pipe(
        Stream.runForEach(({ event }) =>
          event.type === "run.updated" &&
          event.payload.status === "completed" &&
          event.payload.completedAt !== null
            ? reactions.run(
                event.threadId,
                recordQuestions(event.payload, event.payload.completedAt),
              )
            : Effect.void,
        ),
        Effect.catch((cause) =>
          Effect.logWarning("Question recording event stream failed", { cause }),
        ),
      ),
    );
  });

  return NeedsYouQuestionReactor.of({ start });
});

export const layer = Layer.effect(NeedsYouQuestionReactor, make);
