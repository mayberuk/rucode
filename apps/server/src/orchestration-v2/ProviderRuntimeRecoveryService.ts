import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  isProviderNativeSubagentThread,
  type NodeId,
  type OrchestrationV2DomainEvent,
  type ProviderThreadId,
  type RunAttemptId,
  type RunId,
  type OrchestrationV2RestartCancelledBackgroundWork,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  isOrchestrationV2WorkActive,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { type ClaudeTaskProcess, groupClaudeTaskProcesses } from "../process/taskProcesses.ts";
import * as ProviderProcesses from "../process/providerProcesses.ts";
import * as AdoptedBackgroundWork from "./AdoptedBackgroundWork.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  restartContinuationBlocked,
  restartContinuationRun,
  restartStopRequested,
} from "./RestartContinuation.ts";
import {
  isAutomaticMessage,
  isBufferedProviderNotification,
  isUnreadSteer,
} from "./NotificationMailbox.ts";
import { queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";
import {
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
} from "@t3tools/provider-core/server/subagentProjection";
import {
  awaitingProviderThreadId,
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  mergeRestartCancelledBackgroundWork,
  latestStartedRun,
  isPersonPrompt,
  isUnstartedRun,
  resumableClaudeSubagentId,
  rosterTaskWork,
} from "./RestartBackgroundNote.ts";

export class ProviderRuntimeRecoveryError extends Schema.TaggedError<ProviderRuntimeRecoveryError>()(
  "ProviderRuntimeRecoveryError",
  {
    operation: Schema.Literals(["read-projections", "reconcile", "drain-outbox"]),
    threadId: Schema.optional(ThreadId),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Provider runtime recovery failed during ${this.operation}.`;
  }
}

const isProviderRuntimeRecoveryError = Schema.is(ProviderRuntimeRecoveryError);

const MAX_RESENDS = 3;
// Planned Desktop/service update restarts finish within a minute; older shutdown resends come from a normal quit.
const MAX_USER_RESEND_AGE_MS = 5 * 60 * 1_000;

export interface ProviderRuntimeRecoverySummary {
  readonly terminalizedRuns: number;
  readonly stoppedSessions: number;
  readonly closedRequests: number;
  readonly retiredEffects: number;
  readonly requeuedEffects: number;
}

export interface ProviderRuntimeReconciliationSummary {
  readonly terminalizedRuns: number;
  readonly stoppedSessions: number;
  readonly closedRequests: number;
  readonly retiredEffects: number;
  readonly requeuedEffects: number;
}

export class ProviderRuntimeRecoveryService extends Context.Service<
  ProviderRuntimeRecoveryService,
  {
    readonly reconcile: (
      trigger: "startup" | "shutdown",
    ) => Effect.Effect<ProviderRuntimeReconciliationSummary, ProviderRuntimeRecoveryError>;
    readonly prepareForShutdown: Effect.Effect<void, ProviderRuntimeRecoveryError>;
    readonly recover: Effect.Effect<ProviderRuntimeRecoverySummary, ProviderRuntimeRecoveryError>;
  }
>()("t3/orchestration-v2/ProviderRuntimeRecoveryService") {}

function nonterminalRuns(projection: ProjectionStore.ProjectionRuntimeRecoveryState) {
  return projection.runs.filter((run) => {
    const status: string = run.status;
    return (
      status === "preparing" ||
      run.status === "starting" ||
      run.status === "running" ||
      run.status === "waiting"
    );
  });
}

function isBackgroundCapableTurnItemType(type: string): boolean {
  return type === "command_execution" || type === "dynamic_tool" || type === "subagent";
}

function isNonterminalTurnItemStatus(status: string): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

/**
 * A delegate_task child. Its own thread is reconciled and continued on its own
 * (here, or in the linked environment it runs in) and reports back through
 * the app, so it is not provider background work.
 */
function isAppOwnedDelegation(task: {
  readonly origin: OrchestrationV2Subagent["origin"];
  readonly childThreadId: ThreadId | null;
  readonly remoteChild?: OrchestrationV2Subagent["remoteChild"];
}): boolean {
  return (
    task.origin === "app_owned" && (task.childThreadId !== null || task.remoteChild !== undefined)
  );
}

function isAppOwnedDelegationItem(
  item: OrchestrationV2ThreadProjection["turnItems"][number],
): boolean {
  return item.type === "subagent" && isAppOwnedDelegation(item);
}

export const survivorKey = (sessionId: string, taskId: string) => `${sessionId}\u0000${taskId}`;

/**
 * A chat's own session that a later one replaced. Work it still lists outlived it, even when the
 * server died before a start-over stored that mark.
 */
const wasReplaced = (
  providerThread: OrchestrationV2ThreadProjection["providerThreads"][number],
  thread: OrchestrationV2ThreadProjection["thread"],
) => providerThread.ownerNodeId === null && providerThread.id !== thread.activeProviderThreadId;

export function rosterTaskOwnsItem(
  task: NonNullable<
    OrchestrationV2ThreadProjection["providerThreads"][number]["pendingBackgroundTasks"]
  >[number],
  item: OrchestrationV2ThreadProjection["turnItems"][number],
): boolean {
  const nativeId = item.nativeItemRef?.nativeId;
  return (
    task.itemId === item.id ||
    (nativeId != null && (nativeId === task.taskId || nativeId === task.nativeItemId)) ||
    task.nativeItemId === item.id
  );
}

export const adoptSurvivors = Effect.fn("ProviderRuntimeRecoveryService.adoptSurvivors")(function* (
  projection: ProjectionStore.ProjectionRuntimeRecoveryState,
  survivors: ReadonlyMap<string, ReadonlyArray<ClaudeTaskProcess>>,
  completedOutput: AdoptedBackgroundWork.TaskProcessFinderShape["completedOutput"],
  getRun: ProjectionStore.ProjectionStoreV2["Service"]["getRun"],
) {
  const adopted: AdoptedBackgroundWork.AdoptedTask[] = [];
  if (projection.thread.archivedAt !== null || projection.thread.deletedAt !== null) return adopted;
  for (const providerThread of projection.providerThreads) {
    const sessionId = providerThread.nativeThreadRef?.nativeId;
    if (sessionId == null || providerThread.driver !== "claudeAgent") continue;
    for (const task of providerThread.pendingBackgroundTasks ?? []) {
      if (task.kind !== "command" && task.kind !== "monitor") continue;
      const processes = survivors.get(survivorKey(sessionId, task.taskId)) ?? [];
      const items = (projection.turnItems ?? []).filter(
        (item) =>
          item.type === "command_execution" &&
          isNonterminalTurnItemStatus(item.status) &&
          (item.providerThreadId === providerThread.id ||
            awaitingProviderThreadId(item, projection.runs) === providerThread.id) &&
          rosterTaskOwnsItem(task, item),
      );
      const run =
        items[0]?.startedAt == null && task.runId !== undefined
          ? (projection.runs.find((candidate) => candidate.id === task.runId) ??
            (yield* getRun(projection.thread.id, task.runId)))
          : undefined;
      const startedAt = items[0]?.startedAt ?? run?.startedAt ?? providerThread.createdAt;
      const outputPath =
        processes[0]?.outputPath ??
        (completedOutput === undefined
          ? undefined
          : yield* completedOutput(sessionId, task.taskId, startedAt));
      if (outputPath === undefined) continue;
      adopted.push({
        threadId: projection.thread.id,
        providerThreadId: providerThread.id,
        taskId: task.taskId,
        kind: task.kind,
        description: task.description,
        awaited: task.awaited === true,
        startedAt,
        ...((task.outlivesSession || wasReplaced(providerThread, projection.thread)) && {
          startOver: true as const,
        }),
        itemIds: items.map((item) => item.id),
        outputPath,
        processes,
      });
    }
  }
  return adopted;
});

/** The recovery projection as if the adopted work were already gone, for continuation decisions. */
function withoutAdoptedWork(
  projection: ProjectionStore.ProjectionRuntimeRecoveryState,
  adopted: ReadonlyArray<AdoptedBackgroundWork.AdoptedTask>,
): ProjectionStore.ProjectionRuntimeRecoveryState {
  if (adopted.length === 0) return projection;
  const itemIds = new Set<string>(adopted.flatMap((task) => task.itemIds));
  const isAdopted = (providerThreadId: ProviderThreadId, taskId: string) =>
    adopted.some((task) => task.providerThreadId === providerThreadId && task.taskId === taskId);
  return {
    ...projection,
    providerThreads: projection.providerThreads.map((providerThread) => ({
      ...providerThread,
      pendingBackgroundTasks: (providerThread.pendingBackgroundTasks ?? []).filter(
        (task) => !isAdopted(providerThread.id, task.taskId),
      ),
    })),
    turnItems: projection.turnItems.filter((item) => !itemIds.has(item.id)),
  };
}

function resolveStaleBackgroundItemProviderInstanceId(
  item: OrchestrationV2ThreadProjection["turnItems"][number],
  projection: ProjectionStore.ProjectionRuntimeRecoveryState,
): OrchestrationV2ThreadProjection["thread"]["providerInstanceId"] {
  if (item.runId !== null) {
    const run = projection.runs.find((candidate) => candidate.id === item.runId);
    if (run !== undefined) {
      return run.providerInstanceId;
    }
  }
  if (item.type === "subagent") {
    return item.providerInstanceId;
  }
  if (item.providerThreadId !== null && item.providerThreadId !== undefined) {
    const providerThread = projection.providerThreads.find(
      (candidate) => candidate.id === item.providerThreadId,
    );
    if (providerThread !== undefined) {
      return providerThread.providerInstanceId;
    }
  }
  return projection.providerThreads[0]?.providerInstanceId ?? projection.thread.providerInstanceId;
}

const cancelledItem = (
  item: OrchestrationV2ThreadProjection["turnItems"][number],
  now: DateTime.Utc,
): OrchestrationV2ThreadProjection["turnItems"][number] =>
  item.type === "secret_request" && item.secretStatus === "pending"
    ? { ...item, status: "cancelled", secretStatus: "cancelled", completedAt: now, updatedAt: now }
    : {
        ...item,
        ...("streaming" in item ? { streaming: false } : {}),
        status: "cancelled",
        completedAt: now,
        updatedAt: now,
      };

export const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const launches = yield* Effect.serviceOption(DelegateLaunches.DelegateLaunches);
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const outbox = yield* EffectOutbox.EffectOutboxV2;
  const suppliedAdoption = yield* Effect.serviceOption(AdoptedBackgroundWork.Adoption);
  const adoption = Option.isSome(suppliedAdoption)
    ? suppliedAdoption.value
    : yield* AdoptedBackgroundWork.make;
  const { hasOtherLiveOwner } = yield* ProviderProcesses.ProviderProcesses;
  type RecoverySession = ProjectionStore.ProjectionRuntimeRecoveryState["providerSessions"][number];
  /** Shared sessions stop on their first recovered thread; later threads still decide wakes from pre-recovery liveness. */
  const sessionsLiveAtStart = (
    projection: ProjectionStore.ProjectionRuntimeRecoveryState,
    stoppedThisPass: ReadonlyMap<string, RecoverySession>,
  ) => {
    const sessions = new Map(projection.providerSessions.map((session) => [session.id, session]));
    for (const providerThread of projection.providerThreads) {
      const stopped =
        providerThread.providerSessionId === null
          ? undefined
          : stoppedThisPass.get(providerThread.providerSessionId);
      if (stopped !== undefined) sessions.set(stopped.id, stopped);
    }
    return [...sessions.values()];
  };

  /**
   * A run is marked running before its provider accepts the prompt, so only a provider turn of
   * one of its attempts proves the prompt arrived. Recovery treats the others as never started.
   */
  const rewindUnacceptedRuns = Effect.fn("ProviderRuntimeRecoveryService.rewindUnacceptedRuns")(
    function* (projection: ProjectionStore.ProjectionRuntimeRecoveryState) {
      const runIdByAttempt = new Map(
        projection.runs.flatMap((run) =>
          (run.status === "running" || (run.status === "starting" && run.startedAt !== null)) &&
          run.activeAttemptId !== null
            ? [[run.activeAttemptId, run.id] as const]
            : [],
        ),
      );
      if (runIdByAttempt.size === 0) return projection;
      const unaccepted = new Set(runIdByAttempt.values());
      const accept = (turns: ReadonlyArray<{ readonly runAttemptId: RunAttemptId | null }>) => {
        for (const turn of turns) {
          const runId =
            turn.runAttemptId === null ? undefined : runIdByAttempt.get(turn.runAttemptId);
          if (runId !== undefined) unaccepted.delete(runId);
        }
      };
      accept(projection.providerTurns);
      if (unaccepted.size === 0) return projection;
      for (const attempt of projection.attempts) {
        if (unaccepted.has(attempt.runId)) runIdByAttempt.set(attempt.id, attempt.runId);
      }
      // The recovery projection omits ended provider turns, such as one a steer replaced.
      accept(
        (yield* projections
          .getThreadRecords(projection.thread.id, ["providerTurns"], {
            providerTurnAttemptIds: [...runIdByAttempt].flatMap(([attemptId, runId]) =>
              unaccepted.has(runId) ? [attemptId] : [],
            ),
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "read-projections",
                  threadId: projection.thread.id,
                  cause,
                }),
            ),
          )).providerTurns,
      );
      return {
        ...projection,
        runs: projection.runs.map((run) =>
          unaccepted.has(run.id) ? { ...run, status: "starting" as const, startedAt: null } : run,
        ),
      };
    },
  );

  const reconcileProjection = Effect.fn("ProviderRuntimeRecoveryService.reconcileProjection")(
    function* (
      stored: ProjectionStore.ProjectionRuntimeRecoveryState,
      trigger: "startup" | "shutdown",
      continueAfterRestart: boolean,
      stoppedThisPass: ReadonlyMap<string, RecoverySession> = new Map(),
      survivors: ReadonlyMap<string, ReadonlyArray<ClaudeTaskProcess>> = new Map(),
    ) {
      const now = yield* DateTime.now;
      const projection = yield* rewindUnacceptedRuns(stored);
      const adopted = yield* adoptSurvivors(
        projection,
        survivors,
        adoption.finder.completedOutput,
        projections.getRun,
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderRuntimeRecoveryError({
              operation: "read-projections",
              threadId: projection.thread.id,
              cause,
            }),
        ),
      );
      const projectionWithoutAdoptedWork = withoutAdoptedWork(projection, adopted);
      const providerSessions = sessionsLiveAtStart(projection, stoppedThisPass);
      const resumableSubagents = new Map<
        NodeId,
        { taskId: string; providerThreadId: ProviderThreadId; runId: RunId }
      >();
      // Only the restart continuation resumes a subagent; with it off, cancel and note it so the
      // next message tells the agent how to resume it.
      if (
        continueAfterRestart &&
        projection.thread.archivedAt === null &&
        projection.thread.deletedAt === null
      ) {
        for (const task of projection.subagents ?? []) {
          const taskId = resumableClaudeSubagentId(task);
          if (taskId === undefined || task.runId === null) continue;
          const run = projection.runs.find((candidate) => candidate.id === task.runId);
          const owner = projection.providerThreads.find(
            (candidate) => candidate.id === run?.providerThreadId,
          );
          if (
            owner?.ownerNodeId !== null ||
            owner.driver !== "claudeAgent" ||
            owner.providerInstanceId !== task.providerInstanceId ||
            owner.nativeThreadRef?.strength !== "strong" ||
            owner.nativeThreadRef.driver !== owner.driver ||
            owner.nativeThreadRef.nativeId == null ||
            owner.status === "closed" ||
            owner.status === "archived"
          )
            continue;
          // Graceful shutdown closes sessions before reconciliation. A waiting task has already
          // been preserved by recovery, so stopped sessions on subsequent boots are expected.
          if (
            trigger === "startup" &&
            task.status !== "waiting" &&
            !providerSessions.some(
              (session) =>
                session.id === owner.providerSessionId &&
                session.status !== "stopped" &&
                session.status !== "error",
            )
          )
            continue;
          resumableSubagents.set(task.id, {
            taskId,
            providerThreadId: owner.id,
            runId: task.runId,
          });
        }
      }
      const isResumableSubagentItem = (
        item: OrchestrationV2ThreadProjection["turnItems"][number],
      ) => item.type === "subagent" && resumableSubagents.has(item.subagentId);
      const adoptedItemIds = new Set<string>(adopted.flatMap((task) => task.itemIds));
      const adoptedTaskIds = (providerThreadId: ProviderThreadId) =>
        new Set(
          adopted.flatMap((task) =>
            task.providerThreadId === providerThreadId ? [task.taskId] : [],
          ),
        );
      const resumableSubagentRunIds = new Set(
        [...resumableSubagents.values()].map((task) => task.runId),
      );
      const resumableSubagentProviderThreadIds = new Set(
        [...resumableSubagents.values()].map((task) => task.providerThreadId),
      );
      let runs = [] as Array<OrchestrationV2ThreadProjection["runs"][number]>;
      for (const run of nonterminalRuns(projection)) {
        if (run.status === "waiting") {
          if (continueAfterRestart && resumableSubagentRunIds.has(run.id)) continue;
          const checkpointEffects = yield* outbox
            .listByCommandId(CommandId.make(`command:effect:checkpoint.capture:${run.id}`))
            .pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderRuntimeRecoveryError({
                    operation: "reconcile",
                    threadId: projection.thread.id,
                    cause,
                  }),
              ),
            );
          const hasReplayableCheckpoint = checkpointEffects.some(
            (effect) =>
              effect.request.type === "checkpoint.capture" &&
              effect.request.runId === run.id &&
              (effect.status === "pending" || effect.status === "running"),
          );
          if (hasReplayableCheckpoint) continue;
        }
        runs.push(run);
      }
      const pendingRequests = projection.runtimeRequests.filter(
        (request) => request.status === "pending",
      );
      const questionItems = new Map(
        (projection.turnItems ?? []).flatMap((item) =>
          item.type === "user_input_request" ? [[item.requestId, item] as const] : [],
        ),
      );
      // The lost provider callback cannot resume; persisted questions can be
      // answered by a new user message in threads that accept messages.
      const questions = pendingRequests.filter((request) => {
        const item = questionItems.get(request.id);
        return (
          request.kind === "user_input" &&
          request.responseCapability.type === "live" &&
          item?.nodeId === request.nodeId &&
          item.questions.length > 0 &&
          item.questions.every((question) => question.question.trim().length > 0) &&
          !isProviderNativeSubagentThread(projection.thread)
        );
      });
      const recoveredRequestIds = new Set(questions.map((request) => request.id));
      // An orphaned message-mode question has no card to answer or dismiss.
      const messageRequests = pendingRequests.filter(
        (request) =>
          recoveredRequestIds.has(request.id) ||
          (request.responseCapability.type === "message" &&
            (request.kind !== "user_input" ||
              questionItems.get(request.id)?.nodeId === request.nodeId)),
      );
      const messageRequestIds = new Set(messageRequests.map((request) => request.id));
      const messageRequestNodeIds = new Set(messageRequests.map((request) => request.nodeId));
      const requests = pendingRequests.filter((request) => !messageRequestIds.has(request.id));
      // Delegated task rows, items and nodes stay open: the child settles them.
      const delegatedTaskNodeIds = new Set<string>([
        ...(projection.subagents ?? []).filter(isAppOwnedDelegation).map((subagent) => subagent.id),
        ...(projection.turnItems ?? []).flatMap((item) =>
          item.type === "subagent" && isAppOwnedDelegation(item) ? [item.subagentId] : [],
        ),
      ]);
      const detail = `Cancelled because the server ${trigger === "startup" ? "restarted" : "shut down"} before the provider work completed.`;
      const commandId = CommandId.make(
        `command:runtime-reconcile:${trigger}:${projection.thread.id}:${DateTime.formatIso(now)}`,
      );
      const allocateEventId = () =>
        ids.allocate.event({ threadId: projection.thread.id, commandId }).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderRuntimeRecoveryError({
                operation: "reconcile",
                threadId: projection.thread.id,
                cause,
              }),
          ),
        );
      const events: Array<OrchestrationV2DomainEvent> = [];
      const cancelledBackgroundWork = new Map<
        ProviderThreadId,
        Array<OrchestrationV2RestartCancelledBackgroundWork>
      >();
      const cancelledBackgroundNativeIds = new Set<string>();
      const recordCancelledBackgroundWork = (
        providerThreadId: ProviderThreadId | null | undefined,
        work: OrchestrationV2RestartCancelledBackgroundWork,
      ) => {
        if (providerThreadId == null) return;
        const existing = cancelledBackgroundWork.get(providerThreadId);
        if (existing === undefined) cancelledBackgroundWork.set(providerThreadId, [work]);
        else existing.push(work);
      };
      const recordCancelledBackgroundItem = (
        item: OrchestrationV2ThreadProjection["turnItems"][number],
      ) => {
        if (!isBackgroundCapableTurnItemType(item.type)) return;
        const awaitingId = awaitingProviderThreadId(item, projection.runs);
        const ownProviderThread =
          item.providerThreadId === awaitingId
            ? undefined
            : (projection.providerThreads ?? []).find(
                (candidate) => candidate.id === item.providerThreadId,
              );
        const work = cancelledTurnItemWork(
          item,
          ownProviderThread?.nativeThreadRef?.nativeId ?? undefined,
        );
        if (work === undefined) return;
        const nativeId = item.nativeItemRef?.nativeId;
        // The roster lists this shell too, by its own id or the item's: record it once, keeping its wait.
        const rosterTask =
          item.type === "command_execution" && nativeId != null
            ? projection.providerThreads
                ?.find((candidate) => candidate.id === awaitingId)
                ?.pendingBackgroundTasks?.find(
                  (task) => task.taskId === nativeId || task.nativeItemId === nativeId,
                )
            : undefined;
        recordCancelledBackgroundWork(
          awaitingId,
          rosterTask?.awaited === true ? { ...work, awaited: true } : work,
        );
        if (nativeId != null) {
          cancelledBackgroundNativeIds.add(nativeId);
        }
        if (rosterTask !== undefined) {
          cancelledBackgroundNativeIds.add(rosterTask.taskId);
        }
      };
      const unstartedRuns = runs.filter((run) => isUnstartedRun(run, projection));
      const queuedRuns = projection.runs.filter((run) => run.status === "queued");
      const pendingRuns = [...unstartedRuns, ...queuedRuns];
      const queuedMessages =
        pendingRuns.length === 0
          ? []
          : [
              ...(yield* projections
                .getMessagesById(
                  projection.thread.id,
                  pendingRuns.map((run) => run.userMessageId),
                )
                .pipe(
                  Effect.mapError(
                    (cause) =>
                      new ProviderRuntimeRecoveryError({
                        operation: "read-projections",
                        threadId: projection.thread.id,
                        cause,
                      }),
                  ),
                )).values(),
            ];
      const bufferedMessageIds = new Set(
        queuedMessages.filter(isBufferedProviderNotification).map((message) => message.id),
      );
      const automaticMessageIds = new Set(
        queuedMessages.filter(isAutomaticMessage).map((message) => message.id),
      );
      const retryableMessageIds = new Set(
        queuedMessages.filter(isPersonPrompt).map((message) => message.id),
      );
      const wasHandedOver = (run: OrchestrationV2ThreadProjection["runs"][number]) =>
        stored.attempts.some(
          (attempt) => attempt.runId === run.id && attempt.promptHandoff === "sent",
        );
      const neverHandedOver = (run: OrchestrationV2ThreadProjection["runs"][number]) => {
        const attempts = stored.attempts.filter((attempt) => attempt.runId === run.id);
        if (wasHandedOver(run)) return false;
        return (
          attempts.some(
            (attempt) => attempt.id === run.activeAttemptId && attempt.promptHandoff === "pending",
          ) ||
          stored.runs.some(
            (candidate) =>
              candidate.id === run.id &&
              candidate.status === "starting" &&
              candidate.startedAt === null,
          )
        );
      };
      // Nobody reviews a delegated, agent-sent or scheduled prompt.
      const unreviewedMessageIds = new Set(
        queuedMessages
          .filter(
            (message) =>
              message.notification === undefined &&
              message.delegatedCompletion === undefined &&
              (message.scheduledTaskId !== undefined || message.creationSource === "mcp"),
          )
          .map((message) => message.id),
      );
      // One the provider may already have waits for a person, like any other.
      const heldMessageIds = new Set([
        ...retryableMessageIds,
        ...unstartedRuns
          .filter((run) => unreviewedMessageIds.has(run.userMessageId) && wasHandedOver(run))
          .map((run) => run.userMessageId),
      ]);
      const resendCandidates = continueAfterRestart
        ? unstartedRuns.filter((run) => {
            if (retryableMessageIds.has(run.userMessageId)) {
              // Only the first send, before even a speculative start that recovery rewound.
              return (
                run.ordinal === 1 &&
                stored.runs.length === 1 &&
                neverHandedOver(run) &&
                run.queueHeld !== true &&
                pendingRequests.length === 0
              );
            }
            return unreviewedMessageIds.has(run.userMessageId) && !wasHandedOver(run);
          })
        : [];
      const resentRuns: Array<OrchestrationV2ThreadProjection["runs"][number]> = [];
      const resends: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
      for (const run of resendCandidates) {
        if (
          restartContinuationBlocked(projection, run, now, false) ||
          (yield* restartStopRequested(projections.getThreadRecords, projection.thread, run).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "read-projections",
                  threadId: projection.thread.id,
                  cause,
                }),
            ),
          ))
        )
          continue;
        const resendCommandId = CommandId.make(`command:restart-resend:${run.id}`);
        const earlierResends = yield* outbox.listByCommandId(resendCommandId).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderRuntimeRecoveryError({
                operation: "reconcile",
                threadId: projection.thread.id,
                cause,
              }),
          ),
        );
        // Shutdown leaves a recent unclaimed resend after the worker stops. Without that intent,
        // startup is recovering a crash or a stale quit and a user prompt still needs explicit review.
        if (
          trigger === "startup" &&
          retryableMessageIds.has(run.userMessageId) &&
          !earlierResends.some(
            (effect) =>
              effect.status === "pending" &&
              effect.attemptCount === 0 &&
              DateTime.toEpochMillis(now) - Date.parse(effect.createdAt) <= MAX_USER_RESEND_AGE_MS,
          )
        )
          continue;
        // A prompt whose start keeps crashing the server would otherwise be sent forever.
        if (earlierResends.filter((effect) => effect.attemptCount > 0).length >= MAX_RESENDS) {
          yield* Effect.logWarning("Not resending a prompt that restarts cut too many times", {
            threadId: projection.thread.id,
            runId: run.id,
          });
          continue;
        }
        resentRuns.push(run);
        resends.push({
          id: `effect:restart-resend:${run.id}:${commandId}`,
          commandId: resendCommandId,
          threadId: projection.thread.id,
          request: { type: "provider-turn.start", runId: run.id },
        });
      }
      for (const run of resentRuns) {
        events.push({
          id: yield* allocateEventId(),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: run,
        });
      }
      const retryableRuns = unstartedRuns.filter(
        (run) => heldMessageIds.has(run.userMessageId) && !resentRuns.includes(run),
      );
      const keptRuns = [...retryableRuns, ...resentRuns];
      for (const run of keptRuns) {
        for (const attempt of projection.attempts.filter(
          (candidate) => candidate.id === run.activeAttemptId && candidate.status === "running",
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "run-attempt.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: attempt.rootNodeId,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...attempt, status: "pending", startedAt: null },
          });
        }
        for (const node of projection.nodes.filter(
          (candidate) => candidate.id === run.rootNodeId && candidate.status === "running",
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "node.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: node.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...node, status: "pending", startedAt: null },
          });
        }
      }
      const retryableItems =
        retryableRuns.length === 0
          ? []
          : (yield* projections
              .getThreadRecords(projection.thread.id, ["turnItems"], {
                turnItemTypes: ["user_message"],
                turnItemRunIds: retryableRuns.map((run) => run.id),
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderRuntimeRecoveryError({
                      operation: "read-projections",
                      threadId: projection.thread.id,
                      cause,
                    }),
                ),
              )).turnItems;
      for (const item of retryableItems) {
        if (item.type !== "user_message" || !heldMessageIds.has(item.messageId)) continue;
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId: projection.thread.id,
          ...(item.runId === null ? {} : { runId: item.runId }),
          occurredAt: now,
          payload: {
            ...item,
            inputIntent: "queued_turn",
            status: "pending",
            startedAt: null,
            completedAt: null,
            updatedAt: now,
          },
        });
      }
      runs = runs.filter((run) => !keptRuns.some((kept) => kept.id === run.id));
      const heldRuns = [
        ...retryableRuns,
        ...queuedRunsInDeliveryOrder({ runs: queuedRuns, messages: queuedMessages }),
      ];
      for (const [index, run] of heldRuns.entries()) {
        if (bufferedMessageIds.has(run.userMessageId)) {
          runs.push(run);
          continue;
        }
        if (run.accountWait !== undefined) continue;
        if (run.queueHeld === true && retryableRuns.length === 0) continue;
        events.push({
          id: yield* allocateEventId(),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            ...run,
            status: "queued",
            queueHeld: true,
            // A hold already in place keeps its own reason, whoever placed it.
            ...(retryableRuns.includes(run)
              ? {
                  queueHeldByRestart: neverHandedOver(run)
                    ? ("unsent" as const)
                    : ("maybe-sent" as const),
                }
              : run.queueHeld === true || automaticMessageIds.has(run.userMessageId)
                ? {}
                : { queueHeldByRestart: "unsent" as const }),
            ...(retryableRuns.length === 0 ? {} : { queuePosition: index + 1 }),
          },
        });
      }
      const unsentResumeRunIds = runs.flatMap((run) =>
        run.startedAt === null && run.usageLimitContinuationOfRunId !== undefined ? [run.id] : [],
      );
      const limitRecovery = projection.thread.limitRecovery;
      // The unsent resume spent the worker's request id, so a fresh one lets it send again. An
      // untagged resume from an older server stays cancelled: its copy couldn't be hidden.
      if (limitRecovery?.autoResume === true && unsentResumeRunIds.length > 0) {
        events.push({
          id: yield* allocateEventId(),
          type: "thread.metadata-updated",
          threadId: projection.thread.id,
          occurredAt: now,
          payload: {
            ...projection.thread,
            limitRecovery: { ...limitRecovery, requestId: commandId },
            updatedAt: now,
          },
        });
      }
      // The worker sends the auto-resume again, so the unsent copy leaves the transcript the way
      // cancelled queued input does.
      const unsentResumePrompts =
        unsentResumeRunIds.length === 0
          ? []
          : (yield* projections
              .getThreadRecords(projection.thread.id, ["turnItems"], {
                turnItemTypes: ["user_message"],
                turnItemRunIds: unsentResumeRunIds,
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderRuntimeRecoveryError({
                      operation: "read-projections",
                      threadId: projection.thread.id,
                      cause,
                    }),
                ),
              )).turnItems;
      const unsentResumePromptIds = new Set(unsentResumePrompts.map((item) => item.id));
      for (const item of unsentResumePrompts) {
        if (item.type !== "user_message") continue;
        const active =
          item.status === "pending" || item.status === "running" || item.status === "waiting";
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId: projection.thread.id,
          ...(item.runId === null ? {} : { runId: item.runId }),
          occurredAt: now,
          payload: {
            ...item,
            ...(active ? { status: "cancelled", completedAt: now } : {}),
            inputIntent: "queued_turn",
            updatedAt: now,
          },
        });
      }
      for (const question of questions) {
        events.push({
          id: yield* allocateEventId(),
          type: "runtime-request.updated",
          threadId: projection.thread.id,
          nodeId: question.nodeId,
          occurredAt: now,
          payload: { ...question, responseCapability: { type: "message" } },
        });
      }
      for (const request of requests) {
        events.push({
          id: yield* allocateEventId(),
          type: "runtime-request.updated",
          threadId: projection.thread.id,
          nodeId: request.nodeId,
          occurredAt: now,
          payload: {
            ...request,
            status: trigger === "startup" ? "expired" : "cancelled",
            responseCapability: {
              type: "not_resumable",
              reason: `The server ${trigger === "startup" ? "restarted" : "shut down"} before this runtime request was resolved.`,
            },
            resolvedAt: now,
          },
        });
        // A run this pass cuts ends its own cards below. A background subagent's belong to no run.
        const inCutRun = (runId: RunId | null) => runs.some((run) => run.id === runId);
        const node = projection.nodes.find((candidate) => candidate.id === request.nodeId);
        if (node !== undefined && !inCutRun(node.runId)) {
          events.push({
            id: yield* allocateEventId(),
            type: "node.updated",
            threadId: projection.thread.id,
            ...(node.runId === null ? {} : { runId: node.runId }),
            nodeId: node.id,
            occurredAt: now,
            payload: { ...node, status: "cancelled", completedAt: now },
          });
        }
        const card = projection.turnItems.find(
          (item) =>
            (item.type === "approval_request" || item.type === "user_input_request") &&
            item.requestId === request.id,
        );
        if (card !== undefined && !inCutRun(card.runId)) {
          events.push({
            id: yield* allocateEventId(),
            type: "turn-item.updated",
            threadId: projection.thread.id,
            ...(card.runId === null ? {} : { runId: card.runId }),
            ...(card.nodeId === null ? {} : { nodeId: card.nodeId }),
            occurredAt: now,
            payload: cancelledItem(card, now),
          });
        }
      }
      for (const run of runs) {
        // A cancelled run is skipped by the next send. Keep an unbound worktree setup
        // retryable like Stop does, or that send would start in the project checkout.
        const status =
          run.status === "preparing" &&
          run.workspacePreparation?.type === "worktree" &&
          projection.thread.worktreePath === null
            ? "interrupted"
            : "cancelled";
        events.push({
          id: yield* allocateEventId(),
          type: "run.updated",
          threadId: projection.thread.id,
          runId: run.id,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, status, queuePosition: null, completedAt: now },
        });
        for (const attempt of projection.attempts.filter(
          (candidate) =>
            candidate.runId === run.id &&
            (candidate.status === "pending" || candidate.status === "running"),
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "run-attempt.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: attempt.rootNodeId,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...attempt, status, completedAt: now },
          });
        }
        for (const node of projection.nodes.filter(
          (candidate) =>
            candidate.runId === run.id &&
            !messageRequestNodeIds.has(candidate.id) &&
            !delegatedTaskNodeIds.has(candidate.id) &&
            !resumableSubagents.has(candidate.id) &&
            (candidate.status === "pending" ||
              candidate.status === "running" ||
              candidate.status === "waiting"),
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "node.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: node.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...node, status, completedAt: now },
          });
        }
        for (const providerTurn of projection.providerTurns.filter(
          (candidate) =>
            candidate.runAttemptId !== null &&
            projection.attempts.some(
              (attempt) => attempt.id === candidate.runAttemptId && attempt.runId === run.id,
            ) &&
            (candidate.status === "pending" || candidate.status === "running"),
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "provider-turn.updated",
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: providerTurn.nodeId,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...providerTurn, status: "cancelled", completedAt: now },
          });
        }
        for (const message of projection.messages.filter(
          (candidate) => candidate.runId === run.id && candidate.streaming,
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "message.updated",
            threadId: projection.thread.id,
            runId: run.id,
            ...(message.nodeId === null ? {} : { nodeId: message.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...message, streaming: false, updatedAt: now },
          });
        }
        for (const item of projection.turnItems.filter(
          (candidate) =>
            candidate.runId === run.id &&
            !adoptedItemIds.has(candidate.id) &&
            !unsentResumePromptIds.has(candidate.id) &&
            (candidate.nodeId === null || !messageRequestNodeIds.has(candidate.nodeId)) &&
            !isAppOwnedDelegationItem(candidate) &&
            !isResumableSubagentItem(candidate) &&
            // A link card waits on the user, not the run, and answers by message.
            candidate.type !== "link_request" &&
            // So does a feedback card, answered from what it recorded.
            candidate.type !== "feedback_request" &&
            candidate.type !== "handoff_request" &&
            // The orchestrator queues a steer the provider never reported reading.
            !isUnreadSteer(candidate) &&
            (candidate.status === "pending" ||
              candidate.status === "running" ||
              candidate.status === "waiting"),
        )) {
          if (run.status === "waiting") recordCancelledBackgroundItem(item);
          else if (item.type === "subagent" && item.origin === "provider_native")
            recordCancelledBackgroundItem(item);
          events.push({
            id: yield* allocateEventId(),
            type: "turn-item.updated",
            threadId: projection.thread.id,
            runId: run.id,
            ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload:
              status === "interrupted" && item.type === "command_execution"
                ? {
                    ...item,
                    status,
                    title: "Workspace preparation interrupted",
                    output: detail,
                    completedAt: now,
                    updatedAt: now,
                  }
                : cancelledItem(item, now),
          });
        }
        // Queued runs and unsent resumes leave no visible turn behind, so there is nothing to explain.
        if (run.status === "queued" || unsentResumeRunIds.includes(run.id)) continue;
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId: projection.thread.id,
          runId: run.id,
          ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: {
            threadId: projection.thread.id,
            runId: run.id,
            nodeId: run.rootNodeId,
            providerThreadId: run.providerThreadId,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            // EventSink allocates the real position, after the run's existing items.
            ordinal: 0,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            // Clients offer Retry on the row Stop writes, so a retryable setup needs it too.
            ...(status === "interrupted"
              ? {
                  id: ids.derive.runSignalTurnItem({ runId: run.id, signal: "interrupt-result" }),
                  type: "run_interrupt_result" as const,
                  status,
                  title: "Interrupted",
                  message: `The server ${trigger === "startup" ? "restarted" : "shut down"} during worktree setup.`,
                }
              : {
                  id: ids.derive.runSignalTurnItem({ runId: run.id, signal: "server-recovery" }),
                  type: "system_notice" as const,
                  status: "completed" as const,
                  title: trigger === "startup" ? "Server restarted" : "Server shut down",
                  message: detail,
                }),
          },
        });
      }
      // Blocking waits die with their turn; let child results wake the parent continuation as async tasks.
      const cutRunIds = new Set(runs.map((run) => run.id));
      for (const task of projection.subagents ?? []) {
        if (
          task.origin !== "app_owned" ||
          task.runId === null ||
          !cutRunIds.has(task.runId) ||
          task.completionWake !== "settled_only" ||
          !isOrchestrationV2WorkActive(task.status)
        )
          continue;
        events.push({
          id: yield* allocateEventId(),
          type: "subagent.updated",
          threadId: projection.thread.id,
          runId: task.runId,
          nodeId: task.id,
          driver: task.driver,
          providerInstanceId: task.providerInstanceId,
          occurredAt: now,
          payload: { ...task, completionWake: "always", updatedAt: now },
        });
      }
      const recoveredNonterminalRunIds = new Set(runs.map((run) => run.id));
      // Past this point nothing belongs to a run this pass cut: the rest ends leftover state.
      const cutRunEventCount = events.length;
      const cancelledStaleNodeIds = new Set<string>();
      for (const item of projection.turnItems ?? []) {
        if (item.runId !== null && recoveredNonterminalRunIds.has(item.runId)) {
          continue;
        }
        if (!isBackgroundCapableTurnItemType(item.type)) {
          continue;
        }
        if (
          !isNonterminalTurnItemStatus(item.status) ||
          isAppOwnedDelegationItem(item) ||
          isResumableSubagentItem(item) ||
          adoptedItemIds.has(item.id)
        ) {
          continue;
        }
        const providerInstanceId = resolveStaleBackgroundItemProviderInstanceId(item, projection);
        recordCancelledBackgroundItem(item);
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId: projection.thread.id,
          ...(item.runId === null ? {} : { runId: item.runId }),
          ...(item.nodeId === null || item.nodeId === undefined ? {} : { nodeId: item.nodeId }),
          providerInstanceId,
          occurredAt: now,
          payload: cancelledItem(item, now),
        });
        if (item.nodeId !== null && item.nodeId !== undefined) {
          const staleItemNode = projection.nodes.find(
            (candidate) =>
              candidate.id === item.nodeId && isNonterminalTurnItemStatus(candidate.status),
          );
          if (staleItemNode !== undefined && !cancelledStaleNodeIds.has(staleItemNode.id)) {
            cancelledStaleNodeIds.add(staleItemNode.id);
            events.push({
              id: yield* allocateEventId(),
              type: "node.updated",
              threadId: projection.thread.id,
              ...(item.runId === null ? {} : { runId: item.runId }),
              nodeId: staleItemNode.id,
              providerInstanceId,
              occurredAt: now,
              payload: { ...staleItemNode, status: "cancelled", completedAt: now },
            });
          }
        }
      }
      for (const subagent of projection.subagents ?? []) {
        if (resumableSubagents.has(subagent.id)) {
          const scope = {
            threadId: projection.thread.id,
            ...(subagent.runId === null ? {} : { runId: subagent.runId }),
            nodeId: subagent.id,
            providerInstanceId: subagent.providerInstanceId,
            occurredAt: now,
          };
          if (subagent.status !== "waiting")
            events.push({
              ...scope,
              id: yield* allocateEventId(),
              type: "subagent.updated",
              driver: subagent.driver,
              payload: { ...subagent, status: "waiting", updatedAt: now },
            });
          const node = projection.nodes.find((candidate) => candidate.id === subagent.id);
          if (
            node !== undefined &&
            node.status !== "waiting" &&
            isOrchestrationV2WorkActive(node.status)
          )
            events.push({
              ...scope,
              id: yield* allocateEventId(),
              type: "node.updated",
              payload: { ...node, status: "waiting" },
            });
          for (const item of projection.turnItems) {
            if (
              item.type !== "subagent" ||
              item.subagentId !== subagent.id ||
              item.status === "waiting" ||
              !isNonterminalTurnItemStatus(item.status)
            )
              continue;
            events.push({
              ...scope,
              id: yield* allocateEventId(),
              type: "turn-item.updated",
              payload: { ...item, status: "waiting", updatedAt: now },
            });
          }
          continue;
        }
        events.push(
          ...(yield* endOrphanedNativeSubagent({
            projection,
            subagentId: subagent.id,
            status: "cancelled",
            now,
            emitted: events,
            allocateEventId,
          })),
        );
      }
      // Native subagent threads have no runs to settle their runless root turns.
      events.push(
        ...(yield* endRunlessRootTurns({
          threadId: projection.thread.id,
          providerInstanceId: projection.thread.providerInstanceId,
          projection,
          status: "cancelled",
          now,
          emitted: events,
          allocateEventId,
        })),
      );
      for (const providerThread of projection.providerThreads ?? []) {
        const needsIdle = providerThread.status === "active";
        const roster = providerThread.pendingBackgroundTasks ?? [];
        const keptTaskIds = adoptedTaskIds(providerThread.id);
        const resumableTaskIds = new Set(
          [...resumableSubagents.values()].flatMap((task) =>
            task.providerThreadId === providerThread.id ? [task.taskId] : [],
          ),
        );
        const replaced = wasReplaced(providerThread, projection.thread);
        const keptRoster = roster
          .filter((task) => keptTaskIds.has(task.taskId))
          .map((task) => (replaced ? { ...task, outlivesSession: true as const } : task));
        const needsRosterClear = keptRoster.length < roster.length;
        const needsMark = replaced && keptRoster.length > 0;
        if (!needsIdle && !needsRosterClear && !needsMark) {
          continue;
        }
        if (providerThread.ownerNodeId === null) {
          for (const task of roster) {
            // A subagent already recorded covers the shells it started.
            if (
              keptTaskIds.has(task.taskId) ||
              (task.kind === "subagent" && resumableTaskIds.has(task.taskId)) ||
              cancelledBackgroundNativeIds.has(task.taskId) ||
              (task.parentTaskId !== undefined &&
                cancelledBackgroundNativeIds.has(task.parentTaskId))
            )
              continue;
            cancelledBackgroundNativeIds.add(task.taskId);
            recordCancelledBackgroundWork(
              providerThread.id,
              task.parentTaskId !== undefined && resumableTaskIds.has(task.parentTaskId)
                ? rosterTaskWork(task)
                : cancelledRosterTaskWork(task),
            );
          }
        }
        events.push({
          id: yield* allocateEventId(),
          type: "provider-thread.updated",
          threadId: projection.thread.id,
          driver: providerThread.driver,
          providerInstanceId: providerThread.providerInstanceId,
          occurredAt: now,
          payload: {
            ...providerThread,
            status: needsIdle ? "idle" : providerThread.status,
            pendingBackgroundTasks: keptRoster,
            updatedAt: now,
          },
        });
      }
      for (const session of projection.providerSessions.filter(
        (candidate) =>
          (candidate.status !== "stopped" && candidate.status !== "error") ||
          (candidate.status === "error" && (candidate.extensionStatuses?.length ?? 0) > 0),
      )) {
        events.push({
          id: yield* allocateEventId(),
          type: "provider-session.updated",
          threadId: projection.thread.id,
          driver: session.driver,
          providerInstanceId: session.providerInstanceId,
          occurredAt: now,
          payload: {
            ...session,
            status: session.status === "error" ? "error" : "stopped",
            ...(session.extensionStatuses === undefined ? {} : { extensionStatuses: [] }),
            updatedAt: now,
            lastError: session.status === "error" ? session.lastError : null,
          },
        });
      }
      for (const [providerThreadId, work] of cancelledBackgroundWork) {
        const noteRun = latestStartedRun(projection.runs, providerThreadId);
        if (noteRun === undefined) continue;
        // Use a separate event; stale run snapshots can overwrite intervening lifecycle changes.
        events.push({
          id: yield* allocateEventId(),
          type: "run.background-work-cancelled",
          threadId: projection.thread.id,
          runId: noteRun.id,
          providerInstanceId: noteRun.providerInstanceId,
          occurredAt: now,
          payload: {
            runId: noteRun.id,
            restartCancelledBackgroundWork: mergeRestartCancelledBackgroundWork(
              noteRun.restartCancelledBackgroundWork ?? [],
              work,
            ),
          },
        });
      }
      const continuationRun =
        continueAfterRestart && trigger === "startup"
          ? restartContinuationRun(
              {
                ...projectionWithoutAdoptedWork,
                providerSessions,
              },
              now,
            )
          : undefined;
      let processLossCount = 1;
      // Normal upgrades must not exhaust an unfinished turn's crash allowance.
      if (
        continuationRun?.restartContinuationOfRunId !== undefined &&
        continuationRun.status !== "completed" &&
        continuationRun.status !== "waiting"
      ) {
        const previous = yield* outbox
          .get(`effect:restart-continuation:${continuationRun.restartContinuationOfRunId}`)
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "reconcile",
                  threadId: projection.thread.id,
                  cause,
                }),
            ),
          );
        if (Option.isSome(previous) && previous.value.request.type === "provider-runtime.continue")
          processLossCount += previous.value.request.processLossCount ?? 0;
      }
      const effects: Array<EffectOutbox.PendingOrchestrationEffectV2> = continuationRun
        ? [
            {
              id: `effect:restart-continuation:${continuationRun.id}`,
              commandId,
              threadId: projection.thread.id,
              request: {
                type: "provider-runtime.continue",
                sourceRunId: continuationRun.id,
                processLossCount,
              },
            },
          ]
        : [];
      const stoppedSessions = projection.providerSessions.filter(
        (candidate) => candidate.status !== "stopped" && candidate.status !== "error",
      ).length;
      let retiredEffects: number;
      let cancelledEffectIds: ReadonlyArray<string> = [];
      if (events.length === 0) {
        const retiredEffectIds = yield* outbox
          .cancelUnsettled({
            threadId: projection.thread.id,
            effectTypes: EffectOutbox.PROCESS_BOUND_EFFECT_TYPES,
            reason: detail,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "reconcile",
                  threadId: projection.thread.id,
                  cause: { detail, cause },
                }),
            ),
          );
        cancelledEffectIds = retiredEffectIds;
        retiredEffects = retiredEffectIds.length;
      } else {
        const result = yield* eventSink
          .commitCommand({
            commandId,
            threadId: projection.thread.id,
            commandType: "provider-runtime.reconcile",
            acceptedAt: now,
            events: events.map((event, index) =>
              index < cutRunEventCount ? event : { ...event, cleanup: true as const },
            ),
            effects,
            cancelUnsettledEffects: {
              effectTypes: EffectOutbox.PROCESS_BOUND_EFFECT_TYPES,
              reason: detail,
            },
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "reconcile",
                  threadId: projection.thread.id,
                  cause,
                }),
            ),
          );
        retiredEffects = result.cancelledEffectCount;
      }
      return {
        terminalizedRuns: runs.length,
        stoppedSessions,
        closedRequests: requests.length,
        retiredEffects,
        cancelledEffectIds,
        resends,
        adopted: adopted.map((task) => {
          const sourceRun =
            continueAfterRestart && resumableSubagentProviderThreadIds.has(task.providerThreadId)
              ? latestStartedRun(projection.runs, task.providerThreadId)
              : undefined;
          return sourceRun === undefined
            ? task
            : { ...task, afterRestartContinuation: `effect:restart-continuation:${sourceRun.id}` };
        }),
      };
    },
  );

  const reconcile = Effect.fn("ProviderRuntimeRecoveryService.reconcile")(function* (
    trigger: "startup" | "shutdown",
  ) {
    if (hasOtherLiveOwner) {
      yield* Effect.logDebug("Skipping provider recovery while another server owns this home");
      return {
        terminalizedRuns: 0,
        stoppedSessions: 0,
        closedRequests: 0,
        retiredEffects: 0,
        requeuedEffects: 0,
      };
    }
    if (trigger === "startup" && Option.isSome(launches)) {
      // Check the current allowance before resending a parked child on this instance.
      const now = yield* DateTime.now;
      const limited = yield* projections
        .getLimitRecoveryCandidates({
          now,
          autoResume: false,
          snooze: false,
          activeLimitsOnly: true,
        })
        .pipe(
          Effect.mapError(
            (cause) => new ProviderRuntimeRecoveryError({ operation: "read-projections", cause }),
          ),
        );
      for (const thread of limited) {
        yield* launches.value.observe(thread.providerInstanceId, {
          resetAt: thread.usageLimitResetAt ?? null,
          model: thread.latestRunModel,
          updatedAt: thread.latestRunCompletedAt ?? thread.updatedAt,
        });
      }
    }
    const continueAfterRestart = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const threadIds = yield* projections
      .getRecoveryThreadIds("runtime")
      .pipe(
        Effect.mapError(
          (cause) => new ProviderRuntimeRecoveryError({ operation: "read-projections", cause }),
        ),
      );
    let terminalizedRuns = 0;
    let stoppedSessions = 0;
    let closedRequests = 0;
    let retiredEffects = 0;
    const resends: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
    const stoppedThisPass = new Map<string, RecoverySession>();
    // Shutdown leaves surviving work for startup, which decides from what is still running then.
    const survivingProcesses = yield* adoption.finder.find;
    const survivors = groupClaudeTaskProcesses(survivingProcesses, (process) =>
      survivorKey(process.sessionId, process.taskId),
    );
    const adopted: Array<AdoptedBackgroundWork.AdoptedTask> = [];
    const grouped = trigger === "shutdown" && threadIds.length > 1;
    const groupSize = grouped ? 32 : 1;
    for (let offset = 0; offset < threadIds.length; offset += groupSize) {
      const cancelledEffectIds: string[] = [];
      // Read and decide on the writer so shared sessions see earlier updates in this group.
      const reconcileGroup = Effect.gen(function* () {
        for (const threadId of threadIds.slice(offset, offset + groupSize)) {
          const projection = yield* projections.getRuntimeRecoveryProjection(threadId).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderRuntimeRecoveryError({
                  operation: "read-projections",
                  threadId,
                  cause,
                }),
            ),
          );
          const enabled =
            continueAfterRestart !== null &&
            resolveProjectSettings(continueAfterRestart, projection.thread.projectId).settings
              .continueThreadsAfterServerUpdate;
          const result = yield* reconcileProjection(
            projection,
            trigger,
            enabled,
            stoppedThisPass,
            survivors,
          );
          adopted.push(...result.adopted);
          for (const session of projection.providerSessions) {
            if (session.status !== "stopped" && session.status !== "error") {
              stoppedThisPass.set(session.id, session);
            }
          }
          cancelledEffectIds.push(...result.cancelledEffectIds);
          resends.push(...result.resends);
          terminalizedRuns += result.terminalizedRuns;
          stoppedSessions += result.stoppedSessions;
          closedRequests += result.closedRequests;
          retiredEffects += result.retiredEffects;
        }
      });
      yield* (grouped ? eventSink.withProviderBatch(reconcileGroup) : reconcileGroup).pipe(
        Effect.mapError((cause) =>
          isProviderRuntimeRecoveryError(cause)
            ? cause
            : new ProviderRuntimeRecoveryError({ operation: "reconcile", cause }),
        ),
      );
      // Eventless outbox cancellations also wait for the group's durable commit.
      if (cancelledEffectIds.length > 0) yield* outbox.signalCancellations(cancelledEffectIds);
    }
    if (trigger === "startup") {
      yield* adoption
        .adopt(adopted)
        .pipe(
          Effect.mapError(
            (cause) => new ProviderRuntimeRecoveryError({ operation: "reconcile", cause }),
          ),
        );
      const adoptedUnits = new Set(
        adopted.flatMap((task) => task.processes.map((process) => process.scopeUnit)),
      );
      const keptUnits = new Set(survivingProcesses.flatMap((process) => process.scopeUnit ?? []));
      for (const unit of keptUnits) {
        if (!adoptedUnits.has(unit)) yield* adoption.finder.stopScope(unit);
      }
    }
    const outboxReconciliation = yield* outbox.reconcileAfterProcessLoss.pipe(
      Effect.mapError(
        (cause) => new ProviderRuntimeRecoveryError({ operation: "drain-outbox", cause }),
      ),
    );
    // The drain cancels every unsettled provider start, including resends prepared at shutdown.
    if (resends.length > 0) {
      yield* eventSink
        .writeWithEffects({ events: [], effects: resends })
        .pipe(
          Effect.mapError(
            (cause) => new ProviderRuntimeRecoveryError({ operation: "reconcile", cause }),
          ),
        );
    }
    return {
      terminalizedRuns,
      stoppedSessions,
      closedRequests,
      retiredEffects: retiredEffects + outboxReconciliation.cancelled,
      requeuedEffects: outboxReconciliation.requeued,
    } satisfies ProviderRuntimeReconciliationSummary;
  });

  const prepareForShutdown = Effect.gen(function* () {
    if (hasOtherLiveOwner) return;
    const enabled = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (!enabled) return;
    const enabledProjects = Object.entries(enabled.projectSettingsOverrides)
      .filter(([, overrides]) => overrides.continueThreadsAfterServerUpdate === true)
      .map(([id]) => id);
    if (!enabled.continueThreadsAfterServerUpdate && enabledProjects.length === 0) return;
    const disabledProjects = Object.entries(enabled.projectSettingsOverrides)
      .filter(([, overrides]) => overrides.continueThreadsAfterServerUpdate === false)
      .map(([id]) => id);
    const threadIds = yield* projections.getRecoveryThreadIds(
      "restart-continuations",
      enabled.continueThreadsAfterServerUpdate
        ? { exclude: disabledProjects }
        : { include: enabledProjects },
    );
    yield* Effect.forEach(
      threadIds,
      (threadId) =>
        Effect.gen(function* () {
          const projection = yield* projections.getRuntimeRecoveryProjection(threadId);
          if (
            !resolveProjectSettings(enabled, projection.thread.projectId).settings
              .continueThreadsAfterServerUpdate
          )
            return;
          const run = restartContinuationRun(
            yield* rewindUnacceptedRuns(projection),
            yield* DateTime.now,
          );
          if (!run) return;
          const commandId = CommandId.make(`command:restart-prepare:${run.id}`);
          yield* eventSink.writeWithEffects({
            commandId,
            events: [],
            effects: [
              {
                id: `effect:restart-continuation:${run.id}`,
                commandId,
                threadId,
                request: {
                  type: "provider-runtime.continue",
                  sourceRunId: run.id,
                  processLossCount: 0,
                },
              },
            ],
          });
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            (cause) =>
              Effect.logWarning("Failed to prepare a restart continuation", { threadId, cause }),
          ),
        ),
      // Leave room in the four-reader pool for other shutdown reads.
      { concurrency: 2, discard: true },
    );
  }).pipe(
    Effect.withSpan("ProviderRuntimeRecoveryService.prepareForShutdown"),
    Effect.mapError((cause) => new ProviderRuntimeRecoveryError({ operation: "reconcile", cause })),
  );

  const recover = Effect.gen(function* () {
    return (yield* reconcile("startup")) satisfies ProviderRuntimeRecoverySummary;
  });

  return ProviderRuntimeRecoveryService.of({ reconcile, prepareForShutdown, recover });
});

export const layer = Layer.effect(ProviderRuntimeRecoveryService, make).pipe(
  Layer.provide(AdoptedBackgroundWork.layer),
);
