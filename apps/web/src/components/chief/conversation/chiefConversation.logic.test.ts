import { EnvironmentId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefCard, ChiefProfile, ChiefSnapshot } from "@t3tools/contracts/chief";
import { describe, expect, it } from "vite-plus/test";

import {
  answerTaken,
  chiefQuietRuns,
  decideSend,
  placeTimelineParts,
  repeatsCard,
  shownQuestion,
  type TimelineMessage,
} from "./chiefConversation.logic";

const environmentId = EnvironmentId.make("server");
const at = (time: string) => `2026-01-02T${time}:00.000Z`;

const card = (fields: Partial<ChiefCard> = {}): ChiefCard => ({
  id: "tests",
  kind: "question",
  workspaceId: null,
  from: "Compare four models",
  short: "Rerun nine tests?",
  text: "Spend $17 to rerun nine tests?",
  why: "Nine of them ran with old settings.",
  options: [
    { key: "rerun", label: "Rerun them", means: ["run them again"] },
    { key: "leave", label: "Leave them out", means: ["leave them"] },
  ],
  otherwise: null,
  askAgainAt: at("18:00"),
  irreversible: false,
  refs: [],
  askedAt: at("09:00"),
  status: "open",
  laterUntil: null,
  answer: null,
  always: null,
  draft: null,
  ...fields,
});

const answer = (fields: Partial<NonNullable<ChiefCard["answer"]>> = {}) => ({
  by: "person" as const,
  kind: "option" as const,
  optionKey: "leave",
  text: null,
  at: at("10:00"),
  ...fields,
});

it("uses recorded agent wakes only while quiet mode is on", () => {
  const profile: ChiefProfile = {
    on: true,
    createdAt: at("09:00"),
    maySettings: true,
    notify: "questions",
  };
  const snapshot = {
    profile,
    wakes: [
      { runId: RunId.make("routine"), class: "muted" },
      { runId: RunId.make("question"), class: "question" },
      { runId: RunId.make("unclassified"), class: null },
      { runId: RunId.make("person"), class: "answer" },
    ],
  } satisfies Pick<ChiefSnapshot, "profile" | "wakes">;
  expect([...chiefQuietRuns(snapshot)]).toEqual([
    ["routine", "muted"],
    ["question", "question"],
    ["unclassified", null],
  ]);
  for (const full of [
    null,
    { profile },
    { profile, wakes: [] },
    { ...snapshot, profile: { ...profile, quiet: false } },
  ]) {
    expect(chiefQuietRuns(full).size).toBe(0);
  }
});

describe("shownQuestion", () => {
  const first = card({ id: "first" });
  const second = card({ id: "second" });

  it("keeps the question on screen when a more urgent one arrives", () => {
    expect(shownQuestion([first, second], [null, "second"])?.id).toBe("second");
  });

  it("moves to the next question once the shown one is gone", () => {
    expect(shownQuestion([second], [null, "first"])?.id).toBe("second");
    expect(shownQuestion([], ["first"])).toBeNull();
  });
});

describe("decideSend", () => {
  const decide = (
    line: string,
    fields: {
      shownForMs?: number;
      answering?: boolean;
      irreversible?: boolean;
      lineIsOlder?: boolean;
      confirmingForMs?: number;
    } = {},
  ) =>
    decideSend({
      question: {
        card: card({ irreversible: fields.irreversible ?? false }),
        shownForMs: fields.shownForMs ?? 60_000,
        lineIsOlder: fields.lineIsOlder ?? false,
        confirmingForMs: fields.confirmingForMs ?? null,
      },
      line,
      answering: fields.answering ?? false,
    });

  it("answers with the option the line means, in the person's words", () => {
    expect(decide(" Leave them ")).toEqual({
      kind: "answer",
      answer: { kind: "option", optionKey: "leave", text: "Leave them" },
    });
  });

  it("records a typed number as the option, not as the number", () => {
    expect(decide("1")).toEqual({
      kind: "answer",
      answer: { kind: "option", optionKey: "rerun", text: null },
    });
  });

  it("hands the choice back", () => {
    expect(decide("you decide")).toEqual({
      kind: "answer",
      answer: { kind: "you-decide", optionKey: null, text: "you decide" },
    });
  });

  it.each(["leave them until Monday", "rerun", "3", "why?", ""])(
    "sends %j to Chief as a message",
    (line) => expect(decide(line)).toEqual({ kind: "message" }),
  );

  it("sends everything as a message when no question is shown", () => {
    expect(decideSend({ question: null, line: "leave them", answering: false })).toEqual({
      kind: "message",
    });
  });

  it("holds an answer for a question that only just appeared, but not a message", () => {
    expect(decide("leave them", { shownForMs: 100 })).toEqual({ kind: "hold" });
    expect(decide("what is this about?", { shownForMs: 100 })).toEqual({ kind: "message" });
  });

  it.each([
    ["an answer that cannot be undone", { irreversible: true }],
    ["a line typed before the question was there", { lineIsOlder: true }],
  ])("sends %s only when it is sent a second time", (_, fields) => {
    for (const line of ["1", "leave them", "you decide"]) {
      expect(decide(line, fields)).toEqual({ kind: "confirm" });
      expect(decide(line, { ...fields, confirmingForMs: 100 })).toEqual({ kind: "hold" });
      expect(decide(line, { ...fields, confirmingForMs: 1000 }).kind).toBe("answer");
    }
    expect(decide("why?", fields)).toEqual({ kind: "message" });
  });

  it("holds a second send while an answer is on its way", () => {
    expect(decide("leave them", { answering: true })).toEqual({ kind: "hold" });
  });
});

describe("repeatsCard", () => {
  const told = {
    id: "chief-tell:thread-chief:chief-answer:1",
    text: "From Build · Rerun nine tests? (tests)\nAnswered by person · leave",
  };

  it("is true for what Chief is told about a question the chat shows", () => {
    expect(repeatsCard(told, [card()])).toBe(true);
    expect(repeatsCard(told, null)).toBe(true);
    const withHiddenId = {
      ...told,
      text: "From Build · Rerun nine tests?\nAnswered by person · Leave them out\n\n[chief-card]: <tests>",
    };
    expect(repeatsCard(withHiddenId, [card()])).toBe(true);
    expect(repeatsCard(withHiddenId, [card({ id: "review" })])).toBe(false);
  });

  it("is false once the question is no longer shown, and for anything else", () => {
    expect(repeatsCard(told, [card({ id: "review" })])).toBe(false);
    const verdict = { ...told, text: "Notes (thread-other)\nIt doesn't work\nThe title is lost" };
    expect(repeatsCard(verdict, [card()])).toBe(false);
    expect(repeatsCard({ ...told, id: "message:1" }, [card()])).toBe(false);
  });
});

describe("answerTaken", () => {
  const sent = { kind: "option" as const, optionKey: "leave", text: "leave them" };

  it("is true once the server holds this answer", () => {
    expect(answerTaken(card({ status: "answered", answer: answer() }), sent)).toBe(true);
  });

  it("is false when the question was overtaken or answered another way", () => {
    expect(answerTaken(card({ status: "overtaken" }), sent)).toBe(false);
    expect(
      answerTaken(card({ status: "answered", answer: answer({ optionKey: "rerun" }) }), sent),
    ).toBe(false);
    expect(answerTaken(card({ status: "acted", answer: answer({ by: "time" }) }), sent)).toBe(
      false,
    );
  });
});

describe("placeTimelineParts", () => {
  const messages: ReadonlyArray<TimelineMessage> = [
    { id: "u1", role: "user", runId: "r1", at: at("09:00") },
    { id: "a1-early", role: "assistant", runId: "r1", at: at("09:01") },
    { id: "a1", role: "assistant", runId: "r1", at: at("09:05") },
    { id: "u2", role: "user", runId: "r2", at: at("11:00") },
  ];
  const place = (fields: Partial<Parameters<typeof placeTimelineParts>[0]> = {}) => {
    const placed = placeTimelineParts({
      messages,
      handedOn: [],
      rides: [],
      cards: [],
      finished: [],
      since: null,
      timeZone: "UTC",
      hasMoreHistory: false,
      ...fields,
    });
    return Object.fromEntries(
      Array.from(placed, ([id, parts]) => [id, parts.map(({ key }) => key)]),
    );
  };
  const thread = (id: string) => ({ environmentId, threadId: ThreadId.make(id) });
  const done = (id: string, time: string) => ({ id, at: time, title: id, ...thread(id) });

  it("puts handed-on work under the reply to its message, or the message until there is one", () => {
    const handedOn = [
      { messageId: MessageId.make("u1"), at: at("09:02"), threads: [thread("one")] },
      { messageId: MessageId.make("u2"), at: at("11:01"), threads: [thread("two")] },
    ];
    expect(place({ handedOn })).toEqual({ a1: ["handed-on:u1"], u2: ["handed-on:u2"] });
  });

  it("puts messages that came along under the reply of that turn, or where a silent turn was", () => {
    const rides = ["r1", "r2"].map((id) => ({ runId: RunId.make(id), at: at("11:02"), chats: 2 }));
    expect(place({ rides })).toEqual({ a1: ["ride:r1"], u2: ["ride:r2"] });
  });

  it("puts an answered question after what was said before the answer", () => {
    const cards = [
      card({ id: "ten", status: "answered", answer: answer({ at: at("10:00") }) }),
      card({ id: "early", status: "acted", answer: answer({ by: "time", at: at("09:03") }) }),
      card({ id: "still-open" }),
    ];
    expect(place({ cards })).toEqual({ u1: ["answered:early"], a1: ["answered:ten"] });
  });

  it("folds what finished since the person last read, in days, at that point", () => {
    const finished = [
      done("before", at("08:00")),
      done("today", at("12:00")),
      done("tomorrow", "2026-01-03T09:00:00.000Z"),
    ];
    const parts = placeTimelineParts({
      messages,
      handedOn: [],
      rides: [],
      cards: [],
      finished,
      since: at("10:00"),
      timeZone: "UTC",
      hasMoreHistory: false,
    }).get("a1");
    expect(parts).toMatchObject([
      {
        kind: "finished",
        since: at("10:00"),
        days: [
          { day: "2026-01-02", items: [{ id: "today" }] },
          { day: "2026-01-03", items: [{ id: "tomorrow" }] },
        ],
      },
    ]);
  });

  it("shows no fold when nothing finished since, or the person was never here", () => {
    const finished = [done("today", at("12:00"))];
    expect(place({ finished, since: at("13:00") })).toEqual({});
    expect(place({ finished, since: null })).toEqual({});
  });

  it("leaves out what belongs to messages that are not loaded yet", () => {
    const cards = [card({ status: "answered", answer: answer({ at: at("07:00") }) })];
    expect(place({ cards, hasMoreHistory: true })).toEqual({});
    expect(place({ cards })).toEqual({ u1: ["answered:tests"] });
  });
});
