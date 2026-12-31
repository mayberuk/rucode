import {
  CommandId,
  MessageId,
  ProviderThreadId,
  ThreadId,
  type TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  isProviderNativeSubagentThread,
  OrchestrationV2Notification,
  type OrchestrationV2PendingBackgroundTask,
  RUN_FORCE_STOPPED_BY_USER_REASON,
  RUN_STOPPED_BY_USER_REASON,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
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
  readSliceControlGroup,
  stopKeptAgentScope,
} from "../process/taskProcesses.ts";
import { claudeTaskOutputRoot, locateClaudeTaskOutput } from "./Adapters/ClaudeTaskOutputTail.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export interface TaskProcessFinderShape {
  /** Task processes left in this server's owned agent slice. */
  readonly find: Effect.Effect<ReadonlyArray<ClaudeTaskProcess>>;
  /** False when the host cannot be asked, so an empty `find` says nothing about what runs. */
  readonly canScan?: Effect.Effect<boolean>;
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
  /** Where a running task writes; undefined when this host has no such file. */
  readonly outputPath?: (sessionId: string, taskId: string) => Effect.Effect<string | undefined>;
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
      canScan: withHost(
        readSliceControlGroup("systemctl", slice).pipe(Effect.map((group) => group !== undefined)),
      ),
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
      outputPath: (sessionId, taskId) =>
        withHost(
          locateClaudeTaskOutput({ root: taskRoot, sessionId, taskId }).pipe(
            Effect.map(Option.getOrUndefined),
            Effect.provideService(Path.Path, path),
          ),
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
  readonly startedAt: DateTime.Utc;
  /** Turn items recovery left running for this task, settled when it exits. */
  readonly itemIds: ReadonlyArray<TurnItemId>;
  readonly outputPath: string;
  readonly processes: ReadonlyArray<ClaudeTaskProcess>;
  readonly afterRestartContinuation?: string;
  /** Left running by a start-over, so only a person's Stop may end it early. */
  startOver?: true;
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
  task: Pick<AdoptedTask, "description" | "taskId" | "outputPath" | "startOver">,
  output: string,
): string {
  const tail = outputTail(output);
  const when = task.startOver ? "the chat started over" : "a RuCode restart";
  const header = `Background command "${task.description ?? task.taskId}" finished after ${when} (exit code not recorded). Output: ${task.outputPath}`;
  return tail.length === 0 ? header : `${header}\n${tail}`;
}

const ENDED_COMMAND_MAX_CHARS = 500;

function startOverEndedText(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  confirmed: boolean,
): string {
  return [
    confirmed
      ? "The chat started over and this background work ended with the old session:"
      : "The chat started over and RuCode could not check this background work, which may still be running:",
    ...tasks.map((task) => {
      const command =
        task.command === undefined ? "" : `: ${task.command.slice(0, ENDED_COMMAND_MAX_CHARS)}`;
      return `- ${task.kind} "${task.description ?? task.taskId}"${command}`;
    }),
    "Check what it already did before you start it again.",
  ].join("\n");
}

const AdoptedWake = Schema.Struct({
  threadId: ThreadId,
  providerThreadId: ProviderThreadId,
  messageId: MessageId,
  watchedSince: Schema.DateTimeUtc,
  notification: OrchestrationV2Notification,
  afterRestartContinuation: Schema.optional(Schema.String),
});

export class WakeQueue extends Context.Reference<
  | {
      readonly queue: PersistedQueue.PersistedQueue<typeof AdoptedWake.Type>;
      readonly stoppedAt: Map<ThreadId, DateTime.Utc>;
    }
  | undefined
>("t3/orchestration-v2/AdoptedBackgroundWork/WakeQueue", { defaultValue: () => undefined }) {}

export const makeWakeQueue = (
  awaitContinuation: EffectOutbox.EffectOutboxV2Shape["awaitSettled"] = () => Effect.void,
) =>
  PersistedQueue.make({
    name: "adopted-background-completions",
    schema: AdoptedWake,
    maxAttempts: 12,
  }).pipe(
    Effect.map((persisted) => {
      const queue: PersistedQueue.PersistedQueue<typeof AdoptedWake.Type> = {
        ...persisted,
        take: (deliver) =>
          persisted.take((wake, metadata) => {
            if (wake.afterRestartContinuation === undefined) return deliver(wake, metadata);
            // A newer run would make recovery skip the pending SendMessage prompt.
            return awaitContinuation(wake.afterRestartContinuation).pipe(
              Effect.mapError(
                (cause) =>
                  new PersistedQueue.PersistedQueueError({ message: cause.message, cause }),
              ),
              Effect.flatMap(() => deliver(wake, metadata)),
            );
          }),
      };
      return { queue, stoppedAt: new Map<ThreadId, DateTime.Utc>() };
    }),
  );

export const layerWakeQueue = Layer.unwrap(
  Effect.gen(function* () {
    if ((yield* ProviderProcesses.ProviderProcesses).hasOtherLiveOwner)
      return Layer.succeed(WakeQueue, undefined);
    const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
    if (Option.isNone(sql)) return Layer.succeed(WakeQueue, undefined);
    const store = PersistedQueue.layerStoreSql({
      tableName: "orchestration_v2_adopted_wakes",
      lockExpiration: "5 seconds",
      lockRefreshInterval: "1 second",
    });
    return Layer.effect(
      WakeQueue,
      Effect.gen(function* () {
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        return yield* makeWakeQueue(outbox.awaitSettled);
      }).pipe(Effect.orDie),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          EffectOutbox.layer,
          Layer.merge(
            PersistedQueue.layer,
            PersistedQueue.layerCleanup({ failedTimeToLive: "30 days" }),
          ).pipe(Layer.provide(store)),
        ),
      ),
      Layer.provide(Layer.succeed(SqlClient.SqlClient, sql.value)),
    );
  }),
);

const threadCancelsAdoptedWork = (thread: OrchestrationV2ThreadProjection["thread"]) =>
  thread.archivedAt !== null ||
  thread.deletedAt !== null ||
  thread.settledOverride === "settled" ||
  thread.settledAt !== null;

export function threadAcceptsWake(
  thread: OrchestrationV2ThreadProjection["thread"],
  turnItems: OrchestrationV2ThreadProjection["turnItems"],
  watchedSince: DateTime.Utc,
): boolean {
  return !(
    threadCancelsAdoptedWork(thread) ||
    thread.handoff?.state === "departing" ||
    thread.handoff?.state === "departed" ||
    isProviderNativeSubagentThread(thread) ||
    wasStoppedAfter(turnItems, watchedSince)
  );
}

const isUserStop = (reason: string | undefined) =>
  reason === RUN_STOPPED_BY_USER_REASON || reason === RUN_FORCE_STOPPED_BY_USER_REASON;

const wasStoppedAfter = (
  turnItems: OrchestrationV2ThreadProjection["turnItems"],
  watchedSince: DateTime.Utc,
) =>
  turnItems.some(
    (item) =>
      item.type === "run_interrupt_request" &&
      isUserStop(item.message) &&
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
  const watched = new Map<string, AdoptedTask>();
  const keyOf = (task: Pick<AdoptedTask, "providerThreadId" | "taskId">) =>
    `${task.providerThreadId}:${task.taskId}`;
  const unitsOf = (task: AdoptedTask) => task.processes.flatMap(({ scopeUnit }) => scopeUnit ?? []);

  const settle = Effect.fn("AdoptedBackgroundWork.settle")(function* (
    task: AdoptedTask,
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
    const status =
      threadCancelsAdoptedWork(records.thread) || wasStoppedAfter(records.turnItems, task.startedAt)
        ? "cancelled"
        : outcome;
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
      !task.startOver &&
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
        cleanup: true,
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
      threadAcceptsWake(records.thread, records.turnItems, task.startedAt)
    ) {
      const detail = adoptedTaskWakeText(task, yield* finder.readOutputTail(task.outputPath));
      const messageId = MessageId.make(`message:adopted-background-finished:${keyOf(task)}`);
      yield* wakes.queue.offer(
        {
          threadId: task.threadId,
          providerThreadId: task.providerThreadId,
          messageId,
          watchedSince: task.startedAt,
          ...(task.afterRestartContinuation === undefined
            ? {}
            : { afterRestartContinuation: task.afterRestartContinuation }),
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
    function* (task: AdoptedTask) {
      if (watched.get(keyOf(task)) !== task) return true;
      if (Option.isSome(yield* Effect.findFirst(task.processes, finder.isAlive))) return false;
      const unusedUnits = yield* lock.withPermit(
        Effect.gen(function* () {
          if (watched.get(keyOf(task)) !== task) return [];
          yield* eventSink.withProviderBatch(settle(task, "completed"));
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

  const watch = Effect.fn("AdoptedBackgroundWork.watch")(function* (task: AdoptedTask) {
    while (!(yield* finish(task))) yield* Effect.sleep(POLL_INTERVAL);
  });

  const cancelTasks = Effect.fn("AdoptedBackgroundWork.cancelTasks")(function* (
    tasks: ReadonlyArray<AdoptedTask>,
  ) {
    if (tasks.length === 0) return;
    const units = new Set(tasks.flatMap(unitsOf));
    yield* Effect.forEach(units, finder.stopScope, { discard: true });
    yield* eventSink.withProviderBatch(
      Effect.forEach(tasks, (task) => settle(task, "cancelled"), { discard: true }),
    );
    for (const task of tasks) watched.delete(keyOf(task));
  });

  const adopt = Effect.fn("AdoptedBackgroundWork.adopt")(function* (
    tasks: ReadonlyArray<AdoptedTask>,
  ) {
    const added: AdoptedTask[] = [];
    for (const [threadId, group] of Map.groupBy(tasks, (task) => task.threadId)) {
      const records = yield* projections.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["run_interrupt_request"],
      });
      const cancelled = [];
      for (const task of group) {
        const current = watched.get(keyOf(task));
        if (current !== undefined) {
          // A start-over can reach work a restart already picked up, and the mark is what spares it.
          if (task.startOver) current.startOver = true;
          continue;
        }
        if (
          threadCancelsAdoptedWork(records.thread) ||
          wasStoppedAfter(records.turnItems, task.startedAt)
        ) {
          cancelled.push(task);
          continue;
        }
        const own = { ...task };
        watched.set(keyOf(task), own);
        added.push(own);
      }
      yield* cancelTasks(cancelled);
    }
    for (const task of added) {
      yield* watch(task).pipe(Effect.forkIn(scope, { startImmediately: true }));
    }
  }, lock.withPermit);

  const cancel = Effect.fn("AdoptedBackgroundWork.cancel")(
    function* (threadId: ThreadId, options?: { readonly keepStartOver: true }) {
      const tasks = [...watched.values()].filter(
        (task) => task.threadId === threadId && !(options && task.startOver),
      );
      // The mark also drops waiting wakes, which a kept job must still get.
      if (options === undefined) wakes?.stoppedAt.set(threadId, yield* DateTime.now);
      yield* cancelTasks(tasks);
    },
    lock.withPermit,
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not cancel adopted background work", { cause }),
    ),
  );

  /** One wake for the work a start-over could not keep. */
  const reportEnded = Effect.fn("AdoptedBackgroundWork.reportEnded")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly providerThreadId: ProviderThreadId;
      readonly since: DateTime.Utc;
      readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
      readonly confirmed: boolean;
    }) {
      const notification = backgroundWorkNotification(
        input.tasks.flatMap(({ kind, description }) =>
          kind === "command" || kind === "monitor" || kind === "subagent"
            ? [
                {
                  kind,
                  label: description,
                  outcome: input.confirmed ? ("cancelled" as const) : ("unknown" as const),
                },
              ]
            : [],
        ),
      );
      if (wakes === undefined || notification === null) return;
      const records = yield* projections.getThreadRecords(input.threadId, ["turnItems"], {
        turnItemTypes: ["run_interrupt_request"],
      });
      if (!threadAcceptsWake(records.thread, records.turnItems, input.since)) return;
      const messageId = MessageId.make(`message:start-over-ended:${input.providerThreadId}`);
      yield* wakes.queue.offer(
        {
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          messageId,
          watchedSince: input.since,
          notification: {
            ...notification,
            detail: startOverEndedText(input.tasks, input.confirmed),
          },
        },
        { id: messageId },
      );
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not report background work a start-over ended", { cause }),
    ),
  );

  const observeStops = Effect.gen(function* () {
    if (wakes === undefined) return;
    const afterSequence = yield* eventSink.latestSequence();
    const eventTypes = [
      "turn-item.updated",
      "thread.archived",
      "thread.settled",
      "thread.deleted",
    ] as const;
    return yield* Stream.mergeAll(
      eventTypes.map((eventType) => eventSink.stream({ afterSequence, eventType })),
      { concurrency: "unbounded" },
    ).pipe(
      Stream.filter(
        ({ event }) =>
          event.type === "thread.archived" ||
          event.type === "thread.settled" ||
          event.type === "thread.deleted" ||
          (event.type === "turn-item.updated" &&
            event.payload.type === "run_interrupt_request" &&
            isUserStop(event.payload.message)),
      ),
      Stream.runForEach(({ event }) => cancel(event.threadId)),
      Effect.catch((cause) =>
        Effect.logWarning("Could not observe adopted background work cancellation events", {
          cause,
        }),
      ),
      Effect.forkScoped,
    );
  });

  return { adopt, cancel, finder, getTask, settleExited, observeStops, reportEnded };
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
