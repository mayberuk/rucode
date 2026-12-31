import type {
  IsoDateTime,
  RunId,
  RuntimeRequestId,
  ThreadId,
  MessageId,
} from "@t3tools/contracts/baseSchemas";
import type {
  CoordinatorError,
  CoordinatorPullRequest,
  OverseenLink,
  OverseenReason,
  SourceHealth,
} from "@t3tools/contracts/coordinator";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadWait,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderFailureClass,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  isOrchestrationV2WorkActive,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import { isScheduledFreshRun } from "../orchestration-v2/contextBoundary.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { forkParked } from "../serverActivation.ts";
import {
  candidateOf,
  dispatchMessageReason,
  dispatchShellReason,
  lineageReason,
} from "./autoOversee.ts";
import type { RegistryChange } from "./CoordinatorRegistry.ts";
import { writtenQuestion } from "./questionBlock.ts";

/** Names one passing, or one second move, of a wait's end. */
export const waitEndKey = (wait: OrchestrationV2ThreadWait, movedAgain: boolean) =>
  movedAgain ? `${wait.taskId}:moved` : `${wait.taskId}:passed:${wait.toldAt}`;

/** The questions the thread's own runs asked. Older child threads still store copies of their parent's. */
export const ownQuestions = Effect.fnUntraced(function* (
  projections: ProjectionStore.ProjectionStoreV2Shape,
  thread: OrchestrationV2AppThread,
) {
  const asked = (thread.openQuestions ?? []).flatMap(({ key, runId, text, messageId }) =>
    runId === undefined ? [] : [{ key, runId, text, messageId }],
  );
  if (asked.length === 0) return [];
  const own = yield* projections
    .getThreadRecords(thread.id, ["runs"], { runIds: asked.map(({ runId }) => runId) })
    .pipe(
      Effect.map(({ runs }) => new Set(runs.map(({ id }) => id))),
      // A replayed event can name a thread that is gone by now.
      Effect.catchTags({
        ProjectionStoreThreadNotFoundError: () => Effect.succeed(new Set<RunId>()),
      }),
    );
  return asked.filter(({ runId }) => own.has(runId));
});

/** Adds each question's whole wording, read from the message that asked it. */
export const withWholeText = Effect.fnUntraced(function* <
  A extends { readonly text: string; readonly messageId?: MessageId | undefined },
>(
  projections: ProjectionStore.ProjectionStoreV2Shape,
  threadId: ThreadId,
  questions: ReadonlyArray<A>,
) {
  const ids = questions.flatMap(({ messageId }) => messageId ?? []);
  const messages = ids.length === 0 ? null : yield* projections.getMessagesById(threadId, ids);
  return questions.map((question) => {
    const message =
      question.messageId === undefined ? undefined : messages?.get(question.messageId);
    return {
      ...question,
      ...(message === undefined ? {} : { full: writtenQuestion(message.text, question.text) }),
    };
  });
});

/** What the ingest asks of the registry, which owns how links and facts are stored. */
export interface IngestHost {
  readonly coordinatorThreadId: () => ThreadId | null;
  readonly coordinatorSince: () => IsoDateTime | null;
  readonly linkOf: (threadId: ThreadId) => OverseenLink | undefined;
  readonly launchedAlone: (threadId: ThreadId) => boolean;
  readonly isOverseen: (threadId: ThreadId) => boolean;
  readonly autoOversee: (
    threadId: ThreadId,
    reason: OverseenReason,
  ) => Effect.Effect<void, CoordinatorError>;
  readonly emit: (change: RegistryChange) => Effect.Effect<void>;
  readonly setProvider: (
    threadId: ThreadId,
    thread: OrchestrationV2AppThread,
  ) => Effect.Effect<void, CoordinatorError>;
  readonly recordLaunchedWorkdir: (
    threadId: ThreadId,
    workdir: string,
  ) => Effect.Effect<void, CoordinatorError>;
  readonly refreshHelpers: (threadId: ThreadId) => Effect.Effect<void, CoordinatorError>;
  readonly setPullRequest: (
    threadId: ThreadId,
    link: ThreadPullRequestLink,
  ) => Effect.Effect<CoordinatorPullRequest, CoordinatorError>;
  readonly replacePullRequests: (
    threadId: ThreadId,
    links: ReadonlyArray<ThreadPullRequestLink>,
    observedAt: IsoDateTime,
  ) => Effect.Effect<void, CoordinatorError>;
  readonly setWaitingOnPerson: (
    threadId: ThreadId,
    since: IsoDateTime,
  ) => Effect.Effect<void, CoordinatorError>;
  readonly clearWaitingOnPerson: (threadId: ThreadId) => Effect.Effect<void, CoordinatorError>;
  readonly recordFailure: (
    threadId: ThreadId,
    failure: {
      readonly runId: RunId;
      readonly errorClass: OrchestrationV2ProviderFailureClass | null;
      readonly resetAt?: IsoDateTime;
    },
  ) => Effect.Effect<void, CoordinatorError>;
  readonly clearFailure: (threadId: ThreadId) => Effect.Effect<void, CoordinatorError>;
  readonly setLastHeard: (
    threadId: ThreadId,
    at: IsoDateTime,
  ) => Effect.Effect<void, CoordinatorError>;
  readonly recomputeSpend: (threadId: ThreadId) => Effect.Effect<void, CoordinatorError>;
  readonly setHealth: (health: SourceHealth) => Effect.Effect<void>;
}

/** RestartContinuation gives up on a run after this many restart continuations in a row. */
const MAX_CONTINUATION_CHAIN = 3;
/** Same value as CONTINUATION_LOOP_WINDOW_MS in RestartContinuation.ts. */
const CONTINUATION_LOOP_WINDOW_MS = 5 * 60 * 1_000;
/** A continuation is created right after startup recovery; this leaves room for a slow start. */
const CONTINUATION_WINDOW = Duration.seconds(90);
const IDLE_AFTER = Duration.minutes(10);
/** When a turn that left nothing to wake its thread is reported, without waiting for `IDLE_AFTER`. */
const STOPPED_AFTER = Duration.minutes(2);
const CURSOR_SAVE_INTERVAL = Duration.seconds(2);
const CURSOR_SAVE_EVENTS = 100;
const HEALTH_CHECK_INTERVAL = Duration.seconds(30);
const STREAM_RETRY_DELAY = Duration.seconds(30);
const HANDLER_RETRIES = 2;
const HANDLER_BACKOFF = Duration.millis(500);
/** An event whose handling failed this many times in a row is dead-lettered and skipped. */
const DEAD_LETTER_AFTER = 5;
const SOURCE_BUDGET_SECONDS = 120;
const DETAIL_MAX = 200;

const CUT_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "failed",
  "interrupted",
  "cancelled",
]);
const ACTIVE_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "starting",
  "running",
]);
const TERMINAL_TURN_STATUSES = new Set(["completed", "failed", "interrupted", "cancelled"]);

const oneLine = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= DETAIL_MAX ? line : `${line.slice(0, DETAIL_MAX - 1)}…`;
};

const hasAppThreadPayload = (
  event: OrchestrationV2DomainEvent,
): event is Extract<OrchestrationV2DomainEvent, { readonly payload: OrchestrationV2AppThread }> =>
  event.type.startsWith("thread.") &&
  event.type !== "thread.pull-request-link-updated" &&
  event.type !== "thread.visit-recorded";

/**
 * Follows the domain event log from the saved cursor (catch-up, then live, with no gap) and turns
 * events into registry facts and changes. The cursor is settled before this returns, so an event
 * written afterwards is never skipped; the loops run until the scope closes, which saves the cursor.
 */
export const runDomainEventIngest = Effect.fn("DomainEventIngest.run")(function* (
  host: IngestHost,
) {
  const sink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const store = yield* CoordinatorStore.CoordinatorStore;
  const scope = yield* Scope.Scope;
  // Only reads command names, so it asks nothing of the registry's layer.
  const path = yield* Effect.provide(Path.Path, Path.layer);

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const overseeState = () => ({
    coordinatorThreadId: host.coordinatorThreadId(),
    coordinatorSince: host.coordinatorSince(),
    linkOf: host.linkOf,
    launchedAlone: host.launchedAlone,
  });
  const logFailure = (message: string, details: Record<string, unknown>) =>
    Effect.catchCause((cause) => Effect.logWarning(message, { ...details, cause }));

  const seed = Effect.gen(function* () {
    for (const entry of yield* projections.listActiveThreads()) {
      const shell = yield* projections.getThreadShell(entry.id);
      if (shell === null) continue;
      const reason = lineageReason(candidateOf(shell), overseeState());
      if (reason !== null) yield* host.autoOversee(entry.id, reason);
    }
  });

  let processed = 0;
  let savedSequence = 0;
  let unsavedEvents = 0;
  let settled = false;
  let streamError: string | null = null;
  let lastProgressAt = yield* DateTime.nowAsDate;
  let processedAtLastCheck = 0;

  const healthOf = (state: SourceHealth["state"], detail?: string): SourceHealth => ({
    source: "rucode-events",
    state,
    lastHeardAt: lastProgressAt.toISOString(),
    budgetSeconds: SOURCE_BUDGET_SECONDS,
    ...(detail === undefined ? {} : { detail: oneLine(detail) }),
  });

  // A failed cursor read is not a missing cursor: treating it as one would re-seed at the latest
  // sequence and skip every event written since the last save.
  const settle = Effect.gen(function* () {
    const saved = yield* store.getCursor("domain-events");
    if (Option.isSome(saved)) {
      processed = saved.value;
    } else {
      // The first start shows what is happening now; replaying history would wake on old news.
      processed = yield* sink.latestSequence();
      yield* seed.pipe(logFailure("seeding coordinator links failed", {}));
      yield* store
        .putCursor("domain-events", processed, yield* nowIso)
        .pipe(logFailure("saving the coordinator event cursor failed", {}));
    }
    savedSequence = processed;
    processedAtLastCheck = processed;
    settled = true;
    streamError = null;
    yield* host.setHealth(healthOf("live"));
  });

  const failSettling = Effect.fnUntraced(function* (error: { readonly message: string }) {
    streamError = error.message;
    yield* host.setHealth(healthOf("failed", error.message));
    yield* Effect.logWarning("settling the coordinator event cursor failed", { error });
  });
  yield* settle.pipe(Effect.catch(failSettling));

  const lastHeard = new Map<ThreadId, IsoDateTime>();
  const saveCursor = Effect.gen(function* () {
    const through = processed;
    const heard = [...lastHeard];
    lastHeard.clear();
    for (const [threadId, at] of heard) yield* host.setLastHeard(threadId, at);
    if (through <= savedSequence) return;
    yield* store.putCursor("domain-events", through, yield* nowIso);
    savedSequence = through;
    unsavedEvents = 0;
  }).pipe(logFailure("saving the coordinator event cursor failed", {}));
  yield* Effect.addFinalizer(() => saveCursor);

  const pendingFailures = new Map<RunId, ThreadId>();
  const cutRuns = new Set<RunId>();
  const askedRequests = new Set<RuntimeRequestId>();
  const waitingRequests = new Set<RuntimeRequestId>();
  // These sets are filled only after an event's effects succeed, so a retried event is not
  // mistaken for one already handled.
  const seenMessages = new Set<MessageId>();
  const seenQuestions = new Set<string>();
  const seenWaitEnds = new Set<string>();
  const idleGeneration = new Map<ThreadId, number>();
  const idleReported = new Map<ThreadId, IsoDateTime>();
  const newestEnds = new Map<ThreadId, DateTime.Utc>();

  const reportFailure = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
    const shell = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    const errorClass = shell?.lastErrorClass ?? null;
    const resetAt =
      errorClass === "usage_limit" ? (shell?.usageLimitResetAt ?? undefined) : undefined;
    const failure = { runId, errorClass, ...(resetAt === undefined ? {} : { resetAt }) };
    if (host.isOverseen(threadId)) yield* host.recordFailure(threadId, failure);
    yield* host.emit({ kind: "thread-run-failed", threadId, ...failure });
  });

  const hasOverseenParent = Effect.fnUntraced(function* (threadId: ThreadId) {
    const thread = yield* projections.findThread(threadId);
    const parent = thread?.lineage.parentThreadId ?? null;
    return parent !== null && host.isOverseen(parent);
  });

  const chainExhausted = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const { runs } = yield* projections.getThreadRecords(run.threadId, ["runs"]);
    const byId = new Map(runs.map((candidate) => [candidate.id, candidate]));
    const loopWindowStart =
      DateTime.toEpochMillis(run.completedAt ?? run.requestedAt) - CONTINUATION_LOOP_WINDOW_MS;
    let length = 0;
    let current: OrchestrationV2Run | undefined = run;
    while (current?.restartContinuationOfRunId !== undefined && length < MAX_CONTINUATION_CHAIN) {
      if (DateTime.toEpochMillis(current.requestedAt) < loopWindowStart) break;
      length += 1;
      current = byId.get(current.restartContinuationOfRunId);
    }
    return length >= MAX_CONTINUATION_CHAIN;
  });

  const later = (delay: Duration.Duration, effect: Effect.Effect<void>) =>
    Effect.sleep(delay).pipe(Effect.andThen(effect), Effect.forkIn(scope), Effect.asVoid);

  /** A schedule's fresh run is a side conversation; the coordinator's own session goes on past it. */
  let lastRead: { readonly runId: RunId; readonly side: boolean } | null = null;
  const isSideRun = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
    if (lastRead?.runId === runId) return lastRead.side;
    const { runs, turnItems } = yield* projections
      .getThreadRecords(threadId, ["runs", "turnItems"], {
        runIds: [runId],
        turnItemRunIds: [runId],
        turnItemTypes: ["user_message"],
      })
      .pipe(
        Effect.catchTags({
          ProjectionStoreThreadNotFoundError: () => Effect.succeed({ runs: [], turnItems: [] }),
        }),
      );
    const run = runs.find(({ id }) => id === runId);
    if (run === undefined) return false;
    const side = isScheduledFreshRun(run, turnItems);
    lastRead = { runId, side };
    return side;
  });

  const onRun = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    if (run.threadId === host.coordinatorThreadId()) {
      const kind = CUT_STATUSES.has(run.status)
        ? "coordinator-run-stopped"
        : run.status === "completed"
          ? "coordinator-run-ended"
          : run.freshContext === true &&
              ACTIVE_STATUSES.has(run.status) &&
              !(yield* isSideRun(run.threadId, run.id))
            ? "coordinator-run-fresh"
            : null;
      if (kind !== null) {
        yield* host.emit({
          kind,
          threadId: run.threadId,
          runId: run.id,
          ...(kind === "coordinator-run-fresh" && run.handover === true
            ? { handoverMessageId: run.userMessageId }
            : {}),
        });
      }
    }
    const continued = run.restartContinuationOfRunId;
    if (continued !== undefined && pendingFailures.delete(continued)) {
      yield* host.emit({
        kind: "thread-run-continued",
        threadId: run.threadId,
        runId: continued,
        continuationRunId: run.id,
      });
    }
    // A failed child of an overseen thread is reported without being overseen itself; the
    // child-failure rule names its parent, and it keeps no facts of its own.
    if (
      !host.isOverseen(run.threadId) &&
      !(CUT_STATUSES.has(run.status) && (yield* hasOverseenParent(run.threadId)))
    ) {
      return;
    }

    if (ACTIVE_STATUSES.has(run.status)) {
      idleGeneration.set(run.threadId, (idleGeneration.get(run.threadId) ?? 0) + 1);
      yield* host.clearFailure(run.threadId);
      return;
    }
    // A run cancelled before it started was never cut short.
    if (CUT_STATUSES.has(run.status) && run.startedAt !== null && !cutRuns.has(run.id)) {
      const exhausted = yield* chainExhausted(run);
      if (exhausted) {
        yield* reportFailure(run.threadId, run.id);
        cutRuns.add(run.id);
        return;
      }
      pendingFailures.set(run.id, run.threadId);
      yield* later(
        CONTINUATION_WINDOW,
        Effect.suspend(() =>
          pendingFailures.delete(run.id) ? reportFailure(run.threadId, run.id) : Effect.void,
        ).pipe(logFailure("reporting a failed run failed", { runId: run.id })),
      );
      cutRuns.add(run.id);
      return;
    }
    if (run.status === "completed") {
      const shell = yield* projections.getThreadShell(run.threadId);
      if (
        shell === null ||
        shell.activeRunId !== null ||
        backgroundWorkHoldsCompletion(shell.pendingBackgroundTasks ?? [])
      ) {
        return;
      }
      const generation = (idleGeneration.get(run.threadId) ?? 0) + 1;
      idleGeneration.set(run.threadId, generation);
      // The shell shows the highest-numbered run, which may never have started, and held messages can
      // end after it. A late update to a run that ended earlier is not a new stop.
      const shownEnd =
        shell.latestRunStartedAt != null
          ? shell.latestRunCompletedAt
          : latestExecutedRun((yield* projections.getThreadRecords(run.threadId, ["runs"])).runs)
              ?.completedAt;
      let newestEnd =
        newestEnds.get(run.threadId) ?? run.completedAt ?? shownEnd ?? (yield* DateTime.now);
      for (const end of [run.completedAt, shownEnd]) {
        if (end != null) newestEnd = DateTime.max(newestEnd, end);
      }
      newestEnds.set(run.threadId, newestEnd);
      const since = DateTime.formatIso(newestEnd);
      yield* later(
        STOPPED_AFTER,
        Effect.suspend(() =>
          idleGeneration.get(run.threadId) === generation &&
          idleReported.get(run.threadId) !== since
            ? host.emit({ kind: "thread-idle", threadId: run.threadId, since, early: true })
            : Effect.void,
        ),
      );
      yield* later(
        IDLE_AFTER,
        Effect.suspend(() => {
          if (idleGeneration.get(run.threadId) !== generation) return Effect.void;
          if (idleReported.get(run.threadId) === since) return Effect.void;
          idleReported.set(run.threadId, since);
          return host.emit({ kind: "thread-idle", threadId: run.threadId, since });
        }),
      );
    }
  });

  const onRecordedQuestions = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
    if (
      thread.overseenByThreadId == null ||
      thread.overseenByThreadId !== host.coordinatorThreadId()
    )
      return;
    const asked = (yield* ownQuestions(projections, thread)).flatMap((question) => {
      // A coordinator that takes over has not heard it.
      const id = `${thread.overseenByThreadId}:${thread.id}:${question.key}:${question.runId}`;
      return seenQuestions.has(id) ? [] : [{ id, ...question }];
    });
    for (const { id, runId, text, full } of yield* withWholeText(projections, thread.id, asked)) {
      yield* host.emit({
        kind: "thread-needs-input",
        threadId: thread.id,
        asked: { runId, text, ...(full === undefined ? {} : { full }) },
      });
      seenQuestions.add(id);
    }
  });

  const onWaits = Effect.fnUntraced(function* (thread: OrchestrationV2AppThread) {
    for (const wait of thread.waits ?? []) {
      for (const movedAgain of [false, true]) {
        if (movedAgain ? wait.moved !== 2 : wait.toldAt === undefined) continue;
        const id = `${thread.id}:${waitEndKey(wait, movedAgain)}`;
        if (seenWaitEnds.has(id)) continue;
        yield* host.emit({ kind: "wait-end", threadId: thread.id, wait, movedAgain });
        seenWaitEnds.add(id);
      }
    }
  });

  const askCard = Effect.fnUntraced(function* (threadId: ThreadId, requestId: RuntimeRequestId) {
    if (askedRequests.has(requestId)) return;
    yield* host.emit({ kind: "thread-needs-input", threadId, requestId });
    askedRequests.add(requestId);
  });

  const handle = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
    if (host.isOverseen(event.threadId)) {
      lastHeard.set(event.threadId, DateTime.formatIso(event.occurredAt));
    }
    if (hasAppThreadPayload(event)) {
      const thread = event.payload;
      const reason = lineageReason(candidateOf(thread), overseeState());
      if (reason !== null) yield* host.autoOversee(thread.id, reason);
      yield* onRecordedQuestions(thread);
      // No link is ever written for another environment's launch, so nothing else announces it.
      if (
        event.type === "thread.created" &&
        thread.launchedFrom?.coordinates === true &&
        thread.launchedFrom.environmentId !== undefined
      )
        yield* host.emit({ kind: "record-changed", threadId: thread.id });
      if (!host.isOverseen(thread.id)) return;
      yield* onWaits(thread);
      if (thread.worktreePath !== null)
        yield* host.recordLaunchedWorkdir(thread.id, thread.worktreePath);
      if (
        event.type === "thread.model-selection-updated" ||
        event.type === "thread.provider-switched"
      ) {
        yield* host.setProvider(thread.id, thread);
      }
      if (event.type === "thread.pull-request-synced") {
        yield* host.replacePullRequests(
          thread.id,
          thread.pullRequests ?? [],
          DateTime.formatIso(event.occurredAt),
        );
      }
      if (
        event.type === "thread.settled" ||
        event.type === "thread.unsettled" ||
        event.type === "thread.archived" ||
        event.type === "thread.unarchived" ||
        event.type === "thread.deleted" ||
        event.type === "thread.guest-share-updated" ||
        event.type === "thread.pinned"
      ) {
        yield* host.emit({ kind: "record-changed", threadId: thread.id });
      }
      return;
    }
    switch (event.type) {
      case "run.created":
      case "run.updated": {
        yield* onRun(event.payload);
        if (!host.isOverseen(event.threadId)) return;
        const thread = yield* projections.findThread(event.threadId);
        if (
          thread?.lineage.relationshipToParent === "subagent" &&
          thread.lineage.parentThreadId !== null
        ) {
          yield* host.emit({ kind: "record-changed", threadId: event.threadId });
        }
        return;
      }
      case "subagent.updated":
        if (host.isOverseen(event.threadId)) yield* host.refreshHelpers(event.threadId);
        return;
      case "runtime-request.updated": {
        const request = event.payload;
        if (request.kind !== "user_input" || !host.isOverseen(event.threadId)) return;
        if (request.status !== "pending") return yield* host.clearWaitingOnPerson(event.threadId);
        // Not `askedRequests`: where the card comes first, it has already woken the coordinator.
        if (waitingRequests.has(request.id)) return;
        yield* host.setWaitingOnPerson(event.threadId, DateTime.formatIso(request.createdAt));
        // Only the card holds the question's words, and some providers publish it after this.
        const { turnItems } = yield* projections.getThreadRecords(event.threadId, ["turnItems"], {
          turnItemRequestIds: [request.id],
        });
        if (turnItems.some((item) => item.type === "user_input_request"))
          yield* askCard(event.threadId, request.id);
        waitingRequests.add(request.id);
        return;
      }
      case "message.updated": {
        const message = event.payload;
        if (
          message.role !== "user" ||
          message.createdBy !== "user" ||
          message.streaming ||
          seenMessages.has(message.id)
        ) {
          return;
        }
        const reason = dispatchMessageReason(message.text);
        if (reason !== null) yield* host.autoOversee(event.threadId, reason);
        seenMessages.add(message.id);
        if (
          event.threadId === host.coordinatorThreadId() &&
          message.scheduledTaskId === undefined
        ) {
          yield* host.emit({ kind: "coordinator-addressed", threadId: event.threadId });
        }
        if (
          host.isOverseen(event.threadId) &&
          (message.creationSource === "web" || message.creationSource === "mobile")
        ) {
          yield* host.emit({
            kind: "person-message",
            threadId: event.threadId,
            at: DateTime.formatIso(message.createdAt),
          });
        }
        return;
      }
      case "turn-item.updated": {
        const item = event.payload;
        if (
          item.type === "user_input_request" &&
          isOrchestrationV2WorkActive(item.status) &&
          host.isOverseen(event.threadId)
        ) {
          return yield* askCard(event.threadId, item.requestId);
        }
        const reason =
          item.type === "command_execution"
            ? dispatchShellReason(path, item.input)
            : item.type === "user_message" && item.createdBy === "user"
              ? dispatchMessageReason(item.text)
              : null;
        if (reason !== null) yield* host.autoOversee(event.threadId, reason);
        return;
      }
      case "thread.pull-request-link-updated": {
        if (!host.isOverseen(event.threadId)) return;
        const pullRequest = yield* host.setPullRequest(event.threadId, event.payload);
        return yield* host.emit({
          kind: "pull-request-checks",
          threadId: event.threadId,
          number: pullRequest.number,
          repository: pullRequest.repository,
          checks: pullRequest.checks,
        });
      }
      case "provider-turn.updated": {
        const turn = event.payload;
        const usage = turn.tokenUsage;
        if (
          event.threadId === host.coordinatorThreadId() &&
          (usage !== undefined || (turn.status === "running" && turn.startedAt !== null)) &&
          !(event.runId !== undefined && (yield* isSideRun(event.threadId, event.runId)))
        ) {
          yield* host.emit({
            kind: "coordinator-context",
            threadId: event.threadId,
            ...(event.runId === undefined ? {} : { runId: event.runId }),
            turnStartedAt: turn.startedAt === null ? null : DateTime.formatIso(turn.startedAt),
            usedTokens: usage?.usedTokens ?? null,
            promptCacheExpiresAt: usage?.promptCacheExpiresAt ?? null,
            ...(usage?.autoCompactThreshold === undefined
              ? {}
              : { autoCompactThreshold: usage.autoCompactThreshold }),
            ...(usage?.maxTokens === undefined ? {} : { maxTokens: usage.maxTokens }),
          });
        }
        if (turn.turnTokenUsage === undefined || !TERMINAL_TURN_STATUSES.has(turn.status)) return;
        // Spend is recomputed from the turns on every later event, so a failure here must not hold up the log.
        const recompute = (threadId: ThreadId) =>
          host
            .recomputeSpend(threadId)
            .pipe(logFailure("recomputing the spend of a thread failed", { threadId }));
        if (host.isOverseen(event.threadId)) yield* recompute(event.threadId);
        const thread = yield* projections.findThread(event.threadId);
        const parent = thread?.lineage.parentThreadId ?? null;
        if (parent !== null && host.isOverseen(parent)) yield* recompute(parent);
        return;
      }
      default:
        return;
    }
  });

  // A failing event stops the stream and is delivered again from `processed`. The fifth failure in a
  // row at one sequence skips it, so a fault lasting about two minutes loses that event.
  let failing = { sequence: -1, count: 0 };

  const deadLetter = Effect.fnUntraced(function* (
    stored: OrchestrationV2StoredEvent,
    cause: Cause.Cause<unknown>,
  ) {
    const now = yield* nowIso;
    const summary = oneLine(
      `event ${stored.sequence} (${stored.event.type}) was skipped after ${DEAD_LETTER_AFTER} failures`,
    );
    yield* store.putRecord({
      kind: "dead-letter",
      id: `dead_${stored.sequence}`,
      status: "unread",
      threadId: stored.event.threadId,
      createdAt: now,
      updatedAt: now,
      body: {
        sequence: stored.sequence,
        type: stored.event.type,
        cause: Cause.pretty(cause).slice(0, 2_000),
        summary,
        at: now,
      },
    });
    yield* Effect.logError("coordinator event skipped after repeated failures", {
      sequence: stored.sequence,
      type: stored.event.type,
      cause,
    });
  });

  const process = (stored: OrchestrationV2StoredEvent) =>
    handle(stored.event).pipe(
      Effect.retry({
        times: HANDLER_RETRIES,
        schedule: Schedule.exponential(HANDLER_BACKOFF),
      }),
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          failing = {
            sequence: stored.sequence,
            count: failing.sequence === stored.sequence ? failing.count + 1 : 1,
          };
          if (failing.count < DEAD_LETTER_AFTER) {
            yield* Effect.logWarning("coordinator event handling failed", {
              sequence: stored.sequence,
              type: stored.event.type,
              failures: failing.count,
              cause,
            });
            return yield* Effect.fail({
              message: `handling event ${stored.sequence} (${stored.event.type}) failed`,
            });
          }
          yield* deadLetter(stored, cause).pipe(
            Effect.mapError((error) => ({
              message: `could not dead-letter event ${stored.sequence}: ${error.message}`,
            })),
          );
          failing = { sequence: -1, count: 0 };
        }),
      ),
      Effect.andThen(
        Effect.suspend(() => {
          processed = Math.max(processed, stored.sequence);
          unsavedEvents += 1;
          return unsavedEvents >= CURSOR_SAVE_EVENTS ? saveCursor : Effect.void;
        }),
      ),
    );

  const checkHealth = Effect.gen(function* () {
    const now = yield* DateTime.nowAsDate;
    if (streamError !== null) return yield* host.setHealth(healthOf("failed", streamError));
    const latest = yield* sink.latestSequence().pipe(Effect.option);
    if (latest._tag === "None") {
      return yield* host.setHealth(healthOf("failed", "could not read the latest event sequence"));
    }
    if (processed >= latest.value || processed > processedAtLastCheck) {
      lastProgressAt = now;
      processedAtLastCheck = processed;
      return yield* host.setHealth(healthOf("live"));
    }
    processedAtLastCheck = processed;
    const stalled = now.getTime() - lastProgressAt.getTime() >= SOURCE_BUDGET_SECONDS * 1000;
    yield* host.setHealth(
      stalled
        ? healthOf(
            "silent",
            `${latest.value - processed} events behind since ${lastProgressAt.toISOString()}`,
          )
        : healthOf("live"),
    );
  });

  const follow: Effect.Effect<void> = Effect.suspend(() =>
    (settled ? Effect.void : settle).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          Stream.runForEach(sink.stream({ afterSequence: processed, bounded: false }), process),
        ),
      ),
    ),
  ).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        streamError = error.message;
        yield* host.setHealth(healthOf("failed", error.message));
        yield* Effect.logWarning("coordinator domain event stream failed", { error });
        yield* Effect.sleep(STREAM_RETRY_DELAY);
        streamError = null;
      }),
    ),
    Effect.forever,
  );

  yield* forkParked(follow);
  yield* forkParked(
    Effect.sleep(CURSOR_SAVE_INTERVAL).pipe(Effect.andThen(saveCursor), Effect.forever),
  );
  yield* forkParked(
    Effect.sleep(HEALTH_CHECK_INTERVAL).pipe(Effect.andThen(checkHealth), Effect.forever),
  );
});
