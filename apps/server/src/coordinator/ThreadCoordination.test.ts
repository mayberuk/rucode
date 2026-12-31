import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  CoordinatorCallId,
  OverseenReason,
  RaiseCallParameters,
} from "@t3tools/contracts/coordinator";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  makeDynamicToolItem,
  makeProviderThread,
  makeTurnItem,
  providerThreadUpdatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { carryQuestions, detectAsks } from "../orchestration-v2/needsYouQuestions.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { makeRun } from "../../testkit/PersistenceFixtures.ts";
import { ProcessRunner } from "../processRunner.ts";
import { ProviderRegistry } from "../provider/ProviderRegistry.ts";
import { HostResources } from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CoordinatorCalls, layer as callsLayer } from "./CoordinatorCalls.ts";
import { layer as grantLayer } from "./CoordinatorGrant.ts";
import { noLinkedEnvironments } from "./CoordinatorGrant.testkit.ts";
import { CoordinatorRegistry, layer as registryLayer } from "./CoordinatorRegistry.ts";
import { CoordinatorInputs, inputsLayer } from "./CoordinatorService.ts";
import { usageTestLayer } from "./CoordinatorUsage.testkit.ts";
import * as ThreadCoordination from "./ThreadCoordination.ts";

const START = "2026-12-22T10:30:00.000Z";
const coordinator = ThreadId.make("thread:coordinator");
const successor = ThreadId.make("thread:successor");
const driver = ThreadId.make("thread:driver");
const provider = ProviderInstanceId.make("claudeAgent");

const testLayer = callsLayer.pipe(
  Layer.provideMerge(grantLayer.pipe(Layer.provide(noLinkedEnvironments))),
  Layer.provideMerge(registryLayer),
  Layer.provideMerge(Layer.mergeAll(EventSink.layer, CoordinatorStore.layer, usageTestLayer)),
  Layer.provideMerge(
    Layer.mergeAll(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
  Layer.provideMerge(ServerConfig.layerTest("/work/main", { prefix: "coordination-test-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const realInputsLayer = inputsLayer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(ProcessRunner)({}),
      Layer.mock(HostResources)({}),
      Layer.mock(ProviderRegistry)({}),
    ),
  ),
  Layer.provideMerge(testLayer),
);

const committedLayer = inputsLayer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(ProcessRunner)({
        run: (input) =>
          input.command === "git" &&
          input.args.join(" ") === "-C /work/driver log -1 --format=%h %s"
            ? Effect.succeed({
                stdout: "3f2a91c Larger tap targets\n",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              })
            : Effect.die(`unexpected process call: ${input.command} ${input.args.join(" ")}`),
      }),
      Layer.mock(HostResources)({}),
      Layer.mock(ProviderRegistry)({}),
    ),
  ),
  Layer.provideMerge(testLayer),
);

const orchestratedLayer = ThreadManagement.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      CommandReceiptStore.layer,
      ProviderReplayHarness.layerWithRegistry(
        { name: "thread-coordination" },
        ProviderAdapterRegistry.layerFromAdapters([]),
        { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(testLayer),
);

const thread = (id: ThreadId, createdBy: "user" | "agent"): OrchestrationV2AppThread => {
  const now = DateTime.makeUnsafe(START);
  return {
    id,
    createdBy,
    creationSource: createdBy === "agent" ? "mcp" : "web",
    projectId: ProjectId.make("project:coordinator"),
    title: `Title of ${id}`,
    providerInstanceId: provider,
    modelSelection: { instanceId: provider, model: "claude-opus-5-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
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
  };
};

const writeRun = (
  threadId: ThreadId,
  runId: RunId,
  status: "queued" | "running" | "completed",
  answer?: {
    readonly ordinal: number;
    readonly startedAt: DateTime.Utc;
    readonly completedAt: DateTime.Utc;
    readonly text: string;
  },
  providerThreadId: ProviderThreadId | null = null,
) =>
  Effect.flatMap(EventSink.EventSinkV2, (sink) => {
    const now = answer?.startedAt ?? DateTime.makeUnsafe(START);
    const end = answer?.completedAt ?? now;
    return sink.write({
      events: [
        {
          type: status === "completed" ? "run.updated" : "run.created",
          id: EventId.make(`event:${runId}:${status}`),
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal: answer?.ordinal ?? 1,
            providerInstanceId: provider,
            modelSelection: { instanceId: provider, model: "claude-opus-5-5" },
            providerThreadId,
            userMessageId: MessageId.make(`message:${runId}`),
            rootNodeId: null,
            activeAttemptId: null,
            status,
            queuePosition: null,
            requestedAt: now,
            startedAt: status === "queued" ? null : now,
            completedAt: status === "completed" ? end : null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        ...(answer === undefined || status === "queued"
          ? []
          : [
              {
                type: "turn-item.updated" as const,
                id: EventId.make(`event:${runId}:answer`),
                threadId,
                runId,
                occurredAt: end,
                payload: {
                  type: "assistant_message" as const,
                  id: TurnItemId.make(`${runId}:answer`),
                  messageId: MessageId.make(`${runId}:answer`),
                  threadId,
                  runId,
                  nodeId: null,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 1,
                  status: "completed" as const,
                  title: null,
                  startedAt: now,
                  completedAt: end,
                  updatedAt: end,
                  text: answer.text,
                  streaming: false,
                },
              },
            ]),
      ],
    });
  });

const card = (question: string): RaiseCallParameters => ({
  threadId: null,
  class: "direction",
  question,
  options: [
    { key: "yes", label: "Yes" },
    { key: "no", label: "No" },
  ],
  recommended: "yes",
  why: [
    { text: "First reason.", source: { kind: "repo", ref: "README.md", label: "Readme" } },
    { text: "Second reason.", source: { kind: "repo", ref: "README.md", label: "Readme" } },
  ],
  rejected: [{ option: "no", text: "Nothing to gain." }],
  reverse: {
    reversible: true,
    how: "Ask again.",
    cost: "One message",
    undoEstimate: "1 min",
  },
  evidence: [],
  evidenceNote: "none",
  comparison: null,
  dispatchDecision: null,
  grantRequest: null,
  outsideGrantReason: "Only the person can choose this.",
});

/** Real records and projection; a dispatch is applied to the thread the way the orchestrator does. */
const setup = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse(START));
  const sink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const registry = yield* CoordinatorRegistry;
  const calls = yield* CoordinatorCalls;
  let events = 0;
  const write = (
    type: "thread.created" | "thread.metadata-updated",
    payload: OrchestrationV2AppThread,
  ) =>
    sink.write({
      events: [
        {
          type,
          id: EventId.make(`event:${++events}`),
          threadId: payload.id,
          occurredAt: payload.createdAt,
          payload,
        },
      ],
    });
  yield* write("thread.created", thread(coordinator, "user"));
  yield* write("thread.created", thread(successor, "user"));
  yield* registry.setCoordinatorThread(coordinator);

  const synced = yield* Queue.unbounded<{
    readonly threadId: ThreadId;
    readonly overseenBy: ThreadId | null;
    readonly waiting: ReadonlyArray<string>;
    readonly followedFrom?: OrchestrationV2AppThread["followedFrom"];
  }>();
  const management = Layer.mock(ThreadManagement.ThreadManagementService)({
    dispatch: (command) =>
      Effect.gen(function* () {
        assert(command.type === "thread.coordination.sync");
        const current = yield* projections.getThread(command.threadId);
        yield* write("thread.metadata-updated", {
          ...current,
          overseenByThreadId: command.overseenByThreadId,
          followedByThreadId: command.followedByThreadId,
          followedFrom: command.followedFrom ?? null,
          openQuestions: command.waitingCalls,
        });
        yield* Queue.offer(synced, {
          threadId: command.threadId,
          overseenBy: command.overseenByThreadId,
          waiting: command.waitingCalls.map(({ text }) => text),
          ...(command.followedFrom ? { followedFrom: command.followedFrom } : {}),
        });
        return { sequence: events, storedEvents: [] };
      }).pipe(Effect.orDie),
  });
  return {
    registry,
    calls,
    write,
    raise: (question: string) =>
      calls.raise({ kind: "thread", threadId: coordinator }, card(question)),
    addThread: (id: ThreadId, createdBy: "user" | "agent") =>
      write("thread.created", thread(id, createdBy)),
    start: Layer.build(ThreadCoordination.layer.pipe(Layer.provide(management))),
    next: Queue.take(synced),
  };
});

it.effect("a card shows on the coordinator's thread for exactly as long as it waits", () =>
  Effect.gen(function* () {
    const { calls, raise, start, next } = yield* setup;
    yield* start;
    const shows = (...waiting: ReadonlyArray<string>) =>
      Effect.map(next, (sync) =>
        assert.deepStrictEqual(sync, { threadId: coordinator, overseenBy: null, waiting }),
      );
    yield* shows();

    const { call: first } = yield* raise("Publish the release now?");
    yield* shows("Publish the release now?");
    yield* TestClock.adjust("1 minute");
    const { call: second } = yield* raise("Delete the old bucket?");
    yield* shows("Delete the old bucket?", "Publish the release now?");

    yield* calls.decide({ kind: "person" }, first.id, { action: "approve", option: "yes" });
    yield* shows("Delete the old bucket?");
    yield* calls.complete(second.id, { done: "withdrawn", note: "The bucket is already gone." });
    yield* shows();
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("the orchestrator turns a raised card into what the coordinator's shell waits on", () =>
  Effect.gen(function* () {
    const { calls, raise } = yield* setup;
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const pendingAfter = Effect.fnUntraced(function* <A, E>(change: Effect.Effect<A, E>) {
      const afterSequence = yield* sink.latestSequence({ threadId: coordinator });
      yield* change;
      yield* sink
        .stream({ threadId: coordinator, afterSequence, eventType: "thread.metadata-updated" })
        .pipe(Stream.runHead);
      const shell = yield* projections.getThreadShell(coordinator);
      const push = yield* projections.getAgentAwarenessSnapshot(coordinator);
      assert.deepStrictEqual(push.threads[0]?.pendingRuntimeRequest, shell?.pendingRuntimeRequest);
      return { request: shell?.pendingRuntimeRequest, asks: shell?.openQuestions };
    });
    yield* Layer.build(ThreadCoordination.layer);

    const raised = yield* pendingAfter(raise("Publish the release now?"));
    assert.match(raised.request?.id ?? "", /^question:call-/);
    assert.deepInclude(raised.request, {
      kind: "user_input",
      createdAt: DateTime.makeUnsafe(START),
      blocking: false,
      callCardsOnly: true,
    });
    assert.deepStrictEqual(
      raised.asks?.map(({ summary }) => summary),
      ["Publish the release now?"],
    );

    const decided = yield* pendingAfter(
      Effect.flatMap(calls.open, ([call]) =>
        calls.decide({ kind: "person" }, call!.id, { action: "approve", option: "yes" }),
      ),
    );
    assert.deepStrictEqual(decided, { request: null, asks: [] });
  }).pipe(
    Effect.scoped,
    Effect.provide(orchestratedLayer),
    // Set before the layers build, or their hourly cleanup replays every hour since 1970.
    (test) => Effect.andThen(TestClock.setTime(Date.parse(START)), test),
  ),
);

it.effect(
  "a question asked beside its cards ends with the last of them, unless the run asked several",
  () =>
    Effect.gen(function* () {
      const { calls, raise, write } = yield* setup;
      const sink = yield* EventSink.EventSinkV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* Layer.build(ThreadCoordination.layer);

      const askBesideCard = Effect.fnUntraced(function* (
        runId: RunId,
        ordinal: number,
        questions: ReadonlyArray<string>,
        cards: ReadonlyArray<string> = [`Card of ${runId}`],
      ) {
        const startedAt = yield* DateTime.now;
        const raised = yield* Effect.forEach(cards, raise);
        yield* TestClock.adjust("1 minute");
        const completedAt = yield* DateTime.now;
        const text = questions
          .map((question, index) => `**Just confirm — ${index + 1}. ${question}**`)
          .join("\n\n");
        yield* writeRun(coordinator, runId, "completed", { ordinal, startedAt, completedAt, text });
        const current = yield* projections.getThread(coordinator);
        yield* write("thread.metadata-updated", {
          ...current,
          openQuestions: [
            ...(current.openQuestions ?? []),
            ...detectAsks(text).questions.map((asked) => ({
              ...asked,
              firstAskedAt: completedAt,
              runId,
            })),
          ],
        });
        return raised.map(({ call }) => call.id);
      });
      const askedAfter = Effect.fnUntraced(function* <A, E>(change: Effect.Effect<A, E>) {
        const afterSequence = yield* sink.latestSequence({ threadId: coordinator });
        yield* change;
        yield* sink
          .stream({ threadId: coordinator, afterSequence, eventType: "thread.metadata-updated" })
          .pipe(Stream.runHead);
        const { openQuestions } = yield* projections.getThread(coordinator);
        return openQuestions?.flatMap(({ runId, text }) => (runId === undefined ? [] : [text]));
      });
      const approve = (id: CoordinatorCallId | undefined) =>
        calls.decide({ kind: "person" }, id!, { action: "approve", option: "yes" });

      // It waits all along, and no run here raised it.
      yield* raise("Card from before");
      yield* TestClock.adjust("1 minute");
      const [first, last] = yield* askBesideCard(
        RunId.make("run:one"),
        1,
        ["Read those fields?"],
        ["First card", "Last card"],
      );
      const [several] = yield* askBesideCard(RunId.make("run:several"), 2, [
        "Merge it?",
        "Keep it?",
      ]);
      const asking = yield* projections.getThread(coordinator);
      yield* write("thread.metadata-updated", {
        ...asking,
        ...carryQuestions(
          {
            openQuestions: asking.openQuestions ?? [],
            dismissedQuestionKeys: [],
            possibleQuestionAt: null,
          },
          RunId.make("run:without-a-reply"),
        ),
      });

      const all = ["Read those fields?", "Merge it?", "Keep it?"];
      assert.deepStrictEqual(yield* askedAfter(approve(several)), all);
      assert.deepStrictEqual(yield* askedAfter(approve(first)), all);
      assert.deepStrictEqual(yield* askedAfter(approve(last)), ["Merge it?", "Keep it?"]);
      const { closedQuestions, dismissedQuestionKeys } = yield* projections.getThread(coordinator);
      assert.deepStrictEqual(dismissedQuestionKeys ?? [], []);
      assert.deepStrictEqual(closedQuestions, [
        { text: "Read those fields?", runId: RunId.make("run:one") },
      ]);
    }).pipe(Effect.scoped, Effect.provide(orchestratedLayer), (test) =>
      Effect.andThen(TestClock.setTime(Date.parse(START)), test),
    ),
);

it.effect("reads what a stopped thread still waits for", () =>
  Effect.gen(function* () {
    const { write } = yield* setup;
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const inputs = yield* CoordinatorInputs;
    const now = DateTime.makeUnsafe(START);
    const child = ThreadId.make("thread:helper-chat");
    const plain = thread(driver, "agent");
    yield* write("thread.created", plain);
    yield* sink.write({
      events: [
        {
          type: "message.updated",
          id: EventId.make("event:last-words"),
          threadId: driver,
          occurredAt: now,
          payload: {
            createdBy: "agent",
            creationSource: "provider",
            id: MessageId.make("message:last-words"),
            threadId: driver,
            runId: null,
            nodeId: null,
            role: "assistant",
            text: "Built.\n\nI wait for your word.",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        },
      ],
    });
    const stillWaits = Effect.map(inputs.stopFacts(driver), (facts) => facts?.willBeWoken);
    assert.deepStrictEqual(yield* inputs.stopFacts(driver), {
      resultDelivered: false,
      willBeWoken: false,
      lastWords: "Built. I wait for your word.",
    });

    yield* write("thread.metadata-updated", {
      ...plain,
      openQuestions: [
        {
          key: "keep",
          text: "Keep it?",
          summary: "Keep it?",
          kind: "needs-your-call",
          firstAskedAt: now,
        },
      ],
    });
    assert.isTrue(yield* stillWaits);
    yield* write("thread.metadata-updated", {
      ...plain,
      pullRequests: [
        {
          host: "github.com",
          repository: "mayberuk/rucode",
          number: 1,
          url: "https://github.com/mayberuk/rucode/pull/1",
          source: "agent",
          linkedAt: START,
          snapshot: null,
          stack: null,
          watch: {
            startedAt: START,
            headSha: null,
            failedChecks: [],
            passed: false,
            passedChecks: [],
            remarksThrough: START,
            remarkIds: [],
            conflicting: false,
            wakes: 0,
          },
        },
      ],
    });
    assert.isTrue(yield* stillWaits);
    yield* write("thread.metadata-updated", plain);
    assert.isFalse(yield* stillWaits);

    yield* sql`
      INSERT INTO scheduled_tasks (
        task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
        workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
        created_by, creation_source, created_at, updated_at, next_run_at, last_run_status, run_count
      ) VALUES (
        'task:later', 'Later', 'Look again', 1, '{}', 'project:coordinator', ${driver},
        '{}', '{}', 'full-access', 'default', 'agent', 'mcp', ${START}, ${START}, ${START}, 'never', 0
      )
    `;
    assert.isTrue(yield* stillWaits);
    yield* sql`UPDATE scheduled_tasks SET enabled = 0`;

    const helper = (
      status: "running" | "completed",
      delivery: "pending" | "delivered" | undefined,
    ) =>
      sink.write({
        events: [
          {
            type: "subagent.updated",
            id: EventId.make(`event:helper:${status}:${delivery}`),
            threadId: driver,
            occurredAt: now,
            payload: {
              id: NodeId.make("node:helper"),
              threadId: driver,
              runId: null,
              parentNodeId: NodeId.make("node:parent"),
              origin: "app_owned",
              createdBy: "agent",
              driver: ProviderDriverKind.make("claudeAgent"),
              providerInstanceId: provider,
              providerThreadId: null,
              childThreadId: child,
              nativeTaskRef: null,
              prompt: "Look into it",
              title: "Helper",
              model: null,
              status,
              ...(delivery === undefined
                ? {}
                : { completionDelivery: { state: delivery, observedByRunId: null } }),
              result: null,
              startedAt: now,
              completedAt: status === "completed" ? now : null,
              updatedAt: now,
            },
          },
        ],
      });
    yield* write("thread.created", {
      ...thread(child, "agent"),
      lineage: { parentThreadId: driver, relationshipToParent: "subagent", rootThreadId: driver },
    });
    const ofChild = Effect.map(inputs.stopFacts(child), (facts) => [
      facts?.resultDelivered,
      facts?.willBeWoken,
    ]);
    yield* helper("running", undefined);
    assert.isTrue(yield* stillWaits);
    // Its result is still on the way to the thread.
    yield* helper("completed", "pending");
    assert.isTrue(yield* stillWaits);
    assert.deepStrictEqual(yield* ofChild, [false, true]);
    yield* helper("completed", "delivered");
    assert.deepStrictEqual(yield* ofChild, [true, true]);

    // A later turn, from a reminder say, stops with nobody told.
    yield* sink.write({
      events: [
        {
          type: "run.created",
          id: EventId.make("event:after-delivery"),
          threadId: child,
          occurredAt: now,
          payload: makeRun(
            child,
            RunId.make("run:after-delivery"),
            DateTime.add(now, { hours: 1 }),
            {
              ordinal: 1,
              status: "completed",
              userMessageId: MessageId.make("message:after-delivery"),
            },
          ),
        },
      ],
    });
    assert.deepStrictEqual(yield* ofChild, [false, true]);
  }).pipe(Effect.provide(realInputsLayer)),
);

it.effect("reads what a thread asks for the coordinator that runs it, only while it waits", () =>
  Effect.gen(function* () {
    const { write } = yield* setup;
    const sink = yield* EventSink.EventSinkV2;
    const inputs = yield* CoordinatorInputs;
    const asking: OrchestrationV2AppThread = {
      ...thread(driver, "agent"),
      overseenByThreadId: coordinator,
      openQuestions: [
        {
          key: "keep-the-name",
          text: "Keep the old name?",
          summary: "Keep the old name?",
          kind: "needs-your-call",
          firstAskedAt: DateTime.makeUnsafe(START),
          runId: RunId.make("run:asks"),
        },
        {
          key: "copied-question",
          text: "Publish it?",
          summary: "Publish it?",
          kind: "needs-your-call",
          firstAskedAt: DateTime.makeUnsafe(START),
          runId: RunId.make("run:elsewhere"),
        },
      ],
    };
    yield* write("thread.created", asking);
    yield* writeRun(driver, RunId.make("run:asks"), "completed");
    yield* writeRun(successor, RunId.make("run:elsewhere"), "completed");
    const asked = [{ runId: RunId.make("run:asks"), text: "Keep the old name?" }];
    assert.deepStrictEqual(yield* inputs.openQuestions(driver, coordinator), asked);
    assert.deepStrictEqual(yield* inputs.openQuestions(driver, successor), []);
    yield* write("thread.metadata-updated", { ...asking, settledOverride: "settled" });
    assert.deepStrictEqual(yield* inputs.openQuestions(driver, coordinator), []);

    const requestId = RuntimeRequestId.make("request:asks");
    const request = (
      id: RuntimeRequestId,
      kind: "user_input" | "command",
      status: "pending" | "resolved",
    ) =>
      sink.write({
        events: [
          {
            type: "runtime-request.updated",
            id: EventId.make(`event:${id}:${status}`),
            threadId: driver,
            occurredAt: DateTime.makeUnsafe(START),
            payload: {
              id,
              nodeId: NodeId.make(`node:${id}`),
              providerTurnId: null,
              nativeRequestRef: null,
              kind,
              status,
              responseCapability: { type: "message" },
              createdAt: DateTime.makeUnsafe(START),
              resolvedAt: null,
            },
          },
        ],
      });
    yield* request(RuntimeRequestId.make("request:approval"), "command", "pending");
    assert.strictEqual(yield* inputs.pendingInputRequest(driver), null);
    yield* request(requestId, "user_input", "pending");
    assert.strictEqual(yield* inputs.pendingInputRequest(driver), requestId);
    yield* request(requestId, "user_input", "resolved");
    assert.strictEqual(yield* inputs.pendingInputRequest(driver), null);
  }).pipe(Effect.provide(realInputsLayer)),
);

it.effect("reads whether a thread is in a turn, waits on its own task or is settled", () =>
  Effect.gen(function* () {
    const { write } = yield* setup;
    const sink = yield* EventSink.EventSinkV2;
    const inputs = yield* CoordinatorInputs;
    const now = DateTime.makeUnsafe(START);
    const quiet = {
      turnRunning: false,
      backgroundTasks: false,
      commandRunning: false,
      lastRunEndedAt: null,
      settled: false,
      snoozedUntil: null,
    };
    yield* write("thread.created", thread(driver, "agent"));
    assert.deepStrictEqual(yield* inputs.threadState(driver), quiet);
    yield* write("thread.metadata-updated", { ...thread(driver, "agent"), snoozedUntil: now });
    assert.deepStrictEqual(yield* inputs.threadState(driver), { ...quiet, snoozedUntil: START });
    yield* write("thread.metadata-updated", thread(driver, "agent"));

    const runId = RunId.make("run:gate");
    const turn = (status: "running" | "completed") => writeRun(driver, runId, status);
    yield* turn("running");
    assert.deepStrictEqual(yield* inputs.threadState(driver), { ...quiet, turnRunning: true });

    yield* turn("completed");
    const driverKind = ProviderDriverKind.make("claudeAgent");
    const command = (wait: { readonly awaited?: true }) =>
      sink.write({
        events: [
          {
            type: "provider-thread.updated",
            id: EventId.make(`event:provider-thread:${wait.awaited}`),
            threadId: driver,
            driver: driverKind,
            providerInstanceId: provider,
            occurredAt: now,
            payload: {
              id: ProviderThreadId.make("provider-thread:gate"),
              driver: driverKind,
              providerInstanceId: provider,
              providerSessionId: null,
              appThreadId: driver,
              ownerNodeId: null,
              nativeThreadRef: null,
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              pendingBackgroundTasks: [{ kind: "command", taskId: "task:gate", ...wait }],
            },
          },
        ],
      });
    yield* command({});
    const running = { ...quiet, commandRunning: true, lastRunEndedAt: START };
    assert.deepStrictEqual(yield* inputs.threadState(driver), running);
    yield* command({ awaited: true });
    assert.deepStrictEqual(yield* inputs.threadState(driver), {
      ...running,
      backgroundTasks: true,
    });

    const minutesLater = (minutes: number, ordinal: number) => {
      const startedAt = DateTime.addDuration(now, `${minutes} minutes`);
      return { ordinal, startedAt, completedAt: startedAt, text: "Done." };
    };
    const held = RunId.make("run:held");
    yield* writeRun(driver, held, "queued", minutesLater(1, 2));
    assert.include(yield* inputs.threadState(driver), {
      turnRunning: false,
      lastRunEndedAt: START,
    });
    yield* writeRun(driver, RunId.make("run:later"), "completed", minutesLater(2, 3));
    const heldRan = minutesLater(3, 2);
    yield* writeRun(driver, held, "completed", heldRan);
    assert.include(yield* inputs.threadState(driver), {
      lastRunEndedAt: DateTime.formatIso(heldRan.completedAt),
    });

    const settled = { ...thread(driver, "agent"), settledOverride: "settled" as const };
    yield* write("thread.metadata-updated", settled);
    assert.include(yield* inputs.threadState(driver), { settled: true });
  }).pipe(Effect.provide(realInputsLayer)),
);

it.effect("open cards follow a handover, also one made just before a restart", () =>
  Effect.gen(function* () {
    const { registry, raise, start, next } = yield* setup;
    yield* raise("Publish the release now?");
    yield* Effect.scoped(
      Effect.gen(function* () {
        yield* start;
        assert.deepStrictEqual(yield* next, {
          threadId: coordinator,
          overseenBy: null,
          waiting: ["Publish the release now?"],
        });
        yield* registry.setCoordinatorThread(successor);
        assert.deepStrictEqual(yield* next, {
          threadId: coordinator,
          overseenBy: null,
          waiting: [],
        });
        assert.deepStrictEqual(yield* next, {
          threadId: successor,
          overseenBy: null,
          waiting: ["Publish the release now?"],
        });
      }),
    );

    yield* registry.setCoordinatorThread(coordinator);
    yield* start;
    const afterRestart = [yield* next, yield* next];
    assert.sameDeepMembers(afterRestart, [
      { threadId: coordinator, overseenBy: null, waiting: ["Publish the release now?"] },
      { threadId: successor, overseenBy: null, waiting: [] },
    ]);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

const RUN_BY_COORDINATOR: ReadonlyArray<OverseenReason> = [
  "launched-by-coordinator",
  "dispatch-driver",
  "dispatch-planner",
];

it.effect(
  "hands an agent's thread to the coordinator that links it, and only follows a person's",
  () =>
    Effect.gen(function* () {
      const { registry, raise, addThread, start, next } = yield* setup;
      yield* start;
      yield* next;
      const oversee = Effect.fnUntraced(function* (
        reason: OverseenReason,
        createdBy: "user" | "agent",
      ) {
        const threadId = ThreadId.make(`thread:${createdBy}:${reason}`);
        yield* addThread(threadId, createdBy);
        yield* registry.oversee({ threadId, reason, createdBy: "coordinator" });
        return threadId;
      });
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      for (const reason of RUN_BY_COORDINATOR) {
        const threadId = yield* oversee(reason, "agent");
        assert.deepStrictEqual(yield* next, { threadId, overseenBy: coordinator, waiting: [] });
        const push = yield* projections.getAgentAwarenessSnapshot(threadId);
        assert.strictEqual(push.threads[0]?.overseenByThreadId, coordinator);
      }
      for (const reason of RUN_BY_COORDINATOR) {
        const threadId = yield* oversee(reason, "user");
        assert.deepStrictEqual(yield* next, { threadId, overseenBy: null, waiting: [] });
        const shell = yield* projections.getThreadShell(threadId);
        assert.strictEqual(shell?.followedByThreadId, coordinator);
      }
      // A coordinator can record "marked-by-person" itself, so the reason does not make a chat theirs.
      for (const reason of ["dispatch-pair", "marked-by-person", "evidence-helper"] as const) {
        const threadId = yield* oversee(reason, "agent");
        assert.deepStrictEqual(yield* next, { threadId, overseenBy: coordinator, waiting: [] });
      }
      yield* raise("Publish the release now?");
      assert.strictEqual((yield* next).threadId, coordinator);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("sends nothing while a mark is unchanged, and lifts it on release", () =>
  Effect.gen(function* () {
    const { registry, addThread, start, next } = yield* setup;
    yield* addThread(driver, "agent");
    yield* registry.oversee({
      threadId: driver,
      reason: "dispatch-driver",
      createdBy: "coordinator",
    });
    yield* start;
    yield* next;
    assert.deepStrictEqual(yield* next, {
      threadId: driver,
      overseenBy: coordinator,
      waiting: [],
    });
    yield* registry.setStage(driver, { stage: "building" });
    yield* registry.setHold(driver, null);
    yield* registry.release(driver);
    assert.deepStrictEqual(yield* next, { threadId: driver, overseenBy: null, waiting: [] });
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

const farEnvironment = EnvironmentId.make("environment:far");
const farFollower = { environmentId: farEnvironment, name: "Far coordinator", runs: true };
const launchedByFar = (id: ThreadId): OrchestrationV2AppThread => ({
  ...thread(id, "agent"),
  launchedFrom: {
    environmentId: farEnvironment,
    threadId: ThreadId.make("thread:far-coordinator"),
    title: "Far coordinator",
    coordinates: true,
  },
});
const putFarOversight = Effect.fnUntraced(function* (id: ThreadId, releasedAt: string | null) {
  const store = yield* CoordinatorStore.CoordinatorStore;
  yield* store.putRecord({
    kind: "remote-oversight",
    id,
    threadId: id,
    status: releasedAt === null ? "active" : "released",
    createdAt: START,
    updatedAt: START,
    body: {
      environmentId: farEnvironment,
      coordinatorName: "Far coordinator",
      matchedBy: "dispatch",
      createdAt: START,
      releasedAt,
    },
  });
});

it.effect("carries another environment's follower to a chat and lifts it on release", () =>
  Effect.gen(function* () {
    const { registry, addThread, start, next } = yield* setup;
    yield* addThread(driver, "agent");
    yield* putFarOversight(driver, null);
    yield* start;
    yield* next;
    assert.deepStrictEqual(yield* next, {
      threadId: driver,
      overseenBy: null,
      waiting: [],
      followedFrom: farFollower,
    });
    yield* registry.release(driver);
    assert.deepStrictEqual(yield* next, { threadId: driver, overseenBy: null, waiting: [] });
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    assert.isNull((yield* projections.getThread(driver)).followedFrom);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("settles followers at a start: one released just before it, one never recorded", () =>
  Effect.gen(function* () {
    const { write, start, next } = yield* setup;
    const launched = ThreadId.make("thread:launched-far");
    yield* write("thread.created", { ...thread(driver, "agent"), followedFrom: farFollower });
    yield* putFarOversight(driver, START);
    yield* write("thread.created", launchedByFar(launched));
    yield* start;
    yield* next;
    assert.sameDeepMembers(
      [yield* next, yield* next],
      [
        { threadId: driver, overseenBy: null, waiting: [] },
        { threadId: launched, overseenBy: null, waiting: [], followedFrom: farFollower },
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("the orchestrator stores a follower on the shell and drops one nobody backs", () =>
  Effect.gen(function* () {
    const { write } = yield* setup;
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const launched = ThreadId.make("thread:launched-far");
    yield* write("thread.created", launchedByFar(launched));
    yield* write("thread.created", { ...thread(driver, "agent"), followedFrom: farFollower });
    const launchedAfter = yield* sink.latestSequence({ threadId: launched });
    const driverAfter = yield* sink.latestSequence({ threadId: driver });
    yield* Layer.build(ThreadCoordination.layer);

    for (const [threadId, afterSequence, followedFrom] of [
      [launched, launchedAfter, farFollower],
      [driver, driverAfter, undefined],
    ] as const) {
      yield* sink
        .stream({ threadId, afterSequence, eventType: "thread.metadata-updated" })
        .pipe(Stream.runHead);
      assert.deepStrictEqual(
        (yield* projections.getThreadShell(threadId))?.followedFrom,
        followedFrom,
      );
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(orchestratedLayer),
    // Set before the layers build, or their hourly cleanup replays every hour since 1970.
    (test) => Effect.andThen(TestClock.setTime(Date.parse(START)), test),
  ),
);

it.effect("reads a coordinator's messages and allowed actions back from its tool calls", () =>
  Effect.gen(function* () {
    yield* setup;
    const sink = yield* EventSink.EventSinkV2;
    const { records } = yield* CoordinatorInputs;
    const now = DateTime.makeUnsafe(START);
    const calls = [
      ["coordinator_message", { kind: "directive", threadId: driver, text: "Stop at the PR." }, {}],
      ["coordinator_message", { kind: "answer", threadId: driver, answers: { q1: "Yes" } }, {}],
      ["t3_thread_send", { threadId: successor, message: "Carry on." }, {}],
      ["coordinator_message", { kind: "answer", threadId: driver, text: "Never sent." }, null],
      [
        "coordinator_check_grant",
        { request: { action: "merge", repository: "o/r", pullRequest: 7 } },
        { content: JSON.stringify({ allowed: true }) },
      ],
      [
        "coordinator_check_grant",
        { request: { action: "raise-spend-ceiling", run: "run-1", currentUsd: 4, newUsd: 5 } },
        { content: JSON.stringify({ allowed: true }) },
      ],
      [
        "coordinator_check_grant",
        { request: { action: "deploy" } },
        { content: JSON.stringify({ allowed: false }) },
      ],
    ] as const;
    yield* sink.write({
      events: calls.map(([tool, input, output], index) =>
        turnItemUpdatedEvent(
          `event:call:${index}`,
          makeDynamicToolItem(coordinator, TurnItemId.make(`item:call:${index}`), now, {
            toolName: `mcp__t3-code__${tool}`,
            ordinal: index + 1,
            input,
            ...(output === null ? { status: "failed" } : { output }),
          }),
        ),
      ),
    });

    const since = "2026-12-22T00:00:00.000Z";
    assert.deepStrictEqual(yield* records.sent(coordinator, since), [
      { threadId: successor, kind: "message", at: START, text: "Carry on." },
      { threadId: driver, kind: "answer", at: START, text: "Yes" },
      { threadId: driver, kind: "directive", at: START, text: "Stop at the PR." },
    ]);
    assert.deepStrictEqual(yield* records.allowed(coordinator, since), [
      { at: START, what: "raise-spend-ceiling run-1 from $4 to $5" },
      { at: START, what: "merge o/r #7" },
    ]);
    assert.deepStrictEqual(yield* records.sent(coordinator, "2026-12-23T00:00:00.000Z"), []);
  }).pipe(Effect.provide(realInputsLayer)),
);

it.effect("names what the ending session left running, with what it takes to start it again", () =>
  Effect.gen(function* () {
    const { write } = yield* setup;
    const sink = yield* EventSink.EventSinkV2;
    const { records } = yield* CoordinatorInputs;
    const now = DateTime.makeUnsafe(START);
    const active = ProviderThreadId.make("provider-thread:active");
    const old = ProviderThreadId.make("provider-thread:old");
    yield* write("thread.metadata-updated", {
      ...thread(coordinator, "user"),
      activeProviderThreadId: active,
    });
    yield* writeRun(coordinator, RunId.make("run:active"), "running", undefined, active);
    const session = (id: ProviderThreadId, taskId: string) =>
      providerThreadUpdatedEvent(
        `event:${id}`,
        makeProviderThread(coordinator, id, now, {
          pendingBackgroundTasks: [
            {
              kind: "command",
              taskId,
              description: "Run checks",
              itemId: TurnItemId.make(`item:${taskId}`),
            },
          ],
        }),
      );
    const helper = (title: string, status: "running" | "completed", runId = "run:active") => ({
      type: "subagent.updated" as const,
      id: EventId.make(`event:helper:${title}`),
      threadId: coordinator,
      occurredAt: now,
      payload: {
        id: NodeId.make(`node:${title}`),
        threadId: coordinator,
        runId: RunId.make(runId),
        parentNodeId: NodeId.make("node:parent"),
        origin: "provider_native" as const,
        createdBy: "agent" as const,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: provider,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Look into it",
        title,
        model: null,
        status,
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    });
    yield* sink.write({
      events: [
        session(old, "old"),
        session(active, "checks"),
        turnItemUpdatedEvent(
          "event:command",
          makeTurnItem(coordinator, TurnItemId.make("item:checks"), now, {
            type: "command_execution",
            input: "cd /work/main && timeout 600 npm test",
            output:
              "Command running in background. Output is being written to: /tmp/tasks/b1.output. You will be told.",
          }),
        ),
        helper("Find the leak", "running"),
        helper("Finished", "completed"),
        helper("Earlier session", "running", "run:old"),
      ],
    });

    assert.deepStrictEqual(yield* records.leftRunning(coordinator), [
      { kind: "helper", label: "Find the leak" },
      {
        kind: "shell",
        label: "Run checks (id checks)",
        command: {
          text: "cd /work/main && timeout 600 npm test",
          outputFile: "/tmp/tasks/b1.output",
        },
      },
    ]);
  }).pipe(Effect.provide(realInputsLayer)),
);

it.effect("reads the facts that go under a driver's question", () =>
  Effect.gen(function* () {
    const { write } = yield* setup;
    const sink = yield* EventSink.EventSinkV2;
    const { records } = yield* CoordinatorInputs;
    const now = DateTime.makeUnsafe(START);
    assert.strictEqual(yield* records.failingCheck(driver), undefined);
    yield* write("thread.created", {
      ...thread(driver, "agent"),
      worktreePath: "/work/driver",
      pullRequests: [
        {
          host: "github.com",
          repository: "o/r",
          number: 7,
          url: "https://github.com/o/r/pull/7",
          source: "manual",
          linkedAt: START,
          stack: null,
          snapshot: {
            state: "open",
            title: "Tap targets",
            headBranch: "fix",
            baseBranch: "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: START,
            headSha: "head-a",
          },
          watch: {
            startedAt: START,
            headSha: "head-a",
            failedChecks: ["lint"],
            passed: false,
            passedChecks: [],
            remarksThrough: START,
            remarkIds: [],
            conflicting: false,
            wakes: 0,
          },
        },
      ],
    });
    assert.strictEqual(yield* records.latestCommit(driver), "3f2a91c Larger tap targets");
    assert.strictEqual(yield* records.failingCheck(driver), "lint (#7)");

    const requestId = RuntimeRequestId.make("request:card");
    yield* sink.write({
      events: [
        turnItemUpdatedEvent(
          "event:card",
          makeTurnItem(driver, TurnItemId.make("item:card"), now, {
            type: "user_input_request",
            status: "waiting",
            requestId,
            questions: [
              {
                id: "q1",
                header: "Simulator",
                question: "May we start our own simulator?",
                options: [
                  { label: "Now", description: "Start it" },
                  { label: "Later", description: "Wait" },
                ],
              },
            ],
          }),
        ),
      ],
    });
    assert.strictEqual(
      yield* records.cardQuestion(driver, requestId),
      "May we start our own simulator?\nOption A: Now (Start it)\nOption B: Later (Wait)\nAnswer with: requestId request:card, answers keyed q1",
    );
  }).pipe(Effect.provide(committedLayer)),
);
