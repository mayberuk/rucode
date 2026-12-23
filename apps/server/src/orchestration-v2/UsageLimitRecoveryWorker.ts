<<<<<<< HEAD
import {
  CommandId,
  isCompactionCommandMessage,
  MessageId,
  resolveProjectProviderInstanceEnabled,
  RunId,
  type OrchestrationV2Command,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import { isSwitchingProvider } from "@t3tools/shared/accountSwitching";
=======
>>>>>>> refs/upstream-sync/pin
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts";
import { AccountTurnPlannerSlot } from "../accounts/switching/AccountTurnPlanner.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
<<<<<<< HEAD

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

const CONTINUATION_TEXT = "Continue where you left off.";
const UNFINISHED_RUN_STATUSES = ["queued", "preparing", "starting", "running", "waiting"] as const;

const isUnarmed = (thread: ProjectionStore.ProjectionLimitRecoveryCandidate) =>
  thread.limitRecovery?.runId !== thread.latestRunId ||
  thread.limitRecovery.resetAt !== thread.usageLimitResetAt;

function crossAccountContinuationCommand(
  thread: Pick<ProjectionStore.ProjectionLimitRecoveryCandidate, "id">,
  failedRunId: RunId,
): OrchestrationV2Command {
  const identity = `limit-cross-account:${thread.id}:${failedRunId}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(identity),
    messageId: MessageId.make(identity),
    threadId: thread.id,
    usageLimitContinuationOfRunId: failedRunId,
    text: CONTINUATION_TEXT,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
): OrchestrationV2Command | null {
  if (
    thread.status !== "failed" ||
    thread.lastErrorClass !== "usage_limit" ||
    !thread.latestRunId ||
    !thread.usageLimitResetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(thread.usageLimitResetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
  )
    return null;
  const identity = `${thread.id}:${thread.latestRunId}:${resetMs}`;
  const recovery = thread.limitRecovery;
  if (recovery?.runId !== thread.latestRunId || recovery.resetAt !== thread.usageLimitResetAt) {
    if (nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
    if (!autoResume && (!snooze || resetMs <= nowMs)) return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(`limit-arm:${identity}`),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: thread.usageLimitResetAt,
        autoResume,
        snooze: snooze && resetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    resetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recovery.requestId ?? "legacy"}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: CONTINUATION_TEXT,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}
=======
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";
>>>>>>> refs/upstream-sync/pin

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const planner = yield* AccountTurnPlannerSlot;
  const due = DueHint.make();
  // A continuation another account already took, or that the orchestrator declined, is not resent.
  const continued = new Set<string>();

  const movesToAnotherAccount = Effect.fn("UsageLimitRecoveryWorker.movesToAnotherAccount")(
    function* (
      thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
      failedRunId: RunId,
      preferences: ServerSettingsValue,
    ) {
      const active = planner.current;
      if (active === null) return false;
      const { activeProviderThreadId } = yield* projections.getThread(thread.id);
      const providerThreadIds = activeProviderThreadId === null ? [] : [activeProviderThreadId];
      const records = yield* projections.getThreadRecords(
        thread.id,
        ["runs", "messages", "providerThreads", "providerTurns", "turnItems"],
        {
          messageRunIds: [failedRunId],
          runStatuses: UNFINISHED_RUN_STATUSES,
          includeLatestExecutedRun: true,
          providerThreadIds,
          providerTurnThreadIds: providerThreadIds,
          latestProviderTurnUsageOnly: true,
          turnItemTypes: ["account_switch", "error"],
          turnItemRunIds: [failedRunId],
        },
      );
      // A run that began on a limited move is the continuation's own retry, so its limit waits.
      if (
        records.turnItems.some(
          (item) =>
            item.type === "account_switch" &&
            item.switch.runId === failedRunId &&
            item.switch.reason === "limited",
        )
      )
        return false;
      if (yield* projections.hasRunInterruptRequest(thread.id, failedRunId)) return false;
      // Nobody asked for a compaction turn, so its limit must not start a turn of the owner's work.
      if (records.messages.some(isCompactionCommandMessage)) return false;
      const decision = yield* active.planTurnStart({
        thread: { ...records, messages: [] },
        run: {
          id: RunId.make(`cross-account:${failedRunId}`),
          modelSelection: records.thread.modelSelection,
          usageLimitContinuationOfRunId: failedRunId,
          message: { text: CONTINUATION_TEXT, createdBy: "agent", creationSource: "server" },
        },
        isInstanceDisabled: (instanceId) =>
          !resolveProjectProviderInstanceEnabled(preferences, records.thread.projectId, instanceId),
      });
      return decision._tag === "move" && isSwitchingProvider(decision.record.provider);
    },
  );

  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const crossAccount = planner.current !== null && preferences.accountSwitching.automatic;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      crossAccount,
    });
    let acted = false;
    for (const thread of candidates) {
      if (
        crossAccount &&
        thread.latestRunId !== null &&
        isUnarmed(thread) &&
        nowMs - DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt) <=
          MAX_OVERDUE_ARM_MS &&
        !continued.has(`${thread.id}:${thread.latestRunId}`)
      ) {
        const moved = yield* movesToAnotherAccount(thread, thread.latestRunId, preferences).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.limit-recovery.cross-account-plan-failed", {
              threadId: thread.id,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
        if (moved) {
          acted = true;
          const sent = yield* threads
            .dispatch(crossAccountContinuationCommand(thread, thread.latestRunId))
            .pipe(
              Effect.as(true),
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
                  threadId: thread.id,
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
          // A rejection replays for the same command id, so the run is not tried again.
          continued.add(`${thread.id}:${thread.latestRunId}`);
          if (sent) continue;
        }
      }
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
      );
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
