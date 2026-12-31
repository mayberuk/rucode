import {
  EnvironmentId,
  GuestMessageId,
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
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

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
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as Store from "../persistence/CoordinatorStore.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as Entries from "./PromiseEntries.ts";
import { personMessages } from "./personMessages.ts";

const chief = ThreadId.make("chief");
const sender = ThreadId.make("worker");
const at = "2026-12-29T10:00:00.000Z";
const now = DateTime.makeUnsafe(at);
const words = "  Keep both logins.\n\n" + "Read this whole message. ".repeat(200);
const typed = { role: "user", createdBy: "user", creationSource: "web" } as const;
const card = { role: "user", createdBy: "agent", creationSource: "server" } as const;
const notification = {
  source: { kind: "system" },
  outcome: "updated",
  summary: "RuCode resumed the turn",
} as const;

const database = Layer.merge(Projection.layer, Store.layer).pipe(
  Layer.provideMerge(Layer.merge(Sqlite.layerMemory, NodeCrypto.layer)),
);

const fixture = Effect.gen(function* () {
  const projection = yield* Projection.ProjectionStoreV2;
  yield* projection.apply(threadCreatedEvent("created", makeThread(chief, now)));
  // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- The fixture reads the real SQLite projection without starting provider services.
  const threads = Layer.mock(ThreadManagementService)({
    getThreadRecords: (threadId, fields, filter) => {
      expect(threadId).toBe(chief);
      expect(filter?.runIds ?? filter?.messageRunIds).toHaveLength(1);
      return projection
        .getThreadRecords(threadId, fields, filter)
        .pipe(Effect.mapError((cause) => new OrchestratorProjectionError({ threadId, cause })));
    },
  });
  const message = Effect.fn("test.personMessage")(function* (
    runId: RunId,
    id: string,
    input: Partial<OrchestrationV2ConversationMessage>,
    time = now,
  ) {
    const msg = makeMessage(chief, MessageId.make(id), time, {
      ...typed,
      runId,
      text: words,
      ...input,
    });
    yield* projection.apply(messageUpdatedEvent(msg.id, msg));
  });
  let ordinal = 0;
  const start = Effect.fn("test.startPersonRun")(function* (
    input: Partial<OrchestrationV2ConversationMessage>,
    continuation: Partial<OrchestrationV2Run> = {},
  ) {
    const runId = RunId.make(`run-${++ordinal}`);
    const id = input.id ?? MessageId.make(`prompt-${ordinal}`);
    const run = makeRun(chief, runId, now, { ordinal, userMessageId: id, ...continuation });
    yield* projection.apply(runEvent(runId, "run.created", run));
    yield* message(runId, id, input);
    return runId;
  });
  return {
    start,
    message,
    read: (runId: RunId | null) => personMessages(chief, runId).pipe(Effect.provide(threads)),
  };
});

const heard = (id: string, text = words, time = at) => ({
  threadId: chief,
  messageId: MessageId.make(id),
  text,
  at: time,
});

it.effect.each([
  ["typed on web", typed, ["prompt-1"]],
  ["typed on a phone", { ...typed, creationSource: "mobile" }, ["prompt-1"]],
  ["card with a bare id", { ...card, id: MessageId.make("chief-answer:1") }, ["chief-answer:1"]],
  [
    "card with a tell id",
    { ...card, id: MessageId.make("chief-tell:chief:chief-answer:1") },
    ["chief-tell:chief:chief-answer:1"],
  ],
  [
    "card whose time ran out",
    { ...card, id: MessageId.make("chief-tell:chief:chief-answer:by-time:1") },
    [],
  ],
  ["card Chief answered", { ...card, id: MessageId.make("chief-answer:by-chief:1") }, []],
  [
    "a reply from a chat Chief waited for",
    { ...card, id: MessageId.make("chief-tell:chief:reply-for-person:1") },
    [],
  ],
  ["agent", { createdBy: "agent", creationSource: "web" }, []],
  ["agent with a sender thread", { senderThreadId: sender }, []],
  [
    "linked agent",
    {
      linkedSender: {
        environmentId: EnvironmentId.make("work"),
        threadId: sender,
        title: "Worker",
      },
    },
    [],
  ],
  ["schedule", { scheduledTaskId: ScheduledTaskId.make("schedule") }, []],
  [
    "guest",
    {
      context: {
        version: 1,
        records: [],
        guest: { guestMessageId: GuestMessageId.make("guest"), name: "Guest", text: "Keep it" },
      },
    },
    [],
  ],
  ["delegated prompt", { delegatedTaskPrompt: true }, []],
  [
    "delegated result",
    {
      delegatedCompletion: {
        parentRunId: RunId.make("run-1"),
        generation: 1,
        taskIds: [NodeId.make("task")],
      },
    },
    [],
  ],
  ["notification", { notification }, []],
  ["another server message", { creationSource: "server" }, []],
  ["settings change", { ...card, id: MessageId.make("chief-tell:chief:chief-setting:1") }, []],
  ["refused reply", { ...card, id: MessageId.make("chief-tell:chief:reply-refused:1") }, []],
  [
    "card id on an agent message from web",
    { ...card, creationSource: "web", id: MessageId.make("chief-answer:1") },
    [],
  ],
  [
    "card id on a server message attributed to the user",
    { ...typed, creationSource: "server", id: MessageId.make("chief-answer:1") },
    [],
  ],
  [
    "card id for a different thread",
    { ...card, id: MessageId.make("chief-tell:other:chief-answer:1") },
    [],
  ],
  ["assistant role", { role: "assistant" }, []],
] as const)("records only the person's own act for %s", ([, input, ids]) =>
  Effect.gen(function* () {
    const { start, read } = yield* fixture;
    expect(yield* read(yield* start(input))).toEqual(ids.map((id) => heard(id)));
  }).pipe(Effect.provide(database)),
);

it.effect("reads steered messages by run id and keeps their whole text", () =>
  Effect.gen(function* () {
    const { start, read, message } = yield* fixture;
    yield* start(typed);
    const run = yield* start(card);
    const steerAt = "2026-12-29T10:01:00.000Z";
    yield* message(
      run,
      "steer",
      { text: "  Park the layout.\nKeep the rest.  " },
      DateTime.makeUnsafe(steerAt),
    );
    yield* message(run, "worker-steer", { senderThreadId: sender });
    yield* start(typed);
    expect(yield* read(run)).toEqual([
      heard("steer", "  Park the layout.\nKeep the rest.  ", steerAt),
    ]);
  }).pipe(Effect.provide(database)),
);

it.effect.each([
  ["a restart", "restartContinuationOfRunId"],
  ["a usage limit", "usageLimitContinuationOfRunId"],
  ["pressing Resume", "manualContinuationOfRunId"],
] as const)("uses the original messages when a run continues after %s", ([, field]) =>
  Effect.gen(function* () {
    const { start, read, message } = yield* fixture;
    const original = yield* start(typed);
    yield* message(
      original,
      "steer",
      { text: "Also drop the old page." },
      DateTime.add(now, { minutes: 1 }),
    );
    const resumed = yield* start({ ...card, text: "", notification }, { [field]: original });
    expect(yield* read(resumed)).toEqual([
      heard("prompt-1"),
      heard("steer", "Also drop the old page.", "2026-12-29T10:01:00.000Z"),
    ]);
  }).pipe(Effect.provide(database)),
);

it.effect("reads nothing when the thread reader is unavailable", () =>
  Effect.gen(function* () {
    expect(yield* personMessages(chief, RunId.make("missing-reader"))).toEqual([]);
  }),
);

it.effect("reads nothing without a run id or when the run is missing", () =>
  Effect.gen(function* () {
    const { start, read } = yield* fixture;
    yield* start(typed);
    expect(yield* read(null)).toEqual([]);
    expect(yield* read(RunId.make("missing"))).toEqual([]);
  }).pipe(Effect.provide(database)),
);

it.effect("reads nothing when the opening message is missing even if a steer is readable", () =>
  Effect.gen(function* () {
    const { start, read, message } = yield* fixture;
    const run = yield* start(typed);
    yield* message(run, "steer", typed);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM orchestration_v2_projection_messages WHERE message_id = 'prompt-1'`;
    expect(yield* read(run)).toEqual([]);
  }).pipe(Effect.provide(database)),
);

it.effect("refuses a decision when the turn's messages cannot be read and changes nothing", () =>
  Effect.gen(function* () {
    const { start, read, message } = yield* fixture;
    const run = yield* start(typed);
    yield* message(run, "steer", typed);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = '{}' WHERE message_id = 'steer'`;
    const messages = yield* read(run);
    expect(messages).toEqual([]);
    yield* Effect.gen(function* () {
      const entries = yield* Entries.PromiseEntries;
      const piece = {
        environmentId: EnvironmentId.make("desk"),
        initiative: "desk",
        part: "layout",
      };
      expect((yield* entries.decide(messages, { piece }, "drop").pipe(Effect.flip)).detail).toBe(
        "Only the person's own message or button can decide this.",
      );
      expect(yield* entries.all()).toEqual([]);
      expect(
        yield* (yield* Store.CoordinatorStore).listRecords({ kind: "promise", limit: -1 }),
      ).toEqual([]);
    }).pipe(Effect.provide(Entries.layer));
  }).pipe(Effect.provide(database)),
);

it.effect.each([
  [
    "a delegated result",
    (parentRunId: RunId) => ({
      delegatedCompletion: { parentRunId, generation: 1, taskIds: [NodeId.make("task")] },
    }),
  ],
  ["a notification", (sourceRunId: RunId) => ({ notification: { ...notification, sourceRunId } })],
] as const)("does not borrow the person's words for %s", ([, from]) =>
  Effect.gen(function* () {
    const { start, read } = yield* fixture;
    const parent = yield* start(typed);
    const run = yield* start({ ...card, ...from(parent) });
    expect(yield* read(run)).toEqual([]);
  }).pipe(Effect.provide(database)),
);

it.effect("discards readable messages when a continued run cannot be found", () =>
  Effect.gen(function* () {
    const { start, read, message } = yield* fixture;
    const run = yield* start(
      { ...card, notification },
      { restartContinuationOfRunId: RunId.make("missing") },
    );
    yield* message(run, "steer", typed);
    expect(yield* read(run)).toEqual([]);
  }).pipe(Effect.provide(database)),
);
