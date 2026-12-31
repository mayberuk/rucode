import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "../../../lib/storage";
import {
  commentMarkers,
  commentTraySummary,
  composeOutgoingPrompt,
  type HeldComment,
} from "./heldComments.logic";
import { useHeldCommentsStore } from "./heldCommentsStore";

const first: AssistantCitation = {
  version: 1,
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make("reply-a"),
  text: "First quote",
  start: 0,
  end: 11,
  prefix: "",
  suffix: "",
  comment: "Why?",
};
const second: AssistantCitation = {
  ...first,
  messageId: MessageId.make("reply-b"),
  text: "Next",
  end: 4,
  comment: "Keep this",
};
const { comment: _comment, ...quoteOnly } = first;
const firstLink =
  "[Assistant quote](t3-citation://v1/env/thread/reply-a?text=First+quote&start=0&end=11&prefix=&suffix=&comment=Why%3F)";
const secondLink =
  "[Assistant quote](t3-citation://v1/env/thread/reply-b?text=Next&start=0&end=4&prefix=&suffix=&comment=Keep+this)";
const quoteOnlyLink =
  "[Assistant quote](t3-citation://v1/env/thread/reply-a?text=First+quote&start=0&end=11&prefix=&suffix=)";
const held = [
  { id: "second", citation: second },
  { id: "first", citation: first },
] satisfies ReadonlyArray<HeldComment>;

describe("composeOutgoingPrompt", () => {
  it.each([
    [
      "all three parts",
      held,
      "1. yes\n2. no",
      "  Follow up\n",
      `${secondLink}\n${firstLink}\n\n1. yes\n2. no\n\n  Follow up\n`,
    ],
    ["comments only", held, "", "", `${secondLink}\n${firstLink}`],
    ["answers only", [], "1. yes", "", "1. yes"],
    ["typed text only", [], "", "  Keep the spaces.\r\n\t", "  Keep the spaces.\r\n\t"],
    ["whitespace-only typed text", [], "", " \t\n", " \t\n"],
    ["comments and answers", held, "1. no", "", `${secondLink}\n${firstLink}\n\n1. no`],
    ["comments and typed text", held, "", "Ask", `${secondLink}\n${firstLink}\n\nAsk`],
    ["answers and typed text", [], "1. no", "Ask", "1. no\n\nAsk"],
    ["all parts empty", [], "", "", ""],
  ] as const)("composes %s", (_name, comments, answersBlock, typed, expected) => {
    expect(composeOutgoingPrompt({ comments, answersBlock, typed })).toBe(expected);
  });

  it.each([
    ["missing", quoteOnly, quoteOnlyLink],
    ["empty", { ...first, comment: "" }, quoteOnlyLink],
    ["whitespace-only", { ...first, comment: " \n " }, quoteOnlyLink],
    ["padded", { ...first, comment: "  Why?\n" }, firstLink],
  ] as const)("serializes a citation with a %s comment", (_name, citation, expected) => {
    expect(
      composeOutgoingPrompt({ comments: [{ id: "a", citation }], answersBlock: "", typed: "" }),
    ).toBe(expected);
  });

  it("retains identical links from distinct tray entries", () => {
    expect(
      composeOutgoingPrompt({
        comments: [
          { id: "a", citation: first },
          { id: "b", citation: first },
        ],
        answersBlock: "",
        typed: "",
      }),
    ).toBe(`${firstLink}\n${firstLink}`);
  });
});

const userOneAt = "2026-01-01T00:00:01Z";
const userTwoAt = "2026-01-01T00:00:02Z";
const streamingAt = "2026-01-01T00:00:03Z";
const finishedAt = "2026-01-01T00:00:04Z";
const laterAt = "2026-01-01T00:00:05Z";
const userOne = {
  id: "user-one",
  role: "user",
  text: `About ${secondLink}, and ${firstLink}`,
  createdAt: userOneAt,
  finished: true,
} as const;
const userTwo = {
  id: "user-two",
  role: "user",
  text: quoteOnlyLink,
  createdAt: userTwoAt,
  finished: true,
} as const;
const streaming = {
  id: "streaming",
  role: "assistant",
  text: "Working…",
  createdAt: streamingAt,
  finished: false,
} as const;
const finished = {
  id: "finished",
  role: "assistant",
  text: "Done",
  createdAt: finishedAt,
  finished: true,
} as const;

describe("commentMarkers", () => {
  it("returns no markers for an empty tray and timeline", () => {
    expect(commentMarkers({ held: [], messages: [] })).toStrictEqual([]);
  });

  it("keeps held order and restarts numbering in each user message", () => {
    expect(commentMarkers({ held, messages: [userOne, userTwo] })).toStrictEqual([
      { citation: second, number: 1, state: "held", heldId: "second" },
      { citation: first, number: 2, state: "held", heldId: "first" },
      { citation: second, number: 1, state: "sent", userMessageId: "user-one", sentAt: userOneAt },
      { citation: first, number: 2, state: "sent", userMessageId: "user-one", sentAt: userOneAt },
      {
        citation: quoteOnly,
        number: 1,
        state: "sent",
        userMessageId: "user-two",
        sentAt: userTwoAt,
      },
    ]);
  });

  it("ignores malformed links and numbers identical valid links separately", () => {
    const malformed =
      "[Assistant quote](t3-citation://v1/env/thread/reply-a?text=First+quote&start=0&prefix=&suffix=)";
    const message = { ...userOne, text: `${malformed}\n${firstLink}\n${firstLink}` };
    expect(commentMarkers({ held: [], messages: [message] })).toStrictEqual([
      { citation: first, number: 1, state: "sent", userMessageId: "user-one", sentAt: userOneAt },
      { citation: first, number: 2, state: "sent", userMessageId: "user-one", sentAt: userOneAt },
    ]);
  });

  it("ignores plain user messages and citation links written by the assistant", () => {
    const messages = [
      { ...userOne, text: "Plain reply" },
      { ...finished, text: firstLink },
    ];
    expect(commentMarkers({ held: [], messages })).toStrictEqual([]);
  });

  it("uses the first later finished assistant message for each user message", () => {
    const messages = [
      userOne,
      streaming,
      finished,
      userTwo,
      { ...finished, id: "later", createdAt: laterAt },
    ];
    expect(commentMarkers({ held: [], messages })).toStrictEqual([
      {
        citation: second,
        number: 1,
        state: "answered",
        userMessageId: "user-one",
        sentAt: userOneAt,
        answeredAt: finishedAt,
      },
      {
        citation: first,
        number: 2,
        state: "answered",
        userMessageId: "user-one",
        sentAt: userOneAt,
        answeredAt: finishedAt,
      },
      {
        citation: quoteOnly,
        number: 1,
        state: "answered",
        userMessageId: "user-two",
        sentAt: userTwoAt,
        answeredAt: laterAt,
      },
    ]);
  });

  it("answers consecutive user messages with the same later finished reply", () => {
    const messages = [{ ...userOne, text: firstLink }, userTwo, finished];
    expect(commentMarkers({ held: [], messages })).toStrictEqual([
      {
        citation: first,
        number: 1,
        state: "answered",
        userMessageId: "user-one",
        sentAt: userOneAt,
        answeredAt: finishedAt,
      },
      {
        citation: quoteOnly,
        number: 1,
        state: "answered",
        userMessageId: "user-two",
        sentAt: userTwoAt,
        answeredAt: finishedAt,
      },
    ]);
  });

  it("uses timeline order when message timestamps disagree", () => {
    const messages = [
      userTwo,
      { ...userOne, text: firstLink },
      { ...finished, createdAt: userOneAt },
    ];
    expect(commentMarkers({ held: [], messages })).toStrictEqual([
      {
        citation: quoteOnly,
        number: 1,
        state: "answered",
        userMessageId: "user-two",
        sentAt: userTwoAt,
        answeredAt: userOneAt,
      },
      {
        citation: first,
        number: 1,
        state: "answered",
        userMessageId: "user-one",
        sentAt: userOneAt,
        answeredAt: userOneAt,
      },
    ]);
  });

  it.each([
    ["no later assistant", [{ ...userOne, text: firstLink }]],
    ["a streaming assistant", [{ ...userOne, text: firstLink }, streaming]],
    [
      "an earlier finished assistant",
      [
        { ...finished, createdAt: "2026-01-01T00:00:00Z" },
        { ...userOne, text: firstLink },
      ],
    ],
  ] as const)("keeps a citation sent with %s", (_name, messages) => {
    expect(commentMarkers({ held: [], messages })).toStrictEqual([
      { citation: first, number: 1, state: "sent", userMessageId: "user-one", sentAt: userOneAt },
    ]);
  });
});

describe("commentTraySummary", () => {
  it("counts an empty tray", () => {
    expect(commentTraySummary([])).toStrictEqual({ comments: 0, replies: 0 });
  });

  it("counts replies by source across threads and environments", () => {
    const comments = [
      ...held,
      { id: "another-passage", citation: { ...first, text: "A", start: 12, end: 13 } },
      { id: "another-thread", citation: { ...first, threadId: ThreadId.make("other") } },
      {
        id: "another-environment",
        citation: { ...first, environmentId: EnvironmentId.make("remote") },
      },
    ];
    expect(commentTraySummary(comments)).toStrictEqual({ comments: 5, replies: 4 });
  });
});

const thread = "env:thread";
const otherThread = "remote:thread";
const firstId = "00000000-0000-4000-8000-000000000001";
const secondId = "00000000-0000-4000-8000-000000000002";
const thirdId = "00000000-0000-4000-8000-000000000003";

function seedTray() {
  const comments = [
    { id: firstId, citation: first },
    { id: secondId, citation: second },
    { id: thirdId, citation: quoteOnly },
  ];
  useHeldCommentsStore.setState({ byThread: { [thread]: comments } });
  return useHeldCommentsStore.getState();
}

describe("useHeldCommentsStore", () => {
  beforeEach(() => {
    useHeldCommentsStore.setState({ byThread: {} });
  });

  it("appends duplicate sources with a unique returned UUID and allows an empty comment", () => {
    using uuid = vi
      .spyOn(crypto, "randomUUID")
      .mockReturnValueOnce(firstId)
      .mockReturnValueOnce(secondId);
    const { add } = useHeldCommentsStore.getState();
    expect(add(thread, quoteOnly)).toBe(firstId);
    expect(add(thread, quoteOnly)).toBe(secondId);
    expect(uuid.mock.calls).toStrictEqual([[], []]);
    expect(useHeldCommentsStore.getState().byThread).toStrictEqual({
      [thread]: [
        { id: firstId, citation: quoteOnly },
        { id: secondId, citation: quoteOnly },
      ],
    });
  });

  it("adds a draft on plain HTTP where crypto.randomUUID is unavailable", () => {
    const getRandomValues = vi.fn(() => new Uint8Array(16));
    vi.stubGlobal("crypto", { getRandomValues });
    try {
      const id = "00000000-0000-4000-8000-000000000000";
      expect(useHeldCommentsStore.getState().add(thread, first)).toBe(id);
      expect(getRandomValues.mock.calls).toStrictEqual([[new Uint8Array(16)]]);
      expect(useHeldCommentsStore.getState().byThread).toStrictEqual({
        [thread]: [{ id, citation: first }],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("updates one comment without changing its source, ID or position", () => {
    seedTray().update(thread, firstId, "  Check this\n");
    expect(useHeldCommentsStore.getState().byThread).toStrictEqual({
      [thread]: [
        { id: firstId, citation: { ...first, comment: "Check this" } },
        { id: secondId, citation: second },
        { id: thirdId, citation: quoteOnly },
      ],
    });
  });

  it("retains the draft when its comment is cleared", () => {
    seedTray().update(thread, firstId, "");
    expect(useHeldCommentsStore.getState().byThread).toStrictEqual({
      [thread]: [
        { id: firstId, citation: quoteOnly },
        { id: secondId, citation: second },
        { id: thirdId, citation: quoteOnly },
      ],
    });
  });

  it.each([
    [
      "first to last",
      firstId,
      2,
      [
        { citation: second, number: 1, state: "held", heldId: secondId },
        { citation: quoteOnly, number: 2, state: "held", heldId: thirdId },
        { citation: first, number: 3, state: "held", heldId: firstId },
      ],
    ],
    [
      "last to first",
      thirdId,
      0,
      [
        { citation: quoteOnly, number: 1, state: "held", heldId: thirdId },
        { citation: first, number: 2, state: "held", heldId: firstId },
        { citation: second, number: 3, state: "held", heldId: secondId },
      ],
    ],
    [
      "last to middle",
      thirdId,
      1,
      [
        { citation: first, number: 1, state: "held", heldId: firstId },
        { citation: quoteOnly, number: 2, state: "held", heldId: thirdId },
        { citation: second, number: 3, state: "held", heldId: secondId },
      ],
    ],
  ] as const)("renumbers held markers after moving %s", (_name, id, index, expected) => {
    seedTray().move(thread, id, index);
    expect(
      commentMarkers({ held: useHeldCommentsStore.getState().byThread[thread]!, messages: [] }),
    ).toStrictEqual(expected);
  });

  it.each([
    ["negative", -1],
    ["one past last", 3],
    ["fractional", 1.5],
    ["NaN", NaN],
    ["unchanged", 1],
  ] as const)("leaves the tray untouched for a %s destination", (_name, index) => {
    const before = seedTray();
    before.move(thread, secondId, index);
    expect(useHeldCommentsStore.getState().byThread).toBe(before.byThread);
  });

  it.each([
    ["update", thread, "missing"],
    ["update", otherThread, firstId],
    ["remove", thread, "missing"],
    ["remove", otherThread, firstId],
    ["move", thread, "missing"],
    ["move", otherThread, firstId],
    ["clear", otherThread, firstId],
  ] as const)("ignores %s on %s for %s when its target is missing", (action, key, id) => {
    const before = seedTray();
    if (action === "update") before.update(key, id, "Should not be added");
    if (action === "remove") before.remove(key, id);
    if (action === "move") before.move(key, id, 1);
    if (action === "clear") before.clear(key);
    expect(useHeldCommentsStore.getState().byThread).toBe(before.byThread);
  });

  it("removes one ID at a time and drops the thread entry after its final removal", () => {
    const { remove } = seedTray();
    remove(thread, firstId);
    expect(useHeldCommentsStore.getState().byThread).toStrictEqual({
      [thread]: [
        { id: secondId, citation: second },
        { id: thirdId, citation: quoteOnly },
      ],
    });
    remove(thread, secondId);
    remove(thread, thirdId);
    expect(useHeldCommentsStore.getState().byThread).toStrictEqual({});
  });

  it("clears only the requested thread", () => {
    useHeldCommentsStore.setState({
      byThread: { [thread]: held, [otherThread]: [{ id: thirdId, citation: quoteOnly }] },
    });
    useHeldCommentsStore.getState().clear(thread);
    expect(useHeldCommentsStore.getState().byThread).toStrictEqual({
      [otherThread]: [{ id: thirdId, citation: quoteOnly }],
    });
  });

  it("rehydrates separate trays with their saved IDs and order", async () => {
    vi.stubGlobal("window", { localStorage: createMemoryStorage() });
    using uuid = vi
      .spyOn(crypto, "randomUUID")
      .mockReturnValueOnce(firstId)
      .mockReturnValueOnce(secondId)
      .mockReturnValueOnce(thirdId);
    vi.resetModules();
    try {
      const before = await import("./heldCommentsStore");
      const { add, move } = before.useHeldCommentsStore.getState();
      add(thread, first);
      add(otherThread, quoteOnly);
      add(thread, second);
      move(thread, thirdId, 0);
      expect(uuid.mock.calls).toStrictEqual([[], [], []]);

      vi.resetModules();
      const after = await import("./heldCommentsStore");
      expect(after.useHeldCommentsStore.getState().byThread).toStrictEqual({
        [thread]: [
          { id: thirdId, citation: second },
          { id: firstId, citation: first },
        ],
        [otherThread]: [{ id: secondId, citation: quoteOnly }],
      });
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
