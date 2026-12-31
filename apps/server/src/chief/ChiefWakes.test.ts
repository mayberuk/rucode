import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { compactT3McpToolOutput } from "@t3tools/shared/toolOutput";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  makeDynamicToolItem,
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { OrchestratorDomainEventStreamError } from "../orchestration-v2/Orchestrator.ts";
import * as Projection from "../orchestration-v2/ProjectionStore.ts";
import { ThreadManagementService } from "../orchestration-v2/ThreadManagementService.ts";
import * as Store from "../persistence/CoordinatorStore.ts";
import { PersistenceSqlError } from "../persistence/Errors.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ChiefCards from "./ChiefCards.ts";
import * as ChiefRecords from "./ChiefRecords.ts";
import * as ChiefService from "./ChiefService.ts";
import * as ChiefTurnContext from "./ChiefTurnContext.ts";
import * as ChiefWakes from "./ChiefWakes.ts";
import * as Services from "./services.ts";

const isStreamError = Schema.is(OrchestratorDomainEventStreamError);
const chief = ThreadId.make("chief");
const desk = EnvironmentId.make("desk");
const sender = ThreadId.make("sender");
const at = "2026-07-06T23:59:00.000Z";
const typed = { createdBy: "user", creationSource: "web" } as const;
const tell = (key: string) => ({ id: MessageId.make(`chief-tell:${chief}:${key}`) });
const shown = { shown: true };
const kept = {
  shown: false,
  reason:
    "Six short notices were already shown today. This one is kept, and you will be reminded to pass it on the next time the person writes.",
};
const tooLong = {
  shown: false,
  reason: "A short notice is at most 300 characters. Shorten it and send it again.",
};

const database = Layer.merge(Store.layer, Projection.layer).pipe(
  Layer.provideMerge(Layer.merge(Sqlite.layerMemory, NodeCrypto.layer)),
);

const fixture = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse(at));
  const store = yield* Store.CoordinatorStore;
  const projection = yield* Projection.ProjectionStoreV2;
  const events = yield* Queue.unbounded<
    OrchestrationV2DomainEvent | OrchestratorDomainEventStreamError
  >();
  yield* projection.apply(threadCreatedEvent("created", makeThread(chief, yield* DateTime.now)));
  let activeRunId: RunId | null = null;
  let ordinal = 0;
  const profile = { on: true, createdAt: at, maySettings: false, notify: "questions" } as const;
  const serve = Effect.fn("test.serve")(function* (records = store) {
    const scope = yield* Effect.acquireRelease(Scope.make(), (s) => Scope.close(s, Exit.void));
    const live = Layer.merge(ChiefWakes.layer, ChiefRecords.layer).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(Store.CoordinatorStore, records),
          Layer.succeed(DateTime.CurrentTimeZone, DateTime.zoneMakeNamedUnsafe("America/Chicago")),
          ServerSettings.layerTest({ chiefThreadId: chief }),
          Layer.succeed(Services.ChiefService, {
            ...ChiefService.unavailable,
            current: Effect.succeed({ threadId: chief, environmentId: desk, on: true }),
          }),
          Layer.succeed(Services.ChiefDirectory, {
            here: Effect.sync(() => ({ thread: liveThreadShell(chief, { activeRunId }), profile })),
            find: Effect.succeed({ place: "here" as const }),
          }),
          Layer.succeed(Services.ChiefCards, {
            ...ChiefCards.unavailable,
            open: Effect.succeed([]),
          }),
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the projection is real, only the provider event stream is supplied by the test.
          Layer.mock(ThreadManagementService)({
            getThreadRecords: (id, fields, filter) =>
              projection.getThreadRecords(id, fields, filter).pipe(Effect.orDie),
            streamReactorEvents: () =>
              Stream.fromQueue(events).pipe(
                Stream.mapEffect((event) =>
                  isStreamError(event) ? Effect.fail(event) : Effect.succeed(event),
                ),
              ),
          }),
        ),
      ),
    );
    const services = yield* Layer.buildWithScope(live, scope);
    const wakes = Context.get(services, Services.ChiefWakes);
    const context = yield* ChiefTurnContext.make.pipe(Effect.provide(services));
    const notice = (run: OrchestrationV2Run, text: string, threadId = chief) =>
      wakes.notice({ runId: run.id, text, threadId });
    const fill = Effect.fn("test.fill")(function* (run: OrchestrationV2Run, count = 6) {
      for (let i = 1; i <= count; i++) expect(yield* notice(run, `Notice ${i}`)).toEqual(shown);
    });
    const waiting = context!
      .entriesFor(chief)
      .pipe(
        Effect.map((entries) => entries?.find(({ key }) => key === "rucode_chief_waiting")?.text),
      );
    return { notice, fill, waiting, stop: Scope.close(scope, Exit.void) };
  });

  const racing = Store.CoordinatorStore.of({
    ...store,
    // Let the competing caller read the same allowance if the first has no transaction.
    putRecord: (record) => Effect.yieldNow.pipe(Effect.andThen(store.putRecord(record))),
  });

  const wake = (run: OrchestrationV2Run) =>
    store.getRecord("chief-wake", run.id).pipe(Effect.map((row) => Option.getOrThrow(row).body));
  const emit = Effect.fn("test.emit")(function* (run: OrchestrationV2Run) {
    const changes = yield* store.subscribeRecordChanges;
    const event = runEvent(`${run.id}-${run.status}`, "run.updated", run);
    yield* projection.apply(event);
    yield* Queue.offer(events, event);
    yield* changes.pipe(
      Stream.filter((kind) => kind === "chief-wake"),
      Stream.runHead,
    );
    return yield* wake(run);
  }, Effect.scoped);
  const message = Effect.fn("test.message")(function* (
    run: OrchestrationV2Run,
    id: MessageId,
    input: Partial<OrchestrationV2ConversationMessage>,
  ) {
    const body = makeMessage(chief, id, yield* DateTime.now, { runId: run.id, ...input });
    yield* projection.apply(messageUpdatedEvent(id, body));
  });
  const start = Effect.fn("test.start")(function* (
    input: Partial<OrchestrationV2ConversationMessage> = {},
  ) {
    activeRunId = RunId.make(`run-${++ordinal}`);
    const run = makeRun(chief, activeRunId, yield* DateTime.now, {
      ordinal,
      status: "running",
      userMessageId: input.id ?? MessageId.make(`prompt-${ordinal}`),
    });
    yield* projection.apply(runEvent(run.id, "run.created", run));
    yield* message(run, run.userMessageId, {
      role: "user",
      createdBy: "agent",
      creationSource: "server",
      ...input,
    });
    expect((yield* emit(run)).class).toBeNull();
    return run;
  });
  const finish = Effect.fn("test.finish")(function* (
    run: OrchestrationV2Run,
    status: "completed" | "failed" | "interrupted" = "completed",
  ) {
    activeRunId = null;
    return yield* emit({ ...run, status, completedAt: yield* DateTime.now });
  });
  const tool = Effect.fn("test.tool")(function* (
    run: OrchestrationV2Run,
    name: string,
    isError = false,
    output: unknown = name === "send_to_user" ? { sentMessage: "Sent" } : {},
  ) {
    const id = TurnItemId.make(`${run.id}-${name}`);
    const item = makeDynamicToolItem(chief, id, yield* DateTime.now, {
      runId: run.id,
      toolName: `mcp__t3-code__${name}`,
      output: isError ? { isError: true } : output,
    });
    yield* projection.apply(turnItemUpdatedEvent(id, item));
  });
  const mark = (environmentId = desk) =>
    store.putRecord({
      kind: "chief-awaited",
      id: `${environmentId}:${sender}`,
      threadId: sender,
      status: "used",
      createdAt: at,
      updatedAt: at,
      body: { at, by: "person", until: "2026-07-07T23:59:00.000Z", noticeLeft: true },
    });
  const batch = (batchId: string, threadId = sender) => {
    const messageId = MessageId.make(`held-${batchId}`);
    return store.putRecord({
      kind: "chief-held",
      id: messageId,
      threadId,
      status: "released",
      createdAt: at,
      updatedAt: at,
      body: {
        at,
        messageId,
        batchId,
        threadId,
        environmentId: desk,
        seq: 1,
        text: "The export is finished.",
        title: "Export",
        environmentLabel: "Desk",
        awaited: null,
      },
    });
  };
  const notices = store.listRecords({ kind: "chief-notice", oldestFirst: true, limit: -1 });
  return {
    serve,
    failStream: Queue.offer(events, new OrchestratorDomainEventStreamError()),
    start,
    finish,
    wake,
    message,
    tool,
    store,
    racing,
    profile,
    notices,
    mark,
    batch,
  };
});

it.effect(
  "refuses long notices without counting, keeps the seventh and resets at local midnight",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const server = yield* f.serve();
      const run = yield* f.start();
      expect(yield* server.notice(run, "x".repeat(301))).toEqual(tooLong);
      expect(yield* f.notices).toEqual([]);
      yield* server.fill(run, 5);
      expect(yield* server.notice(run, "x".repeat(300))).toEqual(shown);
      yield* server.stop;

      const restarted = yield* f.serve();
      yield* TestClock.setTime(Date.parse("2026-07-07T00:00:00.000Z"));
      expect(yield* restarted.notice(run, "Save me")).toEqual(kept);
      const rows = yield* f.notices;
      expect(rows.filter(({ status }) => status === "shown")).toHaveLength(6);
      expect(rows[6]).toMatchObject({
        status: "kept",
        body: { runId: run.id, text: "Save me", day: "2026-07-06", handedRunId: null },
      });
      yield* TestClock.setTime(Date.parse("2026-07-07T04:59:59.999Z"));
      expect(yield* restarted.notice(run, "Still today")).toEqual(kept);
      yield* TestClock.adjust(1);
      yield* restarted.fill(run);
      expect(yield* restarted.notice(run, "Tomorrow")).toEqual(kept);
      expect((yield* f.notices).at(-1)?.body.day).toBe("2026-07-07");
    }).pipe(Effect.provide(database)),
);

it.effect("records a new Chief wake after the lifecycle stream fails", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.serve();
    yield* f.finish(yield* f.start());
    yield* f.failStream;
    yield* TestClock.adjust("1 minute");
    const run = yield* f.start();
    expect(yield* f.finish(run)).toMatchObject({ runId: run.id, cause: "agent", class: "muted" });
  }).pipe(Effect.provide(database)),
);

it.effect("only one of two simultaneous calls gets the sixth notice", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const { notice, fill } = yield* f.serve(f.racing);
    const run = yield* f.start();
    yield* fill(run, 5);
    const results = yield* Effect.all([notice(run, "A"), notice(run, "B")], {
      concurrency: "unbounded",
    });
    expect(results).toEqual(expect.arrayContaining([shown, kept]));
    const rows = yield* f.notices;
    expect(rows.filter(({ status }) => status === "shown")).toHaveLength(6);
    expect(rows.filter(({ status }) => status === "kept")).toHaveLength(1);
  }).pipe(Effect.provide(database)),
);

it.effect(
  "does not limit personal replies, other chats or quiet-off turns, but still records wakes",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const { notice } = yield* f.serve();
      const text = "a".repeat(301);
      const personal = yield* f.start(typed);
      expect(yield* notice(personal, text)).toEqual(shown);
      expect((yield* f.finish(personal)).class).toBe("answer");
      const run = yield* f.start();
      expect(yield* notice(run, text, sender)).toEqual(shown);
      yield* f.store.putSetting("chiefProfile", { ...f.profile, quiet: false }, at);
      expect(yield* notice(run, text)).toEqual(shown);
      expect((yield* f.finish(run)).class).toBe("muted");
      expect(yield* f.notices).toEqual([]);
    }).pipe(Effect.provide(database)),
);

it.effect.each([
  ["watch:reminder:export", "Time to check the draft."],
  ["watch:chat:export", "Please confirm the export."],
  ["watch:chat:export", "Ship it?"],
] as const)("shows %s notice '%s' outside the daily count", ([key, text]) =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const { notice, fill } = yield* f.serve();
    const first = yield* f.start(tell(key));
    expect(yield* notice(first, text.padEnd(301, "x"))).toEqual(tooLong);
    expect(yield* notice(first, text)).toEqual(shown);
    yield* f.finish(first);
    const routine = yield* f.start();
    yield* fill(routine);
    yield* f.finish(routine);
    const next = yield* f.start(tell(`${key}-again`));
    expect(yield* notice(next, text)).toEqual(shown);
    expect(yield* f.notices).toHaveLength(6);
  }).pipe(Effect.provide(database)),
);

it.effect("shows the notice when the stored count cannot be read", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    let failed = false;
    const broken = Store.CoordinatorStore.of({
      ...f.store,
      listRecords: (input) => {
        if (input.kind === "chief-notice" && input.status === "shown") {
          failed = true;
          return Effect.fail(new PersistenceSqlError({ operation: "list" }));
        }
        return f.store.listRecords(input);
      },
    });
    const { notice } = yield* f.serve(broken);
    expect(yield* notice(yield* f.start(), "Visible")).toEqual(shown);
    expect(failed).toBe(true);
  }).pipe(Effect.provide(database)),
);

it.effect(
  "reserves one extra notice for the marked chat across restart and simultaneous calls",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const first = yield* f.serve();
      const run = yield* f.start();
      yield* first.fill(run);
      yield* f.finish(run);
      yield* f.mark();
      yield* f.batch("other", ThreadId.make("unrelated"));
      yield* f.batch("answer");
      yield* first.stop;

      const { notice } = yield* f.serve(f.racing);
      const other = yield* f.start(tell("held:other"));
      expect(yield* notice(other, "Different chat")).toEqual(kept);
      yield* f.finish(other);
      const answer = yield* f.start(tell("held:answer"));
      expect(yield* notice(answer, "x".repeat(301))).toEqual(tooLong);
      const results = yield* Effect.all([notice(answer, "A"), notice(answer, "B")], {
        concurrency: "unbounded",
      });
      expect(results).toEqual(expect.arrayContaining([shown, kept]));
      expect(yield* notice(answer, "Again")).toEqual(kept);
      expect((yield* f.notices).filter(({ status }) => status === "shown")).toHaveLength(6);
      const mark = Option.getOrThrow(yield* f.store.getRecord("chief-awaited", "desk:sender"));
      expect(mark.body.noticeLeft).toBe(false);
    }).pipe(Effect.provide(database)),
);

it.effect("an expired mark cannot add a seventh notice", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const { notice, fill } = yield* f.serve();
    yield* f.mark();
    yield* TestClock.adjust("25 hours");
    yield* f.batch("late");
    const run = yield* f.start(tell("held:late"));
    yield* fill(run);
    expect(yield* notice(run, "Too late")).toEqual(kept);
  }).pipe(Effect.provide(database)),
);

it.effect("uses the sender's mark before the daily allowance for local and linked messages", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const { notice, fill } = yield* f.serve();
    const remote = EnvironmentId.make("remote");
    yield* f.mark(remote);
    yield* TestClock.setTime(Date.parse("2026-07-07T23:58:59.999Z"));
    const local = yield* f.start({ senderThreadId: sender });
    expect(yield* notice(local, "Local")).toEqual(shown);
    expect(yield* f.notices).toHaveLength(1);
    yield* f.mark();
    expect(yield* notice(local, "Local extra")).toEqual(shown);
    expect(yield* f.notices).toHaveLength(1);
    yield* f.finish(local);
    const linked = yield* f.start({
      linkedSender: { threadId: sender, environmentId: remote, title: "Export" },
    });
    expect(yield* notice(linked, "Linked extra")).toEqual(shown);
    expect(yield* f.notices).toHaveLength(1);
    yield* fill(linked, 5);
    expect(yield* notice(linked, "One more")).toEqual(kept);
  }).pipe(Effect.provide(database)),
);

it.effect(
  "hands whole notices to typed turns oldest first and settles just the ones that fit",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const { notice, fill, waiting } = yield* f.serve();
      const run = yield* f.start();
      yield* fill(run);
      const texts = Array.from({ length: 12 }, (_, i) => String(i + 1).padEnd(300, "x"));
      for (const text of texts) {
        yield* TestClock.adjust(1);
        expect(yield* notice(run, text)).toEqual(kept);
      }
      yield* f.finish(run);
      const reply = yield* f.start(tell("reply-for-person:early"));
      expect(yield* waiting).toBeUndefined();
      expect(yield* notice(reply, "x".repeat(301))).toEqual(shown);
      yield* f.finish(reply);

      const first = yield* f.start(typed);
      const expected = ["Pass these on now:", ...texts.slice(0, 11).map((t) => `- ${t}`)].join(
        "\n",
      );
      expect(yield* waiting).toBe(expected);
      const pending = (yield* f.notices).filter(({ status }) => status === "kept");
      expect(pending.map(({ body }) => body.handedRunId)).toEqual([
        ...Array.from({ length: 11 }, () => first.id),
        null,
      ]);
      yield* f.finish(first);
      const next = yield* f.start(typed);
      expect(yield* waiting).toBe(`Pass these on now:\n- ${texts[11]}`);
      yield* f.finish(next);
      const given = (yield* f.notices).filter(({ status }) => status === "given");
      expect(given.map(({ body }) => body.text)).toEqual(texts);
      yield* f.start(typed);
      expect(yield* waiting).toBeUndefined();
    }).pipe(Effect.provide(database)),
);

it.effect("leaves notices waiting through slash commands until a prompt can carry them", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const { fill, notice, waiting } = yield* f.serve();
    const run = yield* f.start();
    yield* fill(run);
    expect(yield* notice(run, "Export ready")).toEqual(kept);
    yield* f.finish(run);
    for (const text of ["/compact", "  /review draft"]) {
      const command = yield* f.start({ ...typed, text });
      expect(yield* waiting).toBeUndefined();
      yield* f.finish(command);
      expect((yield* f.notices).at(-1)).toMatchObject({
        status: "kept",
        body: { handedRunId: null },
      });
    }
    const prompt = yield* f.start({ ...typed, text: "/notes/draft looks good" });
    expect(yield* waiting).toBe("Pass these on now:\n- Export ready");
    yield* f.finish(prompt);
    expect((yield* f.notices).at(-1)?.status).toBe("given");
  }).pipe(Effect.provide(database)),
);

it.effect("prunes old shown and given notices but still delivers a kept notice after 31 days", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const server = yield* f.serve();
    const run = yield* f.start();
    yield* server.fill(run);
    expect(yield* server.notice(run, "Already delivered")).toEqual(kept);
    yield* f.finish(run);
    const first = yield* f.start(typed);
    expect(yield* server.waiting).toContain("Already delivered");
    yield* f.finish(first);
    const later = yield* f.start();
    expect(yield* server.notice(later, "Still waiting")).toEqual(kept);
    yield* f.finish(later);
    yield* TestClock.adjust("31 days");
    expect((yield* f.notices).map(({ status }) => status)).toEqual(["kept"]);
    const next = yield* f.start(typed);
    expect(yield* server.waiting).toBe("Pass these on now:\n- Still waiting");
    yield* f.finish(next);
    expect((yield* f.notices).at(-1)?.status).toBe("given");
  }).pipe(Effect.provide(database)),
);

it.effect.each(["interrupted", "failed"] as const)(
  "keeps a notice after a typed turn is %s",
  (status) =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const { fill, notice, waiting } = yield* f.serve();
      const run = yield* f.start();
      yield* fill(run);
      expect(yield* notice(run, "Retry")).toEqual(kept);
      yield* f.finish(run);
      const first = yield* f.start(typed);
      expect(yield* waiting).toBe("Pass these on now:\n- Retry");
      yield* f.finish(first, status);
      expect((yield* f.notices).at(-1)).toMatchObject({
        status: "kept",
        body: { handedRunId: null },
      });
      const second = yield* f.start(typed);
      expect(yield* waiting).toBe("Pass these on now:\n- Retry");
      yield* f.finish(second);
      expect((yield* f.notices).at(-1)).toMatchObject({
        status: "given",
        body: { handedRunId: second.id },
      });
    }).pipe(Effect.provide(database)),
);

it.effect("keeps a request without a question mark visible and folds the next routine reply", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.serve();
    const request = yield* f.start();
    yield* f.message(request, MessageId.make("request"), { text: "Please confirm the export." });
    expect(yield* f.finish(request)).toMatchObject({ cause: "agent", class: "question" });
    const update = yield* f.start();
    yield* f.message(update, MessageId.make("update"), { text: "The export finished." });
    expect(yield* f.finish(update)).toMatchObject({ cause: "agent", class: "muted" });
  }).pipe(Effect.provide(database)),
);

it.effect("a question anywhere in the reply takes priority over a successful notice", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.serve();
    const run = yield* f.start();
    yield* f.message(run, MessageId.make("early"), { text: "Should I publish?" });
    yield* f.tool(run, "send_to_user");
    yield* f.message(run, MessageId.make("last"), { text: "I saved a draft." });
    expect(yield* f.finish(run)).toMatchObject({ cause: "agent", class: "question" });
  }).pipe(Effect.provide(database)),
);

it.effect("rereads the cause when the person steers an agent wake", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const { notice } = yield* f.serve();
    const run = yield* f.start();
    expect((yield* f.wake(run)).cause).toBe("agent");
    yield* f.message(run, MessageId.make("steer"), { ...typed, role: "user" });
    expect(yield* notice(run, "x".repeat(301))).toEqual(shown);
    expect(yield* f.finish(run, "failed")).toMatchObject({ cause: "person", class: "answer" });
    expect(yield* f.notices).toEqual([]);
  }).pipe(Effect.provide(database)),
);

it.effect.each([
  ["chief_ask", false, "question"],
  ["chief_confirm_card", false, "question"],
  ["chief_draft_message", false, "question"],
  ["chief_draft_message", true, "muted"],
  ["chief_ready_to_try", false, "ready-to-try"],
  ["send_to_user", false, "short-notice"],
  ["send_to_user", true, "muted"],
  ["chief_ask", true, "muted"],
] as const)("classifies %s with error=%s as %s", ([name, isError, expected]) =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.serve();
    const run = yield* f.start();
    yield* f.tool(run, name, isError);
    expect((yield* f.finish(run)).class).toBe(expected);
  }).pipe(Effect.provide(database)),
);

it.effect("only a settings change that raises an approval card is a question", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.serve();
    const direct = yield* f.start();
    yield* f.tool(direct, "chief_change_setting", false, { done: { id: "updated" } });
    expect((yield* f.finish(direct)).class).toBe("muted");
    const result = [
      { type: "text", text: JSON.stringify({ card: { id: "approval", kind: "confirm" } }) },
    ];
    for (const output of [result, compactT3McpToolOutput("chief_change_setting", result)]) {
      const approval = yield* f.start();
      yield* f.tool(approval, "chief_change_setting", false, output);
      expect((yield* f.finish(approval)).class).toBe("question");
    }
  }).pipe(Effect.provide(database)),
);

it.effect(
  "shows due reminders with a reply, errors and stopped work, and leaves a crash unclassified",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const { stop } = yield* f.serve();
      const reminder = yield* f.start(tell("watch:reminder:due"));
      yield* f.message(reminder, MessageId.make("reply"), { text: "Time to check the draft." });
      yield* f.tool(reminder, "send_to_user");
      expect((yield* f.finish(reminder)).class).toBe("due-reminder");
      const silent = yield* f.start(tell("watch:reminder:silent"));
      expect((yield* f.finish(silent)).class).toBe("muted");
      for (const status of ["failed", "interrupted"] as const) {
        const run = yield* f.start();
        yield* f.tool(run, "chief_ask");
        expect((yield* f.finish(run, status)).class).toBe("failed");
      }
      const cut = yield* f.start();
      yield* stop;
      yield* f.serve();
      expect(yield* f.wake(cut)).toEqual({
        runId: cut.id,
        messageId: cut.userMessageId,
        cause: "agent",
        class: null,
        at,
      });
    }).pipe(Effect.provide(database)),
);
