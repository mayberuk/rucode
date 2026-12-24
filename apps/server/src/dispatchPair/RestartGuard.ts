import type { OrchestrationV2PendingBackgroundTask, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  derivePendingBackgroundWork,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AdoptedBackgroundWork from "../orchestration-v2/AdoptedBackgroundWork.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { awaitingProviderThreadId } from "../orchestration-v2/RestartBackgroundNote.ts";
import type { ClaudeTaskProcess } from "../process/taskProcesses.ts";
import * as DispatchPairState from "./DispatchPairState.ts";

/** Work this server owes or runs, counted per source; `unreadable` means a source could not be read. */
export interface ProtectedWork {
  readonly workingThreads: number;
  readonly runningParts: number;
  readonly queuedRuns: number;
  readonly owedWakes: number;
  readonly scheduledTasksDue: number;
  readonly pullRequestWatches: number;
  readonly heldRuns: number;
  readonly unreadable: boolean;
}

export const isQuiet = (work: ProtectedWork): boolean =>
  !work.unreadable &&
  work.workingThreads === 0 &&
  work.runningParts === 0 &&
  work.queuedRuns === 0 &&
  work.owedWakes === 0 &&
  work.scheduledTasksDue === 0 &&
  work.pullRequestWatches === 0 &&
  work.heldRuns === 0;

const noProtectedWork: ProtectedWork = {
  workingThreads: 0,
  runningParts: 0,
  queuedRuns: 0,
  owedWakes: 0,
  scheduledTasksDue: 0,
  pullRequestWatches: 0,
  heldRuns: 0,
  unreadable: false,
};

export interface RestartBlocker {
  readonly kind:
    | "turn"
    | "question"
    | "subagent"
    | "background_shell"
    | "scheduled_task"
    | "dispatch_part";
  readonly threadId: ThreadId | null;
  readonly title: string | null;
}

interface RestartBlockers {
  readonly blockers: ReadonlyArray<RestartBlocker>;
  readonly unreadable: boolean;
}

/** What a restart of this server would interrupt. */
export class RestartGuard extends Context.Service<
  RestartGuard,
  {
    readonly workInProgress: Effect.Effect<{
      readonly workingThreads: number;
      readonly runningParts: number;
    }>;
    /** Unlike `workInProgress`, a source that cannot be read reports `unreadable` instead of zero. */
    readonly protectedWork: Effect.Effect<ProtectedWork>;
    /**
     * Only work a restart would cut off, so unlike `protectedWork` it leaves out what is stored and
     * resumes. `unreadable` means the list may be incomplete.
     */
    readonly restartBlockers: Effect.Effect<RestartBlockers>;
  }
>()("t3/dispatchPair/RestartGuard") {}

export const idle: RestartGuard["Service"] = {
  workInProgress: Effect.succeed({ workingThreads: 0, runningParts: 0 }),
  protectedWork: Effect.succeed(noProtectedWork),
  restartBlockers: Effect.succeed({ blockers: [], unreadable: false }),
};

const isShellTask = (task: OrchestrationV2PendingBackgroundTask) =>
  task.kind === "command" || task.kind === "monitor";

/** Leaves out the shells the next server would adopt, by the rules its startup recovery matches them with. */
const withoutAdoptableShells = Effect.fnUntraced(function* (
  state: ProjectionStore.ProjectionRuntimeRecoveryState,
  findProcesses: Effect.Effect<ReadonlyArray<ClaudeTaskProcess>>,
) {
  const { thread, runs, providerThreads, turnItems } = state;
  const adoptionCancelled =
    thread.archivedAt !== null || thread.settledOverride === "settled" || thread.settledAt !== null;
  const isCandidate = (providerThread: (typeof providerThreads)[number]) =>
    providerThread.driver === "claudeAgent" &&
    providerThread.nativeThreadRef?.nativeId != null &&
    (providerThread.pendingBackgroundTasks ?? []).some(isShellTask);
  if (adoptionCancelled || !providerThreads.some(isCandidate)) {
    return { providerThreads, turnItems };
  }
  const processes = yield* findProcesses;
  const adoptedItemIds = new Set<string>();
  const remaining = providerThreads.map((providerThread) => {
    if (!isCandidate(providerThread)) return providerThread;
    const sessionId = providerThread.nativeThreadRef?.nativeId;
    return {
      ...providerThread,
      pendingBackgroundTasks: (providerThread.pendingBackgroundTasks ?? []).filter((task) => {
        const adoptable =
          isShellTask(task) &&
          processes.some(
            (process) => process.sessionId === sessionId && process.taskId === task.taskId,
          );
        if (!adoptable) return true;
        for (const item of turnItems) {
          const nativeId = item.nativeItemRef?.nativeId;
          if (
            item.type === "command_execution" &&
            awaitingProviderThreadId(item, runs) === providerThread.id &&
            (task.itemId === item.id ||
              task.nativeItemId === item.id ||
              (nativeId != null && (nativeId === task.taskId || nativeId === task.nativeItemId)))
          ) {
            adoptedItemIds.add(item.id);
          }
        }
        return false;
      }),
    };
  });
  return {
    providerThreads: remaining,
    turnItems: turnItems.filter((item) => !adoptedItemIds.has(item.id)),
  };
});

const threadBlockerKinds = Effect.fnUntraced(function* (
  state: ProjectionStore.ProjectionRuntimeRecoveryState,
  findProcesses: Effect.Effect<ReadonlyArray<ClaudeTaskProcess>>,
) {
  const { runs, nodes, runtimeRequests } = state;
  if (
    runs.some(
      ({ status }) => status === "preparing" || status === "starting" || status === "running",
    )
  ) {
    return new Set<RestartBlocker["kind"]>(["turn"]);
  }
  const kinds = new Set<RestartBlocker["kind"]>();
  const runIdByNode = new Map(nodes.map((node) => [node.id, node.runId]));
  const asksOnWaitingRun = runs.some(
    (run) =>
      run.status === "waiting" &&
      runtimeRequests.some(
        (request) =>
          request.status === "pending" && (runIdByNode.get(request.nodeId) ?? run.id) === run.id,
      ),
  );
  if (asksOnWaitingRun) kinds.add("question");

  const { providerThreads, turnItems } = yield* withoutAdoptableShells(state, findProcesses);
  // A queued run is stored, but as the latest run it would hide what an earlier run left going.
  const latestRun = runs.reduce<(typeof runs)[number] | null>(
    (latest, run) =>
      run.status !== "queued" && (latest === null || run.ordinal > latest.ordinal) ? run : latest,
    null,
  );
  // Each delegated child is classified on its own. A held launch also refuses the parent's wake, so
  // a parent listed for its children would never leave the list.
  const delegatedTaskIds = new Set<string>(
    turnItems.flatMap((item) =>
      item.type === "subagent" && item.origin === "app_owned" ? [item.subagentId] : [],
    ),
  );
  for (const task of derivePendingBackgroundWork({ latestRun, runs, providerThreads, turnItems })) {
    if (isPullRequestWatchTask(task) || delegatedTaskIds.has(task.taskId)) continue;
    kinds.add(task.kind === "subagent" ? "subagent" : "background_shell");
  }
  return kinds;
});

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const pairState = yield* DispatchPairState.DispatchPairState;
  const sql = yield* SqlClient.SqlClient;
  const taskProcesses = yield* AdoptedBackgroundWork.TaskProcessFinder;

  // The recovery ids also cover queued runs and pending requests, which a restart keeps.
  const readWorkingThreads = projections.getRecoveryThreadIds("runtime").pipe(
    Effect.flatMap((threadIds) =>
      Effect.forEach(threadIds, (threadId) => projections.getRuntimeRecoveryProjection(threadId)),
    ),
    Effect.map(
      (states) =>
        states.filter(({ runs, providerThreads, turnItems }) => {
          if (
            runs.some(
              (run) =>
                run.status === "preparing" ||
                run.status === "starting" ||
                run.status === "running" ||
                run.status === "waiting",
            )
          ) {
            return true;
          }
          const latestRun = runs.reduce<(typeof runs)[number] | null>(
            (latest, run) => (latest === null || run.ordinal > latest.ordinal ? run : latest),
            null,
          );
          return (
            derivePendingBackgroundWork({ latestRun, runs, providerThreads, turnItems }).length > 0
          );
        }).length,
    ),
  );

  const countWorkingThreads = readWorkingThreads.pipe(
    // An unreadable database must not block the update that may repair it.
    Effect.catch((cause) =>
      Effect.logWarning("Could not count working threads before a restart", { cause }).pipe(
        Effect.as(0),
      ),
    ),
  );

  const readRunningParts = Effect.gen(function* () {
    const environmentId = yield* environment.getEnvironmentId;
    const pass = yield* pairState.latest;
    return (pass?.snapshot.pairs ?? []).reduce(
      (sum, pair) =>
        pair.environmentId === environmentId ? sum + pair.progress.partsRunning : sum,
      0,
    );
  });

  const workInProgress = Effect.gen(function* () {
    const runningParts = yield* readRunningParts;
    return { workingThreads: yield* countWorkingThreads, runningParts };
  });

  const countThreads = (kind: ProjectionStore.ProjectionRecoveryKind) =>
    projections.getRecoveryThreadIds(kind).pipe(Effect.map((ids) => ids.length));

  const countRows = (rows: ReadonlyArray<{ readonly count: number }>) => rows[0]?.count ?? 0;

  // Counts only what the thread itself armed: assuming either setting is on would count every
  // old usage-limit failure and keep the guard busy forever.
  const countOwedLimitWakes = DateTime.now.pipe(
    Effect.flatMap((now) =>
      projections.getLimitRecoveryCandidates({ now, autoResume: false, snooze: false }),
    ),
    Effect.map((candidates) => candidates.length),
  );

  const countOwedWakes = Effect.all([
    countThreads("delegated-completions"),
    countThreads("unread-steers"),
    countThreads("subagent-results"),
    countOwedLimitWakes,
    sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM orchestration_v2_effect_outbox
      WHERE status IN ('pending', 'running')
    `.pipe(NodeSqliteClient.readOnly, Effect.map(countRows)),
  ]).pipe(Effect.map((counts) => counts.reduce((sum, count) => sum + count, 0)));

  // Read from the tables so the guard does not depend on ScheduledTaskService, which depends on it.
  const countScheduledTasksDue = Effect.gen(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const tasks = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM scheduled_tasks
      WHERE last_run_status = 'running'
        OR (enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ${now})
    `.pipe(NodeSqliteClient.readOnly, Effect.map(countRows));
    const webhooks = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM scheduled_task_webhook_pending
      WHERE state IN ('pending', 'dispatching', 'running')
    `.pipe(NodeSqliteClient.readOnly, Effect.map(countRows));
    return tasks + webhooks;
  });

  const countPullRequestWatches = projections
    .getThreadsWithPullRequests()
    .pipe(
      Effect.map((threads) =>
        threads.reduce(
          (sum, thread) =>
            sum + (thread.pullRequests ?? []).filter((link) => link.watch !== undefined).length,
          0,
        ),
      ),
    );

  const queuedAndHeldRuns = Effect.gen(function* () {
    const threadIds = yield* projections.getRecoveryThreadIds("queued-runs");
    const held = yield* Effect.forEach(threadIds, (threadId) =>
      projections.getHeldQueuedRuns(threadId),
    );
    return {
      queuedRuns: threadIds.length,
      heldRuns: held.reduce((sum, runs) => sum + runs.length, 0),
    };
  });

  const protectedWork = Effect.gen(function* () {
    const runningParts = yield* readRunningParts;
    const workingThreads = yield* readWorkingThreads;
    const { queuedRuns, heldRuns } = yield* queuedAndHeldRuns;
    const owedWakes = yield* countOwedWakes;
    const scheduledTasksDue = yield* countScheduledTasksDue;
    const pullRequestWatches = yield* countPullRequestWatches;
    return {
      workingThreads,
      runningParts,
      queuedRuns,
      owedWakes,
      scheduledTasksDue,
      pullRequestWatches,
      heldRuns,
      unreadable: false,
    } satisfies ProtectedWork;
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not read protected work before a restart", { cause }).pipe(
        Effect.as({ ...noProtectedWork, unreadable: true }),
      ),
    ),
  );

  type UntitledBlocker = Omit<RestartBlocker, "title">;
  interface UntitledBlockers {
    readonly blockers: ReadonlyArray<UntitledBlocker>;
    readonly unreadable: boolean;
  }

  const readable = (blockers: ReadonlyArray<UntitledBlocker>): UntitledBlockers => ({
    blockers,
    unreadable: false,
  });

  const orUnreadable = <E>(source: string, read: Effect.Effect<UntitledBlockers, E>) =>
    read.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not read work a restart would cut off", { source, cause }).pipe(
          Effect.as<UntitledBlockers>({ blockers: [], unreadable: true }),
        ),
      ),
    );

  const merge = (lists: ReadonlyArray<UntitledBlockers>): UntitledBlockers => ({
    blockers: lists.flatMap(({ blockers }) => blockers),
    unreadable: lists.some(({ unreadable }) => unreadable),
  });

  const readThreadBlockers = Effect.gen(function* () {
    const findProcesses = yield* Effect.cached(taskProcesses.find);
    const threadIds = yield* projections.getRecoveryThreadIds("runtime");
    return merge(
      yield* Effect.forEach(threadIds, (threadId) =>
        orUnreadable(
          "thread",
          projections.getRuntimeRecoveryProjection(threadId).pipe(
            Effect.flatMap((state) => threadBlockerKinds(state, findProcesses)),
            Effect.map((kinds) => readable(Array.from(kinds, (kind) => ({ kind, threadId })))),
          ),
        ),
      ),
    );
  });

  const readScheduledTaskBlockers = sql<{ readonly thread_id: ThreadId | null }>`
    SELECT thread_id FROM scheduled_tasks
    WHERE last_run_status = 'running'
      OR task_id IN (SELECT task_id FROM scheduled_task_webhook_pending WHERE state = 'running')
    ORDER BY task_id
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) =>
      readable(rows.map((row) => ({ kind: "scheduled_task", threadId: row.thread_id }))),
    ),
  );

  const readPartBlockers = Effect.gen(function* () {
    const environmentId = yield* environment.getEnvironmentId;
    const pass = yield* pairState.latest;
    const status = pass?.snapshot.status;
    return {
      // A failed read keeps the last good pairs, so their parts still count.
      blockers: (pass?.snapshot.pairs ?? [])
        .filter((pair) => pair.environmentId === environmentId)
        .flatMap((pair) =>
          Array.from({ length: pair.progress.partsRunning }, () => ({
            kind: "dispatch_part" as const,
            threadId: null,
          })),
        ),
      // Without dp installed no part can be running; any other failed or missing read hides parts.
      unreadable: status !== "ready" && status !== "dp-missing",
    } satisfies UntitledBlockers;
  });

  const restartBlockers = Effect.gen(function* () {
    const { blockers, unreadable } = merge([
      yield* orUnreadable("working threads", readThreadBlockers),
      yield* orUnreadable("scheduled tasks", readScheduledTaskBlockers),
      yield* readPartBlockers,
    ]);
    const titles = new Map<ThreadId, string | null>();
    let titleUnreadable = false;
    for (const { threadId } of blockers) {
      if (threadId === null || titles.has(threadId)) continue;
      const shell = yield* projections.getThreadShell(threadId).pipe(Effect.result);
      if (Result.isFailure(shell)) {
        titleUnreadable = true;
        yield* Effect.logWarning("Could not read the title of a thread a restart would cut off", {
          threadId,
          cause: shell.failure,
        });
      }
      titles.set(threadId, Result.isSuccess(shell) ? (shell.success?.title ?? null) : null);
    }
    return {
      blockers: blockers.map((blocker) => ({
        ...blocker,
        title: blocker.threadId === null ? null : (titles.get(blocker.threadId) ?? null),
      })),
      unreadable: unreadable || titleUnreadable,
    };
  });

  return RestartGuard.of({ workInProgress, protectedWork, restartBlockers });
});

export const layer = Layer.effect(RestartGuard, make);
