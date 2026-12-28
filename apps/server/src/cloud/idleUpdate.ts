import {
  ServerSelfUpdateError,
  type ServerSelfUpdateInput,
  type ServerSelfUpdateResult,
  type ServerUpdateWait,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberHandle from "effect/FiberHandle";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as LaunchFence from "../launchFence/LaunchFence.ts";
import * as RestartGuard from "../restart/RestartGuard.ts";
import { awaitSafePoint } from "../restart/safePoint.ts";

// The launcher copies the database before it stops this server, which takes minutes on a large one.
const HANDOFF_TIMEOUT = "10 minutes";
// Each read goes through every thread with work, and this wait has no deadline.
const BLOCKED_READ_INTERVAL = "15 seconds";

const isServerSelfUpdateError = Schema.is(ServerSelfUpdateError);

type RestartBlockers = RestartGuard.RestartGuard["Service"]["restartBlockers"];

const describeRead = ({
  blockers,
  unreadable,
}: Effect.Success<RestartBlockers>): Pick<ServerUpdateWait, "waitingFor" | "unreadable"> => ({
  waitingFor: blockers
    .filter(
      ({ threadId }, index) =>
        threadId === null || blockers.findIndex((other) => other.threadId === threadId) === index,
    )
    .map(({ kind, threadId, title }) => ({
      threadId,
      title,
      ...(kind === "question" ? { needsAnswer: true } : {}),
    })),
  unreadable: unreadable.length > 0,
});

/** The one update this server starts by itself once nothing is running that it would cut off. */
export const make = Effect.fn("cloud.idle_update.make")(function* (options: {
  readonly fromVersion: string;
  readonly restartBlockers: RestartBlockers;
  readonly update: (
    input: ServerSelfUpdateInput,
  ) => Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError>;
  readonly commitDesktopUpdate: (requestId: string) => Effect.Effect<never, ServerSelfUpdateError>;
}) {
  const { restartHold } = yield* LaunchFence.LaunchFence;
  const state = yield* SubscriptionRef.make<ServerUpdateWait | null>(null);
  const lock = yield* Semaphore.make(1);
  const waiter = yield* FiberHandle.make<void>();

  /** Changes nothing unless waiting, so a cancel and the update cannot both win. */
  const whileWaiting = (next: Partial<ServerUpdateWait>) =>
    SubscriptionRef.modify(state, (current) =>
      current?.state === "waiting" ? [true, { ...current, ...next }] : [false, current],
    );

  const waitThenUpdate = Effect.fn("IdleUpdate.waitThenUpdate")(function* (
    input: ServerSelfUpdateInput,
    hold: NonNullable<typeof restartHold>,
  ) {
    const onRead = (read: Effect.Success<RestartBlockers>) =>
      Effect.asVoid(whileWaiting(describeRead(read)));
    const nextSafePoint = awaitSafePoint({
      restartBlockers: options.restartBlockers,
      onRead,
      blockedInterval: BLOCKED_READ_INTERVAL,
    }).pipe(Effect.provideService(RestartGuard.DeferPendingStarts, false));

    const updateIfStillSafe = Effect.suspend(() => {
      let handedOver = false;
      return Effect.acquireUseRelease(
        hold.acquire,
        () =>
          Effect.gen(function* () {
            const safe = yield* awaitSafePoint({
              restartBlockers: options.restartBlockers,
              onRead,
              once: true,
            });
            if (!safe) return false;
            if (!(yield* whileWaiting({ state: "updating" }))) return yield* Effect.interrupt;
            // The person agreed to this update, and only `restartBlockers` decides when it is safe.
            const result = yield* options.update({ ...input, force: true });
            // A desktop app already on its track's newest build restarts nothing.
            if (result.method === "desktop-app" && result.desktopUpdateToken === undefined) {
              return true;
            }
            handedOver = true;
            if (result.desktopUpdateToken !== undefined) {
              return yield* options.commitDesktopUpdate(result.desktopUpdateToken);
            }
            yield* Effect.sleep(HANDOFF_TIMEOUT);
            return yield* new ServerSelfUpdateError({
              reason: "The update was accepted, but this server is still running 10 minutes later.",
            });
          }),
        // Only shutdown interrupts a handed-over update, and launches must stay refused until then.
        (_, exit) =>
          handedOver && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
            ? Effect.void
            : hold.release,
      );
    });

    // Staging a track switch would already move the desktop app to the other track.
    const stage =
      input.channel === undefined
        ? options.update({ ...input, stageOnly: true, force: true })
        : Effect.void;
    yield* Effect.all([stage, nextSafePoint], { concurrency: "unbounded", discard: true });
    while (!(yield* updateIfStillSafe)) yield* nextSafePoint;
    yield* SubscriptionRef.set(state, null);
  });

  const recordFailure = (cause: Cause.Cause<ServerSelfUpdateError>) => {
    if (Cause.hasInterruptsOnly(cause)) return Effect.void;
    const error = Cause.squash(cause);
    const reason = isServerSelfUpdateError(error)
      ? error.reason
      : "The update stopped unexpectedly. The server log has the details.";
    return Effect.logWarning("An update that waited for running work failed", { cause }).pipe(
      Effect.andThen(
        SubscriptionRef.update(
          state,
          (current) => current && { ...current, state: "failed" as const, waitingFor: [], reason },
        ),
      ),
    );
  };

  /** Ends a wait, or clears a failed one. An update already on its way goes ahead. */
  const stop = SubscriptionRef.modify(state, (current) =>
    current?.state === "updating" ? [false, current] : [true, null],
  ).pipe(
    Effect.tap((stopped) => (stopped ? FiberHandle.clear(waiter) : Effect.void)),
    Effect.uninterruptible,
  );

  const request = Effect.fn("IdleUpdate.request")(function* (input: ServerSelfUpdateInput) {
    if (restartHold === undefined) {
      return yield* new ServerSelfUpdateError({
        reason: "This server cannot refuse new launches, so it cannot update when idle.",
      });
    }
    const current = yield* SubscriptionRef.get(state);
    if (current?.state === "waiting" && current.targetVersion === input.targetVersion) return;
    if (!(yield* stop)) return;
    yield* SubscriptionRef.set(state, {
      state: "waiting",
      fromVersion: options.fromVersion,
      targetVersion: input.targetVersion,
      waitingFor: [],
    });
    yield* Effect.logInfo("An update is waiting for running work to end", {
      targetVersion: input.targetVersion,
    });
    yield* FiberHandle.run(
      waiter,
      waitThenUpdate(input, restartHold).pipe(Effect.catchCause(recordFailure)),
    );
  }, lock.withPermit);

  return {
    request,
    cancel: Effect.asVoid(stop).pipe(lock.withPermit, Effect.withSpan("IdleUpdate.cancel")),
    changes: SubscriptionRef.changes(state).pipe(Stream.changes),
  };
});
