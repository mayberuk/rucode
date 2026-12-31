import { CommandId, type IsoDateTime, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { CoordinatorThread } from "../orchestration-v2/IdleCompaction.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Registry from "./CoordinatorRegistry.ts";

const RECHECK_MS = 60_000;

export class ThreadHygiene extends Context.Service<
  ThreadHygiene,
  {
    readonly check: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/coordinator/ThreadHygiene") {}

const make = Effect.gen(function* () {
  const registry = yield* Registry.CoordinatorRegistry;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const coordinator = yield* CoordinatorThread;
  const previous = coordinator.read;
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      coordinator.read = registry.coordinatorThreadId;
    }),
    () =>
      Effect.sync(() => {
        coordinator.read = previous;
      }),
  );

  const pending = yield* Queue.unbounded<ThreadId>();
  const timers = yield* FiberMap.make<ThreadId>();
  const restoring = new Set(yield* registry.overseenThreadIds);
  const snoozes = new Map<ThreadId, IsoDateTime>();

  const syncSnooze = Effect.fn("ThreadHygiene.syncSnooze")(function* (
    threadId: ThreadId,
    until: IsoDateTime | undefined,
  ) {
    const previous = snoozes.get(threadId);
    if (previous === until) return;
    const thread = yield* projections.findThread(threadId);
    if (thread === null || threadId === (yield* registry.coordinatorThreadId)) {
      snoozes.delete(threadId);
      return;
    }
    const actual = thread.snoozedUntil == null ? null : DateTime.toEpochMillis(thread.snoozedUntil);
    if (until !== undefined) {
      // A different stored snooze at startup may be the person's replacement for this hold.
      if (actual !== Date.parse(until) && (actual === null || !restoring.has(threadId))) {
        yield* threads.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make(`coordinator:${yield* random.uuidV4()}`),
          threadId,
          snoozedUntil: until,
        });
      }
      snoozes.set(threadId, until);
    } else {
      if (previous !== undefined && actual === Date.parse(previous)) {
        yield* threads.dispatch({
          type: "thread.unsnooze",
          commandId: CommandId.make(`coordinator:${yield* random.uuidV4()}`),
          threadId,
          reason: "user",
        });
      }
      snoozes.delete(threadId);
    }
  });

  const recheck = (threadId: ThreadId, delay: number) =>
    FiberMap.run(
      timers,
      threadId,
      Effect.sleep(Math.max(0, delay)).pipe(
        Effect.andThen(Queue.offer(pending, threadId)),
        Effect.asVoid,
      ),
    ).pipe(Effect.asVoid);

  const reconcile = Effect.fn("ThreadHygiene.reconcile")(function* (threadId: ThreadId) {
    yield* FiberMap.remove(timers, threadId);
    if (threadId === (yield* registry.coordinatorThreadId)) {
      snoozes.delete(threadId);
      restoring.delete(threadId);
      return;
    }
    const facts = yield* registry.hygieneFor(threadId);
    const now = yield* Clock.currentTimeMillis;
    const until = facts?.hold?.until;
    const active = until !== undefined && Date.parse(until) > now ? until : undefined;
    if (active !== undefined && facts?.keepsAwake) {
      // Only the person's own hold hides their chat; one an agent's hold already hid is woken.
      snoozes.set(threadId, active);
      yield* syncSnooze(threadId, undefined);
      restoring.delete(threadId);
      return;
    }
    yield* syncSnooze(threadId, active);
    restoring.delete(threadId);
    if (active !== undefined) {
      yield* recheck(threadId, Date.parse(active) - (yield* Clock.currentTimeMillis));
    }
  });

  const check = Effect.fn("ThreadHygiene.check")(function* (threadId: ThreadId) {
    yield* Queue.offer(pending, threadId);
  });
  yield* Stream.runForEach(registry.changes, (change) => {
    switch (change.kind) {
      case "record-changed":
      case "hold-ended":
        return check(change.threadId);
      default:
        return Effect.void;
    }
  }).pipe(Effect.forkScoped({ startImmediately: true }));
  yield* Stream.runForEach(Stream.fromQueue(pending), (threadId) =>
    reconcile(threadId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Coordinator thread hygiene failed", { threadId, error }).pipe(
          Effect.andThen(recheck(threadId, RECHECK_MS)),
        ),
      ),
    ),
  ).pipe(Effect.forkScoped({ startImmediately: true }));
  for (const threadId of restoring) yield* check(threadId);
  return ThreadHygiene.of({ check });
});

export const layer = Layer.effect(ThreadHygiene, make);
