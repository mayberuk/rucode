import { RunId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  answeredCount,
  buildAnswersBlock,
  editHeldOption,
  latestConfirmMessageId,
  nextUnansweredQuestion,
  parseConfirmSection,
  parseSentAnswers,
  questionsEndedElsewhere,
  questionsStillWait,
  setHeldNote,
  setHeldText,
  splitInlineCode,
  toggleConfirmAnswer,
  toggleHeldPick,
  type ConfirmAnswers,
  type ConfirmQuestion,
  type HeldAnswers,
  type SentAnswerLine,
} from "./confirmBlock.logic";
import { useHeldAnswersStore } from "./heldAnswersStore";

const YES_NO = [
  { label: "Yes", reply: "yes", suggested: false },
  { label: "No", reply: "no", suggested: false },
] as const;

function option(label: string, suggested = false) {
  return { label, reply: label, suggested };
}

function question(
  overrides: Partial<ConfirmQuestion> & Pick<ConfirmQuestion, "number">,
): ConfirmQuestion {
  return {
    group: "needs-your-call",
    groupLabel: "Needs your call",
    text: "Which one?",
    kind: "choice",
    multiple: false,
    options: [option("A"), option("B"), option("C")],
    ...overrides,
  };
}

function answers(entries: ReadonlyArray<readonly [number, ReadonlyArray<number>]>): ConfirmAnswers {
  return new Map(entries);
}

const confirm = question({ number: 1, kind: "yes-no", options: YES_NO });
const checks = question({
  number: 3,
  multiple: true,
  options: [option("Typecheck"), option("Unit tests"), option("Lint; autofix")],
});
const open = question({ number: 4, kind: "open", options: [] });
const environment = question({
  number: 2,
  options: [{ label: "Staging", reply: "stage", suggested: true }, option("Production")],
});
const manyQuestions =
  parseConfirmSection(
    Array.from(
      { length: 12 },
      (_, index) => `**Needs your call — ${index + 1}. Which one?**\n- A\n- B`,
    ).join("\n"),
  )?.questions ?? [];
const manyAnswers = Object.fromEntries(
  manyQuestions.map(({ number }) => [number, { picks: [0], edits: {} }]),
);

const answerBlocks: ReadonlyArray<{
  name: string;
  questions: ReadonlyArray<ConfirmQuestion>;
  held: HeldAnswers;
  block: string;
  lines: ReadonlyArray<SentAnswerLine>;
}> = [
  {
    name: "lowercase yes",
    questions: [confirm],
    held: { 1: { picks: [0], edits: {} } },
    block: "1. yes",
    lines: [{ number: 1, picks: [{ text: "yes", edited: false }] }],
  },
  {
    name: "lowercase no",
    questions: [confirm],
    held: { 1: { picks: [1], edits: {} } },
    block: "1. no",
    lines: [{ number: 1, picks: [{ text: "no", edited: false }] }],
  },
  {
    name: "choice uses the visible label",
    questions: [environment],
    held: { 2: { picks: [0], edits: {} } },
    block: "2. Staging",
    lines: [{ number: 2, picks: [{ text: "Staging", edited: false }] }],
  },
  {
    name: "all answer types in question order with a gap",
    questions: [confirm, environment, checks, open, question({ number: 5, kind: "open" })],
    held: {
      5: { picks: [], edits: {}, text: ' Ask "Platform" first. ' },
      4: { picks: [], edits: {}, text: "  " },
      3: { picks: [2, 0, 1], edits: { 1: "Integration tests" }, note: "Dry run only.\nNo writes." },
      2: { picks: [0], edits: { 0: "Staging ,;:—- after 5" } },
      1: { picks: [0], edits: {} },
    },
    block:
      "1. yes\n2. Staging ,;:—- after 5 (edited: 'after 5')\n" +
      "3. Typecheck; Integration tests (edited from 'Unit tests'); Lint; autofix\n" +
      '   note: Dry run only. No writes.\n4. (no answer)\n5. "Ask "Platform" first."',
    lines: [
      { number: 1, picks: [{ text: "yes", edited: false }] },
      { number: 2, picks: [{ text: "Staging ,;:—- after 5", edited: true }] },
      {
        number: 3,
        picks: [
          { text: "Typecheck", edited: false },
          { text: "Integration tests", edited: true },
          { text: "Lint; autofix", edited: false },
        ],
        note: "Dry run only. No writes.",
      },
      { number: 4, picks: [] },
      { number: 5, picks: [{ text: 'Ask "Platform" first.', edited: false }] },
    ],
  },
  {
    name: "plain picks with the separator inside an option",
    questions: [checks],
    held: { 3: { picks: [2, 0], edits: {} } },
    block: "3. Typecheck; Lint; autofix",
    lines: [
      {
        number: 3,
        picks: [
          { text: "Typecheck", edited: false },
          { text: "Lint; autofix", edited: false },
        ],
      },
    ],
  },
  {
    name: "a note alone includes the unanswered line",
    questions: [confirm],
    held: { 1: { picks: [], edits: {}, note: "Ask me later." } },
    block: "1. (no answer)\n   note: Ask me later.",
    lines: [{ number: 1, picks: [], note: "Ask me later." }],
  },
  {
    name: "an unpicked edit includes the unanswered line",
    questions: [environment],
    held: { 2: { picks: [], edits: { 0: "Canary" } } },
    block: "2. (no answer)",
    lines: [{ number: 2, picks: [] }],
  },
  {
    name: "an open answer alone includes the block",
    questions: [open],
    held: { 4: { picks: [], edits: {}, text: "Ask Platform." } },
    block: '4. "Ask Platform."',
    lines: [{ number: 4, picks: [{ text: "Ask Platform.", edited: false }] }],
  },
  {
    name: "nothing held",
    questions: [confirm, environment, open],
    held: {},
    block: "",
    lines: [],
  },
  {
    name: "empty and whitespace-only fields",
    questions: [environment, open],
    held: {
      2: { picks: [], edits: { 0: "" }, note: "\t  " },
      4: { picks: [], edits: {}, text: " " },
    },
    block: "",
    lines: [],
  },
  {
    name: "out-of-range picks and edits",
    questions: [confirm],
    held: { 1: { picks: [-1, 2], edits: { 2: "Unknown" } } },
    block: "",
    lines: [],
  },
  {
    name: "no question belongs to the held answer",
    questions: [],
    held: { 1: { picks: [0], edits: {}, note: "Old note" } },
    block: "",
    lines: [],
  },
  {
    name: "twelve answers including the tenth through twelfth",
    questions: manyQuestions,
    held: manyAnswers,
    block: "1. A\n2. A\n3. A\n4. A\n5. A\n6. A\n7. A\n8. A\n9. A\n10. A\n11. A\n12. A",
    lines: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map((number) => ({
      number,
      picks: [{ text: "A", edited: false }],
    })),
  },
];

describe("buildAnswersBlock", () => {
  it.each(answerBlocks)("$name", ({ questions, held, block }) => {
    expect(buildAnswersBlock(questions, held)).toBe(block);
  });
});

describe("parseSentAnswers", () => {
  it.each([
    ...answerBlocks.map(({ name, questions, block, lines }) => ({
      name: `reads ${name}`,
      questions,
      message: () => block,
      expected: lines.length ? { lines, ownText: "" } : null,
    })),
    {
      name: "reads old comma-joined picks with a gap",
      questions: [confirm, environment, checks],
      message: () => "1. yes\n3. Typecheck, Unit tests",
      expected: {
        lines: [
          { number: 1, picks: [{ text: "yes", edited: false }] },
          {
            number: 3,
            picks: [
              { text: "Typecheck", edited: false },
              { text: "Unit tests", edited: false },
            ],
          },
        ],
        ownText: "",
      },
    },
    {
      name: "keeps everything after the first blank line verbatim",
      questions: [confirm],
      message: () => "1. no\r\n   note: Tomorrow\r\n \t\r\n\r\n1. Another list\r\n ",
      expected: {
        lines: [{ number: 1, picks: [{ text: "no", edited: false }], note: "Tomorrow" }],
        ownText: "\r\n1. Another list\r\n ",
      },
    },
    ...[
      ["ordinary numbered list", "1. Pack the bags\n2. Close the door"],
      ["non-answer prefix", "My choices\n1. yes"],
      ["leading blank line", "\n1. yes"],
      ["missing answer separator", "1.yes"],
      ["empty answer", "1. "],
      ["zero question number", "0. yes"],
      ["negative question number", "-1. yes"],
      ["unknown question number after a valid answer", "1. yes\n5. A"],
      ["duplicate question number", "1. yes\n1. no"],
      ["decreasing question number", "2. Staging\n1. no"],
      ["malformed leading lines after an answer", "1. yes\nThis is my message"],
      ["orphan note", "   note: Tomorrow\n1. yes"],
      ["unindented note", "1. yes\nnote: Tomorrow"],
      ["duplicate note", "1. yes\n   note: Tomorrow\n   note: Then"],
      ["later invalid choice", "1. yes\n2. Preview"],
      ["multiple picks for a single choice", "2. Staging; Production"],
      ["reversed option order", "3. Unit tests; Typecheck"],
      ["duplicate option", "3. Typecheck; Typecheck"],
      ["edit from an unknown option", "1. Wait (edited from 'Maybe')"],
      ["edit suffix with the wrong addition", "2. Staging after lunch (edited: 'tomorrow')"],
      ["replacement annotation on an appended edit", "2. Staging again (edited from 'Staging')"],
      ["empty replacement", "2.  (edited from 'Staging')"],
      ["stray text after an edited pick", "3. Smoke tests (edited from 'Typecheck'); Unlisted"],
      ["reversed edited picks", "3. Smoke tests (edited from 'Unit tests'); Typecheck"],
      ["repeated edited pick", "3. Smoke tests (edited from 'Typecheck'); Typecheck"],
      [
        "multiple edited picks for a single choice",
        "2. Canary (edited from 'Staging'); Production",
      ],
      ["unquoted open answer", "4. Ask Platform."],
    ].map(([name, input]) => ({
      name: `rejects ${name}`,
      questions: [confirm, environment, checks, open],
      message: () => input!,
      expected: null,
    })),
  ])("$name", ({ questions, message, expected }) => {
    expect(parseSentAnswers(questions, message())).toEqual(expected);
  });
});

describe("toggleHeldPick", () => {
  it("sets, replaces, and clears a single pick without touching other answers", () => {
    const before = { 4: { picks: [], edits: {}, text: "Tomorrow" } };
    const picked = toggleHeldPick(environment, before, 1);
    expect(picked).toEqual({ ...before, 2: { picks: [1], edits: {} } });
    const replaced = toggleHeldPick(environment, picked, 0);
    expect(replaced).toEqual({ ...before, 2: { picks: [0], edits: {} } });
    expect(toggleHeldPick(environment, replaced, 0)).toEqual(before);
    expect(before).toEqual({ 4: { picks: [], edits: {}, text: "Tomorrow" } });
  });

  it("toggles multiple picks in order and retains edits and a note after clearing them", () => {
    const entry = { picks: [2], edits: { 2: "Lint twice" }, note: "Dry run" };
    const before = { 3: entry };
    const added = toggleHeldPick(checks, before, 0);
    expect(added).toEqual({ 3: { ...entry, picks: [0, 2] } });
    const removed = toggleHeldPick(checks, added, 2);
    expect(removed).toEqual({ 3: { ...entry, picks: [0] } });
    expect(toggleHeldPick(checks, removed, 0)).toEqual({ 3: { ...entry, picks: [] } });
    expect(before).toEqual({ 3: { picks: [2], edits: { 2: "Lint twice" }, note: "Dry run" } });
  });

  it.each([-1, 2, 0.5, Number.NaN])("refuses invalid option index %s", (index) => {
    const before = { 2: { picks: [1], edits: {} } };
    expect(toggleHeldPick(environment, before, index)).toBe(before);
  });

  it("refuses a pick for an open question", () => {
    const before = { 4: { picks: [], edits: {}, text: "Tomorrow" } };
    expect(toggleHeldPick(open, before, 0)).toBe(before);
  });
});

describe("answeredCount", () => {
  it("counts picked and typed answers once per question", () => {
    expect(
      answeredCount([confirm, environment, checks, open], {
        1: { picks: [], edits: {}, note: "Ask later" },
        2: { picks: [], edits: { 0: "Canary" } },
        3: { picks: [0, 1], edits: {}, note: "Dry run only" },
        4: { picks: [], edits: {}, text: "Tomorrow" },
        7: { picks: [0], edits: {} },
      }),
    ).toBe(2);
  });

  it("counts no answers for blank open text and invalid picks", () => {
    expect(
      answeredCount([confirm, open], {
        1: { picks: [-1, 2], edits: {} },
        4: { picks: [], edits: {}, text: " \t" },
      }),
    ).toBe(0);
    expect(answeredCount([], manyAnswers)).toBe(0);
  });

  it("counts all twelve answered questions", () => {
    expect(answeredCount(manyQuestions, manyAnswers)).toBe(12);
  });
});

describe("editHeldOption", () => {
  it("selects an edited single-choice option in place of the earlier pick", () => {
    const before = { 2: { picks: [1], edits: {} }, 4: { picks: [], edits: {}, text: "Soon" } };
    expect(editHeldOption(environment, before, 0, "  Staging, then canary  ")).toEqual({
      2: { picks: [0], edits: { 0: "Staging, then canary" } },
      4: { picks: [], edits: {}, text: "Soon" },
    });
    expect(before[2]).toEqual({ picks: [1], edits: {} });
  });

  it("adds an edited multiple-choice option to the picks in option order", () => {
    expect(editHeldOption(checks, { 3: { picks: [2], edits: {} } }, 0, "Typecheck twice")).toEqual({
      3: { picks: [0, 2], edits: { 0: "Typecheck twice" } },
    });
  });

  it("replaces an earlier edit of an option that is already picked", () => {
    const before = { 2: { picks: [1], edits: { 1: "Production now" } } };
    expect(editHeldOption(environment, before, 1, "Production at noon")).toEqual({
      2: { picks: [1], edits: { 1: "Production at noon" } },
    });
  });

  it.each(["", "   ", "Production", "  Production "])(
    "drops the edit and keeps the pick and note for %j",
    (value) => {
      const before = { 2: { picks: [1], edits: { 1: "Production now" }, note: "Watch it" } };
      expect(editHeldOption(environment, before, 1, value)).toEqual({
        2: { picks: [1], edits: {}, note: "Watch it" },
      });
    },
  );

  it("removes the answer when dropping the edit leaves nothing held", () => {
    const before = { 2: { picks: [], edits: { 0: "Canary" } }, 3: { picks: [0], edits: {} } };
    expect(editHeldOption(environment, before, 0, "")).toEqual({ 3: { picks: [0], edits: {} } });
  });

  it("returns the input when an unchanged edit has nothing to drop", () => {
    const before = { 2: { picks: [1], edits: {} } };
    expect(editHeldOption(environment, before, 0, "Staging")).toBe(before);
    expect(editHeldOption(environment, before, 0, "")).toBe(before);
  });

  it.each([-1, 2, 0.5, Number.NaN])("refuses option index %s", (index) => {
    const before = { 2: { picks: [1], edits: {} } };
    expect(editHeldOption(environment, before, index, "Canary")).toBe(before);
  });

  it("refuses an edit on an open question", () => {
    const before = {};
    expect(editHeldOption(open, before, 0, "Canary")).toBe(before);
  });
});

describe("setHeldText", () => {
  it("holds the typed text as written and keeps the note", () => {
    expect(setHeldText(open, { 4: { picks: [], edits: {}, note: "Ask Sam" } }, " Friday ")).toEqual(
      { 4: { picks: [], edits: {}, note: "Ask Sam", text: " Friday " } },
    );
  });

  it("drops cleared text, and the answer when nothing else is held", () => {
    expect(
      setHeldText(open, { 4: { picks: [], edits: {}, text: "F", note: "Ask Sam" } }, ""),
    ).toEqual({ 4: { picks: [], edits: {}, note: "Ask Sam" } });
    expect(setHeldText(open, { 4: { picks: [], edits: {}, text: "F" } }, "")).toEqual({});
  });

  it("refuses text for a question with options", () => {
    const before = { 2: { picks: [0], edits: {} } };
    expect(setHeldText(environment, before, "Friday")).toBe(before);
  });
});

describe("setHeldNote", () => {
  it("holds a trimmed note beside the picks", () => {
    expect(
      setHeldNote(environment, { 2: { picks: [0], edits: {} } }, "  Only at night \n"),
    ).toEqual({
      2: { picks: [0], edits: {}, note: "Only at night" },
    });
  });

  it("holds a note on a question with no answer", () => {
    expect(setHeldNote(confirm, {}, "Ask first")).toEqual({
      1: { picks: [], edits: {}, note: "Ask first" },
    });
  });

  it.each(["", "  \t"])(
    "removes the note for %j and the answer if nothing else is held",
    (note) => {
      expect(setHeldNote(environment, { 2: { picks: [0], edits: {}, note: "Old" } }, note)).toEqual(
        {
          2: { picks: [0], edits: {} },
        },
      );
      expect(setHeldNote(confirm, { 1: { picks: [], edits: {}, note: "Old" } }, note)).toEqual({});
    },
  );
});

describe("nextUnansweredQuestion", () => {
  const four = [confirm, environment, checks, open];

  it("finds the next unanswered question after the current one", () => {
    expect(nextUnansweredQuestion(four, { 2: { picks: [0], edits: {} } }, 1)).toBe(3);
    expect(
      nextUnansweredQuestion(
        four,
        { 2: { picks: [0], edits: {} }, 3: { picks: [1], edits: {} } },
        1,
      ),
    ).toBe(4);
  });

  it("wraps to the first unanswered question before the current one", () => {
    expect(nextUnansweredQuestion(four, { 4: { picks: [], edits: {}, text: "Soon" } }, 3)).toBe(1);
  });

  it("treats blank text, a note alone and an invalid pick as unanswered", () => {
    expect(
      nextUnansweredQuestion(
        four,
        {
          1: { picks: [], edits: {}, note: "Later" },
          2: { picks: [5], edits: {} },
          4: { picks: [], edits: {}, text: "  " },
        },
        3,
      ),
    ).toBe(4);
  });

  it("is null when every other question is answered", () => {
    const held = {
      1: { picks: [0], edits: {} },
      2: { picks: [1], edits: {} },
      4: { picks: [], edits: {}, text: "Soon" },
    };
    expect(nextUnansweredQuestion(four, held, 3)).toBeNull();
    expect(nextUnansweredQuestion(four, { ...held, 3: { picks: [0], edits: {} } }, 3)).toBeNull();
  });

  it("moves past the ninth question", () => {
    const held = Object.fromEntries(
      manyQuestions.slice(0, 10).map(({ number }) => [number, { picks: [0], edits: {} }]),
    );
    expect(nextUnansweredQuestion(manyQuestions, held, 9)).toBe(11);
  });
});

describe("useHeldAnswersStore", () => {
  const store = useHeldAnswersStore.getState;
  const yes: HeldAnswers = { 1: { picks: [0], edits: {} } };
  const no: HeldAnswers = { 1: { picks: [1], edits: {} } };

  afterEach(() => {
    useHeldAnswersStore.setState({ byThread: {} });
  });

  it("supplies only the current message's answers to updates and drops replaced answers", () => {
    const questions = [confirm, open];
    expect(store().heldFor("a", "m1")).toEqual({});
    store().update("a", "m1", questions, (held) => {
      expect(held).toEqual({});
      return yes;
    });
    store().update("b", "m1", questions, (held) => {
      expect(held).toEqual({});
      return no;
    });
    store().update("a", "m1", questions, (held) => {
      expect(held).toEqual(yes);
      return { ...held, 4: { picks: [], edits: {}, text: "Later" } };
    });
    expect(store().heldFor("a", "m1")).toEqual({
      ...yes,
      4: { picks: [], edits: {}, text: "Later" },
    });
    expect(store().heldFor("a", "m2")).toEqual({});

    store().update("a", "m2", [confirm], (held) => {
      expect(held).toEqual({});
      return no;
    });
    expect(store().byThread).toEqual({
      a: { messageId: "m2", questions: [confirm], answers: no },
      b: { messageId: "m1", questions, answers: no },
    });
    expect(store().heldFor("a", "m1")).toEqual({});
  });

  it("clears only the specified thread and tolerates a repeated clear", () => {
    store().update("a", "m1", [confirm], () => yes);
    store().update("b", "m1", [confirm], () => no);
    store().clear("a");
    store().clear("a");
    expect(store().heldFor("a", "m1")).toEqual({});
    expect(store().byThread).toEqual({ b: { messageId: "m1", questions: [confirm], answers: no } });
  });

  it("keeps the previous entry if an update throws", () => {
    store().update("a", "m1", [confirm], () => yes);
    const error = new Error("Failed to update answers");
    expect(() =>
      store().update("a", "m2", [confirm], (held) => {
        expect(held).toEqual({});
        throw error;
      }),
    ).toThrow(error);
    expect(store().byThread).toEqual({
      a: { messageId: "m1", questions: [confirm], answers: yes },
    });
  });

  it("rehydrates all twelve answers with their message and questions", async () => {
    const { name, storage } = useHeldAnswersStore.persist.getOptions();
    const held = { ...manyAnswers, 12: { picks: [1], edits: { 1: "Edited" }, note: "Later" } };
    const saved = { a: { messageId: "m1", questions: manyQuestions, answers: held } };
    store().update("a", "m1", manyQuestions, () => held);
    const serialized = await storage!.getItem(name!);
    expect(serialized?.state).toEqual({ byThread: saved });
    useHeldAnswersStore.setState({ byThread: {} });
    await storage!.setItem(name!, serialized!);
    await useHeldAnswersStore.persist.rehydrate();
    expect(store().byThread).toEqual(saved);
    expect(store().heldFor("a", "m1")).toEqual(held);
  });

  it("routes send results by thread and refuses a request after cleanup", () => {
    const sendA = vi.fn(() => true);
    const sendB = vi.fn(() => false);
    const unregisterA = store().registerSend("a", sendA);
    const unregisterB = store().registerSend("b", sendB);
    try {
      expect(store().requestSend("missing")).toBe(false);
      expect(store().requestSend("a")).toBe(true);
      expect(store().requestSend("b")).toBe(false);
      unregisterA();
      expect(store().requestSend("a")).toBe(false);
      expect(sendA.mock.calls).toEqual([[]]);
      expect(sendB.mock.calls).toEqual([[]]);
    } finally {
      unregisterA();
      unregisterB();
    }
  });

  it("keeps a newer registration when the same callback's previous cleanup runs late", () => {
    const send = vi.fn(() => true);
    const unregisterFirst = store().registerSend("a", send);
    const unregisterLatest = store().registerSend("a", send);
    try {
      unregisterFirst();
      expect(store().requestSend("a")).toBe(true);
      expect(send.mock.calls).toEqual([[]]);
    } finally {
      unregisterFirst();
      unregisterLatest();
    }
  });

  it("replaces an older send callback and propagates the registered callback's error", () => {
    const oldSend = vi.fn(() => true);
    const error = new Error("Send failed");
    const send = vi.fn(() => {
      throw error;
    });
    const unregisterOld = store().registerSend("a", oldSend);
    const unregister = store().registerSend("a", send);
    try {
      expect(() => store().requestSend("a")).toThrow(error);
      expect(send.mock.calls).toEqual([[]]);
      expect(oldSend.mock.calls).toEqual([]);
    } finally {
      unregisterOld();
      unregister();
    }
  });
});

describe("parseConfirmSection", () => {
  const PUSH = "Push the branch and open a draft PR?";
  const SHIP = {
    group: "just-confirm",
    groupLabel: "Just confirm",
    text: "Ship it?",
    kind: "yes-no",
    options: YES_NO,
  } as const;

  const parses: ReadonlyArray<{
    name: string;
    input: string;
    body: string;
    questions: ReadonlyArray<ConfirmQuestion>;
  }> = [
    {
      name: "one Just confirm question gets implicit yes/no",
      input: `Recap.\n\n**Just confirm — 1. ${PUSH}**`,
      body: "Recap.",
      questions: [
        {
          number: 1,
          group: "just-confirm",
          groupLabel: "Just confirm",
          text: PUSH,
          kind: "yes-no",
          multiple: false,
          options: YES_NO,
        },
      ],
    },
    {
      name: "Just confirm then Needs your call with answer lines, blank lines allowed between",
      input: [
        "Summary of changes.",
        "",
        `**Just confirm — 1. ${PUSH}**`,
        "",
        "**Needs your call — 2. Which suites should run for acme/app?**",
        "",
        "- Unit tests",
        "",
        "- Typecheck",
        "- Both",
        "",
      ].join("\n"),
      body: "Summary of changes.",
      questions: [
        {
          number: 1,
          group: "just-confirm",
          groupLabel: "Just confirm",
          text: PUSH,
          kind: "yes-no",
          multiple: false,
          options: YES_NO,
        },
        {
          number: 2,
          group: "needs-your-call",
          groupLabel: "Needs your call",
          text: "Which suites should run for acme/app?",
          kind: "choice",
          multiple: false,
          options: [option("Unit tests"), option("Typecheck"), option("Both")],
        },
      ],
    },
    {
      name: "(my pick) marks the option suggested and is stripped, any case, any spacing",
      input: [
        "**Needs your call — 1. Merge strategy?**",
        "- Squash merge (my pick)",
        "- Rebase",
        "- Merge commit(My Pick)  ",
        "- Keep (my pick) as is",
      ].join("\n"),
      body: "",
      questions: [
        {
          number: 1,
          group: "needs-your-call",
          groupLabel: "Needs your call",
          text: "Merge strategy?",
          kind: "choice",
          multiple: false,
          options: [
            option("Squash merge", true),
            option("Rebase"),
            option("Merge commit", true),
            option("Keep (my pick) as is"),
          ],
        },
      ],
    },
    {
      name: "Pick any: makes a multiple choice and strips the prefix, any case",
      input: [
        "**Needs your call — 1. Pick any: which checks should run?**",
        "- Lint",
        "- Tests",
        "**Needs your call — 2. pick any:   which targets?**",
        "- Web",
      ].join("\n"),
      body: "",
      questions: [
        {
          number: 1,
          group: "needs-your-call",
          groupLabel: "Needs your call",
          text: "which checks should run?",
          kind: "choice",
          multiple: true,
          options: [option("Lint"), option("Tests")],
        },
        {
          number: 2,
          group: "needs-your-call",
          groupLabel: "Needs your call",
          text: "which targets?",
          kind: "choice",
          multiple: true,
          options: [option("Web")],
        },
      ],
    },
    {
      name: "Pick any: without answer lines strips the prefix but is not multiple",
      input: "**Just confirm — 1. Pick any: ship it?**",
      body: "",
      questions: [
        {
          number: 1,
          group: "just-confirm",
          groupLabel: "Just confirm",
          text: "ship it?",
          kind: "yes-no",
          multiple: false,
          options: YES_NO,
        },
      ],
    },
    {
      name: "Needs your call without answer lines is open",
      input: "**Needs your call — 1. What should the flag be called?**",
      body: "",
      questions: [
        {
          number: 1,
          group: "needs-your-call",
          groupLabel: "Needs your call",
          text: "What should the flag be called?",
          kind: "open",
          multiple: false,
          options: [],
        },
      ],
    },
    {
      name: "en dash and hyphen separators",
      input: "**Just confirm – 1. First?**\n**Needs your call - 2. Second?**",
      body: "",
      questions: [
        {
          number: 1,
          group: "just-confirm",
          groupLabel: "Just confirm",
          text: "First?",
          kind: "yes-no",
          multiple: false,
          options: YES_NO,
        },
        {
          number: 2,
          group: "needs-your-call",
          groupLabel: "Needs your call",
          text: "Second?",
          kind: "open",
          multiple: false,
          options: [],
        },
      ],
    },
    {
      name: "CRLF input keeps no carriage returns in fields and a prefix body",
      input: "Recap.\r\n\r\n**Needs your call — 1. Which one?**\r\n- A\r\n- B\r\n",
      body: "Recap.",
      questions: [
        {
          number: 1,
          group: "needs-your-call",
          groupLabel: "Needs your call",
          text: "Which one?",
          kind: "choice",
          multiple: false,
          options: [option("A"), option("B")],
        },
      ],
    },
    {
      name: "a message that is only the section has an empty body",
      input: "\n\n**Just confirm — 1. Ship it?**\n",
      body: "",
      questions: [
        {
          number: 1,
          group: "just-confirm",
          groupLabel: "Just confirm",
          text: "Ship it?",
          kind: "yes-no",
          multiple: false,
          options: YES_NO,
        },
      ],
    },
    {
      name: "a recap of several paragraphs stays in the body, leading text untouched",
      input: "  Intro line.\n\nSecond paragraph.\n\n\n**Just confirm — 1. Ship it?**",
      body: "  Intro line.\n\nSecond paragraph.",
      questions: [
        {
          number: 1,
          group: "just-confirm",
          groupLabel: "Just confirm",
          text: "Ship it?",
          kind: "yes-no",
          multiple: false,
          options: YES_NO,
        },
      ],
    },
    {
      name: "up to three spaces of indent on question and answer lines",
      input: "   **Needs your call — 1. Which?**\n   - A",
      body: "",
      questions: [
        {
          number: 1,
          group: "needs-your-call",
          groupLabel: "Needs your call",
          text: "Which?",
          kind: "choice",
          multiple: false,
          options: [option("A")],
        },
      ],
    },
    {
      name: "a closed code fence in the body does not block the section",
      input: "```\ncode\n```\n\n~~~\nmore\n~~~\n\n**Just confirm — 1. Ship it?**",
      body: "```\ncode\n```\n\n~~~\nmore\n~~~",
      questions: [
        {
          number: 1,
          group: "just-confirm",
          groupLabel: "Just confirm",
          text: "Ship it?",
          kind: "yes-no",
          multiple: false,
          options: YES_NO,
        },
      ],
    },
    {
      name: "a bullet list that ends the body",
      input: "Done:\n\n- Tests\n- Docs\n\n**Just confirm — 1. Ship it?**",
      body: "Done:\n\n- Tests\n- Docs",
      questions: [question({ number: 1, ...SHIP })],
    },
    {
      name: "text behind the closing bold, with answers",
      input:
        "**Needs your call — 1. Which one?** It changes `main`. See [the plan](/plan.md).\n- A (my pick)\n- B",
      body: "",
      questions: [
        question({
          number: 1,
          options: [option("A", true), option("B")],
          explanation: "It changes `main`. See [the plan](/plan.md).",
        }),
      ],
    },
    {
      name: "a paragraph before the answers and one after them",
      input:
        "**Needs your call — 1. Which one?**\n\nToday it waits.\n- A (my pick)\n- B\n\nNothing runs until then.",
      body: "",
      questions: [
        question({
          number: 1,
          options: [option("A", true), option("B")],
          explanation: "Today it waits.\n\nNothing runs until then.",
        }),
      ],
    },
    {
      name: "text between two questions",
      input: "**Just confirm — 1. Ship it?**\nIt is a draft.\n**Just confirm — 2. Tag it?**",
      body: "",
      questions: [
        question({ number: 1, ...SHIP, explanation: "It is a draft." }),
        question({ number: 2, ...SHIP, text: "Tag it?" }),
      ],
    },
    {
      name: "bold on the label only",
      input: "**Needs your call — 1.** Which name?",
      body: "",
      questions: [question({ number: 1, text: "Which name?", kind: "open", options: [] })],
    },
    {
      name: "a bold word inside a question with text behind it",
      input: "**Just confirm — 1. Ship **all** of it?** It is a draft.",
      body: "",
      questions: [
        question({
          number: 1,
          ...SHIP,
          text: "Ship **all** of it?",
          explanation: "It is a draft.",
        }),
      ],
    },
    {
      name: "a colon before the number, and numbers that skip",
      input: "**Just confirm: 3. Ship it?**\n**Just confirm — 7. Tag it?**",
      body: "",
      questions: [
        question({ number: 3, ...SHIP }),
        question({ number: 7, ...SHIP, text: "Tag it?" }),
      ],
    },
    {
      name: "a second question that leaves the label out",
      input: "**Needs your call — 1. Which one?**\n- A\n- B\n- C\n**2. Which name?**",
      body: "",
      questions: [
        question({ number: 1 }),
        question({ number: 2, text: "Which name?", kind: "open", options: [] }),
      ],
    },
    {
      name: "a question under a label that only introduces it",
      input: "**Needs your call — one small thing:**\n**Just confirm — 1. Ship it?**",
      body: "**Needs your call — one small thing:**",
      questions: [question({ number: 1, ...SHIP })],
    },
    {
      name: "a question between an ordinary lead-in and a closing sentence",
      input: "One thing for you:\n\n**Just confirm — 1. Ship it?**\n\nI will wait.",
      body: "One thing for you:",
      questions: [question({ number: 1, ...SHIP, explanation: "I will wait." })],
    },
    {
      name: "a bold list item after a question as its explanation",
      input: "**Just confirm — 1. Ship it?**\n**2. Release** goes out tonight.",
      body: "",
      questions: [
        question({ number: 1, ...SHIP, explanation: "**2. Release** goes out tonight." }),
      ],
    },
    {
      name: "an answer wrapped onto the next line",
      input: "**Needs your call — 1. Which one?**\n- A, which\n  is quick\n- B",
      body: "",
      questions: [question({ number: 1, options: [option("A, which is quick"), option("B")] })],
    },
    {
      name: "a list that may not be answers as a typed answer beside a good question",
      input:
        "**Just confirm — 1. Ship it?**\n**Just confirm — 2. Tag it?**\n\nStill open:\n- Docs\n- Tests",
      body: "",
      questions: [
        question({ number: 1, ...SHIP }),
        question({
          number: 2,
          ...SHIP,
          text: "Tag it?",
          kind: "open",
          options: [],
          explanation: "Still open:\n- Docs\n- Tests",
        }),
      ],
    },
    {
      name: "an empty answer line as a typed answer",
      input: "**Needs your call — 1. Which one?**\n- A\n- ",
      body: "",
      questions: [question({ number: 1, kind: "open", options: [], explanation: "- A\n-" })],
    },
    {
      name: "a code block under a question that is not the last",
      input:
        "**Just confirm — 1. Ship it?**\n```\n**Just confirm — 9. No?**\n```\n**Just confirm — 2. Tag it?**",
      body: "",
      questions: [
        question({
          number: 1,
          ...SHIP,
          explanation: "```\n**Just confirm — 9. No?**\n```",
        }),
        question({ number: 2, ...SHIP, text: "Tag it?" }),
      ],
    },
    {
      name: "only the closing questions when an earlier one is inside the message",
      input:
        "**Just confirm — 1. Tag it?**\n\n## Results\n\nAll green.\n\n**Just confirm — 1. Ship it?**",
      body: "**Just confirm — 1. Tag it?**\n\n## Results\n\nAll green.",
      questions: [question({ number: 1, ...SHIP })],
    },
  ];

  it.each(parses)("parses: $name", ({ input, body, questions }) => {
    expect(parseConfirmSection(input)).toEqual({ body, questions });
  });

  it.each(parses)("body is a prefix of the input: $name", ({ input }) => {
    const section = parseConfirmSection(input);
    expect(section).not.toBeNull();
    expect(input.startsWith(section?.body ?? "\u0000")).toBe(true);
  });

  const misses: ReadonlyArray<{ name: string; input: string }> = [
    { name: "empty input", input: "" },
    { name: "a plain numbered list at the end", input: "Notes:\n\n1. foo\n2. bar" },
    {
      name: "a question followed by two paragraphs",
      input: "**Just confirm — 1. Ship it?**\n\nIt is a draft.\n\nThe tests passed too.",
    },
    {
      name: "a question followed by a long paragraph",
      input: `**Just confirm — 1. Ship it?**\n\n${"Then more happened. ".repeat(30)}`,
    },
    {
      name: "a question followed by a section",
      input: "**Needs your call — 1. Which?**\n- A\n- B\n\n**Status of the rest**\n- Done",
    },
    {
      name: "a question followed by a heading",
      input: "**Just confirm — 1. Ship it?**\n\n## Results",
    },
    {
      name: "a question followed by a code block",
      input: "**Just confirm — 1. Ship it?**\n\n```\nexample\n```",
    },
    { name: "a quoted question", input: "They asked:\n\n> **Just confirm — 1. Ship it?**" },
    { name: "a question in inline code", input: "End with `**Just confirm — 1. Ship it?**`" },
    { name: "a question in a list", input: "- **Just confirm — 1. Ship it?**" },
    {
      name: "an example of the format with a closing sentence",
      input:
        "End with this line:\n\n**Just confirm — 1. Merge it?**\n\nThe app turns it into buttons.",
    },
    {
      name: "a label without a number",
      input: "**Needs your call — two things**\n- Docs\n- Tests",
    },
    { name: "the bare format", input: "Use this:\n\n**Just confirm — 1. [a yes/no question]**" },
    { name: "the bare format with dots", input: "Use this:\n\n**Needs your call — 1. …**" },
    {
      name: "a group name on its own line",
      input: "**Needs your call**\n\n**1. Which?**\n- It takes a day.\n- It costs more.",
    },
    { name: "a label without a dash or a number", input: "**Needs your call:** Which one?" },
    {
      name: "numbering out of order",
      input: "**Just confirm — 2. A?**\n**Just confirm — 1. B?**",
    },
    {
      name: "a repeated number",
      input: "**Just confirm — 1. A?**\n**Just confirm — 1. B?**",
    },
    { name: "a zero-padded number", input: "**Just confirm — 01. Ship it?**" },
    { name: "an unknown label", input: "**Heads up — 1. Ship it?**" },
    {
      name: "an unknown bold line after a real question",
      input: "**Just confirm — 1. A?**\n**Heads up — 2. B?**",
    },
    { name: "a lowercase label", input: "**just confirm — 1. Ship it?**" },
    { name: "empty question text", input: "**Just confirm — 1. **" },
    {
      name: "a question that is only the Pick any: prefix",
      input: "**Needs your call — 1. Pick any:**",
    },
    {
      name: "a question line indented four spaces",
      input: "    **Just confirm — 1. Ship it?**",
    },
    {
      name: "the section inside an unclosed backtick fence",
      input: "```\nlog output\n\n**Just confirm — 1. Ship it?**",
    },
    {
      name: "the section inside an unclosed tilde fence",
      input: "Text\n~~~\nlog output\n\n**Just confirm — 1. Ship it?**\n- A",
    },
    {
      name: "three fences leave one open",
      input: "```\na\n```\n```\nb\n\n**Just confirm — 1. Ship it?**",
    },
  ];

  it.each(misses)("returns null for $name", ({ input }) => {
    expect(parseConfirmSection(input)).toBeNull();
  });
});

describe("toggleConfirmAnswer", () => {
  const single = question({ number: 2 });
  const multiple = question({ number: 2, multiple: true });

  it("single choice: pick, replace, then re-pick clears", () => {
    const picked = toggleConfirmAnswer(single, answers([]), 1);
    expect([...picked]).toEqual([[2, [1]]]);

    const replaced = toggleConfirmAnswer(single, picked, 0);
    expect([...replaced]).toEqual([[2, [0]]]);

    const cleared = toggleConfirmAnswer(single, replaced, 0);
    expect(cleared.size).toBe(0);
    expect(cleared.has(2)).toBe(false);
  });

  it("multiple choice: toggles membership and keeps indexes sorted", () => {
    const a = toggleConfirmAnswer(multiple, answers([]), 2);
    const b = toggleConfirmAnswer(multiple, a, 0);
    expect([...b]).toEqual([[2, [0, 2]]]);

    const c = toggleConfirmAnswer(multiple, b, 2);
    expect([...c]).toEqual([[2, [0]]]);

    const d = toggleConfirmAnswer(multiple, c, 0);
    expect(d.has(2)).toBe(false);
  });

  it("yes-no picks the second option", () => {
    const yesNo = question({ number: 1, kind: "yes-no", options: YES_NO });
    expect([...toggleConfirmAnswer(yesNo, answers([]), 1)]).toEqual([[1, [1]]]);
  });

  it("returns a new map and leaves the input and other questions alone", () => {
    const before = answers([
      [1, [0]],
      [2, [1]],
    ]);
    const after = toggleConfirmAnswer(single, before, 2);
    expect(after).not.toBe(before);
    expect([...before]).toEqual([
      [1, [0]],
      [2, [1]],
    ]);
    expect(after.get(1)).toEqual([0]);
    expect(after.get(2)).toEqual([2]);
  });

  it.each([-1, 3, 1.5, Number.NaN])("returns the input unchanged for option index %s", (index) => {
    const before = answers([[2, [0]]]);
    expect(toggleConfirmAnswer(single, before, index)).toBe(before);
    expect(toggleConfirmAnswer(multiple, before, index)).toBe(before);
  });

  it("returns the input unchanged for an open question", () => {
    const open = question({ number: 1, kind: "open", options: [] });
    const before = answers([]);
    expect(toggleConfirmAnswer(open, before, 0)).toBe(before);
  });
});

describe("splitInlineCode", () => {
  it.each([
    ["plain text", [{ text: "plain text", code: false }]],
    [
      "Push `acme/app` now",
      [
        { text: "Push ", code: false },
        { text: "acme/app", code: true },
        { text: " now", code: false },
      ],
    ],
    ["`only`", [{ text: "only", code: true }]],
    [
      "`a` and `b`",
      [
        { text: "a", code: true },
        { text: " and ", code: false },
        { text: "b", code: true },
      ],
    ],
    ["an unpaired ` tick", [{ text: "an unpaired ` tick", code: false }]],
    ["", []],
  ])("splits %j", (input, expected) => {
    expect(splitInlineCode(input)).toEqual(expected);
  });
});

describe("latestConfirmMessageId", () => {
  const confirmText = "Plan.\n\n**Just confirm — 1. Ship it?**";
  const assistant = (messageId: string, text: string, streaming = false) => ({
    item: { type: "assistant_message", messageId, text, streaming },
  });

  it("picks the latest finished assistant message that ends in a confirm section", () => {
    expect(
      latestConfirmMessageId([
        assistant("old", confirmText),
        assistant("latest", confirmText),
        assistant("plain", "Done."),
        assistant("streaming", confirmText, true),
        { item: { type: "user_message", text: confirmText } },
      ]),
    ).toBe("latest");
  });

  it("is null when no message has one", () => {
    expect(latestConfirmMessageId([assistant("plain", "Done.")])).toBeNull();
    expect(latestConfirmMessageId([])).toBeNull();
  });
});

describe("questionsStillWait", () => {
  const reply = "Plan.\n\n**Just confirm — 1. Ship it?**";
  const question = (runId: string) => ({
    key: "ship",
    text: "Ship it?",
    summary: "Ship it?",
    kind: "just-confirm" as const,
    firstAskedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
    runId: RunId.make(runId),
  });
  const typed = (createdBy: "user" | "agent") =>
    ({
      type: "user_message",
      createdBy,
      runId: RunId.make("answer"),
      text: "Yes, go ahead",
    }) as OrchestrationV2TurnItem;
  const waits = (
    laterItems: ReadonlyArray<OrchestrationV2TurnItem>,
    thread: Parameters<typeof questionsStillWait>[2]["thread"],
    status: OrchestrationV2Run["status"] = "running",
  ) =>
    questionsStillWait(reply, laterItems, { thread, runs: [{ id: RunId.make("answer"), status }] });

  it("closes once the person writes back, unless that run ended without a reply", () => {
    const open = { openQuestions: [question("ask")] };
    expect(waits([], open)).toBe(true);
    expect(waits([typed("agent")], open)).toBe(true);
    expect(waits([typed("user")], open)).toBe(false);
    expect(waits([typed("user")], open, "failed")).toBe(true);
    // The server moves a question into the run that completed without a reply.
    expect(waits([typed("user")], { openQuestions: [question("answer")] }, "completed")).toBe(true);
  });

  it("closes when the question was dismissed, but not on a server that records none", () => {
    expect(waits([], { openQuestions: [], dismissedQuestionKeys: ["ship"] })).toBe(false);
    expect(waits([], {})).toBe(true);
  });
});

describe("questionsEndedElsewhere", () => {
  const run = RunId.make("ask");
  const { questions } = parseConfirmSection("**Just confirm — 1. Ship it?**")!;
  const long = "Move the old records first. ".repeat(30);
  const { questions: longQuestion } = parseConfirmSection(`**Just confirm — 1. ${long}**`)!;

  it("needs proof that this run's question was recorded and closed", () => {
    expect(questionsEndedElsewhere(questions, run)).toBe(false);
    expect(questionsEndedElsewhere(questions, run, [])).toBe(false);
    expect(questionsEndedElsewhere(questions, run, [{ text: "Ship", runId: run }])).toBe(false);
    expect(questionsEndedElsewhere(questions, run, [{ text: "Ship it?", runId: run }])).toBe(true);
    const cut = [{ text: long.slice(0, 500), runId: run }];
    expect(questionsEndedElsewhere(longQuestion, run, cut)).toBe(true);
  });
});
