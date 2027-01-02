import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  EventId,
  NodeId,
  ProviderTurnId,
  ProviderThreadId,
  ProjectId,
  RunId,
  ThreadId,
  MessageId,
} from "@t3tools/contracts/baseSchemas";
import { CoordinatorError, type DispatchRunView } from "@t3tools/contracts/coordinator";
import { JARVIS_THREAD_TAG } from "@t3tools/contracts/jarvis";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, describe, it } from "@effect/vitest";
import { isRunFinished } from "@t3tools/shared/coordinator";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { DriverBudgets } from "../chief/services.ts";
import * as Budgets from "./DriverBudgets.ts";
import { budgetChanges } from "./budgetWatch.ts";

import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { importedMessageEvents } from "../orchestration-v2/importedHistory.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { choosingChief } from "../chief/chiefWatchHandover.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { PullRequestService } from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CoordinatorDirectory from "./CoordinatorDirectory.ts";
import { CoordinatorRunThreadsSlot } from "./CoordinatorRunThreads.ts";
import { ThreadRoleSlot } from "./ThreadRole.ts";
import * as UsageLedgerStore from "../usage/ledger/UsageLedgerStore.ts";
import { ledgerPass, recordUsage, usageTestLayer } from "./CoordinatorUsage.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CoordinatorRegistry, layer as registryLayer } from "./CoordinatorRegistry.ts";

const START = "2026-12-13T10:00:00.000Z";
const coordinator = ThreadId.make("thread:coordinator");
const worker = ThreadId.make("thread:worker");
const WORKTREE = "/work/rucode-worker";
const provider = ProviderInstanceId.make("claudeAgent");

const infra = Layer.mergeAll(EventSink.layer, CoordinatorStore.layer, usageTestLayer).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const testLayer = registryLayer.pipe(Layer.provideMerge(infra));

// A real driver yields while it reads; without a yield here the reads of two builds never interleave.
const yieldingSegmentReads = Layer.effect(
  CoordinatorStore.CoordinatorStore,
  Effect.map(CoordinatorStore.CoordinatorStore, (real) => ({
    ...real,
    listStageSegments: ((input) =>
      real
        .listStageSegments(input)
        .pipe(Effect.tap(() => Effect.yieldNow))) as typeof real.listStageSegments,
    listOpenStageSegments: (() =>
      real
        .listOpenStageSegments()
        .pipe(Effect.tap(() => Effect.yieldNow))) as typeof real.listOpenStageSegments,
  })),
);

const probe = {
  afterFactRead: Effect.void as Effect.Effect<void>,
  parkedWrite: null as {
    reached: Deferred.Deferred<void>;
    release: Deferred.Deferred<void>;
  } | null,
  threadSegmentReads: 0,
  bulkSegmentReads: 0,
};

/** Lets a test run code between a build's fact read and its lock, park a fact write, and count segment reads. */
const observedStore = Layer.effect(
  CoordinatorStore.CoordinatorStore,
  Effect.map(CoordinatorStore.CoordinatorStore, (real) => ({
    ...real,
    listFacts: (() =>
      real.listFacts().pipe(
        Effect.tap(() => {
          const run = probe.afterFactRead;
          probe.afterFactRead = Effect.void;
          return run;
        }),
      )) as typeof real.listFacts,
    putFact: ((fact) => {
      const parked = probe.parkedWrite;
      return parked === null
        ? real.putFact(fact)
        : Deferred.succeed(parked.reached, undefined).pipe(
            Effect.andThen(Deferred.await(parked.release)),
            Effect.andThen(real.putFact(fact)),
          );
    }) as typeof real.putFact,
    listStageSegments: ((input) => {
      if (input.threadId !== undefined) probe.threadSegmentReads++;
      return real.listStageSegments(input);
    }) as typeof real.listStageSegments,
    listOpenStageSegments: (() => {
      probe.bulkSegmentReads++;
      return real.listOpenStageSegments();
    }) as typeof real.listOpenStageSegments,
  })),
);
const observedLayer = registryLayer.pipe(
  Layer.provideMerge(observedStore),
  Layer.provideMerge(infra),
);

const threadCreated = (id: ThreadId, worktreePath: string | null) => {
  const now = DateTime.makeUnsafe(START);
  return {
    type: "thread.created",
    id: EventId.make(`event:${id}:created`),
    threadId: id,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id,
      projectId: ProjectId.make("project:coordinator"),
      title: `Title of ${id}`,
      providerInstanceId: provider,
      modelSelection: { instanceId: provider, model: "claude-opus-5-5" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  } satisfies OrchestrationV2DomainEvent;
};

const dispatchRun = (overrides: Partial<DispatchRunView>): DispatchRunView => ({
  run: "r-test",
  part: "coord-core",
  initiative: "coordinator",
  wave: 2,
  dir: WORKTREE,
  role: "wave-run",
  state: "open",
  phases: { total: 3, passed: 1, failed: 0 },
  lastRowAt: START,
  everySeconds: 60,
  outcome: null,
  gate: null,
  openDecisions: [],
  resolvedDecisions: [],
  silenceConfirmed: null,
  ...overrides,
});

/** The coordinator thread and one worker thread in a worktree, overseen at START. */
const setup = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse(START));
  const sink = yield* EventSink.EventSinkV2;
  yield* sink.write({
    events: [threadCreated(coordinator, null), threadCreated(worker, WORKTREE)],
  });
  const registry = yield* CoordinatorRegistry;
  yield* registry.setCoordinatorThread(coordinator);
  yield* registry.oversee({ threadId: worker, reason: "marked-by-person", createdBy: "person" });
  return registry;
});

const chief = ThreadId.make("thread:chief");
const here = EnvironmentId.make("here");
const elsewhere = EnvironmentId.make("elsewhere");
const linkedSender = {
  environmentId: elsewhere,
  threadId: coordinator,
  title: "Remote coordinator",
};
const environmentLayer = Layer.succeed(ServerEnvironment, {
  getEnvironmentId: Effect.succeed(here),
  getDescriptor: Effect.die("getDescriptor is not read here"),
});
const roleLayer = testLayer.pipe(Layer.provide(environmentLayer));

const sourceThread = (threadId: ThreadId, environmentId = here) => ({
  environmentId,
  threadId,
  title: "Source",
  file: "/work/handoff.md",
});

type OpeningSender = Pick<
  OrchestrationV2ConversationMessage,
  "createdBy" | "creationSource" | "senderThreadId" | "linkedSender"
>;
const personMessage = { createdBy: "user", creationSource: "web" } as const;
const agentOrigin = { createdBy: "agent", creationSource: "mcp" } as const;
const agentMessage = { ...agentOrigin, senderThreadId: coordinator };
const systemMessage = { createdBy: "system", creationSource: "server" } as const;

const roleThread = (id: ThreadId, fields: Partial<OrchestrationV2AppThread> = {}) => {
  const event = threadCreated(id, null);
  return { ...event, payload: { ...event.payload, ...fields } };
};

const runAndOpening = (threadId: ThreadId, ordinal: number, sender: OpeningSender) => {
  const at = DateTime.makeUnsafe(START);
  const runId = RunId.make(`${threadId}:run:${ordinal}`);
  const messageId = MessageId.make(`${threadId}:opening:${ordinal}`);
  return [
    {
      type: "message.updated",
      id: EventId.make(`event:${messageId}`),
      threadId,
      runId,
      occurredAt: at,
      payload: {
        ...sender,
        id: messageId,
        threadId,
        runId,
        nodeId: null,
        role: "user",
        text: "Start work.",
        attachments: [],
        streaming: false,
        createdAt: at,
        updatedAt: at,
      },
    },
    {
      type: "run.created",
      id: EventId.make(`event:${runId}`),
      threadId,
      runId,
      occurredAt: at,
      payload: {
        id: runId,
        threadId,
        ordinal,
        providerInstanceId: provider,
        modelSelection: { instanceId: provider, model: "claude-opus-5-5" },
        providerThreadId: null,
        userMessageId: messageId,
        rootNodeId: null,
        activeAttemptId: null,
        status: "queued",
        queuePosition: ordinal,
        requestedAt: at,
        startedAt: null,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
  ] as const satisfies ReadonlyArray<OrchestrationV2DomainEvent>;
};

describe("CoordinatorRegistry thread roles", () => {
  it.effect("identifies Chief, the coordinator and helpers before they have run records", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const slot = yield* ThreadRoleSlot;
      const resolve = slot.current!;
      const child = roleThread(ThreadId.make("helper")).payload;
      const lineage = { ...child.lineage, parentThreadId: coordinator, rootThreadId: coordinator };
      const tags = [JARVIS_THREAD_TAG];
      assert.strictEqual(yield* resolve(roleThread(chief, { tags }).payload), "chief");
      assert.strictEqual(yield* resolve(roleThread(coordinator, { tags }).payload), "coordinator");
      assert.strictEqual(
        yield* resolve({ ...child, createdBy: "system", lineage, tags }),
        "helper",
      );
      assert.strictEqual(
        yield* resolve({
          ...child,
          createdBy: "agent",
          lineage: { ...lineage, relationshipToParent: "subagent" },
        }),
        "helper",
      );
      assert.strictEqual(
        yield* resolve({ ...child, createdBy: "agent", delegatedFrom: linkedSender }),
        "helper",
      );
      yield* registry.setCoordinatorThread(null);
      assert.isNull(yield* resolve(roleThread(coordinator).payload));
    }).pipe(
      Effect.provide(
        roleLayer.pipe(Layer.provide(ServerSettings.layerTest({ chiefThreadId: chief }))),
      ),
    ),
  );

  const launches: ReadonlyArray<{
    readonly name: string;
    readonly thread: NonNullable<Parameters<typeof roleThread>[1]>;
    readonly opening: OpeningSender;
    readonly history?: boolean;
    readonly expected: "own-chat" | "agent-chat";
  }> = [
    {
      name: "automatic New thread",
      thread: systemMessage,
      opening: personMessage,
      expected: "own-chat",
    },
    {
      name: "workflow agent",
      thread: {
        ...systemMessage,
        lineage: {
          rootThreadId: worker,
          parentThreadId: null,
          relationshipToParent: null,
          workflowStep: true,
        },
        workflowRun: {
          environmentId: here,
          runId: "workflow-run",
          workflow: "Review",
          step: "Inspect",
        },
      },
      opening: systemMessage,
      expected: "agent-chat",
    },
    {
      name: "driver before its launch is registered",
      thread: { ...agentOrigin, launchedFrom: { threadId: coordinator } },
      opening: agentMessage,
      expected: "agent-chat",
    },
    {
      name: "continued Claude history",
      thread: { ...systemMessage, historyOrigin: "v1_import" },
      opening: personMessage,
      history: true,
      expected: "own-chat",
    },
    {
      name: "move with copied user history",
      thread: { ...agentOrigin, historyOrigin: "v1_import" },
      opening: { ...agentOrigin, linkedSender },
      history: true,
      expected: "agent-chat",
    },
    {
      name: "linked server launch",
      thread: {
        ...agentOrigin,
        launchedFrom: { ...linkedSender, coordinates: true },
      },
      opening: { ...agentOrigin, linkedSender },
      expected: "agent-chat",
    },
    {
      name: "local sender on a user-authored opening",
      thread: personMessage,
      opening: { ...personMessage, senderThreadId: coordinator },
      expected: "agent-chat",
    },
    {
      name: "linked sender on a user-authored opening",
      thread: personMessage,
      opening: { ...personMessage, linkedSender },
      expected: "agent-chat",
    },
  ];

  it.effect.each(launches)(
    "uses the first run for $name",
    ({ thread, opening, history, expected }) =>
      Effect.gen(function* () {
        const { current: resolve } = yield* ThreadRoleSlot;
        const sink = yield* EventSink.EventSinkV2;
        const created = roleThread(worker, thread);
        yield* sink.write({
          events: [
            created,
            ...(history
              ? importedMessageEvents({
                  prefix: "role-test",
                  threadId: worker,
                  index: 0,
                  message: {
                    role: "user",
                    text: "Copied history",
                    createdAt: "2026-12-12T10:00:00.000Z",
                  },
                })
              : []),
          ],
        });
        assert.isNull(yield* resolve!(created.payload));
        yield* sink.write({ events: runAndOpening(worker, 1, opening) });
        assert.strictEqual(yield* resolve!(created.payload), expected);
      }).pipe(Effect.provide(roleLayer)),
  );

  it.effect("treats a daily Jarvis chat with a system opening as the person's own chat", () =>
    Effect.gen(function* () {
      const { current: resolve } = yield* ThreadRoleSlot;
      const sink = yield* EventSink.EventSinkV2;
      const daily = roleThread(worker, { ...systemMessage, tags: [JARVIS_THREAD_TAG] });
      yield* sink.write({
        events: [
          daily,
          ...runAndOpening(worker, 1, systemMessage),
          ...runAndOpening(worker, 2, personMessage),
        ],
      });
      assert.strictEqual(yield* resolve!(daily.payload), "own-chat");
    }).pipe(Effect.provide(roleLayer)),
  );

  it.effect.each([
    { opening: personMessage, later: agentMessage, expected: "own-chat" },
    { opening: agentMessage, later: personMessage, expected: "agent-chat" },
  ] as const)(
    "keeps $expected after a later run from another sender",
    ({ opening, later, expected }) =>
      Effect.gen(function* () {
        yield* setup;
        const { current: resolve } = yield* ThreadRoleSlot;
        const sink = yield* EventSink.EventSinkV2;
        yield* sink.write({
          events: [...runAndOpening(worker, 2, later), ...runAndOpening(worker, 1, opening)],
        });
        assert.strictEqual(yield* resolve!(roleThread(worker).payload), expected);
      }).pipe(Effect.provide(roleLayer)),
  );

  it.effect.each([
    { name: "own chat", original: personMessage, handoff: agentMessage, expected: "own-chat" },
    { name: "driver", original: agentMessage, handoff: personMessage, expected: "agent-chat" },
    {
      name: "daily Jarvis chat",
      original: systemMessage,
      handoff: agentMessage,
      tags: [JARVIS_THREAD_TAG],
      expected: "own-chat",
    },
  ] as const)(
    "inherits the origin of a fresh handoff from a $name and of its successor",
    ({ original, handoff, tags, expected }) =>
      Effect.gen(function* () {
        const { current: resolve } = yield* ThreadRoleSlot;
        const sink = yield* EventSink.EventSinkV2;
        const first = roleThread(ThreadId.make("fresh"), { handedOffFrom: sourceThread(worker) });
        const second = roleThread(ThreadId.make("fresh-again"), {
          handedOffFrom: sourceThread(first.threadId),
        });
        yield* sink.write({
          events: [
            roleThread(worker, { ...original, ...(tags ? { tags } : {}) }),
            ...runAndOpening(worker, 1, original),
            first,
            ...runAndOpening(first.threadId, 1, handoff),
            second,
            ...runAndOpening(second.threadId, 1, handoff),
          ],
        });
        assert.strictEqual(yield* resolve!(second.payload), expected);
        assert.strictEqual(yield* resolve!(first.payload), expected);
      }).pipe(Effect.provide(roleLayer)),
  );

  it.effect.each([
    { name: "missing local source", source: sourceThread(worker), expected: null },
    { name: "repeated source id", source: sourceThread(coordinator), expected: null },
    {
      name: "cycle through another chat",
      source: sourceThread(worker),
      cycle: true,
      expected: null,
    },
    {
      name: "source on a linked server",
      source: sourceThread(coordinator, elsewhere),
      expected: "agent-chat",
    },
  ] as const)("resolves a handoff with $name", (row) =>
    Effect.gen(function* () {
      const { current: resolve } = yield* ThreadRoleSlot;
      const sink = yield* EventSink.EventSinkV2;
      const handedOff = roleThread(coordinator, { handedOffFrom: row.source });
      yield* sink.write({
        events: [
          ...("cycle" in row
            ? [roleThread(worker, { handedOffFrom: sourceThread(coordinator) })]
            : []),
          handedOff,
          ...runAndOpening(coordinator, 1, agentMessage),
        ],
      });
      assert.strictEqual(yield* resolve!(handedOff.payload), row.expected);
    }).pipe(Effect.provide(roleLayer)),
  );

  it.effect.each(["handoff source read", "run read", "message read", "missing message"] as const)(
    "retries after a failed or incomplete %s and caches the resolved origin",
    (failure) =>
      Effect.gen(function* () {
        let reads = 0;
        const opening = runAndOpening(worker, 1, personMessage);
        const error = new ProjectionStore.ProjectionStoreReadError({ threadId: worker });
        const projectionWithFailure = Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.map(ProjectionStore.ProjectionStoreV2, (real) => ({
            ...real,
            findThread: (threadId) => {
              assert.strictEqual(threadId, worker);
              return failure === "handoff source read" && reads++ === 0
                ? Effect.fail(error)
                : real.findThread(threadId);
            },
            getThreadRecords: (threadId, fields, filter) => {
              assert.strictEqual(threadId, worker);
              assert.deepStrictEqual<ReadonlyArray<string>>(fields, ["runs"]);
              return failure === "run read" && reads++ === 0
                ? Effect.fail(error)
                : real.getThreadRecords(threadId, fields, filter);
            },
            getMessagesById: (threadId, ids) => {
              assert.strictEqual(threadId, worker);
              assert.deepStrictEqual(ids, [opening[1].payload.userMessageId]);
              if (failure === "message read" && reads++ === 0) return Effect.fail(error);
              if (failure === "missing message" && reads++ === 0) return Effect.succeed(new Map());
              return real.getMessagesById(threadId, ids);
            },
          })),
        );
        const layer = registryLayer.pipe(
          Layer.provideMerge(projectionWithFailure),
          Layer.provideMerge(infra),
          Layer.provide(environmentLayer),
        );
        yield* Effect.gen(function* () {
          const { current: resolve } = yield* ThreadRoleSlot;
          const sink = yield* EventSink.EventSinkV2;
          const created = roleThread(worker);
          const handedOff = roleThread(coordinator, { handedOffFrom: sourceThread(worker) });
          yield* sink.write({
            events: [
              created,
              ...opening,
              handedOff,
              ...runAndOpening(coordinator, 1, agentMessage),
            ],
          });
          const target = failure === "handoff source read" ? handedOff : created;
          assert.isNull(yield* resolve!(target.payload));
          assert.strictEqual(yield* resolve!(target.payload), "own-chat");
          assert.strictEqual(yield* resolve!(target.payload), "own-chat");
          assert.strictEqual(reads, 2);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each([null, () => Effect.succeed("helper" as const)])(
    "restores the previous role resolver when the registry closes (%s)",
    (previous) => {
      const slot = { current: previous };
      return Effect.gen(function* () {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { current: resolve } = yield* ThreadRoleSlot;
            assert.notStrictEqual(resolve, previous);
            assert.isNull(yield* resolve!(roleThread(worker).payload));
          }).pipe(Effect.provide(roleLayer)),
        );
        assert.strictEqual(slot.current, previous);
      }).pipe(Effect.provideService(ThreadRoleSlot, slot));
    },
  );
});

const stageOf = (registry: CoordinatorRegistry["Service"]) =>
  registry.record(worker).pipe(Effect.map((record) => record.stage.value));

const report = (stage: "building" | "testing" | "done" | "ready-to-merge") => ({
  stage,
  update: `now ${stage}`,
  needs: "nothing" as const,
});

const turnEvent = (model: string, input: number, output: number) =>
  ({
    type: "provider-turn.updated",
    id: EventId.make(`event:turn:${model}`),
    threadId: worker,
    occurredAt: DateTime.makeUnsafe("2026-12-13T10:15:00Z"),
    payload: {
      id: ProviderTurnId.make(`turn:${model}`),
      providerThreadId: ProviderThreadId.make("provider-thread:worker"),
      nodeId: NodeId.make("node:worker"),
      runAttemptId: null,
      nativeTurnRef: null,
      ordinal: 1,
      status: "completed",
      startedAt: DateTime.makeUnsafe(START),
      completedAt: DateTime.makeUnsafe("2026-12-13T10:15:00Z"),
      model,
      turnTokenUsage: {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: input,
        outputTokens: output,
      },
    },
  }) satisfies OrchestrationV2DomainEvent;

/** Ingest handles events in order, so seeing this one means the turns before it are priced. */
const personSays = (now: DateTime.Utc) =>
  ({
    type: "message.updated",
    id: EventId.make("event:after-turn"),
    threadId: worker,
    occurredAt: now,
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: MessageId.make("message:after-turn"),
      threadId: worker,
      runId: null,
      nodeId: null,
      role: "user",
      text: "Continue",
      attachments: [],
      streaming: false,
      createdAt: now,
      updatedAt: now,
    },
  }) satisfies OrchestrationV2DomainEvent;

const planned60 = "1970-01-01T01:00:00.000Z";

const LONG_REQUESTS_USD = (164 * (20_000 * 4 + 280_000 * 0.2 + 1_000 * 15)) / 1e6;
const SHORT_REQUESTS_USD = (112 * (10_000 * 2 + 90_000 * 0.1 + 1_000 * 10)) / 1e6;
const PER_REQUEST_USD = LONG_REQUESTS_USD + SHORT_REQUESTS_USD;
const BASE_RATE_USD =
  ((164 * 20_000 + 112 * 10_000) * 2 +
    (164 * 280_000 + 112 * 90_000) * 0.1 +
    (164 + 112) * 1_000 * 10) /
  1e6;

const summedTurn = (step: number) => {
  const event = turnEvent("gpt-6.2-sol", 60_400_000, 276_000);
  return {
    ...event,
    id: EventId.make(`event:summed-turn:${step}`),
    payload: {
      ...event.payload,
      turnTokenUsage: { ...event.payload.turnTokenUsage, cachedInputTokens: 56_000_000 },
    },
  };
};

const pricedTurn = (registry: CoordinatorRegistry["Service"], step: number) =>
  Effect.gen(function* () {
    const marker = yield* registry.changes.pipe(
      Stream.filter((change) => change.kind === "person-message"),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
    const message = personSays(yield* DateTime.now);
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        summedTurn(step),
        {
          ...message,
          id: EventId.make(`event:after-turn:${step}`),
          payload: { ...message.payload, id: MessageId.make(`message:after-turn:${step}`) },
        },
      ],
    });
    yield* Fiber.join(marker);
    return (yield* registry.record(worker)).spend.value!.usd;
  });

const nextChange = (registry: CoordinatorRegistry["Service"]) =>
  registry.changes.pipe(
    Stream.filter((change) => change.kind === "record-changed"),
    Stream.runHead,
    Effect.forkScoped({ startImmediately: true }),
  );

const ledgerDown = { value: false };
const failingLedger = Layer.effect(
  UsageLedgerStore.UsageLedgerStore,
  Effect.map(UsageLedgerStore.UsageLedgerStore, (real) => ({
    ...real,
    threadCosts: (wanted: Parameters<typeof real.threadCosts>[0]) =>
      ledgerDown.value
        ? Effect.fail(new UsageLedgerStore.UsageLedgerUnavailableError({ reason: "openFailed" }))
        : real.threadCosts(wanted),
  })),
);

it.effect("keeps a turn's base-rate estimate until the ledger has read it, then the ledger's", () =>
  Effect.gen(function* () {
    ledgerDown.value = false;
    const registry = yield* setup;
    yield* recordUsage(SHORT_REQUESTS_USD, { at: "2026-12-13T10:05:00.000Z", threadId: worker });
    const first = yield* nextChange(registry);
    yield* registry.start();
    yield* Fiber.join(first);
    ledgerPass.at = DateTime.makeUnsafe("2026-12-13T10:10:00.000Z");
    assert.closeTo(yield* pricedTurn(registry, 1), BASE_RATE_USD, 1e-9);
    ledgerDown.value = true;
    assert.closeTo(yield* pricedTurn(registry, 2), BASE_RATE_USD, 1e-9);
    ledgerDown.value = false;
    yield* recordUsage(LONG_REQUESTS_USD, { at: "2026-12-13T10:14:00.000Z", threadId: worker });
    ledgerPass.at = DateTime.makeUnsafe("2026-12-13T10:20:00.000Z");
    const read = yield* nextChange(registry);
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(read);
    assert.closeTo((yield* registry.record(worker)).spend.value!.usd, PER_REQUEST_USD, 1e-9);
    ledgerDown.value = true;
    assert.closeTo(yield* pricedTurn(registry, 3), PER_REQUEST_USD, 1e-9);
  }).pipe(
    Effect.provide(registryLayer.pipe(Layer.provide(failingLedger), Layer.provideMerge(infra))),
  ),
);

it.effect("lowers an estimate to what the ledger read, and a figure stored before a restart", () =>
  Effect.gen(function* () {
    const registry = yield* setup;
    yield* (yield* CoordinatorStore.CoordinatorStore).putFact({
      threadId: worker,
      factKey: "spend",
      value: {
        usd: 32.94,
        ceilingUsd: null,
        ceilingSource: null,
        driverUsd: 32.94,
        helpersUsd: 0,
        unpricedTurns: 0,
      },
      source: "usage-pricing",
      budgetSeconds: 600,
      observedAt: START,
    });
    yield* recordUsage(PER_REQUEST_USD, { at: "2026-12-13T10:05:00.000Z", threadId: worker });
    const restarted = yield* nextChange(registry);
    yield* registry.start();
    yield* Fiber.join(restarted);
    assert.closeTo((yield* registry.record(worker)).spend.value!.usd, PER_REQUEST_USD, 1e-9);
    yield* TestClock.adjust("1 second");
    // Read past the turn's end with no record inside it: a chat the ledger never sees.
    ledgerPass.at = DateTime.makeUnsafe("2026-12-13T10:20:00.000Z");
    const event = summedTurn(1);
    const later = {
      ...event,
      payload: {
        ...event.payload,
        startedAt: DateTime.makeUnsafe("2026-12-13T10:10:00.000Z"),
      },
    };
    const marker = yield* registry.changes.pipe(
      Stream.filter((change) => change.kind === "person-message"),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* (yield* EventSink.EventSinkV2).write({
      events: [later, personSays(yield* DateTime.now)],
    });
    yield* Fiber.join(marker);
    const spent = Effect.map(registry.record(worker), (record) => record.spend.value!.usd);
    assert.closeTo(yield* spent, PER_REQUEST_USD + BASE_RATE_USD, 1e-9);
    yield* recordUsage(10, { at: "2026-12-13T10:12:00.000Z", threadId: worker });
    const read = yield* nextChange(registry);
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(read);
    assert.closeTo(yield* spent, PER_REQUEST_USD + 10, 1e-9);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("keeps the estimate while an answer inside the turn has no price", () =>
  Effect.gen(function* () {
    const registry = yield* setup;
    yield* recordUsage(0, { at: "2026-12-13T10:05:00.000Z", threadId: worker, unpriced: true });
    yield* registry.start();
    ledgerPass.at = DateTime.makeUnsafe("2026-12-13T10:20:00.000Z");
    assert.closeTo(yield* pricedTurn(registry, 1), BASE_RATE_USD, 1e-9);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("starts minutes and money again for an approved plan with no dollar estimate", () =>
  Effect.gen(function* () {
    const registry = yield* setup;
    const budgets = yield* DriverBudgets;
    yield* recordUsage(90, { at: START, threadId: worker });
    const first = yield* nextChange(registry);
    yield* registry.start();
    yield* Fiber.join(first);
    const running = turnEvent("running", 0, 0);
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        {
          ...running,
          payload: { ...running.payload, ordinal: 2, status: "running", completedAt: null },
        },
      ],
    });
    yield* TestClock.adjust("1 second");
    yield* budgets.attach(worker, { highMinutes: 60, highUsd: null, finishBy: null });
    yield* recordUsage(4, { at: "2026-12-13T10:00:30.000Z", threadId: worker });
    assert.strictEqual(yield* pricedTurn(registry, 1), 4);
    const { budget } = yield* registry.record(worker);
    assert.deepStrictEqual([budget?.activeMinutes, budget?.spentUsd], [0, 4]);
  }).pipe(
    Effect.provide(
      registryLayer.pipe(Layer.provideMerge(Budgets.layer), Layer.provideMerge(infra)),
    ),
  ),
);

it.effect("counts in spent every helper the usage ledger saw, and never less than the turns", () =>
  Effect.gen(function* () {
    const registry = yield* setup;
    yield* (yield* EventSink.EventSinkV2).write({
      events: [threadCreated(ThreadId.make("thread:helper"), null)],
    });
    yield* registry.start();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO orchestration_v2_projection_subagents ${sql.insert({
        subagent_id: "helper",
        thread_id: worker,
        parent_node_id: worker,
        provider: "claude",
        child_thread_id: "thread:helper",
        origin: "app_owned",
        status: "completed",
        updated_at: START,
        payload_json: "{}",
      })}
    `;
    const at = "2026-12-13T10:05:00.000Z";
    yield* recordUsage(10, { at, threadId: worker });
    yield* recordUsage(3, { at, threadId: "thread:helper" });
    // Helpers run from a shell have no chat, only a folder.
    yield* recordUsage(5, { at, folder: WORKTREE });
    yield* recordUsage(900, { at, folder: `${WORKTREE}-2` });
    // A helper watched in its own right still counts toward the job that started it.
    yield* registry.oversee({
      threadId: ThreadId.make("thread:helper"),
      reason: "marked-by-person",
      createdBy: "person",
    });
    const raised = yield* registry.changes.pipe(
      Stream.filter((change) => change.kind === "record-changed"),
      Stream.take(2),
      Stream.runDrain,
      Effect.forkScoped({ startImmediately: true }),
    );
    // The first timed update may still be running when the clock moves, so later minutes follow.
    yield* Effect.raceFirst(Fiber.join(raised), Effect.forever(TestClock.adjust("1 minute")));
    const spend = (yield* registry.record(worker)).spend.value;
    assert.deepStrictEqual([spend?.usd, spend?.driverUsd, spend?.helpersUsd], [18, 10, 8]);
    const own = (yield* registry.record(ThreadId.make("thread:helper"))).spend.value;
    assert.deepStrictEqual([own?.usd, own?.driverUsd, own?.helpersUsd], [3, 3, 0]);
    // A turn the ledger has not read yet: 10M input tokens at $3 a million.
    const read = yield* registry.changes.pipe(
      Stream.filter((change) => change.kind === "person-message"),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
    const now = yield* DateTime.now;
    yield* (yield* EventSink.EventSinkV2).write({
      events: [turnEvent("model-a", 10_000_000, 0), personSays(now)],
    });
    yield* Fiber.join(read);
    const after = (yield* registry.record(worker)).spend.value;
    assert.deepStrictEqual([after?.usd, after?.driverUsd, after?.helpersUsd], [38, 30, 8]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("counts a limit from when it was set for the job, and a raise keeps that start", () =>
  Effect.gen(function* () {
    const registry = yield* setup;
    const budgets = yield* DriverBudgets;
    const spentAfterAMinute = Effect.gen(function* () {
      const raised = yield* registry.changes.pipe(
        Stream.filter((change) => change.kind === "record-changed"),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(raised);
      const record = yield* registry.record(worker);
      return [record.spend.value?.usd, record.budget?.spentUsd];
    });
    // An earlier job: a ceiling and its raise, which keeps the start, then its cost.
    const ceilingStart = Effect.map(
      (yield* CoordinatorStore.CoordinatorStore).getFacts(worker),
      (facts) => facts.find((fact) => fact.factKey === "spendCeiling")?.value,
    );
    const report = (spendCeilingUsd: number) =>
      registry.reportStatus(worker, { update: "Working", needs: "nothing", spendCeilingUsd });
    // The first timed update is waited for: one still running when the clock moves never runs again.
    yield* recordUsage(90, { at: START, threadId: worker });
    const first = yield* registry.changes.pipe(
      Stream.filter((change) => change.kind === "record-changed"),
      Stream.runHead,
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* registry.start();
    yield* Fiber.join(first);
    assert.strictEqual((yield* registry.record(worker)).spend.value?.usd, 90);
    yield* report(10);
    yield* TestClock.adjust("1 second");
    yield* report(15);
    assert.deepStrictEqual(yield* ceilingStart, {
      usd: 15,
      source: "status-tool",
      since: START,
    });
    yield* TestClock.adjust("10 seconds");
    const limit = { highMinutes: null, highUsd: 25, finishBy: null };
    yield* budgets.attach(worker, limit);
    yield* recordUsage(4, { at: "2026-12-13T10:00:30.000Z", threadId: worker });
    assert.deepStrictEqual(yield* spentAfterAMinute, [4, 4]);
    assert.strictEqual((yield* registry.record(worker)).spend.value?.ceilingUsd, null);
    assert.strictEqual((yield* registry.record(worker)).budget?.highUsd, 25);
    const { since } = (yield* registry.record(worker)).spend.value!;
    yield* registry.reportStatus(worker, {
      update: "Raised",
      needs: "nothing",
      spendCeilingUsd: 40,
    });
    yield* recordUsage(2, { at: "2026-12-13T10:01:30.000Z", threadId: worker });
    assert.deepStrictEqual(yield* spentAfterAMinute, [6, 6]);
    assert.strictEqual((yield* registry.record(worker)).spend.value?.since, since);
    // The raise is the job's limit everywhere, not only beside the one it was launched with.
    assert.strictEqual((yield* registry.record(worker)).budget?.highUsd, 40);
  }).pipe(
    Effect.provide(
      registryLayer.pipe(Layer.provideMerge(Budgets.layer), Layer.provideMerge(infra)),
    ),
  ),
);

it.effect(
  "combines active turn time and priced spend with the current plan and distinct dispatch parts",
  () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const budgets = yield* DriverBudgets;
      yield* budgets.attach(worker, { highMinutes: 60, highUsd: 12, finishBy: planned60 });
      yield* registry.start();
      const marker = yield* registry.changes.pipe(
        Stream.filter((change) => change.kind === "person-message"),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust("30 minutes");
      const now = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [turnEvent("model-a", 1_000_000, 200_000), personSays(now)],
      });
      yield* Fiber.join(marker);
      for (const view of [
        dispatchRun({ state: "settled", outcome: "part-merged" }),
        dispatchRun({ part: "review", run: "r-review", dir: "/work/review" }),
        dispatchRun({ part: "other", run: "r-other", initiative: "other", dir: "/work/other" }),
      ])
        yield* store.putDispatchRun({ pid: 1, openedAt: START, view });
      assert.deepStrictEqual((yield* registry.record(worker)).budget, {
        highMinutes: 60,
        highUsd: 12,
        activeMinutes: 15,
        spentUsd: 6,
        finishedShare: 0.5,
        finishBy: planned60,
      });
      const planned = yield* registry.budgetRecords!((slug) => {
        assert.strictEqual(slug, "coordinator");
        return Effect.succeed({
          ids: ["coord-core", "review", "three", "four", "five", "six"],
          ready: [],
        });
      });
      assert.strictEqual(planned[0]?.budget?.finishedShare, 1 / 6);
      assert.deepStrictEqual(
        budgetChanges([], planned, now.epochMilliseconds).map((change) => change.detail),
        ["50% of budget spent with 17% of parts finished ($6.00 spent on this job)"],
      );
      const next = turnEvent("next", 0, 0);
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            ...next,
            occurredAt: now,
            payload: {
              ...next.payload,
              ordinal: 2,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
      yield* TestClock.adjust("2 minutes");
      assert.strictEqual((yield* registry.record(worker)).budget?.activeMinutes, 17);
      yield* budgets.attach(worker, { highMinutes: null, highUsd: 18, finishBy: null });
      assert.strictEqual((yield* registry.record(worker)).budget?.highUsd, 18);
    }).pipe(
      Effect.provide(
        registryLayer.pipe(Layer.provideMerge(Budgets.layer), Layer.provideMerge(infra)),
      ),
    ),
);

it.effect.each(["needsDetail", "update"] as const)(
  "passes on everything a report asks, from its %s",
  (field) =>
    Effect.gen(function* () {
      const registry = yield* setup;
      yield* registry.start();
      // Past the 120 characters the stored waiting label keeps.
      const asked = `May we start our own simulator? ${"context ".repeat(18)}Yes or no?`;
      const reported = yield* registry.changes.pipe(
        Stream.filter((change) => change.kind === "status-reported"),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* registry.reportStatus(worker, {
        ...report("building"),
        needs: "decision",
        [field]: asked,
      });
      assert.deepStrictEqual(Option.getOrThrow(yield* Fiber.join(reported)), {
        kind: "status-reported",
        threadId: worker,
        needs: "decision",
        detail: asked,
      });
    }).pipe(Effect.provide(testLayer)),
);

it.effect("an answered report ends the need, a report made after the answer keeps it", () =>
  Effect.gen(function* () {
    const registry = yield* setup;
    const needs = registry
      .record(worker)
      .pipe(Effect.map(({ status, waitingOn }) => [status.value?.needs, waitingOn.value?.kind]));
    const ask = registry.reportStatus(worker, { ...report("building"), needs: "decision" });
    yield* ask;
    const answeredAt = (yield* DateTime.now).epochMilliseconds + 1000;

    yield* registry.endNeed(worker, (reported) => reported < answeredAt);
    assert.deepStrictEqual(yield* needs, ["nothing", undefined]);

    yield* TestClock.adjust("2 seconds");
    yield* ask;
    yield* registry.endNeed(worker, (reported) => reported < answeredAt);
    assert.deepStrictEqual(yield* needs, ["decision", "coordinator"]);
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a reported check-in still defers idle alerts after the status expires", () =>
  Effect.gen(function* () {
    const registry = yield* setup;
    const dueAt = "2026-12-13T13:00:00.000Z";
    yield* registry.reportStatus(worker, {
      ...report("building"),
      nextExpected: { label: "Check import results", dueAt },
    });
    const alerts = Effect.gen(function* () {
      const records = yield* registry.budgetRecords!(() => Effect.succeed(null));
      const now = yield* DateTime.now;
      return budgetChanges(
        [],
        records.map((record) => ({ ...record, idleSince: "2026-12-13T10:01:00.000Z" })),
        now.epochMilliseconds,
      ).map(({ what }) => what);
    });

    yield* TestClock.adjust("46 minutes");
    assert.isNull((yield* registry.record(worker)).nextExpected.value);
    assert.deepStrictEqual(yield* alerts, []);
    yield* TestClock.adjust("143 minutes");
    assert.deepStrictEqual(yield* alerts, []);
    yield* TestClock.adjust("1 minute");
    assert.deepStrictEqual(yield* alerts, ["nobody"]);
  }).pipe(Effect.provide(testLayer)),
);

describe("CoordinatorRegistry stage precedence", () => {
  it.effect("a reported stage wins over a coordinator stage and rolls the board segment", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const store = yield* CoordinatorStore.CoordinatorStore;

      const set = yield* registry.setStage(worker, { stage: "building" });
      assert.deepStrictEqual(set.claimRecorded, null);
      assert.deepStrictEqual(yield* stageOf(registry), {
        stage: "building",
        step: null,
        stageSource: "coordinator",
      });

      yield* TestClock.adjust("1 minute");
      const reported = yield* registry.reportStatus(worker, report("testing"));
      assert.strictEqual(reported.stageIgnored, null);
      assert.deepStrictEqual(yield* stageOf(registry), {
        stage: "testing",
        step: null,
        stageSource: "status-tool",
      });

      const segments = yield* store.listStageSegments({ threadId: worker, since: START });
      assert.deepStrictEqual(
        segments.map(({ kind, stage, startedAt, endedAt }) => ({
          kind,
          stage,
          startedAt,
          endedAt,
        })),
        [
          {
            kind: "stage",
            stage: "building",
            startedAt: START,
            endedAt: "2026-12-13T10:01:00.000Z",
          },
          { kind: "stage", stage: "testing", startedAt: "2026-12-13T10:01:00.000Z", endedAt: null },
        ],
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("concurrent reads across a stage change leave one open board segment", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* registry.setStage(worker, { stage: "building" });
      yield* TestClock.adjust("1 minute");
      yield* registry.reportStatus(worker, report("testing"));
      yield* TestClock.adjust("46 minutes");
      // The fresh status-tool stage has expired, so the next read shows a different stage.
      yield* Effect.all(
        [registry.records, registry.record(worker), registry.record(worker), registry.records],
        { concurrency: "unbounded" },
      );

      const segments = yield* store.listStageSegments({ threadId: worker, since: START });
      assert.strictEqual(segments.filter((segment) => segment.endedAt === null).length, 1);
    }).pipe(
      Effect.provide(
        registryLayer.pipe(Layer.provideMerge(yieldingSegmentReads), Layer.provideMerge(infra)),
      ),
    ),
  );

  describe("board segments under a stale build", () => {
    const resetProbe = () => {
      probe.afterFactRead = Effect.void;
      probe.parkedWrite = null;
      probe.threadSegmentReads = 0;
      probe.bulkSegmentReads = 0;
    };

    it.effect("a stage set during a build is not reopened as the old stage", () =>
      Effect.gen(function* () {
        resetProbe();
        const registry = yield* setup;
        const store = yield* CoordinatorStore.CoordinatorStore;
        const before = yield* stageOf(registry);
        assert.notStrictEqual(before?.stage, "building");

        probe.afterFactRead = TestClock.adjust("1 minute").pipe(
          Effect.andThen(registry.setStage(worker, { stage: "building" })),
          Effect.orDie,
          Effect.asVoid,
        );
        yield* registry.record(worker);

        const segments = yield* store.listStageSegments({ threadId: worker, since: START });
        const open = segments.filter((segment) => segment.endedAt === null);
        assert.deepStrictEqual(
          open.map((segment) => segment.stage),
          ["building"],
        );
        for (const segment of segments) {
          assert.isTrue(
            segment.endedAt === null ||
              Date.parse(segment.endedAt) >= Date.parse(segment.startedAt),
            `segment ${segment.stage} ends before it starts`,
          );
        }
      }).pipe(Effect.provide(observedLayer)),
    );

    it.effect("a read that finds the stage unchanged queries the segments once", () =>
      Effect.gen(function* () {
        resetProbe();
        const registry = yield* setup;
        yield* registry.records;
        probe.threadSegmentReads = 0;
        probe.bulkSegmentReads = 0;

        yield* registry.records;

        assert.strictEqual(probe.bulkSegmentReads, 1);
        assert.strictEqual(probe.threadSegmentReads, 0);
      }).pipe(Effect.provide(observedLayer)),
    );

    it.effect("a read that finds the stage unchanged does not wait for a writer", () =>
      Effect.gen(function* () {
        resetProbe();
        const registry = yield* setup;
        yield* registry.records;
        const parked = {
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        };
        probe.parkedWrite = parked;
        const writer = yield* Effect.forkChild(registry.setStage(worker, { stage: "building" }));
        yield* Deferred.await(parked.reached);
        probe.parkedWrite = null;

        const during = yield* registry.records;

        yield* Deferred.succeed(parked.release, undefined);
        yield* Fiber.join(writer);
        assert.strictEqual(during.length, 1);
      }).pipe(Effect.provide(observedLayer)),
    );
  });

  it.effect("refuses a coordinator stage while a status-tool stage is fresh, for 45 minutes", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      yield* registry.reportStatus(worker, report("building"));

      const refused = yield* registry.setStage(worker, { stage: "testing" }).pipe(Effect.result);
      assert.isTrue(Result.isFailure(refused));
      if (Result.isFailure(refused)) {
        assert.strictEqual(refused.failure.reason, "stage_owned_by_source");
      }

      yield* TestClock.adjust("2699 seconds");
      const stillRefused = yield* registry
        .setStage(worker, { stage: "testing" })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(stillRefused));

      yield* TestClock.adjust("2 seconds");
      const allowed = yield* registry.setStage(worker, { stage: "testing" });
      assert.strictEqual(allowed.claimRecorded, null);
      assert.deepStrictEqual(allowed.stage.value, {
        stage: "testing",
        step: null,
        stageSource: "coordinator",
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("refuses a coordinator stage while the thread's dispatch run is live", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putDispatchRun({ pid: 41, openedAt: START, view: dispatchRun({}) });

      assert.deepStrictEqual(yield* stageOf(registry), {
        stage: "building",
        step: "step 2 · 1 of 3 tasks",
        stageSource: "dispatch",
      });
      const refused = yield* registry.setStage(worker, { stage: "testing" }).pipe(Effect.result);
      assert.isTrue(Result.isFailure(refused));
      if (Result.isFailure(refused)) {
        assert.strictEqual(refused.failure.reason, "stage_owned_by_source");
      }
      const ignored = yield* registry.reportStatus(worker, report("testing"));
      assert.strictEqual(ignored.stageIgnored, "dispatch-owns-stage");
      assert.strictEqual((yield* stageOf(registry))?.stageSource, "dispatch");

      // Liveness is three times the run's 60 s heartbeat.
      yield* TestClock.adjust("180 seconds");
      const stillRefused = yield* registry
        .setStage(worker, { stage: "testing" })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(stillRefused));
      yield* TestClock.adjust("1 second");
      const allowed = yield* registry.setStage(worker, { stage: "testing" });
      assert.strictEqual(allowed.stage.value?.stageSource, "coordinator");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("a dispatch run in another checkout does not own the thread's stage", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putDispatchRun({
        pid: 41,
        openedAt: START,
        view: dispatchRun({ dir: "/work/somewhere-else" }),
      });
      const allowed = yield* registry.setStage(worker, { stage: "planning" });
      assert.strictEqual(allowed.stage.value?.stage, "planning");
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("CoordinatorRegistry stage evidence", () => {
  it.effect("keeps the stage and records a claim when a report says done without evidence", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      yield* registry.reportStatus(worker, report("building"));
      yield* TestClock.adjust("1 minute");

      const result = yield* registry.reportStatus(worker, report("done"));
      assert.strictEqual(result.stageIgnored, "done-needs-evidence");
      const record = yield* registry.record(worker);
      assert.deepStrictEqual(record.stage.value, {
        stage: "building",
        step: null,
        stageSource: "status-tool",
      });
      assert.deepStrictEqual(record.stageClaim, {
        stage: "done",
        by: "status-tool",
        at: "2026-12-13T10:01:00.000Z",
        missing: "done-needs-evidence",
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("records a claim when the coordinator sets done without evidence", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      yield* registry.setStage(worker, { stage: "in-review" });

      const result = yield* registry.setStage(worker, { stage: "done" });
      assert.strictEqual(result.claimRecorded, "done-needs-evidence");
      assert.deepStrictEqual(result.stage.value, {
        stage: "in-review",
        step: null,
        stageSource: "coordinator",
      });
      const record = yield* registry.record(worker);
      assert.deepStrictEqual(record.stageClaim, {
        stage: "done",
        by: "coordinator",
        at: START,
        missing: "done-needs-evidence",
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("needs a passed gate before ready-to-merge, and a merged part before done", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const store = yield* CoordinatorStore.CoordinatorStore;

      const early = yield* registry.reportStatus(worker, report("ready-to-merge"));
      assert.strictEqual(early.stageIgnored, "passed-needs-evidence");
      assert.strictEqual(
        (yield* registry.record(worker)).stageClaim?.missing,
        "passed-needs-evidence",
      );

      // Rows older than the run's liveness budget still count as evidence.
      const longAgo = "2026-12-13T09:00:00.000Z";
      yield* store.putDispatchRun({
        pid: 7,
        openedAt: longAgo,
        view: dispatchRun({
          run: "r-gate",
          role: "gate",
          state: "settled",
          lastRowAt: longAgo,
          outcome: "passed",
          gate: { outcome: "passed", revision: "abc1234", failed: [], reused: false },
        }),
      });
      const passed = yield* registry.reportStatus(worker, report("ready-to-merge"));
      assert.strictEqual(passed.stageIgnored, null);
      const afterGate = yield* registry.record(worker);
      assert.deepStrictEqual(afterGate.stage.value, {
        stage: "ready-to-merge",
        step: null,
        stageSource: "status-tool",
      });
      assert.strictEqual(afterGate.stageClaim, null);

      const unmerged = yield* registry.reportStatus(worker, report("done"));
      assert.strictEqual(unmerged.stageIgnored, "done-needs-evidence");

      yield* store.putDispatchRun({
        pid: 8,
        openedAt: longAgo,
        view: dispatchRun({
          run: "r-merge",
          state: "settled",
          lastRowAt: longAgo,
          outcome: "part-merged",
        }),
      });
      const merged = yield* registry.reportStatus(worker, report("done"));
      assert.strictEqual(merged.stageIgnored, null);
      assert.strictEqual((yield* stageOf(registry))?.stage, "done");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("does not count a pass again once its work is merged", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const gate = (overrides: Partial<DispatchRunView>) =>
        store.putDispatchRun({
          pid: 7,
          openedAt: START,
          view: dispatchRun({
            role: "gate",
            state: "settled",
            outcome: "passed",
            gate: { outcome: "passed", revision: "abc1234", failed: [], reused: false },
            ...overrides,
          }),
        });
      const linked = (mergedAt: string | null) =>
        store.putFact({
          threadId: worker,
          factKey: "pullRequests",
          value: [
            {
              number: 1,
              title: "Coordinator registry",
              repository: "github.com/mayberuk/rucode",
              state: mergedAt === null ? "open" : "merged",
              mergedAt,
              checks: "unknown",
              url: "https://github.com/mayberuk/rucode/pull/1",
            },
          ],
          source: "rucode-events",
          observedAt: START,
          budgetSeconds: null,
        });
      const claim = registry
        .reportStatus(worker, report("ready-to-merge"))
        .pipe(Effect.map((result) => result.stageIgnored));
      yield* gate({});
      yield* TestClock.adjust("10 minutes");

      yield* linked("2026-12-13T10:05:00.000Z");
      assert.strictEqual(yield* claim, "passed-needs-evidence");

      // Dispatch moves the gate run's time forward when it records the part's merge.
      yield* gate({ lastRowAt: "2026-12-13T10:06:00.000Z", outcome: "part-merged" });
      assert.strictEqual(yield* claim, "passed-needs-evidence");
    }).pipe(Effect.provide(testLayer)),
  );

  const pr = (state: "open" | "merged" | "closed", checks: "passing" | "unknown") => ({
    state,
    checks,
  });
  it.effect.each([
    {
      name: "a merged unwatched link beside an open passing one",
      links: [pr("merged", "unknown"), pr("open", "passing")],
      stageIgnored: null,
    },
    {
      name: "a closed unwatched link beside an open passing one",
      links: [pr("closed", "unknown"), pr("open", "passing")],
      stageIgnored: null,
    },
    {
      name: "an open unwatched link beside an open passing one",
      links: [pr("open", "unknown"), pr("open", "passing")],
      stageIgnored: "passed-needs-evidence",
    },
    {
      name: "only merged and closed links with passing watches",
      links: [pr("merged", "passing"), pr("closed", "passing")],
      stageIgnored: "passed-needs-evidence",
    },
  ])("judges ready-to-merge on open pull requests only: $name", ({ links, stageIgnored }) =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putFact({
        threadId: worker,
        factKey: "pullRequests",
        value: links.map((link, index) => ({
          ...link,
          number: index + 1,
          title: "Coordinator registry",
          repository: "github.com/mayberuk/rucode",
          url: `https://github.com/mayberuk/rucode/pull/${index + 1}`,
        })),
        source: "rucode-events",
        observedAt: START,
        budgetSeconds: null,
      });

      const result = yield* registry.reportStatus(worker, report("ready-to-merge"));

      assert.strictEqual(result.stageIgnored, stageIgnored);
    }).pipe(Effect.provide(testLayer)),
  );
});

const greenWatch = {
  startedAt: START,
  headSha: "head-a",
  failedChecks: [],
  passed: true,
  passedChecks: ["test"],
  remarksThrough: START,
  remarkIds: [],
  conflicting: false,
  wakes: 0,
};

const openLink = (
  syncedHead: string | null,
  watched: "active" | "ended" | "never",
  extra: { readonly number?: number; readonly pushedAt?: string } = {},
) => ({
  host: "github.com",
  repository: "mayberuk/rucode",
  number: 1,
  url: "https://github.com/mayberuk/rucode/pull/1",
  source: "manual" as const,
  linkedAt: START,
  stack: null,
  snapshot: {
    state: "open" as const,
    title: "Coordinator registry",
    headBranch: "fix",
    baseBranch: "main",
    isDraft: false,
    updatedAt: null,
    syncedAt: START,
    ...(syncedHead === null ? {} : { headSha: syncedHead }),
  },
  ...(watched === "ended" ? { endedWatch: greenWatch } : {}),
  ...(watched === "active" ? { watch: greenWatch } : {}),
  ...extra,
});

const setupLinked = (...links: ReadonlyArray<ReturnType<typeof openLink>>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse(START));
    const sink = yield* EventSink.EventSinkV2;
    const created = threadCreated(worker, WORKTREE);
    yield* sink.write({
      events: [
        threadCreated(coordinator, null),
        { ...created, payload: { ...created.payload, pullRequests: links } },
      ],
    });
    const registry = yield* CoordinatorRegistry;
    yield* registry.setCoordinatorThread(coordinator);
    yield* registry.oversee({ threadId: worker, reason: "marked-by-person", createdBy: "person" });
    return registry;
  });

describe("a watch's verdict", () => {
  it.effect.each([
    {
      name: "ended, on the head it saw",
      watched: "ended" as const,
      head: "head-a",
      checks: "passing",
      stageIgnored: null,
    },
    {
      name: "ended, after a later push",
      watched: "ended" as const,
      head: "head-b",
      checks: "unknown",
      stageIgnored: "passed-needs-evidence",
    },
    {
      name: "ended, with no synced head",
      watched: "ended" as const,
      head: null,
      checks: "unknown",
      stageIgnored: "passed-needs-evidence",
    },
    {
      name: "active again, with the synced head dropped by a push",
      watched: "active" as const,
      head: null,
      checks: "unknown",
      stageIgnored: "passed-needs-evidence",
    },
  ])("counts only for the commit it read: $name", ({ watched, head, checks, stageIgnored }) =>
    Effect.gen(function* () {
      const registry = yield* setupLinked(openLink(head, watched));

      const result = yield* registry.reportStatus(worker, report("ready-to-merge"));

      const store = yield* CoordinatorStore.CoordinatorStore;
      const stored = (yield* store.getFacts(worker)).find(
        (fact) => fact.factKey === "pullRequests",
      );
      const entries = (stored?.value ?? []) as ReadonlyArray<{
        checks: string;
        linkedAt?: string;
      }>;
      // The unmerged alert tells the reported request from later ones by this.
      assert.strictEqual(entries[0]?.linkedAt, openLink(head, watched).linkedAt);
      assert.deepStrictEqual(
        entries.map((entry) => entry.checks),
        [checks],
      );
      assert.strictEqual(result.stageIgnored, stageIgnored);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("ready-to-merge with no active watch", () => {
  const check = (name: string, status: "success" | "pending" | "failure", required?: boolean) => ({
    name,
    status,
    description: null,
    url: null,
    ...(required === undefined ? {} : { required }),
  });
  const hostDetail = (
    head: string | undefined,
    status: "success" | "pending" | "failure",
    ...others: ReadonlyArray<ReturnType<typeof check>>
  ) => ({
    state: "open",
    ...(head === undefined ? {} : { headSha: head }),
    checks: [check("test", status, true), ...others],
    mergeability: "mergeable",
    capabilities: {},
    viewer: null,
    author: null,
  });
  const hostLayer = (detail: ReturnType<typeof hostDetail> | null) =>
    registryLayer.pipe(
      Layer.provideMerge(infra),
      Layer.provide(
        Layer.succeed(PullRequestService, {
          invalidate: () => Effect.void,
          detail: () =>
            detail === null ? Effect.die("host unreachable") : Effect.succeed(detail as never),
        } as unknown as PullRequestService["Service"]),
      ),
    );

  it.effect.each([
    {
      name: "a never-watched request the host shows green",
      watched: "never" as const,
      detail: hostDetail("head-b", "success"),
      stageIgnored: null,
    },
    {
      name: "a never-watched request still running",
      watched: "never" as const,
      detail: hostDetail("head-b", "pending"),
      stageIgnored: "passed-needs-evidence",
    },
    {
      name: "a host that reports no head",
      watched: "never" as const,
      detail: hostDetail(undefined, "success"),
      stageIgnored: "passed-needs-evidence",
    },
    {
      name: "a green ended watch the host has since outrun",
      watched: "ended" as const,
      detail: hostDetail("head-b", "failure"),
      stageIgnored: "passed-needs-evidence",
    },
    {
      name: "a failed check that is not required",
      watched: "never" as const,
      detail: hostDetail("head-b", "success", check("lint", "failure")),
      stageIgnored: "passed-needs-evidence",
    },
    {
      name: "a green read seconds after a push",
      watched: "never" as const,
      pushedAt: "2026-12-13T09:59:50.000Z",
      detail: hostDetail("head-a", "success"),
      stageIgnored: "passed-needs-evidence",
    },
    {
      name: "a green read a minute after a push",
      watched: "never" as const,
      pushedAt: "2026-12-13T09:59:00.000Z",
      detail: hostDetail("head-b", "success"),
      stageIgnored: null,
    },
  ])("asks the host about the current head: $name", ({ watched, detail, stageIgnored, pushedAt }) =>
    Effect.gen(function* () {
      const registry = yield* setupLinked(
        openLink("head-a", watched, pushedAt === undefined ? {} : { pushedAt }),
      );

      const result = yield* registry.reportStatus(worker, report("ready-to-merge"));

      assert.strictEqual(result.stageIgnored, stageIgnored);
    }).pipe(Effect.provide(hostLayer(detail))),
  );

  const countingLayer = (reads: { count: number }) =>
    registryLayer.pipe(
      Layer.provideMerge(infra),
      Layer.provide(
        Layer.succeed(PullRequestService, {
          invalidate: () => Effect.void,
          detail: () => Effect.suspend(() => (reads.count++, Effect.never)),
        } as unknown as PullRequestService["Service"]),
      ),
    );

  it.effect("reads no host when a passed gate already suffices", () => {
    const reads = { count: 0 };
    return Effect.gen(function* () {
      const registry = yield* setupLinked(openLink(null, "never"));
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putDispatchRun({
        pid: 7,
        openedAt: START,
        view: dispatchRun({
          run: "r-gate",
          role: "gate",
          state: "settled",
          outcome: "passed",
          gate: { outcome: "passed", revision: "abc1234", failed: [], reused: false },
        }),
      });

      const fiber = yield* Effect.forkChild(
        registry.reportStatus(worker, report("ready-to-merge")),
        { startImmediately: true },
      );
      yield* TestClock.adjust("1 minute");

      assert.strictEqual(reads.count, 0);
      yield* Fiber.join(fiber);
    }).pipe(Effect.provide(countingLayer(reads)));
  });

  it.effect("gives up on all the reads together after 20 seconds", () => {
    const reads = { count: 0 };
    return Effect.gen(function* () {
      const registry = yield* setupLinked(
        ...[1, 2, 3, 4, 5].map((number) => openLink(null, "never", { number })),
      );

      const fiber = yield* Effect.forkChild(
        registry.reportStatus(worker, report("ready-to-merge")),
        { startImmediately: true },
      );
      yield* TestClock.adjust("20 seconds");

      assert.isDefined(fiber.pollUnsafe());
      assert.strictEqual((yield* Fiber.join(fiber)).stageIgnored, "passed-needs-evidence");
    }).pipe(Effect.provide(countingLayer(reads)));
  });
});

describe("a reopened run", () => {
  const event = (
    type: "thread.settled" | "thread.unsettled",
    closure: { readonly settledAt: string | null; readonly unsettledAt: string | null },
    at: string,
  ) => {
    const { payload } = threadCreated(worker, WORKTREE);
    return {
      type,
      id: EventId.make(`event:${type}:${at}`),
      threadId: worker,
      occurredAt: DateTime.makeUnsafe(at),
      payload: {
        ...payload,
        settledOverride: closure.settledAt === null ? "active" : "settled",
        settledAt: closure.settledAt === null ? null : DateTime.makeUnsafe(closure.settledAt),
        unsettledAt: closure.unsettledAt === null ? null : DateTime.makeUnsafe(closure.unsettledAt),
      },
    } satisfies OrchestrationV2DomainEvent;
  };

  const settleAndReopen = Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    yield* TestClock.adjust("1 minute");
    const settledAt = "2026-12-13T10:01:00.000Z";
    yield* sink.write({
      events: [event("thread.settled", { settledAt, unsettledAt: null }, settledAt)],
    });
    yield* TestClock.adjust("1 minute");
    const unsettledAt = "2026-12-13T10:02:00.000Z";
    yield* sink.write({
      events: [event("thread.unsettled", { settledAt: null, unsettledAt }, unsettledAt)],
    });
  });

  const reportMergedDone = (registry: CoordinatorRegistry["Service"]) =>
    Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putFact({
        threadId: worker,
        factKey: "pullRequests",
        value: [
          {
            number: 12,
            title: "Coordinator registry",
            repository: "github.com/mayberuk/rucode",
            state: "merged",
            mergedAt: START,
            checks: "passing",
            url: "https://github.com/mayberuk/rucode/pull/12",
          },
        ],
        source: "rucode-events",
        observedAt: START,
        budgetSeconds: null,
      });
      assert.strictEqual((yield* registry.reportStatus(worker, report("done"))).stageIgnored, null);
    });

  it.effect.each(["at once", "after the done report expired"] as const)(
    "drops a done stage reported before the reopen, %s",
    (when) =>
      Effect.gen(function* () {
        const registry = yield* setup;
        const store = yield* CoordinatorStore.CoordinatorStore;
        yield* reportMergedDone(registry);
        assert.strictEqual((yield* stageOf(registry))?.stage, "done");

        yield* settleAndReopen;
        if (when === "after the done report expired") yield* TestClock.adjust("46 minutes");

        const record = yield* registry.record(worker);
        assert.deepStrictEqual(
          [record.stage.value, record.stage.budgetSeconds, record.health],
          [null, null, "ok"],
        );
        const segments = yield* store.listStageSegments({ threadId: worker, since: START });
        assert.deepStrictEqual(
          segments.filter((segment) => segment.endedAt === null),
          [],
        );
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("falls back to the next stage fact, and a later done finishes it again", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      yield* registry.setStage(worker, { stage: "building" });
      yield* reportMergedDone(registry);

      yield* settleAndReopen;
      assert.deepStrictEqual(yield* stageOf(registry), {
        stage: "building",
        step: null,
        stageSource: "coordinator",
      });

      yield* TestClock.adjust("1 minute");
      yield* registry.reportStatus(worker, report("done"));
      assert.strictEqual((yield* stageOf(registry))?.stage, "done");
    }).pipe(Effect.provide(testLayer)),
  );

  const message = (createdBy: "user" | "agent", at: string) =>
    ({
      type: "message.updated",
      id: EventId.make(`event:message:${at}`),
      threadId: worker,
      occurredAt: DateTime.makeUnsafe(at),
      payload: {
        createdBy,
        creationSource: createdBy === "user" ? "web" : "server",
        id: MessageId.make(`message:${at}`),
        threadId: worker,
        runId: null,
        nodeId: null,
        role: "user",
        text: "One more thing",
        attachments: [],
        streaming: false,
        createdAt: DateTime.makeUnsafe(at),
        updatedAt: DateTime.makeUnsafe(at),
      },
    }) satisfies OrchestrationV2DomainEvent;

  it.effect.each([
    { createdBy: "user", finished: false },
    { createdBy: "agent", finished: true },
  ] as const)(
    "leaves a never settled done run finished after a message by $createdBy: $finished",
    ({ createdBy, finished }) =>
      Effect.gen(function* () {
        const registry = yield* setup;
        const store = yield* CoordinatorStore.CoordinatorStore;
        const sink = yield* EventSink.EventSinkV2;
        yield* reportMergedDone(registry);
        assert.isTrue(isRunFinished(yield* registry.record(worker)));

        yield* TestClock.adjust("1 minute");
        yield* sink.write({ events: [message(createdBy, "2026-12-13T10:01:00.000Z")] });

        assert.strictEqual(isRunFinished(yield* registry.record(worker)), finished);
        const segments = yield* store.listStageSegments({ threadId: worker, since: START });
        assert.deepStrictEqual(
          segments.filter((segment) => segment.endedAt === null).map((segment) => segment.stage),
          finished ? ["done"] : [],
        );

        yield* TestClock.adjust("1 minute");
        yield* registry.reportStatus(worker, report("done"));
        assert.isTrue(isRunFinished(yield* registry.record(worker)));
      }).pipe(Effect.provide(testLayer)),
  );

  const runEvent = (type: "run.created" | "run.updated", queuedAt: string, at: string) => {
    const runId = RunId.make("run:queued");
    return {
      type,
      id: EventId.make(`event:${type}:${at}`),
      threadId: worker,
      runId,
      occurredAt: DateTime.makeUnsafe(at),
      payload: {
        id: runId,
        threadId: worker,
        ordinal: 1,
        providerInstanceId: provider,
        modelSelection: { instanceId: provider, model: "claude-opus-5-5" },
        providerThreadId: null,
        userMessageId: MessageId.make(`message:${queuedAt}`),
        rootNodeId: null,
        activeAttemptId: null,
        status: type === "run.created" ? "queued" : "running",
        queuePosition: type === "run.created" ? 1 : null,
        requestedAt: DateTime.makeUnsafe(queuedAt),
        startedAt: type === "run.created" ? null : DateTime.makeUnsafe(at),
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    } satisfies OrchestrationV2DomainEvent;
  };

  it.effect("an idle chat's wait and pause outlast 45 minutes, until it runs again", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const said = Effect.map(registry.record(worker), ({ waitingOn, stage }) => [
        waitingOn.value?.label ?? null,
        stage.value?.stage ?? null,
      ]);
      const mergePart = Effect.gen(function* () {
        yield* (yield* CoordinatorStore.CoordinatorStore).putDispatchRun({
          pid: 41,
          openedAt: START,
          view: dispatchRun({
            state: "settled",
            outcome: "part-merged",
            lastRowAt: DateTime.formatIso(yield* DateTime.now),
          }),
        });
      });
      yield* mergePart;
      yield* TestClock.adjust("46 minutes");
      assert.deepStrictEqual(yield* said, [null, "done"]);

      yield* registry.setStage(worker, { stage: "building" });
      for (const stage of ["blocked", "paused"] as const) {
        yield* TestClock.adjust("1 minute");
        yield* registry.reportStatus(worker, { ...report("testing"), stage });
        yield* TestClock.adjust("46 minutes");
        assert.deepStrictEqual(yield* said, [null, stage]);
        // With an age limit, "needs nothing" grows too old to tell and the chat is listed again.
        assert.isNull((yield* registry.record(worker)).waitingOn.budgetSeconds);
      }
      yield* registry.reportStatus(worker, {
        ...report("testing"),
        stage: "paused",
        needs: "decision",
        needsDetail: "go or no-go",
      });
      yield* TestClock.adjust("46 minutes");
      assert.deepStrictEqual(yield* said, ["go or no-go", "paused"]);

      const queuedAt = DateTime.formatIso(yield* DateTime.now);
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          message("agent", queuedAt),
          runEvent("run.created", queuedAt, queuedAt),
          runEvent("run.updated", queuedAt, queuedAt),
        ],
      });
      assert.deepStrictEqual(yield* said, [null, null]);

      yield* mergePart;
      const { stageIgnored } = yield* registry.reportStatus(worker, report("testing"));
      assert.isNull(stageIgnored, "the chat already tells of its next part");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect.each([
    { createdBy: "user", queuedAt: "2026-12-13T10:01:00.000Z", finished: false },
    { createdBy: "agent", queuedAt: "2026-12-13T10:00:30.000Z", finished: true },
  ] as const)(
    "leaves a done run finished when a run queued by $createdBy starts after it: $finished",
    ({ createdBy, queuedAt, finished }) =>
      Effect.gen(function* () {
        const registry = yield* setup;
        const sink = yield* EventSink.EventSinkV2;
        yield* TestClock.adjust("1 minute");
        yield* sink.write({
          events: [
            message(createdBy, queuedAt),
            runEvent("run.created", queuedAt, queuedAt),
            // The person writes after the agent's run is already queued.
            ...(createdBy === "agent" ? [message("user", "2026-12-13T10:01:00.000Z")] : []),
          ],
        });
        yield* TestClock.adjust("1 minute");
        yield* reportMergedDone(registry);
        assert.isTrue(isRunFinished(yield* registry.record(worker)));

        yield* TestClock.adjust("1 minute");
        yield* sink.write({
          events: [runEvent("run.updated", queuedAt, "2026-12-13T10:03:00.000Z")],
        });
        assert.strictEqual(isRunFinished(yield* registry.record(worker)), finished);

        yield* TestClock.adjust("1 minute");
        yield* registry.reportStatus(worker, report("done"));
        assert.isTrue(isRunFinished(yield* registry.record(worker)));
      }).pipe(Effect.provide(testLayer)),
  );
});

describe("CoordinatorRegistry links", () => {
  it.effect("replaces stored lifetime helper totals when ingest starts", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putFact({
        threadId: worker,
        factKey: "helpers",
        value: { claude: 3, codex: 2 },
        source: "rucode-events",
        observedAt: START,
        budgetSeconds: null,
      });

      yield* registry.start();

      assert.deepStrictEqual((yield* registry.record(worker)).helpers.value, {
        claude: 0,
        codex: 0,
      });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("records when the coordinator was set and keeps it for the same thread", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      assert.strictEqual(yield* registry.coordinatorSince, START);

      yield* TestClock.adjust("1 hour");
      yield* registry.setCoordinatorThread(coordinator);
      assert.strictEqual(yield* registry.coordinatorSince, START);

      yield* registry.setCoordinatorThread(worker);
      assert.strictEqual(yield* registry.coordinatorSince, "2026-12-13T11:00:00.000Z");

      yield* registry.setCoordinatorThread(null);
      assert.strictEqual(yield* registry.coordinatorSince, null);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("says which threads an agent runs for the coordinator", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const slot = yield* CoordinatorRunThreadsSlot;
      const runs = (
        id: ThreadId,
        createdBy: "user" | "agent" | "system",
        launchedFrom?: ThreadId,
      ) =>
        slot.current?.({
          id,
          createdBy,
          ...(launchedFrom === undefined ? {} : { launchedFrom: { threadId: launchedFrom } }),
        });
      const launched = ThreadId.make("thread:launched");
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({ events: [roleThread(launched, { createdBy: "agent" })] });

      assert.strictEqual(runs(coordinator, "user"), true);
      assert.strictEqual(runs(launched, "agent", coordinator), true);
      assert.strictEqual(runs(launched, "agent", worker), false);
      assert.strictEqual(runs(launched, "user"), false);
      const remote = (id: ThreadId, createdBy: "user" | "agent", coordinates?: boolean) =>
        slot.current?.({
          id,
          createdBy,
          launchedFrom: {
            threadId: ThreadId.make("thread:remote-coordinator"),
            environmentId: EnvironmentId.make("environment:origin"),
            ...(coordinates === undefined ? {} : { coordinates }),
          },
        });
      assert.strictEqual(remote(launched, "agent", true), true);
      assert.strictEqual(remote(launched, "agent"), false);
      assert.strictEqual(remote(launched, "user", true), false);
      assert.strictEqual(remote(worker, "agent", true), false);
      yield* registry.setCoordinatorThread(null);
      assert.strictEqual(remote(launched, "agent", true), true);
      yield* registry.setCoordinatorThread(coordinator);
      // The person's mark in `setup` leaves the thread theirs.
      assert.strictEqual(runs(worker, "agent", coordinator), false);
      yield* registry.oversee({
        threadId: launched,
        reason: "dispatch-driver",
        createdBy: "coordinator",
      });
      assert.strictEqual(runs(launched, "agent"), true);
      assert.strictEqual(runs(launched, "user"), false);
      yield* registry.release(launched);
      assert.strictEqual(runs(launched, "agent", coordinator), false);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("drops an existing driver link on Chief adoption and refuses explicit oversight", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      yield* registry.release(worker);
      yield* registry.oversee({
        threadId: worker,
        reason: "dispatch-driver",
        createdBy: "coordinator",
      });
      yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
        chiefThreadId: worker,
      });
      assert.deepStrictEqual(yield* registry.overseenThreadIds, []);
      assert.strictEqual(yield* registry.overseenReason(worker), null);
      assert.deepStrictEqual(yield* registry.records, []);
      const error = yield* Effect.flip(
        registry.oversee({ threadId: worker, reason: "marked-by-person", createdBy: "person" }),
      );
      assert.strictEqual(error.reason, "grant_refused");
    }).pipe(Effect.provide(testLayer.pipe(Layer.provideMerge(ServerSettings.layerTest())))),
  );

  describe("a watched chat as Chief", () => {
    const other = ThreadId.make("thread:other");
    const provided = testLayer.pipe(Layer.provideMerge(ServerSettings.layerTest()));
    const prepare = Effect.gen(function* () {
      const registry = yield* setup;
      const settings = yield* ServerSettings.ServerSettingsService;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({ events: [threadCreated(other, null)] });
      const choose = (chiefThreadId: ThreadId | null) =>
        choosingChief(registry, chiefThreadId, settings.updateSettings({ chiefThreadId }));
      const switchChief = (on: boolean) =>
        Effect.gen(function* () {
          yield* store.putSetting("chiefThreadId", worker, START);
          yield* store.putSetting(
            "chiefProfile",
            { on, createdAt: START, maySettings: true, notify: "never" },
            START,
          );
          yield* registry.syncChiefWatch;
        });
      return { registry, store, choose, switchChief };
    });

    it.effect("is watched again once another chat is chosen, or none", () =>
      Effect.gen(function* () {
        const { registry, choose } = yield* prepare;
        yield* choose(worker);
        assert.deepStrictEqual(yield* registry.overseenThreadIds, []);
        yield* choose(other);
        assert.deepStrictEqual(yield* registry.overseenThreadIds, [worker]);
        assert.strictEqual(yield* registry.overseenReason(worker), "marked-by-person");
        yield* choose(worker);
        yield* choose(null);
        assert.deepStrictEqual(yield* registry.overseenThreadIds, [worker]);
      }).pipe(Effect.provide(provided)),
    );

    it.effect("is watched while Chief is off and released when it is switched on again", () =>
      Effect.gen(function* () {
        const { registry, choose, switchChief } = yield* prepare;
        yield* choose(worker);
        yield* switchChief(false);
        assert.deepStrictEqual(yield* registry.overseenThreadIds, [worker]);
        assert.strictEqual(yield* registry.overseenReason(worker), "marked-by-person");
        yield* switchChief(true);
        assert.deepStrictEqual(yield* registry.overseenThreadIds, []);
        yield* switchChief(false);
        assert.deepStrictEqual(yield* registry.overseenThreadIds, [worker]);
      }).pipe(Effect.provide(provided)),
    );

    it.effect("is not watched again after its coordinator was removed", () =>
      Effect.gen(function* () {
        const { registry, choose } = yield* prepare;
        yield* choose(worker);
        yield* registry.removeCoordinator(() => Effect.void);
        yield* registry.setCoordinatorThread(coordinator);
        yield* choose(other);
        assert.deepStrictEqual(yield* registry.overseenThreadIds, []);
      }).pipe(Effect.provide(provided)),
    );

    it.effect("stays unwatched afterwards when it was not watched before", () =>
      Effect.gen(function* () {
        const { registry, choose } = yield* prepare;
        yield* registry.release(worker);
        yield* choose(worker);
        yield* choose(other);
        assert.deepStrictEqual(yield* registry.overseenThreadIds, []);
      }).pipe(Effect.provide(provided)),
    );

    it.effect("gets a linked machine's watch back too", () =>
      Effect.gen(function* () {
        const { store, choose } = yield* prepare;
        yield* store.putRecord({
          kind: "remote-oversight",
          id: other,
          threadId: other,
          status: "active",
          createdAt: START,
          updatedAt: START,
          body: {
            environmentId: EnvironmentId.make("laptop"),
            coordinatorName: "Laptop",
            matchedBy: "dispatch",
            createdAt: START,
            releasedAt: null,
          },
        });
        const released = store
          .getRecord("remote-oversight", other)
          .pipe(Effect.map((record) => Option.getOrThrow(record).body.releasedAt));
        yield* choose(other);
        assert.isNotNull(yield* released);
        yield* choose(null);
        assert.isNull(yield* released);
      }).pipe(Effect.provide(provided)),
    );

    it.effect("is not made Chief when its watch cannot be ended", () =>
      Effect.gen(function* () {
        const { registry } = yield* prepare;
        const settings = yield* ServerSettings.ServerSettingsService;
        const refused = new CoordinatorError({ reason: "store_failed", detail: "disk full" });
        const error = yield* Effect.flip(
          choosingChief(
            {
              endWatchForChief: () => Effect.fail(refused),
              syncChiefWatch: registry.syncChiefWatch,
            },
            worker,
            settings.updateSettings({ chiefThreadId: worker }),
          ),
        );
        assert.strictEqual(error, refused);
        assert.strictEqual((yield* settings.getSettings).chiefThreadId, null);
        assert.deepStrictEqual(yield* registry.overseenThreadIds, [worker]);
      }).pipe(Effect.provide(provided)),
    );
  });

  it.effect("does not restore a driver link for a chat named Chief before restart", () =>
    Effect.gen(function* () {
      const store = yield* CoordinatorStore.CoordinatorStore;
      yield* store.putSetting("coordinatorThreadId", coordinator, START);
      yield* store.putLink({
        threadId: worker,
        overseerThreadId: coordinator,
        createdAt: START,
        releasedAt: null,
        workdir: WORKTREE,
        reason: "dispatch-driver",
        createdBy: "auto",
      });
      yield* Effect.gen(function* () {
        const registry = yield* CoordinatorRegistry;
        assert.deepStrictEqual(yield* registry.overseenThreadIds, []);
        assert.strictEqual(yield* registry.overseenReason(worker), null);
        assert.deepStrictEqual(yield* registry.records, []);
        assert.isNotNull((yield* store.listLinks())[0]?.releasedAt);
      }).pipe(
        Effect.provide(
          registryLayer.pipe(Layer.provide(ServerSettings.layerTest({ chiefThreadId: worker }))),
        ),
      );
    }).pipe(Effect.provide(infra)),
  );

  describe("coordinatorSince at start-up", () => {
    const seededLayer = (settings: {
      readonly threadId: ThreadId | null;
      readonly since: string | null;
    }) =>
      registryLayer.pipe(
        Layer.provideMerge(
          Layer.effectDiscard(
            Effect.gen(function* () {
              const store = yield* CoordinatorStore.CoordinatorStore;
              yield* TestClock.setTime(Date.parse(START));
              yield* store.putSetting("coordinatorThreadId", settings.threadId, START);
              if (settings.since !== null) {
                yield* store.putSetting("coordinatorSince", settings.since, START);
              }
            }),
          ),
        ),
        Layer.provideMerge(infra),
      );

    it.effect("stamps a coordinator that predates coordinatorSince with the start-up time", () =>
      Effect.gen(function* () {
        const registry = yield* CoordinatorRegistry;
        const store = yield* CoordinatorStore.CoordinatorStore;
        assert.strictEqual(yield* registry.coordinatorSince, START);
        assert.deepStrictEqual(
          Option.getOrNull(yield* store.getSetting("coordinatorSince")),
          START,
        );
      }).pipe(Effect.provide(seededLayer({ threadId: coordinator, since: null }))),
    );

    it.effect("leaves an existing coordinatorSince untouched", () =>
      Effect.gen(function* () {
        const registry = yield* CoordinatorRegistry;
        const store = yield* CoordinatorStore.CoordinatorStore;
        const earlier = "2026-12-01T09:00:00.000Z";
        assert.strictEqual(yield* registry.coordinatorSince, earlier);
        assert.deepStrictEqual(
          Option.getOrNull(yield* store.getSetting("coordinatorSince")),
          earlier,
        );
      }).pipe(
        Effect.provide(seededLayer({ threadId: coordinator, since: "2026-12-01T09:00:00.000Z" })),
      ),
    );

    it.effect("writes nothing when no coordinator is set", () =>
      Effect.gen(function* () {
        const registry = yield* CoordinatorRegistry;
        const store = yield* CoordinatorStore.CoordinatorStore;
        assert.strictEqual(yield* registry.coordinatorSince, null);
        assert.isTrue(Option.isNone(yield* store.getSetting("coordinatorSince")));
      }).pipe(Effect.provide(seededLayer({ threadId: null, since: null }))),
    );
  });

  it.effect("lists only overseen threads, and a released one no longer", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const before = yield* registry.records;
      assert.deepStrictEqual(
        before.map((record) => [record.threadId, record.link.reason, record.link.createdBy]),
        [[worker, "marked-by-person", "person"]],
      );
      assert.strictEqual(before[0]?.title, `Title of ${worker}`);

      yield* registry.release(worker);
      assert.deepStrictEqual(yield* registry.records, []);
      const missing = yield* registry.record(worker).pipe(Effect.result);
      assert.isTrue(Result.isFailure(missing));
      if (Result.isFailure(missing)) assert.strictEqual(missing.failure.reason, "not_found");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "keeps the reason of an active link, and re-adding the same reason changes nothing",
    () =>
      Effect.gen(function* () {
        const registry = yield* setup;
        const before = (yield* registry.record(worker)).link;

        const same = yield* registry.oversee({
          threadId: worker,
          reason: "marked-by-person",
          createdBy: "person",
        });
        assert.deepStrictEqual(same, before);

        for (const reason of [
          "launched-by-coordinator",
          "dispatch-driver",
          "evidence-helper",
        ] as const) {
          const refused = yield* registry
            .oversee({ threadId: worker, reason, createdBy: "coordinator" })
            .pipe(Effect.result);
          assert.isTrue(Result.isFailure(refused) && refused.failure.reason === "grant_refused");
        }
        assert.deepStrictEqual((yield* registry.record(worker)).link, before);

        yield* registry.release(worker);
        const readded = yield* registry.oversee({
          threadId: worker,
          reason: "dispatch-driver",
          createdBy: "coordinator",
        });
        assert.strictEqual(readded.reason, "dispatch-driver");
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("releasing oversight of a driver leaves it in its initiative group", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const driver = ThreadId.make("thread:driver");
      const group = { id: "init-rucode-small-fixes", name: "rucode-small-fixes" };
      const created = threadCreated(driver, null);
      yield* (yield* EventSink.EventSinkV2).write({
        events: [{ ...created, payload: { ...created.payload, group } }],
      });
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      assert.deepStrictEqual((yield* projections.findThread(driver))?.group, group);

      yield* registry.oversee({
        threadId: driver,
        reason: "dispatch-driver",
        createdBy: "coordinator",
      });
      yield* registry.release(driver);

      assert.deepStrictEqual(yield* registry.overseenThreadIds, [worker]);
      assert.deepStrictEqual((yield* projections.findThread(driver))?.group, group);
    }).pipe(Effect.provide(testLayer)),
  );
});

it.effect("reads only current oversight and hold for hygiene", () =>
  Effect.gen(function* () {
    const registry = yield* setup;
    assert.deepStrictEqual(yield* registry.overseenThreadIds, [worker]);
    assert.deepStrictEqual(yield* registry.hygieneFor(worker), { hold: null, keepsAwake: false });
    const hold = {
      until: "2026-12-13T10:01:00.000Z",
      setBy: "coordinator",
      reason: "review",
    } as const;
    yield* registry.setHold(worker, hold);
    assert.deepStrictEqual(yield* registry.hygieneFor(worker), { hold, keepsAwake: false });
    yield* registry.release(worker);
    assert.isNull(yield* registry.hygieneFor(worker));
    assert.deepStrictEqual(yield* registry.overseenThreadIds, []);
  }).pipe(Effect.provide(testLayer)),
);

it.effect.each(["release", "mark locally"] as const)(
  "ends remote oversight on explicit %s",
  (action) =>
    Effect.gen(function* () {
      const registry = yield* setup;
      const id = ThreadId.make("thread:remote");
      yield* (yield* EventSink.EventSinkV2).write({ events: [threadCreated(id, null)] });
      const store = yield* CoordinatorStore.CoordinatorStore;
      const body = {
        environmentId: EnvironmentId.make("work"),
        coordinatorName: "Work",
        matchedBy: "dispatch",
        createdAt: START,
        releasedAt: null,
      } as const;
      yield* store.putRecord({
        kind: "remote-oversight" as const,
        id,
        threadId: id,
        status: "active",
        createdAt: START,
        updatedAt: START,
        body,
      });
      if (action === "release") yield* registry.release(id);
      else
        assert.deepStrictEqual(
          yield* registry.oversee({
            threadId: id,
            reason: "marked-by-person",
            createdBy: "person",
          }),
          {
            threadId: id,
            overseerThreadId: coordinator,
            reason: "marked-by-person",
            createdBy: "person",
            createdAt: START,
            releasedAt: null,
          },
        );
      assert.deepStrictEqual(
        yield* store.getRecord("remote-oversight", id),
        Option.some({
          kind: "remote-oversight" as const,
          id,
          threadId: id,
          status: "released",
          createdAt: START,
          updatedAt: START,
          body: { ...body, releasedAt: START },
        }),
      );
    }).pipe(Effect.provide(testLayer)),
);

it.effect.each([
  ["thread:remote", "dispatch-driver"],
  ["thread:dp-pair:dpi-0123", undefined],
] as const)("relinks %s when a peer's dispatch oversight ends", ([threadId, reason]) =>
  Effect.gen(function* () {
    const registry = yield* setup;
    const id = ThreadId.make(threadId);
    const environmentId = EnvironmentId.make("work");
    yield* (yield* EventSink.EventSinkV2).write({ events: [threadCreated(id, null)] });
    yield* (yield* CoordinatorStore.CoordinatorStore).putRecord({
      kind: "remote-oversight" as const,
      id,
      threadId: id,
      status: "active",
      createdAt: START,
      updatedAt: START,
      body: {
        environmentId,
        coordinatorName: "Work",
        matchedBy: "dispatch",
        createdAt: START,
        releasedAt: null,
      },
    });
    yield* registry.endRemoteOversight(id, environmentId);
    const links = yield* (yield* CoordinatorStore.CoordinatorStore).listLinks();
    assert.strictEqual(links.find((link) => link.threadId === id)?.reason, reason);
  }).pipe(
    Effect.provide(
      registryLayer.pipe(
        Layer.provide(
          Layer.succeed(CoordinatorDirectory.CoordinatorDirectory, {
            peers: Effect.succeed([]),
            chiefs: Effect.succeed([]),
            resolveFor: () => Effect.succeed({ kind: "local" }),
          }),
        ),
        Layer.provideMerge(infra),
      ),
    ),
  ),
);

describe("whose chat a followed thread is", () => {
  const chat = ThreadId.make("thread:chat");
  const followed = {
    overseenByThreadId: null,
    followedByThreadId: coordinator,
    followedFrom: null,
  };
  const run = {
    overseenByThreadId: coordinator,
    followedByThreadId: coordinator,
    followedFrom: null,
  };

  const agentChat = Effect.gen(function* () {
    const registry = yield* setup;
    const sink = yield* EventSink.EventSinkV2;
    yield* sink.write({ events: [roleThread(chat, { createdBy: "agent" })] });
    return registry;
  });
  const writes = Effect.fnUntraced(function* (iso: string) {
    const sink = yield* EventSink.EventSinkV2;
    const at = DateTime.makeUnsafe(iso);
    const id = MessageId.make(`message:${iso}`);
    yield* sink.write({
      events: [
        {
          type: "message.updated",
          id: EventId.make(`event:${id}`),
          threadId: chat,
          occurredAt: at,
          payload: {
            ...personMessage,
            id,
            threadId: chat,
            runId: null,
            nodeId: null,
            role: "user",
            text: "Yes, build it",
            attachments: [],
            streaming: false,
            createdAt: at,
            updatedAt: at,
          },
        },
      ],
    });
  });
  const driverLink = {
    threadId: chat,
    reason: "dispatch-driver",
    createdBy: "coordinator",
  } as const;

  it.effect("stays the person's when they wrote in it before the link", () =>
    Effect.gen(function* () {
      const registry = yield* agentChat;
      yield* writes("2026-12-13T09:59:00.000Z");
      yield* registry.oversee(driverLink);

      assert.deepStrictEqual(yield* registry.chatOwnership(chat), followed);
      assert.strictEqual(yield* registry.runsChat(chat), false);
      assert.strictEqual(yield* registry.keepsForPerson(chat), true);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("stays the coordinator's when the person writes in a driver later", () =>
    Effect.gen(function* () {
      const registry = yield* agentChat;
      yield* registry.oversee(driverLink);
      assert.strictEqual(yield* registry.keepsForPerson(chat), false);
      yield* writes("2026-12-13T10:01:00.000Z");

      assert.deepStrictEqual(yield* registry.chatOwnership(chat), run);
      // Still theirs to keep from being snoozed or settled behind their back.
      assert.strictEqual(yield* registry.keepsForPerson(chat), true);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("stays a driver through a re-link after the person wrote in it", () =>
    Effect.gen(function* () {
      const registry = yield* agentChat;
      yield* registry.oversee(driverLink);
      yield* writes("2026-12-13T10:01:00.000Z");
      yield* registry.release(chat);
      yield* TestClock.adjust("5 minutes");
      yield* registry.oversee(driverLink);

      assert.deepStrictEqual(yield* registry.chatOwnership(chat), run);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect.each([
    { wrote: "2026-12-13T09:59:00.000Z", when: "before", ownership: followed },
    { wrote: "2026-12-13T10:01:00.000Z", when: "after", ownership: run },
  ])(
    "judges a handed-off thread by what the person wrote $when its first link",
    ({ wrote, ownership }) =>
      Effect.gen(function* () {
        const registry = yield* agentChat;
        const sink = yield* EventSink.EventSinkV2;
        const next = ThreadId.make("thread:next");
        yield* registry.oversee(driverLink);
        yield* writes(wrote);
        yield* TestClock.adjust("5 minutes");
        yield* sink.write({
          events: [
            roleThread(next, {
              createdBy: "agent",
              handedOffFrom: {
                environmentId: EnvironmentId.make("environment:local"),
                threadId: chat,
                title: "Driver",
                file: "handoff.md",
              },
            }),
          ],
        });
        yield* registry.oversee({ ...driverLink, threadId: next });

        assert.deepStrictEqual(yield* registry.chatOwnership(next), ownership);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("lets the person's own hold sleep their chat, not a coordinator's", () =>
    Effect.gen(function* () {
      const registry = yield* agentChat;
      yield* registry.markPersonChat(chat);
      yield* registry.oversee(driverLink);
      const hold = { until: "2026-12-13T12:00:00.000Z", reason: "Later" };

      for (const setBy of ["coordinator", "status-tool"] as const) {
        yield* registry.setHold(chat, { ...hold, setBy });
        assert.strictEqual((yield* registry.hygieneFor(chat))?.keepsAwake, true);
      }
      yield* registry.setHold(chat, { ...hold, setBy: "person" });
      assert.strictEqual((yield* registry.hygieneFor(chat))?.keepsAwake, false);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("stays the person's when marked at launch and linked before they write", () =>
    Effect.gen(function* () {
      const registry = yield* agentChat;
      yield* registry.markPersonChat(chat);
      yield* registry.oversee(driverLink);

      assert.deepStrictEqual(yield* registry.chatOwnership(chat), followed);
      assert.strictEqual(yield* registry.keepsForPerson(chat), true);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("keeps a mark and a settled answer across a restart", () =>
    Effect.gen(function* () {
      const registry = yield* agentChat;
      yield* writes("2026-12-13T09:59:00.000Z");
      yield* registry.oversee(driverLink);
      const marked = ThreadId.make("thread:marked-chat");
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({ events: [roleThread(marked, { createdBy: "agent" })] });
      yield* registry.markPersonChat(marked);

      yield* Effect.gen(function* () {
        const restarted = yield* CoordinatorRegistry;
        assert.deepStrictEqual(yield* restarted.chatOwnership(chat), followed);
        assert.strictEqual(yield* restarted.keepsForPerson(marked), true);
      }).pipe(Effect.provide(registryLayer, { local: true }));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("moves only when the person hands it over, and Stop coordinating sticks", () =>
    Effect.gen(function* () {
      const registry = yield* agentChat;
      yield* registry.markPersonChat(chat);
      yield* registry.oversee(driverLink);
      yield* registry.oversee({ threadId: chat, reason: "marked-by-person", createdBy: "person" });
      assert.deepStrictEqual(yield* registry.chatOwnership(chat), run);
      assert.strictEqual(yield* registry.keepsForPerson(chat), false);

      yield* registry.release(chat);
      yield* registry.markPersonChat(chat);
      yield* registry.oversee(driverLink);
      assert.deepStrictEqual(yield* registry.chatOwnership(chat), followed);
    }).pipe(Effect.provide(testLayer)),
  );

  const elsewhereFollows = (name: string, runs: boolean) => ({
    overseenByThreadId: null,
    followedByThreadId: null,
    followedFrom: { environmentId: elsewhere, name, runs },
  });
  const nobody = { overseenByThreadId: null, followedByThreadId: null, followedFrom: null };
  const launchedElsewhere = (createdBy: "user" | "agent") =>
    roleThread(chat, {
      createdBy,
      launchedFrom: { ...linkedSender, coordinates: true },
    });
  const remoteRecord = {
    kind: "remote-oversight",
    id: chat,
    threadId: chat,
    status: "active",
    createdAt: START,
    updatedAt: START,
    body: {
      environmentId: elsewhere,
      coordinatorName: "Work",
      matchedBy: "dispatch",
      createdAt: START,
      releasedAt: null,
    },
  } as const;

  it.effect("names a linked coordinator that launched the chat, without any record", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      yield* (yield* EventSink.EventSinkV2).write({ events: [launchedElsewhere("agent")] });
      const run = elsewhereFollows("Remote coordinator", true);
      assert.deepStrictEqual(yield* registry.chatOwnership(chat), run);
      yield* writes("2026-12-13T10:01:00.000Z");
      assert.deepStrictEqual(yield* registry.chatOwnership(chat), run);

      yield* Effect.gen(function* () {
        const restarted = yield* CoordinatorRegistry;
        assert.deepStrictEqual(yield* restarted.chatOwnership(chat), run);
      }).pipe(Effect.provide(registryLayer, { local: true }));

      yield* registry.markPersonChat(chat);
      assert.deepStrictEqual(
        yield* registry.chatOwnership(chat),
        elsewhereFollows("Remote coordinator", false),
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("only follows a chat the person started that a linked coordinator launched", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      yield* (yield* EventSink.EventSinkV2).write({ events: [launchedElsewhere("user")] });

      assert.deepStrictEqual(
        yield* registry.chatOwnership(chat),
        elsewhereFollows("Remote coordinator", false),
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("stops naming a linked coordinator once its record is released", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      yield* (yield* EventSink.EventSinkV2).write({ events: [launchedElsewhere("agent")] });
      yield* (yield* CoordinatorStore.CoordinatorStore).putRecord(remoteRecord);
      assert.deepStrictEqual(yield* registry.chatOwnership(chat), elsewhereFollows("Work", true));
      assert.deepStrictEqual(yield* registry.remoteFollowedThreadIds, [chat]);

      yield* registry.release(chat);

      assert.deepStrictEqual(yield* registry.chatOwnership(chat), nobody);
      assert.deepStrictEqual(yield* registry.remoteFollowedThreadIds, []);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("releases a follow known only from the launch, also after a restart", () =>
    Effect.gen(function* () {
      const registry = yield* setup;
      yield* (yield* EventSink.EventSinkV2).write({ events: [launchedElsewhere("agent")] });
      assert.deepStrictEqual(
        yield* registry.chatOwnership(chat),
        elsewhereFollows("Remote coordinator", true),
      );

      yield* registry.release(chat);

      assert.deepStrictEqual(yield* registry.chatOwnership(chat), nobody);
      yield* Effect.gen(function* () {
        const restarted = yield* CoordinatorRegistry;
        assert.deepStrictEqual(yield* restarted.chatOwnership(chat), nobody);
      }).pipe(Effect.provide(registryLayer, { local: true }));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect.each([
    { wrote: "2026-12-13T09:59:00.000Z", when: "before", runs: false },
    { wrote: "2026-12-13T10:01:00.000Z", when: "after", runs: true },
  ])("judges an active remote record at a start: written $when it", ({ wrote, runs }) =>
    Effect.gen(function* () {
      yield* agentChat;
      yield* writes(wrote);
      yield* (yield* CoordinatorStore.CoordinatorStore).putRecord(remoteRecord);

      yield* Effect.gen(function* () {
        const restarted = yield* CoordinatorRegistry;
        assert.deepStrictEqual(
          yield* restarted.chatOwnership(chat),
          elsewhereFollows("Work", runs),
        );
      }).pipe(Effect.provide(registryLayer, { local: true }));
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("judges a remote record when it is written", () =>
    Effect.gen(function* () {
      const registry = yield* agentChat;
      yield* writes("2026-12-13T09:59:00.000Z");
      yield* (yield* CoordinatorStore.CoordinatorStore).putRecord(remoteRecord);
      // Ending the old record routes the chat again, which writes a new one.
      yield* registry.endRemoteOversight(chat, elsewhere);

      assert.deepStrictEqual(
        yield* registry.chatOwnership(chat),
        elsewhereFollows("Routed", false),
      );
    }).pipe(
      Effect.provide(
        registryLayer.pipe(
          Layer.provide(
            Layer.succeed(CoordinatorDirectory.CoordinatorDirectory, {
              peers: Effect.succeed([]),
              chiefs: Effect.succeed([]),
              resolveFor: () =>
                Effect.succeed({
                  kind: "peer",
                  peer: {
                    environmentId: elsewhere,
                    environmentLabel: "Elsewhere",
                    name: "Routed",
                    scope: { patterns: [], unmatched: false },
                    reachable: true,
                    observedAt: START,
                  },
                }),
            }),
          ),
          Layer.provideMerge(infra),
        ),
      ),
    ),
  );
});
