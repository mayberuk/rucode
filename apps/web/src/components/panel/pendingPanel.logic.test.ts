import { PendingInboxItem } from "@t3tools/contracts/pendingRequestInbox";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  buildAnswer,
  canSend,
  cardMode,
  initialPanelState,
  isOptionSelected,
  panelReducer,
  parsePanelParams,
  toggleOption,
  visibleItems,
  type PanelDraft,
} from "./pendingPanel.logic";

const decodeItem = Schema.decodeUnknownSync(PendingInboxItem);

interface WireQuestion {
  readonly id: string;
  readonly multiSelect?: boolean;
  readonly options: ReadonlyArray<string | { readonly label: string; readonly value: string }>;
}

function questionsItem(
  requestId: string,
  questions: ReadonlyArray<WireQuestion>,
  { answerable = true, createdAt = "2026-12-14T18:00:00.000Z" } = {},
) {
  return decodeItem({
    threadId: "thread-1",
    requestId,
    projectName: "rucode",
    threadTitle: "Ship the panel",
    createdAt,
    answerable,
    prompt: {
      type: "questions",
      questions: questions.map((question) => ({
        id: question.id,
        header: "Header",
        question: `Question ${question.id}?`,
        multiSelect: question.multiSelect ?? false,
        options: question.options.map((option) =>
          typeof option === "string" ? { label: option, value: option } : option,
        ),
      })),
    },
  });
}

function approvalItem(requestId: string, { answerable = true } = {}) {
  return decodeItem({
    threadId: "thread-1",
    requestId,
    projectName: "rucode",
    threadTitle: "Ship the panel",
    createdAt: "2026-12-14T18:00:00.000Z",
    answerable,
    prompt: {
      type: "approval",
      requestKind: "command",
      prompt: "Run vp test?",
      reason: null,
    },
  });
}

function questionOf(item: PendingInboxItem, index = 0) {
  if (item.prompt.type !== "questions") throw new Error("not a question item");
  return item.prompt.questions[index]!;
}

function pick(item: PendingInboxItem, picks: ReadonlyArray<[number, string]>): PanelDraft {
  return picks.reduce<PanelDraft>(
    (draft, [index, value]) => toggleOption(draft, questionOf(item, index), value),
    {},
  );
}

describe("parsePanelParams", () => {
  it.each([
    ["/panel?look=morning#token=abc.def", { token: "abc.def", look: "morning", scale: 1.5 }],
    ["/panel?look=dusk#token=abc.def", { token: "abc.def", look: "dusk", scale: 1.5 }],
    ["/panel#token=abc.def", { token: "abc.def", look: "system", scale: 1.5 }],
    ["/panel?look=night#token=t", { token: "t", look: "morning", scale: 1.5 }],
    ["/panel?look=Dusk#token=t", { token: "t", look: "morning", scale: 1.5 }],
    ["/panel?look=#token=t", { token: "t", look: "morning", scale: 1.5 }],
    ["/panel?look=morning", { token: null, look: "morning", scale: 1.5 }],
    ["/panel?look=morning#token=", { token: null, look: "morning", scale: 1.5 }],
    ["/panel?look=morning#other=abc", { token: null, look: "morning", scale: 1.5 }],
    ["/panel?token=abc", { token: null, look: "system", scale: 1.5 }],
    [
      "/panel?look=morning&token=query#token=fragment",
      { token: "fragment", look: "morning", scale: 1.5 },
    ],
  ])("reads %s", (path, expected) => {
    expect(parsePanelParams(new URL(path, "http://192.168.8.10:3780"))).toEqual(expected);
  });

  it.each([
    ["1", 1],
    ["1.2", 1.2],
    ["2", 2],
    ["0.99", 1],
    ["0", 1],
    ["-1", 1],
    ["2.01", 2],
    ["3", 2],
    ["", 1.5],
    ["abc", 1.5],
    ["1.5x", 1.5],
    ["Infinity", 1.5],
  ])("clamps scale=%j to %d", (raw, expected) => {
    const url = new URL(`/panel?scale=${raw}#token=t`, "http://192.168.8.10:3780");
    expect(parsePanelParams(url).scale).toBe(expected);
  });
});

describe("cardMode", () => {
  it.each([
    [
      "one single-choice question",
      questionsItem("r", [{ id: "q", options: ["a", "b"] }]),
      "one-tap",
    ],
    [
      "one multi-select question",
      questionsItem("r", [{ id: "q", multiSelect: true, options: ["a", "b"] }]),
      "select-and-send",
    ],
    [
      "two single-choice questions",
      questionsItem("r", [
        { id: "q1", options: ["a"] },
        { id: "q2", options: ["b"] },
      ]),
      "select-and-send",
    ],
    ["an approval", approvalItem("r"), "approval"],
    [
      "a request the server marks not answerable",
      questionsItem("r", [{ id: "q", options: ["a"] }], { answerable: false }),
      "answer-in-rucode",
    ],
    [
      "an approval the server marks not answerable",
      approvalItem("r", { answerable: false }),
      "answer-in-rucode",
    ],
    [
      "an unanswerable request with an option-less question",
      questionsItem(
        "r",
        [
          { id: "q1", options: ["a"] },
          { id: "q2", options: [] },
        ],
        { answerable: false },
      ),
      "answer-in-rucode",
    ],
    [
      "an unanswerable request with no questions",
      questionsItem("r", [], { answerable: false }),
      "answer-in-rucode",
    ],
  ])("%s is %s", (_name, item, expected) => {
    expect(cardMode(item)).toBe(expected);
  });
});

describe("answers", () => {
  const single = questionsItem("r", [
    {
      id: "q",
      options: [
        { label: "Ship it", value: "ship" },
        { label: "Wait", value: "wait" },
      ],
    },
  ]);
  const multi = questionsItem("r", [{ id: "q", multiSelect: true, options: ["a", "b", "c"] }]);
  const twoQuestions = questionsItem("r", [
    { id: "scope", options: ["web", "mobile"] },
    { id: "checks", multiSelect: true, options: ["lint", "test"] },
  ]);

  it("sends a single choice as its option value, the latest pick replacing the earlier", () => {
    expect(canSend(single, {})).toBe(false);
    expect(buildAnswer(single, {})).toBeNull();
    const draft = pick(single, [
      [0, "ship"],
      [0, "wait"],
    ]);
    expect(canSend(single, draft)).toBe(true);
    expect(buildAnswer(single, draft)).toEqual({ type: "answers", answers: { q: "wait" } });
    expect(isOptionSelected(draft, questionOf(single), "ship")).toBe(false);
    expect(isOptionSelected(draft, questionOf(single), "wait")).toBe(true);
  });

  it("toggles multi-select options in tap order and needs at least one", () => {
    expect(canSend(multi, {})).toBe(false);
    const both = pick(multi, [
      [0, "c"],
      [0, "a"],
    ]);
    expect(buildAnswer(multi, both)).toEqual({ type: "answers", answers: { q: ["c", "a"] } });
    const one = toggleOption(both, questionOf(multi), "c");
    expect(buildAnswer(multi, one)).toEqual({ type: "answers", answers: { q: ["a"] } });
    const none = toggleOption(one, questionOf(multi), "a");
    expect(canSend(multi, none)).toBe(false);
    expect(buildAnswer(multi, none)).toBeNull();
  });

  it("answers every question of a request together, and only once each has a selection", () => {
    expect(canSend(twoQuestions, pick(twoQuestions, [[0, "web"]]))).toBe(false);
    expect(canSend(twoQuestions, pick(twoQuestions, [[1, "test"]]))).toBe(false);
    const draft = pick(twoQuestions, [
      [0, "mobile"],
      [1, "test"],
      [1, "lint"],
    ]);
    expect(buildAnswer(twoQuestions, draft)).toEqual({
      type: "answers",
      answers: { scope: "mobile", checks: ["test", "lint"] },
    });
  });

  it("ignores a value that is not one of the question's options", () => {
    const draft = pick(single, [[0, "Ship it"]]);
    expect(canSend(single, draft)).toBe(false);
    expect(buildAnswer(single, draft)).toBeNull();
  });

  it("builds no answers for an approval", () => {
    expect(canSend(approvalItem("r"), {})).toBe(false);
    expect(buildAnswer(approvalItem("r"), {})).toBeNull();
  });
});

describe("panelReducer", () => {
  const older = questionsItem("older", [{ id: "q", options: ["a"] }], {
    createdAt: "2026-12-14T18:00:00.000Z",
  });
  const newer = questionsItem("newer", [{ id: "q", options: ["a"] }], {
    createdAt: "2026-12-14T18:05:00.000Z",
  });
  const listed = (list: number, items: ReadonlyArray<PendingInboxItem>, at = 0) =>
    ({ type: "listed", list, result: { kind: "items", items }, checking: null, at }) as const;

  it("lists oldest first whatever order the list arrives in", () => {
    const state = panelReducer(initialPanelState, listed(1, [newer, older]));
    expect(visibleItems(state).map((item) => item.requestId)).toEqual(["older", "newer"]);
  });

  it("never lets a list that started earlier replace one that started later", () => {
    const latest = panelReducer(initialPanelState, listed(2, [older]));
    const afterStale = panelReducer(latest, listed(1, [older, newer]));
    expect(afterStale).toBe(latest);
  });

  it("drops an answered card only on a list started after the answer and applied after the hold", () => {
    const shown = panelReducer(panelReducer(initialPanelState, listed(1, [older, newer])), {
      type: "outcome",
      item: older,
      outcome: "answered",
      lastStartedList: 2,
      at: 1_000,
    });

    const inFlight = panelReducer(shown, listed(2, [newer], 3_000));
    expect(visibleItems(inFlight)).toEqual([older, newer]);

    const beforeHoldEnds = panelReducer(shown, listed(3, [newer], 2_999));
    expect(visibleItems(beforeHoldEnds)).toEqual([older, newer]);

    const afterStale = panelReducer(beforeHoldEnds, listed(2, [older], 3_000));
    expect(afterStale).toBe(beforeHoldEnds);

    const afterHoldEnds = panelReducer(afterStale, listed(4, [newer], 3_000));
    expect(visibleItems(afterHoldEnds)).toEqual([newer]);
    expect(afterHoldEnds.cards).toEqual({});
    expect(panelReducer(afterHoldEnds, listed(3, [older, newer], 3_001))).toBe(afterHoldEnds);
  });

  it("settles an unknown outcome as answered when the request is gone and as not sent when it is pending", () => {
    const base = panelReducer(initialPanelState, listed(1, [older, newer]));
    const sending = panelReducer(base, {
      type: "sending",
      key: "thread-1\u0000older",
      decision: null,
    });
    const gone = panelReducer(sending, { ...listed(2, [newer]), checking: older });
    expect(gone.cards).toEqual({
      [`thread-1\u0000older`]: {
        status: "answered",
        item: older,
        shownAfterList: 2,
        keepUntil: 2_000,
      },
    });
    const pending = panelReducer(sending, { ...listed(2, [older, newer]), checking: older });
    expect(pending.cards).toEqual({ [`thread-1\u0000older`]: { status: "notSent" } });
    const unreachable = panelReducer(sending, {
      type: "listed",
      list: 2,
      result: { kind: "unreachable" },
      checking: older,
    });
    expect(unreachable.view).toBe("unreachable");
    expect(unreachable.cards).toEqual({ [`thread-1\u0000older`]: { status: "notSent" } });
  });
});
