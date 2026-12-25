import type {
  DispatchPairSnapshot,
  DispatchPairSnapshotStatus,
  EnvironmentId,
  OrchestrationV2PendingBackgroundTask,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  derivePendingBackgroundWork,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AdoptedBackgroundWork from "../orchestration-v2/AdoptedBackgroundWork.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  awaitingProviderThreadId,
  isPersonPrompt,
  isUnstartedRun,
} from "../orchestration-v2/RestartBackgroundNote.ts";
import type { ClaudeTaskProcess } from "../process/taskProcesses.ts";
import * as DispatchPairState from "./DispatchPairState.ts";
import { CLOSED_LIFECYCLES } from "./pairView.ts";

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

/** What `restartBlockers` reads, by the name a caller sees when one of them cannot be read. */
export const restartSources = [
  "threads",
  "scheduled_tasks",
  "dispatch_parts",
  "thread_titles",
] as const;

type RestartSource = (typeof restartSources)[number];

interface RestartBlockers {
  readonly blockers: ReadonlyArray<RestartBlocker>;
  /** The sources that could not be read, so `blockers` may be incomplete. */
  readonly unreadable: ReadonlyArray<RestartSource>;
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
     * resumes.
     */
    readonly restartBlockers: Effect.Effect<RestartBlockers>;
    /** The installed dp cannot report running parts, so no wait for them would ever end. */
    readonly dpTooOld: Effect.Effect<boolean>;
  }
>()("t3/dispatchPair/RestartGuard") {}

/**
 * Whether a person's unstarted prompt is as safe as a queued run. Only true while launches are
 * held: without a hold nothing defers it and it is about to run.
 */
export const DeferPendingStarts = Context.Reference<boolean>(
  "t3/dispatchPair/RestartGuard/DeferPendingStarts",
  { defaultValue: () => true },
);

export const idle: RestartGuard["Service"] = {
  workInProgress: Effect.succeed({ workingThreads: 0, runningParts: 0 }),
  protectedWork: Effect.succeed(noProtectedWork),
  restartBlockers: Effect.succeed({ blockers: [], unreadable: [] }),
  dpTooOld: Effect.succeed(false),
};

/** A closed pair keeps its last part count, and nothing will lower it. */
const openPairs = (snapshot: DispatchPairSnapshot | undefined, environmentId: EnvironmentId) =>
  (snapshot?.pairs ?? []).filter(
    (pair) => pair.environmentId === environmentId && !CLOSED_LIFECYCLES.has(pair.lifecycle),
  );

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
  deferredStarts: ReadonlySet<RunId>,
) {
  const { nodes, runtimeRequests } = state;
  const runs = state.runs.map((run) =>
    deferredStarts.has(run.id) ? { ...run, status: "queued" as const } : run,
  );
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

  const { providerThreads, turnItems } = yield* withoutAdoptableShells(
    { ...state, runs },
    findProcesses,
  );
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
    return openPairs(pass?.snapshot, environmentId).reduce(
      (sum, pair) => sum + pair.progress.partsRunning,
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

  /** A blocker without a thread brings its own title; the rest take their thread's. */
  type SourceBlocker = Omit<RestartBlocker, "title"> & { readonly title?: string };
  interface SourceRead {
    readonly blockers: ReadonlyArray<SourceBlocker>;
    readonly failure?: {
      readonly cause?: unknown;
      readonly status?: DispatchPairSnapshotStatus | undefined;
      readonly threadId?: ThreadId;
    };
  }

  const orUnreadable = <E>(read: Effect.Effect<SourceRead, E>) =>
    read.pipe(
      Effect.catch((cause) => Effect.succeed<SourceRead>({ blockers: [], failure: { cause } })),
    );

  const merge = (reads: ReadonlyArray<SourceRead>): SourceRead => {
    const failure = reads.find((read) => read.failure !== undefined)?.failure;
    return {
      blockers: reads.flatMap(({ blockers }) => blockers),
      ...(failure === undefined ? {} : { failure }),
    };
  };

  const readPendingStarts = sql<{ readonly run_id: RunId }>`
    SELECT json_extract(payload_json, '$.runId') AS run_id FROM orchestration_v2_effect_outbox
    WHERE status = 'pending' AND effect_type = 'provider-turn.start'
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => new Set(rows.map((row) => row.run_id))),
  );

  // The hold defers a pending start and the next server cancels it. Recovery then resends or holds a
  // person's prompt, so only that one is as safe as a queued run; it may drop any other unsent.
  const readDeferredStarts = Effect.fnUntraced(function* (
    state: ProjectionStore.ProjectionRuntimeRecoveryState,
    pendingStarts: ReadonlySet<RunId>,
  ) {
    const unstarted = state.runs.filter(
      (run) => pendingStarts.has(run.id) && isUnstartedRun(run, state),
    );
    const messages = yield* projections.getMessagesById(
      state.thread.id,
      unstarted.map((run) => run.userMessageId),
    );
    return new Set(
      unstarted.flatMap((run) => {
        const message = messages.get(run.userMessageId);
        return message !== undefined && isPersonPrompt(message) ? [run.id] : [];
      }),
    );
  });

  const readThreadBlockers = Effect.gen(function* () {
    const findProcesses = yield* Effect.cached(taskProcesses.find);
    const threadIds = yield* projections.getRecoveryThreadIds("runtime");
    const pendingStarts = (yield* DeferPendingStarts) ? yield* readPendingStarts : new Set<RunId>();
    return merge(
      yield* Effect.forEach(threadIds, (threadId) =>
        orUnreadable(
          projections.getRuntimeRecoveryProjection(threadId).pipe(
            Effect.flatMap((state) =>
              readDeferredStarts(state, pendingStarts).pipe(
                Effect.flatMap((deferred) => threadBlockerKinds(state, findProcesses, deferred)),
              ),
            ),
            Effect.map((kinds): SourceRead => ({
              blockers: Array.from(kinds, (kind) => ({ kind, threadId })),
            })),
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
    Effect.map((rows): SourceRead => ({
      blockers: rows.map((row) => ({ kind: "scheduled_task", threadId: row.thread_id })),
    })),
  );

  const readPartBlockers = Effect.fnUntraced(function* (blockedElsewhere: boolean) {
    const environmentId = yield* environment.getEnvironmentId;
    // A read starts dp processes. The cached pass will do while something else blocks, but it can
    // predate a part by a minute, so a restart is called safe only on a fresh read.
    const cached = blockedElsewhere ? yield* pairState.latest : null;
    const { snapshot } = cached ?? (yield* pairState.read);
    return {
      // A failed read keeps the last good pairs, so their parts still count.
      blockers: openPairs(snapshot, environmentId).flatMap((pair) =>
        Array.from({ length: pair.progress.partsRunning }, () => ({
          kind: "dispatch_part" as const,
          threadId: null,
          title: pair.initiative,
        })),
      ),
      // Without dp installed no part can be running; any other failed read hides parts.
      ...(snapshot.status === "ready" || snapshot.status === "dp-missing"
        ? {}
        : { failure: { status: snapshot.status } }),
    } satisfies SourceRead;
  });

  const dpTooOld = Effect.map(
    pairState.read,
    ({ snapshot }) => snapshot.status === "dp-incompatible",
  );

  /** The sources the last read could not read, so the log records changes and not every poll. */
  const lastUnreadable = yield* Ref.make<ReadonlySet<RestartSource>>(new Set());

  const restartBlockers = Effect.gen(function* () {
    const threads = yield* orUnreadable(readThreadBlockers);
    const scheduledTasks = yield* orUnreadable(readScheduledTaskBlockers);
    const blockedElsewhere = [threads, scheduledTasks].some(
      (read) => read.blockers.length > 0 || read.failure !== undefined,
    );
    const reads = [
      ["threads", threads],
      ["scheduled_tasks", scheduledTasks],
      ["dispatch_parts", yield* readPartBlockers(blockedElsewhere)],
    ] as const;
    const blockers = reads.flatMap(([, read]) => read.blockers);
    const failures = new Map<RestartSource, NonNullable<SourceRead["failure"]>>();
    for (const [source, { failure }] of reads) {
      if (failure !== undefined) failures.set(source, failure);
    }
    const titles = new Map<ThreadId, string | null>();
    for (const { threadId } of blockers) {
      if (threadId === null || titles.has(threadId)) continue;
      const shell = yield* projections.getThreadShell(threadId).pipe(Effect.result);
      if (Result.isFailure(shell)) {
        failures.set("thread_titles", { threadId, cause: shell.failure });
      }
      titles.set(threadId, Result.isSuccess(shell) ? (shell.success?.title ?? null) : null);
    }
    const previous = yield* Ref.getAndSet(lastUnreadable, new Set(failures.keys()));
    for (const [source, failure] of failures) {
      if (previous.has(source)) continue;
      yield* Effect.logWarning("Could not read work a restart would cut off", {
        source,
        ...failure,
      });
    }
    for (const source of previous) {
      if (failures.has(source)) continue;
      yield* Effect.logInfo("Work a restart would cut off can be read again", { source });
    }
    return {
      blockers: blockers.map((blocker) => ({
        ...blocker,
        title:
          blocker.title ??
          (blocker.threadId === null ? null : (titles.get(blocker.threadId) ?? null)),
      })),
      unreadable: restartSources.filter((source) => failures.has(source)),
    };
  });

  return RestartGuard.of({ workInProgress, protectedWork, restartBlockers, dpTooOld });
});

export const layer = Layer.effect(RestartGuard, make);
