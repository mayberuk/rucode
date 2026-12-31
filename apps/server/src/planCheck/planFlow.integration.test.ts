import { expect, it } from "@effect/vitest";
import { CommandId, MessageId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { fromRunner } from "@t3tools/provider-core/server/textGenerationOperations";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import type { ScriptedStartedTurn } from "../../testkit/McpToolkitSupport.ts";
import { makeTurnItem } from "../../testkit/PersistenceFixtures.ts";
import { coordinator, driver, server, until } from "../chief/chiefFlow.testkit.ts";
import { DriverBudgets } from "../chief/services.ts";
import { CoordinatorRegistry } from "../coordinator/CoordinatorRegistry.ts";
import * as Feed from "../coordinator/DispatchFeedIngest.ts";

import * as Budgets from "../coordinator/DriverBudgets.ts";
import * as Orders from "../coordinator/StandingOrders.ts";
import * as Rules from "../coordinator/WakeRules.ts";
import * as Wake from "../coordinator/WakeScheduler.ts";
import { recordLaunch } from "../coordinator/launchRecord.ts";

import { OrchestrationEffectWorkerV2 } from "../orchestration-v2/EffectWorker.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { CoordinatorStore } from "../persistence/CoordinatorStore.ts";
import * as Events from "../persistence/OrchestrationEventStore.ts";
import * as Index from "../pluginCards/core/PluginThreadIndex.ts";
import { TextGeneration } from "../textGeneration/TextGeneration.ts";
import * as Plans from "./PlanCheck.ts";
import { PlanCheck } from "./service.ts";

const planner = ThreadId.make("planner");
const worker = ThreadId.make("driver");
const draft = {
  v: 1,
  type: "plan-estimate",
  planDigest: "draft",
  likelyMinutes: 20,
  highMinutes: 45,
  dollars: { low: 1, likely: 4, high: 10, basis: "history", samples: 5 },
  parts: [
    {
      id: "invoices",
      name: "Invoices",
      repo: "shop",
      wave: 1,
      phases: 2,
      modelMinutes: 20,
      startMinute: 0,
      endMinute: 20,
      dollars: 4,
      steps: [],
    },
  ],
  check: null,
};

const send = Effect.fn("test.send")(function* (threadId: ThreadId, text: string) {
  yield* (yield* OrchestratorV2).dispatch({
    type: "message.dispatch",
    threadId,
    commandId: CommandId.make("start-" + threadId),
    messageId: MessageId.make("message-" + threadId),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
});

const finish = Effect.fn("test.finish")(function* (
  { turn, events }: ScriptedStartedTurn,
  estimate?: object,
) {
  const now = yield* DateTime.now;
  const { providerTurns } = yield* (yield* OrchestratorV2).getThreadProjection(turn.threadId);
  const current = providerTurns.find((item) => item.runAttemptId === turn.attemptId)!;
  if (estimate) {
    yield* Queue.offer(events, {
      type: "turn_item.updated",
      driver,
      turnItem: makeTurnItem(turn.threadId, TurnItemId.make("estimate-" + turn.runId), now, {
        type: "command_execution",
        input: "dp estimate specs - --json",
        output: JSON.stringify(estimate),
        exitCode: 0,
        runId: turn.runId,
        nodeId: turn.rootNodeId,
        providerThreadId: current.providerThreadId,
        providerTurnId: current.id,
      }),
    });
  }
  yield* Queue.offer(events, {
    type: "provider_turn.updated",
    driver,
    providerTurn: { ...current, status: "completed", completedAt: now },
  });
  yield* Queue.offer(events, {
    type: "turn.terminal",
    driver,
    providerThreadId: current.providerThreadId,
    providerTurnId: current.id,
    runOrdinal: turn.runOrdinal,
    status: "completed",
    failure: null,
    threadDisposition: "reusable",
  });
  yield* until(
    (e) =>
      e.type === "run.updated" && e.payload.id === turn.runId && e.payload.status === "completed",
  );
  yield* (yield* OrchestrationEffectWorkerV2).drain();
});

const unavailable = { value: null, observedAt: "1970-01-01T00:00:00.000Z", budgetSeconds: null };
const wakes = Rules.layer.pipe(
  Layer.provideMerge(Wake.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      Orders.layer,
      Wake.personActivityLayer,
      Layer.succeed(Wake.CacheWindowSource, {
        read: () => Effect.succeed({ ...unavailable, source: "session-file" }),
      }),
      Feed.layer.pipe(Layer.provide(Index.layer)),
      Layer.succeed(Rules.WakeInputs, {
        thread: () => Effect.succeed(null),
        threadState: () => Effect.succeed(null),
        stopFacts: () => Effect.succeed(null),
        pendingInputRequest: () => Effect.succeed(null),
        openQuestions: () => Effect.succeed([]),
        requestQuestion: () => Effect.succeed(null),
        questionFacts: () => Effect.succeed({}),
        flags: Effect.succeed([]),
        initiativeParts: () => Effect.succeed(null),
        machine: Effect.succeed({ ...unavailable, source: "referee" as const }),
        modelMix: Effect.succeed({ ...unavailable, source: "usage-pricing" as const }),
      }),
    ),
  ),
);

it.effect(
  "holds Start for one check, gives the driver the revised budget and wakes its coordinator once",
  () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("plan-flow");
      const local = server(cwd, "planner");
      const release = yield* Deferred.make<void>();
      let checks = 0;
      const plans = Plans.layer.pipe(
        Layer.provideMerge(Budgets.layer),
        Layer.provide(
          Layer.succeed(TextGeneration, {
            ...fromRunner("test", () => Effect.die("Unexpected generation")),
            checkPlan: () =>
              Effect.gen(function* () {
                checks++;
                yield* Deferred.await(release);
                return { findings: [] };
              }),
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const service = yield* PlanCheck;
        const threads = yield* OrchestratorV2;
        const registry = yield* CoordinatorRegistry;
        yield* local.create(coordinator);
        yield* local.create(planner);
        yield* send(planner, "Plan the invoice changes");
        yield* finish(yield* local.turn(planner), draft);
        const running = Option.getOrThrow(
          yield* service.state(planner).pipe(
            Stream.filter((s) => s?.check.state === "running"),
            Stream.runHead,
          ),
        )!;
        const start = { threadId: planner, planKey: running.planKey, choices: [] };
        expect((yield* service.start(start)).start.state).toBe("held");
        expect((yield* threads.getThreadProjection(planner)).runs).toHaveLength(1);
        const store = yield* CoordinatorStore;
        const changes = yield* store.subscribeRecordChanges;
        expect(checks).toBe(1);
        yield* Deferred.succeed(release, undefined);
        yield* changes.pipe(
          Stream.filter((kind) => kind === "plan-check"),
          Stream.take(1),
          Stream.runDrain,
        );
        expect(
          (yield* store.listRecords({ kind: "plan-check", limit: -1 })).map((row) => row.status),
        ).toEqual(["waiting"]);
        const review = yield* local.turn(planner, 2);
        expect(review.turn.message.messageId).toBe("plan-check:" + running.check.id);
        yield* finish(review, {
          ...draft,
          planDigest: "reviewed",
          highMinutes: 30,
          dollars: { ...draft.dollars, high: 6 },
          check: {
            id: running.check.id,
            at: DateTime.formatIso(yield* DateTime.now),
            model: "model-a",
            before: { likelyMinutes: 20, highMinutes: 45, dollarsLikely: 4, dollarsHigh: 10 },
            items: [],
          },
        });
        yield* service.state(planner).pipe(
          Stream.filter((s) => s?.start.state === "started"),
          Stream.take(1),
          Stream.runDrain,
        );
        expect(yield* service.start(start)).toMatchObject({
          start: { state: "started" },
          check: { state: "checked" },
        });
        yield* until(
          (event) =>
            event.type === "run.updated" &&
            event.payload.userMessageId === "plan-start:" + running.planKey &&
            event.payload.status !== "queued",
        );
        const approval = yield* local.turn(planner, 3);
        expect(approval.turn.message.messageId).toBe("plan-start:" + running.planKey);
        expect(checks).toBe(1);
        yield* local.create(worker);
        yield* recordLaunch(store, worker, {
          launcherThreadId: planner,
          initiativeId: null,
          orchestratorSession: null,
          providerInstance: null,
          recordedAt: DateTime.formatIso(yield* DateTime.now),
        });
        yield* registry.oversee({
          threadId: worker,
          reason: "dispatch-driver",
          createdBy: "person",
        });
        yield* send(worker, "Implement invoices");
        yield* local.turn(worker);
        yield* finish(approval);
        yield* TestClock.adjust("29 minutes");
        expect(yield* (yield* DriverBudgets).planned(worker)).toMatchObject({
          highMinutes: 30,
          highUsd: 6,
        });
        expect((yield* threads.getThreadProjection(planner)).runs).toHaveLength(3);
        yield* (yield* Wake.WakeScheduler).start();
        yield* (yield* Rules.WakeRules).start();
        yield* TestClock.adjust("1 minute");
        expect((yield* threads.getThreadProjection(coordinator)).runs).toHaveLength(0);
        yield* TestClock.adjust("2 minutes");
        const wake = yield* local.turn(coordinator);
        expect(wake.turn.message.text).toContain("over plan by");
        expect((yield* threads.getThreadProjection(coordinator)).runs).toHaveLength(1);
      }).pipe(
        Effect.provide(
          Layer.merge(plans, wakes).pipe(
            Layer.provide(Events.layer),
            Layer.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({ env: { DP_RUN_FEED: cwd + "/feed.jsonl" } }),
              ),
            ),
            Layer.provideMerge(local.layer),
          ),
        ),
      );
    }),
);
