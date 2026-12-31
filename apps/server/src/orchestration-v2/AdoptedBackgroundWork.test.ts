import { assert, it } from "@effect/vitest";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  RUN_STOPPED_BY_USER_REASON,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
import * as PersistedQueue from "effect/persistence/PersistedQueue";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderProcesses from "../process/providerProcesses.ts";
import type * as TaskProcesses from "../process/taskProcesses.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AdoptedBackgroundWork from "./AdoptedBackgroundWork.ts";
import * as ClaudeAdapter from "./Adapters/ClaudeAdapter.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";

const threadId = ThreadId.make("thread:adopted");
const providerThreadId = ProviderThreadId.make("provider-thread:adopted");
const sessionId = ProviderSessionId.make("session:adopted");
const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const runId = RunId.make("run:adopted");
const shellItemId = TurnItemId.make("item:shell");
const scopeUnit = "t3code-claude-aaaa1111.scope";
const outputPath = "/tmp/claude-1000/project/claude-session/tasks/bg-shell.output";
const now = DateTime.makeUnsafe("2026-12-12T12:00:00.000Z");

const otherTask = { taskId: "bg-dev", kind: "command" as const, description: "vp run dev" };
const shellTask = { taskId: "bg-shell", kind: "command" as const, description: "npm test" };

const shellProcess = {
  pid: 4100,
  startTime: "777",
  sessionId: "claude-session",
  taskId: "bg-shell",
  outputPath,
  scopeUnit,
};
const adoptedShell: AdoptedBackgroundWork.AdoptedTask = {
  threadId,
  providerThreadId,
  taskId: "bg-shell",
  kind: "command",
  description: "npm test",
  awaited: true,
  startedAt: now,
  itemIds: [shellItemId],
  outputPath,
  processes: [shellProcess],
};

const outputLines = Array.from({ length: 45 }, (_, index) => `line ${index + 1}`);

function records(
  input: {
    readonly thread?: Record<string, unknown>;
    readonly sessionStatus?: string;
    readonly stoppedAt?: DateTime.Utc;
  } = {},
) {
  return {
    thread: {
      id: threadId,
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      lineage: { parentThreadId: null, relationshipToParent: null },
      creationSource: "user",
      ...input.thread,
    },
    providerThreads: [
      {
        id: providerThreadId,
        driver,
        providerInstanceId: instanceId,
        providerSessionId: sessionId,
        status: "idle",
        pendingBackgroundTasks: [otherTask, shellTask],
      },
    ],
    providerSessions: [
      {
        id: sessionId,
        driver,
        providerInstanceId: instanceId,
        status: input.sessionStatus ?? "stopped",
      },
    ],
    turnItems: [
      {
        id: shellItemId,
        threadId,
        runId,
        nodeId: null,
        type: "command_execution",
        status: "running",
        input: "npm test",
      },
      {
        id: TurnItemId.make("item:unrelated"),
        threadId,
        runId,
        nodeId: null,
        type: "command_execution",
        status: "running",
        input: "vp run dev",
      },
      ...(input.stoppedAt === undefined
        ? []
        : [
            {
              type: "run_interrupt_request",
              message: RUN_STOPPED_BY_USER_REASON,
              startedAt: input.stoppedAt,
            },
          ]),
    ],
  } as unknown as OrchestrationV2ThreadProjection;
}

const startWatcher = (
  initialProjection: OrchestrationV2ThreadProjection,
  durable?: {
    readonly wakes: Effect.Success<ReturnType<typeof AdoptedBackgroundWork.makeWakeQueue>>;
    readonly sql: SqlClient.SqlClient;
  },
  lifecycleEvent?: "thread.archived" | "thread.settled" | "thread.deleted",
) =>
  Effect.gen(function* () {
    let providerThreads = initialProjection.providerThreads;
    let turnItems = initialProjection.turnItems;
    const memory =
      durable?.wakes ??
      (yield* AdoptedBackgroundWork.makeWakeQueue().pipe(
        Effect.provide(PersistedQueue.layer.pipe(Layer.provide(PersistedQueue.layerStoreMemory))),
      ));
    const alive = new Map<number, boolean>();
    const aliveChecks: number[] = [];
    const offers: Array<Parameters<typeof memory.queue.offer>[0]> = [];
    const commits: Array<Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0]> = [];
    const stoppedScopes: string[] = [];
    const log: string[] = [];
    // A task's exit ends with its wake and then the scope check, so tests await these.
    const wakes = yield* Queue.unbounded<string>();
    const stops = yield* Queue.unbounded<string>();
    const watcher = yield* AdoptedBackgroundWork.make.pipe(
      Effect.provideService(AdoptedBackgroundWork.TaskProcessFinder, {
        find: Effect.die("the watcher never scans"),
        isAlive: ({ pid, startTime }) =>
          startTime === "777" && alive.has(pid)
            ? Effect.sync(() => {
                aliveChecks.push(pid);
                return alive.get(pid) === true;
              })
            : Effect.die(`isAlive asked about an unknown process ${pid}:${startTime}`),
        stopScope: (unit) =>
          Effect.sync(() => {
            stoppedScopes.push(unit);
            log.push(`stop:${unit}`);
          }).pipe(Effect.andThen(Queue.offer(stops, unit))),
        readOutputTail: (path) =>
          path === outputPath
            ? Effect.succeed(`${outputLines.join("\n")}\n`)
            : Effect.die(`read an unexpected output file ${path}`),
      }),
      Effect.provideService(AdoptedBackgroundWork.WakeQueue, {
        ...memory,
        queue: {
          ...memory.queue,
          offer: (wake, options) =>
            memory.queue.offer(wake, options).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  offers.push(wake);
                  log.push(`wake:${wake.messageId}`);
                }),
              ),
              Effect.tap(() => Queue.offer(wakes, String(wake.messageId))),
            ),
        },
      }),
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadRecords: (requestedThreadId) =>
              requestedThreadId === threadId
                ? Effect.sync(() => ({ ...initialProjection, providerThreads, turnItems }) as never)
                : Effect.die(`read an unexpected thread ${requestedThreadId}`),
            getTurnItem: ({ itemId }) =>
              Effect.sync(() => turnItems.find((item) => item.id === itemId) ?? null),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            latestSequence: () => Effect.succeed(0),
            stream: (filter) =>
              lifecycleEvent !== undefined &&
              (filter?.eventType === undefined || filter.eventType === lifecycleEvent)
                ? Stream.make({ event: { type: lifecycleEvent, threadId } } as never)
                : Stream.empty,
            withProviderBatch: (effect) =>
              durable === undefined
                ? effect
                : durable.sql
                    .withTransaction(effect)
                    .pipe(
                      Effect.mapError(
                        (cause) => new EventSink.EventSinkWriteError({ eventCount: 0, cause }),
                      ),
                    ),
            commitCommand: (commit) =>
              Effect.gen(function* () {
                commits.push(commit);
                for (const event of commit.events) {
                  if (event.type === "provider-thread.updated") {
                    providerThreads = [event.payload];
                    if (durable !== undefined)
                      yield* durable.sql`INSERT INTO settled_roster (task_id) VALUES (${adoptedShell.taskId})`.pipe(
                        Effect.orDie,
                      );
                  } else if (event.type === "turn-item.updated") {
                    turnItems = turnItems.map((item) =>
                      item.id === event.payload.id ? event.payload : item,
                    );
                  }
                }
                return { committed: true, cancelledEffectCount: 0 } as never;
              }),
          }),
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
        ),
      ),
    );
    return {
      watcher,
      alive,
      aliveChecks,
      offers,
      commits,
      stoppedScopes,
      log,
      wakes,
      stops,
      roster: () => providerThreads[0]?.pendingBackgroundTasks,
    };
  });

const wakeText = [
  `Background command "npm test" finished after a RuCode restart (exit code not recorded). Output: ${outputPath}`,
  ...outputLines.slice(5),
].join("\n");

it.effect("wakes the thread once and removes the roster entry when an adopted task exits", () =>
  Effect.gen(function* () {
    const { watcher, alive, offers, commits, stoppedScopes, stops } =
      yield* startWatcher(records());
    alive.set(4100, true);
    yield* watcher.adopt([adoptedShell]);
    yield* TestClock.adjust("2 seconds");
    assert.lengthOf(offers, 0);
    assert.lengthOf(commits, 0);

    alive.set(4100, false);
    yield* TestClock.adjust("2 seconds");
    yield* Queue.take(stops);
    assert.lengthOf(offers, 1);
    const offer = offers[0]!;
    assert.equal(offer.threadId, threadId);
    assert.equal(offer.providerThreadId, providerThreadId);
    assert.equal(
      offer.messageId,
      "message:adopted-background-finished:provider-thread:adopted:bg-shell",
    );
    assert.equal(offer.notification?.detail, wakeText);
    assert.equal(offer.notification?.source.kind, "command");

    assert.lengthOf(commits, 1);
    const events = commits[0]!.events;
    assert.deepEqual(
      events.flatMap((event) =>
        event.type === "provider-thread.updated" ? [event.payload.pendingBackgroundTasks] : [],
      ),
      [[otherTask]],
    );
    assert.deepEqual(
      events.flatMap((event) =>
        event.type === "turn-item.updated" ? [[event.payload.id, event.payload.status]] : [],
      ),
      [[shellItemId, "completed"]],
    );
    assert.deepEqual(stoppedScopes, [scopeUnit]);

    yield* TestClock.adjust("2 seconds");
    assert.lengthOf(offers, 1);
    assert.lengthOf(commits, 1);
  }),
);

it.effect("sends nothing new on later ticks after an adopted task's exit", () =>
  Effect.gen(function* () {
    const { watcher, alive, offers, commits, stoppedScopes, stops } =
      yield* startWatcher(records());
    alive.set(4100, false);
    yield* watcher.adopt([adoptedShell]);
    yield* Queue.take(stops);
    assert.lengthOf(offers, 1);
    yield* TestClock.adjust("2 seconds");
    yield* TestClock.adjust("2 seconds");
    assert.lengthOf(offers, 1);
    assert.lengthOf(commits, 1);
    assert.deepEqual(stoppedScopes, [scopeUnit]);
  }),
);

it.effect("does not watch the same task twice when it is adopted again", () =>
  Effect.gen(function* () {
    const { watcher, alive, aliveChecks, offers, stops } = yield* startWatcher(records());
    alive.set(4100, true);
    yield* watcher.adopt([adoptedShell, adoptedShell]);
    yield* watcher.adopt([adoptedShell]);
    // Each watch checks its process once as it starts.
    assert.deepEqual(aliveChecks, [4100]);
    alive.set(4100, false);
    yield* TestClock.adjust("2 seconds");
    yield* Queue.take(stops);
    assert.lengthOf(offers, 1);
  }),
);

it.effect("spares a task a restart picked up once the chat starts over", () =>
  Effect.gen(function* () {
    const { watcher, alive, stoppedScopes } = yield* startWatcher(records());
    alive.set(4100, true);
    yield* watcher.adopt([adoptedShell]);
    yield* watcher.adopt([{ ...adoptedShell, startOver: true }]);
    yield* watcher.cancel(threadId, { keepStartOver: true });
    assert.deepEqual(stoppedScopes, []);
  }),
);

it.effect.each([
  ["archived", { archivedAt: now }],
  ["settled by the user", { settledOverride: "settled" }],
  ["settled", { settledAt: now }],
  ["handed off", { handoff: { state: "departed" } }],
  ["handing off", { handoff: { state: "departing" } }],
  [
    "a native subagent thread",
    {
      lineage: { parentThreadId: ThreadId.make("thread:parent"), relationshipToParent: "subagent" },
      creationSource: "provider",
    },
  ],
] as const)(
  "sends no wake to a %s thread but still removes the roster entry and stops the scope",
  ([_name, thread]) =>
    Effect.gen(function* () {
      const { watcher, alive, offers, commits, stoppedScopes, stops } = yield* startWatcher(
        records({ thread }),
      );
      alive.set(4100, false);
      yield* watcher.adopt([adoptedShell]);
      yield* Queue.take(stops);
      assert.lengthOf(offers, 0);
      assert.deepEqual(
        commits.flatMap((commit) =>
          commit.events.flatMap((event) =>
            event.type === "provider-thread.updated" ? [event.payload.pendingBackgroundTasks] : [],
          ),
        ),
        [[otherTask]],
      );
      assert.deepEqual(stoppedScopes, [scopeUnit]);
    }),
);

it.effect("leaves a live session's roster to its adapter but still wakes the thread", () =>
  Effect.gen(function* () {
    const { watcher, alive, offers, commits, stops } = yield* startWatcher(
      records({ sessionStatus: "ready" }),
    );
    alive.set(4100, false);
    yield* watcher.adopt([adoptedShell]);
    yield* Queue.take(stops);
    assert.deepEqual(
      commits[0]?.events.map((event) => event.type),
      ["turn-item.updated"],
    );
    assert.lengthOf(offers, 1);
  }),
);

it.effect("stops a kept scope only after its last adopted task exits", () =>
  Effect.gen(function* () {
    const { watcher, alive, log, wakes, stops } = yield* startWatcher(records());
    const sibling: AdoptedBackgroundWork.AdoptedTask = {
      ...adoptedShell,
      taskId: "bg-dev",
      description: "vp run dev",
      itemIds: [],
      processes: [{ ...shellProcess, pid: 4101, taskId: "bg-dev" }],
    };
    alive.set(4100, true);
    alive.set(4101, true);
    yield* watcher.adopt([adoptedShell, sibling]);
    alive.set(4100, false);
    yield* TestClock.adjust("2 seconds");
    yield* Queue.take(wakes);
    alive.set(4101, false);
    yield* TestClock.adjust("2 seconds");
    yield* Queue.take(stops);
    assert.deepEqual(log, [
      "wake:message:adopted-background-finished:provider-thread:adopted:bg-shell",
      "wake:message:adopted-background-finished:provider-thread:adopted:bg-dev",
      `stop:${scopeUnit}`,
    ]);
  }),
);

it("bounds the wake's output to the last 40 lines and 8,000 characters", () => {
  assert.equal(
    AdoptedBackgroundWork.outputTail(`${outputLines.join("\n")}\n`),
    outputLines.slice(5).join("\n"),
  );
  assert.equal(AdoptedBackgroundWork.outputTail(""), "");
  const long = `${"a".repeat(2_000)}${"b".repeat(8_000)}`;
  assert.equal(AdoptedBackgroundWork.outputTail(long), "b".repeat(8_000));
  // An emoji straddling the cut would leave half a surrogate pair at the start.
  const straddling = `${"a".repeat(10)}😀${"b".repeat(7_999)}`;
  assert.equal(AdoptedBackgroundWork.outputTail(straddling), "b".repeat(7_999));
  assert.equal(
    AdoptedBackgroundWork.adoptedTaskWakeText(
      { taskId: "bg-quiet", description: undefined, outputPath },
      "",
    ),
    `Background command "bg-quiet" finished after a RuCode restart (exit code not recorded). Output: ${outputPath}`,
  );
});

it.effect("waits for every process writing an adopted task's output", () =>
  Effect.gen(function* () {
    const { watcher, alive, commits, stoppedScopes, stops } = yield* startWatcher(records());
    alive.set(4100, true);
    alive.set(4101, false);
    yield* watcher.adopt([
      { ...adoptedShell, processes: [shellProcess, { ...shellProcess, pid: 4101 }] },
    ]);
    yield* TestClock.adjust("2 seconds");
    assert.lengthOf(commits, 0);
    assert.isEmpty(stoppedScopes);
    alive.set(4100, false);
    yield* TestClock.adjust("2 seconds");
    yield* Queue.take(stops);
    assert.lengthOf(commits, 1);
  }),
);

it.effect("registers the whole batch before an exited task can stop its scope", () =>
  Effect.gen(function* () {
    const { watcher, alive, stoppedScopes, wakes, stops, roster } = yield* startWatcher(records());
    alive.set(4100, false);
    alive.set(4101, true);
    yield* watcher.adopt([
      adoptedShell,
      {
        ...adoptedShell,
        taskId: otherTask.taskId,
        itemIds: [],
        processes: [{ ...shellProcess, pid: 4101 }],
      },
    ]);
    yield* Queue.take(wakes);
    assert.isEmpty(stoppedScopes);
    assert.deepEqual(roster(), [otherTask]);
    alive.set(4101, false);
    yield* TestClock.adjust("2 seconds");
    yield* Queue.take(stops);
    assert.deepEqual(roster(), []);
  }),
);

it.effect("does not restore a finished roster entry when siblings exit together", () =>
  Effect.gen(function* () {
    const { watcher, alive, stops, roster } = yield* startWatcher(records());
    alive.set(4100, false);
    alive.set(4101, false);
    yield* watcher.adopt([
      adoptedShell,
      {
        ...adoptedShell,
        taskId: otherTask.taskId,
        itemIds: [],
        processes: [{ ...shellProcess, pid: 4101 }],
      },
    ]);
    yield* Queue.take(stops);
    assert.deepEqual(roster(), []);
  }),
);

it.effect("cancels adopted tasks even with a live replacement session", () =>
  Effect.gen(function* () {
    const { watcher, alive, offers, commits, stoppedScopes, roster } = yield* startWatcher(
      records({ sessionStatus: "ready" }),
    );
    alive.set(4100, true);
    yield* watcher.adopt([adoptedShell]);
    yield* watcher.cancel(threadId);
    assert.deepEqual(stoppedScopes, [scopeUnit]);
    assert.deepEqual(roster(), [otherTask]);
    assert.deepEqual(
      commits.flatMap((commit) =>
        commit.events.flatMap((event) =>
          event.type === "turn-item.updated" ? [event.payload.status] : [],
        ),
      ),
      ["cancelled"],
    );
    alive.set(4100, false);
    yield* TestClock.adjust("2 seconds");
    assert.isEmpty(offers);
  }),
);

it.effect("cancels a surviving task when a user Stop was committed before re-adoption", () =>
  Effect.gen(function* () {
    const startedAt = yield* DateTime.now;
    const stoppedAt = DateTime.add(startedAt, { seconds: 1 });
    yield* TestClock.adjust("2 seconds");
    const { watcher, alive, aliveChecks, offers, stoppedScopes, roster } = yield* startWatcher(
      records({ stoppedAt }),
    );
    const task = { ...adoptedShell, startedAt };
    alive.set(4100, true);
    yield* watcher.adopt([task]);
    assert.deepEqual(stoppedScopes, [scopeUnit]);
    assert.deepEqual(roster(), [otherTask]);
    assert.isUndefined(watcher.getTask(providerThreadId, task.taskId));
    assert.isEmpty(aliveChecks);
    assert.isEmpty(offers);
  }),
);

it.effect.each(["thread.archived", "thread.settled", "thread.deleted"] as const)(
  "cancels an adopted monitor on %s",
  (eventType) =>
    Effect.gen(function* () {
      const { watcher, alive, stoppedScopes, roster, offers } = yield* startWatcher(
        records(),
        undefined,
        eventType,
      );
      alive.set(4100, true);
      yield* watcher.adopt([{ ...adoptedShell, kind: "monitor" }]);
      const observer = yield* watcher.observeStops;
      assert(observer !== undefined);
      yield* Fiber.join(observer);
      assert.deepEqual(stoppedScopes, [scopeUnit]);
      assert.deepEqual(roster(), [otherTask]);
      assert.isEmpty(offers);
    }),
);

it.effect("refuses a wake when a user Stop reached the thread after adoption", () =>
  Effect.gen(function* () {
    const watchedSince = yield* DateTime.now;
    const after = DateTime.add(watchedSince, { seconds: 1 });
    const before = DateTime.subtract(watchedSince, { seconds: 1 });
    const stoppedAfter = records({ stoppedAt: after });
    const stoppedBefore = records({ stoppedAt: before });
    assert.isFalse(
      AdoptedBackgroundWork.threadAcceptsWake(
        stoppedAfter.thread,
        stoppedAfter.turnItems,
        watchedSince,
      ),
    );
    assert.isTrue(
      AdoptedBackgroundWork.threadAcceptsWake(
        stoppedBefore.thread,
        stoppedBefore.turnItems,
        watchedSince,
      ),
    );
  }),
);

it.live("recovers a persisted wake after settlement when the dispatch worker never ran", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE settled_roster (task_id TEXT NOT NULL)`;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(Layer.fresh(AdoptedBackgroundWork.layerWakeQueue));
        const wakes = (yield* AdoptedBackgroundWork.WakeQueue.pipe(
          Effect.provideContext(context),
        ))!;
        const { watcher, alive, stops } = yield* startWatcher(records(), { wakes, sql });
        alive.set(4100, false);
        yield* watcher.adopt([adoptedShell]);
        yield* Queue.take(stops);
      }),
    );
    assert.deepEqual(yield* sql`SELECT task_id FROM settled_roster`, [
      { task_id: adoptedShell.taskId },
    ]);
    const context = yield* Layer.build(Layer.fresh(AdoptedBackgroundWork.layerWakeQueue));
    const wakes = (yield* AdoptedBackgroundWork.WakeQueue.pipe(Effect.provideContext(context)))!;
    const wake = yield* wakes.queue.take(Effect.succeed);
    assert.equal(wake.notification.detail, wakeText);
    assert.equal(wake.threadId, threadId);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("dispatches a recovered shell wake after the native subagent continuation", () =>
  Effect.gen(function* () {
    const continuation = Deferred.makeUnsafe<void>();
    const waiting = Deferred.makeUnsafe<string>();
    const effectId = `effect:restart-continuation:${runId}`;
    const wakes = yield* AdoptedBackgroundWork.makeWakeQueue((id: string) =>
      Deferred.succeed(waiting, id).pipe(Effect.andThen(Deferred.await(continuation))),
    ).pipe(
      Effect.provide(PersistedQueue.layer.pipe(Layer.provide(PersistedQueue.layerStoreMemory))),
    );
    const wake = {
      threadId,
      providerThreadId,
      messageId: MessageId.make("message:adopted-background-finished:test"),
      watchedSince: now,
      notification: {
        source: { kind: "background_task" as const },
        outcome: "updated" as const,
        summary: "Finished",
      },
      afterRestartContinuation: effectId,
    };
    yield* wakes.queue.offer(wake);
    const taken = yield* wakes.queue.take(Effect.succeed).pipe(Effect.forkScoped);
    const first = yield* Effect.raceFirst(
      Deferred.await(waiting),
      Fiber.join(taken).pipe(Effect.as("wake dispatched")),
    );
    assert.equal(first, effectId);
    yield* Deferred.succeed(continuation, undefined);
    assert.equal((yield* Fiber.join(taken)).messageId, wake.messageId);
  }),
);

const adapterTestLayer = Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const defaultClaudeSettings = Schema.decodeSync(ClaudeSettings)({});

const openClaude = Effect.fn("AdoptedBackgroundWorkTest.openClaude")(function* (input: {
  readonly processes: ReadonlyArray<typeof shellProcess>;
  readonly isAlive: (
    process: Pick<typeof shellProcess, "pid" | "startTime">,
  ) => Effect.Effect<boolean>;
  readonly canPreserveBackgroundTasks: boolean;
  readonly closes: boolean[];
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "rucode-adopted-claude-" });
  const projectDir = path.join(cwd, "projects", "-workspace");
  yield* fileSystem.makeDirectory(projectDir, { recursive: true });
  yield* fileSystem.writeFileString(
    path.join(projectDir, `${shellProcess.sessionId}.jsonl`),
    `{"type":"user","message":{"role":"user","content":"hello"},"sessionId":"${shellProcess.sessionId}"}\n`,
  );
  const messages = yield* Queue.unbounded<SDKMessage>();
  const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
    instanceId,
    settings: defaultClaudeSettings,
    environment: { CLAUDE_CONFIG_DIR: cwd },
    attachmentsDir: cwd,
    fileSystem,
    path,
    random: yield* SecureRandom.SecureRandom,
    idAllocator: yield* IdAllocator.IdAllocatorV2,
    taskProcesses: { find: Effect.succeed(input.processes), isAlive: input.isAlive },
    queryRunner: {
      allocateSessionId: Effect.succeed(shellProcess.sessionId),
      forkSession: () => Effect.die("unexpected fork"),
      subagentLaunchToolUseId: () => Effect.succeed(null),
      subagentModel: () => Effect.succeed(null),
      assertComplete: Effect.void,
      open: () =>
        Effect.succeed({
          messages: Stream.fromQueue(messages),
          offer: () => Effect.void,
          setModel: () => Effect.void,
          setPermissionMode: () => Effect.void,
          applyFlagSettings: () => Effect.void,
          renameSession: () => Effect.void,
          stopTask: () => Effect.void,
          backgroundTasks: () => Effect.succeed(false),
          mcpServerStatus: Effect.succeed([]),
          readMcpResource: () => Effect.die("unexpected MCP resource"),
          mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
          mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected OAuth callback"),
          reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
          callMcpTool: () => Effect.die("unexpected MCP tool"),
          listPermissionRules: Effect.succeed([]),
          interrupt: Effect.void,
          hasListeningServer: Effect.succeed(false),
          canPreserveBackgroundTasks: Effect.succeed(input.canPreserveBackgroundTasks),
          close: Effect.gen(function* () {
            input.closes.push(yield* ClaudeAdapter.KeepClaudeBackgroundTasks);
            yield* Queue.shutdown(messages);
          }),
        }),
    },
  });
  const modelSelection = { instanceId, model: "claude-sonnet-4-6" };
  const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd,
  });
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: sessionId,
    modelSelection,
    runtimePolicy,
  });
  const created = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const providerThread = yield* runtime.resumeThread({
    providerThread: { ...created, pendingBackgroundTasks: [shellTask] },
  });
  const start = runtime.startTurn({
    appThread: {
      ...records().thread,
      title: "Restart recovery",
      projectId: ProjectId.make("adopted-project"),
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThread.id,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      lastVisitedAt: null,
    },
    threadId,
    runId,
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: RunAttemptId.make("attempt:adopted"),
    rootNodeId: NodeId.make("node:adopted"),
    providerThread,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make("message:adopted"),
      text: "Continue.",
      attachments: [],
    },
    modelSelection,
    runtimePolicy,
  });
  return { runtime, providerThread, start };
});

it.effect("Claude retains an adopted roster task while any of its processes lives", () =>
  Effect.gen(function* () {
    const { runtime, providerThread } = yield* openClaude({
      processes: [shellProcess, { ...shellProcess, pid: 4101 }],
      isAlive: ({ pid }) => Effect.succeed(pid === shellProcess.pid),
      canPreserveBackgroundTasks: true,
      closes: [],
    });
    assert.deepEqual(
      yield* runtime.awaitBackgroundTasks!({
        providerThread,
        taskIds: [shellTask.taskId],
        awaited: true,
      }),
      { matched: [shellTask.taskId] },
    );
  }).pipe(Effect.provide(adapterTestLayer)),
);

it.effect("Claude Stop cancels adoption even when its replacement CLI has no active turn", () =>
  Effect.gen(function* () {
    const { watcher, alive, stoppedScopes } = yield* startWatcher(records());
    alive.set(shellProcess.pid, true);
    yield* watcher.adopt([adoptedShell]);
    const { runtime, providerThread } = yield* openClaude({
      processes: [shellProcess],
      isAlive: () => Effect.succeed(true),
      canPreserveBackgroundTasks: true,
      closes: [],
    }).pipe(Effect.provideService(AdoptedBackgroundWork.TaskLifecycle, watcher));
    yield* runtime.interruptTurn({
      providerThread,
      providerTurnId: ProviderTurnId.make("turn:already-settled"),
      requestRuntimeRestart: true,
    });
    assert.deepEqual(stoppedScopes, [scopeUnit]);
    const { matched } = yield* runtime.awaitBackgroundTasks!({
      providerThread,
      taskIds: [shellTask.taskId],
      awaited: true,
    });
    assert.deepEqual(matched, []);
  }).pipe(Effect.provide(adapterTestLayer)),
);

it.effect.each([false, true])(
  "Claude checks adoption support before preserving jobs (supported %s)",
  (supported) =>
    Effect.gen(function* () {
      const closes: boolean[] = [];
      yield* Effect.scoped(
        Effect.gen(function* () {
          const { start } = yield* openClaude({
            processes: [shellProcess],
            isAlive: () => Effect.succeed(true),
            canPreserveBackgroundTasks: supported,
            closes,
          });
          yield* start;
          return "server_shutdown";
        }),
      );
      assert.deepEqual(closes, [supported]);
    }).pipe(Effect.provide(adapterTestLayer)),
);

const adoptionThreadId = ThreadId.make("thread_adoption");
const adoptionRunId = RunId.make("run_adoption");
const adoptionAttemptId = RunAttemptId.make("attempt_adoption");
const adoptionProviderThreadId = ProviderThreadId.make("provider_thread_adoption");
const adoptionSessionId = ProviderSessionId.make("provider_session_adoption");
const adoptionDriver = ProviderDriverKind.make("claudeAgent");
const adoptionInstanceId = ProviderInstanceId.make("claudeAgent");
const adoptionNativeSession = "claude-session-adoption";
const adoptionNow = DateTime.makeUnsafe("2026-12-12T12:00:00.000Z");
const keptScope = "t3code-claude-aaaa1111.scope";

const survivor = (
  taskId: string,
  extra: Partial<TaskProcesses.ClaudeTaskProcess> = {},
): TaskProcesses.ClaudeTaskProcess => ({
  pid: 4100,
  startTime: "777",
  sessionId: adoptionNativeSession,
  taskId,
  outputPath: `/tmp/claude-1000/project/${adoptionNativeSession}/tasks/${taskId}.output`,
  scopeUnit: keptScope,
  ...extra,
});

const recoveryShellTask = {
  taskId: "bg-shell",
  kind: "command" as const,
  description: "npm test",
  command: "npm test",
  nativeItemId: "toolu_shell",
  awaited: true as const,
};
const recoveryShellItemId = TurnItemId.make("turn_item_adoption_shell");

function shellItem(extra: Record<string, unknown> = {}) {
  return {
    id: recoveryShellItemId,
    threadId: adoptionThreadId,
    runId: adoptionRunId,
    nodeId: null,
    providerThreadId: adoptionProviderThreadId,
    nativeItemRef: { driver: adoptionDriver, nativeId: "toolu_shell" },
    type: "command_execution",
    status: "running",
    input: "npm test",
    title: null,
    ordinal: 1,
    ...extra,
  };
}

function adoptionProjection(input: {
  readonly runStatus: "running" | "waiting" | "completed";
  readonly roster: ReadonlyArray<Record<string, unknown>>;
  readonly turnItems: ReadonlyArray<Record<string, unknown>>;
  readonly thread?: Record<string, unknown>;
}) {
  return {
    thread: {
      id: adoptionThreadId,
      projectId: ProjectId.make("adoption-project"),
      providerInstanceId: adoptionInstanceId,
      archivedAt: null,
      deletedAt: null,
      settledAt: null,
      settledOverride: null,
      lineage: { parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      activeProviderThreadId: adoptionProviderThreadId,
      ...input.thread,
    },
    runs: [
      {
        id: adoptionRunId,
        ordinal: 1,
        providerInstanceId: adoptionInstanceId,
        modelSelection: { instanceId: adoptionInstanceId, model: "claude-haiku-5-5" },
        providerThreadId: adoptionProviderThreadId,
        activeAttemptId: adoptionAttemptId,
        rootNodeId: null,
        status: input.runStatus,
        requestedAt: adoptionNow,
        completedAt: input.runStatus === "running" ? null : adoptionNow,
      },
    ],
    providerThreads: [
      {
        id: adoptionProviderThreadId,
        appThreadId: adoptionThreadId,
        ownerNodeId: null,
        driver: adoptionDriver,
        providerInstanceId: adoptionInstanceId,
        providerSessionId: adoptionSessionId,
        nativeThreadRef: {
          driver: adoptionDriver,
          nativeId: adoptionNativeSession,
          strength: "strong",
        },
        status: input.runStatus === "running" ? "active" : "idle",
        createdAt: adoptionNow,
        pendingBackgroundTasks: input.roster,
      },
    ],
    providerSessions: [
      {
        id: adoptionSessionId,
        driver: adoptionDriver,
        providerInstanceId: adoptionInstanceId,
        status: "ready",
      },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("provider_turn_adoption"),
        providerThreadId: adoptionProviderThreadId,
        runAttemptId: adoptionAttemptId,
        status: input.runStatus === "running" ? "running" : "completed",
      },
    ],
    runtimeRequests: [],
    attempts: [],
    nodes: [],
    subagents: [],
    messages: [],
    turnItems: input.turnItems,
  } as unknown as OrchestrationV2ThreadProjection;
}

const recoverWithSurvivors = (input: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly survivors: ReadonlyArray<TaskProcesses.ClaudeTaskProcess>;
  readonly trigger?: "startup" | "shutdown";
  readonly replayableCheckpoint?: boolean;
  readonly completedOutput?: AdoptedBackgroundWork.TaskProcessFinderShape["completedOutput"];
  readonly hasOtherLiveOwner?: boolean;
  readonly waitForSettlement?: boolean;
  readonly alive?: (pid: number) => boolean;
}) =>
  Effect.gen(function* () {
    let committed: Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0] | undefined;
    const stoppedScopes: string[] = [];
    const settlement =
      yield* Deferred.make<Parameters<EventSink.EventSinkV2["Service"]["commitCommand"]>[0]>();
    let scans = 0;
    const checkedPids: number[] = [];
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(
      Effect.provideService(ProviderProcesses.ProviderProcesses, {
        hasOtherLiveOwner: input.hasOtherLiveOwner ?? false,
      }),
      Effect.provideService(AdoptedBackgroundWork.TaskProcessFinder, {
        find: Effect.sync(() => {
          scans++;
          return input.survivors;
        }),
        ...(input.completedOutput === undefined ? {} : { completedOutput: input.completedOutput }),
        isAlive: ({ pid }) =>
          Effect.sync(() => {
            checkedPids.push(pid);
            return input.alive?.(pid) ?? true;
          }),
        stopScope: (unit) => Effect.sync(() => void stoppedScopes.push(unit)),
        readOutputTail: () => Effect.succeed(""),
      }),
      Effect.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([adoptionThreadId]),
            endDeletedThreadProviderWork: Effect.void,
            getRuntimeRecoveryProjection: () => Effect.succeed(input.projection),
            getTurnItem: ({ itemId }) =>
              Effect.succeed(input.projection.turnItems.find((item) => item.id === itemId) ?? null),
            getThreadRecords: () =>
              Effect.succeed({
                ...input.projection,
                providerSessions: input.projection.providerSessions.map((session) => ({
                  ...session,
                  status: "stopped",
                })),
              } as never),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            withProviderBatch: (effect) => effect,
            commitCommand: (commit) =>
              (commit.commandType === "provider-runtime.reconcile"
                ? Effect.sync(() => {
                    committed = commit;
                  })
                : Deferred.succeed(settlement, commit)
              ).pipe(Effect.as({ committed: true, cancelledEffectCount: 0 } as never)),
          }),
          IdAllocator.layer.pipe(Layer.provide(NodeCrypto.layerSecureRandom)),
          Layer.mock(EffectWorker.OrchestrationEffectWorkerV2)({}),
          Layer.mock(EffectOutbox.EffectOutboxV2)({
            get: () => Effect.succeedNone,
            listByCommandId: (commandId) =>
              Effect.succeed(
                input.replayableCheckpoint === true &&
                  commandId === `command:effect:checkpoint.capture:${adoptionRunId}`
                  ? ([
                      {
                        status: "pending",
                        request: { type: "checkpoint.capture", runId: adoptionRunId },
                      },
                    ] as never)
                  : [],
              ),
            cancelUnsettled: () => Effect.succeed([]),
            reconcileAfterProcessLoss: Effect.succeed({ requeued: 0, cancelled: 0 }),
          }),
        ),
      ),
    );
    yield* recovery.reconcile(input.trigger ?? "startup");
    const completion =
      input.waitForSettlement === true ? yield* Deferred.await(settlement) : undefined;
    const events = committed?.events ?? [];
    return {
      events,
      completion,
      scans,
      checkedPids,
      effects: committed?.effects ?? [],
      stoppedScopes,
      roster: events.flatMap((event) =>
        event.type === "provider-thread.updated" ? [event.payload.pendingBackgroundTasks] : [],
      ),
      cancelledItemIds: events.flatMap((event) =>
        event.type === "turn-item.updated" && event.payload.status === "cancelled"
          ? [event.payload.id]
          : [],
      ),
      cancelledWork: events.flatMap((event) =>
        event.type === "run.background-work-cancelled"
          ? event.payload.restartCancelledBackgroundWork
          : [],
      ),
      runUpdates: events.flatMap((event) =>
        event.type === "run.updated" ? [event.payload.status] : [],
      ),
    };
  });

it.effect(
  "keeps a surviving roster shell pending and running, and cancels and notes work that did not survive",
  () =>
    Effect.gen(function* () {
      const monitorTask = {
        taskId: "bg-monitor",
        kind: "monitor" as const,
        description: "Watch deploy",
        nativeItemId: "toolu_monitor",
      };
      const monitorItemId = TurnItemId.make("turn_item_adoption_monitor");
      const projection = adoptionProjection({
        runStatus: "completed",
        roster: [recoveryShellTask, monitorTask],
        turnItems: [
          shellItem(),
          shellItem({
            id: monitorItemId,
            nativeItemRef: { driver: adoptionDriver, nativeId: "toolu_monitor" },
            input: "tail -f deploy.log",
            monitor: true,
            ordinal: 2,
          }),
        ],
      });
      const result = yield* recoverWithSurvivors({
        projection,
        survivors: [
          survivor("bg-shell"),
          // Same task id, another Claude session: not this thread's monitor.
          survivor("bg-monitor", {
            pid: 4200,
            sessionId: "claude-session-other",
            scopeUnit: "t3code-claude-bbbb2222.scope",
          }),
        ],
      });
      assert.deepEqual(result.roster, [[recoveryShellTask]]);
      assert.deepEqual(result.cancelledItemIds, [monitorItemId]);
      assert.deepEqual(
        result.cancelledWork.map((work) => work.id),
        [monitorItemId],
      );
      assert.deepEqual(result.runUpdates, []);
      assert.deepEqual(result.stoppedScopes, ["t3code-claude-bbbb2222.scope"]);
    }),
);

it.effect.each([
  ["a subagent", { taskId: "bg-shell", kind: "subagent" as const, description: "Explore" }],
  ["a background task", { taskId: "bg-shell", kind: "background_task" as const }],
] as const)("does not adopt %s, whose work dies with the CLI", ([_name, task]) =>
  Effect.gen(function* () {
    const result = yield* recoverWithSurvivors({
      projection: adoptionProjection({ runStatus: "completed", roster: [task], turnItems: [] }),
      survivors: [survivor("bg-shell")],
    });
    assert.deepEqual(result.roster, [[]]);
    assert.deepEqual(
      result.cancelledWork.map((work) => work.id),
      ["bg-shell"],
    );
    assert.deepEqual(result.stoppedScopes, [keptScope]);
  }),
);

it.effect.each([
  ["archived", { archivedAt: adoptionNow }],
  ["deleted", { deletedAt: adoptionNow }],
] as const)("adopts nothing on a %s thread and stops its survivor's scope", ([_name, thread]) =>
  Effect.gen(function* () {
    const result = yield* recoverWithSurvivors({
      projection: adoptionProjection({
        runStatus: "completed",
        roster: [recoveryShellTask],
        turnItems: [shellItem()],
        thread,
      }),
      survivors: [survivor("bg-shell")],
    });
    assert.deepEqual(result.roster, [[]]);
    assert.deepEqual(result.cancelledItemIds, [recoveryShellItemId]);
    assert.deepEqual(result.stoppedScopes, [keptScope]);
  }),
);

it.effect.each(["completed", "waiting"] as const)(
  "keeps a %s run whose only awaited work survived waiting, with no continuation",
  (runStatus) =>
    Effect.gen(function* () {
      const projection = adoptionProjection({
        runStatus,
        roster: [recoveryShellTask],
        turnItems: [shellItem()],
      });
      const adopted = yield* recoverWithSurvivors({
        projection,
        survivors: [survivor("bg-shell")],
        replayableCheckpoint: true,
      });
      assert.deepEqual(adopted.runUpdates, []);
      assert.deepEqual(adopted.effects, []);
      assert.deepEqual(adopted.cancelledItemIds, []);
      assert.deepEqual(adopted.cancelledWork, []);

      // The same thread with nothing surviving is woken to restart the cancelled wait.
      const lost = yield* recoverWithSurvivors({
        projection,
        survivors: [],
        replayableCheckpoint: true,
      });
      assert.deepEqual(
        lost.effects.map((effect) => effect.request),
        [{ type: "provider-runtime.continue", sourceRunId: adoptionRunId, processLossCount: 1 }],
      );

      // Awaited work that did not survive still needs the continuation.
      const deadTask = { ...recoveryShellTask, taskId: "bg-dead", nativeItemId: "toolu_dead" };
      const partial = yield* recoverWithSurvivors({
        projection: adoptionProjection({
          runStatus,
          roster: [recoveryShellTask, deadTask],
          turnItems: [shellItem()],
        }),
        survivors: [survivor("bg-shell")],
        replayableCheckpoint: true,
      });
      assert.deepEqual(
        partial.effects.map((effect) => effect.request),
        [{ type: "provider-runtime.continue", sourceRunId: adoptionRunId, processLossCount: 1 }],
      );
      assert.deepEqual(partial.roster, [[recoveryShellTask]]);
    }),
);

it.effect("terminalizes an adopted wait without a replayable checkpoint", () =>
  Effect.gen(function* () {
    const result = yield* recoverWithSurvivors({
      projection: adoptionProjection({
        runStatus: "waiting",
        roster: [recoveryShellTask],
        turnItems: [shellItem()],
      }),
      survivors: [survivor(recoveryShellTask.taskId)],
    });
    assert.deepEqual(result.runUpdates, ["cancelled"]);
    assert.isEmpty(result.cancelledItemIds);
    assert.isEmpty(result.cancelledWork);
    assert.isEmpty(result.effects);
  }),
);

it.effect("keeps a finished shell recoverable through graceful shutdown", () =>
  Effect.gen(function* () {
    const path = survivor(recoveryShellTask.taskId).outputPath;
    const result = yield* recoverWithSurvivors({
      projection: adoptionProjection({
        runStatus: "completed",
        roster: [recoveryShellTask],
        turnItems: [shellItem()],
      }),
      survivors: [],
      completedOutput: () => Effect.succeed(path),
      trigger: "shutdown",
    });
    assert.isEmpty(result.roster);
    assert.isEmpty(result.cancelledItemIds);
    assert.isEmpty(result.cancelledWork);
    assert.isEmpty(result.effects);
  }),
);

it.effect("leaves surviving work for startup to decide when the server shuts down", () =>
  Effect.gen(function* () {
    const result = yield* recoverWithSurvivors({
      projection: adoptionProjection({
        runStatus: "completed",
        roster: [recoveryShellTask],
        turnItems: [shellItem()],
      }),
      survivors: [survivor("bg-shell")],
      trigger: "shutdown",
    });
    assert.deepEqual(result.roster, []);
    assert.deepEqual(result.cancelledItemIds, []);
    assert.deepEqual(result.cancelledWork, []);
    assert.deepEqual(result.stoppedScopes, []);
  }),
);

it.effect(
  "completes a task whose final output remains after all its processes exited during downtime",
  () =>
    Effect.gen(function* () {
      const path = survivor(recoveryShellTask.taskId).outputPath;
      const result = yield* recoverWithSurvivors({
        projection: adoptionProjection({
          runStatus: "completed",
          roster: [recoveryShellTask],
          turnItems: [shellItem()],
        }),
        survivors: [],
        completedOutput: (sessionId, taskId) =>
          Effect.sync(() => {
            assert.equal(sessionId, adoptionNativeSession);
            assert.equal(taskId, recoveryShellTask.taskId);
            return path;
          }),
        waitForSettlement: true,
      });
      assert.isEmpty(result.cancelledItemIds);
      assert.isEmpty(result.cancelledWork);
      assert.deepEqual(
        result.completion?.events.flatMap((event) =>
          event.type === "turn-item.updated" ? [[event.payload.id, event.payload.status]] : [],
        ),
        [[recoveryShellItemId, "completed"]],
      );
      assert.deepEqual(
        result.completion?.events.flatMap((event) =>
          event.type === "provider-thread.updated" ? [event.payload.pendingBackgroundTasks] : [],
        ),
        [[]],
      );
    }),
);

it.effect("does not scan or stop another live server's agent scopes", () =>
  Effect.gen(function* () {
    const result = yield* recoverWithSurvivors({
      projection: adoptionProjection({ runStatus: "completed", roster: [], turnItems: [] }),
      survivors: [survivor("with-no-roster")],
      completedOutput: () => Effect.die("cannot inspect another server's output"),
      hasOtherLiveOwner: true,
    });
    assert.equal(result.scans, 0);
    assert.isEmpty(result.stoppedScopes);
    assert.isEmpty(result.events);
  }),
);

it.effect("starts recovery with all process identities found for a task", () =>
  Effect.gen(function* () {
    const result = yield* recoverWithSurvivors({
      projection: adoptionProjection({
        runStatus: "completed",
        roster: [recoveryShellTask],
        turnItems: [shellItem()],
      }),
      survivors: [
        survivor(recoveryShellTask.taskId, { pid: 4100 }),
        survivor(recoveryShellTask.taskId, { pid: 4101 }),
      ],
      alive: (pid) => pid === 4101,
    });
    assert.deepEqual(result.checkedPids, [4100, 4101]);
    assert.isEmpty(result.stoppedScopes);
  }),
);
