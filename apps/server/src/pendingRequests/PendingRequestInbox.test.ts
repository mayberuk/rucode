import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import {
  PendingInboxAlreadyAnsweredError,
  type PendingInboxAnswer,
  type PendingInboxPrompt,
  type PendingInboxQuestion,
  PendingInboxNotAnswerableError,
  PendingInboxNotFoundError,
} from "@t3tools/contracts/pendingRequestInbox";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as PendingRequestInbox from "./PendingRequestInbox.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed: answers wait in the outbox"),
} as ProviderAdapter.ProviderAdapter["Service"];

// Holds every dispatch, once its caller has passed its own checks, until both racers arrive.
let dispatchGate: Effect.Effect<void> | undefined;
let dispatchCount = 0;

const layerDatabase = SqlitePersistence.layerMemory;
const layerHarness = ProviderReplayHarness.layerWithRegistry(
  { name: "pending-request-inbox" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  { databaseLayer: layerDatabase, runEffectWorker: false },
);
const layerThreads = Layer.unwrap(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    return Layer.mock(ThreadManagement.ThreadManagementService)({
      dispatch: (command) =>
        Effect.sync(() => {
          dispatchCount++;
        }).pipe(
          Effect.andThen(dispatchGate ?? Effect.void),
          Effect.andThen(orchestrator.dispatch(command)),
        ),
    });
  }),
).pipe(Layer.provide(layerHarness));
const layerDependencies = Layer.mergeAll(
  layerThreads,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({ enqueueCommand: (effect) => effect }),
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-pending-request-inbox-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
  Layer.mock(DocumentText.DocumentText)({}),
  NodeServices.layer,
  NodeCrypto.layer,
  layerDatabase,
);
const layerTest = Layer.mergeAll(
  layerHarness,
  PendingRequestInbox.layer.pipe(Layer.provideMerge(layerDependencies)),
);

const colorQuestion: OrchestrationV2UserInputQuestion = {
  id: "color",
  header: "Color",
  question: "Which color?",
  options: [
    { label: "Blue", description: "Calm", value: "blue" },
    { label: "Red", description: "Loud" },
  ],
};
const sizesQuestion: OrchestrationV2UserInputQuestion = {
  id: "sizes",
  header: "Sizes",
  question: "Which sizes?",
  multiSelect: true,
  options: [
    { label: "Small", description: "S" },
    { label: "Large", description: "L" },
  ],
};
const noteQuestion: OrchestrationV2UserInputQuestion = {
  id: "note",
  header: "Note",
  question: "Anything else?",
  options: [],
};

type SeedPrompt =
  | {
      readonly type: "questions";
      readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
    }
  | {
      readonly type: "approval";
      readonly requestKind: ProviderRequestKind;
      readonly prompt?: string;
      readonly reason?: string;
    };

const sessionFor = (threadId: ThreadId) => ProviderSessionId.make(`session:${threadId}`);

const seedThread = Effect.fnUntraced(function* (
  name: string,
  options: { readonly projectId?: string; readonly withSession?: boolean } = {},
) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:${name}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${name}`),
    threadId,
    projectId: ProjectId.make(options.projectId ?? `project:${name}`),
    title: `Thread ${name}`,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  if (options.withSession !== false) {
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`session-event:${name}`),
          type: "provider-session.attached",
          threadId,
          occurredAt: now,
          payload: {
            id: sessionFor(threadId),
            driver: adapter.driver,
            providerInstanceId: instanceId,
            status: "ready",
            cwd: "/repo",
            model: modelSelection.model,
            capabilities: CodexProviderCapabilities,
            createdAt: now,
            updatedAt: now,
            lastError: null,
          },
        },
      ],
    });
  }
  return threadId;
});

const seedRequest = Effect.fnUntraced(function* (
  threadId: ThreadId,
  name: string,
  prompt: SeedPrompt,
  options: {
    readonly status?: OrchestrationV2RuntimeRequest["status"];
    readonly resumable?: boolean;
    readonly createdAtSeconds?: number;
    readonly card?: boolean;
  } = {},
) {
  const eventSink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const requestId = RuntimeRequestId.make(`request:${name}`);
  const nodeId = NodeId.make(`node:${name}`);
  const status = options.status ?? "pending";
  const item = {
    id: TurnItemId.make(`item:${name}`),
    threadId,
    runId: null,
    nodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "waiting" as const,
    title: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
    requestId,
  };
  yield* eventSink.write({
    events: [
      {
        id: EventId.make(`request-event:${name}`),
        type: "runtime-request.updated",
        threadId,
        nodeId,
        occurredAt: now,
        payload: {
          id: requestId,
          nodeId,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: prompt.type === "questions" ? "user_input" : prompt.requestKind,
          status,
          responseCapability:
            options.resumable === false
              ? { type: "not_resumable", reason: "The provider session ended." }
              : { type: "live", providerSessionId: sessionFor(threadId) },
          createdAt: DateTime.add(now, { seconds: options.createdAtSeconds ?? 0 }),
          resolvedAt: status === "pending" ? null : now,
        },
      },
      ...(options.card === false
        ? []
        : [
            {
              id: EventId.make(`item-event:${name}`),
              type: "turn-item.updated" as const,
              threadId,
              nodeId,
              occurredAt: now,
              payload:
                prompt.type === "questions"
                  ? { ...item, type: "user_input_request" as const, questions: prompt.questions }
                  : {
                      ...item,
                      type: "approval_request" as const,
                      requestKind: prompt.requestKind,
                      ...(prompt.prompt === undefined ? {} : { prompt: prompt.prompt }),
                      ...(prompt.reason === undefined ? {} : { reason: prompt.reason }),
                    },
            },
          ]),
    ],
  });
  return requestId;
});

const requestState = Effect.fnUntraced(function* (threadId: ThreadId, requestId: RuntimeRequestId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projection = yield* orchestrator.getThreadProjection(threadId);
  return projection.runtimeRequests.find((request) => request.id === requestId);
});

const resolvedEventCount = Effect.fnUntraced(function* (
  threadId: ThreadId,
  requestId: RuntimeRequestId,
) {
  const eventSink = yield* EventSink.EventSinkV2;
  const events = yield* eventSink
    .stream({ threadId, throughSequence: yield* eventSink.latestSequence() })
    .pipe(Stream.runCollect);
  return Array.from(events).filter(
    ({ event }) =>
      event.type === "runtime-request.updated" &&
      event.payload.id === requestId &&
      event.payload.status === "resolved",
  ).length;
});

const answer = (threadId: ThreadId, requestId: RuntimeRequestId, body: PendingInboxAnswer) =>
  PendingRequestInbox.PendingRequestInbox.use((inbox) =>
    inbox.answer({ threadId, requestId, body }),
  );

const makeRaceGate = Effect.gen(function* () {
  const arrived = yield* Ref.make(0);
  const bothArrived = yield* Deferred.make<void>();
  return Effect.gen(function* () {
    if ((yield* Ref.updateAndGet(arrived, (count) => count + 1)) === 2) {
      yield* Deferred.succeed(bothArrived, undefined);
    }
    yield* Deferred.await(bothArrived);
  });
});

it.effect("lists pending questions and approvals across threads, oldest first", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at
      ) VALUES
        ('project:alpha', 'Alpha', '/work/alpha', '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('project:beta', 'Beta', '/work/beta', '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    `;
    const a = yield* seedThread("list-a", { projectId: "project:alpha" });
    const b = yield* seedThread("list-b", { projectId: "project:beta" });
    const questions = { type: "questions" as const, questions: [colorQuestion, sizesQuestion] };
    yield* seedRequest(b, "choices", questions, { createdAtSeconds: 1 });
    yield* seedRequest(
      a,
      "approval",
      { type: "approval", requestKind: "command", prompt: "make clean", reason: "Frees disk" },
      { createdAtSeconds: 2 },
    );
    yield* seedRequest(
      a,
      "typed",
      { type: "questions", questions: [colorQuestion, noteQuestion] },
      { createdAtSeconds: 3 },
    );
    yield* seedRequest(b, "stale", questions, { createdAtSeconds: 4, resumable: false });
    yield* seedRequest(
      a,
      "elicitation",
      { type: "approval", requestKind: "mcp-elicitation", prompt: "Pick a server" },
      { createdAtSeconds: 5 },
    );
    yield* seedRequest(
      b,
      "bare-approval",
      { type: "approval", requestKind: "file-change" },
      { createdAtSeconds: 6 },
    );
    for (const status of ["resolved", "expired", "cancelled"] as const) {
      yield* seedRequest(a, status, questions, { status, createdAtSeconds: 0 });
    }

    const { items } = yield* PendingRequestInbox.PendingRequestInbox.use((inbox) => inbox.list());
    const now = yield* DateTime.now;
    const at = (seconds: number) => DateTime.formatIso(DateTime.add(now, { seconds }));
    const colorChoice: PendingInboxQuestion = {
      id: "color",
      header: "Color",
      question: "Which color?",
      multiSelect: false,
      options: [
        { label: "Blue", value: "blue", description: "Calm" },
        { label: "Red", value: "Red", description: "Loud" },
      ],
    };
    const choicePrompt: PendingInboxPrompt = {
      type: "questions",
      questions: [
        colorChoice,
        {
          id: "sizes",
          header: "Sizes",
          question: "Which sizes?",
          multiSelect: true,
          options: [
            { label: "Small", value: "Small", description: "S" },
            { label: "Large", value: "Large", description: "L" },
          ],
        },
      ],
    };
    assert.deepStrictEqual(
      items.map((item) => ({ ...item, createdAt: DateTime.formatIso(item.createdAt) })),
      [
        {
          threadId: b,
          requestId: RuntimeRequestId.make("request:choices"),
          projectName: "Beta",
          threadTitle: "Thread list-b",
          createdAt: at(1),
          answerable: true,
          prompt: choicePrompt,
        },
        {
          threadId: a,
          requestId: RuntimeRequestId.make("request:approval"),
          projectName: "Alpha",
          threadTitle: "Thread list-a",
          createdAt: at(2),
          answerable: true,
          prompt: {
            type: "approval",
            requestKind: "command",
            prompt: "make clean",
            reason: "Frees disk",
          },
        },
        {
          threadId: a,
          requestId: RuntimeRequestId.make("request:typed"),
          projectName: "Alpha",
          threadTitle: "Thread list-a",
          createdAt: at(3),
          answerable: false,
          prompt: {
            type: "questions",
            questions: [
              colorChoice,
              {
                id: "note",
                header: "Note",
                question: "Anything else?",
                multiSelect: false,
                options: [],
              },
            ],
          },
        },
        {
          threadId: b,
          requestId: RuntimeRequestId.make("request:stale"),
          projectName: "Beta",
          threadTitle: "Thread list-b",
          createdAt: at(4),
          answerable: false,
          prompt: choicePrompt,
        },
        {
          threadId: a,
          requestId: RuntimeRequestId.make("request:elicitation"),
          projectName: "Alpha",
          threadTitle: "Thread list-a",
          createdAt: at(5),
          answerable: false,
          prompt: {
            type: "approval",
            requestKind: "mcp-elicitation",
            prompt: "Pick a server",
            reason: null,
          },
        },
        {
          threadId: b,
          requestId: RuntimeRequestId.make("request:bare-approval"),
          projectName: "Beta",
          threadTitle: "Thread list-b",
          createdAt: at(6),
          answerable: true,
          prompt: { type: "approval", requestKind: "file-change", prompt: "", reason: null },
        },
      ],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("warns once about a pending request that has no card and leaves it out", () =>
  Effect.gen(function* () {
    const threadId = yield* seedThread("cardless");
    yield* seedRequest(
      threadId,
      "cardless",
      { type: "questions", questions: [colorQuestion] },
      {
        card: false,
      },
    );
    const warnings: Array<unknown> = [];
    const logger = Logger.make(({ logLevel, message }) => {
      if (logLevel === "Warn") warnings.push(message);
    });
    const list = PendingRequestInbox.PendingRequestInbox.use((inbox) => inbox.list()).pipe(
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );
    assert.deepStrictEqual(yield* list, { items: [] });
    assert.deepStrictEqual(yield* list, { items: [] });
    assert.deepStrictEqual(warnings, [
      [
        "pending runtime request has no prompt card",
        { threadId, requestId: RuntimeRequestId.make("request:cardless") },
      ],
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("answers every question of a request in one call", () =>
  Effect.gen(function* () {
    const threadId = yield* seedThread("answer-all");
    const requestId = yield* seedRequest(threadId, "answer-all", {
      type: "questions",
      questions: [colorQuestion, sizesQuestion],
    });
    const answers = { color: "Red", sizes: ["Large", "Small"] };
    assert.deepStrictEqual(yield* answer(threadId, requestId, { type: "answers", answers }), {
      outcome: "answered",
    });
    const resolved = yield* requestState(threadId, requestId);
    assert.strictEqual(resolved?.status, "resolved");
    assert.deepStrictEqual(resolved?.answers, answers);
    assert.isUndefined(resolved?.decision);
    assert.strictEqual(yield* resolvedEventCount(threadId, requestId), 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["accept", "decline"] as const)("resolves an approval with %s", (decision) =>
  Effect.gen(function* () {
    const threadId = yield* seedThread(`approval-${decision}`);
    const requestId = yield* seedRequest(threadId, `approval-${decision}`, {
      type: "approval",
      requestKind: "command",
      prompt: "make clean",
    });
    assert.deepStrictEqual(yield* answer(threadId, requestId, { type: "decision", decision }), {
      outcome: "answered",
    });
    const resolved = yield* requestState(threadId, requestId);
    assert.strictEqual(resolved?.status, "resolved");
    assert.strictEqual(resolved?.decision, decision);
    assert.isUndefined(resolved?.answers);
    assert.isUndefined(resolved?.feedback);
    assert.strictEqual(yield* resolvedEventCount(threadId, requestId), 1);
  }).pipe(Effect.provide(layerTest)),
);

const choices = { type: "questions" as const, questions: [colorQuestion, sizesQuestion] };
const approval = { type: "approval" as const, requestKind: "command" as const, prompt: "make" };
const validChoices = { color: "blue", sizes: ["Small"] };
const notAnswerable = (reason: PendingInboxNotAnswerableError["reason"]) =>
  new PendingInboxNotAnswerableError({ code: "not_answerable", reason });
const notFound = new PendingInboxNotFoundError({ code: "not_found" });

it.effect("rejects a request with no questions without dispatching an answer", () =>
  Effect.gen(function* () {
    const threadId = yield* seedThread("no-questions");
    const prompt = { type: "questions", questions: [] } as const;
    const requestId = yield* seedRequest(threadId, "no-questions", prompt);
    const { items } = yield* PendingRequestInbox.PendingRequestInbox.use((inbox) => inbox.list());
    assert.deepStrictEqual(
      items.map(({ requestId, prompt, answerable }) => ({ requestId, prompt, answerable })),
      [{ requestId, prompt, answerable: false }],
    );

    const dispatchesBefore = dispatchCount;
    const error = yield* answer(threadId, requestId, { type: "answers", answers: {} }).pipe(
      Effect.flip,
    );
    assert.instanceOf(error, PendingInboxNotAnswerableError);
    assert.strictEqual(error.reason, "typed_answer_needed");
    assert.strictEqual(dispatchCount, dispatchesBefore);
    assert.strictEqual((yield* requestState(threadId, requestId))?.status, "pending");
  }).pipe(Effect.provide(layerTest)),
);

interface RefusalScenario {
  readonly case: string;
  readonly prompt: SeedPrompt;
  readonly target?: "unknown-request" | "other-thread" | "missing-thread";
  readonly status?: OrchestrationV2RuntimeRequest["status"];
  readonly resumable?: boolean;
  readonly body: PendingInboxAnswer;
  readonly expected:
    | PendingInboxAlreadyAnsweredError
    | PendingInboxNotFoundError
    | PendingInboxNotAnswerableError;
}

const refusalScenarios: ReadonlyArray<RefusalScenario> = [
  {
    case: "an unknown request",
    prompt: choices,
    target: "unknown-request" as const,
    body: { type: "answers", answers: validChoices },
    expected: notFound,
  },
  {
    case: "a request on another thread",
    prompt: choices,
    target: "other-thread" as const,
    body: { type: "answers", answers: validChoices },
    expected: notFound,
  },
  {
    case: "a thread that does not exist",
    prompt: choices,
    target: "missing-thread" as const,
    body: { type: "answers", answers: validChoices },
    expected: notFound,
  },
  ...(["resolved", "expired", "cancelled"] as const).map((status) => ({
    case: `a ${status} request`,
    prompt: choices,
    status,
    body: { type: "answers" as const, answers: validChoices },
    expected: new PendingInboxAlreadyAnsweredError({ code: "already_answered", status }),
  })),
  {
    case: "a request the provider cannot resume",
    prompt: choices,
    resumable: false,
    body: { type: "answers", answers: validChoices },
    expected: notAnswerable("not_resumable"),
  },
  {
    case: "a question without options",
    prompt: { type: "questions" as const, questions: [colorQuestion, noteQuestion] },
    body: { type: "answers", answers: { color: "blue", note: "blue" } },
    expected: notAnswerable("typed_answer_needed"),
  },
  {
    case: "an MCP elicitation",
    prompt: { type: "approval" as const, requestKind: "mcp-elicitation" as const },
    body: { type: "decision", decision: "accept" },
    expected: notAnswerable("typed_answer_needed"),
  },
  {
    case: "a decision for questions",
    prompt: choices,
    body: { type: "decision", decision: "accept" },
    expected: notAnswerable("invalid_answer"),
  },
  {
    case: "answers for an approval",
    prompt: approval,
    body: { type: "answers", answers: {} },
    expected: notAnswerable("invalid_answer"),
  },
  {
    case: "an unknown question",
    prompt: choices,
    body: { type: "answers", answers: { ...validChoices, shape: "blue" } },
    expected: notAnswerable("invalid_answer"),
  },
  {
    case: "a missing question",
    prompt: choices,
    body: { type: "answers", answers: { color: "blue" } },
    expected: notAnswerable("invalid_answer"),
  },
  {
    case: "free text",
    prompt: choices,
    body: { type: "answers", answers: { ...validChoices, color: "Green, please" } },
    expected: notAnswerable("invalid_answer"),
  },
  {
    case: "an option's label where its value differs",
    prompt: choices,
    body: { type: "answers", answers: { ...validChoices, color: "Blue" } },
    expected: notAnswerable("invalid_answer"),
  },
  {
    case: "a list for a single choice",
    prompt: choices,
    body: { type: "answers", answers: { ...validChoices, color: ["blue"] } },
    expected: notAnswerable("invalid_answer"),
  },
  {
    case: "an empty multi-select",
    prompt: choices,
    body: { type: "answers", answers: { ...validChoices, sizes: [] } },
    expected: notAnswerable("invalid_answer"),
  },
  {
    case: "a multi-select with a value it does not offer",
    prompt: choices,
    body: { type: "answers", answers: { ...validChoices, sizes: ["Small", "Huge"] } },
    expected: notAnswerable("invalid_answer"),
  },
  {
    case: "a single value for a multi-select",
    prompt: choices,
    body: { type: "answers", answers: { ...validChoices, sizes: "Small" } },
    expected: notAnswerable("invalid_answer"),
  },
  {
    case: "a multi-select naming one option twice",
    prompt: choices,
    body: { type: "answers", answers: { ...validChoices, sizes: ["Small", "Small"] } },
    expected: notAnswerable("invalid_answer"),
  },
];

it.effect.each(refusalScenarios)("refuses $case and changes nothing", (scenario) =>
  Effect.gen(function* () {
    const name = `refuse-${scenario.case.replaceAll(/[^a-z]+/g, "-")}`;
    const threadId = yield* seedThread(name);
    const otherThreadId = yield* seedThread(`${name}-other`);
    const requestId = yield* seedRequest(threadId, name, scenario.prompt, {
      ...(scenario.status === undefined ? {} : { status: scenario.status }),
      ...(scenario.resumable === undefined ? {} : { resumable: scenario.resumable }),
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const sequenceBefore = yield* eventSink.latestSequence();
    const before = yield* requestState(threadId, requestId);
    const dispatchesBefore = dispatchCount;

    const error = yield* answer(
      scenario.target === "other-thread"
        ? otherThreadId
        : scenario.target === "missing-thread"
          ? ThreadId.make("thread:missing")
          : threadId,
      scenario.target === "unknown-request" ? RuntimeRequestId.make("request:unknown") : requestId,
      scenario.body,
    ).pipe(Effect.flip);

    assert.strictEqual(Object.getPrototypeOf(error), Object.getPrototypeOf(scenario.expected));
    assert.deepStrictEqual({ ...error }, { ...scenario.expected });
    assert.strictEqual(dispatchCount, dispatchesBefore);
    assert.strictEqual(yield* eventSink.latestSequence(), sequenceBefore);
    assert.deepStrictEqual(yield* requestState(threadId, requestId), before);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the dispatch failure when the request is still pending afterwards", () =>
  Effect.gen(function* () {
    // Without a provider session the decider refuses the answer and the request stays pending.
    const threadId = yield* seedThread("no-session", { withSession: false });
    const requestId = yield* seedRequest(threadId, "no-session", choices);
    const error = yield* answer(threadId, requestId, {
      type: "answers",
      answers: validChoices,
    }).pipe(Effect.flip);
    assert.notInstanceOf(error, PendingInboxAlreadyAnsweredError);
    assert.include(error, {
      _tag: "OrchestratorDispatchError",
      cause: `Provider session ${sessionFor(threadId)} was not found.`,
    });
    assert.strictEqual((yield* requestState(threadId, requestId))?.status, "pending");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("records one answer when the panel and a RuCode client answer at the same time", () =>
  Effect.gen(function* () {
    const threadId = yield* seedThread("race-client");
    const requestId = yield* seedRequest(threadId, "race-client", {
      type: "questions",
      questions: [colorQuestion],
    });
    const panelAnswers = { color: "Red" };
    const clientAnswers = { color: "blue" };
    const dispatchesBefore = dispatchCount;
    dispatchGate = yield* makeRaceGate;
    const [panel, client] = yield* Effect.all(
      [
        Effect.exit(answer(threadId, requestId, { type: "answers", answers: panelAnswers })),
        Effect.exit(
          ThreadMessageIntake.dispatchCommand(
            {
              type: "runtime-request.respond",
              commandId: CommandId.make("race-client:rucode"),
              threadId,
              requestId,
              answers: clientAnswers,
            },
            { managesProviders: true },
          ),
        ),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.ensuring(Effect.sync(() => (dispatchGate = undefined))));

    // Both passed their own checks and reached dispatch, so the orchestrator's guard decided.
    assert.strictEqual(dispatchCount - dispatchesBefore, 2);
    assert.notStrictEqual(Exit.isSuccess(panel), Exit.isSuccess(client));
    const resolved = yield* requestState(threadId, requestId);
    assert.strictEqual(resolved?.status, "resolved");
    if (Exit.isSuccess(panel)) {
      assert.deepStrictEqual(panel.value, { outcome: "answered" });
      assert.deepStrictEqual(resolved?.answers, panelAnswers);
      const rejection = yield* Effect.flip(client);
      assert.include(rejection, {
        _tag: "OrchestratorDispatchError",
        cause: `Runtime request ${requestId} is resolved.`,
      });
    } else {
      assert.deepStrictEqual(resolved?.answers, clientAnswers);
      const refusal = yield* Effect.flip(panel);
      assert.instanceOf(refusal, PendingInboxAlreadyAnsweredError);
      assert.deepStrictEqual({ ...refusal }, { code: "already_answered", status: "resolved" });
    }
    assert.strictEqual(yield* resolvedEventCount(threadId, requestId), 1);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("answers once and refuses the other when two panel answers race", () =>
  Effect.gen(function* () {
    const threadId = yield* seedThread("race-panel");
    const requestId = yield* seedRequest(threadId, "race-panel", {
      type: "questions",
      questions: [colorQuestion],
    });
    const answersByIndex = [{ color: "Red" }, { color: "blue" }];
    const dispatchesBefore = dispatchCount;
    dispatchGate = yield* makeRaceGate;
    const exits = yield* Effect.forEach(
      answersByIndex,
      (answers) => Effect.exit(answer(threadId, requestId, { type: "answers", answers })),
      { concurrency: "unbounded" },
    ).pipe(Effect.ensuring(Effect.sync(() => (dispatchGate = undefined))));

    assert.strictEqual(dispatchCount - dispatchesBefore, 2);
    const winner = exits.findIndex(Exit.isSuccess);
    const loser = exits.findIndex(Exit.isFailure);
    assert.deepStrictEqual([winner, loser].toSorted(), [0, 1]);
    const loserExit = exits[loser]!;
    const refusal = yield* Effect.flip(loserExit);
    assert.instanceOf(refusal, PendingInboxAlreadyAnsweredError);
    assert.deepStrictEqual({ ...refusal }, { code: "already_answered", status: "resolved" });
    assert.deepStrictEqual(
      (yield* requestState(threadId, requestId))?.answers,
      answersByIndex[winner],
    );
    assert.strictEqual(yield* resolvedEventCount(threadId, requestId), 1);
  }).pipe(Effect.provide(layerTest)),
);
