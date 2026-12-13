import {
  CommandId,
  isProviderNativeSubagentThread,
  MessageId,
  OrchestrationV2Notification,
  ProviderThreadId,
  RUN_STOPPED_BY_USER_REASON,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  type TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { backgroundWorkNotification } from "@t3tools/provider-core/server/notification";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import * as PersistedQueue from "effect/persistence/PersistedQueue";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "../process/providerProcesses.ts";
import {
  type ClaudeTaskProcess,
  findClaudeTaskProcesses,
  findCompletedClaudeTaskOutput,
  canDiscoverCompletedClaudeTasks,
  isTaskProcessAlive,
  ownedAgentSlice,
  stopKeptAgentScope,
} from "../process/taskProcesses.ts";
import { claudeTaskOutputRoot } from "./Adapters/ClaudeTaskOutputTail.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export interface TaskProcessFinderShape {
  /** Task processes left in this server's owned agent slice. */
  readonly find: Effect.Effect<ReadonlyArray<ClaudeTaskProcess>>;
  readonly isAlive: (
    process: Pick<ClaudeTaskProcess, "pid" | "startTime">,
  ) => Effect.Effect<boolean>;
  readonly completedOutput?: (
    sessionId: string,
    taskId: string,
    since: DateTime.Utc,
  ) => Effect.Effect<string | undefined>;
  readonly stopScope: (unit: string) => Effect.Effect<void>;
  /** The end of a task's output file, enough for the wake's last lines. */
  readonly readOutputTail: (outputPath: string) => Effect.Effect<string>;
}

const findsNothing: TaskProcessFinderShape = {
  find: Effect.succeed([]),
  isAlive: () => Effect.succeed(false),
  stopScope: () => Effect.void,
  readOutputTail: () => Effect.succeed(""),
};

/** Finds nothing by default, which is today's cancel-and-note path. */
export class TaskProcessFinder extends Context.Reference<TaskProcessFinderShape>(
  "t3/orchestration-v2/AdoptedBackgroundWork/TaskProcessFinder",
  { defaultValue: () => findsNothing },
) {}

const WAKE_TAIL_LINES = 40;
const WAKE_TAIL_MAX_CHARS = 8_000;
// Four bytes per character covers the character cap whatever the encoding.
const OUTPUT_TAIL_BYTES = WAKE_TAIL_MAX_CHARS * 4;
const POLL_INTERVAL = "2 seconds";

/** Reads the host only when the server's own config and file system are present, so test runtimes find nothing. */
export const layerTaskProcessFinder = Layer.effect(
  TaskProcessFinder,
  Effect.gen(function* () {
    const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
    const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
    const runner = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
    // Without a process runner the owned slice cannot be resolved, so nothing could be found.
    if (Option.isNone(fileSystem) || Option.isNone(config) || Option.isNone(runner))
      return findsNothing;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const environment = yield* HostProcess.Environment;
    const taskRoot = claudeTaskOutputRoot(environment, path, config.value.cwd, platform);
    if (taskRoot === undefined) return findsNothing;
    const slice = ownedAgentSlice(config.value.stateDir);
    const { hasOtherLiveOwner } = yield* ProviderProcesses.ProviderProcesses;
    if (hasOtherLiveOwner) {
      yield* Effect.logDebug("Skipping Claude task discovery while another server owns this home");
      return findsNothing;
    }
    const withHost = <A>(
      effect: Effect.Effect<A, never, FileSystem.FileSystem | ProcessRunner.ProcessRunner>,
    ) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem.value),
        Effect.provideService(ProcessRunner.ProcessRunner, runner.value),
        Effect.provideService(ServerConfig.ServerConfig, config.value),
      );
    const supportsOutputRecovery = yield* Effect.cached(withHost(canDiscoverCompletedClaudeTasks));
    return {
      find: withHost(findClaudeTaskProcesses({ taskRoot, slice })),
      isAlive: (process) => withHost(isTaskProcessAlive(process)),
      completedOutput: (sessionId, taskId, since) =>
        withHost(
          supportsOutputRecovery.pipe(
            Effect.flatMap((supported) =>
              supported
                ? findCompletedClaudeTaskOutput(
                    taskRoot,
                    sessionId,
                    taskId,
                    DateTime.toEpochMillis(since),
                  )
                : Effect.undefined,
            ),
          ),
        ),
      stopScope: (unit) =>
        withHost(stopKeptAgentScope(unit)).pipe(
          Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner }),
        ),
      readOutputTail: (outputPath) =>
        withHost(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const size = Number((yield* fs.stat(outputPath)).size);
            return yield* fs
              .stream(outputPath, { offset: Math.max(0, size - OUTPUT_TAIL_BYTES) })
              .pipe(Stream.decodeText(), Stream.mkString);
          }).pipe(Effect.orElseSucceed(() => "")),
        ),
    } satisfies TaskProcessFinderShape;
  }).pipe(Effect.provide(Path.layer)),
);

export interface AdoptedTask {
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly taskId: string;
  readonly kind: "command" | "monitor";
  readonly description: string | undefined;
  readonly awaited: boolean;
  /** Turn items recovery left running for this task, settled when it exits. */
  readonly itemIds: ReadonlyArray<TurnItemId>;
  readonly outputPath: string;
  readonly processes: ReadonlyArray<ClaudeTaskProcess>;
}

/** The last lines of a task's output, bounded so a wake cannot flood the agent's context. */
export function outputTail(text: string): string {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const tail = lines.slice(-WAKE_TAIL_LINES).join("\n");
  if (tail.length <= WAKE_TAIL_MAX_CHARS) return tail;
  const start = tail.length - WAKE_TAIL_MAX_CHARS;
  const first = tail.charCodeAt(start);
  // A cut between a surrogate pair leaves a lone half that provider JSON parsers reject.
  return tail.slice(first >= 0xdc00 && first <= 0xdfff ? start + 1 : start);
}

export function adoptedTaskWakeText(
  task: Pick<AdoptedTask, "description" | "taskId" | "outputPath">,
  output: string,
): string {
  const tail = outputTail(output);
  const header = `Background command "${task.description ?? task.taskId}" finished after a RuCode restart (exit code not recorded). Output: ${task.outputPath}`;
  return tail.length === 0 ? header : `${header}\n${tail}`;
}

const AdoptedWake = Schema.Struct({
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
  messageId: MessageId,
  watchedSince: Schema.DateTimeUtc,
  notification: OrchestrationV2Notification,
});

export class WakeQueue extends Context.Reference<
  | {
      readonly queue: PersistedQueue.PersistedQueue<typeof AdoptedWake.Type>;
      readonly stoppedAt: Map<ThreadId, DateTime.Utc>;
    }
  | undefined
>("t3/orchestration-v2/AdoptedBackgroundWork/WakeQueue", { defaultValue: () => undefined }) {}

export const makeWakeQueue = PersistedQueue.make({
  name: "adopted-background-completions",
  schema: AdoptedWake,
  maxAttempts: 12,
}).pipe(Effect.map((queue) => ({ queue, stoppedAt: new Map<ThreadId, DateTime.Utc>() })));

export const layerWakeQueue = Layer.effect(
  WakeQueue,
  Effect.gen(function* () {
    if ((yield* ProviderProcesses.ProviderProcesses).hasOtherLiveOwner) return undefined;
    const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
    if (Option.isNone(sql)) return undefined;
    const store = PersistedQueue.layerStoreSql({
      tableName: "orchestration_v2_adopted_wakes",
      lockExpiration: "5 seconds",
      lockRefreshInterval: "1 second",
    });
    const queueContext = yield* Layer.build(
      Layer.merge(
        PersistedQueue.layer,
        PersistedQueue.layerCleanup({ failedTimeToLive: "30 days" }),
      ).pipe(Layer.provide(store)),
    ).pipe(Effect.provideService(SqlClient.SqlClient, sql.value), Effect.orDie);
    return yield* makeWakeQueue.pipe(Effect.provideContext(queueContext));
  }),
);

export function threadAcceptsWake(
  thread: OrchestrationV2ThreadProjection["thread"],
  turnItems: OrchestrationV2ThreadProjection["turnItems"],
  watchedSince: DateTime.Utc,
): boolean {
  return !(
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.settledAt !== null ||
    thread.handoff?.state === "departing" ||
    thread.handoff?.state === "departed" ||
    isProviderNativeSubagentThread(thread) ||
    wasStoppedAfter(turnItems, watchedSince)
  );
}

const wasStoppedAfter = (
  turnItems: OrchestrationV2ThreadProjection["turnItems"],
  watchedSince: DateTime.Utc,
) =>
  turnItems.some(
    (item) =>
      item.type === "run_interrupt_request" &&
      item.message === RUN_STOPPED_BY_USER_REASON &&
      item.startedAt !== null &&
      DateTime.toEpochMillis(item.startedAt) >= DateTime.toEpochMillis(watchedSince),
  );

const isOpenStatus = (status: string) =>
  status === "pending" || status === "running" || status === "waiting";

export const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const finder = yield* TaskProcessFinder;
  const wakes = yield* WakeQueue;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const lock = yield* Semaphore.make(1);
  type WatchedTask = AdoptedTask & { readonly watchedSince: DateTime.Utc };
  const watched = new Map<string, WatchedTask>();
  const keyOf = (task: Pick<AdoptedTask, "providerThreadId" | "taskId">) =>
    `${task.providerThreadId}:${task.taskId}`;
  const unitsOf = (task: AdoptedTask) => task.processes.flatMap(({ scopeUnit }) => scopeUnit ?? []);

  const settle = Effect.fn("AdoptedBackgroundWork.settle")(function* (
    task: AdoptedTask,
    watchedSince: DateTime.Utc,
    outcome: "completed" | "cancelled",
  ) {
    const records = yield* projections.getThreadRecords(
      task.threadId,
      ["providerThreads", "providerSessions", "turnItems"],
      {
        providerThreadIds: [task.providerThreadId],
        turnItemTypes: ["run_interrupt_request"],
      },
    );
    const providerThread = records.providerThreads.find(
      (candidate) => candidate.id === task.providerThreadId,
    );
    if (providerThread === undefined) return;
    const turnItems = yield* Effect.forEach(task.itemIds, (itemId) =>
      projections.getTurnItem({ threadId: task.threadId, itemId }),
    );
    const status = wasStoppedAfter(records.turnItems, watchedSince) ? "cancelled" : outcome;
    const session = records.providerSessions.find(
      (candidate) => candidate.id === providerThread.providerSessionId,
    );
    const now = yield* DateTime.now;
    const commandId = CommandId.make(`command:adopted-background-${status}:${keyOf(task)}`);
    const allocateEventId = () => ids.allocate.event({ threadId: task.threadId, commandId });
    const events: Array<OrchestrationV2DomainEvent> = [];
    const roster = providerThread.pendingBackgroundTasks ?? [];
    const adapterOwnsRoster =
      status === "completed" &&
      session !== undefined &&
      session.status !== "stopped" &&
      session.status !== "error";
    if (!adapterOwnsRoster && roster.some((entry) => entry.taskId === task.taskId)) {
      events.push({
        id: yield* allocateEventId(),
        type: "provider-thread.updated",
        threadId: task.threadId,
        driver: providerThread.driver,
        providerInstanceId: providerThread.providerInstanceId,
        occurredAt: now,
        payload: {
          ...providerThread,
          pendingBackgroundTasks: roster.filter((entry) => entry.taskId !== task.taskId),
          updatedAt: now,
        },
      });
    }
    for (const item of turnItems) {
      if (item === null || !isOpenStatus(item.status)) continue;
      events.push({
        id: yield* allocateEventId(),
        type: "turn-item.updated",
        threadId: task.threadId,
        ...(item.runId === null ? {} : { runId: item.runId }),
        ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
        providerInstanceId: providerThread.providerInstanceId,
        occurredAt: now,
        payload: { ...item, status, completedAt: now, updatedAt: now },
      });
    }
    if (events.length > 0) {
      yield* eventSink.commitCommand({
        commandId,
        threadId: task.threadId,
        commandType: `provider-runtime.adopted-background-${status}`,
        acceptedAt: now,
        events,
        effects: [],
      });
    }
    if (
      status === "completed" &&
      wakes !== undefined &&
      threadAcceptsWake(records.thread, records.turnItems, watchedSince)
    ) {
      const detail = adoptedTaskWakeText(task, yield* finder.readOutputTail(task.outputPath));
      const messageId = MessageId.make(`message:adopted-background-finished:${keyOf(task)}`);
      yield* wakes.queue.offer(
        {
          threadId: task.threadId,
          providerThreadId: task.providerThreadId,
          messageId,
          watchedSince,
          notification: {
            ...backgroundWorkNotification([
              { kind: task.kind, label: task.description, outcome: "unknown" },
            ]),
            detail,
          },
        },
        { id: messageId },
      );
    }
  });

  const finish = Effect.fn("AdoptedBackgroundWork.finish")(
    function* (task: WatchedTask) {
      if (watched.get(keyOf(task)) !== task) return true;
      if (Option.isSome(yield* Effect.findFirst(task.processes, finder.isAlive))) return false;
      const unusedUnits = yield* lock.withPermit(
        Effect.gen(function* () {
          if (watched.get(keyOf(task)) !== task) return [];
          yield* eventSink.withProviderBatch(settle(task, task.watchedSince, "completed"));
          watched.delete(keyOf(task));
          const watchedUnits = new Set([...watched.values()].flatMap(unitsOf));
          return [...new Set(unitsOf(task))].filter((unit) => !watchedUnits.has(unit));
        }),
      );
      yield* Effect.forEach(unusedUnits, finder.stopScope, { discard: true });
      return true;
    },
    (effect, task) =>
      effect.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not settle adopted background work", {
            threadId: task.threadId,
            taskId: task.taskId,
            cause,
          }).pipe(Effect.as(false)),
        ),
      ),
  );

  const getTask = (providerThreadId: ProviderThreadId, taskId: string) =>
    watched.get(keyOf({ providerThreadId, taskId }));

  const settleExited = (providerThreadId: ProviderThreadId, taskId: string) =>
    Effect.suspend(() => {
      const task = getTask(providerThreadId, taskId);
      return task === undefined ? Effect.succeed(true) : finish(task);
    });

  const watch = Effect.fn("AdoptedBackgroundWork.watch")(function* (task: WatchedTask) {
    while (!(yield* finish(task))) yield* Effect.sleep(POLL_INTERVAL);
  });

  const adopt = Effect.fn("AdoptedBackgroundWork.adopt")(function* (
    tasks: ReadonlyArray<AdoptedTask>,
  ) {
    const watchedSince = yield* DateTime.now;
    const added: WatchedTask[] = [];
    for (const task of tasks) {
      if (watched.has(keyOf(task))) continue;
      const entry = { ...task, watchedSince };
      watched.set(keyOf(task), entry);
      added.push(entry);
    }
    for (const task of added) {
      yield* watch(task).pipe(Effect.forkIn(scope, { startImmediately: true }));
    }
  });

  const cancel = Effect.fn("AdoptedBackgroundWork.cancel")(
    function* (threadId: ThreadId) {
      const stoppedAt = yield* DateTime.now;
      wakes?.stoppedAt.set(threadId, stoppedAt);
      const tasks = [...watched.values()].filter((task) => task.threadId === threadId);
      if (tasks.length === 0) return;
      const units = new Set(tasks.flatMap(unitsOf));
      yield* Effect.forEach(units, finder.stopScope, { discard: true });
      yield* eventSink.withProviderBatch(
        Effect.forEach(tasks, (task) => settle(task, stoppedAt, "cancelled"), { discard: true }),
      );
      for (const task of tasks) watched.delete(keyOf(task));
    },
    lock.withPermit,
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not cancel adopted background work", { cause }),
    ),
  );

  const observeStops = Effect.gen(function* () {
    if (wakes === undefined) return;
    const afterSequence = yield* eventSink.latestSequence();
    yield* eventSink.stream({ afterSequence, eventType: "turn-item.updated" }).pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "turn-item.updated" &&
          event.payload.type === "run_interrupt_request" &&
          event.payload.message === RUN_STOPPED_BY_USER_REASON &&
          [...watched.values()].some((task) => task.threadId === event.threadId),
      ),
      Stream.runForEach(({ event }) => cancel(event.threadId)),
      Effect.catch((cause) =>
        Effect.logWarning("Could not observe adopted background work stops", { cause }),
      ),
      Effect.forkScoped,
    );
  });

  return { adopt, cancel, finder, getTask, settleExited, observeStops };
});

export class Adoption extends Context.Service<Adoption, Effect.Success<typeof make>>()(
  "t3/orchestration-v2/AdoptedBackgroundWork/Adoption",
) {}

export const layer = Layer.effect(
  Adoption,
  make.pipe(Effect.tap((adoption) => adoption.observeStops.pipe(Effect.orDie))),
).pipe(Layer.provide(Layer.merge(layerTaskProcessFinder, layerWakeQueue)));

export class TaskLifecycle extends Context.Reference<
  Pick<Adoption["Service"], "cancel" | "getTask" | "settleExited"> | undefined
>("t3/orchestration-v2/AdoptedBackgroundWork/TaskLifecycle", { defaultValue: () => undefined }) {}
