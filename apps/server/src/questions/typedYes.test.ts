import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2StoredEvent,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Chief from "../chief/ChiefService.ts";
import { ChiefService } from "../chief/services.ts";
import { CoordinatorService } from "../coordinator/CoordinatorService.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { PluginThreadIndex } from "../pluginCards/core/PluginThreadIndex.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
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
const LATEST_UNREADABLE =
  "The latest question could not be read, so your yes answered nothing. Press the button instead.";
const LATEST_CHANGED =
  "The latest question changed before your yes was read. Press the button instead.";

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
type Projections = ProjectionStore.ProjectionStoreV2["Service"];

const message = (overrides: Record<string, unknown> = {}) =>
  ({
    id: MessageId.make("message-1"),
    threadId: CHIEF,
    role: "user",
    createdBy: "user",
    creationSource: "web",
    text: "yes",
    attachments: [],
    runId: RunId.make("run-queued"),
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
  /** What dp takes no chat message for; "--latest" stands for the latest question. */
  readonly guarded?: ReadonlyArray<string>;
  readonly coordinator?: "thread" | "overseen" | "overseen from another server";
  /** Replaces the scripted shell reads. */
  readonly projections?: Projections;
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

  const scriptIn =
    (folder: string) =>
    (out: string, err = "", code = 0) =>
      Effect.all([
        fs.writeFileString(path.join(folder, "out"), out),
        fs.writeFileString(path.join(folder, "err"), err),
        fs.writeFileString(path.join(folder, "code"), `${code}\n`),
      ]).pipe(Effect.asVoid, Effect.orDie);
  const script = scriptIn(root);
  const answers = path.join(root, "answer");
  yield* fs.makeDirectory(answers);
  const scriptAnswer = scriptIn(answers);
  yield* scriptAnswer("recorded\n");
  const shows = path.join(root, "show");
  yield* fs.makeDirectory(shows);
  yield* fs.writeFileString(
    path.join(root, "guarded"),
    (options.guarded ?? []).map((id) => `${id}\n`).join(""),
  );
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
  const processed = yield* Queue.unbounded<void>();
  let sequence = 7;
  /** One entry per read of Chief's shell, run before it; later reads see an idle shell. */
  const shellReads: Array<{ readonly before?: Step; readonly shell?: Record<string, unknown> }> =
    [];
  const stored = new Map<MessageId, Message>();
  /** The run every sent message belongs to; a test changes it as the queue moves on. */
  const run = { id: RunId.make("run-queued"), status: "queued", startedAt: null };
  const scriptedProjections = {
    getThreadRecords: () => Effect.succeed({ turnItems: [], runs: [run] } as never),
    getMessagesById: () => Effect.succeed(stored),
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
    Projections,
    "getThreadShell" | "getThreadRecords" | "getMessagesById"
  > as unknown as Projections;

  const sent = yield* Queue.unbounded<readonly [ThreadId, string]>();
  /** One entry per finished `question show`. Moving the clock during one would time it out. */
  const showsDone = yield* Queue.unbounded<void>();
  const observedRunner = Layer.effect(
    ProcessRunner.ProcessRunner,
    Effect.map(ProcessRunner.ProcessRunner, (real) => ({
      ...real,
      run: (input: ProcessRunner.ProcessRunInput) =>
        real
          .run(input)
          .pipe(
            Effect.tap(() =>
              input.args[1] === "show" ? Queue.offer(showsDone, undefined) : Effect.void,
            ),
          ),
    })),
  ).pipe(Layer.provide(ProcessRunner.layer));
  const selection = { on: true, threadId: CHIEF, environmentId: EnvironmentId.make("desk") };
  const doubles = Layer.mergeAll(
    Layer.succeed(ChiefService, {
      ...Chief.unavailable,
      current: Effect.sync(() => ({ ...selection })),
    }),
    Layer.succeed(ThreadManagementService.ThreadManagementService, {
      getThreadShell: () =>
        Effect.succeed({
          projectId: ProjectId.make("project-1"),
          archivedAt: null,
          deletedAt: null,
        } as unknown as OrchestrationV2ThreadShell),
      sendToThread: ({ threadId, text }) =>
        Queue.offer(sent, [threadId, text]).pipe(Effect.as({} as never)),
    } satisfies Pick<
      ThreadManagementService.ThreadManagementService["Service"],
      "getThreadShell" | "sendToThread"
    > as unknown as ThreadManagementService.ThreadManagementService["Service"]),
    Layer.succeed(EventSink.EventSinkV2, {
      latestSequence: () => Effect.succeed(sequence),
      stream: (input) =>
        input?.eventType === "message.updated" && input.afterSequence === 7
          ? Stream.fromQueue(events).pipe(
              Stream.flatMap((event) =>
                Stream.make(event).pipe(
                  Stream.concat(
                    Stream.fromEffect(Queue.offer(processed, undefined)).pipe(Stream.drain),
                  ),
                ),
              ),
            )
          : Stream.die("unexpected event stream"),
    } satisfies Pick<
      EventSink.EventSinkV2["Service"],
      "latestSequence" | "stream"
    > as unknown as EventSink.EventSinkV2["Service"]),
    Layer.succeed(ProjectionStore.ProjectionStoreV2, options.projections ?? scriptedProjections),
    Layer.succeed(PluginThreadIndex, {
      claudeTranscript: (threadId) =>
        Effect.succeed(
          options.noTranscript === true || threadId !== CHIEF
            ? null
            : { sessionId: "session-chief", transcriptPath },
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
    observedRunner,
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

  const answerCall = (uuid: string) =>
    [
      "question",
      "answer",
      "--latest",
      "yes",
      "--actor",
      "person",
      "--from-turn",
      `${transcriptPath}:${uuid}`,
    ].join("\t");

  const log = fs.readFileString(path.join(root, "calls.log")).pipe(
    Effect.map((text) => text.trimEnd().split("\n")),
    Effect.orElseSucceed((): Array<string> => []),
  );

  return {
    selection,
    processed: Queue.take(processed),
    lastRefusal: typedYes.lastRefusal,
    send: (sent: Message) =>
      Effect.suspend(() => {
        stored.set(sent.id, sent);
        return Queue.offer(events, {
          sequence: ++sequence,
          event: { type: "message.updated", threadId: sent.threadId, payload: sent },
        } as unknown as OrchestrationV2StoredEvent);
      }),
    stored,
    run,
    changed: Queue.take(changed),
    watched: Queue.take(watched),
    shellReads,
    list,
    installDp,
    script,
    scriptAnswer,
    show: scriptIn(shows),
    showDone: Queue.take(showsDone),
    sent,
    append: (text: string) =>
      fs.writeFileString(transcriptPath, text, { flag: "a" }).pipe(Effect.orDie),
    calls: log,
    /** The calls of one recorded yes: the questions are listed again just before it is. */
    answered: (uuid: string) => [LIST_CALL, LIST_CALL, answerCall(uuid)],
  };
});

const harness = (options: Options = {}) =>
  makeHarness(options).pipe(Effect.provide(NodeServices.layer));

type Harness = Effect.Success<ReturnType<typeof harness>>;

it.effect.each(["yes", "Yes.", " YES! "])("answers the latest question with a typed %j", (text) =>
  Effect.gen(function* () {
    const h = yield* harness({ transcript: userLine("u-1", text) });
    yield* h.send(message({ text }));
    yield* h.changed;
    expect(yield* h.calls).toStrictEqual(h.answered("u-1"));
    expect(yield* h.lastRefusal).toBeNull();
  }),
);

const SHOWN = {
  options: [
    { key: "yes", label: "Fly it" },
    { key: "no", label: "Keep it" },
  ],
  askedBy: { thread: OTHER, engine: "claude" },
  places: [OTHER],
};
const APPLIED = { ...SHOWN, state: "closed", outcome: "answered", choice: "yes", turn: "u-1" };
const HELD = {
  ...SHOWN,
  pending: { choice: "yes", by: "person", until: "1970-01-01T00:01:10Z" },
};
const showCall = `question\tshow\t0123456789ab-1\t--json`;

it.effect("tells the thread that asked once the yes can no longer be undone", () =>
  Effect.gen(function* () {
    const h = yield* harness({ questions: [question(SHOWN)] });
    yield* h.show(JSON.stringify(question(HELD)));
    yield* h.send(message());
    yield* h.changed;
    yield* TestClock.adjust("60 seconds");
    expect(yield* h.calls).toStrictEqual(h.answered("u-1"));
    yield* TestClock.adjust("1 second");
    yield* h.showDone;
    yield* h.show(JSON.stringify(question(APPLIED)));
    expect(yield* Queue.size(h.sent)).toBe(0);
    yield* TestClock.adjust("10 seconds");
    expect(yield* Queue.take(h.sent)).toStrictEqual([
      OTHER,
      "Which colour should the sample kite be?\nAnswer: Fly it\nQuestion 0123456789ab-1",
    ]);
  }),
);

it.effect.each([
  { name: "was undone", shown: SHOWN },
  { name: "was replaced by a button", shown: { ...APPLIED, turn: undefined } },
  { name: "came after the question was dropped", shown: { ...APPLIED, outcome: "not-needed" } },
  {
    name: "was typed where it was asked",
    shown: { ...APPLIED, askedBy: { thread: CHIEF, engine: "claude" }, places: [CHIEF, OTHER] },
  },
])("tells no thread when the yes $name", ({ shown }) =>
  Effect.gen(function* () {
    const h = yield* harness({ questions: [question(SHOWN)] });
    yield* h.show(JSON.stringify(question(shown)));
    yield* h.send(message());
    yield* h.changed;
    yield* TestClock.adjust("61 seconds");
    yield* h.showDone;
    yield* TestClock.adjust("10 minutes");
    expect(yield* Queue.size(h.sent)).toBe(0);
    expect((yield* h.calls).filter((call) => call === showCall)).toHaveLength(1);
  }),
);

it.effect("never answers a guarded decision in the person's name for a typed yes", () =>
  Effect.gen(function* () {
    const decided = question({
      ...SHOWN,
      protected: "spending",
      decision: { dir: "/srv/sample/garden", id: "seed-budget" },
    });
    const h = yield* harness({
      questions: [decided],
      guarded: ["--latest", "seed-budget", decided.id],
    });
    yield* h.send(message());
    yield* h.changed;
    expect((yield* h.lastRefusal)?.detail).toContain("a chat message cannot answer");
    yield* TestClock.adjust("10 minutes");
    expect(yield* h.calls).toStrictEqual(h.answered("u-1"));
    expect(yield* Queue.size(h.sent)).toBe(0);
  }),
);

it.effect("ignores a casual yes while Chief is off", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    h.selection.on = false;
    yield* h.send(message());
    yield* h.processed;
    expect(yield* h.calls).toEqual([]);
  }),
);

it.effect("does not apply a queued yes after Chief switches off", () =>
  Effect.gen(function* () {
    const h = yield* harness({ transcript: "" });
    yield* h.send(message());
    yield* h.watched;
    h.selection.on = false;
    yield* h.append(userLine("u-queued", "yes"));
    yield* h.changed;
    expect(yield* h.calls).toStrictEqual([LIST_CALL, LIST_CALL]);
  }),
);

it.effect("answers from a phone once the line reaches the transcript", () =>
  Effect.gen(function* () {
    const h = yield* harness({ transcript: "" });
    yield* h.send(message({ creationSource: "mobile" }));
    yield* h.watched;
    yield* h.append(userLine("u-queued", "yes"));
    yield* h.changed;
    expect(yield* h.calls).toStrictEqual(h.answered("u-queued"));
  }),
);

const NEWER = question({ id: "aaaaaaaaaaaa-2", question: "Which string?" });
const OLDER = question({ id: "bbbbbbbbbbbb-3", question: "Which tail?" });
const UNREADABLE_QUESTION = question({ id: "cccccccccccc-4", for: "a new kind" });

it.effect.each([
  {
    name: "a newer question came in",
    out: JSON.stringify([NEWER, question(), OLDER]),
    refusal: LATEST_CHANGED,
  },
  {
    name: "its question closed and an older one waits",
    out: JSON.stringify([OLDER]),
    refusal: LATEST_CHANGED,
  },
  {
    name: "a newer question that cannot be read came in",
    out: JSON.stringify([UNREADABLE_QUESTION, question()]),
    refusal: LATEST_UNREADABLE,
  },
  { name: "its question closed and none waits", out: "[]", refusal: undefined },
  { name: "dp stopped working", out: "", err: "dp: disk trouble", refusal: "dp: disk trouble" },
])("answers nothing when $name before a queued yes is read", ({ out, err, refusal }) =>
  Effect.gen(function* () {
    const h = yield* harness({ transcript: "", questions: [question(), OLDER] });
    yield* h.send(message());
    yield* h.watched;
    yield* h.script(out, err, err === undefined ? 0 : 1);
    yield* h.append(userLine("u-queued", "yes"));
    yield* h.changed;
    expect(yield* h.calls).toStrictEqual([LIST_CALL, LIST_CALL]);
    expect((yield* h.lastRefusal)?.detail).toBe(refusal);
  }),
);

it.effect("answers with a queued yes when a newer question is not for the person", () =>
  Effect.gen(function* () {
    const h = yield* harness({ transcript: "" });
    yield* h.send(message());
    yield* h.watched;
    yield* h.list([{ ...NEWER, for: "agent" }, question()]);
    yield* h.append(userLine("u-queued", "yes"));
    yield* h.changed;
    expect(yield* h.calls).toStrictEqual(h.answered("u-queued"));
  }),
);

it.effect.each([
  { name: "is newer than the one that waits", questions: [UNREADABLE_QUESTION, question()] },
  {
    name: "comes between one with an answer on its way and the one that waits",
    questions: [
      { ...NEWER, pending: { choice: "yes", by: "person", until: "2026-01-01" } },
      UNREADABLE_QUESTION,
      question(),
    ],
  },
  { name: "is the only one", questions: [UNREADABLE_QUESTION] },
])("answers nothing and says so when a question it cannot read $name", ({ questions }) =>
  Effect.gen(function* () {
    const h = yield* harness({ questions });
    yield* h.send(message());
    yield* h.changed;
    expect((yield* h.lastRefusal)?.detail).toBe(LATEST_UNREADABLE);
    expect(yield* h.calls).toStrictEqual([LIST_CALL]);
  }),
);

it.effect.each([
  {
    name: "passes over a step dp marks as not due",
    step: { ...NEWER, later: true },
    refusal: undefined,
  },
  {
    name: "answers nothing when an older dp would give it to a step for later",
    step: {
      ...NEWER,
      question: "Person-only step: judge the kite (waits: the merge). Can this be done?",
    },
    refusal:
      "Your yes answered nothing: dispatch would have given it to a step for later. Choose the answer on the question instead.",
  },
])("$name", ({ step, refusal }) =>
  Effect.gen(function* () {
    const h = yield* harness({ questions: [step, question()] });
    yield* h.send(message());
    yield* h.changed;
    expect((yield* h.lastRefusal)?.detail).toBe(refusal);
    expect(yield* h.calls).toStrictEqual(refusal === undefined ? h.answered("u-1") : [LIST_CALL]);
  }),
);

it.effect("answers the latest question when only an older one cannot be read", () =>
  Effect.gen(function* () {
    const h = yield* harness({ questions: [question(), UNREADABLE_QUESTION] });
    yield* h.send(message());
    yield* h.changed;
    expect(yield* h.calls).toStrictEqual(h.answered("u-1"));
  }),
);

/** Two yeses to the same question, sent while Chief is busy. */
const twoQueued = Effect.gen(function* () {
  const h = yield* harness({ transcript: "", questions: [question(), OLDER] });
  yield* h.send(message());
  yield* h.send(later());
  yield* h.watched;
  yield* h.watched;
  return h;
});

it.effect("answers one question with one line when two yeses wait for it", () =>
  Effect.gen(function* () {
    const h = yield* twoQueued;
    yield* h.append(userLine("u-1", "yes"));
    yield* h.changed;
    yield* h.list([
      question({ pending: { choice: "yes", by: "person", until: "2026-01-01" } }),
      OLDER,
    ]);
    yield* h.append(userLine("u-2", "yes"));
    yield* h.changed;
    expect(yield* h.calls).toStrictEqual([LIST_CALL, ...h.answered("u-1"), LIST_CALL]);
    expect(yield* h.lastRefusal).toBeNull();
  }),
);

it.effect("lists again only after the answer before it was recorded", () =>
  Effect.gen(function* () {
    const h = yield* twoQueued;
    yield* h.append(userLine("u-1", "yes") + userLine("u-2", "yes"));
    yield* h.changed;
    yield* h.changed;
    expect((yield* h.calls).slice(2).map((call) => call.split("\t")[1])).toStrictEqual([
      "list",
      "answer",
      "list",
      "answer",
    ]);
  }),
);

it.effect.each([
  {
    name: "withdrawn",
    change: (h: Harness) => Object.assign(h.run, { status: "cancelled" }),
  },
  {
    name: "edited",
    change: (h: Harness) => h.stored.set(message().id, message({ text: "no, wait" })),
  },
])("leaves a later yes its line when the queued one was $name", ({ change }) =>
  Effect.gen(function* () {
    const h = yield* harness({ transcript: "" });
    yield* h.send(message());
    yield* h.watched;
    change(h);
    yield* h.list([NEWER]);
    yield* h.append(userLine("u-1", "yes"));
    yield* h.send(message({ id: MessageId.make("message-later"), runId: null }));
    yield* h.changed;
    expect(yield* h.calls).toStrictEqual([LIST_CALL, ...h.answered("u-1")]);
    expect(yield* h.lastRefusal).toBeNull();
  }),
);

const instanceId = ProviderInstanceId.make("claude");
const modelSelection = { instanceId, model: "claude-sonnet-5" };
const driver = ProviderDriverKind.make("claudeAgent");
const CARD_AT = DateTime.makeUnsafe(12_000);
const MOVED_ON_AT = DateTime.makeUnsafe(15_000);

const typedAt = (id: string, at: DateTime.Utc) =>
  message({
    id: MessageId.make(id),
    runId: null,
    nodeId: null,
    streaming: false,
    createdAt: at,
    updatedAt: at,
  });
const FIRST_YES = typedAt("message-1", DateTime.makeUnsafe(SENT_AT));
const SECOND_YES = typedAt("message-2", DateTime.makeUnsafe(SENT_AT + 1_000));

const storeMessage = (projections: Projections, sent: Message) =>
  projections.apply({
    id: EventId.make(`event:${sent.id}`),
    type: "message.updated",
    threadId: CHIEF,
    occurredAt: sent.createdAt,
    payload: sent,
  });

/** The real store, because its shell drops an open card as soon as the person writes. */
const chief = Effect.gen(function* () {
  const context = yield* Layer.build(
    ProjectionStore.layer.pipe(
      Layer.provide(NodeCrypto.layerDigest),
      Layer.provide(SqlitePersistence.layerMemory),
    ),
  );
  const projections = Context.get(context, ProjectionStore.ProjectionStoreV2);
  const createdAt = DateTime.makeUnsafe(0);
  yield* projections.apply({
    id: EventId.make("event:thread"),
    type: "thread.created",
    threadId: CHIEF,
    occurredAt: createdAt,
    payload: {
      id: CHIEF,
      projectId: ProjectId.make("project"),
      title: "Chief",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: CHIEF },
      forkedFrom: null,
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      createdAt,
      updatedAt: createdAt,
      archivedAt: null,
      settledAt: null,
      settledOverride: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });
  return projections;
});

const nodeId = NodeId.make("node:card");
const card = {
  id: TurnItemId.make("item:card"),
  threadId: CHIEF,
  runId: null,
  nodeId,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  title: null,
  startedAt: CARD_AT,
};
const LINK_CARD = {
  ...card,
  type: "link_request",
  status: "waiting",
  completedAt: null,
  updatedAt: CARD_AT,
  reason: "Link the sample host",
  linkStatus: "pending",
} as const;
/** Writing into the turn that waits on a secret card cancels the card with the message's time. */
const secretCardClosedAt = (at: DateTime.Utc) =>
  ({
    ...card,
    type: "secret_request",
    status: "cancelled",
    completedAt: at,
    updatedAt: at,
    label: "Sample token",
    reason: "To open the sample host",
    secretStatus: "cancelled",
  }) as const;

const storeCard = (
  projections: Projections,
  payload: typeof LINK_CARD | ReturnType<typeof secretCardClosedAt>,
) =>
  projections.apply({
    id: EventId.make("event:card"),
    type: "turn-item.updated",
    threadId: CHIEF,
    nodeId,
    driver,
    occurredAt: payload.updatedAt,
    payload,
  });

it.effect.each([
  { name: "a link card waits", open: LINK_CARD },
  { name: "a secret card was open", open: secretCardClosedAt(FIRST_YES.createdAt) },
])("leaves the yes to Chief when $name, and only that yes", ({ open }) =>
  Effect.gen(function* () {
    const projections = yield* chief;
    yield* storeCard(projections, open);
    const h = yield* harness({ projections });
    for (const sent of [FIRST_YES, SECOND_YES]) {
      yield* storeMessage(projections, sent);
      yield* h.send(sent);
    }
    yield* h.changed;
    expect(yield* h.calls).toStrictEqual(h.answered("u-1"));
  }).pipe(Effect.provide(NodeServices.layer)),
);

const runId = RunId.make("run-1");

it.effect.each([
  {
    name: "a secret card closed",
    card: secretCardClosedAt(MOVED_ON_AT),
    moveOn: () => Effect.void,
  },
  {
    name: "the person wrote past a link card",
    card: LINK_CARD,
    moveOn: (projections: Projections) =>
      storeMessage(projections, typedAt("message-0", MOVED_ON_AT)),
  },
  {
    name: "Chief finished another run past a link card",
    card: LINK_CARD,
    moveOn: (projections: Projections) =>
      projections.apply({
        id: EventId.make("event:run"),
        type: "run.created",
        threadId: CHIEF,
        runId,
        driver,
        providerInstanceId: instanceId,
        occurredAt: MOVED_ON_AT,
        payload: {
          id: runId,
          threadId: CHIEF,
          ordinal: 1,
          providerInstanceId: instanceId,
          modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message-of-an-agent"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: MOVED_ON_AT,
          startedAt: MOVED_ON_AT,
          completedAt: MOVED_ON_AT,
          checkpointId: null,
          contextHandoffId: null,
        },
      }),
  },
])("answers with a yes typed after $name", ({ card, moveOn }) =>
  Effect.gen(function* () {
    const projections = yield* chief;
    yield* storeCard(projections, card);
    yield* moveOn(projections);
    const h = yield* harness({ projections });
    yield* storeMessage(projections, FIRST_YES);
    yield* h.send(FIRST_YES);
    yield* h.changed;
    expect(yield* h.calls).toStrictEqual(h.answered("u-1"));
  }).pipe(Effect.provide(NodeServices.layer)),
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
    expect(yield* h.calls).toStrictEqual(h.answered("u-1"));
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
    expect(yield* h.calls).toStrictEqual(h.answered("u-1"));
    expect(yield* h.lastRefusal).toBeNull();
  }),
);

it.effect("answers once when the same message arrives twice", () =>
  Effect.gen(function* () {
    const h = yield* harness({ transcript: userLine("u-1", "yes") + userLine("u-2", "yes") });
    yield* h.send(message());
    yield* h.send(message());
    yield* h.send(later());
    yield* h.changed;
    yield* h.changed;
    expect((yield* h.calls).toSorted()).toStrictEqual(
      [...h.answered("u-1"), ...h.answered("u-2")].toSorted(),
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
      coordinator ? [LIST_CALL, LIST_CALL] : [LIST_CALL, ...h.answered("u-1")],
    );
  }),
);

it.effect.each([
  { name: "is missing", dpInstalled: false, code: "unknown_command", calls: [] },
  { name: "is too old", dpInstalled: true, code: "unknown_command", calls: [LIST_CALL] },
  {
    name: "cannot list",
    dpInstalled: true,
    code: "question_unreadable",
    calls: [LIST_CALL],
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
    expect(yield* h.calls).toStrictEqual([...calls, ...h.answered("u-1")]);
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
    expect(yield* h.calls).toStrictEqual(h.answered("u-1"));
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
    yield* h.scriptAnswer("", `${detail}\nERROR_CODE=${code}\n`, 2);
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
    yield* h.scriptAnswer("", "dp: nothing is waiting for an answer\nERROR_CODE=not_found\n", 2);
    yield* h.send(message());
    yield* h.changed;
    expect(yield* h.calls).toStrictEqual(h.answered("u-1"));
    expect(yield* h.lastRefusal).toBeNull();
  }),
);

it.effect("drops an earlier refusal once a yes is recorded", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* h.scriptAnswer("", `${REFUSALS[0]}\nERROR_CODE=arg_error\n`, 2);
    yield* h.send(message());
    yield* h.changed;
    yield* h.scriptAnswer("recorded\n");
    yield* h.append(userLine("u-2", "yes"));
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
