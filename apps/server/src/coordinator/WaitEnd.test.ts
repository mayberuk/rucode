import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ThreadPullRequestWatch } from "@t3tools/contracts/threadPullRequest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  makeProviderThread,
  makeRun,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../config.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { TaskProcessFinder } from "../orchestration-v2/AdoptedBackgroundWork.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as WaitEndReactor from "../orchestration-v2/WaitEndReactor.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ProcessRunner } from "../processRunner.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { HostResources } from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import { layer as callsLayer } from "./CoordinatorCalls.ts";
import { layer as grantLayer } from "./CoordinatorGrant.ts";
import { noLinkedEnvironments } from "./CoordinatorGrant.testkit.ts";
import {
  CoordinatorRegistry,
  layer as registryLayer,
  type RegistryChange,
} from "./CoordinatorRegistry.ts";
import { CoordinatorInputs, inputsLayer } from "./CoordinatorService.ts";
import { usageTestLayer } from "./CoordinatorUsage.testkit.ts";
import { DispatchFeedIngest } from "./DispatchFeedIngest.ts";
import { StandingOrders } from "./StandingOrders.ts";
import { layer as rulesLayer, WakeInputs, WakeRules } from "./WakeRules.ts";
import {
  CacheWindowSource,
  layer as schedulerLayer,
  WakeDelivery,
  WakeScheduler,
} from "./WakeScheduler.ts";

const START = "2026-12-30T10:00:00.000Z";
const coordinator = ThreadId.make("thread:coordinator");
const worker = ThreadId.make("thread:worker");
const provider = ProviderInstanceId.make("claudeAgent");
const driver = ProviderDriverKind.make("claudeAgent");
const bystander = ThreadId.make("thread:bystander");
const TASK = "bg-tests";

const outputLines = "RUN  v5\n12 passed";
/** What each session lists as running, which its adapter would keep. */
const providerThread = (
  threadId: ThreadId,
  tasks: OrchestrationV2ProviderThread["pendingBackgroundTasks"],
  now: DateTime.Utc,
) =>
  makeProviderThread(threadId, ProviderThreadId.make(`provider-thread:${threadId}`), now, {
    driver,
    providerInstanceId: provider,
    providerSessionId: ProviderSessionId.make("session:worker"),
    nativeThreadRef: { driver, nativeId: "native-worker", strength: "strong" },
    pendingBackgroundTasks: tasks ?? [],
  });

const claudeAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: provider,
  driver,
  getCapabilities: () => Effect.succeed(ClaudeProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("no turn runs here"),
};

const job = { taskId: TASK, kind: "command", description: "Full test suite" } as const;

/* oxlint-disable t3code/no-mock-soup-in-tests -- the chat, its waits, the registry and the wake rules are real; these stand in for the machine, the provider and dispatch. */
/** Only the provider is faked: like Claude's, it marks the running task and publishes its roster. */
const sessionsLayer = Layer.effect(
  ProviderSessionManager.ProviderSessionManagerV2,
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    let rosters = 0;
    const runtime = {
      driver,
      awaitBackgroundTasks: ({ taskIds, awaited }) =>
        Effect.gen(function* () {
          const matched = taskIds.filter((id) => id === TASK);
          const now = yield* DateTime.now;
          yield* sink
            .write({
              events: [
                providerThreadUpdatedEvent(
                  `event:roster:${++rosters}`,
                  providerThread(worker, [{ ...job, ...(awaited ? { awaited: true } : {}) }], now),
                ),
              ],
            })
            .pipe(Effect.orDie);
          return { matched };
        }),
    } as Partial<ProviderAdapter.ProviderAdapterSessionRuntime> as ProviderAdapter.ProviderAdapterSessionRuntime;
    return yield* Effect.map(
      Layer.build(
        Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
          get: () => Effect.succeedSome(runtime),
        }),
      ),
      Context.get(ProviderSessionManager.ProviderSessionManagerV2),
    );
  }),
);

class Heard extends Context.Service<Heard, Queue.Queue<string>>()(
  "t3/coordinator/WaitEnd.test/Heard",
) {}

const infraLayer = Layer.mergeAll(EventSink.layer, CoordinatorStore.layer, usageTestLayer).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
  Layer.provideMerge(ServerConfig.layerTest("/work/main", { prefix: "wait-end-test-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const wakeInputsLayer = Layer.effect(
  WakeInputs,
  Effect.gen(function* () {
    const inputs = yield* CoordinatorInputs;
    const unknown = Effect.map(DateTime.now, (now) => ({
      value: null,
      source: "referee" as const,
      observedAt: DateTime.formatIso(now),
      budgetSeconds: 60,
    }));
    return WakeInputs.of({
      thread: inputs.thread,
      openQuestions: inputs.openQuestions,
      pendingInputRequest: inputs.pendingInputRequest,
      stopFacts: inputs.stopFacts,
      threadState: inputs.threadState,
      machine: unknown,
      flags: Effect.succeed(null),
      modelMix: unknown,
      initiativeParts: () => Effect.succeed(null),
      requestQuestion: () => Effect.succeed(null),
      questionFacts: () => Effect.succeed({}),
    });
  }),
);

const outsideLayer = Layer.mergeAll(
  Layer.mock(ProcessRunner)({}),
  Layer.mock(HostResources)({}),
  Layer.mock(ProviderRegistry)({}),
  Layer.mock(DispatchFeedIngest)({
    changes: Stream.empty,
    refresh: Effect.void,
    health: Effect.succeed({
      source: "dispatch-feed",
      state: "live",
      lastHeardAt: START,
      budgetSeconds: 60,
    }),
  }),
  Layer.mock(StandingOrders)({ watches: Effect.succeed([]) }),
  Layer.mock(CacheWindowSource)({
    read: () =>
      Effect.succeed({ value: null, source: "session-file", observedAt: START, budgetSeconds: 60 }),
  }),
  Layer.effect(
    WakeDelivery,
    Effect.map(Heard, (heard) =>
      WakeDelivery.of({
        deliver: ({ text }) =>
          text.includes(`Title of ${worker}`)
            ? Queue.offer(heard, text).pipe(Effect.asVoid)
            : Effect.void,
        queued: () => Effect.succeed(new Map()),
        withdraw: () => Effect.void,
      }),
    ),
  ).pipe(Layer.provideMerge(Layer.effect(Heard, Queue.unbounded<string>()))),
  Layer.succeed(TaskProcessFinder, {
    find: Effect.succeed([]),
    isAlive: () => Effect.succeed(true),
    stopScope: () => Effect.die("the job must not be stopped"),
    outputPath: (sessionId, taskId) => Effect.succeed(`/tasks/${sessionId}/${taskId}.output`),
    readOutputTail: (path) =>
      Effect.succeed(path === `/tasks/native-worker/${TASK}.output` ? outputLines : ""),
  }),
);

/* oxlint-enable t3code/no-mock-soup-in-tests */

const testLayer = Layer.mergeAll(rulesLayer, WaitEndReactor.layer).pipe(
  Layer.provideMerge(schedulerLayer),
  Layer.provideMerge(wakeInputsLayer),
  Layer.provideMerge(inputsLayer),
  Layer.provideMerge(callsLayer),
  Layer.provideMerge(grantLayer.pipe(Layer.provide(noLinkedEnvironments))),
  Layer.provideMerge(registryLayer),
  Layer.provideMerge(ThreadManagement.layer.pipe(Layer.provide(sessionsLayer))),
  Layer.provideMerge(
    Layer.mergeAll(
      CommandReceiptStore.layer,
      ProviderReplayHarness.layerWithRegistry(
        { name: "wait-end" },
        ProviderAdapterRegistry.layerFromAdapters([claudeAdapter]),
        { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(outsideLayer),
  Layer.provideMerge(infraLayer),
);

const thread = (id: ThreadId): OrchestrationV2AppThread => {
  const now = DateTime.makeUnsafe(START);
  return {
    id,
    createdBy: "user",
    creationSource: "web",
    projectId: ProjectId.make("project:wait-end"),
    title: `Title of ${id}`,
    providerInstanceId: provider,
    modelSelection: { instanceId: provider, model: "claude-opus-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: id === worker ? ProviderThreadId.make(`provider-thread:${id}`) : null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
};

const setupWith = Effect.fnUntraced(function* (options: { readonly coordinatorListens: boolean }) {
  const sink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const registry = yield* CoordinatorRegistry;
  const start = DateTime.makeUnsafe(START);
  yield* sink.write({
    events: [coordinator, worker, bystander].map((id) => ({
      type: "thread.created" as const,
      id: EventId.make(`event:created:${id}`),
      threadId: id,
      occurredAt: start,
      payload: thread(id),
    })),
  });
  yield* sink.write({
    events: [providerThreadUpdatedEvent("event:job", providerThread(worker, [job], start))],
  });
  yield* registry.setCoordinatorThread(coordinator);
  for (const threadId of [worker, bystander]) {
    yield* registry.oversee({ threadId, reason: "marked-by-person", createdBy: "person" });
  }
  const changes = yield* Queue.unbounded<RegistryChange>();
  yield* Stream.runForEach(registry.changes, (change) => Queue.offer(changes, change)).pipe(
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* registry.start();
  if (options.coordinatorListens) {
    yield* (yield* WakeScheduler).start();
    yield* (yield* WakeRules).start();
  }

  let markers = 0;
  /** A message in another chat, read after everything written before it. */
  const caughtUp = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const id = MessageId.make(`message:marker:${++markers}`);
    yield* sink.write({
      events: [
        messageUpdatedEvent(`event:${id}`, {
          id,
          threadId: bystander,
          runId: null,
          nodeId: null,
          createdBy: "user",
          creationSource: "web",
          role: "user",
          text: "Hello",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        }),
      ],
    });
    while ((yield* Queue.take(changes)).kind !== "person-message") {}
  });

  /** Ends the worker's turn with these last words. */
  const endTurn = Effect.fnUntraced(function* (text: string) {
    const now = yield* DateTime.now;
    const { runs } = yield* projections.getThreadRecords(worker, ["runs"]);
    const open = runs.at(-1);
    const run: OrchestrationV2Run =
      open === undefined
        ? makeRun(worker, RunId.make("run:first"), now, {
            providerInstanceId: provider,
            modelSelection: thread(worker).modelSelection,
          })
        : { ...open, status: "completed", startedAt: now, completedAt: now };
    yield* sink.write({
      events: [
        messageUpdatedEvent(`event:${run.id}:answer`, {
          id: MessageId.make(`${run.id}:answer`),
          threadId: worker,
          runId: run.id,
          nodeId: null,
          createdBy: "agent",
          creationSource: "provider",
          role: "assistant",
          text,
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
        }),
        {
          type: open === undefined ? "run.created" : "run.updated",
          id: EventId.make(`event:${run.id}:completed`),
          threadId: worker,
          runId: run.id,
          occurredAt: now,
          payload: run,
        },
      ],
    });
    yield* caughtUp;
  });

  const threads = yield* ThreadManagement.ThreadManagementService;
  const { sweep } = yield* WaitEndReactor.WaitEndReactor;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const heard = yield* Heard;
  return {
    heard,
    /** Everything the coordinator was told up to the wake with these words. */
    hear: Effect.fnUntraced(function* (words: string) {
      let told = "";
      while (!told.includes(words)) told += yield* Queue.take(heard);
      return told;
    }),
    caughtUp,
    endTurn,
    orchestrator,
    projections,
    release: threads.awaitBackgroundTasks({ threadId: worker, taskIds: [TASK], awaited: false }),
    /** What the provider lists as running, as after a restart. */
    listTasks: (tasks: OrchestrationV2ProviderThread["pendingBackgroundTasks"]) =>
      Effect.flatMap(DateTime.now, (now) =>
        sink.write({
          events: [
            providerThreadUpdatedEvent(
              `event:listed:${DateTime.toEpochMillis(now)}`,
              providerThread(worker, tasks, now),
            ),
          ],
        }),
      ),
    sweep,
    wait: (endsInMinutes?: number) =>
      threads.awaitBackgroundTasks({
        threadId: worker,
        taskIds: [TASK],
        awaited: true,
        ...(endsInMinutes === undefined ? {} : { endsInMinutes }),
      }),
    /** What the worker was sent, oldest first. */
    wakes: Effect.map(projections.getThreadRecords(worker, ["messages"]), ({ messages }) =>
      messages.filter(({ role }) => role === "user").map(({ text }) => text),
    ),
    shell: projections.getThreadShell(worker),
  };
});

const setup = setupWith({ coordinatorListens: true });
/** Hours pass quickly without the coordinator's 30-second checks. */
const chatOnly = setupWith({ coordinatorListens: false });

const provideTest = <A, E>(
  test: Effect.Effect<A, E, Layer.Success<typeof testLayer> | Scope.Scope>,
) =>
  test.pipe(Effect.scoped, Effect.provide(testLayer), (scoped) =>
    // Set before the layers build, or their hourly cleanup replays every hour since 1970.
    Effect.andThen(TestClock.setTime(Date.parse(START)), scoped),
  );

it.effect("a stuck job wakes its chat once at the chosen end, then its coordinator", () =>
  provideTest(
    Effect.gen(function* () {
      const { heard, hear, endTurn, sweep, wait, wakes, shell } = yield* setup;
      yield* wait(45);
      yield* endTurn("Tests are running.");
      yield* sweep;
      yield* TestClock.adjust("44 minutes");
      yield* sweep;
      assert.deepStrictEqual(yield* wakes, []);
      assert.deepStrictEqual(yield* Queue.clear(heard), []);

      yield* TestClock.adjust("1 minute");
      yield* sweep;
      const [wake, ...more] = yield* wakes;
      assert.deepStrictEqual(more, []);
      assert.include(
        wake,
        `- "Full test suite" (task ${TASK}) is still running after 45 min. It was not stopped.\n` +
          "  Last output:\n  > RUN  v5\n  > 12 passed",
      );
      const again = yield* Effect.flip(wait());
      assert.strictEqual(again.reason, "end_time_needed");

      yield* endTurn("Nothing to do here.");
      yield* TestClock.adjust("2 minutes");
      yield* TestClock.adjust("15 seconds");
      const alert = yield* hear("nothing recorded will wake it");
      assert.include(alert, "Nothing to do here.");

      yield* TestClock.adjust("1 hour");
      yield* sweep;
      assert.strictEqual((yield* wakes).length, 1);
      assert.deepStrictEqual(
        (yield* shell)?.pendingBackgroundTasks?.map(({ taskId, overdue }) => [taskId, overdue]),
        [[TASK, true]],
      );
    }),
  ),
);

it.effect("a wait without a chosen end cannot hide a chat that waits for its coordinator", () =>
  provideTest(
    Effect.gen(function* () {
      const { heard, hear, caughtUp, endTurn, sweep, wait, wakes } = yield* setup;
      yield* wait();
      yield* endTurn("Built. I wait for the coordinator's word.");
      yield* sweep;
      yield* TestClock.adjust("239 minutes");
      yield* sweep;
      assert.deepStrictEqual(yield* wakes, []);
      yield* TestClock.adjust("1 minute");
      yield* sweep;
      assert.strictEqual((yield* wakes).length, 1);
      yield* endTurn("I still wait for the coordinator's word.");
      yield* TestClock.adjust("2 minutes");
      yield* TestClock.adjust("15 seconds");
      const alert = yield* hear("I still wait for the coordinator's word.");
      assert.include(
        alert,
        'its wait for "Full test suite" passed its end, waiting since 2026-12-30 10:00Z, end moved 0 times',
      );

      yield* wait(30);
      yield* TestClock.adjust("1 minute");
      yield* wait(60);
      yield* caughtUp;
      yield* TestClock.adjust("15 seconds");
      yield* hear(
        'moved the end of its wait for "Full test suite" a second time, waiting since 2026-12-30 10:00Z',
      );
      yield* wait(90);
      yield* caughtUp;
      yield* TestClock.adjust("10 minutes");
      assert.deepStrictEqual(yield* Queue.clear(heard), []);
    }),
  ),
);

it.effect("a new end time makes the wait hold its chat again", () =>
  provideTest(
    Effect.gen(function* () {
      const { endTurn, sweep, wait, wakes, shell } = yield* setup;
      yield* wait(10);
      yield* endTurn("Waiting.");
      yield* TestClock.adjust("10 minutes");
      yield* sweep;
      yield* wait(30);
      yield* endTurn("It needs half an hour more.");
      const [task] = (yield* shell)?.pendingBackgroundTasks ?? [];
      assert.deepStrictEqual([task?.awaited, task?.overdue], [true, undefined]);
      yield* TestClock.adjust("29 minutes");
      yield* sweep;
      assert.strictEqual((yield* wakes).length, 1);
      yield* TestClock.adjust("1 minute");
      yield* sweep;
      assert.strictEqual((yield* wakes).length, 2);
    }),
  ),
);

it.effect("news on a pull request gives its watch a new end time, its own wake does not", () =>
  provideTest(
    Effect.gen(function* () {
      const { endTurn, listTasks, orchestrator, sweep, wakes, shell } = yield* chatOnly;
      const key = { host: "github.com", repository: "acme/app", number: 7 };
      const overdue = Effect.map(shell, (seen) =>
        seen?.pendingBackgroundTasks?.map((task) => task.overdue === true),
      );
      /** What the watch sends when it wakes the chat itself. */
      const news = Effect.fnUntraced(function* (
        text: string,
        changed: Partial<ThreadPullRequestWatch>,
      ) {
        const watch = (yield* shell)?.pullRequests?.[0]?.watch;
        assert.isDefined(watch);
        if (watch === undefined) return;
        yield* orchestrator.dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make(`command:${text}`),
          threadId: worker,
          ...key,
          startedAt: watch.startedAt,
          watch: { ...watch, ...changed },
          wake: {
            messageId: MessageId.make(`message:${text}`),
            text,
            includesRemarks: true,
            notification: { source: { kind: "monitor" }, outcome: "updated", summary: text },
          },
        });
      });
      const later = (hours: number) =>
        TestClock.adjust(`${hours} hours`).pipe(Effect.andThen(sweep), Effect.andThen(wakes));
      yield* listTasks([]);
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("command:watch"),
        threadId: worker,
        ...key,
        watching: true,
        link: { url: "https://github.com/acme/app/pull/7", source: "agent" },
      });
      yield* endTurn("I wait for the checks.");
      assert.deepStrictEqual(yield* later(1), []);
      yield* news("Checks have not moved for an hour.", {
        checksPending: false,
        quietChecks: { checks: ["build"], since: START, told: true },
      });
      yield* endTurn("I wait for the review.");
      yield* sweep;
      assert.strictEqual((yield* later(23)).length, 1);
      const quiet = yield* later(1);
      assert.strictEqual(quiet.length, 2);
      assert.include(quiet.at(-1), "no news for 24 h");
      yield* endTurn("Still no review.");
      yield* sweep;
      assert.deepStrictEqual(yield* overdue, [true]);

      yield* later(1);
      yield* news("A reviewer commented.", { wakes: 1 });
      yield* endTurn("Pushed. I wait for another review.");
      assert.deepStrictEqual(yield* overdue, [false]);
      yield* sweep;
      assert.strictEqual((yield* later(23)).length, 3);
      const again = yield* later(1);
      assert.strictEqual(again.length, 4);
      assert.include(again.at(-1), "no news for 24 h");
    }),
  ),
);

it.effect("a job that is missing from the list for a while does not wake its chat again", () =>
  provideTest(
    Effect.gen(function* () {
      const { endTurn, listTasks, sweep, wait, wakes, shell } = yield* chatOnly;
      yield* wait(10);
      yield* endTurn("Waiting.");
      yield* TestClock.adjust("10 minutes");
      yield* sweep;
      yield* endTurn("Leaving it.");
      const other = { ...job, taskId: "bg-other" };
      yield* listTasks([other]);
      yield* sweep;
      yield* TestClock.adjust("1 minute");
      yield* listTasks([{ ...job, awaited: true }, other]);
      yield* sweep;
      yield* TestClock.adjust("5 hours");
      yield* sweep;
      assert.strictEqual((yield* wakes).length, 1);
      const tasks = (yield* shell)?.pendingBackgroundTasks;
      assert.strictEqual(tasks?.find(({ taskId }) => taskId === TASK)?.overdue, true);
    }),
  ),
);

it.effect("stopping a wait and starting it again does not hide a moved end", () =>
  provideTest(
    Effect.gen(function* () {
      const { projections, wait, release } = yield* chatOnly;
      yield* wait(10);
      for (const minutes of [20, 30]) {
        yield* release;
        yield* wait(minutes);
      }
      const { thread: seen } = yield* projections.getThreadRecords(worker, []);
      assert.strictEqual(seen.waits?.[0]?.moved, 2);
    }),
  ),
);
