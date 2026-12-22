import { CommandId, type OverseenReason, type ThreadId } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { callQuestion } from "../orchestration-v2/needsYouQuestions.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Calls from "./CoordinatorCalls.ts";
import * as Registry from "./CoordinatorRegistry.ts";

const RETRY_DELAY = "1 minute";
const WAITING_CALLS_MAX = 100;

const RUN_BY_COORDINATOR: ReadonlySet<OverseenReason> = new Set([
  "launched-by-coordinator",
  "dispatch-driver",
  "dispatch-planner",
]);

/**
 * Keeps thread shells in line with the coordinator's records: which threads it runs, and which of
 * its cards wait for the person. Every trigger only names a thread to compare again.
 */
const make = Effect.gen(function* () {
  const registry = yield* Registry.CoordinatorRegistry;
  const calls = yield* Calls.CoordinatorCalls;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Effect.scope;
  const pending = yield* Queue.unbounded<ThreadId>();

  const sync = Effect.fn("ThreadCoordination.sync")(function* (threadId: ThreadId) {
    const thread = yield* projections.findThread(threadId);
    if (thread === null || thread.deletedAt !== null) return;
    const coordinator = yield* registry.coordinatorThreadId;
    const isCoordinator = threadId === coordinator;
    const reason = yield* registry.overseenReason(threadId);
    const overseenByThreadId =
      !isCoordinator &&
      thread.createdBy === "agent" &&
      reason !== null &&
      RUN_BY_COORDINATOR.has(reason)
        ? coordinator
        : null;
    // Facts about overseen threads change all day; only a changed mark is worth a command.
    if (
      !isCoordinator &&
      overseenByThreadId === (thread.overseenByThreadId ?? null) &&
      !thread.openQuestions?.some(({ runId }) => runId === undefined)
    )
      return;
    const waiting = isCoordinator
      ? yield* calls.list({ status: "waits-for-you", limit: WAITING_CALLS_MAX })
      : [];
    yield* threads.dispatch({
      type: "thread.coordination.sync",
      commandId: CommandId.make(`coordinator:${yield* random.uuidV4()}`),
      threadId,
      overseenByThreadId,
      waitingCalls: waiting.map((call) =>
        callQuestion({ ...call, createdAt: DateTime.makeUnsafe(call.createdAt) }),
      ),
    });
  });

  const check = (threadId: ThreadId | null) =>
    threadId === null ? Effect.void : Queue.offer(pending, threadId).pipe(Effect.asVoid);

  yield* Stream.runForEach(registry.changes, (change) =>
    change.kind === "record-changed" ? check(change.threadId) : Effect.void,
  ).pipe(Effect.forkScoped({ startImmediately: true }));
  yield* Stream.runForEach(calls.changes, (change) =>
    change.kind === "person-acted-on-call"
      ? Effect.void
      : Effect.flatMap(registry.coordinatorThreadId, check),
  ).pipe(Effect.forkScoped({ startImmediately: true }));
  yield* Stream.runForEach(Stream.fromQueue(pending), (threadId) =>
    sync(threadId).pipe(
      Effect.catch((error) =>
        Effect.logWarning("syncing a thread with the coordinator failed", { threadId, error }).pipe(
          Effect.andThen(
            Effect.sleep(RETRY_DELAY).pipe(Effect.andThen(check(threadId)), Effect.forkIn(scope)),
          ),
        ),
      ),
    ),
  ).pipe(Effect.forkScoped({ startImmediately: true }));

  // A stop between a coordinator change and its sync leaves marks only the threads still know about.
  const marked = yield* projections
    .getCoordinationMarkedThreadIds()
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning("reading threads marked by a coordinator failed", { error }).pipe(
          Effect.as([]),
        ),
      ),
    );
  yield* check(yield* registry.coordinatorThreadId);
  for (const threadId of new Set([...(yield* registry.overseenThreadIds), ...marked]))
    yield* check(threadId);
});

export const layer = Layer.effectDiscard(make);
