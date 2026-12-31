import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { makeSubagentChildThread } from "@t3tools/provider-core/server/subagentProjection";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as NeedsYouQuestionReactor from "./NeedsYouQuestionReactor.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { runOrchestratorV2Scenario } from "../../testkit/OrchestratorScenario.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const databaseLayer = SqlitePersistence.layerMemory;
const layerTest = Layer.merge(
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(databaseLayer)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "needs-you-questions" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    { databaseLayer, runEffectWorker: false },
  ),
);

const threadId = ThreadId.make("thread:needs-you-questions");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const decision = "**Needs your call — 1. Keep the existing name?**";
const confirmation = "**Just confirm — 2. Ship this on Friday?**";
const differentQuestion = "**Needs your call — 3. Use the alternate design?**";

const runScenario = (name: string, commands: ReadonlyArray<OrchestrationV2Command> = []) =>
  runOrchestratorV2Scenario({ name, commands, projectionThreadIds: [threadId] });

const readThread = (name: string) =>
  runScenario(name).pipe(Effect.map((result) => result.projections.get(threadId)!.thread));

const createThread = runScenario("create the thread", [
  {
    type: "thread.create",
    commandId: CommandId.make("create:needs-you-questions"),
    threadId,
    projectId: ProjectId.make("project:needs-you-questions"),
    title: "Release planning",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  },
]);

const startReactor = NeedsYouQuestionReactor.NeedsYouQuestionReactor.use((reactor) =>
  reactor.start(),
).pipe(Effect.provide(NeedsYouQuestionReactor.layer));

const setup = Effect.andThen(createThread, startReactor);

const completion = (ordinal: number) => ({
  id: RunId.make(`run:needs-you-questions:${ordinal}`),
  completedAt: DateTime.add(DateTime.makeUnsafe("2026-12-01T12:00:00Z"), { minutes: ordinal }),
});

const writeRun = Effect.fnUntraced(function* (
  ordinal: number,
  text: string,
  status: "completed" | "failed" | "interrupted" = "completed",
  prompt: Pick<OrchestrationV2ConversationMessage, "createdBy" | "senderThreadId"> & {
    readonly id?: MessageId;
  } = {
    createdBy: "user",
  },
  owner = threadId,
) {
  const eventSink = yield* EventSink.EventSinkV2;
  const { id: runId, completedAt } = completion(ordinal);
  const startedAt = DateTime.subtract(completedAt, { seconds: 10 });
  const run: OrchestrationV2Run = {
    id: runId,
    threadId: owner,
    ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: null,
    userMessageId: prompt.id ?? MessageId.make(`${runId}:prompt`),
    rootNodeId: null,
    activeAttemptId: null,
    status,
    requestedAt: startedAt,
    startedAt,
    completedAt,
    checkpointId: null,
    contextHandoffId: null,
  };
  yield* eventSink.write({
    events: [
      {
        id: EventId.make(`${runId}:prompt`),
        type: "message.updated",
        threadId,
        runId,
        occurredAt: startedAt,
        payload: {
          ...prompt,
          creationSource: prompt.createdBy === "user" ? "web" : "mcp",
          id: run.userMessageId,
          threadId,
          runId,
          nodeId: null,
          role: "user",
          text: "Continue",
          attachments: [],
          streaming: false,
          createdAt: startedAt,
          updatedAt: startedAt,
        },
      },
      {
        id: EventId.make(`${runId}:answer`),
        type: "turn-item.updated",
        threadId: owner,
        runId,
        occurredAt: startedAt,
        payload: {
          type: "assistant_message",
          id: TurnItemId.make(`${runId}:answer`),
          messageId: MessageId.make(`${runId}:answer`),
          threadId: owner,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          phase: "final_answer",
          status: "completed",
          title: null,
          startedAt,
          completedAt: startedAt,
          updatedAt: startedAt,
          text,
          streaming: false,
        },
      },
      {
        id: EventId.make(`${runId}:finished`),
        type: "run.updated",
        threadId: owner,
        runId,
        occurredAt: completedAt,
        payload: run,
      },
    ],
  });
});

const untilRecorded = Effect.fnUntraced(function* <E, R>(
  label: string,
  trigger: Effect.Effect<void, E, R>,
) {
  const eventSink = yield* EventSink.EventSinkV2;
  const afterSequence = yield* eventSink.latestSequence({ threadId });
  yield* trigger;
  yield* eventSink
    .stream({ threadId, afterSequence, eventType: "thread.metadata-updated" })
    .pipe(Stream.runHead);
  return yield* readThread(`read questions after ${label}`);
});

const completeRun = (ordinal: number, text: string, prompt?: Parameters<typeof writeRun>[3]) =>
  untilRecorded(`run ${ordinal}`, writeRun(ordinal, text, "completed", prompt));

it.effect("records both question formats with the run's completion time", () =>
  Effect.gen(function* () {
    yield* setup;
    const thread = yield* completeRun(1, [decision, confirmation].join("\n"));
    expect(thread.openQuestions).toHaveLength(2);
    expect(thread.openQuestions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          text: "Keep the existing name?",
          kind: "needs-your-call",
          runId: completion(1).id,
          messageId: MessageId.make(`${completion(1).id}:answer`),
          firstAskedAt: completion(1).completedAt,
        }),
        expect.objectContaining({
          text: "Ship this on Friday?",
          kind: "just-confirm",
          runId: completion(1).id,
          messageId: MessageId.make(`${completion(1).id}:answer`),
          firstAskedAt: completion(1).completedAt,
        }),
      ]),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the first-asked time for a repeated question and clears an omitted one", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* completeRun(1, [decision, confirmation].join("\n"));
    const thread = yield* completeRun(2, decision);
    expect(thread.openQuestions).toEqual([
      expect.objectContaining({
        text: "Keep the existing name?",
        firstAskedAt: completion(1).completedAt,
      }),
    ]);
    expect(thread.closedQuestions ?? []).toEqual([]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the person's questions through an agent's run, until the overseer answers", () =>
  Effect.gen(function* () {
    yield* setup;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const coordinator = ThreadId.make("thread:coordinator");
    yield* completeRun(1, decision);
    const fromAgent = { createdBy: "agent" as const, senderThreadId: coordinator };
    const woken = yield* completeRun(2, confirmation, fromAgent);
    expect(woken.openQuestions?.map(({ text }) => text)).toEqual([
      "Keep the existing name?",
      "Ship this on Friday?",
    ]);
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const marked = yield* projections.getThreadShell(threadId);
    expect(marked?.openQuestions?.map(({ summary }) => summary)).toEqual(["Ship this on Friday?"]);

    yield* orchestrator.dispatch({
      type: "thread.coordination.sync",
      commandId: CommandId.make("oversee:needs-you-questions"),
      threadId,
      overseenByThreadId: coordinator,
      followedByThreadId: coordinator,
      waitingCalls: [],
      settledQuestions: [],
    });
    const overseen = yield* completeRun(3, "Done.", fromAgent);
    expect(overseen.overseenByThreadId).toBe(coordinator);
    expect(overseen.openQuestions).toEqual([]);
    expect(overseen.closedQuestions).toEqual([
      { text: "Keep the existing name?", runId: completion(1).id },
      { text: "Ship this on Friday?", runId: completion(2).id },
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["question-taken-over:sample", "account-ask-note:sample:answered"])(
  "keeps a question marked through the run a server note starts (%s)",
  (noteId) =>
    Effect.gen(function* () {
      yield* setup;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const asked = yield* completeRun(1, decision);
      const note = { createdBy: "agent" as const, id: MessageId.make(noteId) };
      yield* writeRun(2, "Understood.", "completed", note);
      // What the reactor sends for that run, so the test need not wait on a record that changes nothing.
      yield* orchestrator.dispatch({
        type: "thread.questions.record",
        commandId: CommandId.make("record:note-run"),
        threadId,
        runId: completion(2).id,
        completedAt: DateTime.formatIso(completion(2).completedAt),
        questions: [],
        possibleQuestion: false,
      });

      expect((yield* readThread("read after the note")).openQuestions).toEqual(asked.openQuestions);
      const shell = yield* projections.getThreadShell(threadId);
      expect(shell?.openQuestions?.map(({ summary }) => summary)).toEqual([
        "Keep the existing name?",
      ]);
      expect(shell?.pendingRuntimeRequest).toMatchObject({ kind: "user_input" });
    }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a question a note's reply asked through a silent run that carries it", () =>
  Effect.gen(function* () {
    yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const coordinator = ThreadId.make("thread:coordinator");
    yield* orchestrator.dispatch({
      type: "thread.coordination.sync",
      commandId: CommandId.make("oversee:note-then-silent"),
      threadId,
      overseenByThreadId: coordinator,
      followedByThreadId: coordinator,
      waitingCalls: [],
      settledQuestions: [],
    });
    yield* completeRun(1, confirmation);
    const note = {
      createdBy: "agent" as const,
      id: MessageId.make("question-still-needed:sample"),
    };
    yield* completeRun(2, decision, note);
    // A silent run the coordinator started carries the question over to itself.
    yield* completeRun(3, "", { createdBy: "agent", senderThreadId: coordinator });
    const shell = yield* projections.getThreadShell(threadId);
    expect(shell?.openQuestions?.map(({ summary }) => summary)).toContain(
      "Keep the existing name?",
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps a question on record, unmarked, when their next run ends without a reply", () =>
  Effect.gen(function* () {
    yield* setup;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* completeRun(1, decision);
    const before = yield* projections.getThreadShell(threadId);
    expect(before?.pendingRuntimeRequest).toMatchObject({ kind: "user_input" });

    const thread = yield* completeRun(2, "");
    expect(thread.openQuestions?.map(({ text }) => text)).toEqual(["Keep the existing name?"]);
    const after = yield* projections.getThreadShell(threadId);
    expect(after?.pendingRuntimeRequest).toBeNull();
  }).pipe(Effect.provide(layerTest)),
);

it.effect("ignores question lines inside a fenced code block", () =>
  Effect.gen(function* () {
    yield* setup;
    const thread = yield* completeRun(
      1,
      ["Example Markdown:", "```md", decision, "```", "", confirmation].join("\n"),
    );
    expect(thread.openQuestions?.map(({ text }) => text)).toEqual(["Ship this on Friday?"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["failed", "interrupted"] as const)(
  "leaves the recorded questions unchanged when a run is %s",
  (status) =>
    Effect.gen(function* () {
      yield* setup;
      yield* completeRun(1, decision);
      const eventSink = yield* EventSink.EventSinkV2;
      const afterSequence = yield* eventSink.latestSequence({ threadId });
      yield* writeRun(2, differentQuestion, status);
      yield* writeRun(3, [decision, confirmation].join("\n"));

      // A later reaction on the same thread finishes after any reaction to the unsuccessful run.
      const completionUpdate = yield* eventSink
        .stream({ threadId, afterSequence, eventType: "thread.metadata-updated" })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "thread.metadata-updated" &&
              (event.payload.openQuestions?.some(
                (question) => question.runId === completion(3).id,
              ) ??
                false),
          ),
          Stream.runHead,
          Effect.flatMap(Effect.fromOption),
        );
      const updates = yield* eventSink
        .stream({
          threadId,
          afterSequence,
          throughSequence: completionUpdate.sequence,
          eventType: "thread.metadata-updated",
        })
        .pipe(Stream.runCollect);
      expect(updates).toHaveLength(1);
      const thread = yield* readThread("read questions after the next completed run");
      expect(thread.openQuestions).toHaveLength(2);
      expect(thread.openQuestions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            text: "Keep the existing name?",
            firstAskedAt: completion(1).completedAt,
          }),
          expect.objectContaining({
            text: "Ship this on Friday?",
            firstAskedAt: completion(3).completedAt,
          }),
        ]),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("leaves a delegated child's question to its parent, so the child can still settle", () =>
  Effect.gen(function* () {
    yield* setup;
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* completeRun(1, decision);
    expect(parent.openQuestions).toHaveLength(1);
    const childId = ThreadId.make("thread:needs-you-questions:child");
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("create:child"),
          type: "thread.created",
          threadId: childId,
          occurredAt: completion(1).completedAt,
          payload: makeSubagentChildThread({
            parentThread: parent,
            childThreadId: childId,
            parentNodeId: NodeId.make("node:needs-you-questions:child"),
            activeProviderThreadId: null,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            title: "Child",
            now: completion(1).completedAt,
            createdBy: "agent",
            creationSource: "mcp",
          }),
        },
      ],
    });
    yield* writeRun(2, differentQuestion, "completed", undefined, childId);
    // The reaction to the child's run starts before this one, whose record ends the wait.
    yield* completeRun(3, confirmation);

    const { thread } = yield* projections.getThreadRecords(childId, []);
    for (const field of [
      "openQuestions",
      "questionAlertId",
      "dismissedQuestionKeys",
      "possibleQuestionAt",
    ])
      expect(thread).not.toHaveProperty(field);
    const candidates = yield* projections.getSettlementCandidates();
    expect(candidates.map(({ id }) => id)).toEqual([childId]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("dismisses at startup the questions a delegated child copied from its parent", () =>
  Effect.gen(function* () {
    yield* setup;
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parent = yield* completeRun(1, [decision, confirmation].join("\n"));
    const childId = ThreadId.make("thread:needs-you-questions:old-child");
    const { sequence } = (yield* eventSink.write({
      events: [
        {
          id: EventId.make("create:old-child"),
          type: "thread.created",
          threadId: childId,
          occurredAt: completion(1).completedAt,
          payload: {
            ...parent,
            id: childId,
            lineage: {
              ...parent.lineage,
              parentThreadId: threadId,
              relationshipToParent: "subagent",
            },
          },
        },
      ],
    })).at(-1)!;
    expect((yield* projections.getThreadShell(childId))?.pendingRuntimeRequest).not.toBeNull();

    yield* startReactor;
    yield* eventSink
      .stream({ threadId: childId, afterSequence: sequence, eventType: "thread.metadata-updated" })
      .pipe(Stream.take(2), Stream.runDrain);

    const child = yield* projections.getThreadShell(childId);
    expect(child?.pendingRuntimeRequest).toBeNull();
    expect((yield* readThread("read the parent")).openQuestions).toEqual(parent.openQuestions);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("ignores a late question record from an older completed run", () =>
  Effect.gen(function* () {
    yield* setup;
    yield* completeRun(1, decision);
    const before = yield* completeRun(2, confirmation);
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const { storedEvents } = yield* orchestrator.dispatch({
      type: "thread.questions.record",
      commandId: CommandId.make("record:stale-run"),
      threadId,
      runId: completion(1).id,
      completedAt: DateTime.formatIso(completion(1).completedAt),
      questions: [],
      possibleQuestion: false,
    });
    expect(storedEvents).toEqual([]);
    expect(yield* readThread("read after a stale record")).toEqual(before);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["thread.question.dismiss", "thread.user-input.dismiss"] as const)(
  "remembers a dismissal by %s until a completed run omits the question",
  (type) =>
    Effect.gen(function* () {
      yield* setup;
      const asked = yield* completeRun(1, decision);
      const key = asked.openQuestions![0]!.key;
      const command = { commandId: CommandId.make("dismiss:decision"), threadId };
      const dismissed = yield* runScenario("dismiss the question", [
        type === "thread.question.dismiss"
          ? { ...command, type, questionKey: key }
          : { ...command, type, requestId: RuntimeRequestId.make(`question:${key}`) },
      ]);
      const thread = dismissed.projections.get(threadId)!.thread;
      expect(thread.openQuestions).toEqual([]);
      expect(thread.dismissedQuestionKeys).toEqual([key]);

      const repeated = yield* completeRun(2, [decision, confirmation].join("\n"));
      expect(repeated.openQuestions?.map(({ text }) => text)).toEqual(["Ship this on Friday?"]);
      expect(repeated.dismissedQuestionKeys).toEqual([key]);

      const omitted = yield* completeRun(3, confirmation);
      expect(omitted.dismissedQuestionKeys).toEqual([]);

      const askedAgain = yield* completeRun(4, decision);
      expect(askedAgain.openQuestions).toEqual([
        expect.objectContaining({ key, firstAskedAt: completion(4).completedAt }),
      ]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("rejects dismissal of an unknown key without changing the thread", () =>
  Effect.gen(function* () {
    yield* setup;
    const before = yield* completeRun(1, decision);
    const eventSink = yield* EventSink.EventSinkV2;
    const sequence = yield* eventSink.latestSequence({ threadId });
    const rejected = yield* runScenario("try dismissing an unknown question", [
      {
        type: "thread.question.dismiss",
        commandId: CommandId.make("dismiss:unknown"),
        threadId,
        questionKey: "unknown",
      },
    ]).pipe(Effect.flip);

    expect(rejected).toMatchObject({
      _tag: "OrchestratorDispatchError",
      cause: "This question has already been answered.",
    });
    expect(yield* eventSink.latestSequence({ threadId })).toBe(sequence);
    expect(yield* readThread("read after a rejected dismissal")).toEqual(before);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("records at startup the question of a run that ended just before the last stop", () =>
  Effect.gen(function* () {
    yield* createThread;
    yield* writeRun(1, decision);
    const asked = yield* untilRecorded("the start", startReactor);
    expect(asked.openQuestions?.map(({ text }) => text)).toEqual(["Keep the existing name?"]);

    yield* runScenario("dismiss the question", [
      {
        type: "thread.question.dismiss",
        commandId: CommandId.make("dismiss:before-restart"),
        threadId,
        questionKey: asked.openQuestions![0]!.key,
      },
    ]);
    yield* startReactor;
    const later = yield* completeRun(2, confirmation, { createdBy: "agent" });
    expect(later.openQuestions?.map(({ text }) => text)).toEqual(["Ship this on Friday?"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  ["a settled thread's last question", { settled: true, rolledBack: false }],
  ["the question of a run rolled back before the stop", { settled: false, rolledBack: true }],
] as const)("leaves %s alone at startup", ([, { settled, rolledBack }]) =>
  Effect.gen(function* () {
    yield* createThread;
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const quietId = ThreadId.make("thread:needs-you-questions:quiet");
    const { id: runId, completedAt } = completion(1);
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("create:quiet"),
          type: "thread.created",
          threadId: quietId,
          occurredAt: completion(0).completedAt,
          payload: {
            ...(yield* readThread("read the source")),
            id: quietId,
            ...(settled ? { settledOverride: "settled", settledAt: completedAt } : {}),
          },
        },
      ],
    });
    yield* writeRun(1, decision, "completed", undefined, quietId);
    if (rolledBack) {
      const run = (yield* projections.getRun(quietId, runId))!;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("rolled-back:1"),
            type: "run.updated",
            threadId: quietId,
            runId,
            occurredAt: completion(2).completedAt,
            payload: { ...run, status: "rolled_back" },
          },
        ],
      });
    }
    // The quiet thread's reaction starts before this one, whose record ends the wait.
    yield* writeRun(2, confirmation);
    yield* untilRecorded("the start", startReactor);

    const { thread } = yield* projections.getThreadRecords(quietId, []);
    expect(thread.settledOverride).toBe(settled ? "settled" : null);
    expect(thread.openQuestions).toBeUndefined();
  }).pipe(Effect.provide(layerTest)),
);

it.live("records a question whose first attempt was rejected", () =>
  Effect.gen(function* () {
    yield* setup;
    const eventSink = yield* EventSink.EventSinkV2;
    const { id, completedAt } = completion(1);
    yield* eventSink.commitRejectedCommand({
      commandId: CommandId.make(`server:record-questions:${id}:${DateTime.formatIso(completedAt)}`),
      threadId,
      commandType: "thread.questions.record",
      rejectedAt: completedAt,
      error: "database is locked",
    });
    const thread = yield* completeRun(1, decision);
    expect(thread.openQuestions?.map(({ text }) => text)).toEqual(["Keep the existing name?"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("holds automatic settlement for a question, before and after it is recorded", () =>
  Effect.gen(function* () {
    yield* createThread;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* writeRun(1, decision);
    const { updatedAt } = yield* readThread("read the sweep's snapshot");
    const autoSettle = (attempt: string) =>
      orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make(`server:auto-settle:${attempt}`),
        threadId,
        snapshotAt: updatedAt,
      });
    const refusal = { cause: `Thread ${threadId} is asking a question.` };
    expect(yield* autoSettle("before the record").pipe(Effect.flip)).toMatchObject(refusal);

    const { openQuestions } = yield* untilRecorded("the start", startReactor);
    expect(yield* autoSettle("after the record").pipe(Effect.flip)).toMatchObject(refusal);

    yield* orchestrator.dispatch({
      type: "thread.question.dismiss",
      commandId: CommandId.make("dismiss:before-settle"),
      threadId,
      questionKey: openQuestions![0]!.key,
    });
    yield* autoSettle("after the dismissal");
    expect((yield* readThread("read the settled thread")).settledOverride).toBe("settled");
  }).pipe(Effect.provide(layerTest)),
);
