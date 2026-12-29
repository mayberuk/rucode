import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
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

it.effect("follows every continuation back to the person without inheriting typed", () =>
  Effect.gen(function* () {
    const { read, start } = yield* fixture;
    const first = yield* start(user);
    const other = yield* start({});
    const restart = yield* start({}, { restartContinuationOfRunId: first.id });
    const manual = yield* start({}, { manualContinuationOfRunId: first.id });
    const usage = yield* start({}, { usageLimitContinuationOfRunId: first.id });
    const helper = yield* start({
      delegatedCompletion: { parentRunId: first.id, generation: 1, taskIds: [] },
    });
    const notification = yield* start({
      notification: {
        source: { kind: "background_task" },
        outcome: "completed",
        summary: "Built",
        sourceRunId: first.id,
      },
    });
    for (const run of [restart, manual, usage, helper, notification]) {
      expect(yield* read(run), run.id).toEqual(person);
    }
    const automated = yield* start({
      delegatedCompletion: { parentRunId: other.id, generation: 1, taskIds: [] },
    });
    expect(yield* read(automated)).toEqual(agent);
    expect(yield* read(yield* start({}, { usageLimitContinuationOfRunId: other.id }))).toEqual(
      agent,
    );
    const background = yield* start({
      notification: {
        source: { kind: "background_task" },
        outcome: "completed",
        summary: "Built",
        sourceRunId: other.id,
      },
    });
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
      const manual = yield* start({}, { manualContinuationOfRunId: first.id });
      const restart = yield* start({}, { restartContinuationOfRunId: manual.id });
      expect(yield* read(restart)).toEqual({ ...origin, tellKey });
      yield* steer(restart);
      expect(yield* read(restart)).toEqual({ ...person, tellKey });
    }).pipe(Effect.provide(database)),
);

it.effect("keeps the agent wake when a restart fails before starting and is retried", () =>
  Effect.gen(function* () {
    const { read, start } = yield* fixture;
    const first = yield* start({ id: MessageId.make("chief-tell:chief:held:1") });
    const failed = yield* start(
      {},
      { restartContinuationOfRunId: first.id, status: "failed", startedAt: null },
    );
    const retry = yield* start({}, { restartContinuationOfRunId: failed.id });
    expect(yield* read(retry)).toEqual({ ...agent, tellKey: "held:1" });
  }).pipe(Effect.provide(database)),
);

it.effect("shows the reply when the parent run or its prompt is missing", () =>
  Effect.gen(function* () {
    const { read, start } = yield* fixture;
    const run = yield* start({}, { restartContinuationOfRunId: RunId.make("missing") });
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
