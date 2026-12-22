import { CommandId, type OrchestrationV2Run, type ThreadId } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as EventSink from "./EventSink.ts";
import { detectAsks } from "./needsYouQuestions.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/**
 * A stop can fall between a run's end and its record, so a start reads this many events again. A
 * busy server writes about 600 a minute, and a run already recorded is ignored by its command id.
 */
const REPLAYED_EVENTS = 1_000;

export class NeedsYouQuestionReactor extends Context.Service<
  NeedsYouQuestionReactor,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("t3/orchestration-v2/NeedsYouQuestionReactor") {}

const make = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const recordOnce = Effect.fn("NeedsYouQuestionReactor.recordQuestions")(function* (
    run: OrchestrationV2Run,
    completionTime: string,
    commandId: CommandId,
    replayed: boolean,
  ) {
    const { thread, turnItems } = yield* projections.getThreadRecords(run.threadId, ["turnItems"], {
      turnItemRunId: run.id,
      turnItemTypes: ["assistant_message"],
    });
    // The parent agent answers a delegated child, whose open question would keep it from settling.
    if (thread.lineage.relationshipToParent === "subagent") return;
    if (replayed && (thread.settledOverride === "settled" || thread.archivedAt !== null)) return;
    const messages = turnItems.filter((item) => item.type === "assistant_message");
    const answer =
      messages.findLast((item) => item.phase === "final_answer") ??
      messages.findLast((item) => item.delivery !== "async");
    yield* engine.dispatch({
      type: "thread.questions.record",
      commandId,
      threadId: run.threadId,
      runId: run.id,
      completedAt: completionTime,
      ...detectAsks(answer?.text ?? ""),
      noReply: !answer?.text.trim(),
    });
  });

  const recordQuestions = (run: OrchestrationV2Run, completedAt: DateTime.Utc, replayed: boolean) =>
    Effect.suspend(() => {
      const completionTime = DateTime.formatIso(completedAt);
      const commandId = `server:record-questions:${run.id}:${completionTime}`;
      let attempt = 0;
      return Effect.suspend(() => {
        // A failed command keeps a rejected receipt, so a retry under the same id fails again.
        const id = attempt === 0 ? commandId : `${commandId}:retry-${attempt}`;
        attempt += 1;
        return recordOnce(run, completionTime, CommandId.make(id), replayed);
      }).pipe(Effect.retry({ times: 2, schedule: Schedule.exponential("200 millis") }));
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to record questions from a completed run", {
          threadId: run.threadId,
          runId: run.id,
          cause,
        }),
      ),
    );

  const start = Effect.fn("NeedsYouQuestionReactor.start")(function* () {
    const startSequence = yield* eventSink.latestSequence().pipe(Effect.orDie);
    const afterSequence = Math.max(0, startSequence - REPLAYED_EVENTS);
    const reactions = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      eventSink.stream({ afterSequence, eventType: "run.updated" }).pipe(
        Stream.runForEach(({ event, sequence }) =>
          event.type === "run.updated" &&
          event.payload.status === "completed" &&
          event.payload.completedAt !== null
            ? reactions.run(
                event.threadId,
                recordQuestions(
                  event.payload,
                  event.payload.completedAt,
                  sequence <= startSequence,
                ),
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
