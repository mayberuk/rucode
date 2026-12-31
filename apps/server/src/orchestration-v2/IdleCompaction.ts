import type { ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { COMPACTION_SUGGESTION_MIN_TOKENS } from "@t3tools/shared/claudeCompaction";
import { derivePendingBackgroundWork } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";

import type { ProjectionRecordFilter } from "./ProjectionStore.ts";

// Both background workers are constructed before the coordinator layer is available.
export class CoordinatorThread extends Context.Reference<{ read: Effect.Effect<ThreadId | null> }>(
  "t3/orchestration-v2/CoordinatorThread",
  { defaultValue: () => ({ read: Effect.succeed(null) }) },
) {}

// Claude Code's idleCompaction defaults to 200K and won't go below 100K. Below
// that a cold re-read is cheap, so compacting mostly loses context for little
// saving.
const MIN_CONTEXT_TOKENS = COMPACTION_SUGGESTION_MIN_TOKENS;
// Start this long before the cache expires: enough for the session to resume
// and send the compaction while the cache is still warm.
const LEAD_MS = 2 * 60_000;
// Long enough that a compaction does not land in the middle of a talk with Chief.
const CHIEF_QUIET_MS = 30 * 60_000;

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
  coordinatorThreadId: ThreadId | null,
): boolean {
  if (thread.id === coordinatorThreadId) return true;
  if (!isListedThreadLineage(thread.lineage)) return true;
  if (thread.deletedAt !== null || thread.archivedAt !== null) return true;
  if (thread.settledAt !== null || thread.settledOverride === "settled") return true;
  if (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
    return true;
  return (
    runtimeRequests.some((request) => request.status === "pending") ||
    // A pending merge-back belongs to the user's next message.
    contextTransfers.some(
      (transfer) =>
        transfer.type === "merge_back" &&
        transfer.targetThreadId === thread.id &&
        transfer.status === "pending",
    ) ||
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
}
