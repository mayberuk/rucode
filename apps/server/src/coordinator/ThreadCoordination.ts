import { CommandId, type OrchestrationV2AppThread, type ThreadId } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { callQuestion, detectRunAsks } from "../orchestration-v2/needsYouQuestions.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Calls from "./CoordinatorCalls.ts";
import * as Registry from "./CoordinatorRegistry.ts";
import { RUN_BY_COORDINATOR } from "./CoordinatorRunThreads.ts";

const RETRY_DELAY = "1 minute";
const WAITING_CALLS_MAX = 100;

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

  /**
   * A card words its question anew, so the run that asked both is all that ties them together. A
   * run that asked more than one question leaves open which of them its card was about.
   */
  const closedOnCards = Effect.fn("ThreadCoordination.closedOnCards")(function* (
    thread: OrchestrationV2AppThread,
  ) {
    const asked = (thread.openQuestions ?? []).flatMap(({ key, runId, writtenInRunId }) =>
      runId === undefined ? [] : [{ key, runId, writtenIn: writtenInRunId ?? runId }],
    );
    return yield* Effect.filter(
      asked,
      Effect.fnUntraced(function* ({ key, writtenIn }) {
        const { runs, turnItems } = yield* projections.getThreadRecords(
          thread.id,
          ["runs", "turnItems"],
          { runIds: [writtenIn], turnItemRunId: writtenIn, turnItemTypes: ["assistant_message"] },
        );
        const { questions } = detectRunAsks(turnItems);
        const run = runs[0];
        if (!run?.startedAt || !run.completedAt) return false;
        if (questions.length !== 1 || questions[0]?.key !== key) return false;
        const startedAt = run.startedAt.epochMilliseconds;
        const cards = (yield* calls.list({
          before: DateTime.formatIso(run.completedAt),
          limit: WAITING_CALLS_MAX,
        })).filter(
          (call) =>
            Date.parse(call.createdAt) >= startedAt &&
            [call.status, call.previousStatus].includes("waits-for-you"),
        );
        return cards.length > 0 && cards.every(({ status }) => status !== "waits-for-you");
      }),
    );
  });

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
    const followedByThreadId = !isCoordinator && reason !== null ? coordinator : null;
    // Facts about overseen threads change all day; only a changed mark is worth a command.
    if (
      !isCoordinator &&
      overseenByThreadId === (thread.overseenByThreadId ?? null) &&
      followedByThreadId === (thread.followedByThreadId ?? null) &&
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
      followedByThreadId,
      waitingCalls: waiting
        .filter((call) => !call.waitsForChief)
        .map((call) => callQuestion({ ...call, createdAt: DateTime.makeUnsafe(call.createdAt) })),
      settledQuestions: isCoordinator ? yield* closedOnCards(thread) : [],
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
