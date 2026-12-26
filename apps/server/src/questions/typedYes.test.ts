import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { CoordinatorService } from "../coordinator/CoordinatorService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { PluginThreadIndex } from "../pluginCards/core/PluginThreadIndex.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeTypedYes } from "./typedYes.ts";

const FAKE_DP = `${import.meta.dirname}/fixtures/fake-dp-question.sh`;
const CHIEF = ThreadId.make("thread-chief");
const OTHER = ThreadId.make("thread-other");
const STARTED_AT = 10_000;
const SENT_AT = 20_000;
const LIST_CALL = "question\tlist\t--all\t--json";

const CANNOT_QUOTE = "Chief's chat can't take a typed yes. Press the button instead.";
const UNREADABLE = "Your yes could not be read from the chat. Press the button instead.";

const question = (overrides: Record<string, unknown> = {}) => ({
  id: "0123456789ab-1",
  question: "Which colour should the sample kite be?",
  for: "person",
  raisedAt: "1970-01-01T00:00:01Z",
  state: "open",
  ...overrides,
});

const userLine = (uuid: string, text: string) =>
  `${JSON.stringify({
    type: "user",
    uuid,
    timestamp: "1970-01-01T00:00:30Z",
    message: { role: "user", content: [{ type: "text", text }] },
  })}\n`;

type Message = OrchestrationV2ConversationMessage;

const message = (overrides: Record<string, unknown> = {}) =>
  ({
    id: MessageId.make("message-1"),
    threadId: CHIEF,
    role: "user",
    createdBy: "user",
    creationSource: "web",
    text: "yes",
    attachments: [],
    createdAt: DateTime.makeUnsafe(SENT_AT),
    ...overrides,
  }) as unknown as Message;

/** A second bare yes, sent after the message under test to show that one was left alone. */
const later = () => message({ id: MessageId.make("message-later") });

interface Options {
  readonly dpInstalled?: boolean;
  readonly questions?: ReadonlyArray<Record<string, unknown>>;
  /** Lines in Chief's transcript before anything is sent. */
  readonly transcript?: string;
  readonly noTranscript?: boolean;
  readonly coordinator?: "thread" | "overseen" | "overseen from another server";
}

type Step = Effect.Effect<void>;

const makeHarness = Effect.fnUntraced(function* (options: Options) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-typed-yes-" });
  const bin = path.join(root, "bin");
  yield* fs.makeDirectory(bin);
  const installDp = fs.symlink(FAKE_DP, path.join(bin, "dp")).pipe(Effect.orDie);
  if (options.dpInstalled !== false) yield* installDp;

  const script = (out: string, err = "", code = 0) =>
    Effect.all([
      fs.writeFileString(path.join(root, "out"), out),
      fs.writeFileString(path.join(root, "err"), err),
      fs.writeFileString(path.join(root, "code"), `${code}\n`),
    ]).pipe(Effect.asVoid, Effect.orDie);
  const list = (questions: ReadonlyArray<Record<string, unknown>>) =>
    script(JSON.stringify(questions));
  yield* list(options.questions ?? [question()]);

  const transcriptPath = path.join(root, "chief.jsonl");
  yield* fs.writeFileString(transcriptPath, options.transcript ?? userLine("u-1", "yes"));

  const watched = yield* Queue.unbounded<void>();
  const watchingFileSystem = Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (real) => ({
      ...real,
      watch: (file: string, watchOptions?: FileSystem.WatchOptions) =>
        real.watch(file, {
          ...watchOptions,
          onReady: () => {
            watchOptions?.onReady?.();
            Queue.offerUnsafe(watched, undefined);
          },
        }),
    })),
  ).pipe(Layer.provide(NodeFileSystem.layer));

  const events = yield* Queue.unbounded<OrchestrationV2StoredEvent>();
  let sequence = 7;
  /** One entry per read of Chief's shell, run before it; later reads see an idle shell. */
  const shellReads: Array<{ readonly before?: Step; readonly shell?: Record<string, unknown> }> =
    [];
  let beforeQuote: Step = Effect.void;

  const doubles = Layer.mergeAll(
    Layer.succeed(EventSink.EventSinkV2, {
      latestSequence: () => Effect.succeed(sequence),
      stream: (input) =>
        input?.eventType === "message.updated" && input.afterSequence === 7
          ? Stream.fromQueue(events)
          : Stream.die("unexpected event stream"),
    } satisfies Pick<
      EventSink.EventSinkV2["Service"],
      "latestSequence" | "stream"
    > as unknown as EventSink.EventSinkV2["Service"]),
    Layer.succeed(ProjectionStore.ProjectionStoreV2, {
      getThreadShell: (threadId) =>
        Effect.suspend(() => {
          if (threadId !== CHIEF) return Effect.die(`read the shell of ${threadId}`);
          const read = shellReads.shift();
          return (read?.before ?? Effect.void).pipe(
            Effect.as({
              openQuestionCount: 0,
              possibleQuestionAt: null,
              pendingRuntimeRequest: null,
              ...read?.shell,
            } as unknown as OrchestrationV2ThreadShell),
          );
        }),
    } satisfies Pick<
      ProjectionStore.ProjectionStoreV2["Service"],
      "getThreadShell"
    > as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
    Layer.succeed(PluginThreadIndex, {
      claudeTranscript: (threadId) =>
        Effect.suspend(() => beforeQuote).pipe(
          Effect.as(
            options.noTranscript === true || threadId !== CHIEF
              ? null
              : { sessionId: "session-chief", transcriptPath },
          ),
        ),
    } satisfies Pick<
      PluginThreadIndex["Service"],
      "claudeTranscript"
    > as unknown as PluginThreadIndex["Service"]),
    Layer.succeed(CoordinatorService, {
      isCoordinatorThread: (threadId) =>
        Effect.succeed(options.coordinator === "thread" && threadId === CHIEF),
      isOverseen: (threadId) =>
        Effect.succeed(options.coordinator === "overseen" && threadId === CHIEF),
      remoteOversightOf: (threadId) =>
        Effect.succeed(
          options.coordinator === "overseen from another server" && threadId === CHIEF
            ? ({} as never)
            : null,
        ),
    } satisfies Pick<
      CoordinatorService["Service"],
      "isCoordinatorThread" | "isOverseen" | "remoteOversightOf"
    > as unknown as CoordinatorService["Service"]),
    ServerSettings.ServerSettingsService.layerTest({ chiefThreadId: CHIEF }),
    ProcessRunner.layer,
    watchingFileSystem,
    Layer.succeed(HostProcess.HomeDirectory, root),
    Layer.succeed(HostProcess.Environment, { PATH: `${bin}:/usr/bin:/bin`, FAKE_DP_DIR: root }),
  );

  const changed = yield* Queue.unbounded<void>();
  yield* TestClock.setTime(STARTED_AT);
  const context = yield* Layer.build(doubles.pipe(Layer.provideMerge(NodeServices.layer)));
  const typedYes = yield* makeTypedYes(Queue.offer(changed, undefined)).pipe(
    Effect.provideContext(context),
  );
  yield* typedYes.start();

  const log = fs.readFileString(path.join(root, "calls.log")).pipe(
    Effect.map((text) => text.trimEnd().split("\n")),
    Effect.orElseSucceed((): Array<string> => []),
  );

  return {
    lastRefusal: typedYes.lastRefusal,
    send: (sent: Message) =>
      Queue.offer(events, {
        sequence: ++sequence,
        event: { type: "message.updated", threadId: sent.threadId, payload: sent },
      } as unknown as OrchestrationV2StoredEvent),
    changed: Queue.take(changed),
    watched: Queue.take(watched),
    shellReads,
    list,
    installDp,
    script,
    set beforeQuote(step: Step) {
      beforeQuote = step;
    },
    append: (text: string) =>
      fs.writeFileString(transcriptPath, text, { flag: "a" }).pipe(Effect.orDie),
    calls: log,
    answerCall: (uuid: string) =>
      [
        "question",
        "answer",
        "--latest",
        "yes",
        "--actor",
        "person",
        "--from-turn",
        `${transcriptPath}:${uuid}`,
      ].join("\t"),
  };
});

const harness = (options: Options = {}) =>
  makeHarness(options).pipe(Effect.provide(NodeServices.layer));

it.effect.each(["yes", "Yes.", " YES! "])("answers the latest question with a typed %j", (text) =>
  Effect.gen(function* () {
    const h = yield* harness({ transcript: userLine("u-1", text) });
    yield* h.send(message({ text }));
    yield* h.changed;
    expect(yield* h.calls).toStrictEqual([LIST_CALL, h.answerCall("u-1")]);
    expect(yield* h.lastRefusal).toBeNull();
  }),
);

it.effect("answers from a phone once the line reaches the transcript", () =>
  Effect.gen(function* () {
    const h = yield* harness({ transcript: "" });
    yield* h.send(message({ creationSource: "mobile" }));
    yield* h.watched;
    yield* h.append(userLine("u-queued", "yes"));
    yield* h.changed;
    expect(yield* h.calls).toStrictEqual([LIST_CALL, h.answerCall("u-queued")]);
  }),
);

const LEFT_ALONE: ReadonlyArray<{ readonly name: string; readonly sent: Message }> = [
  ...["yes please", "yes, merge it", "y", "", "yes!!"].map((text) => ({
    name: `the text ${JSON.stringify(text)}`,
    sent: message({ text }),
  })),
  { name: "an attachment", sent: message({ attachments: [{ type: "image" }] }) },
  { name: "attached context", sent: message({ context: { version: 1, records: [{}] } }) },
  { name: "a guest's message", sent: message({ context: { version: 1, guest: {}, records: [] } }) },
  { name: "an agent's message", sent: message({ createdBy: "agent" }) },
  { name: "the system's message", sent: message({ createdBy: "system" }) },
  { name: "a message the server wrote", sent: message({ creationSource: "server" }) },
  { name: "a message sent over MCP", sent: message({ creationSource: "mcp" }) },
  { name: "a scheduled task's message", sent: message({ scheduledTaskId: "task-1" }) },
  { name: "an assistant's yes", sent: message({ role: "assistant" }) },
  { name: "a yes in another thread", sent: message({ threadId: OTHER }) },
  {
    name: "a message from before the start",
    sent: message({ createdAt: DateTime.makeUnsafe(STARTED_AT - 1) }),
  },
];

it.effect.each(LEFT_ALONE)("does not answer $name", ({ sent }) =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* h.send(sent);
    yield* h.send(later());
    yield* h.changed;
    expect(yield* h.calls).toStrictEqual([LIST_CALL, h.answerCall("u-1")]);
  }),
);

it.effect.each([
  { name: "an open question", shell: { openQuestionCount: 1 } },
  { name: "a possible question", shell: { possibleQuestionAt: DateTime.makeUnsafe(1) } },
  { name: "an approval or input request", shell: { pendingRuntimeRequest: {} } },
])("leaves the yes to Chief while it has $name, also when the message repeats", ({ shell }) =>
  Effect.gen(function* () {
    const h = yield* harness();
    h.shellReads.push({ shell });
    yield* h.send(message());
    // Chief's question is gone by the time the event repeats.
    yield* h.send(message());
    yield* h.send(later());
    yield* h.changed;
    expect(yield* h.calls).toStrictEqual([LIST_CALL, h.answerCall("u-1")]);
    expect(yield* h.lastRefusal).toBeNull();
  }),
);

it.effect("answers once when the same message arrives twice", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* h.send(message());
    yield* h.send(message());
    yield* h.send(later());
    yield* h.changed;
    yield* h.changed;
    expect((yield* h.calls).toSorted()).toStrictEqual(
      [LIST_CALL, LIST_CALL, h.answerCall("u-1"), h.answerCall("u-1")].toSorted(),
    );
  }),
);

it.effect.each([
  { name: "no question is open", questions: [] },
  { name: "the question has run out of time", questions: [question({ parkedAt: "2026-01-01" })] },
  { name: "the question is for an agent", questions: [question({ for: "agent" })] },
  {
    name: "a yes is already on its way",
    questions: [question({ pending: { choice: "yes", by: "person", until: "2026-01-01" } })],
  },
  { name: "Chief cannot be quoted", questions: [], coordinator: "thread" as const },
])("does nothing when $name", ({ questions, coordinator }) =>
  Effect.gen(function* () {
    const h = yield* harness({ questions, ...(coordinator ? { coordinator } : {}) });
    h.shellReads.push({});
    h.shellReads.push({ before: h.list([question()]) });
    yield* h.send(message());
    yield* h.send(later());
    yield* h.changed;
    expect(yield* h.calls).toStrictEqual(
      coordinator ? [LIST_CALL, LIST_CALL] : [LIST_CALL, LIST_CALL, h.answerCall("u-1")],
    );
  }),
);

it.effect.each([
  { name: "is missing", dpInstalled: false, code: "unknown_command", calls: [LIST_CALL] },
  { name: "is too old", dpInstalled: true, code: "unknown_command", calls: [LIST_CALL, LIST_CALL] },
  {
    name: "cannot list",
    dpInstalled: true,
    code: "question_unreadable",
    calls: [LIST_CALL, LIST_CALL],
  },
])("does nothing when dp $name", ({ dpInstalled, code, calls }) =>
  Effect.gen(function* () {
    const h = yield* harness({ dpInstalled });
    yield* h.script("", `dp: no such command\nERROR_CODE=${code}\n`, 2);
    h.shellReads.push({});
    // Before the second yes, dp is replaced by one that works.
    h.shellReads.push({
      // A missed lookup is cached for 30 seconds.
      before: Effect.andThen(
        h.list([question()]),
        dpInstalled ? Effect.void : Effect.andThen(h.installDp, TestClock.adjust("31 seconds")),
      ),
    });
    yield* h.send(message());
    yield* h.send(later());
    yield* h.changed;
    expect(yield* h.calls).toStrictEqual([...calls, h.answerCall("u-1")]);
    expect(yield* h.lastRefusal).toBeNull();
  }),
);

it.effect("keeps reading messages after one cannot be handled", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    h.shellReads.push({ before: Effect.die("the shell cannot be read") });
    yield* h.send(message());
    yield* h.send(later());
    yield* h.changed;
    expect(yield* h.calls).toStrictEqual([LIST_CALL, h.answerCall("u-1")]);
  }),
);

const REFUSALS = [
  "dp: more than one question is waiting and the latest needs a clear answer",
  "dp: this question has no yes: choose one of red, blue",
  "dp: that turn was written before the latest question reached the person",
];

it.effect.each([
  ...REFUSALS.map((detail) => ({ detail, code: "arg_error" })),
  { detail: "dp: no decision sample-budget", code: "not_found" },
])("keeps dp's refusal for ten minutes: $detail", ({ detail, code }) =>
  Effect.gen(function* () {
    const h = yield* harness();
    h.beforeQuote = h.script("", `${detail}\nERROR_CODE=${code}\n`, 2);
    yield* h.send(message());
    yield* h.changed;
    const refusal = { detail, at: "1970-01-01T00:00:10.000Z" };
    expect(yield* h.lastRefusal).toStrictEqual(refusal);
    yield* TestClock.adjust("599999 millis");
    expect(yield* h.lastRefusal).toStrictEqual(refusal);
    yield* TestClock.adjust("1 millis");
    expect(yield* h.lastRefusal).toBeNull();
  }),
);

it.effect("keeps no message when dp says nothing is waiting", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    h.beforeQuote = h.script("", "dp: nothing is waiting for an answer\nERROR_CODE=not_found\n", 2);
    yield* h.send(message());
    yield* h.changed;
    expect(yield* h.calls).toStrictEqual([LIST_CALL, h.answerCall("u-1")]);
    expect(yield* h.lastRefusal).toBeNull();
  }),
);

it.effect("drops an earlier refusal once a yes is recorded", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    h.beforeQuote = h.script("", `${REFUSALS[0]}\nERROR_CODE=arg_error\n`, 2);
    yield* h.send(message());
    yield* h.changed;
    h.beforeQuote = h.script("recorded\n");
    h.shellReads.push({ before: h.list([question()]) });
    yield* h.send(later());
    yield* h.changed;
    expect(yield* h.lastRefusal).toBeNull();
  }),
);

it.effect.each(["thread", "overseen", "overseen from another server"] as const)(
  "says Chief's chat cannot take a typed yes when Chief is the coordinator's: %s",
  (coordinator) =>
    Effect.gen(function* () {
      const h = yield* harness({ coordinator });
      yield* h.send(message());
      yield* h.changed;
      expect((yield* h.lastRefusal)?.detail).toBe(CANNOT_QUOTE);
      expect(yield* h.calls).toStrictEqual([LIST_CALL]);
    }),
);

it.effect("says the yes could not be read when Chief has no transcript", () =>
  Effect.gen(function* () {
    const h = yield* harness({ noTranscript: true });
    yield* h.send(message());
    yield* h.changed;
    expect((yield* h.lastRefusal)?.detail).toBe(UNREADABLE);
    expect(yield* h.calls).toStrictEqual([LIST_CALL]);
  }),
);

it.effect.each([
  { name: "nothing", transcript: "" },
  { name: "only a longer text", transcript: userLine("u-1", "yesterday") },
  {
    name: "only a yes from before the message",
    transcript: userLine("u-1", "yes").replace("00:00:30", "00:00:19"),
  },
])("answers nothing when the transcript holds $name", ({ transcript }) =>
  Effect.gen(function* () {
    const h = yield* harness({ transcript });
    yield* h.send(message());
    yield* h.watched;
    yield* TestClock.adjust("15 minutes");
    yield* h.changed;
    expect((yield* h.lastRefusal)?.detail).toBe(UNREADABLE);
    expect(yield* h.calls).toStrictEqual([LIST_CALL]);
  }),
);
