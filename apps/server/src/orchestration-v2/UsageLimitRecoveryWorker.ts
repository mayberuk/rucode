import { CommandId, MessageId, RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isCompactionCommandMessage,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import {
  resolveProjectProviderInstanceEnabled,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import { isSwitchingProvider } from "@t3tools/shared/accountSwitching";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type { AccountSwitchingSnapshot } from "../accounts/switching/AccountSwitchingState.ts";
import { AccountTurnPlannerSlot } from "../accounts/switching/AccountTurnPlanner.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import { limitRecoveryCommand, MAX_OVERDUE_ARM_MS } from "./usageLimitRecovery.ts";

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
  let waiting: ReadonlyArray<ThreadId> = [];
  const waitUntil = new Map<ThreadId, number>();
  let lastSnapshot: Omit<AccountSwitchingSnapshot, "readAt"> | undefined;

  const shouldContinue = Effect.fn("UsageLimitRecoveryWorker.shouldContinue")(function* (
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
    if (yield* projections.hasRunInterruptRequest(thread.id, failedRunId)) return false;
    // Nobody asked for a compaction turn, so its limit must not start a turn of the owner's work.
    if (records.messages.some(isCompactionCommandMessage)) return false;
    const decision = yield* active.planTurnStart({
      choiceMadeAt:
        records.thread.accountChoice?._tag === "picked"
          ? yield* projections.getAccountChoiceTime(records.thread)
          : null,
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
    const pooled = records.thread.accountPool !== undefined || decision.assignPool !== undefined;
    if (!pooled && !preferences.accountSwitching.automatic) return false;
    if (decision._tag === "wait") return true;
    return (
      decision._tag === "move" &&
      isSwitchingProvider(decision.record.provider) &&
      (pooled ||
        !records.turnItems.some(
          (item) =>
            item.type === "account_switch" &&
            item.switch.runId === failedRunId &&
            item.switch.reason === "limited",
        ))
    );
  });

  yield* forkParked(
    Stream.runForEach(orchestrator.streamReactorEvents("withTurnItems"), (event) => {
      if (event.type === "provider-thread.updated") {
        waitUntil.delete(event.threadId);
        return Effect.void;
      }
      if (!affectsLimitRecovery(event)) return Effect.void;
      // A child can inherit the pin of a thread that isn't itself waiting.
      if (event.type === "thread.account-mode-updated") waitUntil.clear();
      else if (event.threadId) waitUntil.delete(event.threadId);
      return due.invalidate;
    }),
  );
  yield* forkParked(
    Stream.runForEach(settings.streamChanges, () => {
      waitUntil.clear();
      return due.invalidate;
    }),
  );
  const recoverLimits = Effect.fn("UsageLimitRecoveryWorker.recoverLimits")(function* (
    now: DateTime.Utc,
    nowMs: number,
    readVersion: number,
  ) {
    const preferences = yield* settings.getSettings;
    const canPlan = planner.current !== null;
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      crossAccount: canPlan && preferences.accountSwitching.automatic,
      includePoolRetries: canPlan,
    });
    let acted = false;
    for (const thread of candidates) {
      if (
        canPlan &&
        thread.latestRunId !== null &&
        isUnarmed(thread) &&
        nowMs - DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt) <=
          MAX_OVERDUE_ARM_MS &&
        !continued.has(`${thread.id}:${thread.latestRunId}`)
      ) {
        const continueNow = yield* shouldContinue(thread, thread.latestRunId, preferences).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.limit-recovery.cross-account-plan-failed", {
              threadId: thread.id,
              cause,
            }).pipe(Effect.as(false)),
          ),
        );
        if (continueNow) {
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

  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const readVersion = yield* due.version;
    if (!(yield* due.isIdle(nowMs))) {
      waiting = yield* projections.getRecoveryThreadIds("account-waits");
      // A limited run's continuation takes precedence over an ordinary message waiting behind it.
      yield* recoverLimits(now, nowMs, readVersion);
    }
    if (waiting.length === 0 || !planner.current) {
      waitUntil.clear();
      lastSnapshot = undefined;
      return;
    }
    const snapshot = planner.current.waitSnapshot;
    if (snapshot) {
      const { readAt: _, ...current } = yield* snapshot;
      if (!Equal.equals(lastSnapshot, current)) waitUntil.clear();
      lastSnapshot = current;
    }
    for (const threadId of waiting) {
      if ((waitUntil.get(threadId) ?? 0) > nowMs) continue;
      // A concurrent thread or settings event deletes the entry while planning.
      waitUntil.set(threadId, nowMs);
      const wait = yield* orchestrator.resumeAccountWait(threadId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.resume-wait-failed", {
            threadId,
            cause,
          }),
        ),
      );
      if (!snapshot || !wait || !waitUntil.has(threadId)) continue;
      // A live session or a repaired memory directory can change without an account event.
      if (wait.reason === "backgroundWork" || wait.reason === "memoryUnavailable") continue;
      waitUntil.set(threadId, wait.until ? DateTime.toEpochMillis(wait.until) : Infinity);
    }
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
