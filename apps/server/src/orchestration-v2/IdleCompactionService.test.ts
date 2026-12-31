import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  IDLE_COMPACTION_TEXT,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EventSink from "./EventSink.ts";
import { CoordinatorThread } from "./IdleCompaction.ts";
import * as IdleCompactionService from "./IdleCompactionService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

const NOW_MS = Date.parse("2026-10-19T12:00:00.000Z");
const MINUTE_MS = 60_000;
const at = (offset = 0) => DateTime.makeUnsafe(NOW_MS + offset);
const chiefId = ThreadId.make("chief-thread");
const otherId = ThreadId.make("other-thread");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-opus-5-5" };

/** A Claude thread whose only run completed at `NOW_MS` with a large context. */
function seedThread(
  threadId: ThreadId,
  input: { readonly cacheExpiresInMs?: number | undefined } = {},
): Array<OrchestrationV2DomainEvent> {
  const runId = RunId.make(`${threadId}:run`);
  const messageId = MessageId.make(`${threadId}:message`);
  const nodeId = NodeId.make(`${threadId}:node`);
  const providerThreadId = ProviderThreadId.make(`${threadId}:provider-thread`);
  const event = { threadId, occurredAt: at() };
  return [
    {
      ...event,
      id: EventId.make(`${threadId}:thread-created`),
      type: "thread.created",
      payload: {
        id: threadId,
        projectId: ProjectId.make("project"),
        title: "Quiet thread",
        createdBy: "user",
        creationSource: "web",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThreadId,
        lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
        forkedFrom: null,
        createdAt: at(-MINUTE_MS),
        updatedAt: at(),
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: at(),
        deletedAt: null,
      },
    },
    {
      ...event,
      id: EventId.make(`${threadId}:provider-thread-updated`),
      type: "provider-thread.updated",
      payload: {
        id: providerThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: nodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: at(-MINUTE_MS),
        updatedAt: at(),
      },
    },
    {
      ...event,
      id: EventId.make(`${threadId}:message-updated`),
      type: "message.updated",
      payload: {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: "What is left to do?",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
      },
    },
    {
      ...event,
      id: EventId.make(`${threadId}:run-created`),
      type: "run.created",
      runId,
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: null,
        status: "completed",
        requestedAt: at(-MINUTE_MS),
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        checkpointId: null,
        contextHandoffId: null,
      },
    },
    {
      ...event,
      id: EventId.make(`${threadId}:turn-updated`),
      type: "provider-turn.updated",
      payload: {
        id: ProviderTurnId.make(`${threadId}:turn`),
        providerThreadId,
        nodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        tokenUsage: {
          usedTokens: 250_000,
          ...(input.cacheExpiresInMs === undefined
            ? {}
            : { promptCacheExpiresAt: DateTime.formatIso(at(input.cacheExpiresInMs)) }),
          updatedAt: DateTime.formatIso(at()),
        },
      },
    },
  ];
}

const completedRunUpdate = Effect.fnUntraced(function* (threadId: ThreadId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const run = (yield* projections.getThreadProjection(threadId)).runs[0]!;
  yield* sink.write({
    events: [
      {
        id: EventId.make(`${threadId}:run-completed`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: at(),
        payload: run,
      },
    ],
  });
});

/** Lets the service's fibers finish the work that the last event or clock step released. */
const settle = Effect.gen(function* () {
  for (let index = 0; index < 200; index++) yield* Effect.yieldNow;
});

const advanceTo = (minutes: number, offsetMs = 0) =>
  Effect.gen(function* () {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    yield* TestClock.adjust(NOW_MS + minutes * MINUTE_MS + offsetMs - now);
    yield* settle;
  });

const sentCompactions = Effect.fnUntraced(function* (threadId: ThreadId) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const { messages, runs } = yield* projections.getThreadProjection(threadId);
  return runs.filter(
    (run) => messages.find((message) => message.id === run.userMessageId)?.text === "/compact",
  ).length;
});

const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("claudeAgent"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("no provider session expected"),
} as unknown as Parameters<typeof ProviderAdapterRegistry.layerFromAdapters>[0][number];

const noScheduledTasks = Layer.succeed(ScheduledTaskService.ScheduledTaskService, {
  findSettled: () => Effect.succeed(null),
} as unknown as ScheduledTaskService.ScheduledTaskService["Service"]);

/** The real orchestrator, so a compaction that its send-time recheck drops adds no run. */
function runtime(settings: Partial<ServerSettingsValue>) {
  return Layer.mergeAll(
    ProviderReplayHarness.layerWithRegistry(
      { name: "chief-compaction" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false, settings },
    ),
    ServerSettings.layerTest(settings),
    noScheduledTasks,
  );
}

const startService = Effect.gen(function* () {
  const service = yield* IdleCompactionService.make;
  yield* service.start();
  yield* settle;
});

describe("Chief compaction", () => {
  it.effect.each([
    { label: "a 5 minute cache", mode: "off", cacheExpiresInMs: 5 * MINUTE_MS, due: 30 },
    { label: "a 60 minute cache", mode: "onReturn", cacheExpiresInMs: 60 * MINUTE_MS, due: 58 },
    { label: "an expired cache", mode: "beforeCacheExpires", cacheExpiresInMs: 0, due: 30 },
    { label: "an unknown expiry", mode: "off", due: 30 },
  ] as const)("compacts once, when due, with $label under mode $mode", (test) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({ events: seedThread(chiefId, test) });
        yield* startService;
        yield* completedRunUpdate(chiefId);
        yield* settle;
        yield* advanceTo(test.due, -1);
        expect(yield* sentCompactions(chiefId)).toBe(0);
        yield* advanceTo(test.due);
        expect(yield* sentCompactions(chiefId)).toBe(1);
        yield* advanceTo(test.due + 120);
        expect(yield* sentCompactions(chiefId)).toBe(1);
      }).pipe(Effect.provide(runtime({ idleCompaction: test.mode, chiefThreadId: chiefId })));
    }),
  );

  it.effect("starts counting again from a message the person sent at minute 29", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({ events: seedThread(chiefId) });
        yield* startService;
        yield* advanceTo(29);
        // A message that never got a run, such as a queued one the person removed.
        yield* sink.write({
          events: [
            {
              id: EventId.make("late-message"),
              type: "message.updated",
              threadId: chiefId,
              occurredAt: at(29 * MINUTE_MS),
              payload: {
                id: MessageId.make("late-message"),
                threadId: chiefId,
                runId: null,
                nodeId: NodeId.make("late-node"),
                role: "user",
                text: "One more thing",
                attachments: [],
                streaming: false,
                createdBy: "user",
                creationSource: "web",
                createdAt: at(29 * MINUTE_MS),
                updatedAt: at(29 * MINUTE_MS),
              },
            },
          ],
        });
        yield* advanceTo(59, -1);
        expect(yield* sentCompactions(chiefId)).toBe(0);
        yield* advanceTo(59);
        expect(yield* sentCompactions(chiefId)).toBe(1);
      }).pipe(Effect.provide(runtime({ chiefThreadId: chiefId })));
    }),
  );

  it.effect("drops a send that arrives before Chief's compaction is due", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        // Warm for an hour, so only Chief's own rule can refuse this.
        yield* sink.write({
          events: seedThread(chiefId, { cacheExpiresInMs: 60 * MINUTE_MS }),
        });
        yield* advanceTo(10);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("early"),
          messageId: MessageId.make("early"),
          threadId: chiefId,
          text: IDLE_COMPACTION_TEXT,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          idleCompaction: "beforeCacheExpires",
          dispatchMode: { type: "start_immediately" },
        });
        expect(yield* sentCompactions(chiefId)).toBe(0);
      }).pipe(Effect.provide(runtime({ chiefThreadId: chiefId })));
    }),
  );

  it.effect("does not compact while Chief waits for an answer", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({ events: seedThread(chiefId) });
        yield* startService;
        yield* sink.write({
          events: [
            {
              id: EventId.make("asked"),
              type: "runtime-request.updated",
              threadId: chiefId,
              occurredAt: at(),
              payload: {
                id: RuntimeRequestId.make("request"),
                nodeId: NodeId.make(`${chiefId}:node`),
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "not_resumable", reason: "test" },
                createdAt: at(),
                resolvedAt: null,
              },
            },
          ],
        });
        yield* advanceTo(120);
        expect(yield* sentCompactions(chiefId)).toBe(0);
      }).pipe(Effect.provide(runtime({ chiefThreadId: chiefId })));
    }),
  );

  it.effect("sends once for a run across restarts", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({ events: seedThread(chiefId) });
        // No completion event: a restarted server only has what is stored.
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* startService;
            yield* advanceTo(10);
          }),
        );
        yield* advanceTo(45);
        expect(yield* sentCompactions(chiefId)).toBe(0);
        yield* Effect.scoped(startService);
        expect(yield* sentCompactions(chiefId)).toBe(1);
        yield* startService;
        yield* advanceTo(240);
        expect(yield* sentCompactions(chiefId)).toBe(1);
      }).pipe(Effect.provide(runtime({ chiefThreadId: chiefId })));
    }),
  );

  it.effect.each([
    { label: "the coordinator", coordinator: chiefId, chiefThreadId: chiefId },
    { label: "not Chief and the mode is on return", coordinator: null, chiefThreadId: otherId },
  ] as const)("does not compact a thread that is $label", (test) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({ events: seedThread(chiefId, { cacheExpiresInMs: 60 * MINUTE_MS }) });
        yield* startService;
        yield* completedRunUpdate(chiefId);
        yield* settle;
        yield* advanceTo(240);
        expect(yield* sentCompactions(chiefId)).toBe(0);
      }).pipe(
        Effect.provide(runtime({ idleCompaction: "onReturn", chiefThreadId: test.chiefThreadId })),
        Effect.provideService(CoordinatorThread, { read: Effect.succeed(test.coordinator) }),
      );
    }),
  );

  it.effect("sets the timer of a thread when it becomes Chief", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const dispatched: Array<string> = [];
      // The orchestrator keeps its own settings copy, so record what the service sends instead.
      const base = runtime({});
      const recorder = Layer.effect(
        Orchestrator.OrchestratorV2,
        Effect.map(Orchestrator.OrchestratorV2, (orchestrator) =>
          Orchestrator.OrchestratorV2.of({
            ...orchestrator,
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command.commandId);
                return { sequence: 1, storedEvents: [] };
              }),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* sink.write({ events: seedThread(otherId) });
        yield* startService;
        yield* advanceTo(10);
        yield* settings.updateSettings({ chiefThreadId: otherId });
        yield* settle;
        yield* advanceTo(30, -1);
        expect(dispatched).toEqual([]);
        yield* advanceTo(30);
        expect(dispatched).toEqual([
          CommandId.make(`server:idle-compact:${otherId}:${otherId}:run`),
        ]);
      }).pipe(Effect.provide(recorder.pipe(Layer.provideMerge(base))));
    }),
  );
});
