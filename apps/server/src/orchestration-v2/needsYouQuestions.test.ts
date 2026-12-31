import { MessageId, RunId } from "@t3tools/contracts/baseSchemas";
import { CoordinatorCallId } from "@t3tools/contracts/coordinator";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  callQuestion,
  detectAsks,
  dismissQuestion,
  nextQuestionAlertId,
  pendingQuestionRequest,
  recordAsks,
  shellQuestions,
  syncCalls,
  type DetectedQuestion,
  type QuestionStanding,
  type QuestionState,
} from "./needsYouQuestions.ts";

const deploy = {
  key: "81657b22af3ba842",
  text: "Deploy now?",
  summary: "Deploy now?",
  kind: "just-confirm",
} as const satisfies DetectedQuestion;
const preview = {
  key: "495f0d454e96ac9f",
  text: "Use the preview?",
  summary: "Use the preview?",
  kind: "needs-your-call",
} as const satisfies DetectedQuestion;
const watching = {
  key: "597db1aa530b6910",
  text: "Keep watching?",
  summary: "Keep watching?",
  kind: "just-confirm",
} as const satisfies DetectedQuestion;
const shipping = {
  key: "c74ca97fcca39d04",
  text: "Do we ship?",
  summary: "Do we ship?",
  kind: "needs-your-call",
} as const satisfies DetectedQuestion;

describe("detectAsks", () => {
  it.each([
    ["numbered em dash", "**Just confirm — 3. Deploy now?**", deploy],
    ["indented en dash", "   **Needs your call – 1. Use the preview?** Pick one.", preview],
    ["numbered hyphen with no closer", "**Needs your call - 12. Use the preview?", preview],
    ["bold-led", "**Just confirm — 1. **Deploy** now?**", deploy],
    ["partly bold", "**Needs your call — 1. Use the **preview**?**", preview],
  ])("detects a %s question", (_name, message, expected) => {
    expect(detectAsks(message)).toStrictEqual({ questions: [expected], possibleQuestion: false });
  });

  it("keeps the first occurrence and message order, using the collapsed text as the key", () => {
    const message = [
      "**Needs your call — 1. Use  the\tpreview?**",
      "**Just confirm — 2. Deploy now?**",
      "**Needs your call — 9. Use the preview?**",
      "**Just confirm — 10. Deploy now?**",
    ].join("\r\n");
    expect(detectAsks(message)).toStrictEqual({
      questions: [
        { ...preview, text: "Use  the\tpreview?", summary: "Use  the\tpreview?" },
        deploy,
      ],
      possibleQuestion: false,
    });
    expect(detectAsks("**Needs your call — 42. Use the preview?**")).toStrictEqual({
      questions: [preview],
      possibleQuestion: false,
    });
  });

  it.each([
    ["four leading spaces", "    **Just confirm — 1. Deploy now?**", ""],
    ["block quote", "> **Just confirm — 1. Deploy now?**", ""],
    ["indented block quote", "   > **Just confirm — 1. Deploy now?**", ""],
    ["empty question", "**Just confirm — 1. **", ""],
    ["backtick fence", "```md\n**Just confirm — 1. Deploy now?**\n```", ""],
    ["tilde fence", "~~~md\n**Just confirm — 1. Deploy now?**\n~~~", ""],
    ["unclosed fence", "```md\n**Just confirm — 1. Deploy now?**", ""],
    ["mismatched fence", "~~~md\n```\n**Just confirm — 1. Deploy now?**", ""],
    ["shorter fence", "````md\n```\n**Just confirm — 1. Deploy now?**", ""],
  ])("ignores a %s", (_name, message, after) => {
    expect(detectAsks([message, after].join("\n\n"))).toStrictEqual({
      questions: [],
      possibleQuestion: false,
    });
  });

  it.each([
    ["followed by a section", "**Just confirm — 1. Deploy now?**\n- Yes\n\n**The rest**\n- Done"],
    [
      "followed by two paragraphs",
      "**Just confirm — 1. Deploy now?**\n\nIt is green.\n\nI will wait.",
    ],
    [
      "with an ordinary lead-in",
      "One thing for you:\n\n**Just confirm — 1. Deploy now?**\n\nI will wait.",
    ],
  ])("records a question %s", (_name, message) => {
    expect(detectAsks(message)).toStrictEqual({ questions: [deploy], possibleQuestion: false });
  });

  it("records both questions that share a number", () => {
    expect(
      detectAsks("**Just confirm — 1. Deploy now?**\n**Needs your call — 1. Use the preview?**"),
    ).toStrictEqual({ questions: [deploy, preview], possibleQuestion: false });
  });

  it.each([
    [
      "a line about the format",
      "End with this line:\n\n**Just confirm — 1. Merge it?**\n\nThe app turns it into buttons.",
    ],
    ["a label without a question", "**Needs your call — nothing right now.**"],
  ])("does not mark %s", (_name, message) => {
    expect(detectAsks(message)).toStrictEqual({ questions: [], possibleQuestion: false });
  });

  it("detects only the questions that close the message", () => {
    const message = [
      "**Needs your call — 1. Use the preview?**\n\n## Results",
      "~~~md\n**Needs your call — 1. Do we ship?**\n~~~",
      "```md\n**Just confirm — 1. Keep watching?**\n```",
      "**Just confirm — 1. Deploy now?**",
    ].join("\n");
    expect(detectAsks(message)).toStrictEqual({
      questions: [deploy],
      possibleQuestion: false,
    });
  });

  it.each([
    [
      "cuts a partial word",
      "Should we use the existing staging environment for this upcoming deploy?",
      "Should we use the existing staging environment for this…",
      "3bf0035542a31f27",
    ],
    [
      "keeps a word that ends at character 60",
      "Should we use the existing staging environment for this next small deploy?",
      "Should we use the existing staging environment for this next…",
      "a5559e555ae38d8d",
    ],
    [
      "leaves exactly 60 characters intact",
      "123456789012345678901234567890123456789012345678901234567890",
      "123456789012345678901234567890123456789012345678901234567890",
      "decc538c07778696",
    ],
  ])("%s in the summary", (_name, text, summary, key) => {
    expect(detectAsks(`**Just confirm — 1. ${text}**`)).toStrictEqual({
      questions: [{ key, text, summary, kind: "just-confirm" }],
      possibleQuestion: false,
    });
  });

  it("detects and keys the full question even when stored text must be shortened", () => {
    const question = `${"0".repeat(500)}?`;
    expect(detectAsks(`**Just confirm — 1. ${question}**`)).toStrictEqual({
      questions: [
        {
          key: "2574da9502b79a6b",
          text: question,
          summary: `${"0".repeat(60)}…`,
          kind: "just-confirm",
        },
      ],
      possibleQuestion: false,
    });
  });

  it.each([
    [
      "last paragraph with trailing emphasis and blank lines",
      "Status.\n\nShould we deploy?*_  \n\n",
      true,
    ],
    ["last prose before a fence", "Should we deploy?\n\n```\nDone.\n```", true],
    ["question in an earlier paragraph", "Should we deploy?\n\nThe build is running.", false],
    ["question on an earlier line", "Should we deploy?\nThe build is running.", false],
    ["indented continuation of prose", "One thing remains.\n    Should we deploy?", true],
    ["indented code after a paragraph", "Status.\n\n    Should we deploy?", false],
    ["question at the end of a code fence", "Status.\n\n```\nShould we deploy?\n```", false],
    ["question at the end of an unclosed fence", "Status.\n\n~~~\nShould we deploy?", false],
    ["question in inline code", "Status: `Should we deploy?`", false],
    ["question in a block quote", "Status.\n\n> Should we deploy?", false],
    ["no prose", "", false],
  ])("reports the possible question flag for %s", (_name, message, possibleQuestion) => {
    expect(detectAsks(message)).toStrictEqual({ questions: [], possibleQuestion });
  });

  it("suppresses a possible question when there is an explicit question", () => {
    expect(detectAsks("**Just confirm — 1. Deploy now?**\n\nAny other concerns?")).toStrictEqual({
      questions: [deploy],
      possibleQuestion: false,
    });
  });
});

const empty: QuestionState = {
  openQuestions: [],
  dismissedQuestionKeys: [],
  possibleQuestionAt: null,
};
const earlier = DateTime.makeUnsafe("2026-12-19T00:00:00.000Z");
const later = DateTime.makeUnsafe("2026-12-20T00:00:00.000Z");
const firstRun = RunId.make("run-1");
const nextRun = RunId.make("run-2");

describe("recordAsks", () => {
  it("keeps repeated ages, drops missing questions, and stores the latest run in oldest-first order", () => {
    const previous: QuestionState = {
      ...empty,
      openQuestions: [
        { ...deploy, firstAskedAt: earlier, runId: firstRun },
        { ...shipping, firstAskedAt: earlier, runId: firstRun },
      ],
    };
    const recorded = recordAsks(
      previous,
      { questions: [preview, deploy, watching], possibleQuestion: false },
      { runId: nextRun, completedAt: later, answered: true },
    );
    expect(recorded).toStrictEqual({
      ...empty,
      openQuestions: [
        { ...deploy, firstAskedAt: earlier, runId: nextRun },
        { ...preview, firstAskedAt: later, runId: nextRun },
        { ...watching, firstAskedAt: later, runId: nextRun },
      ],
    });
    expect(
      recordAsks(
        recorded,
        { questions: [], possibleQuestion: false },
        { runId: nextRun, completedAt: later, answered: true },
      ),
    ).toStrictEqual(empty);
  });

  it("suppresses dismissed questions while repeated and forgets their keys once omitted", () => {
    const previous: QuestionState = { ...empty, dismissedQuestionKeys: [preview.key, deploy.key] };
    const repeated = recordAsks(
      previous,
      { questions: [deploy, watching], possibleQuestion: false },
      { runId: nextRun, completedAt: later, answered: true },
    );
    expect(repeated).toStrictEqual({
      ...empty,
      openQuestions: [{ ...watching, firstAskedAt: later, runId: nextRun }],
      dismissedQuestionKeys: [deploy.key],
    });
    expect(
      recordAsks(
        repeated,
        { questions: [preview], possibleQuestion: false },
        { runId: nextRun, completedAt: later, answered: true },
      ),
    ).toStrictEqual({
      ...empty,
      openQuestions: [{ ...preview, firstAskedAt: later, runId: nextRun }],
    });
  });

  it("sets the possible question time, retains it across repeats, and clears it on explicit questions", () => {
    const possible = { questions: [], possibleQuestion: true };
    const first = recordAsks(empty, possible, {
      runId: firstRun,
      completedAt: earlier,
      answered: true,
    });
    expect(first).toStrictEqual({ ...empty, possibleQuestionAt: earlier });
    const repeated = recordAsks(first, possible, {
      runId: nextRun,
      completedAt: later,
      answered: true,
    });
    expect(repeated).toStrictEqual({ ...empty, possibleQuestionAt: earlier });
    expect(
      recordAsks(
        repeated,
        { questions: [], possibleQuestion: false },
        { runId: nextRun, completedAt: later, answered: true },
      ),
    ).toStrictEqual(empty);
    expect(
      recordAsks(
        repeated,
        { questions: [preview], possibleQuestion: false },
        { runId: nextRun, completedAt: later, answered: true },
      ),
    ).toStrictEqual({
      ...empty,
      openQuestions: [{ ...preview, firstAskedAt: later, runId: nextRun }],
    });
  });

  it("keeps open and dismissed questions through a run the person did not start", () => {
    const previous: QuestionState = {
      openQuestions: [{ ...deploy, firstAskedAt: earlier, runId: firstRun }],
      dismissedQuestionKeys: [shipping.key],
      possibleQuestionAt: null,
    };
    const run = { runId: nextRun, completedAt: later, answered: false };
    expect(recordAsks(previous, { questions: [], possibleQuestion: false }, run)).toStrictEqual(
      previous,
    );
    expect(
      recordAsks(previous, { questions: [shipping, preview], possibleQuestion: false }, run),
    ).toStrictEqual({
      ...previous,
      openQuestions: [
        { ...deploy, firstAskedAt: earlier, runId: firstRun },
        { ...preview, firstAskedAt: later, runId: nextRun },
      ],
    });
  });

  it("withdraws a guessed question once a run the person did not start stops asking it", () => {
    const run = { runId: nextRun, completedAt: later, answered: false };
    const previous = { ...empty, possibleQuestionAt: earlier };
    expect(recordAsks(previous, { questions: [], possibleQuestion: true }, run)).toStrictEqual(
      previous,
    );
    expect(recordAsks(previous, { questions: [], possibleQuestion: false }, run)).toStrictEqual(
      empty,
    );
  });

  it("points a repeated question at the message that asks it now", () => {
    const messageId = MessageId.make("message-2");
    const recorded = recordAsks(
      { ...empty, openQuestions: [{ ...deploy, firstAskedAt: earlier, runId: firstRun }] },
      { questions: [deploy], possibleQuestion: false },
      { runId: nextRun, completedAt: later, answered: false, messageId },
    );
    expect(shellQuestions(recorded, null).openQuestions).toStrictEqual([
      {
        key: deploy.key,
        summary: deploy.summary,
        kind: deploy.kind,
        firstAskedAt: earlier,
        messageId,
      },
    ]);
  });

  it("bounds stored text without changing the key calculated from the full question", () => {
    const question = {
      key: "2574da9502b79a6b",
      text: `${"0".repeat(500)}?`,
      summary: `${"0".repeat(60)}…`,
      kind: "just-confirm",
    } as const;
    expect(
      recordAsks(
        empty,
        { questions: [question], possibleQuestion: false },
        { runId: firstRun, completedAt: earlier, answered: true },
      ),
    ).toStrictEqual({
      ...empty,
      openQuestions: [
        {
          ...question,
          text: "0".repeat(500),
          firstAskedAt: earlier,
          runId: firstRun,
        },
      ],
    });
  });
});

describe("dismissQuestion", () => {
  const openDeploy = { ...deploy, firstAskedAt: earlier, runId: firstRun };
  const openPreview = { ...preview, firstAskedAt: later, runId: nextRun };
  const previous: QuestionState = {
    openQuestions: [openDeploy, openPreview],
    dismissedQuestionKeys: [watching.key],
    possibleQuestionAt: earlier,
  };

  it("returns null for an unknown key without changing state", () => {
    expect(dismissQuestion(previous, shipping.key)).toBeNull();
    expect(previous).toStrictEqual({
      openQuestions: [openDeploy, openPreview],
      dismissedQuestionKeys: [watching.key],
      possibleQuestionAt: earlier,
    });
  });

  it("removes only the named question and remembers its key", () => {
    expect(dismissQuestion(previous, deploy.key)).toStrictEqual({
      openQuestions: [openPreview],
      dismissedQuestionKeys: [watching.key, deploy.key],
      possibleQuestionAt: earlier,
    });
  });

  it("lets a question someone took over be asked again", () => {
    const taken = dismissQuestion(previous, deploy.key, { mayAskAgain: true })!;
    const asks = { questions: [deploy], possibleQuestion: false };
    const run = { runId: nextRun, completedAt: later, answered: false };

    expect(taken.openQuestions).toStrictEqual([openPreview]);
    expect(recordAsks(taken, asks, run).openQuestions.map(({ key }) => key)).toContain(deploy.key);
  });
});

describe("call cards", () => {
  const card = callQuestion({
    id: CoordinatorCallId.make("call_merge"),
    question: "Merge the release?",
    createdAt: earlier,
  });

  it("stay open through any run and leave only when the card stops waiting", () => {
    const waiting = syncCalls(
      { ...empty, openQuestions: [{ ...preview, firstAskedAt: later, runId: firstRun }] },
      [card],
    );
    expect(waiting.openQuestions.map(({ text }) => text)).toEqual([
      "Merge the release?",
      "Use the preview?",
    ]);
    const answered = recordAsks(
      waiting,
      { questions: [], possibleQuestion: false },
      { runId: nextRun, completedAt: later, answered: true },
    );
    expect(answered.openQuestions).toEqual([card]);
    expect(syncCalls(answered, [])).toStrictEqual(empty);
  });

  it("stay quiet once dismissed while they wait, whatever the thread runs", () => {
    const dismissed = dismissQuestion(syncCalls(empty, [card]), card.key)!;
    const later1 = recordAsks(
      dismissed,
      { questions: [], possibleQuestion: false },
      { runId: nextRun, completedAt: later, answered: true },
    );
    expect(syncCalls(later1, [card]).openQuestions).toEqual([]);
    expect(syncCalls(later1, [])).toStrictEqual(empty);
  });
});

describe("the pending request", () => {
  const older = { ...deploy, firstAskedAt: earlier, runId: firstRun };
  const newer = { ...preview, firstAskedAt: later, runId: nextRun };

  const at = (minutes: number) => DateTime.add(later, { minutes });
  const standing = (over: Partial<QuestionStanding> = {}): QuestionStanding => ({
    lastReply: null,
    answeringRunId: null,
    personWroteAt: null,
    ...over,
  });
  const lastReply = { runId: nextRun, requestedAt: earlier, completedAt: later };

  it.each([
    ["the newest reply asks", [newer], { lastReply }, true],
    ["a newer reply does not ask", [older], { lastReply }, false],
    [
      "a run without a reply took it over",
      [{ ...newer, runId: RunId.make("run-3"), writtenInRunId: nextRun }],
      { lastReply },
      true,
    ],
    ["the person wrote before the reply", [newer], { lastReply, personWroteAt: earlier }, true],
    ["the person wrote after it", [newer], { lastReply, personWroteAt: at(1) }, false],
    [
      "a queued message is being answered",
      [newer],
      { lastReply, answeringRunId: RunId.make("run-3"), personWroteAt: earlier },
      false,
    ],
  ] as const)("when %s", (_name, openQuestions, over, waits) => {
    const request = pendingQuestionRequest(
      { openQuestions, settledOverride: null },
      standing(over),
    );
    expect(request !== null).toBe(waits);
  });

  it("changes id for a new question and keeps it when the new one is answered first", () => {
    const first = { openQuestions: [older], questionAlertId: nextQuestionAlertId({}, [older]) };
    const second = {
      openQuestions: [older, newer],
      questionAlertId: nextQuestionAlertId(first, [older, newer]),
    };
    const newerAnswered = {
      openQuestions: [older],
      questionAlertId: nextQuestionAlertId(second, [older]),
    };
    const requests = [first, second, newerAnswered].map((thread) =>
      pendingQuestionRequest({ ...thread, settledOverride: null }, standing()),
    );
    expect(requests[1]?.id).not.toBe(requests[0]?.id);
    expect(requests[2]?.id).toBe(requests[1]?.id);
    expect(requests.map((request) => request?.createdAt)).toEqual([earlier, later, earlier]);
    const askedAgain = { ...newer, firstAskedAt: DateTime.add(later, { minutes: 1 }) };
    expect(nextQuestionAlertId(newerAnswered, [older, askedAgain])).not.toBe(requests[1]?.id);
    expect(nextQuestionAlertId(newerAnswered, [])).toBeNull();
  });

  it("says when nothing but call cards waits", () => {
    const card = callQuestion({
      id: CoordinatorCallId.make("call_merge"),
      question: "Merge the release?",
      createdAt: earlier,
    });
    const cardsOnly = (
      openQuestions: QuestionState["openQuestions"],
      over?: Partial<QuestionStanding>,
    ) =>
      pendingQuestionRequest({ openQuestions, settledOverride: null }, standing(over))
        ?.callCardsOnly;
    expect(cardsOnly([card])).toBe(true);
    expect(cardsOnly([card, newer])).toBeUndefined();
    expect(cardsOnly([card, newer], { answeringRunId: firstRun })).toBe(true);
    expect(cardsOnly([card, newer], { answeringRunId: nextRun })).toBeUndefined();
  });

  it("lets go of a card that a newer reply or the person has passed", () => {
    const card = callQuestion({
      id: CoordinatorCallId.make("call_merge"),
      question: "Merge the release?",
      createdAt: later,
    });
    const waits = (over: Partial<QuestionStanding>) =>
      pendingQuestionRequest({ openQuestions: [card], settledOverride: null }, standing(over)) !==
      null;
    const raisedIn = { runId: nextRun, requestedAt: earlier, completedAt: at(1) };
    expect(waits({ lastReply: raisedIn })).toBe(true);
    expect(waits({ lastReply: { ...raisedIn, requestedAt: at(2), completedAt: at(3) } })).toBe(
      false,
    );
    expect(waits({ lastReply: raisedIn, personWroteAt: at(2) })).toBe(false);
  });
});

describe("shellQuestions", () => {
  it("returns the oldest questions, in full where the summary cuts them, and counts all", () => {
    const shell = shellQuestions(
      {
        openQuestions: [
          { ...deploy, firstAskedAt: earlier, runId: nextRun },
          { ...watching, text: "?".repeat(300), firstAskedAt: later, runId: nextRun },
          ...Array.from({ length: 10 }, () => ({
            ...shipping,
            firstAskedAt: later,
            runId: nextRun,
          })),
        ],
        dismissedQuestionKeys: [],
        possibleQuestionAt: null,
      },
      null,
    );
    expect(shell.openQuestions.slice(0, 2)).toStrictEqual([
      { key: deploy.key, summary: "Deploy now?", kind: "just-confirm", firstAskedAt: earlier },
      {
        key: watching.key,
        summary: "Keep watching?",
        text: `${"?".repeat(200)}...`,
        kind: "just-confirm",
        firstAskedAt: later,
      },
    ]);
    expect([shell.openQuestions.length, shell.openQuestionCount]).toEqual([3, 12]);
    expect(shellQuestions({ ...empty, possibleQuestionAt: earlier }, null)).toStrictEqual({
      openQuestions: [],
      openQuestionCount: 0,
      possibleQuestionAt: earlier,
    });
  });

  it("leaves out a question the newest reply no longer asks", () => {
    const openQuestions = [
      { ...deploy, firstAskedAt: earlier, runId: firstRun },
      { ...preview, firstAskedAt: later, runId: nextRun },
    ];
    const shell = shellQuestions(
      { ...empty, openQuestions },
      { runId: nextRun, requestedAt: later, completedAt: later },
    );
    expect(shell.openQuestions.map(({ key }) => key)).toEqual([preview.key]);
    expect(shell.openQuestionCount).toBe(1);
  });
});
