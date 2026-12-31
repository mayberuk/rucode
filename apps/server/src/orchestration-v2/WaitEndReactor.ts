import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Notification,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadWait,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
  pullRequestWatchTaskId,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";

import { forkParked } from "../serverActivation.ts";
import { outputTail, TaskProcessFinder } from "./AdoptedBackgroundWork.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

/** Longer than a full check, and short enough that a job stuck in the evening does not cost the night. */
const WAIT_DEFAULT_MINUTES = 4 * 60;
/** Reviews and merges wait for people, who may answer only the next day. */
const PULL_REQUEST_WAIT_DEFAULT_MINUTES = 24 * 60;
const SWEEP_INTERVAL = "1 minute";
const NAME_MAX = 200;
/** A task can be missing from the list after a restart; one gone this long will not return. */
const TOLD_KEPT_MS = 7 * 24 * 60 * 60_000;

export class WaitEndReactor extends Context.Service<
  WaitEndReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly sweep: Effect.Effect<void>;
  }
>()("t3/orchestration-v2/WaitEndReactor") {}

type Task = OrchestrationV2PendingBackgroundTask;

/** An unmarked command is as often a dev server as a wait, so it has no end time. */
const isWait = (task: Task) =>
  isPullRequestWatchTask(task) ||
  backgroundWorkHoldsCompletion([{ kind: task.kind, awaited: task.awaited }]);

const endOf = (wait: OrchestrationV2ThreadWait, task: Task | undefined) =>
  wait.endsAt === undefined
    ? Date.parse(wait.since) +
      (task !== undefined && isPullRequestWatchTask(task)
        ? PULL_REQUEST_WAIT_DEFAULT_MINUTES
        : WAIT_DEFAULT_MINUTES) *
        60_000
    : Date.parse(wait.endsAt);

function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  return hours === 0 ? `${minutes} min` : `${hours} h ${minutes % 60} min`;
}

/** A thread whose latest run ended, so its pending list shows what it waits on. */
const isIdle = (shell: OrchestrationV2ThreadShell) =>
  shell.activeRunId === null &&
  (shell.status === "completed" ||
    shell.status === "interrupted" ||
    shell.status === "failed" ||
    shell.status === "cancelled" ||
    shell.status === "idle");

/** The waits to keep after this look, with one for every wait seen for the first time. */
function currentWaits(
  before: ReadonlyArray<OrchestrationV2ThreadWait>,
  tasks: ReadonlyArray<Task>,
  shell: OrchestrationV2ThreadShell,
  now: DateTime.Utc,
): ReadonlyArray<OrchestrationV2ThreadWait> {
  const nowMs = DateTime.toEpochMillis(now);
  const present = new Map(tasks.map((task) => [task.taskId, task]));
  const watchStarts = new Map(
    (shell.pullRequests ?? []).flatMap((link) =>
      link.watch === undefined ? [] : [[pullRequestWatchTaskId(link), link.watch.startedAt]],
    ),
  );
  const kept = before.flatMap((wait): ReadonlyArray<OrchestrationV2ThreadWait> => {
    const task = present.get(wait.taskId);
    // A restart lists its running work again a moment later, so a missing task keeps its end time.
    if (task === undefined) {
      const keptUntil =
        wait.toldAt === undefined ? endOf(wait, task) : Date.parse(wait.toldAt) + TOLD_KEPT_MS;
      return keptUntil > nowMs ? [wait] : [];
    }
    if (wait.released === true) {
      const { released: _, ...waiting } = wait;
      return [waiting];
    }
    const watchStart = watchStarts.get(wait.taskId);
    if (watchStart === undefined) return [wait];
    if (wait.toldAt !== undefined) {
      return Date.parse(watchStart) > Date.parse(wait.toldAt)
        ? [{ taskId: wait.taskId, since: watchStart, moved: (wait.moved ?? 0) + 1 }]
        : [wait];
    }
    // Each run is news or a visit, so a watch's wait counts from the last one.
    const lastRun = shell.latestRunCompletedAt;
    return lastRun != null && DateTime.toEpochMillis(lastRun) > Date.parse(wait.since)
      ? [{ ...wait, since: DateTime.formatIso(lastRun) }]
      : [wait];
  });
  const known = new Set(kept.map((wait) => wait.taskId));
  return [
    ...kept,
    ...tasks.flatMap((task) =>
      known.has(task.taskId) ? [] : [{ taskId: task.taskId, since: DateTime.formatIso(now) }],
    ),
  ];
}

interface DueWait {
  readonly wait: OrchestrationV2ThreadWait;
  readonly task: Task | undefined;
  readonly name: string;
  readonly ranMs: number;
  readonly output: string;
}

function wakeSection({ wait, task, name, ranMs, output }: DueWait): string {
  if (task !== undefined && isPullRequestWatchTask(task)) {
    return `- ${name}: no news for ${duration(ranMs)}. The watch stays on. Check whether a review or merge needs a nudge.`;
  }
  if (task?.kind === "subagent") {
    return `- Helper "${name}" is still working after ${duration(ranMs)}. It was not stopped. Check on it, then message it, stop it or leave it.`;
  }
  const tail = outputTail(output).trimEnd();
  return [
    `- "${name}" (task ${wait.taskId}) is still running after ${duration(ranMs)}. It was not stopped.`,
    ...(tail === ""
      ? ["  It has printed nothing."]
      : ["  Last output:", ...tail.split("\n").map((line) => `  > ${line}`)]),
  ].join("\n");
}

function wakeText(due: ReadonlyArray<DueWait>): string {
  const jobs = due.some(
    ({ task }) => task === undefined || (task.kind !== "subagent" && !isPullRequestWatchTask(task)),
  );
  return [
    "A wait passed its end time:",
    ...due.map(wakeSection),
    ...(jobs
      ? [
          "If a task is stuck, stop it. If it needs longer, call `t3_background_wait` with a new `endsInMinutes`.",
        ]
      : []),
    "You will not be woken about this end time again. If you wait for someone's answer, say so in your reply.",
  ].join("\n");
}

function wakeNotification(due: ReadonlyArray<DueWait>): OrchestrationV2Notification {
  const [first] = due;
  const commands = due.every(({ task }) => task === undefined || task.kind === "command");
  return {
    source: commands ? { kind: "command", commandCount: due.length } : { kind: "background_task" },
    outcome: "updated",
    summary:
      due.length === 1 && first !== undefined
        ? `Wait passed its end time: ${first.name}`
        : `${due.length} waits passed their end time`,
  };
}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const taskFiles = yield* TaskProcessFinder;

  const describe = Effect.fn("WaitEndReactor.describe")(function* (
    shell: OrchestrationV2ThreadShell,
    due: ReadonlyArray<{
      readonly wait: OrchestrationV2ThreadWait;
      readonly task: Task | undefined;
    }>,
    now: DateTime.Utc,
  ) {
    const { turnItems, providerThreads } = yield* projections.getThreadRecords(
      shell.id,
      ["turnItems", "providerThreads"],
      { turnItemTypes: ["command_execution", "dynamic_tool", "subagent"] },
    );
    return yield* Effect.forEach(due, ({ wait, task }) =>
      Effect.gen(function* () {
        const ids = new Set<string | undefined | null>([
          wait.taskId,
          task?.itemId,
          task?.nativeItemId,
        ]);
        const item: OrchestrationV2TurnItem | undefined =
          turnItems.findLast(
            (candidate) => ids.has(candidate.id) || ids.has(candidate.nativeItemRef?.nativeId),
          ) ??
          // A held turn's tool calls carry no task id.
          (wait.holdsTurn === true
            ? turnItems.findLast(
                (candidate) =>
                  candidate.type === "command_execution" && candidate.status === "running",
              )
            : undefined);
        let output = "";
        for (const { nativeThreadRef, pendingBackgroundTasks } of providerThreads) {
          const session = nativeThreadRef?.nativeId;
          if (session == null || taskFiles.outputPath === undefined) continue;
          if (!pendingBackgroundTasks?.some(({ taskId }) => taskId === wait.taskId)) continue;
          const path = yield* taskFiles.outputPath(session, wait.taskId);
          if (path !== undefined) output = yield* taskFiles.readOutputTail(path);
        }
        if (output === "" && item?.type === "command_execution") output = item.output ?? "";
        const watch = task !== undefined && isPullRequestWatchTask(task);
        const startedMs =
          watch || item?.startedAt == null
            ? Date.parse(wait.since)
            : Math.min(DateTime.toEpochMillis(item.startedAt), Date.parse(wait.since));
        const name =
          task?.description ??
          item?.title ??
          (item?.type === "command_execution" ? item.input : undefined) ??
          wait.taskId;
        return {
          wait,
          task,
          name: name.replace(/\s+/g, " ").slice(0, NAME_MAX).trim() || wait.taskId,
          ranMs: DateTime.toEpochMillis(now) - startedMs,
          output,
        } satisfies DueWait;
      }),
    );
  });

  const sync = Effect.fn("WaitEndReactor.sync")(function* (
    threadId: ThreadId,
    before: ReadonlyArray<OrchestrationV2ThreadWait>,
    waits: ReadonlyArray<OrchestrationV2ThreadWait>,
    now: DateTime.Utc,
    due: ReadonlyArray<DueWait>,
  ) {
    if (due.length === 0 && Equal.equals(before, waits)) return;
    const id = `wait-end:${threadId}:${DateTime.toEpochMillis(now)}`;
    yield* engine.dispatch({
      type: "thread.waits.sync",
      commandId: CommandId.make(`server:${id}`),
      threadId,
      before,
      waits,
      ...(due.length === 0
        ? {}
        : {
            wake: {
              messageId: MessageId.make(`message:${id}`),
              text: wakeText(due),
              notification: wakeNotification(due),
            },
          }),
    });
  });

  const tell = (
    waits: ReadonlyArray<OrchestrationV2ThreadWait>,
    due: ReadonlyArray<DueWait>,
    now: DateTime.Utc,
  ) => {
    const names = new Map(due.map(({ wait, name }) => [wait.taskId, name]));
    return waits.map((wait) => {
      const name = names.get(wait.taskId);
      return name === undefined ? wait : { ...wait, name, toldAt: DateTime.formatIso(now) };
    });
  };

  // The held turn is what waits, so it has to end before a message can reach the agent.
  const endHeldTurn = Effect.fn("WaitEndReactor.endHeldTurn")(function* (
    shell: OrchestrationV2ThreadShell,
    before: ReadonlyArray<OrchestrationV2ThreadWait>,
    now: DateTime.Utc,
  ) {
    const due = before.flatMap((wait) =>
      wait.holdsTurn === true &&
      wait.released !== true &&
      wait.toldAt === undefined &&
      endOf(wait, undefined) <= DateTime.toEpochMillis(now)
        ? [{ wait, task: undefined }]
        : [],
    );
    if (due.length === 0) return;
    const described = yield* describe(shell, due, now);
    yield* sync(shell.id, before, tell(before, described, now), now, described);
    yield* threads.awaitBackgroundTasks({
      threadId: shell.id,
      taskIds: due.map(({ wait }) => wait.taskId),
      awaited: false,
    });
  });

  const sweepThread = Effect.fn("WaitEndReactor.sweepThread")(function* (threadId: ThreadId) {
    const shell = yield* projections.getThreadShell(threadId);
    const thread = yield* projections.findThread(threadId);
    if (
      shell === null ||
      thread === null ||
      thread.handoff?.state === "departing" ||
      thread.handoff?.state === "departed"
    ) {
      return;
    }
    const before = thread.waits ?? [];
    const now = yield* DateTime.now;
    if (!isIdle(shell)) return yield* endHeldTurn(shell, before, now);
    const tasks = (shell.pendingBackgroundTasks ?? []).filter(isWait);
    const waits = currentWaits(before, tasks, shell, now);
    const due = tasks.flatMap((task) => {
      const wait = waits.find(({ taskId }) => taskId === task.taskId);
      return wait !== undefined &&
        wait.toldAt === undefined &&
        endOf(wait, task) <= DateTime.toEpochMillis(now)
        ? [{ wait, task }]
        : [];
    });
    const described = due.length === 0 ? [] : yield* describe(shell, due, now);
    yield* sync(threadId, before, tell(waits, described, now), now, described);
  });

  const sweep = projections.getWaitingThreadIds().pipe(
    Effect.flatMap((threadIds) =>
      Effect.forEach(
        threadIds,
        (threadId) =>
          sweepThread(threadId).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not check a thread's wait end times", { threadId, cause }),
            ),
          ),
        { discard: true },
      ),
    ),
    Effect.catchCause((cause) => Effect.logWarning("Wait end time sweep failed", { cause })),
    Effect.withSpan("WaitEndReactor.sweep"),
  );

  return WaitEndReactor.of({
    sweep,
    start: Effect.fn("WaitEndReactor.start")(function* () {
      yield* forkParked(sweep.pipe(Effect.repeat(Schedule.spaced(SWEEP_INTERVAL)), Effect.asVoid));
    }),
  });
});

export const layer = Layer.effect(WaitEndReactor, make);
