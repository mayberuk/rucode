import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";

import * as ProcessRunner from "../processRunner.ts";
import {
  answerByButton,
  answerLatest,
  answerQuestion,
  type DpQuestion,
  listQuestions,
  markNotNeeded,
  QuestionCommandError,
  showQuestion,
  undoAnswer,
} from "./dpQuestions.ts";

const FAKE_DP = `${import.meta.dirname}/fixtures/fake-dp-question.sh`;
const LIST = `${import.meta.dirname}/fixtures/question-list.json`;

const services = Layer.provideMerge(ProcessRunner.layer, NodeServices.layer);

const TURN = { transcriptPath: "/srv/sample/session.jsonl", uuid: "uuid-1" };
const QUOTE = "/srv/sample/session.jsonl:uuid-1";
const ID = "0123456789ab-1";

const ANSWERS = [
  { key: "go", label: "Go" },
  { key: "stop", label: "Stop" },
];

const bare: DpQuestion = {
  id: "",
  question: "",
  for: "person",
  initiative: null,
  part: null,
  decision: null,
  why: null,
  open: null,
  later: false,
  waitsFor: null,
  fallback: null,
  options: [],
  protected: null,
  guarded: false,
  estimateUsd: null,
  places: [],
  askedBy: null,
  earlier: null,
  changed: null,
  wouldPick: null,
  raisedAt: "",
  passedAt: null,
  endsAt: null,
  parkedAt: null,
  pending: null,
};

const SAMPLE: ReadonlyArray<DpQuestion> = [
  {
    ...bare,
    id: "a1a1a1a1a1a1-1",
    question: "Which colour should the sample kite be?",
    options: [
      { key: "red", label: "Red" },
      { key: "blue", label: "Blue" },
    ],
    askedBy: { thread: "thread-kite", engine: "claude" },
    wouldPick: "blue",
    places: ["thread-kite", "thread-string"],
    raisedAt: "2026-03-09T12:00:00.123456789Z",
    endsAt: "2026-03-10T12:00:00Z",
  },
  {
    ...bare,
    id: "b2b2b2b2b2b2-2",
    initiative: "paper-garden",
    decision: { dir: "/srv/sample/paper-garden", id: "seed-budget" },
    question: "Buy the larger box of paper seeds?",
    options: [
      { key: "yes", label: "Buy it" },
      { key: "no", label: "Do not buy" },
    ],
    protected: "spending",
    guarded: true,
    estimateUsd: 12.5,
    places: ["thread-garden"],
    raisedAt: "2026-03-08T12:00:00Z",
  },
  {
    ...bare,
    id: "c3c3c3c3c3c3-3",
    question: "Keep the lighthouse on the map?",
    changed: "The map now has a second page.",
    earlier: {
      quote: "I like the lighthouse.",
      link: { threadId: "thread-map", messageId: "message-7" },
      at: "2026-03-01T09:00:00Z",
    },
    places: ["thread-map"],
    raisedAt: "2026-03-07T12:00:00Z",
  },
  {
    ...bare,
    id: "d4d4d4d4d4d4-4",
    question: "Name the sample boat Pebble?",
    pending: {
      choice: "yes",
      by: '{"actor":"person"}',
      until: "2026-03-06T12:01:00Z",
      claimedAt: "2026-03-06T12:01:01Z",
    },
    places: ["thread-boat"],
    raisedAt: "2026-03-06T12:00:00Z",
  },
  {
    ...bare,
    id: "f6f6f6f6f6f6-6",
    question: "Should the helper retry the sample upload?",
    for: "coordinator",
    places: ["thread-upload"],
    raisedAt: "2026-03-05T12:00:00Z",
  },
  {
    ...bare,
    id: "070707070707-7",
    question: "Which of us draws the clouds?",
    for: "agent",
    places: ["thread-clouds"],
    raisedAt: "2026-03-04T12:00:00Z",
  },
  {
    ...bare,
    id: "080808080808-8",
    question: "Does the toy train need a bell?",
    raisedAt: "2026-03-03T12:00:00Z",
  },
  {
    ...bare,
    id: "e5e5e5e5e5e5-5",
    question: "Plant the imaginary hedge this week?",
    places: ["thread-hedge"],
    raisedAt: "2026-03-02T12:00:00Z",
    endsAt: "2026-03-03T12:00:00Z",
    parkedAt: "2026-03-03T12:00:00Z",
  },
];

/** A scratch home with the stand-in as the only dp it can find. */
const fakeDp = Effect.fnUntraced(function* (options: { readonly installed?: boolean } = {}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dp-question-" });
  const bin = path.join(root, "bin");
  yield* fs.makeDirectory(bin);
  if (options.installed !== false) yield* fs.symlink(FAKE_DP, path.join(bin, "dp"));
  const log = path.join(root, "calls.log");
  return {
    script: Effect.fnUntraced(function* (out: string, err = "", code = 0) {
      yield* fs.writeFileString(path.join(root, "out"), out);
      yield* fs.writeFileString(path.join(root, "err"), err);
      yield* fs.writeFileString(path.join(root, "code"), `${code}\n`);
    }),
    calls: Effect.gen(function* () {
      if (!(yield* fs.exists(log))) return [];
      return (yield* fs.readFileString(log)).trimEnd().split("\n");
    }),
    run: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(HostProcess.HomeDirectory, root),
        Effect.provideService(HostProcess.Environment, {
          PATH: `${bin}:/usr/bin:/bin`,
          FAKE_DP_DIR: root,
        }),
      ),
  };
});

const capturingLogs = <A, E, R>(logs: Array<unknown>, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provide(
      Logger.layer([Logger.make(({ message }) => void logs.push(message))], {
        mergeWithExisting: false,
      }),
    ),
  );

it.layer(services)("listQuestions", (it) => {
  it.effect("asks for every open record and returns those that decode, in dp's order", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dp = yield* fakeDp();
      yield* dp.script(yield* fs.readFileString(LIST));
      const logs: Array<unknown> = [];
      const read = yield* dp.run(capturingLogs(logs, listQuestions));
      expect(read).toEqual({
        kind: "ok",
        value: SAMPLE,
        skipped: [{ id: "eeeeeeeeeeee-9", after: 3 }],
      });
      expect(yield* dp.calls).toEqual(["question\tlist\t--all\t--json"]);
      expect(logs).toEqual([
        ["skipped a question dp listed that this server cannot read", { id: "eeeeeeeeeeee-9" }],
      ]);
    }),
  );

  it.effect.each([
    { record: { personOnly: true }, expected: { guarded: true } },
    { record: { needsPerson: true }, expected: { guarded: true } },
    { record: { protected: "", personOnly: false }, expected: { protected: "", guarded: false } },
    {
      record: { passedAt: "2026-03-09T13:00:00Z" },
      expected: { passedAt: "2026-03-09T13:00:00Z" },
    },
    {
      record: { why: "W", open: { url: "https://kite.test" }, later: true, waitsFor: "part 2" },
      expected: {
        why: "W",
        open: { url: "https://kite.test", label: null },
        later: true,
        waitsFor: "part 2",
      },
    },
    {
      record: { options: ANSWERS, wouldPick: "go", atEnd: "default", endsAt: "e" },
      expected: {
        options: ANSWERS,
        wouldPick: "go",
        endsAt: "e",
        fallback: { key: "go", at: "e" },
      },
    },
    {
      record: { options: ANSWERS, wouldPick: "go", atEnd: "park", endsAt: "e", defaultAt: "d" },
      expected: {
        options: ANSWERS,
        wouldPick: "go",
        endsAt: "e",
        fallback: { key: "go", at: "d" },
      },
    },
    {
      record: { options: ANSWERS, wouldPick: "go", atEnd: "park", endsAt: "e" },
      expected: { options: ANSWERS, wouldPick: "go", endsAt: "e", fallback: null },
    },
    {
      record: {
        options: ANSWERS,
        wouldPick: "go",
        atEnd: "default",
        endsAt: "e",
        protected: "spending",
      },
      expected: {
        options: ANSWERS,
        wouldPick: "go",
        endsAt: "e",
        protected: "spending",
        guarded: true,
        fallback: { key: "stop", at: "e" },
      },
    },
  ])("reads $record", ({ record, expected }) =>
    Effect.gen(function* () {
      const dp = yield* fakeDp();
      const listed = { id: ID, question: "Q?", for: "person", raisedAt: "r", ...record };
      yield* dp.script(JSON.stringify([listed]));
      expect(yield* dp.run(listQuestions)).toMatchObject({
        value: [{ ...bare, id: ID, question: "Q?", raisedAt: "r", ...expected }],
      });
    }),
  );

  it.effect("skips an entry that has no id to name", () =>
    Effect.gen(function* () {
      const dp = yield* fakeDp();
      yield* dp.script(
        `[null,"text",{"id":7},{"id":"${ID}","question":"Q?","for":"person","raisedAt":"r"}]`,
      );
      const logs: Array<unknown> = [];
      const read = yield* dp.run(capturingLogs(logs, listQuestions));
      expect(read).toEqual({
        kind: "ok",
        value: [{ ...bare, id: ID, question: "Q?", raisedAt: "r" }],
        skipped: [
          { id: null, after: 0 },
          { id: null, after: 0 },
          { id: null, after: 0 },
        ],
      });
      const skipped = ["skipped a question dp listed that this server cannot read", { id: null }];
      expect(logs).toEqual([skipped, skipped, skipped]);
    }),
  );

  it.effect.each([
    ["no slash", "thread-map"],
    ["two slashes", "thread-map/message/7"],
    ["no thread id", "/message-7"],
    ["no message id", "thread-map/"],
    ["nothing", ""],
  ] as const)("keeps the quote and drops a link with %s", ([, link]) =>
    Effect.gen(function* () {
      const dp = yield* fakeDp();
      yield* dp.script(
        `[{"id":"${ID}","question":"Q?","for":"person","raisedAt":"r","earlier":{"quote":"said","link":"${link}","at":"a"}}]`,
      );
      expect(yield* dp.run(listQuestions)).toEqual({
        kind: "ok",
        value: [
          {
            ...bare,
            id: ID,
            question: "Q?",
            raisedAt: "r",
            earlier: { quote: "said", link: null, at: "a" },
          },
        ],
        skipped: [],
      });
    }),
  );

  it.effect.each([
    ["a wrapped reply", '{"v":1,"type":"question-list","questions":[]}'],
    ["null", "null"],
    ["text", "0 waiting for you\n"],
    ["nothing", ""],
  ] as const)("reports %s instead of a list as incompatible", ([, stdout]) =>
    Effect.gen(function* () {
      const dp = yield* fakeDp();
      yield* dp.script(stdout);
      expect(yield* dp.run(listQuestions)).toEqual({
        kind: "incompatible",
        detail: "dp did not print a list of questions.",
      });
    }),
  );

  it.effect.each(["unknown_command", "unknown_verb"])("reports %s as incompatible", (code) =>
    Effect.gen(function* () {
      const dp = yield* fakeDp();
      yield* dp.script("", `dp: no such thing\nERROR_CODE=${code}\n`, 2);
      expect(yield* dp.run(listQuestions)).toEqual({
        kind: "incompatible",
        detail: "dp: no such thing",
      });
    }),
  );

  it.effect.each(["arg_error", "question_unreadable"])("reports %s as a refusal", (code) =>
    Effect.gen(function* () {
      const dp = yield* fakeDp();
      yield* dp.script("", `dp: refused\nERROR_CODE=${code}\n`, 2);
      expect(yield* dp.run(listQuestions)).toEqual({
        kind: "failed",
        detail: "dp: refused",
        code,
        exitCode: 2,
      });
    }),
  );

  it.effect("reports a dp that is not installed as missing", () =>
    Effect.gen(function* () {
      const dp = yield* fakeDp({ installed: false });
      expect(yield* dp.run(listQuestions)).toEqual({ kind: "missing" });
    }),
  );
});

const QUESTION = { ...bare, id: ID };
const DECIDED = { ...QUESTION, decision: { dir: "/srv/sample/garden", id: "seed-budget" } };

const COMMANDS = [
  {
    name: "an answer",
    command: answerQuestion(QUESTION, "blue", TURN),
    args: ["question", "answer", ID, "blue", "--actor", "person", "--from-turn", QUOTE],
  },
  {
    name: "a button press on a decision",
    command: answerByButton(DECIDED, "blue"),
    args: [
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
    ],
  },
  {
    name: "a typed answer to the latest question",
    command: answerLatest("yes", TURN),
    args: ["question", "answer", "--latest", "yes", "--actor", "person", "--from-turn", QUOTE],
  },
  {
    name: "not needed",
    command: markNotNeeded(ID, TURN),
    args: ["question", "not-needed", ID, "--actor", "person", "--from-turn", QUOTE],
  },
  { name: "undo", command: undoAnswer(ID), args: ["question", "undo", ID] },
];

it.layer(services)("question commands", (it) => {
  it.effect.each(COMMANDS)("runs dp for $name", ({ command, args }) =>
    Effect.gen(function* () {
      const dp = yield* fakeDp();
      yield* dp.script("done\n");
      yield* dp.run(command);
      expect(yield* dp.calls).toEqual([args.join("\t")]);
    }),
  );

  it.effect("passes option text to dp as one argument, not through a shell", () =>
    Effect.gen(function* () {
      const dp = yield* fakeDp();
      yield* dp.script("");
      yield* dp.run(answerQuestion(QUESTION, "a b; $(false)", TURN));
      expect(yield* dp.calls).toEqual([
        `question\tanswer\t${ID}\ta b; $(false)\t--actor\tperson\t--from-turn\t${QUOTE}`,
      ]);
    }),
  );

  it.effect.each([
    ["blue", "blue"],
    ["a b's", "'a b'\\''s'"],
  ] as const)(
    "claims no operator without a decision, and names the command for %j",
    ([key, word]) =>
      Effect.gen(function* () {
        const dp = yield* fakeDp();
        yield* dp.script("done\n");
        const error = yield* dp.run(Effect.flip(answerByButton(QUESTION, key)));
        expect([error.code, error.detail]).toEqual([
          "actor_unbound",
          `--actor person refused: stdin is not a terminal. To answer it, run this in a terminal: dp question answer ${ID} ${word}`,
        ]);
        expect(yield* dp.calls).toEqual([`question\tanswer\t${ID}\t${key}\t--actor\tperson`]);
      }),
  );

  it.effect("reads how a question closed", () =>
    Effect.gen(function* () {
      const dp = yield* fakeDp();
      const closed = { ...bare, id: ID, state: "closed", outcome: "answered" };
      yield* dp.script(JSON.stringify({ ...closed, choice: "red", turn: "u-1" }));
      expect(yield* dp.run(showQuestion(ID))).toEqual({
        ...bare,
        id: ID,
        isOpen: false,
        outcome: "answered",
        choice: "red",
        turn: "u-1",
      });
      expect(yield* dp.calls).toEqual([`question\tshow\t${ID}\t--json`]);
      yield* dp.script("no such thing");
      expect((yield* dp.run(Effect.flip(showQuestion(ID)))).detail).toBe(
        "dp did not print a question.",
      );
    }),
  );

  it.effect("returns dp's confirmation of a typed answer", () =>
    Effect.gen(function* () {
      const dp = yield* fakeDp();
      const line = `Answered Yes to: Name the boat? Undo within 60 s: dp question undo ${ID}`;
      yield* dp.script(`${line}\n`);
      expect(yield* dp.run(answerLatest("yes", TURN))).toBe(line);
    }),
  );

  it.effect.each(COMMANDS)("fails with dp's code and first line for $name", ({ command }) =>
    Effect.gen(function* () {
      const dp = yield* fakeDp();
      yield* dp.script(
        "",
        "dp: that question is closed\nsecond line\nERROR_CODE=question_closed\n",
        2,
      );
      const error = yield* dp.run(Effect.flip(command));
      expect(error).toBeInstanceOf(QuestionCommandError);
      expect([error.code, error.detail]).toEqual([
        "question_closed",
        "dp: that question is closed",
      ]);
    }),
  );

  it.effect.each(COMMANDS)("fails when dp is not installed for $name", ({ command }) =>
    Effect.gen(function* () {
      const dp = yield* fakeDp({ installed: false });
      const error = yield* dp.run(Effect.flip(command));
      expect([error.code, error.detail]).toEqual([null, "dp is not installed."]);
    }),
  );

  it.effect.each([
    "",
    "0123456789ab",
    "0123456789a-1",
    "0123456789abc-1",
    "0123456789ag-1",
    "0123456789ab-",
    "0123456789ab-1234567890123",
    "0123456789ab-x",
    "0123456789ab_1",
    " 0123456789ab-1",
    "0123456789ab-1\n",
    "--latest",
  ])("refuses the id %j without running dp", (id) =>
    Effect.gen(function* () {
      const dp = yield* fakeDp();
      yield* dp.script("done\n");
      for (const command of [
        answerQuestion({ ...QUESTION, id }, "blue", TURN),
        answerByButton({ ...QUESTION, id }, "blue"),
        answerByButton({ ...DECIDED, id }, "blue"),
        showQuestion(id),
        markNotNeeded(id, TURN),
        undoAnswer(id),
      ]) {
        const error = yield* dp.run(Effect.flip(command));
        expect([error.code, error.detail]).toEqual([null, "That is not a question id."]);
      }
      expect(yield* dp.calls).toEqual([]);
    }),
  );

  it.effect("accepts an id with twelve digits after the hyphen", () =>
    Effect.gen(function* () {
      const dp = yield* fakeDp();
      yield* dp.script("done\n");
      yield* dp.run(undoAnswer("abcdefabcdef-123456789012"));
      expect(yield* dp.calls).toEqual(["question\tundo\tabcdefabcdef-123456789012"]);
    }),
  );
});

it.layer(services)("time limits", (it) => {
  it.effect("gives the list 15 seconds and every command 30", () =>
    Effect.gen(function* () {
      const dp = yield* fakeDp();
      yield* dp.script("[]");
      const runner = yield* ProcessRunner.ProcessRunner;
      const limits: Array<number> = [];
      const recording = Effect.provideService(ProcessRunner.ProcessRunner, {
        run: (input) => {
          limits.push(Duration.toSeconds(Duration.fromInputUnsafe(input.timeout!)));
          return runner.run(input);
        },
      });
      yield* dp.run(listQuestions.pipe(recording));
      for (const { command } of COMMANDS) yield* dp.run(command.pipe(recording));
      expect(limits).toEqual([15, 30, 30, 30, 30, 30]);
    }),
  );
});
