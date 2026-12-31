import type { ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  COMPACTION_SUGGESTION_MIN_TOKENS,
  resumeCompactionAvailableAtMs,
} from "@t3tools/shared/claudeCompaction";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import { isActiveRun } from "./CommandPolicy.ts";
import { runOutcome } from "./RestartBackgroundNote.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { ProjectionRecordFilter } from "./ProjectionStore.ts";


<<<<<<< ours
// Both background workers are constructed before the coordinator layer is available.
export class CoordinatorThread extends Context.Reference<{ read: Effect.Effect<ThreadId | null> }>(
  "t3/orchestration-v2/CoordinatorThread",
  { defaultValue: () => ({ read: Effect.succeed(null) }) },
) {}

||||||| base
=======
>>>>>>> theirs
// Claude Code's idleCompaction defaults to 200K and won't go below 100K. Below
// that a cold re-read is cheap, so compacting mostly loses context for little
// saving.
const MIN_CONTEXT_TOKENS = COMPACTION_SUGGESTION_MIN_TOKENS;
// Start this long before the cache expires: enough for the session to resume
// and send the compaction while the cache is still warm.
const LEAD_MS = 2 * 60_000;
<<<<<<< ours
// Long enough that a compaction does not land in the middle of a talk with Chief.
const CHIEF_QUIET_MS = 30 * 60_000;
||||||| base
=======
const CLAUDE_SESSION_CRON_TASK_PREFIX = "claude-session-cron:";

// ScheduleWakeup and session crons live only in the Claude process without
// blocking process replacement. An owed subagent wake is a background_task too; owed command
// and monitor wakes keep their kind, so IdleCompactionService asks the live session.
function blocksIdleCompaction(
  task: Pick<OrchestrationV2PendingBackgroundTask, "taskId" | "kind">,
): boolean {
  return (
    task.kind === "background_task" ||
    (task.kind === "command" && task.taskId.startsWith(CLAUDE_SESSION_CRON_TASK_PREFIX))
  );
}

function latestTokenUsage(
  providerTurns: OrchestrationV2ThreadProjection["providerTurns"],
  providerThreadId: ProviderThreadId | null,
) {
  return providerTurns
    .filter((turn) => turn.providerThreadId === providerThreadId && turn.tokenUsage !== undefined)
    .map((turn) => turn.tokenUsage!)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))[0];
}

/**
 * A request served fully from cache creates no cache entry and reports no TTL, but it still
 * refreshes the cache. That expiry is unknown, so it is null.
 */
function promptCacheEndMs(usage: ReturnType<typeof latestTokenUsage>): number | null {
  const endMs = Date.parse(usage?.promptCacheExpiresAt ?? "");
  return Number.isFinite(endMs) ? endMs : null;
}

export function isPromptCacheWarm(
  providerTurns: OrchestrationV2ThreadProjection["providerTurns"],
  providerThreadId: ProviderThreadId | null,
  nowMs: number,
): boolean {
  const endMs = promptCacheEndMs(latestTokenUsage(providerTurns, providerThreadId));
  return endMs !== null && nowMs < endMs;
}
>>>>>>> theirs

export type IdleCompactionRecords = Pick<
  OrchestrationV2ThreadProjection,
  | "thread"
  | "runs"
  | "messages"
  | "providerThreads"
  | "providerTurns"
  | "runtimeRequests"
  | "turnItems"
  | "contextTransfers"
>;

export const IDLE_COMPACTION_RECORD_KEYS = [
  "runs",
  "messages",
  "providerThreads",
  "providerTurns",
  "runtimeRequests",
  "turnItems",
  "contextTransfers",
] as const;

/** What `IdleCompactionRecords` needs to judge the thread right after `runId` completed. */
export const idleCompactionRecordFilter = (
  runId: RunId,
  activeProviderThreadIds: ReadonlyArray<ProviderThreadId>,
): ProjectionRecordFilter => ({
  messageRunIds: [runId],
  turnItemStatuses: ["pending", "running", "waiting"],
  // The latest run, active runs that hold background work, and rolled-back runs whose
  // items it ignores.
  runStatuses: ["preparing", "starting", "running", "rolled_back"],
  includeLatestRun: true,
  // Without an active provider thread there is no session to compact.
  providerThreadIds: activeProviderThreadIds,
  providerTurnThreadIds: activeProviderThreadIds,
  latestProviderTurnUsageOnly: true,
  runtimeRequestStatuses: ["pending"],
  contextTransferStatuses: ["pending"],
});

export function latestStartedRun<
  Run extends { readonly status: string; readonly startedAt: unknown; readonly ordinal: number },
>(runs: ReadonlyArray<Run>): Run | null {
  // A removed or steered queued message leaves a cancelled run that never started.
  return runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<Run | null>(
      (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
      null,
    );
}

/**
 * Whether a server-sent compaction would be unwelcome: the thread is the coordinator, a subagent,
 * side chat or workflow step, is archived, settled or snoozed, waits on the user, or still has
 * background work.
 */
export function compactionBlockedByThreadState(
  {
    thread,
    runs,
    providerThreads,
    runtimeRequests,
    turnItems,
    contextTransfers,
  }: Pick<
    IdleCompactionRecords,
    "thread" | "runs" | "providerThreads" | "runtimeRequests" | "turnItems" | "contextTransfers"
  >,
  latestRun: (typeof runs)[number],
  nowMs: number,
<<<<<<< ours
  coordinatorThreadId: ThreadId | null,
): boolean {
  if (thread.id === coordinatorThreadId) return true;
  if (!isListedThreadLineage(thread.lineage)) return true;
  if (thread.deletedAt !== null || thread.archivedAt !== null) return true;
  if (thread.settledAt !== null || thread.settledOverride === "settled") return true;
||||||| base
): {
  readonly runId: (typeof runs)[number]["id"];
  readonly startMs: number;
  readonly endMs: number;
} | null {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
  if (thread.settledAt !== null || thread.settledOverride === "settled") return null;
=======
): {
  readonly runId: (typeof runs)[number]["id"];
  readonly startMs: number;
  readonly endMs: number;
  readonly hasNativeBackgroundWork: boolean;
} | null {
  if (thread.deletedAt !== null || thread.archivedAt !== null) return null;
  if (thread.settledAt !== null || thread.settledOverride === "settled") return null;
>>>>>>> theirs
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
<<<<<<< ours
    return true;
  return (
||||||| base
    return null;
  if (!isListedThreadLineage(thread.lineage)) return null;
  // A removed or steered queued message leaves a cancelled run that never started.
  const latestRun = runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<(typeof runs)[number] | null>(
      (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
      null,
    );
  if (latestRun?.status !== "completed" || latestRun.completedAt === null) return null;
  const message = messages.find((candidate) => candidate.id === latestRun.userMessageId);
  // Never compact a compaction, so one idle spell compacts at most once.
  if (message === undefined || message.text.trim().toLowerCase() === "/compact") return null;
  if (
=======
    return null;
  if (!isListedThreadLineage(thread.lineage)) return null;
  // A removed or steered queued message leaves a cancelled run that never started.
  const latestRun = runs
    .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
    .reduce<(typeof runs)[number] | null>(
      (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
      null,
    );
  // A completed run that lost awaited background work waits for its restart-continuation note.
  if (latestRun === null || runOutcome(latestRun) !== "completed" || latestRun.completedAt === null)
    return null;
  const message = messages.find((candidate) => candidate.id === latestRun.userMessageId);
  // Never compact a compaction, so one idle spell compacts at most once.
  if (message === undefined || message.text.trim().toLowerCase() === "/compact") return null;
  // Delegated children report later as their own message, so they never count as native work.
  const pendingNativeBackgroundWork = derivePendingBackgroundWork({
    latestRun,
    runs,
    providerThreads,
    turnItems: turnItems.filter((item) => item.type !== "subagent" || item.origin !== "app_owned"),
    activeProviderThreadId: thread.activeProviderThreadId,
  });
  if (
>>>>>>> theirs
    runtimeRequests.some((request) => request.status === "pending") ||
    // A pending merge-back belongs to the user's next message.
    contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === thread.id &&
        transfer.status === "pending",
    ) ||
<<<<<<< ours
    // Background work reports into the next turn; compaction would swallow it. A delegated
    // child's result arrives later as its own message, so it does not count.
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems: turnItems.filter(
        (item) => item.type !== "subagent" || item.origin !== "app_owned",
      ),
      activeProviderThreadId: thread.activeProviderThreadId,
    }).length > 0
  );
}

/** The completed run a compaction would follow, when the thread and its session allow one. */
function idleCompactionCandidate(
  {
    thread,
    runs,
    messages,
    providerThreads,
    providerTurns,
    runtimeRequests,
    turnItems,
    contextTransfers,
  }: IdleCompactionRecords,
  nowMs: number,
  coordinatorThreadId: ThreadId | null,
) {
  const latestRun = latestStartedRun(runs);
  if (latestRun?.status !== "completed" || latestRun.completedAt === null) return null;
  const message = messages.find((candidate) => candidate.id === latestRun.userMessageId);
  // Never compact a compaction, so one idle spell compacts at most once.
  if (message === undefined || message.text.trim().toLowerCase() === "/compact") return null;
  if (
    compactionBlockedByThreadState(
      { thread, runs, providerThreads, runtimeRequests, turnItems, contextTransfers },
      latestRun,
      nowMs,
      coordinatorThreadId,
    )
||||||| base
    // Background work reports into the next turn; compaction would swallow it. A delegated
    // child's result arrives later as its own message, so it does not count.
    derivePendingBackgroundWork({
      latestRun,
      runs,
      providerThreads,
      turnItems: turnItems.filter(
        (item) => item.type !== "subagent" || item.origin !== "app_owned",
      ),
      activeProviderThreadId: thread.activeProviderThreadId,
    }).length > 0
=======
    pendingNativeBackgroundWork.some(blocksIdleCompaction)
>>>>>>> theirs
  )
    return null;
  const providerThread = providerThreads.find(
    (candidate) => candidate.id === thread.activeProviderThreadId,
  );
  // The thread's current selection receives the /compact, so it must still be this Claude session.
  if (
    providerThread?.driver !== "claudeAgent" ||
    providerThread.id !== latestRun.providerThreadId ||
    providerThread.providerInstanceId !== thread.providerInstanceId ||
    latestRun.providerInstanceId !== thread.providerInstanceId ||
    // The prompt cache is per model, so compacting on a newly selected model reads cold.
    latestRun.modelSelection.model !== thread.modelSelection.model
  )
    return null;
<<<<<<< ours
  const usages = providerTurns
    .filter((turn) => turn.providerThreadId === providerThread.id && turn.tokenUsage !== undefined)
    .map((turn) => turn.tokenUsage!)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  if ((usages[0]?.usedTokens ?? 0) < MIN_CONTEXT_TOKENS) return null;
  // A request served fully from cache creates no cache entry and reports no
  // TTL, but it still refreshes the cache, so the expiry is unknown (NaN).
  const expiresAt = usages[0]?.promptCacheExpiresAt;
  return {
    runId: latestRun.id,
    completedMs: DateTime.toEpochMillis(latestRun.completedAt),
    cacheEndMs: expiresAt === undefined ? Number.NaN : Date.parse(expiresAt),
  };
}

/**
 * When an idle Claude thread should compact, or null when it should not. The
 * window ends when the prompt cache of Claude's last request expires (1h on
 * subscriptions, 5m on API keys); compacting after that pays a full uncached
 * read.
 */
export function idleCompactionWindow(
  records: IdleCompactionRecords,
  nowMs: number,
  coordinatorThreadId: ThreadId | null = null,
): {
  readonly runId: RunId;
  readonly startMs: number;
  readonly endMs: number;
} | null {
  const candidate = idleCompactionCandidate(records, nowMs, coordinatorThreadId);
  if (candidate === null) return null;
  const { runId, cacheEndMs: endMs } = candidate;
  if (!Number.isFinite(endMs) || nowMs >= endMs) return null;
  return { runId, startMs: endMs - LEAD_MS, endMs };
}

/**
 * When Chief's compaction is due, or null when it should not compact. Unlike other threads it
 * still runs on a cold or unknown cache: the person's next message would pay for that read anyway,
 * and would then wait for the compaction. `records.messages` must hold the person's recent ones.
 */
export function chiefCompactionDueMs(
  records: IdleCompactionRecords,
  nowMs: number,
  coordinatorThreadId: ThreadId | null,
): { readonly runId: RunId; readonly dueMs: number } | null {
  const { openQuestions = [], possibleQuestionAt } = records.thread;
  if (openQuestions.length > 0 || possibleQuestionAt != null) return null;
  const candidate = idleCompactionCandidate(records, nowMs, coordinatorThreadId);
  if (candidate === null) return null;
  const quietSinceMs = records.messages
    .filter(
      (message) =>
        message.role === "user" &&
        message.createdBy === "user" &&
        message.scheduledTaskId === undefined,
    )
    .reduce(
      (latest, message) => Math.max(latest, DateTime.toEpochMillis(message.createdAt)),
      candidate.completedMs,
    );
  const quietDueMs = quietSinceMs + CHIEF_QUIET_MS;
  return {
    runId: candidate.runId,
    dueMs: Number.isFinite(candidate.cacheEndMs)
      ? Math.max(quietDueMs, candidate.cacheEndMs - LEAD_MS)
      : quietDueMs,
  };
||||||| base
  const usages = providerTurns
    .filter((turn) => turn.providerThreadId === providerThread.id && turn.tokenUsage !== undefined)
    .map((turn) => turn.tokenUsage!)
    .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  if ((usages[0]?.usedTokens ?? 0) < MIN_CONTEXT_TOKENS) return null;
  // A request served fully from cache creates no cache entry and reports no
  // TTL, but it still refreshes the cache. Treat it as unknown and skip.
  const expiresAt = usages[0]?.promptCacheExpiresAt;
  const endMs = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt);
  if (!Number.isFinite(endMs) || nowMs >= endMs) return null;
  return { runId: latestRun.id, startMs: endMs - LEAD_MS, endMs };
=======
  const usage = latestTokenUsage(providerTurns, providerThread.id);
  if ((usage?.usedTokens ?? 0) < MIN_CONTEXT_TOKENS) return null;
  const endMs = promptCacheEndMs(usage);
  if (endMs === null || nowMs >= endMs) return null;
  return {
    runId: latestRun.id,
    startMs: endMs - LEAD_MS,
    endMs,
    hasNativeBackgroundWork: pendingNativeBackgroundWork.length > 0,
  };
}

/**
 * Whether a client's "When you return" compaction came from a copy of the thread that is behind:
 * the thread is busy, or the run that ended last left a conversation that is small or still
 * cached, so an up-to-date client would have sent the message as is. Reads only that run, which a
 * dispatch always loads; a run without usage, such as a failed compaction, proves nothing.
 */
export function isStaleReturnCompaction(
  {
    thread,
    runs,
    attempts,
    providerTurns,
  }: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "attempts" | "providerTurns">,
  nowMs: number,
): boolean {
  if (runs.some((run) => run.status === "queued" || isActiveRun(run))) return true;
  const latestRun = runs
    .filter((run) => run.startedAt !== null)
    .reduce<(typeof runs)[number] | null>(
      (latest, run) => (latest === null || runRanAfter(run, latest) ? run : latest),
      null,
    );
  // A rewound run's usage describes context the conversation dropped.
  if (latestRun === null || latestRun.status === "rolled_back") return false;
  const attemptIds = new Set(
    attempts.filter((attempt) => attempt.runId === latestRun.id).map((attempt) => attempt.id),
  );
  const usage = providerTurns
    .filter(
      (turn) =>
        turn.providerThreadId === thread.activeProviderThreadId &&
        turn.runAttemptId !== null &&
        attemptIds.has(turn.runAttemptId),
    )
    .flatMap((turn) => (turn.tokenUsage === undefined ? [] : [turn.tokenUsage]))
    .reduce<(typeof providerTurns)[number]["tokenUsage"]>(
      (latest, candidate) =>
        latest === undefined || Date.parse(candidate.updatedAt) >= Date.parse(latest.updatedAt)
          ? candidate
          : latest,
      undefined,
    );
  if (usage === undefined) return false;
  if (usage.usedTokens < MIN_CONTEXT_TOKENS) return true;
  const availableAt = resumeCompactionAvailableAtMs({ provider: "claudeAgent", ...usage });
  return availableAt !== null && nowMs < availableAt;
>>>>>>> theirs
}
