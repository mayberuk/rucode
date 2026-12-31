import {
  ServerSelfUpdateError,
  type ServerSelfUpdateResult,
  type ServerUpdateWait,
} from "@t3tools/contracts/server";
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
  /** Runs before each last check, so it is quick when the version is already there. */
  readonly prepare: (
    targetVersion: string,
  ) => Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError>;
  /** Runs while launches are refused and Cancel no longer works, so nothing slow belongs in it. */
  readonly activate: (
    prepared: ServerSelfUpdateResult,
  ) => Effect.Effect<never, ServerSelfUpdateError>;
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
    targetVersion: string,
    hold: NonNullable<typeof restartHold>,
  ) {
    const onRead = (read: Effect.Success<RestartBlockers>) =>
      Effect.asVoid(whileWaiting(describeRead(read)));
    const nextSafePoint = awaitSafePoint({
      restartBlockers: options.restartBlockers,
      onRead,
      blockedInterval: BLOCKED_READ_INTERVAL,
    }).pipe(Effect.provideService(RestartGuard.DeferPendingStarts, false));

    const updateIfStillSafe = (prepared: ServerSelfUpdateResult) =>
      Effect.suspend(() => {
        let updating = false;
        return Effect.acquireUseRelease(
          hold.acquire,
          () =>
            Effect.gen(function* () {
              const safe = yield* awaitSafePoint({
                restartBlockers: options.restartBlockers,
                onRead,
                once: true,
              });
              if (!safe) return;
              updating = yield* whileWaiting({ state: "updating" });
              return yield* updating ? options.activate(prepared) : Effect.interrupt;
            }),
          // Only shutdown interrupts an update on its way, and launches stay refused until then.
          (_, exit) =>
            updating && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
              ? Effect.void
              : hold.release,
        );
      });

    const prepare = options.prepare(targetVersion);
    yield* Effect.all([prepare, nextSafePoint], { concurrency: "unbounded", discard: true });
    while (true) {
      yield* updateIfStillSafe(yield* prepare);
      yield* nextSafePoint;
    }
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

  const request = Effect.fn("IdleUpdate.request")(
    function* (targetVersion: string) {
      if (restartHold === undefined) {
        return yield* new ServerSelfUpdateError({
          reason: "This server cannot refuse new launches, so it cannot update when idle.",
        });
      }
      const current = yield* SubscriptionRef.get(state);
      if (current?.state === "waiting" && current.targetVersion === targetVersion) return;
      if (!(yield* stop)) return;
      yield* SubscriptionRef.set(state, {
        state: "waiting",
        fromVersion: options.fromVersion,
        targetVersion,
        waitingFor: [],
      });
      yield* Effect.logInfo("An update is waiting for running work to end", {
        targetVersion,
      });
      yield* FiberHandle.run(
        waiter,
        waitThenUpdate(targetVersion, restartHold).pipe(Effect.catchCause(recordFailure)),
      );
    },
    // An interrupted request must not leave a wait on show with nothing behind it.
    Effect.uninterruptible,
    lock.withPermit,
  );

  return {
    request,
    pending: Effect.map(
      SubscriptionRef.get(state),
      (current) => current !== null && current.state !== "failed",
    ),
    cancel: Effect.asVoid(stop).pipe(lock.withPermit, Effect.withSpan("IdleUpdate.cancel")),
    changes: SubscriptionRef.changes(state).pipe(Stream.changes),
  };
});
