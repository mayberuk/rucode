import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type CallDecision,
  type CoordinatorCall,
  CoordinatorError,
  type RemoteOversight,
} from "@t3tools/contracts/coordinator";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2RunStatus,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { AccountAsks } from "../accounts/ask/AccountAsks.ts";
import * as Chief from "../chief/ChiefService.ts";
import { ChiefService } from "../chief/services.ts";
import { CoordinatorCalls } from "../coordinator/CoordinatorCalls.ts";
import { CoordinatorService, unavailable } from "../coordinator/CoordinatorService.ts";
import { ExternalSessionHolds } from "../orchestration-v2/ExternalSessionHolds.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { PluginThreadIndex } from "../pluginCards/core/PluginThreadIndex.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as QuestionAnswers from "./questionAnswers.ts";

const FAKE_DP = `${import.meta.dirname}/fixtures/fake-dp-question.sh`;

const ID = "0123456789ab-1";
const ASKER = ThreadId.make("thread-asker");
const PLACE = ThreadId.make("thread-place");
const CHIEF = ThreadId.make("thread-chief");
const LIST_CALL = "question\tlist\t--all\t--json";

const BLUE_TEXT = `Which colour should the sample kite be?\nAnswer: Sky blue\nQuestion ${ID}`;
const RED_TEXT = `Which colour should the sample kite be?\nAnswer: Red\nQuestion ${ID}`;
const NOT_NEEDED_TEXT = `Which colour should the sample kite be?\nNot needed\nQuestion ${ID}`;

const question = (overrides: Record<string, unknown> = {}) => ({
  id: ID,
  question: "Which colour should the sample kite be?",
  for: "person",
  options: [
    { key: "red", label: "Red" },
    { key: "blue", label: "Sky blue" },
  ],
  askedBy: { thread: ASKER, engine: "claude" },
  places: [ASKER],
  raisedAt: "2026-03-09T12:00:00Z",
  state: "open",
  ...overrides,
});

const userLine = (uuid: string, text: string) =>
  `${JSON.stringify({
    type: "user",
    uuid,
    timestamp: "2026-03-09T12:30:00Z",
    message: { role: "user", content: [{ type: "text", text }] },
  })}\n`;

type Threads = ThreadManagementService.ThreadManagementService["Service"];
type Index = PluginThreadIndex["Service"];
type Calls = CoordinatorCalls["Service"];

interface ThreadSetup {
  /** A Codex thread has no Claude transcript. */
  readonly engine?: "claude" | "codex";
  readonly overseen?: "here" | "from another server";
  readonly held?: "terminal" | "other";
  readonly archived?: boolean;
}

interface Options {
  readonly dpInstalled?: boolean;
  readonly question?: Record<string, unknown>;
  readonly threads?: Readonly<Record<string, ThreadSetup>>;
  readonly chief?: ThreadId;
  readonly chiefOff?: boolean;
  readonly coordinatorThread?: ThreadId;
  /** Whether a sent message reaches the transcript, as Claude writes it. */
  readonly writesTranscript?: boolean;
  /** Lines already in the asking thread's transcript. */
  readonly transcript?: string;
  /** Holds each send until it is opened. */
  readonly sendGate?: Deferred.Deferred<void>;
  /** What dp does from the first post on; until then it lists the question. */
  readonly afterPost?: { readonly err: string; readonly code: number };
  readonly refuseSendTo?: ThreadId;
  /** The run every sent message belongs to; a test changes it as the queue moves on. */
  readonly run?: { status: OrchestrationV2RunStatus };
  readonly decide?: (decision: CallDecision) => Effect.Effect<CoordinatorCall, CoordinatorError>;
  readonly accountAnswer?: (typeof AccountAsks)["Service"]["answer"];
}

const makeHarness = Effect.fnUntraced(function* (options: Options) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-question-answers-" });
  const bin = path.join(root, "bin");
  yield* fs.makeDirectory(bin);
  if (options.dpInstalled !== false) yield* fs.symlink(FAKE_DP, path.join(bin, "dp"));
  const scriptIn = Effect.fnUntraced(function* (folder: string, out: string, err = "", code = 0) {
    yield* fs.makeDirectory(folder, { recursive: true });
    yield* fs.writeFileString(path.join(folder, "out"), out);
    yield* fs.writeFileString(path.join(folder, "err"), err);
    yield* fs.writeFileString(path.join(folder, "code"), `${code}\n`);
  });
  const script = (out: string, err = "", code = 0) => scriptIn(root, out, err, code);
  const { protected: kind, personOnly, needsPerson, decision } = options.question ?? {};
  if (kind !== undefined || personOnly === true || needsPerson === true) {
    const decisionId = (decision as { readonly id: string } | undefined)?.id;
    yield* fs.writeFileString(path.join(root, "guarded"), `${ID}\n${decisionId ?? ID}\n`);
  }
  const listed = JSON.stringify([question(options.question)]);
  yield* script(listed);

  const threads: Readonly<Record<string, ThreadSetup>> = options.threads ?? { [ASKER]: {} };
  const transcriptOf = (threadId: string) => path.join(root, `${threadId}.jsonl`);
  for (const threadId of Object.keys(threads)) {
    yield* fs.writeFileString(
      transcriptOf(threadId),
      threadId === ASKER ? (options.transcript ?? "") : "",
    );
  }
  const projectOf = (threadId: string) => ProjectId.make(`project-of-${threadId}`);

  const watched = yield* Queue.unbounded<string>();
  const watchingFileSystem = Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (real) => ({
      ...real,
      watch: (file: string, watchOptions?: FileSystem.WatchOptions) =>
        real.watch(file, {
          ...watchOptions,
          onReady: () => {
            watchOptions?.onReady?.();
            Queue.offerUnsafe(watched, file);
          },
        }),
    })),
  ).pipe(Layer.provide(NodeFileSystem.layer));

  const sends: Array<ThreadManagementService.ThreadManagementSendInput> = [];
  const sendStarted = yield* Queue.unbounded<void>();
  const decisions: Array<readonly [unknown, string, CallDecision]> = [];

  const doubles = Layer.mergeAll(
    Layer.succeed(ThreadManagementService.ThreadManagementService, {
      getThreadShell: (threadId) =>
        Effect.succeed(
          threads[threadId] === undefined
            ? null
            : ({
                projectId: projectOf(threadId),
                archivedAt: threads[threadId].archived === true ? "2026-03-01T00:00:00Z" : null,
                deletedAt: null,
              } as unknown as OrchestrationV2ThreadShell),
        ),
      sendToThread: (input) =>
        Effect.gen(function* () {
          if (input.projectId !== projectOf(input.threadId)) {
            return yield* Effect.die(`wrong project for ${input.threadId}`);
          }
          sends.push(input);
          yield* Queue.offer(sendStarted, undefined);
          if (options.sendGate !== undefined) yield* Deferred.await(options.sendGate);
          if (options.refuseSendTo === input.threadId) {
            return yield* new ThreadManagementService.ThreadManagementThreadArchivedError({
              threadId: input.threadId,
            });
          }
          if (sends.length === 1 && options.afterPost !== undefined) {
            yield* script("", options.afterPost.err, options.afterPost.code).pipe(Effect.orDie);
          }
          if (options.writesTranscript !== false) {
            yield* fs
              .writeFileString(
                transcriptOf(input.threadId),
                userLine(`u-${sends.length}`, input.text),
                { flag: "a" },
              )
              .pipe(Effect.orDie);
          }
          return {} as ThreadManagementService.ThreadManagementSendResult;
        }),
      getMessagesById: (threadId, messageIds) =>
        Effect.succeed(
          new Map(
            sends
              .filter((send) => send.threadId === threadId && messageIds.includes(send.messageId))
              .map(({ messageId }) => [
                messageId,
                { runId: RunId.make(`run-of-${messageId}`) } as OrchestrationV2ConversationMessage,
              ]),
          ),
        ),
      getThreadRecords: ((_threadId, _fields, filter) =>
        Effect.succeed({
          runs: (filter?.runIds ?? []).map(
            (id) => ({ id, status: options.run?.status ?? "running" }) as OrchestrationV2Run,
          ),
        })) as Threads["getThreadRecords"],
    } satisfies Pick<
      Threads,
      "getThreadShell" | "sendToThread" | "getMessagesById" | "getThreadRecords"
    > as unknown as Threads),
    Layer.succeed(PluginThreadIndex, {
      claudeTranscript: (threadId) =>
        Effect.succeed(
          threads[threadId] === undefined || threads[threadId].engine === "codex"
            ? null
            : { sessionId: `session-${threadId}`, transcriptPath: transcriptOf(threadId) },
        ),
      checkouts: Effect.succeed([]),
    } satisfies Pick<Index, "claudeTranscript" | "checkouts"> as unknown as Index),
    Layer.succeed(ExternalSessionHolds, {
      heldBy: (threadId) => {
        const owner = threads[threadId]?.held;
        return owner === undefined ? null : { owner, name: null };
      },
    }),
    Layer.succeed(CoordinatorService, {
      ...unavailable,
      isCoordinatorThread: (threadId) => Effect.succeed(threadId === options.coordinatorThread),
      isOverseen: (threadId) => Effect.succeed(threads[threadId]?.overseen === "here"),
      remoteOversightOf: (threadId) =>
        Effect.succeed(
          threads[threadId]?.overseen === "from another server" ? ({} as RemoteOversight) : null,
        ),
    }),
    Layer.succeed(CoordinatorCalls, {
      decide: (caller, callId, decision) => {
        decisions.push([caller, callId, decision]);
        return options.decide?.(decision) ?? Effect.succeed({} as CoordinatorCall);
      },
    } satisfies Pick<Calls, "decide"> as unknown as Calls),
    ServerSettings.ServerSettingsService.layerTest({ chiefThreadId: options.chief ?? null }),
    Layer.succeed(ChiefService, {
      ...Chief.unavailable,
      current: Effect.succeed(
        options.chief
          ? {
              environmentId: EnvironmentId.make("desk"),
              threadId: options.chief,
              on: !options.chiefOff,
            }
          : null,
      ),
    }),
    ProcessRunner.layer,
    watchingFileSystem,
    Layer.succeed(HostProcess.HomeDirectory, root),
    Layer.succeed(HostProcess.Environment, {
      PATH: `${bin}:/usr/bin:/bin`,
      FAKE_DP_DIR: root,
      DISPATCH_INITIATIVES_ROOT: path.join(root, "initiatives"),
    }),
  );
  const accountAsks = options.accountAnswer
    ? Layer.succeed(AccountAsks, {
        answer: options.accountAnswer,
      } satisfies Pick<
        (typeof AccountAsks)["Service"],
        "answer"
      > as unknown as (typeof AccountAsks)["Service"])
    : Layer.empty;
  const context = yield* Layer.build(
    QuestionAnswers.layer.pipe(Layer.provide(Layer.merge(doubles, accountAsks))),
  );
  const answers = yield* QuestionAnswers.QuestionAnswers.pipe(Effect.provideContext(context));

  const outcomes = yield* Queue.unbounded<QuestionAnswers.QuestionAnswerProgress | null>();
  yield* answers.changes.pipe(
    Stream.mapEffect(() => answers.progress),
    Stream.map((progress) => progress.get(ID) ?? null),
    Stream.filter((progress) => progress?.status !== "recording"),
    Stream.runForEach((progress) => Queue.offer(outcomes, progress)),
    Effect.forkScoped({ startImmediately: true }),
  );

  return {
    answers,
    root,
    /** The state an attempt ends in: null once nothing is left to show. */
    outcome: Queue.take(outcomes),
    script,
    /** Replaces what dp does for one verb, whatever `script` says. */
    scriptVerb: (verb: "answer" | "show", out: string, err = "", code = 0) =>
      scriptIn(path.join(root, verb), out, err, code),
    listAgain: script(listed),
    decisions,
    sends,
    sendStarted,
    watched,
    sent: () => sends.map((send) => [send.threadId, send.text]),
    transcriptOf,
    /** Every dp call after the list reads. */
    recorded: fs.readFileString(path.join(root, "calls.log")).pipe(
      Effect.map((log) =>
        log
          .trimEnd()
          .split("\n")
          .filter((line) => line !== LIST_CALL),
      ),
    ),
  };
});

const harness = (options: Options = {}) =>
  makeHarness(options).pipe(Effect.provide(NodeServices.layer));

type Harness = Effect.Success<ReturnType<typeof harness>>;

const answerCall = (h: Harness, key: string, threadId: string, uuid: string) =>
  [
    "question",
    "answer",
    ID,
    key,
    "--actor",
    "person",
    "--from-turn",
    `${h.transcriptOf(threadId)}:${uuid}`,
  ].join("\t");

const reasonOf = <A, E extends { readonly reason: string }>(effect: Effect.Effect<A, E>) =>
  Effect.map(Effect.flip(effect), (error) => error.reason);

it.effect("takes an account answer to the question it names, with the reason for a No", () =>
  Effect.gen(function* () {
    const taken: Array<[string, boolean, string | null]> = [];
    const h = yield* harness({
      accountAnswer: (id, allow, note) => Effect.sync(() => taken.push([id, allow, note]) === 1),
    });

    yield* h.answers.answer("account:kite", "no", "use the other one");
    expect(yield* reasonOf(h.answers.answer("account:kite", "allow"))).toBe("closed");
    expect(yield* reasonOf(h.answers.answer("account:kite", "maybe"))).toBe("not-found");

    expect(taken).toEqual([
      ["kite", false, "use the other one"],
      ["kite", true, null],
    ]);
  }),
);

it.effect("posts the answer where it was asked and records it with that message", () =>
  Effect.gen(function* () {
    const h = yield* harness({ threads: { [ASKER]: {}, [CHIEF]: {} }, chief: CHIEF });
    yield* h.answers.answer(ID, "blue");
    expect(yield* h.outcome).toBeNull();
    expect(h.sends).toEqual([
      {
        projectId: "project-of-thread-asker",
        threadId: ASKER,
        commandId: expect.any(String),
        messageId: expect.stringMatching(/^message:question-answer:./),
        text: BLUE_TEXT,
        attachments: [],
        mode: "auto",
        createdBy: "user",
        creationSource: "web",
      },
    ]);
    expect(yield* h.recorded).toEqual([answerCall(h, "blue", ASKER, "u-1")]);
  }),
);

const DECIDED = { decision: { dir: "/srv/sample/garden", id: "seed-budget" } };
const OPERATOR_CALL = [
  "decision",
  "answer",
  "seed-budget",
  "blue",
  "--dir",
  "/srv/sample/garden",
  "--actor",
  "person",
  "--operator=rucode",
  "--confirm=decision answer seed-budget blue",
  "--json",
].join("\t");
const GUARDS = [{ protected: "spending" }, { personOnly: true }, { needsPerson: true }];

it.effect.each([{}, ...GUARDS])(
  "answers a decision in the person's name and then tells the thread that asked: %j",
  (guard) =>
    Effect.gen(function* () {
      // Nothing here can be quoted, and nothing has to be.
      const h = yield* harness({
        question: { ...DECIDED, ...guard },
        threads: { [ASKER]: { engine: "codex" } },
      });
      yield* h.answers.answer(ID, "blue");
      expect(yield* h.outcome).toBeNull();
      expect(yield* h.recorded).toEqual([OPERATOR_CALL]);
      expect(h.sent()).toEqual([[ASKER, BLUE_TEXT]]);
    }),
);

it.effect.each([
  { name: "refuses it", code: "actor_unbound", outcome: "refused" },
  { name: "says it is closed", code: "decision_closed", outcome: undefined },
])("posts nothing about a decision when dp $name", ({ code, outcome }) =>
  Effect.gen(function* () {
    const h = yield* harness({
      question: { ...DECIDED, protected: "spending" },
      threads: { [ASKER]: {}, [CHIEF]: {} },
      chief: CHIEF,
    });
    yield* h.scriptVerb("answer", "", `operator rucode refused\nERROR_CODE=${code}\n`, 4);
    yield* h.answers.answer(ID, "blue");
    const ended = yield* h.outcome;
    expect(ended?.reason).toBe(outcome);
    if (outcome !== undefined) expect(ended?.detail).toBe("operator rucode refused");
    expect(yield* h.recorded).toEqual([OPERATOR_CALL]);
    expect(h.sends).toEqual([]);
  }),
);

it.effect.each(GUARDS)(
  "shows dp's refusal and posts nothing for a guarded question without a decision: %j",
  (guard) =>
    Effect.gen(function* () {
      const h = yield* harness({ question: guard });
      yield* h.answers.answer(ID, "blue");
      expect(yield* h.outcome).toEqual({
        status: "failed",
        label: "Sky blue",
        detail: `--actor person refused: stdin is not a terminal. To answer it, run this in a terminal: dp question answer ${ID} blue`,
        reason: "refused",
      });
      expect(yield* h.recorded).toEqual([`question\tanswer\t${ID}\tblue\t--actor\tperson`]);
      expect(h.sends).toEqual([]);
    }),
);

it.effect("records not needed as the person's, with no option", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* h.answers.notNeeded(ID);
    expect(yield* h.outcome).toBeNull();
    expect(h.sent()).toEqual([[ASKER, NOT_NEEDED_TEXT]]);
    expect(yield* h.recorded).toEqual([
      `question\tnot-needed\t${ID}\t--actor\tperson\t--from-turn\t${h.transcriptOf(ASKER)}:u-1`,
    ]);
  }),
);

it.effect.each([
  {
    name: "200 characters of a long question",
    asked: `${"a".repeat(199)}😀tail`,
    line: `${"a".repeat(199)}😀`,
  },
  {
    name: "a question of several lines",
    asked: "Keep it?\n\nIt is  old.",
    line: "Keep it? It is old.",
  },
  { name: "a question dp would refuse to quote", asked: "<b> or <i>?", line: "Re: <b> or <i>?" },
  { name: "a question Claude would run", asked: "/clear or not?", line: "Re: /clear or not?" },
])("puts $name on the first line", ({ asked, line }) =>
  Effect.gen(function* () {
    const h = yield* harness({ question: { question: asked } });
    yield* h.answers.answer(ID, "red");
    expect(yield* h.outcome).toBeNull();
    expect(h.sent()).toEqual([[ASKER, `${line}\nAnswer: Red\nQuestion ${ID}`]]);
    expect(yield* h.recorded).toEqual([answerCall(h, "red", ASKER, "u-1")]);
  }),
);

it.effect("posts in another thread that waits when the asking one is not here", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      question: { places: [ASKER, PLACE] },
      threads: { [PLACE]: {}, [CHIEF]: {} },
      chief: CHIEF,
    });
    yield* h.answers.answer(ID, "blue");
    expect(yield* h.outcome).toBeNull();
    expect(h.sent()).toEqual([[PLACE, BLUE_TEXT]]);
    expect(yield* h.recorded).toEqual([answerCall(h, "blue", PLACE, "u-1")]);
  }),
);

const UNQUOTABLE: ReadonlyArray<{
  readonly name: string;
  readonly setup: ThreadSetup;
  readonly coordinator?: true;
}> = [
  { name: "a Codex thread", setup: { engine: "codex" } },
  { name: "an overseen thread", setup: { overseen: "here" } },
  { name: "a thread overseen from another server", setup: { overseen: "from another server" } },
  { name: "the coordinator thread", setup: {}, coordinator: true },
  { name: "a thread open in a terminal", setup: { held: "terminal" } },
];

it.effect.each(UNQUOTABLE)(
  "answers $name from Chief's chat and passes the answer on",
  ({ setup, coordinator }) =>
    Effect.gen(function* () {
      const h = yield* harness({
        threads: { [ASKER]: setup, [CHIEF]: {} },
        chief: CHIEF,
        ...(coordinator === true ? { coordinatorThread: ASKER } : {}),
      });
      yield* h.answers.answer(ID, "blue");
      expect(yield* h.outcome).toBeNull();
      expect(h.sent()).toEqual([
        [CHIEF, BLUE_TEXT],
        [ASKER, BLUE_TEXT],
      ]);
      expect(h.sends.map((send) => send.messageId)).toEqual([
        expect.stringMatching(/^message:question-answer:./),
        expect.stringMatching(/^message:question-answer:./),
      ]);
      expect(new Set(h.sends.map((send) => send.messageId)).size).toBe(2);
      expect(yield* h.recorded).toEqual([answerCall(h, "blue", CHIEF, "u-1")]);
    }),
);

it.effect("answers from Chief's chat alone when the asking thread is not on this server", () =>
  Effect.gen(function* () {
    const h = yield* harness({ threads: { [CHIEF]: {} }, chief: CHIEF });
    yield* h.answers.answer(ID, "blue");
    expect(yield* h.outcome).toBeNull();
    expect(h.sent()).toEqual([[CHIEF, BLUE_TEXT]]);
  }),
);

it.effect("ends without an error when a recorded answer cannot be passed on", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      threads: { [ASKER]: { engine: "codex" }, [CHIEF]: {} },
      chief: CHIEF,
      refuseSendTo: ASKER,
    });
    yield* h.answers.answer(ID, "blue");
    expect(yield* h.outcome).toBeNull();
    expect(yield* h.recorded).toEqual([answerCall(h, "blue", CHIEF, "u-1")]);
  }),
);

it.effect("fails with nowhere-to-answer when a Codex thread asked and there is no Chief", () =>
  Effect.gen(function* () {
    const h = yield* harness({ threads: { [ASKER]: { engine: "codex" } } });
    expect(yield* reasonOf(h.answers.answer(ID, "blue"))).toBe("nowhere-to-answer");
    expect(h.sends).toEqual([]);
    expect(yield* h.recorded).toEqual([]);
  }),
);

it.effect.each([
  ...UNQUOTABLE,
  { name: "an archived thread", setup: { archived: true } },
  { name: "switched off", setup: {}, off: true },
])("fails with nowhere-to-answer when Chief is $name", ({ setup, ...rest }) =>
  Effect.gen(function* () {
    const h = yield* harness({
      threads: { [ASKER]: { engine: "codex" }, [CHIEF]: setup },
      chief: CHIEF,
      ...("coordinator" in rest ? { coordinatorThread: CHIEF } : {}),
      chiefOff: "off" in rest,
    });
    expect(yield* reasonOf(h.answers.answer(ID, "blue"))).toBe("nowhere-to-answer");
    expect(yield* reasonOf(h.answers.notNeeded(ID))).toBe("nowhere-to-answer");
    expect(h.sends).toEqual([]);
    expect(yield* h.recorded).toEqual([]);
  }),
);

it.effect("posts and records once when the person clicks twice", () =>
  Effect.gen(function* () {
    const sendGate = yield* Deferred.make<void>();
    const h = yield* harness({ sendGate, writesTranscript: false });
    const first = yield* h.answers.answer(ID, "blue").pipe(Effect.forkChild);
    yield* Queue.take(h.sendStarted);
    const second = yield* h.answers
      .answer(ID, "blue")
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.succeed(sendGate, undefined);
    yield* Fiber.join(first);
    yield* Fiber.join(second);

    // The message is posted and still being recorded: a click now joins that attempt too.
    yield* h.answers.answer(ID, "red");
    expect(yield* h.answers.progress).toEqual(
      new Map([[ID, { status: "recording", label: "Sky blue", detail: null, reason: null }]]),
    );
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(h.transcriptOf(ASKER), userLine("u-late", BLUE_TEXT), { flag: "a" });
    expect(yield* h.outcome).toBeNull();
    expect(h.sent()).toEqual([[ASKER, BLUE_TEXT]]);
    expect(yield* h.recorded).toEqual([answerCall(h, "blue", ASKER, "u-late")]);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

it.effect("finishes a posted answer when the caller goes away", () =>
  Effect.gen(function* () {
    const sendGate = yield* Deferred.make<void>();
    const h = yield* harness({ sendGate });
    const caller = yield* h.answers.answer(ID, "blue").pipe(Effect.forkChild);
    yield* Queue.take(h.sendStarted);
    yield* Fiber.interrupt(caller);
    yield* Deferred.succeed(sendGate, undefined);
    expect(yield* h.outcome).toBeNull();
    expect(yield* h.recorded).toEqual([answerCall(h, "blue", ASKER, "u-1")]);
  }),
);

const REFUSAL = { err: "dp: only a terminal can approve this\nERROR_CODE=arg_error\n", code: 1 };

it.effect("shows dp's refusal and quotes the same message on a retry", () =>
  Effect.gen(function* () {
    const threads: Record<string, ThreadSetup> = { [ASKER]: { engine: "codex" }, [CHIEF]: {} };
    const h = yield* harness({ threads, chief: CHIEF, afterPost: REFUSAL });
    yield* h.answers.answer(ID, "blue");
    const failed = {
      status: "failed",
      label: "Sky blue",
      detail: "dp: only a terminal can approve this",
      reason: "refused",
    };
    expect(yield* h.outcome).toEqual(failed);
    expect(yield* h.answers.progress).toEqual(new Map([[ID, failed]]));
    // The asking thread hears only of an answer that dp accepted.
    expect(h.sent()).toEqual([[CHIEF, BLUE_TEXT]]);

    // The message is already posted, so a chat that can take no new one does not matter.
    threads[CHIEF] = { held: "terminal" };
    yield* h.listAgain;
    yield* h.answers.answer(ID, "blue");
    expect(yield* h.outcome).toBeNull();
    expect(h.sent()).toEqual([
      [CHIEF, BLUE_TEXT],
      [ASKER, BLUE_TEXT],
    ]);
    const call = answerCall(h, "blue", CHIEF, "u-1");
    expect(yield* h.recorded).toEqual([call, call]);
  }),
);

it.effect("posts a new message when the person picks another option after a refusal", () =>
  Effect.gen(function* () {
    const h = yield* harness({ afterPost: REFUSAL });
    yield* h.answers.answer(ID, "blue");
    expect((yield* h.outcome)?.status).toBe("failed");
    yield* h.listAgain;
    yield* h.answers.answer(ID, "red");
    expect(yield* h.outcome).toBeNull();
    expect(h.sent()).toEqual([
      [ASKER, BLUE_TEXT],
      [ASKER, RED_TEXT],
    ]);
    expect(yield* h.recorded).toEqual([
      answerCall(h, "blue", ASKER, "u-1"),
      answerCall(h, "red", ASKER, "u-2"),
    ]);
  }),
);

it.effect("posts again when the person goes back to an option after another answer", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    for (const key of ["blue", "red", "blue"]) {
      yield* h.answers.answer(ID, key);
      expect(yield* h.outcome).toBeNull();
    }
    expect(h.sent()).toEqual([
      [ASKER, BLUE_TEXT],
      [ASKER, RED_TEXT],
      [ASKER, BLUE_TEXT],
    ]);
    expect(yield* h.recorded).toEqual([
      answerCall(h, "blue", ASKER, "u-1"),
      answerCall(h, "red", ASKER, "u-2"),
      answerCall(h, "blue", ASKER, "u-3"),
    ]);
  }),
);

it.effect("posts again when not needed was posted after the option before a restart", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      transcript: userLine("u-before", BLUE_TEXT) + userLine("u-other", NOT_NEEDED_TEXT),
    });
    yield* h.answers.answer(ID, "blue");
    expect(yield* h.outcome).toBeNull();
    expect(h.sent()).toEqual([[ASKER, BLUE_TEXT]]);
    expect(yield* h.recorded).toEqual([answerCall(h, "blue", ASKER, "u-1")]);
  }),
);

it.effect("quotes an answer posted before a restart instead of posting it again", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      transcript:
        userLine("u-other", RED_TEXT) +
        userLine("u-before", BLUE_TEXT) +
        userLine("u-other-question", `${RED_TEXT}0`),
    });
    yield* h.answers.answer(ID, "blue");
    expect(yield* h.outcome).toBeNull();
    expect(h.sends).toEqual([]);
    expect(yield* h.recorded).toEqual([answerCall(h, "blue", ASKER, "u-before")]);
  }),
);

const closedAs = (record: Record<string, unknown>) =>
  JSON.stringify(question({ state: "closed", ...record }));
const correction = (line: string) =>
  `Which colour should the sample kite be?\nCorrection: "Sky blue" was not recorded. ${line}\nQuestion ${ID}`;

it.effect.each([
  {
    name: "answered with another choice",
    code: "question_closed",
    shown: closedAs({ outcome: "answered", choice: "red" }),
    text: correction("The question was already answered: Red"),
  },
  {
    name: "marked not needed",
    code: "decision_closed",
    shown: closedAs({ outcome: "not-needed" }),
    text: correction("The question was already closed."),
  },
  {
    name: "no longer known",
    code: "question_not_found",
    shown: "",
    text: correction("The question was already closed."),
  },
])("corrects a posted answer when the question was already $name", ({ code, shown, text }) =>
  Effect.gen(function* () {
    const h = yield* harness({
      threads: { [ASKER]: { engine: "codex" }, [CHIEF]: {} },
      chief: CHIEF,
      afterPost: { err: `dp: it is gone\nERROR_CODE=${code}\n`, code: 2 },
    });
    yield* h.scriptVerb("show", shown);
    yield* h.answers.answer(ID, "blue");
    expect(yield* h.outcome).toBeNull();
    expect(yield* h.answers.progress).toEqual(new Map());
    expect(h.sent()).toEqual([
      [CHIEF, BLUE_TEXT],
      [CHIEF, text],
    ]);
    // Not the person's words, so no one may take them for an answer.
    expect(h.sends[1]).toMatchObject({ createdBy: "system", creationSource: "server" });
    expect(yield* h.recorded).toEqual([
      answerCall(h, "blue", CHIEF, "u-1"),
      `question\tshow\t${ID}\t--json`,
    ]);
  }),
);

it.effect("passes the answer on when the question already closed with the same choice", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      threads: { [ASKER]: { engine: "codex" }, [CHIEF]: {} },
      chief: CHIEF,
      afterPost: { err: "dp: it is gone\nERROR_CODE=question_closed\n", code: 2 },
    });
    yield* h.scriptVerb("show", closedAs({ outcome: "answered", choice: "blue" }));
    yield* h.answers.answer(ID, "blue");
    expect(yield* h.outcome).toBeNull();
    expect(h.sent()).toEqual([
      [CHIEF, BLUE_TEXT],
      [ASKER, BLUE_TEXT],
    ]);
  }),
);

it.effect("reports not-recorded when the message is not in the transcript after 15 minutes", () =>
  Effect.gen(function* () {
    const h = yield* harness({ writesTranscript: false });
    yield* h.answers.answer(ID, "blue");
    expect(yield* Queue.take(h.watched)).toBe(h.transcriptOf(ASKER));
    yield* TestClock.adjust("14 minutes");
    expect((yield* h.answers.progress).get(ID)?.status).toBe("recording");
    yield* TestClock.adjust("1 minute");
    expect(yield* h.outcome).toEqual({
      status: "failed",
      label: "Sky blue",
      detail: "The answer was posted, but it did not appear in the chat's transcript.",
      reason: "not-recorded",
    });
    expect(yield* h.recorded).toEqual([]);
  }),
);

/** Posts an answer whose message never shows up within the limit. */
const answerUnseen = Effect.fnUntraced(function* (h: Harness, key: string) {
  yield* h.answers.answer(ID, key);
  yield* Queue.take(h.watched);
  yield* TestClock.adjust("15 minutes");
  expect((yield* h.outcome)?.reason).toBe("not-recorded");
});

it.effect("waits for the queued message on a retry instead of posting it twice", () =>
  Effect.gen(function* () {
    const h = yield* harness({ writesTranscript: false, run: { status: "queued" } });
    yield* answerUnseen(h, "blue");
    yield* h.answers.answer(ID, "blue");
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(h.transcriptOf(ASKER), userLine("u-late", BLUE_TEXT), { flag: "a" });
    expect(yield* h.outcome).toBeNull();
    expect(h.sent()).toEqual([[ASKER, BLUE_TEXT]]);
    expect(yield* h.recorded).toEqual([answerCall(h, "blue", ASKER, "u-late")]);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

it.effect.each([
  {
    name: "another choice",
    choice: "red",
    corrections: [[ASKER, correction("The question was already answered: Red")]],
  },
  { name: "the same choice", choice: "blue", corrections: [] },
])("checks an unseen answer on a retry when the question closed with $name", (closed) =>
  Effect.gen(function* () {
    const h = yield* harness({ writesTranscript: false });
    yield* answerUnseen(h, "blue");
    yield* h.script("[]");
    yield* h.scriptVerb("show", closedAs({ outcome: "answered", choice: closed.choice }));
    expect(yield* reasonOf(h.answers.answer(ID, "blue"))).toBe("closed");
    // A second retry must not correct it again.
    expect(yield* reasonOf(h.answers.answer(ID, "blue"))).toBe("closed");
    expect(h.sent()).toEqual([[ASKER, BLUE_TEXT], ...closed.corrections]);
  }),
);

it.effect("posts again on a retry when the queued message was withdrawn", () =>
  Effect.gen(function* () {
    const run: Options["run"] = { status: "queued" };
    const h = yield* harness({ writesTranscript: false, run });
    yield* answerUnseen(h, "blue");
    run.status = "cancelled";
    yield* answerUnseen(h, "blue");
    expect(h.sent()).toEqual([
      [ASKER, BLUE_TEXT],
      [ASKER, BLUE_TEXT],
    ]);
  }),
);

it.effect("posts again when the person goes back to an option while another is still queued", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      transcript: userLine("u-before", BLUE_TEXT),
      writesTranscript: false,
      run: { status: "queued" },
    });
    yield* answerUnseen(h, "red");
    yield* h.answers.answer(ID, "blue");
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(
      h.transcriptOf(ASKER),
      userLine("u-red", RED_TEXT) + userLine("u-blue", BLUE_TEXT),
      { flag: "a" },
    );
    expect(yield* h.outcome).toBeNull();
    expect(h.sent()).toEqual([
      [ASKER, RED_TEXT],
      [ASKER, BLUE_TEXT],
    ]);
    expect(yield* h.recorded).toEqual([answerCall(h, "blue", ASKER, "u-blue")]);
  }).pipe(Effect.provide(NodeFileSystem.layer)),
);

it.effect("fails when the message cannot be posted, with nothing left in progress", () =>
  Effect.gen(function* () {
    const h = yield* harness({ refuseSendTo: ASKER });
    expect(yield* reasonOf(h.answers.answer(ID, "blue"))).toBe("failed");
    expect(yield* h.answers.progress).toEqual(new Map());
    expect(yield* h.recorded).toEqual([]);
  }),
);

it.effect.each([
  { name: "a closed question", listed: "[]", err: "", code: 0, reason: "closed" },
  {
    name: "the coordinator's question",
    listed: JSON.stringify([question({ for: "coordinator" })]),
    err: "",
    code: 0,
    reason: "not-found",
  },
  {
    name: "a missing option",
    listed: JSON.stringify([question({ options: [{ key: "red", label: "Red" }] })]),
    err: "",
    code: 0,
    reason: "not-found",
  },
  { name: "a dp that cannot list", listed: "", err: "dp: broken\n", code: 1, reason: "failed" },
  {
    name: "a dp without questions",
    listed: "",
    err: "dp: what?\nERROR_CODE=unknown_command\n",
    code: 2,
    reason: "dp-too-old",
  },
])("refuses $name with $reason and posts nothing", ({ listed, err, code, reason }) =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* h.script(listed, err, code);
    expect(yield* reasonOf(h.answers.answer(ID, "blue"))).toBe(reason);
    expect(h.sends).toEqual([]);
    expect(yield* h.recorded).toEqual([]);
  }),
);

it.effect("fails with dp-missing when dp is not installed", () =>
  Effect.gen(function* () {
    const h = yield* harness({ dpInstalled: false });
    expect(yield* reasonOf(h.answers.answer(ID, "blue"))).toBe("dp-missing");
    expect(yield* reasonOf(h.answers.notNeeded(ID))).toBe("dp-missing");
    expect(yield* reasonOf(h.answers.undo(ID))).toBe("dp-missing");
    expect(h.sends).toEqual([]);
  }),
);

it.effect("shows a recording that dp broke off as failed, not as refused", () =>
  Effect.gen(function* () {
    const h = yield* harness({ afterPost: { err: "dp: disk is full\n", code: 1 } });
    yield* h.answers.notNeeded(ID);
    expect(yield* h.outcome).toEqual({
      status: "failed",
      label: null,
      detail: "dp: disk is full",
      reason: "failed",
    });
  }),
);

it.effect("undoes an answer through dp", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* h.answers.undo(ID);
    expect(yield* h.recorded).toEqual([`question\tundo\t${ID}`]);
    expect(h.sends).toEqual([]);
  }),
);

it.effect.each([
  ["question_undo_too_late", "too-late"],
  ["question_closed", "closed"],
  ["question_not_found", "not-found"],
  ["question_not_needed", "refused"],
] as const)("fails an undo that dp refuses with %s", ([code, reason]) =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* h.script("", `dp: tell the thread yourself\nERROR_CODE=${code}\n`, 2);
    const error = yield* Effect.flip(h.answers.undo(ID));
    expect([error.reason, error.detail]).toEqual([reason, "dp: tell the thread yourself"]);
  }),
);

it.effect("decides a coordinator card as the person and posts nothing", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    yield* h.answers.answer("call:call_7", "blue");
    yield* h.answers.notNeeded("call:call_7");
    yield* h.answers.undo("call:call_7");
    expect(h.decisions).toEqual([
      [{ kind: "person" }, "call_7", { action: "approve", option: "blue" }],
      [{ kind: "person" }, "call_7", { action: "not-now" }],
      [{ kind: "person" }, "call_7", { action: "undo" }],
    ]);
    expect(h.sends).toEqual([]);
  }),
);

it.effect("reports what a coordinator card refuses", () =>
  Effect.gen(function* () {
    const transition = yield* harness({
      decide: () =>
        Effect.fail(new CoordinatorError({ reason: "call_transition_refused", detail: "no" })),
    });
    expect(yield* reasonOf(transition.answers.undo("call:call_7"))).toBe("too-late");
    expect(yield* reasonOf(transition.answers.answer("call:call_7", "blue"))).toBe("refused");
    const missing = yield* harness({
      decide: () => Effect.fail(new CoordinatorError({ reason: "not_found", detail: "no call" })),
    });
    expect(yield* reasonOf(missing.answers.notNeeded("call:call_7"))).toBe("not-found");
  }),
);

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

it.effect("answers a decision no chat holds in the folder dispatch registered, and no other", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const folder = path.join(h.root, "shed");
    const live = path.join(h.root, "initiatives", ".live");
    const records = path.join(folder, ".claude", "work", "decisions");
    yield* fs.makeDirectory(live, { recursive: true });
    yield* fs.makeDirectory(records, { recursive: true });
    yield* fs.writeFileString(
      path.join(live, "garden.json"),
      encode({
        slug: "garden",
        closed: false,
        totalWave: 1,
        totalRunning: 0,
        totalSettled: 0,
        totalCostUsd: 0,
        started: "2027-01-30T09:00:00Z",
        touched: "2027-01-30T09:00:00Z",
        liveUntil: "2027-01-30T09:00:00Z",
        repos: [{ root: folder, worktrees: [] }],
      }),
    );
    yield* fs.writeFileString(
      path.join(records, "seed-budget.json"),
      encode({
        schema: "decision/1",
        id: "seed-budget",
        kind: "person-step",
        part: "beds",
        wave: 1,
        phase: "p1",
        question: "Which sample seeds?",
        options: [{ key: "blue", label: "Blue", command: "" }],
        default: "",
        defaultReason: "",
        raisedAt: "2027-01-30T09:00:00Z",
        applyAfter: "0001-01-01T00:00:00Z",
        state: "open",
        choice: "",
        chosenBy: "",
        resolvedAt: "",
        needsPerson: true,
        initiative: "garden",
      }),
    );

    expect(
      yield* reasonOf(h.answers.answer(`decision:${h.root}/elsewhere#seed-budget`, "blue")),
    ).toBe("closed");
    yield* h.answers.answer(`decision:${folder}#seed-budget`, "blue");
    expect(yield* h.recorded).toEqual([OPERATOR_CALL.replace("/srv/sample/garden", folder)]);
  }).pipe(Effect.provide(NodeServices.layer)),
);
