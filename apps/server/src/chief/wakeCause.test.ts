import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { backgroundWorkNotification } from "@t3tools/provider-core/server/notification";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import * as Projection from "../orchestration-v2/ProjectionStore.ts";
import { remoteQuestionNotice } from "../peer/remoteQuestion.ts";
import * as Store from "../persistence/CoordinatorStore.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { readWakeOrigin, type ThreadReader } from "./wakeCause.ts";

const database = Layer.merge(Store.layer, Projection.layer).pipe(
  Layer.provide(Layer.mergeAll(Sqlite.layerMemory, NodeCrypto.layer)),
);
const chief = ThreadId.make("chief");
const senderThreadId = ThreadId.make("sender");
const environmentId = EnvironmentId.make("desk");
const scheduledTaskId = ScheduledTaskId.make("schedule");
const user = { createdBy: "user", creationSource: "web" } as const;
const person = { cause: "person", ownAct: true, typed: false, tellKey: null } as const;
const agent = { cause: "agent", ownAct: false, typed: false, tellKey: null } as const;

const resume = {
  ...user,
  text: "",
  notification: { source: { kind: "system" }, outcome: "updated", summary: "Resumed thread" },
} as const;
const restartText =
  "Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.";
const restartPrompt = {
  text: restartText,
  notification: {
    source: { kind: "system" },
    outcome: "updated",
    summary: "RuCode restarted and resumed this turn",
    detail: restartText,
  },
} as const;
const delegatedResult = (parentRunId: RunId) => ({
  text: 'Delegated task "Build" [completed] in child thread worker (…uild):\nBuilt',
  delegatedCompletion: { parentRunId, generation: 1, taskIds: [NodeId.make("build")] },
});
const remoteQuestion = (sourceRunId?: RunId) => ({
  text: remoteQuestionNotice("review", environmentId, senderThreadId, "request"),
  notification: {
    source: { kind: "delegated_task", taskIds: [NodeId.make("review")] },
    ...(sourceRunId === undefined ? {} : { sourceRunId }),
    outcome: "updated",
    summary: "Delegated task has a question",
    threads: [{ environmentId, threadId: senderThreadId }],
  } as const,
});
const linkResult = (sourceRunId: RunId) => ({
  notification: {
    source: { kind: "background_task" },
    outcome: "completed",
    summary: "Linked desk",
    sourceRunId,
  } as const,
});

const fixture = Effect.gen(function* () {
  const store = yield* Store.CoordinatorStore;
  const projection = yield* Projection.ProjectionStoreV2;
  const now = yield* DateTime.now;
  yield* projection.apply(threadCreatedEvent("created", makeThread(chief, now)));
  const threads: ThreadReader = {
    getThreadRecords: (id, fields, filter) =>
      projection.getThreadRecords(id, fields, filter).pipe(Effect.orDie),
  };
  const message = (run: OrchestrationV2Run, input: Partial<OrchestrationV2ConversationMessage>) => {
    const id = input.id ?? run.userMessageId;
    return projection.apply(
      messageUpdatedEvent(
        id,
        makeMessage(chief, id, now, {
          role: "user",
          createdBy: "agent",
          creationSource: "server",
          runId: run.id,
          ...input,
        }),
      ),
    );
  };
  let ordinal = 0;
  const start = Effect.fn("test.start")(function* (
    input: Partial<OrchestrationV2ConversationMessage>,
    links: Partial<OrchestrationV2Run> = {},
  ) {
    const id = RunId.make(`run-${++ordinal}`);
    const run = makeRun(chief, id, now, {
      ordinal,
      userMessageId: input.id ?? MessageId.make(`prompt-${ordinal}`),
      ...links,
    });
    yield* projection.apply(runEvent(id, "run.created", run));
    yield* message(run, input);
    return run;
  });
  return {
    threads,
    store,
    start,
    message,
    steer: (run: OrchestrationV2Run) => message(run, { ...user, id: MessageId.make("steer") }),
    read: (run: OrchestrationV2Run) => readWakeOrigin({ threads, store }, run),
  };
});

it.effect.each([
  ["web", user, { ...person, typed: true }],
  ["mobile", { ...user, creationSource: "mobile" }, { ...person, typed: true }],
  ["agent", { text: "The person said yes" }, agent],
  ["agent sender", { createdBy: "user", senderThreadId }, agent],
  [
    "linked sender",
    {
      createdBy: "user",
      linkedSender: { environmentId, threadId: senderThreadId, title: "Build" },
    },
    agent,
  ],
  ["personal schedule", { createdBy: "user", scheduledTaskId }, person],
  ["scheduled client message", { ...user, scheduledTaskId }, person],
  ["agent schedule", { scheduledTaskId }, agent],
] as const)("uses the recorded sender for %s", ([, input, expected]) =>
  Effect.gen(function* () {
    const { read, start } = yield* fixture;
    expect(yield* read(yield* start(input))).toEqual(expected);
  }).pipe(Effect.provide(database)),
);

it.effect.each([
  ["chief-setting:1", person],
  ["reply-refused:1", person],
  ["chief-answer:1", person],
  ["chief-answer:by-time:1", agent],
  ["chief-answer:by-chief:1", agent],
  ["watch:reminder:1", agent],
  ["held:1", agent],
  ["reply-for-person:1", { ...person, ownAct: false }],
] as const)("tracks %s and a later steer separately", ([tellKey, expected]) =>
  Effect.gen(function* () {
    const { read, start, steer } = yield* fixture;
    const run = yield* start({ id: MessageId.make(`chief-tell:chief:${tellKey}`) });
    expect(yield* read(run)).toEqual({ ...expected, tellKey });
    yield* steer(run);
    expect(yield* read(run)).toEqual({ ...person, tellKey });
  }).pipe(Effect.provide(database)),
);

it.effect.each([
  ["passed", "person", { ...person, ownAct: false }],
  ["passed", "chief", agent],
  ["passed", null, agent],
  ["held", "person", agent],
] as const)("checks a %s message with mark %s", ([status, awaited, expected]) =>
  Effect.gen(function* () {
    const { start, store, read, steer } = yield* fixture;
    const run = yield* start({ senderThreadId });
    const at = "2026-12-13T09:00:00.000Z";
    yield* store.putRecord({
      kind: "chief-held",
      id: run.userMessageId,
      status,
      createdAt: at,
      updatedAt: at,
      threadId: senderThreadId,
      body: {
        messageId: run.userMessageId,
        seq: 1,
        text: "Done",
        environmentId,
        threadId: senderThreadId,
        title: "Build",
        environmentLabel: "Desk",
        at,
        awaited,
        batchId: null,
      },
    });
    expect(yield* read(run)).toEqual(expected);
    yield* steer(run);
    expect(yield* read(run)).toEqual(person);
  }).pipe(Effect.provide(database)),
);

it.effect.each([
  { kind: "command", label: "build", outcome: "completed", exitCode: 0 },
  { kind: "subagent", label: "Build", outcome: "completed", childThreadId: senderThreadId },
] as const)("shows a $kind result without a source even after another agent turn", (report) =>
  Effect.gen(function* () {
    const { read, start } = yield* fixture;
    const result = {
      creationSource: "provider",
      text: "Background task completed.",
      notification: backgroundWorkNotification([report]),
    } as const;
    yield* start(user);
    expect(yield* read(yield* start(result))).toEqual(person);
    yield* start({ id: MessageId.make("chief-tell:chief:held:1") });
    const late = yield* start(result);
    expect(yield* read(late)).toEqual(person);
    const restart = yield* start(restartPrompt, { restartContinuationOfRunId: late.id });
    expect(yield* read(restart)).toEqual(person);
  }).pipe(Effect.provide(database)),
);

it.effect("shows a background notification without a source or any earlier turn", () =>
  Effect.gen(function* () {
    const { read, start } = yield* fixture;
    const run = yield* start({
      notification: { source: { kind: "background_task" }, outcome: "updated", summary: "Built" },
    });
    expect(yield* read(run)).toEqual(person);
  }).pipe(Effect.provide(database)),
);

it.effect("does not count a web Resume as a typed message", () =>
  Effect.gen(function* () {
    const { read, start } = yield* fixture;
    const first = yield* start(user);
    const manual = yield* start(resume, { manualContinuationOfRunId: first.id });
    expect(yield* read(manual)).toEqual(person);
  }).pipe(Effect.provide(database)),
);

it.effect("counts Resume on an agent's turn as the person's own act", () =>
  Effect.gen(function* () {
    const { read, start } = yield* fixture;
    const first = yield* start({});
    const manual = yield* start(resume, { manualContinuationOfRunId: first.id });
    expect(yield* read(manual)).toEqual(person);
    const restart = yield* start(restartPrompt, { restartContinuationOfRunId: manual.id });
    expect(yield* read(restart)).toEqual(person);
  }).pipe(Effect.provide(database)),
);

it.effect("follows every continuation back to the person without inheriting typed", () =>
  Effect.gen(function* () {
    const { read, start } = yield* fixture;
    const first = yield* start(user);
    const other = yield* start({});
    const restart = yield* start(restartPrompt, { restartContinuationOfRunId: first.id });
    const usage = yield* start(
      { text: "Continue where you left off." },
      { usageLimitContinuationOfRunId: first.id },
    );
    const helper = yield* start(delegatedResult(first.id));
    const notification = yield* start(linkResult(first.id));
    for (const run of [restart, usage, helper, notification]) {
      expect(yield* read(run), run.id).toEqual(person);
    }
    const automated = yield* start(delegatedResult(other.id));
    expect(yield* read(automated)).toEqual(agent);
    expect(yield* read(yield* start({}, { usageLimitContinuationOfRunId: other.id }))).toEqual(
      agent,
    );
    const background = yield* start(linkResult(other.id));
    expect(yield* read(background)).toEqual(agent);
  }).pipe(Effect.provide(database)),
);

it.effect.each([
  ["reply-for-person:1", { ...person, ownAct: false }],
  ["held:1", agent],
] as const)(
  "inherits the original key and ownership through two hops from %s",
  ([tellKey, origin]) =>
    Effect.gen(function* () {
      const { read, start, steer } = yield* fixture;
      const first = yield* start({ id: MessageId.make(`chief-tell:chief:${tellKey}`) });
      const usage = yield* start(
        { text: "Continue where you left off." },
        { usageLimitContinuationOfRunId: first.id },
      );
      const restart = yield* start(restartPrompt, { restartContinuationOfRunId: usage.id });
      expect(yield* read(restart)).toEqual({ ...origin, tellKey });
      yield* steer(restart);
      expect(yield* read(restart)).toEqual({ ...person, tellKey });
    }).pipe(Effect.provide(database)),
);

it.effect("follows a steered helper result through a restart and keeps the opening tell key", () =>
  Effect.gen(function* () {
    const { read, start, message } = yield* fixture;
    const first = yield* start(user);
    const automated = yield* start({});
    const active = yield* start({ id: MessageId.make("chief-tell:chief:held:1") });
    yield* message(active, { id: MessageId.make("current"), ...remoteQuestion(active.id) });
    yield* message(active, { id: MessageId.make("question"), ...remoteQuestion(automated.id) });
    expect(yield* read(active)).toEqual({ ...agent, tellKey: "held:1" });
    yield* message(active, { id: MessageId.make("result"), ...delegatedResult(first.id) });
    expect(yield* read(active)).toEqual({ ...person, tellKey: "held:1" });
    const restart = yield* start(restartPrompt, { restartContinuationOfRunId: active.id });
    expect(yield* read(restart)).toEqual({ ...person, tellKey: "held:1" });
  }).pipe(Effect.provide(database)),
);

it.effect("follows a steered question as well as the opening completion", () =>
  Effect.gen(function* () {
    const { read, start, message } = yield* fixture;
    const first = yield* start(user);
    const automated = yield* start({});
    const active = yield* start(delegatedResult(automated.id));
    yield* message(active, { id: MessageId.make("question"), ...remoteQuestion(first.id) });
    expect(yield* read(active)).toEqual(person);
  }).pipe(Effect.provide(database)),
);

it.effect("a steered result that only carries an awaited reply is not the person's own act", () =>
  Effect.gen(function* () {
    const { read, start, message } = yield* fixture;
    const awaited = yield* start({ id: MessageId.make("chief-tell:chief:reply-for-person:1") });
    const active = yield* start({});
    yield* message(active, { id: MessageId.make("result"), ...delegatedResult(awaited.id) });
    expect(yield* read(active)).toEqual({ ...person, ownAct: false });
  }).pipe(Effect.provide(database)),
);

it.effect("shows a steered result when its parent is missing or unnamed", () =>
  Effect.gen(function* () {
    const { read, start, message } = yield* fixture;
    for (const input of [delegatedResult(RunId.make("missing")), remoteQuestion()]) {
      const active = yield* start({});
      yield* message(active, { id: MessageId.make(`result-${active.id}`), ...input });
      expect(yield* read(active)).toEqual(person);
    }
  }).pipe(Effect.provide(database)),
);

it.effect("shows a steered result when reading its parent fails", () =>
  Effect.gen(function* () {
    const { start, message, threads, store } = yield* fixture;
    const first = yield* start({});
    const active = yield* start({});
    yield* message(active, { id: MessageId.make("result"), ...delegatedResult(first.id) });
    const unreadable: ThreadReader = {
      getThreadRecords: (threadId, fields, filter) =>
        filter?.runIds?.includes(first.id)
          ? Effect.fail(new OrchestratorProjectionError({ threadId }))
          : threads.getThreadRecords(threadId, fields, filter),
    };
    expect(yield* readWakeOrigin({ threads: unreadable, store }, active)).toEqual(person);
  }).pipe(Effect.provide(database)),
);

it.effect("keeps the agent wake when a restart fails before starting and is retried", () =>
  Effect.gen(function* () {
    const { read, start } = yield* fixture;
    const first = yield* start({ id: MessageId.make("chief-tell:chief:held:1") });
    const failed = yield* start(restartPrompt, {
      restartContinuationOfRunId: first.id,
      status: "failed",
      startedAt: null,
    });
    const retry = yield* start(restartPrompt, { restartContinuationOfRunId: failed.id });
    expect(yield* read(retry)).toEqual({ ...agent, tellKey: "held:1" });
  }).pipe(Effect.provide(database)),
);

it.effect("shows the reply when the parent run or its prompt is missing", () =>
  Effect.gen(function* () {
    const { read, start } = yield* fixture;
    const run = yield* start(restartPrompt, { restartContinuationOfRunId: RunId.make("missing") });
    expect(yield* read(run)).toEqual(person);
    expect(yield* read(makeRun(chief, RunId.make("no-prompt"), yield* DateTime.now))).toEqual(
      person,
    );
  }).pipe(Effect.provide(database)),
);

it.effect("shows the reply when the passed message record cannot be read", () =>
  Effect.gen(function* () {
    const { threads, store, start } = yield* fixture;
    const run = yield* start({ senderThreadId });
    const unreadable: Store.CoordinatorStore["Service"] = {
      ...store,
      getRecord: (kind, id) => {
        expect([kind, id]).toEqual(["chief-held", run.userMessageId]);
        return Effect.fail(new PersistenceSqlError({ operation: "getRecord" }));
      },
    };
    expect(yield* readWakeOrigin({ threads, store: unreadable }, run)).toEqual(person);
  }).pipe(Effect.provide(database)),
);

it.effect("shows the reply when reading the turn fails", () =>
  Effect.gen(function* () {
    const { store, start } = yield* fixture;
    const run = yield* start({});
    const threads: ThreadReader = {
      getThreadRecords: (threadId) => {
        expect(threadId).toBe(chief);
        return Effect.fail(new OrchestratorProjectionError({ threadId }));
      },
    };
    expect(yield* readWakeOrigin({ threads, store }, run)).toEqual(person);
  }).pipe(Effect.provide(database)),
);
