import {
  CommandId,
  isProviderNativeSubagentThread,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  type ProviderThreadId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { backgroundWorkNotification } from "@t3tools/provider-core/server/notification";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  type ClaudeTaskProcess,
  findClaudeTaskProcesses,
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
    const withHost = <A>(
      effect: Effect.Effect<A, never, FileSystem.FileSystem | ProcessRunner.ProcessRunner>,
    ) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem.value),
        Effect.provideService(ProcessRunner.ProcessRunner, runner.value),
        Effect.provideService(ServerConfig.ServerConfig, config.value),
      );
    return {
      find: withHost(findClaudeTaskProcesses({ taskRoot, slice })),
      isAlive: (process) => withHost(isTaskProcessAlive(process)),
      stopScope: (unit) => withHost(stopKeptAgentScope(unit)),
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
  readonly process: ClaudeTaskProcess;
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
  task: Pick<AdoptedTask, "description" | "taskId" | "process">,
  output: string,
): string {
  const tail = outputTail(output);
  const header = `Background command "${task.description ?? task.taskId}" finished after a RuCode restart (exit code not recorded). Output: ${task.process.outputPath}`;
  return tail.length === 0 ? header : `${header}\n${tail}`;
}

const adoptedTaskWakeMessageId = (taskId: string) =>
  MessageId.make(`message:adopted-background-finished:${taskId}`);

/** Mirrors the pull request watch wake: no wake reaches a thread that no longer runs work. */
function threadAcceptsWake(thread: OrchestrationV2ThreadProjection["thread"]): boolean {
  return !(
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.settledAt !== null ||
    thread.handoff?.state === "departing" ||
    thread.handoff?.state === "departed" ||
    isProviderNativeSubagentThread(thread)
  );
}

const isOpenStatus = (status: string) =>
  status === "pending" || status === "running" || status === "waiting";

/**
 * Watches the background processes recovery adopted, in the scope it is made in. Each exit
 * settles the task's roster entry and items when no live session owns them, wakes its thread
 * once, and stops its kept scope after the scope's last adopted task.
 */
export const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const finder = yield* TaskProcessFinder;
  const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const watched = new Map<string, AdoptedTask>();
  const keyOf = (task: Pick<AdoptedTask, "threadId" | "taskId">) =>
    `${task.threadId}\u0000${task.taskId}`;

  const settleRoster = Effect.fn("AdoptedBackgroundWork.settleRoster")(function* (
    task: AdoptedTask,
    records: Pick<
      OrchestrationV2ThreadProjection,
      "thread" | "providerThreads" | "providerSessions" | "turnItems"
    >,
  ) {
    const providerThread = records.providerThreads.find(
      (candidate) => candidate.id === task.providerThreadId,
    );
    if (providerThread === undefined) return;
    const session =
      providerThread.providerSessionId === null
        ? undefined
        : records.providerSessions.find(
            (candidate) => candidate.id === providerThread.providerSessionId,
          );
    // A live session's adapter owns the roster and its items.
    if (session !== undefined && session.status !== "stopped" && session.status !== "error") return;
    const now = yield* DateTime.now;
    const commandId = CommandId.make(
      `command:adopted-background-finished:${task.threadId}:${task.taskId}`,
    );
    const allocateEventId = () => ids.allocate.event({ threadId: task.threadId, commandId });
    const events: Array<OrchestrationV2DomainEvent> = [];
    const roster = providerThread.pendingBackgroundTasks ?? [];
    if (roster.some((entry) => entry.taskId === task.taskId)) {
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
    for (const item of records.turnItems) {
      if (!task.itemIds.includes(item.id) || !isOpenStatus(item.status)) continue;
      events.push({
        id: yield* allocateEventId(),
        type: "turn-item.updated",
        threadId: task.threadId,
        ...(item.runId === null ? {} : { runId: item.runId }),
        ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
        providerInstanceId: providerThread.providerInstanceId,
        occurredAt: now,
        payload: { ...item, status: "completed", completedAt: now, updatedAt: now },
      });
    }
    if (events.length === 0) return;
    yield* eventSink.commitCommand({
      commandId,
      threadId: task.threadId,
      commandType: "provider-runtime.adopted-background-finished",
      acceptedAt: now,
      events,
      effects: [],
    });
  });

  const wake = Effect.fn("AdoptedBackgroundWork.wake")(function* (
    task: AdoptedTask,
    records: Pick<OrchestrationV2ThreadProjection, "thread" | "providerThreads">,
  ) {
    const providerThread = records.providerThreads.find(
      (candidate) => candidate.id === task.providerThreadId,
    );
    if (providerThread === undefined || !threadAcceptsWake(records.thread)) return;
    const detail = adoptedTaskWakeText(task, yield* finder.readOutputTail(task.process.outputPath));
    yield* requests.offer({
      threadId: task.threadId,
      providerThreadId: task.providerThreadId,
      driver: providerThread.driver,
      detail,
      delivery: "message_text",
      messageId: adoptedTaskWakeMessageId(task.taskId),
      notification: {
        ...backgroundWorkNotification([
          { kind: task.kind, label: task.description, outcome: "unknown" },
        ]),
        detail,
      },
    });
  });

  const logFailure = (step: string, task: AdoptedTask) =>
    Effect.catchCause((cause) =>
      Effect.logWarning(`Adopted background work could not ${step}`, {
        threadId: task.threadId,
        taskId: task.taskId,
        cause,
      }),
    );

  const finish = Effect.fn("AdoptedBackgroundWork.finish")(function* (task: AdoptedTask) {
    watched.delete(keyOf(task));
    const records = yield* projections
      .getThreadRecords(task.threadId, ["providerThreads", "providerSessions", "turnItems"], {
        providerThreadIds: [task.providerThreadId],
        turnItemTypes: ["command_execution"],
        turnItemStatuses: ["pending", "running", "waiting"],
      })
      .pipe(Effect.option);
    if (Option.isSome(records)) {
      yield* settleRoster(task, records.value).pipe(logFailure("settle its roster entry", task));
      yield* wake(task, records.value).pipe(logFailure("wake its thread", task));
    }
    const unit = task.process.scopeUnit;
    if (
      unit !== undefined &&
      ![...watched.values()].some((other) => other.process.scopeUnit === unit)
    )
      yield* finder.stopScope(unit);
  });

  const watch = (task: AdoptedTask): Effect.Effect<void> =>
    finder
      .isAlive(task.process)
      .pipe(
        Effect.flatMap((alive) =>
          alive ? Effect.sleep(POLL_INTERVAL).pipe(Effect.andThen(watch(task))) : finish(task),
        ),
      );

  const adopt = Effect.fn("AdoptedBackgroundWork.adopt")(function* (
    tasks: ReadonlyArray<AdoptedTask>,
  ) {
    for (const task of tasks) {
      if (watched.has(keyOf(task))) continue;
      watched.set(keyOf(task), task);
      yield* Effect.logInfo("Watching background work that outlived a restart", {
        threadId: task.threadId,
        taskId: task.taskId,
        pid: task.process.pid,
      });
      yield* watch(task).pipe(Effect.forkIn(scope, { startImmediately: true }));
    }
  });

  return { adopt, finder };
});
