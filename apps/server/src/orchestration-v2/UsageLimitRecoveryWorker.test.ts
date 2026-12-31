import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";
import { AccountKey } from "@t3tools/contracts/accounts";
import {
  AccountTurnPlannerSlot,
  type AccountTurnPlanner,
  type TurnStartDecision,
  type TurnStartInput,
} from "../accounts/switching/AccountTurnPlanner.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const startAt = DateTime.makeUnsafe(startMs);
    const queries = yield* Queue.unbounded<number>();
    const settings = {
      autoResumeLimitedThreads: true,
      snoozeLimitedThreads: false,
    };

    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "usage-limit-recovery-worker" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer, runEffectWorker: false, settings },
    );
    const observedProjectionStore = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return ProjectionStore.ProjectionStoreV2.of({
          ...store,
          getLimitRecoveryCandidates: (now) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
              Effect.andThen(store.getLimitRecoveryCandidates(now)),
            ),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));

    const workerDeps = Layer.mergeAll(
      baseRuntime,
      observedProjectionStore,
      Scheduler.layer,
      ServerSettings.layerTest(settings),
    );

    const threadId = ThreadId.make("thread:limit-recovery-idle-sweep");
    const armedRunId = RunId.make("run:limit-recovery-armed");
    const failedRunId = RunId.make("run:limit-recovery-failed");
    const waitingId = ThreadId.make("thread:account-wait-idle-sweep");

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      // Seed one armed thread whose resetAt is 60s ahead so SQLite reports a 60s wake time.
      const thread = makeThread(threadId, startAt, {
        limitRecovery: {
          runId: armedRunId,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 60_000)),
          autoResume: true,
        },
      });
      yield* sink.write({
        events: [
          threadCreatedEvent("event:limit-sweep:thread", thread, startAt),
          runEvent(
            "event:limit-sweep:armed-run",
            "run.created",
            makeRun(threadId, armedRunId, startAt, {
              status: "completed",
              completedAt: startAt,
            }),
            startAt,
          ),
        ],
      });

      yield* Layer.build(UsageLimitRecoveryWorker.layer);

      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);

      const streamingEvent: OrchestrationV2DomainEvent = turnItemUpdatedEvent(
        "event:limit-sweep:assistant-delta",
        {
          id: TurnItemId.make("item:limit-sweep:assistant"),
          threadId,
          runId: armedRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          startedAt: DateTime.makeUnsafe(startMs + 60_000),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(startMs + 60_000),
          type: "assistant_message",
          messageId: MessageId.make("message:limit-sweep:assistant"),
          text: "working",
          streaming: true,
        },
        DateTime.makeUnsafe(startMs + 60_000),
      );
      yield* sink.write({ events: [streamingEvent] });
      yield* TestClock.adjust("30 seconds");

      const failedAt = DateTime.makeUnsafe(startMs + 90_000);
      yield* sink.write({
        events: [
          runEvent(
            "event:limit-sweep:failed-run",
            "run.updated",
            makeRun(threadId, failedRunId, failedAt, {
              ordinal: 2,
              status: "failed",
              completedAt: failedAt,
            }),
            failedAt,
          ),
        ],
      });
      yield* TestClock.adjust("5 seconds");
      // A streaming item does not wake the worker; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
      yield* sink.write({
        events: [
          threadCreatedEvent("event:wait:thread", makeThread(waitingId, startAt), startAt),
          runEvent(
            "event:wait:queued",
            "run.created",
            makeRun(waitingId, RunId.make("run:wait"), startAt, {
              status: "queued",
              accountWait: {
                reason: "emptyPool",
                accountKey: null,
                until: null,
                canSpendKept: false,
              },
            }),
            startAt,
          ),
        ],
      });
      yield* TestClock.adjust("15 seconds");
      assert.deepEqual(Array.from(yield* Queue.takeAll(queries)), [100_000]);
    }).pipe(Effect.provide(workerDeps));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
    lineage: {
      parentThreadId: null,
      rootThreadId: ThreadId.make("thread:limited"),
      relationshipToParent: null,
    },
  };
  return candidate;
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it.effect.each([
    { cancel: "after its limit", cancelStatus: "failed", resumed: false },
    { cancel: "as its limit lands", cancelStatus: "cancel_requested", resumed: false },
    { cancel: "after a long limit", cancelStatus: "failed", resumed: false },
    { cancel: "before a successful retry", cancelStatus: "failed", resumed: false },
    { cancel: "never", cancelStatus: null, resumed: true },
  ] as const)(
    "a delegated child whose task is cancelled $cancel resumes at the reset: $resumed",
    ({ cancel, cancelStatus, resumed }) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection = { instanceId, model: "claude-test" };
        const cwd = yield* checkpointWorkspace("task-cancel-usage-limit");
        let limitInFlight: Effect.Effect<void> = Effect.void;
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
          onInterrupt: () => Effect.suspend(() => limitInFlight),
        });
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-task-cancel-usage-limit-",
          name: "task-cancel-usage-limit",
          adapterRegistry: ProviderAdapterRegistry.layerSingle({
            ...adapter,
            openSession: (input) =>
              adapter
                .openSession(input)
                .pipe(Effect.map((session) => ({ ...session, isUsageLoginCurrent: () => true }))),
          }),
          settings: { autoResumeLimitedThreads: true },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:task-cancel-limit"),
            "Task Cancel Limit",
          ),
        });
        const layerTest = Layer.merge(
          OrchestratorMcpService.layer,
          UsageLimitRecoveryWorker.layer.pipe(
            Layer.provide(
              Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                  Effect.gen(function* () {
                    const context = yield* Effect.context<R>();
                    sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                  }),
              }),
            ),
          ),
        ).pipe(Layer.provideMerge(base));

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const parentThreadId = ThreadId.make("thread:task-cancel-limit-parent");
          // Read the cursor before forking: `streamDomainEvents` reads it only once the fiber
          // runs, so an event committed in between would be missed and the join would hang.
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            eventSink
              .latestSequence()
              .pipe(
                Effect.flatMap((afterSequence) =>
                  orchestrator
                    .streamDomainEventsFrom(afterSequence)
                    .pipe(
                      Stream.filter(predicate),
                      Stream.take(1),
                      Stream.runDrain,
                      Effect.forkScoped,
                    ),
                ),
              );
          const turnRunning = () =>
            watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );
          const createParent = {
            type: "thread.create",
            commandId: CommandId.make("create-parent"),
            threadId: parentThreadId,
            projectId: ProjectId.make("project:task-cancel-limit"),
            title: "Parent",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          } as const;
          yield* orchestrator.dispatch(createParent);
          const parentRunning = yield* turnRunning();
          const startParent = {
            type: "message.dispatch",
            commandId: CommandId.make("start-parent"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent"),
            text: "Delegate a review",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          } as const;
          yield* orchestrator.dispatch(startParent);
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          const childRunning = yield* turnRunning();
          const delegation = {
            type: "delegated_task.request",
            commandId: CommandId.make("delegate"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Review the change",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          } as const;
          yield* orchestrator.dispatch(delegation);
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;
          const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
          const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
            .providerTurns[0]!;
          const sweep = Effect.suspend(() => sweeps.get("usage-limit-recovery")!);
          const scope: McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:task-cancel-limit"),
            requestNamespace: "provider-session:task-cancel-limit",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "provider-session:task-cancel-limit",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };
          const cancelTask = Effect.gen(function* () {
            const result = yield* service.cancelTask(scope, {
              taskId: task.id,
              clientRequestId: "cancel-task",
            });
            yield* worker.drain();
            return result.status;
          });
          const queued =
            cancel === "after its limit"
              ? yield* service.sendToThread(scope, {
                  threadId: childThreadId,
                  message: "Also check the logs",
                  mode: "queue",
                  clientRequestId: "queue-before-limit",
                })
              : undefined;
          const now = yield* DateTime.now;
          if (cancel === "after its limit") {
            // A linked caller may wait on a thread without a local parent. Its own
            // resume must keep that wait open until the user cancels it.
            const parentTurn = (yield* orchestrator.getThreadProjection(parentThreadId))
              .providerTurns[0]!;
            const ended = yield* watch(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === parentRun.id &&
                event.payload.status === "failed",
            );
            yield* Queue.offer(turns[0]!.events, {
              type: "turn.terminal",
              driver,
              providerThreadId: parentTurn.providerThreadId,
              providerTurnId: parentTurn.id,
              runOrdinal: turns[0]!.turn.runOrdinal,
              failureItemOrdinal: 1,
              status: "failed",
              threadDisposition: "reusable",
              failure: {
                class: "usage_limit",
                message: "Limit reached",
                resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 5 })),
                code: null,
                retryable: false,
              },
            });
            yield* Fiber.join(ended);
            yield* worker.drain();
          }
          const childFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === child.turn.runId &&
              event.payload.status === "failed",
          );
          const successfulRetry = cancel === "before a successful retry";
          const longLimit = cancel === "after a long limit" || successfulRetry;
          const resetAt = DateTime.formatIso(
            DateTime.add(now, longLimit ? { minutes: 10 } : { minutes: 1 }),
          );
          const hitLimit = Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...childTurn, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: childTurn.providerThreadId,
                providerTurnId: childTurn.id,
                runOrdinal: child.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Claude usage limit reached.",
                  code: null,
                  retryable: null,
                  resetAt,
                },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(child.events, event),
            { discard: true },
          );
          let cancelled: string | null = null;
          if (cancel === "as its limit lands") {
            limitInFlight = hitLimit;
            cancelled = yield* cancelTask;
          } else {
            if (cancel === "never") {
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("queue-follow-up"),
                threadId: childThreadId,
                messageId: MessageId.make("message:queue-follow-up"),
                text: "Check one more case",
                attachments: [],
                dispatchMode: { type: "queue_after_active" },
                notification: {
                  source: { kind: "subagent" },
                  outcome: "completed",
                  summary: "Done",
                  sourceRunId: child.turn.runId!,
                },
                createdBy: "agent",
                creationSource: "server",
              });
            }
            yield* hitLimit;
          }
          yield* Fiber.join(childFailed);
          yield* worker.drain();
          if (cancel === "never") {
            // The child's own wake waits for the reset; the task and a linked parent's wait do not.
            const status = yield* service.taskStatus(scope, task.id);
            assert.deepInclude(status, {
              status: "failed",
              workState: "result_available",
              hasPendingChildRuns: false,
            });
            for (const runId of [child.turn.runId, undefined]) {
              const waited = yield* service.waitForThread(scope, {
                threadId: childThreadId,
                ...(runId ? { runId } : {}),
                untilDelegatedWorkSettled: true,
                timeoutMs: 1_000,
              });
              assert.deepInclude(waited, { status: "failed", timedOut: false });
            }
          }
          yield* sweep;
          yield* worker.drain();
          if (cancel === "after its limit") {
            const parent = yield* orchestrator.getThreadProjection(parentThreadId);
            const delivery = parent.runs[0]!.delegatedCompletion!.delivery!;
            yield* orchestrator.dispatch({
              ...startParent,
              commandId: CommandId.make("queue-delegated-result"),
              messageId: delivery.messageId,
              text: "Review finished",
              dispatchMode: { type: "queue_after_active" },
              createdBy: "agent",
              creationSource: "server",
              delegatedCompletion: {
                parentRunId: parentRun.id,
                generation: delivery.generation,
                taskIds: delivery.taskIds,
              },
            });
            const waiter = yield* service
              .waitForThread(
                { ...scope, thread: { ...scope.thread!, threadId: childThreadId } },
                {
                  threadId: parentThreadId,
                  runId: parentRun.id,
                  untilDelegatedWorkSettled: true,
                  timeoutMs: 1000,
                },
              )
              .pipe(Effect.forkScoped);
            yield* TestClock.adjust(0);
            assert.isUndefined(waiter.pollUnsafe());
            const { runId, resetAt } = parent.thread.limitRecovery!;
            yield* orchestrator.dispatch({
              type: "thread.metadata.update",
              threadId: parentThreadId,
              commandId: CommandId.make("cancel-parent-auto-resume"),
              limitRecovery: { runId, resetAt, autoResume: false },
            });
            // A timeout rereads the projection. The metadata change must wake this wait first.
            assert.deepInclude(yield* Fiber.join(waiter), { status: "failed", timedOut: false });
          }
          if (cancel === "after its limit" || longLimit) cancelled = yield* cancelTask;
          if (longLimit) {
            // Only a provider turn that actually used the limited model can reopen it.
            yield* TestClock.adjust(1);
            const threadId = ThreadId.make("foreground");
            yield* orchestrator.dispatch({
              ...createParent,
              threadId,
              commandId: CommandId.make("create-foreground"),
            });
            const running = yield* turnRunning();
            yield* orchestrator.dispatch({
              ...startParent,
              threadId,
              commandId: CommandId.make("start-foreground"),
              messageId: MessageId.make("foreground"),
            });
            yield* worker.drain();
            yield* Fiber.join(running);
            const foreground = turns.find((entry) => entry.turn.threadId === threadId)!;
            const root = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
            const done = yield* watch(
              (event) =>
                event.type === "run.updated" &&
                event.payload.id === foreground.turn.runId &&
                event.payload.status === "completed",
            );
            yield* Queue.offer(foreground.events, {
              type: "provider_turn.updated",
              driver,
              providerTurn: {
                ...root,
                status: "completed",
                completedAt: yield* DateTime.now,
                model: successfulRetry ? modelSelection.model : "rerouted-model",
                turnTokenUsage: {
                  usageStatus: "complete",
                  usageScope: "main_agent",
                  hasSubagents: false,
                  inputTokens: 12,
                  outputTokens: 4,
                },
                nativeTurnRef: { driver, nativeId: "native-foreground", strength: "strong" },
              },
            });
            yield* Queue.offer(foreground.events, {
              type: "turn.terminal",
              driver,
              providerThreadId: root.providerThreadId,
              providerTurnId: root.id,
              runOrdinal: foreground.turn.runOrdinal,
              status: "completed",
              failure: null,
              threadDisposition: "reusable",
            });
            yield* Fiber.join(done);
            yield* worker.drain();
            // Cancelling the snoozed task on its own does not refill its account.
            yield* orchestrator.dispatch({ ...delegation, commandId: CommandId.make("blocked") });
            const sibling = (yield* orchestrator.getThreadProjection(
              parentThreadId,
            )).subagents.find((item) => item.id !== task.id)!;
            yield* worker.runOnce({
              launchSlot: { capacity: 1, release: Effect.void },
            });
            const blocked = yield* orchestrator.getThreadProjection(sibling.childThreadId!);
            if (successfulRetry) {
              assert.isTrue(turns.some((entry) => entry.turn.threadId === sibling.childThreadId));
            } else {
              assert.equal(blocked.runs[0]?.status, "failed");
              assert.isNull(blocked.runs[0]?.startedAt);
              const error = blocked.turnItems.find((item) => item.type === "error");
              assert.equal(error?.failure.class, "usage_limit");
              assert.equal(error?.failure.resetAt, resetAt);
              assert.include(error!.failure.message, resetAt);
              yield* worker.drain();
              const result = yield* service.taskStatus(scope, sibling.id);
              assert.equal(result.status, "failed");
              assert.equal(result.workState, "result_available");
              assert.include(result.summary ?? "", resetAt);
              assert.lengthOf(turns, 3);
              yield* sweep;
              yield* TestClock.adjust("10 minutes");
              yield* sweep;
              yield* worker.drain();
              const retried = turns.find((entry) => entry.turn.threadId === sibling.childThreadId);
              assert.include(retried?.turn.message.text ?? "", delegation.task);
            }
          }
          if (cancel === "never") {
            const sibling = { ...delegation, commandId: CommandId.make("waiting-sibling") };
            yield* orchestrator.dispatch(sibling);
            const siblings = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
            const parked = yield* Deferred.make<void>();
            const start = yield* worker
              .runOnce({
                launchSlot: { capacity: 1, release: Deferred.succeed(parked, undefined) },
              })
              .pipe(Effect.forkScoped);
            yield* Deferred.await(parked);
            yield* TestClock.adjust("59 seconds");
            yield* orchestrator.dispatch(sibling);
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.map(
                (item) => item.id,
              ),
              siblings.map((item) => item.id),
            );
            assert.lengthOf(turns, 2);
            yield* service.cancelTask(scope, {
              taskId: siblings.find((item) => item.id !== task.id)!.id,
              clientRequestId: "cancel-waiting",
            });
            yield* Fiber.join(start);
            yield* TestClock.adjust("1 second");
            assert.lengthOf(turns, 2);
          }
          assert.equal(cancelled, cancelStatus);
          if (cancel !== "never") yield* TestClock.adjust("1 minute");
          yield* sweep;
          const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
          if (queued) {
            assert.equal(
              childAfter.runs.find((run) => run.id === queued.runId)?.status,
              "cancelled",
            );
            assert.isFalse(childAfter.thread.limitRecovery?.autoResume);
          }
          assert.deepEqual(
            childAfter.messages.flatMap((message) =>
              message.role === "user" ? [message.text] : [],
            ),
            resumed
              ? ["Review the change", "Continue where you left off.", "Check one more case"]
              : queued
                ? ["Review the change", "Also check the logs"]
                : ["Review the change"],
          );
          if (resumed) {
            const followUp = childAfter.runs.find(
              (run) => run.userMessageId === "message:queue-follow-up",
            );
            assert.equal(followUp?.status, "queued");
            assert.notEqual(followUp?.queueHeld, true);
            // Restart after the worker scheduled the resume but before the provider received it.
            const unsent = childAfter.runs.find(
              (run) => run.usageLimitContinuationOfRunId === child.turn.runId,
            )!;
            assert.equal(unsent.status, "starting");
            const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
            yield* recovery.reconcile("startup");
            yield* orchestrator.recoverDelegatedTasks;
            const parent = yield* orchestrator.getThreadProjection(parentThreadId);
            const retired = parent.subagents.find((item) => item.id === unsent.delegatedTaskId);
            assert.equal(retired?.completionDelivery?.state, "disposed");
            yield* sweep;
          }
          yield* worker.drain();
          assert.lengthOf(
            turns.filter((entry) => entry.turn.threadId === childThreadId),
            resumed ? 2 : 1,
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );
});

describe("cross-account retry", () => {
  const limitedRunId = RunId.make("run:limited");
  const move = {
    _tag: "move",
    record: { reason: "limited", provider: "codex" },
  } as unknown as TurnStartDecision;

  const sweepOnce = (options: {
    readonly candidate: ProjectionStore.ProjectionLimitRecoveryCandidate;
    readonly decision: TurnStartDecision | null;
    readonly autoResume: boolean;
    readonly automatic?: boolean;
    readonly afterLimitedSwitch?: boolean;
    readonly declined?: boolean;
    readonly failedRunText?: string;
    readonly stopped?: boolean;
    readonly dispatchFails?: boolean;
  }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(nowMs);
      const queries: Array<{ readonly crossAccount: boolean | undefined }> = [];
      const dispatched: Array<OrchestrationV2ServerCommand> = [];
      const armed: Array<unknown> = [];
      const planned: Array<TurnStartInput> = [];
      const planner =
        options.decision === null
          ? null
          : ({
              planTurnStart: (input: TurnStartInput) =>
                Effect.sync(() => {
                  planned.push(input);
                  return options.decision!;
                }),
            } as unknown as AccountTurnPlanner["Service"]);
      const layer = UsageLimitRecoveryWorker.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getRecoveryThreadIds: (kind) => {
                assert.strictEqual(kind, "account-waits");
                return Effect.succeed([]);
              },
              getLimitRecoveryCandidates: (query) =>
                Effect.sync(() => {
                  queries.push({ crossAccount: query.crossAccount });
                  return dispatched.length > 0 && options.declined !== true
                    ? []
                    : [{ ...options.candidate, latestRunModel: "gpt-5.1-codex" }];
                }),
              getLimitRecoveryWakeAt: () => Effect.succeed(null),
              hasRunInterruptRequest: () => Effect.succeed(options.stopped === true),
              getThread: () => Effect.succeed({ activeProviderThreadId: null } as never),
              getThreadRecords: () =>
                Effect.succeed({
                  thread: {
                    id: options.candidate.id,
                    projectId: ProjectId.make("project:limited"),
                    modelSelection: { instanceId: "codex", model: "gpt-5.1-codex" },
                  },
                  runs: [],
                  messages:
                    options.failedRunText === undefined
                      ? []
                      : [
                          {
                            id: "message:failed-run",
                            threadId: options.candidate.id,
                            runId: limitedRunId,
                            role: "user",
                            text: options.failedRunText,
                            attachments: [],
                          },
                        ],
                  providerThreads: [],
                  providerTurns: [],
                  turnItems: options.afterLimitedSwitch
                    ? [
                        {
                          type: "account_switch",
                          runId: limitedRunId,
                          switch: {
                            runId: limitedRunId,
                            reason: "limited",
                            fromAccountKey: AccountKey.make("account:main"),
                          },
                        },
                      ]
                    : [],
                } as never),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              dispatch: (command) =>
                Effect.sync(() => void dispatched.push(command)).pipe(
                  Effect.andThen(
                    options.dispatchFails === true ? Effect.fail("rejected" as const) : Effect.void,
                  ),
                ) as never,
            }),
            Layer.mock(Orchestrator.OrchestratorV2)({
              streamReactorEvents: (kind) => {
                assert.strictEqual(kind, "withTurnItems");
                return Stream.never;
              },
              autoArmLimitRecovery: (command) => Effect.sync(() => void armed.push(command)),
            }),
            Layer.mock(ServerSettings.ServerSettingsService)({
              getSettings: Effect.succeed({
                autoResumeLimitedThreads: options.autoResume,
                snoozeLimitedThreads: false,
                accountSwitching: { automatic: options.automatic ?? true },
                providerInstances: {},
                projectSettingsOverrides: {},
              } as never),
              streamChanges: Stream.never,
            }),
          ),
        ),
      );
      // Three ticks: a sweep that acted re-checks on the next one, and must not resend.
      yield* TestClock.adjust("15 seconds").pipe(
        Effect.provide(layer),
        Effect.provideService(AccountTurnPlannerSlot, { current: planner }),
      );
      return { queries, dispatched, armed, planned };
    });

  const unarmed = (resetAgoMs: number | null, failedAgoMs = HOUR_MS) => ({
    ...failedThread(failedAgoMs, resetAgoMs ?? 0),
    usageLimitResetAt:
      resetAgoMs === null ? null : DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
  });

  it.effect.each([
    { name: "no reset time and auto-resume off", resetAgoMs: null, autoResume: false },
    {
      name: "a reset that already passed and auto-resume on",
      resetAgoMs: HOUR_MS / 2,
      autoResume: true,
    },
  ])("continues once on another account now with $name", ({ resetAgoMs, autoResume }) =>
    Effect.gen(function* () {
      const result = yield* sweepOnce({
        candidate: unarmed(resetAgoMs),
        decision: move,
        autoResume,
      });
      assert.isTrue(result.queries.every((query) => query.crossAccount === true));
      assert.deepEqual(result.armed, []);
      assert.lengthOf(result.dispatched, 1);
      const command = result.dispatched[0]!;
      assert.strictEqual(command.type, "message.dispatch");
      if (command.type !== "message.dispatch") return;
      assert.strictEqual(command.usageLimitContinuationOfRunId, limitedRunId);
      assert.strictEqual(command.text, "Continue where you left off.");
      assert.deepEqual(command.dispatchMode, { type: "start_immediately" });
      assert.strictEqual(
        command.commandId,
        CommandId.make("limit-cross-account:thread:limited:run:limited"),
      );
      assert.strictEqual(command.messageId, "limit-cross-account:thread:limited:run:limited");
      assert.lengthOf(result.planned, 1);
      assert.strictEqual(result.planned[0]!.run.usageLimitContinuationOfRunId, limitedRunId);
    }),
  );

  it.effect.each([
    { name: "no reset time", resetAgoMs: null },
    { name: "a reset that passed since", resetAgoMs: 24 * HOUR_MS },
  ])(
    "does not move a failure that finished 25 hours ago, with $name and auto-resume on",
    ({ resetAgoMs }) =>
      Effect.gen(function* () {
        const result = yield* sweepOnce({
          candidate: unarmed(resetAgoMs, 25 * HOUR_MS),
          decision: move,
          autoResume: true,
        });
        assert.deepEqual(result.dispatched, []);
        assert.deepEqual(result.planned, []);
      }),
  );

  it.effect.each(["/compact", "  /Compact "])(
    "does not continue a failed compaction run (%j) on another account",
    (failedRunText) =>
      Effect.gen(function* () {
        const result = yield* sweepOnce({
          candidate: unarmed(null),
          decision: move,
          autoResume: false,
          failedRunText,
        });
        assert.deepEqual(result.dispatched, []);
        assert.deepEqual(result.planned, []);
      }),
  );

  it.effect("still continues a failed turn the owner asked for", () =>
    Effect.gen(function* () {
      const result = yield* sweepOnce({
        candidate: unarmed(null),
        decision: move,
        autoResume: false,
        failedRunText: "Fix the flaky test",
      });
      assert.lengthOf(result.dispatched, 1);
    }),
  );

  it.effect("does not move a failed run the user stopped, and arms it as today", () =>
    Effect.gen(function* () {
      const result = yield* sweepOnce({
        candidate: unarmed(HOUR_MS / 2),
        decision: move,
        autoResume: true,
        stopped: true,
      });
      assert.deepEqual(result.dispatched, []);
      assert.deepEqual(result.planned, []);
      assert.isAbove(result.armed.length, 0);
    }),
  );

  it.effect("arms as today and does not resend when the continuation is rejected", () =>
    Effect.gen(function* () {
      const result = yield* sweepOnce({
        candidate: unarmed(HOUR_MS / 2),
        decision: move,
        autoResume: true,
        declined: true,
        dispatchFails: true,
      });
      assert.lengthOf(result.dispatched, 1);
      assert.lengthOf(result.planned, 1);
      assert.isAbove(result.armed.length, 0);
    }),
  );

  it.effect("does not resend when the orchestrator declined the continuation", () =>
    Effect.gen(function* () {
      const result = yield* sweepOnce({
        candidate: unarmed(null),
        decision: move,
        autoResume: false,
        declined: true,
      });
      assert.lengthOf(result.dispatched, 1);
      assert.lengthOf(result.planned, 1);
    }),
  );

  it.effect.each([false, true])(
    "dispatches a waiting continuation once even without auto-resume (already moved: %s)",
    (afterLimitedSwitch) =>
      Effect.gen(function* () {
        const result = yield* sweepOnce({
          candidate: unarmed(null),
          decision: {
            _tag: "wait",
            wait: {
              reason: "limit",
              accountKey: null,
              until: null,
              canSpendKept: false,
            },
          },
          autoResume: false,
          afterLimitedSwitch,
        });
        assert.deepEqual(result.dispatched, [
          {
            type: "message.dispatch",
            commandId: CommandId.make("limit-cross-account:thread:limited:run:limited"),
            messageId: MessageId.make("limit-cross-account:thread:limited:run:limited"),
            threadId: ThreadId.make("thread:limited"),
            usageLimitContinuationOfRunId: limitedRunId,
            text: "Continue where you left off.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "agent",
            creationSource: "server",
          },
        ]);
        assert.deepEqual(result.armed, []);
        assert.lengthOf(result.planned, 1);
      }),
  );

  it.effect("arms as today when the failed run is the first run after a limited switch", () =>
    Effect.gen(function* () {
      const result = yield* sweepOnce({
        candidate: unarmed(HOUR_MS / 2),
        decision: move,
        autoResume: true,
        afterLimitedSwitch: true,
      });
      assert.deepEqual(result.dispatched, []);
      assert.isAbove(result.armed.length, 0);
    }),
  );

  it.effect("arms as today when the planner keeps the thread where it is", () =>
    Effect.gen(function* () {
      const result = yield* sweepOnce({
        candidate: unarmed(HOUR_MS / 2),
        decision: { _tag: "stay" },
        autoResume: true,
      });
      assert.deepEqual(result.dispatched, []);
      assert.isAbove(result.armed.length, 0);
    }),
  );

  it.effect.each([
    { name: "there is no planner", decision: null, automatic: true },
    { name: "automatic switching is off", decision: move, automatic: false },
  ])("arms as today when $name", ({ decision, automatic }) =>
    Effect.gen(function* () {
      const result = yield* sweepOnce({
        candidate: unarmed(HOUR_MS / 2),
        decision,
        automatic,
        autoResume: true,
      });
      assert.isTrue(result.queries.every((query) => query.crossAccount !== true));
      assert.deepEqual(result.dispatched, []);
      assert.isAbove(result.armed.length, 0);
    }),
  );
});
