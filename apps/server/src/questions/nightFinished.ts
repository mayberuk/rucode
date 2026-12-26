import { isListedThreadLineage, type OrchestrationV2Run, type ThreadId } from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { finishedInQuietHours, quietWindow } from "../relay/quietHours.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ReadyToTry } from "./ReadyToTry.ts";

/**
 * A stop can fall between a run's end and its entry, so a start reads this many events again. The
 * store ignores a finish it already knows.
 */
const REPLAYED_EVENTS = 1_000;

const COMPACT_COMMAND = /^\s*\/compact(?:\s|$)/i;

export class NightFinished extends Context.Service<
  NightFinished,
  { readonly start: () => Effect.Effect<void, never, Scope.Scope> }
>()("t3/questions/nightFinished") {}

const make = Effect.gen(function* () {
  const eventSink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const readyToTry = yield* ReadyToTry;
  const timeZone = DateTime.zoneMakeLocal();

  const noteOnce = Effect.fn("NightFinished.note")(function* (
    run: OrchestrationV2Run,
    completedAt: DateTime.Utc,
  ) {
    const failed = run.status === "failed";
    const completedAtMs = DateTime.toEpochMillis(completedAt);
    const quietHours = yield* settings.getSettings;
    // A failure alerts at once, so one just before quiet hours has already reached the phone.
    const unannounced = failed
      ? quietWindow(quietHours, completedAtMs, timeZone).quiet
      : finishedInQuietHours(quietHours, completedAtMs, timeZone);
    if (!unannounced) return;
    // The event can be older than a rollback, which took the run with it.
    const current = yield* projections.getRun(run.threadId, run.id);
    if (current?.status !== run.status) return;
    const messages = yield* projections.getMessagesById(run.threadId, [run.userMessageId]);
    if (COMPACT_COMMAND.test(messages.get(run.userMessageId)?.text ?? "")) return;
    const thread = yield* projections.getThreadShell(run.threadId);
    if (thread === null) return;
    if (!isListedThreadLineage(thread.lineage)) return;
    if (backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])) return;
    yield* readyToTry.noteFinished(run.threadId, completedAt, { failed });
  });

  const note = (run: OrchestrationV2Run, completedAt: DateTime.Utc) =>
    noteOnce(run, completedAt).pipe(
      Effect.retry({ times: 2, schedule: Schedule.exponential("200 millis") }),
      Effect.catch((cause) =>
        Effect.logWarning("Failed to list a thread that finished in quiet hours", {
          threadId: run.threadId,
          runId: run.id,
          cause,
        }),
      ),
    );

  const start = Effect.fn("NightFinished.start")(
    function* () {
      const afterSequence = Math.max(0, (yield* eventSink.latestSequence()) - REPLAYED_EVENTS);
      const reactions = yield* KeyedLock.makeRunner<ThreadId>();
      yield* forkParked(
        eventSink.stream({ afterSequence, eventType: "run.updated" }).pipe(
          Stream.runForEach(({ event }) =>
            event.type === "run.updated" &&
            (event.payload.status === "completed" || event.payload.status === "failed") &&
            event.payload.completedAt !== null
              ? reactions.run(event.threadId, note(event.payload, event.payload.completedAt))
              : Effect.void,
          ),
          Effect.catch((cause) =>
            Effect.logWarning("The stream of threads finished in quiet hours failed", { cause }),
          ),
        ),
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not start listing threads that finish in quiet hours", { cause }),
    ),
  );

  return NightFinished.of({ start });
});

export const layer = Layer.effect(NightFinished, make);
