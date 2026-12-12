import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as AdoptedBackgroundWork from "./AdoptedBackgroundWork.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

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

const adoptedShell: AdoptedBackgroundWork.AdoptedTask = {
  threadId,
  providerThreadId,
  taskId: "bg-shell",
  kind: "command",
  description: "npm test",
  awaited: true,
  itemIds: [shellItemId],
  process: {
    pid: 4100,
    startTime: "777",
    sessionId: "claude-session",
    taskId: "bg-shell",
    outputPath,
    scopeUnit,
  },
};

const outputLines = Array.from({ length: 45 }, (_, index) => `line ${index + 1}`);

function records(
  input: {
    readonly thread?: Record<string, unknown>;
    readonly sessionStatus?: string;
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
    ],
  } as unknown as OrchestrationV2ThreadProjection;
}

const startWatcher = (projection: OrchestrationV2ThreadProjection) =>
  Effect.gen(function* () {
    const alive = new Map<number, boolean>();
    const aliveChecks: number[] = [];
    const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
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
      Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
        offer: (request) =>
          Effect.sync(() => {
            offers.push(request);
            log.push(`wake:${request.messageId}`);
          }).pipe(Effect.andThen(Queue.offer(wakes, String(request.messageId)))),
        take: Effect.never,
      }),
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadRecords: (requestedThreadId) =>
              requestedThreadId === threadId
                ? Effect.succeed(projection as never)
                : Effect.die(`read an unexpected thread ${requestedThreadId}`),
          }),
          Layer.mock(EventSink.EventSinkV2)({
            commitCommand: (commit) => {
              commits.push(commit);
              return Effect.succeed({ committed: true, cancelledEffectCount: 0 } as never);
            },
          }),
          IdAllocator.layer,
        ),
      ),
    );
    return { watcher, alive, aliveChecks, offers, commits, stoppedScopes, log, wakes, stops };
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
    assert.equal(offer.driver, driver);
    assert.equal(offer.delivery, "message_text");
    assert.equal(offer.messageId, "message:adopted-background-finished:bg-shell");
    assert.equal(offer.detail, wakeText);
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
    assert.lengthOf(commits, 0);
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
      process: { ...adoptedShell.process, pid: 4101, taskId: "bg-dev" },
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
      "wake:message:adopted-background-finished:bg-shell",
      "wake:message:adopted-background-finished:bg-dev",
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
      { taskId: "bg-quiet", description: undefined, process: adoptedShell.process },
      "",
    ),
    `Background command "bg-quiet" finished after a RuCode restart (exit code not recorded). Output: ${outputPath}`,
  );
});
