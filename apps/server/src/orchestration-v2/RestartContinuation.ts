import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  isDispatchPairSeatThreadId,
  isOrchestrationV2WorkActive,
  MessageId,
  type OrchestrationV2Run,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
  ProjectionRecords,
  ProjectionRuntimeRecoveryState,
} from "./ProjectionStore.ts";

import * as ServerSettings from "../serverSettings.ts";
import { isNativeMaintenanceCommand } from "./CommandPolicy.ts";
import { ExternalSessionHolds } from "./ExternalSessionHolds.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import {
  type BackgroundWorkLossCause,
  awaitingProviderThreadId,
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  continuationFailedBeforePrompt,
  isAwaitedWork,
  isRestartContinuationSource,
  cancelledBeforeStart,
  isRestartNoteSource,
  neverStarted,
  restartAdoptedBackgroundWorkNote,
  restartCancelledBackgroundWorkNote,
  restartContinuationBlockReason,
  restartContinuationNote,
  restartResumableSubagentsNote,
  rosterTaskWork,
} from "./RestartBackgroundNote.ts";

const CONTINUE_PROMPT =
  "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.";

const MAX_CONTINUATION_CHAIN = 3;
const CONTINUATION_LOOP_WINDOW_MS = 5 * 60 * 1_000;

export function restartContinuationBlocked(
<<<<<<< HEAD
  projection: Pick<
    ProjectionRuntimeRecoveryState,
    "thread" | "runtimeRequests" | "providerTurns" | "turnItems"
  >,
  source: OrchestrationV2Run,
  now: DateTime.Utc,
  settled: boolean,
): boolean {
  const { thread } = projection;
  if (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.settledOverride === "settled" ||
    // dp's reconcile restarts a pair seat with its context; a generic continue prompt races it.
    isDispatchPairSeatThreadId(thread.id) ||
    snoozeHoldsRun(thread, source, now)
  )
    return true;
  const turn = latestProviderTurnForAttempt(projection.providerTurns, source.activeAttemptId);
  if (
    !settled &&
    turn !== undefined &&
    (turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted")
  )
    return true;
  const waitingRequest = projection.runtimeRequests.some(
    (request) =>
      request.kind !== "dynamic_tool_call" &&
      request.kind !== "auth_refresh" &&
      request.responseCapability.type !== "message" &&
      (request.status === "pending" ||
        ((request.status === "expired" || request.status === "cancelled") &&
          request.responseCapability.type === "not_resumable" &&
          turn !== undefined &&
          turn.id === request.providerTurnId)),
  );
  if (waitingRequest) return true;
  return projection.turnItems.some(
    (item) =>
      item.type === "secret_request" &&
      item.runId === source.id &&
      (item.secretStatus === "pending" ||
        (item.secretStatus === "cancelled" &&
          item.completedAt !== null &&
          source.completedAt !== null &&
          DateTime.Equivalence(item.completedAt, source.completedAt))),
  );
=======
  ...args: Parameters<typeof restartContinuationBlockReason>
) {
  return restartContinuationBlockReason(...args) !== undefined;
>>>>>>> refs/upstream-sync/pin
}

/** A server rule's snooze lets a run that began under it go on; a person's snooze holds every run. */
function snoozeHoldsRun(
  thread: ProjectionRuntimeRecoveryState["thread"],
  run: OrchestrationV2Run,
  now: DateTime.Utc,
): boolean {
  if (thread.snoozedUntil == null || !DateTime.isGreaterThan(thread.snoozedUntil, now))
    return false;
  return (
    thread.ruleSnoozedUntil == null ||
    !DateTime.Equivalence(thread.ruleSnoozedUntil, thread.snoozedUntil) ||
    thread.snoozedAt == null ||
    !DateTime.isGreaterThan(run.startedAt ?? run.requestedAt, thread.snoozedAt)
  );
}

/** A Stop from the user, or from the parent that delegated the task, that a restart cut short. */
export const restartStopRequested = Effect.fn("RestartContinuation.restartStopRequested")(
  function* <E>(
    getThreadRecords: <K extends ProjectionRecordField>(
      threadId: ThreadId,
      fields: ReadonlyArray<K>,
      filter: ProjectionRecordFilter,
    ) => Effect.Effect<ProjectionRecords<K>, E>,
    thread: Pick<ProjectionRuntimeRecoveryState["thread"], "id" | "lineage" | "forkedFrom">,
    source: Pick<OrchestrationV2Run, "id" | "delegatedTaskId">,
  ) {
    const { turnItems } = yield* getThreadRecords(thread.id, ["turnItems"], {
      turnItemRunIds: [source.id],
      turnItemTypes: ["run_interrupt_request"],
      turnItemStatuses: ["completed"],
    });
    if (turnItems.some((item) => item.runId === source.id && item.type === "run_interrupt_request"))
      return true;
    const { lineage, forkedFrom } = thread;
    const taskId =
      source.delegatedTaskId ?? (forkedFrom?.type === "node" ? forkedFrom.nodeId : undefined);
    if (
      lineage.relationshipToParent !== "subagent" ||
      lineage.parentThreadId === null ||
      taskId === undefined
    )
      return false;
    const task = (yield* getThreadRecords(lineage.parentThreadId, ["subagents"], {
      subagentIds: [taskId],
    })).subagents.find((candidate) => candidate.id === taskId);
    // A settled task no longer owns later work in its thread.
    if (
      task === undefined ||
      task.runId === null ||
      task.result !== null ||
      !isOrchestrationV2WorkActive(task.status)
    )
      return false;
    return (
      (yield* getThreadRecords(lineage.parentThreadId, ["turnItems"], {
        turnItemTypes: ["run_interrupt_request"],
        turnItemStatuses: ["completed"],
        turnItemRunIds: [task.runId],
      })).turnItems.length > 0
    );
  },
);

/** App-owned delegations continue in their own threads and report back. */
function hasOpenAwaitedWork(
  projection: Pick<ProjectionRuntimeRecoveryState, "runs" | "turnItems" | "providerThreads">,
  providerThreadId: OrchestrationV2Run["providerThreadId"],
): boolean {
  const providerThread = projection.providerThreads.find(
    (thread) => thread.id === providerThreadId,
  );
  if (providerThread === undefined) return false;
  const openItem = projection.turnItems.some((item) => {
    if (item.status !== "pending" && item.status !== "running" && item.status !== "waiting")
      return false;
    if (
      item.type === "subagent" &&
      item.origin === "app_owned" &&
      (item.childThreadId !== null || item.remoteChild !== undefined)
    )
      return false;
    const work = cancelledTurnItemWork(item);
    return (
      work !== undefined &&
      isAwaitedWork(work) &&
      awaitingProviderThreadId(item, projection.runs) === providerThread.id
    );
  });
  return (
    openItem ||
    (providerThread.ownerNodeId === null &&
      (providerThread.pendingBackgroundTasks ?? []).some((task) =>
        isAwaitedWork(cancelledRosterTaskWork(task)),
      ))
  );
}

/** Settled runs require a live session so stale crash records cannot wake them. */
export function restartContinuationRun(
  projection: Pick<
    ProjectionRuntimeRecoveryState,
    | "thread"
    | "runs"
    | "providerThreads"
    | "providerSessions"
    | "providerTurns"
    | "runtimeRequests"
    | "turnItems"
  >,
  now: DateTime.Utc,
): OrchestrationV2Run | undefined {
  const run = projection.runs.reduce<OrchestrationV2Run | undefined>(
    (latest, candidate) =>
      candidate.status !== "queued" &&
      !neverStarted(candidate) &&
      (!latest || runRanAfter(candidate, latest))
        ? candidate
        : latest,
    undefined,
  );
  if (!run) return;
  const preparedContinuation =
    run.status === "starting" && run.restartContinuationOfRunId !== undefined;
  const settled = run.status === "completed" || run.status === "waiting";
  if (run.status !== "running" && !preparedContinuation && !settled) return;
  if (restartContinuationBlocked(projection, run, now, settled)) return;
  const liveTurnRequired = !preparedContinuation && !settled;
  if (projection.thread.providerInstanceId !== run.providerInstanceId) return;
  const providerThread = projection.providerThreads.find(
    (thread) => thread.id === run.providerThreadId,
  );
  if (
    !providerThread ||
    providerThread.appThreadId !== projection.thread.id ||
    providerThread.ownerNodeId !== null ||
    providerThread.providerInstanceId !== run.providerInstanceId ||
    providerThread.nativeThreadRef?.nativeId == null ||
    providerThread.nativeThreadRef.strength !== "strong" ||
    providerThread.nativeThreadRef.driver !== providerThread.driver ||
    (liveTurnRequired && providerThread.status !== "active") ||
    providerThread.status === "closed" ||
    providerThread.status === "archived"
  )
    return;
  const session = projection.providerSessions.find(
    (candidate) => candidate.id === providerThread.providerSessionId,
  );
  // Adapters remain ready during turns; only stopped or failed sessions rule out liveness.
  if (
    session === undefined ||
    session.providerInstanceId !== run.providerInstanceId ||
    session.driver !== providerThread.driver ||
    (!preparedContinuation && (session.status === "stopped" || session.status === "error"))
  )
    return;
  if (settled) return hasOpenAwaitedWork(projection, providerThread.id) ? run : undefined;
  if (
    liveTurnRequired &&
    !projection.providerTurns.some(
      (turn) =>
        turn.providerThreadId === providerThread.id &&
        turn.runAttemptId === run.activeAttemptId &&
        turn.status === "running",
    )
  )
    return;
  return run;
}

export const continueRestartedRun = Effect.fn("RestartContinuation.continueRestartedRun")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly sourceRunId: RunId;
    readonly processLossCount?: number;
    readonly cause?: BackgroundWorkLossCause;
  }) {
    const ids = { threadId: input.threadId, sourceRunId: input.sourceRunId };
    const skip = (reason: string) =>
      Effect.logInfo("orchestration-v2.restart-continuation.skipped", { ...ids, reason });
    const settings = yield* ServerSettings.ServerSettingsService;
    const enabled = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!enabled) return yield* skip("settings-unavailable");
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const messageId = MessageId.make(`message:restart-continuation:${input.sourceRunId}`);
    const projection = yield* threads.getThreadRecords(
      input.threadId,
      [
        "messages",
        "runs",
        "providerTurns",
        "attempts",
        "runtimeRequests",
        "turnItems",
        "providerThreads",
        "subagents",
      ],
      { messageIds: [messageId], turnItemTypes: ["secret_request"], omitSettledSubagents: true },
    );
    if (
      !resolveProjectSettings(enabled, projection.thread.projectId).settings
        .continueThreadsAfterServerUpdate
    )
      return yield* skip("disabled");
    if (projection.messages.some((message) => message.id === messageId))
      return yield* skip("already-dispatched");
    const source = projection.runs.find((run) => run.id === input.sourceRunId);
<<<<<<< HEAD
    if (!source) return;
    const providerThread = projection.providerThreads.find(
      (thread) => thread.id === source.providerThreadId,
    );
    const resumableNote =
      input.cause !== "provider_exit" &&
      providerThread?.driver === "claudeAgent" &&
      providerThread.ownerNodeId === null &&
      providerThread.providerInstanceId === source.providerInstanceId &&
      providerThread.nativeThreadRef?.driver === providerThread.driver &&
      providerThread.nativeThreadRef?.strength === "strong" &&
      providerThread.nativeThreadRef.nativeId !== null &&
      providerThread.status !== "closed" &&
      providerThread.status !== "archived"
        ? restartResumableSubagentsNote(
            (projection.subagents ?? []).filter(
              (task) =>
                task.status === "waiting" &&
                task.providerInstanceId === source.providerInstanceId &&
                projection.runs.some(
                  (run) => run.id === task.runId && run.providerThreadId === providerThread.id,
                ),
            ),
          )
        : undefined;
    const settledWithResumableWork =
      resumableNote !== undefined &&
      (source.status === "completed" ||
        source.status === "waiting" ||
        (source.status === "cancelled" &&
          projection.providerTurns.some(
            (turn) => turn.runAttemptId === source.activeAttemptId && turn.status === "completed",
          )));
    const restartSource = isRestartContinuationSource(source, projection.providerTurns, false);
    if (
      !(
        restartSource ||
        continuationFailedBeforePrompt(source, projection.providerTurns) ||
        settledWithResumableWork
      ) ||
      restartContinuationBlocked(
        projection,
        source,
        yield* DateTime.now,
        settledWithResumableWork || isRestartNoteSource(source, projection.providerTurns),
      )
=======
    if (!source) return yield* skip("source-not-found");
    if (
      !isRestartContinuationSource(source, projection.providerTurns) &&
      !continuationFailedBeforePrompt(source, projection.providerTurns)
>>>>>>> refs/upstream-sync/pin
    )
      return yield* skip("source-ineligible");
    const reason = restartContinuationBlockReason(
      projection,
      source,
      yield* DateTime.now,
      isRestartNoteSource(source, projection.providerTurns),
    );
    if (reason) return yield* skip(reason);
    if (
      projection.runs.some(
        (run) =>
          run.id !== source.id &&
          run.status !== "queued" &&
          !cancelledBeforeStart(run) &&
          runRanAfter(run, source),
      )
    )
<<<<<<< HEAD
      return;
    if (projection.thread.providerInstanceId !== source.providerInstanceId) return;
    if ((yield* ExternalSessionHolds).heldBy(input.threadId) !== null) {
      yield* Effect.logInfo("orchestration-v2.restart-continuation.session-held", {
        threadId: input.threadId,
        sourceRunId: input.sourceRunId,
      });
      return;
    }
=======
      return yield* skip("newer-run");
    if (projection.thread.providerInstanceId !== source.providerInstanceId)
      return yield* skip("provider-changed");
>>>>>>> refs/upstream-sync/pin
    // A turn that keeps crashing the server would otherwise restart it forever.
    let chainLength = 0;
    const loopWindowStart =
      DateTime.toEpochMillis(source.completedAt ?? source.requestedAt) -
      CONTINUATION_LOOP_WINDOW_MS;
    for (
      let run: OrchestrationV2Run | undefined = source;
      run?.restartContinuationOfRunId !== undefined && chainLength < MAX_CONTINUATION_CHAIN;
      run = projection.runs.find((candidate) => candidate.id === run?.restartContinuationOfRunId)
    ) {
      if (DateTime.toEpochMillis(run.requestedAt) < loopWindowStart) break;
      chainLength += 1;
    }
    if (
      chainLength >= MAX_CONTINUATION_CHAIN ||
      (input.processLossCount ?? 0) > MAX_CONTINUATION_CHAIN
    ) {
      return yield* Effect.logWarning("orchestration-v2.restart-continuation.skipped", {
        ...ids,
        reason: "restart-limit",
      });
    }
    if (yield* restartStopRequested(threads.getThreadRecords, projection.thread, source))
      return yield* skip("stop-requested");
    const sourceMessage = (yield* threads.getThreadRecords(input.threadId, ["messages"], {
      messageIds: [source.userMessageId],
    })).messages.find((message) => message.id === source.userMessageId);
    if (sourceMessage !== undefined && isNativeMaintenanceCommand(sourceMessage))
      return yield* skip("maintenance-command");
    const note = restartContinuationNote(
      source,
      projection.runs,
      projection.providerTurns,
      projection.attempts,
    );
    const noteText =
      note.work.length === 0
        ? undefined
        : restartCancelledBackgroundWorkNote(note.work, input.cause);
    // Startup recovery leaves only the work whose process survived on the roster; a provider
    // exit under a live server leaves nothing watching the roster, so it promises no wake.
    const adopted =
      input.cause === "provider_exit"
        ? []
        : (providerThread?.pendingBackgroundTasks ?? []).filter(
            (task) => task.kind === "command" || task.kind === "monitor",
          );
    const text = [
      adopted.length === 0
        ? undefined
        : restartAdoptedBackgroundWorkNote(adopted.map(rosterTaskWork)),
      resumableNote,
      noteText,
      note.settled || settledWithResumableWork ? undefined : CONTINUE_PROMPT,
    ]
      .filter((part) => part !== undefined)
      .join("\n\n");
    yield* threads
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:restart-continuation:${input.sourceRunId}`),
        threadId: input.threadId,
        messageId,
        text,
        notification: {
          source: { kind: "system" },
          outcome: "updated",
          summary:
            input.cause === "provider_exit"
              ? "The agent runtime exited and stopped background work"
              : settledWithResumableWork
                ? "RuCode restarted and requested subagent resumption"
                : note.settled
                  ? "RuCode restarted and stopped background work"
                  : "RuCode restarted and resumed this turn",
          detail: text,
        },
        attachments: [],
        modelSelection: source.modelSelection,
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
        restartContinuationOfRunId: input.sourceRunId,
      })
      .pipe(
        Effect.flatMap(({ storedEvents, replayed }) => {
          if (replayed) return skip("command-replayed");
          // A stale command can be accepted with only a metadata update.
          const created = storedEvents.find(
            ({ event }) =>
              event.type === "run.created" &&
              event.payload.restartContinuationOfRunId === source.id,
          );
          if (!created) return skip("no-run-created");
          return Effect.logInfo("orchestration-v2.restart-continuation.dispatched", {
            ...ids,
            runId: created.event.runId,
          });
        }),
        // Disabled instances, and threads above a policy ceiling, cannot resume; still run success
        // cleanup so delegated children recover without futile retries.
        Effect.catchTags({
<<<<<<< HEAD
          ThreadManagementProviderInstanceDisabledError: (error) =>
            Effect.logInfo("orchestration-v2.restart-continuation.instance-disabled", {
              threadId: input.threadId,
              sourceRunId: input.sourceRunId,
              projectId: error.projectId,
              instanceId: error.instanceId,
            }),
          OrchestratorRuntimeModeAboveCeilingError: () =>
            Effect.logInfo("orchestration-v2.restart-continuation.above-ceiling", {
              threadId: input.threadId,
              sourceRunId: input.sourceRunId,
            }),
          OrchestratorSessionHeldExternallyError: () =>
            Effect.logInfo("orchestration-v2.restart-continuation.session-held", {
              threadId: input.threadId,
              sourceRunId: input.sourceRunId,
            }),
=======
          ThreadManagementProviderInstanceDisabledError: () => skip("instance-disabled"),
          OrchestratorRuntimeModeAboveCeilingError: () => skip("above-ceiling"),
>>>>>>> refs/upstream-sync/pin
        }),
      );
  },
  // Declined child continuations still owe parent results; existing continuation runs settle them instead.
  (effect, input) =>
    effect.pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const threads = yield* ThreadManagementService.ThreadManagementService;
          yield* threads.recoverDelegatedTask(input.threadId, { sourceRunId: input.sourceRunId });
        }),
      ),
    ),
);
