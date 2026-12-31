import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ChiefCard } from "@t3tools/contracts/chief";
import { mSource } from "gt-react";
import { expect, it } from "vite-plus/test";

import { noticeChanges, noticeResponse, openNotices, quietNow } from "./chiefNotifications.logic";

const at = "2026-12-20T09:00:00Z";
function question(overrides: Partial<ChiefCard> = {}): ChiefCard {
  return {
    id: "copies",
    kind: "question",
    workspaceId: "work",
    from: "Backup",
    short: "Archive?",
    text: "Archive the test copies?",
    why: "The drive is full.",
    options: [
      { key: "archive", label: "Archive", means: ["save them"] },
      { key: "keep", label: "Keep them", means: [] },
      { key: "ask", label: "Ask me tomorrow", means: [] },
      { key: "move", label: "Move them", means: [] },
    ],
    otherwise: { optionKey: "move", at },
    askAgainAt: null,
    irreversible: false,
    refs: [],
    askedAt: at,
    status: "open",
    laterUntil: null,
    answer: null,
    always: null,
    draft: null,
    ...overrides,
  };
}

const plan = (...cards: ChiefCard[]) =>
  openNotices({
    cards,
    notify: "questions",
    ready: [],
    workspace: () => "Work",
    m: mSource,
  });

it("announces once, updates changed text in place, and removes everything that left open", () => {
  const open = plan(question(), question());
  expect(noticeChanges(new Map(), open).show.map(({ input }) => input)).toEqual([
    {
      id: "copies",
      title: "Work",
      body: "Archive the test copies?",
      replyPlaceholder: "Reply",
      actions: [
        { key: "move", label: "Move them" },
        { key: "archive", label: "Archive" },
        { key: "keep", label: "Keep them" },
      ],
    },
  ]);
  expect(noticeChanges(open, plan(question()))).toEqual({ show: [], update: [], remove: [] });
  const changed = noticeChanges(open, plan(question({ text: "Archive today?" })));
  expect(changed.update.map(({ input }) => input.body)).toEqual(["Archive today?"]);
  expect(changed.remove).toEqual([]);
  for (const status of [
    "answered",
    "acted",
    "later",
    "hidden",
    "overtaken",
    "withdrawn",
  ] as const) {
    expect(noticeChanges(open, plan(question({ status }))).remove).toEqual(["copies"]);
  }
  expect(noticeChanges(open, plan()).remove).toEqual(["copies"]);
});

it.each([
  ["save them!", "option", "archive", null],
  ["Your call", "you-decide", null, null],
  ["  Only the oldest  ", "typed", null, "Only the oldest"],
])("matches a reply like the composer for %s", (reply, kind, optionKey, text) => {
  const notice = plan(question()).get("copies")!;
  expect(noticeResponse(notice, { id: "copies", kind: "reply", text: reply! })).toEqual({
    kind: "answer",
    input: { cardId: "copies", answer: { kind, optionKey, text } },
  });
});

it.each(["1", " 2 ", "3.", "#4", "2)"])(
  "refuses the bare number %s, whose option differs between the notice and Chief",
  (text) => {
    const notice = plan(question()).get("copies")!;
    expect(noticeResponse(notice, { id: "copies", kind: "reply", text })).toBeNull();
  },
);

it.each(["cancel", "no", "keep", "decline"])(
  "offers only Open for something irreversible, though an option is keyed %s",
  (key) => {
    const card = question({
      text: "Cancel the hosting plan?",
      irreversible: true,
      otherwise: null,
      askAgainAt: at,
      options: [
        { key, label: "Cancel the plan", means: [] },
        { key: "wait", label: "Wait", means: [] },
      ],
    });
    const notice = plan(card).get(card.id)!;
    expect(notice.input.actions.map(({ label }) => label)).toEqual(["Open"]);
    expect(notice.input.replyPlaceholder).toBeUndefined();
    for (const event of [
      { kind: "action", key },
      { kind: "action", key: "wait" },
      { kind: "reply", text: "Cancel the plan" },
    ] as const) {
      expect(noticeResponse(notice, { id: card.id, ...event })).toBeNull();
    }
  },
);

it("lets the person send a complete draft but cannot approve a cut-off message", () => {
  const draft = (length: number) =>
    plan(
      question({
        kind: "message",
        options: [],
        otherwise: null,
        draft: { to: "Kim", text: "x".repeat(length) },
      }),
    ).get("copies")!;
  const send = { id: "copies", kind: "action", key: "send" } as const;
  expect(noticeResponse(draft(178), send)).toEqual({ kind: "draft", input: { cardId: "copies" } });
  expect(draft(179).input.actions.map(({ label }) => label)).toEqual(["Open"]);
  expect(noticeResponse(draft(179), send)).toBeNull();
  expect(
    plan(question({ text: "x".repeat(179) }))
      .get("copies")!
      .input.actions.map(({ label }) => label),
  ).toEqual(["Open"]);
});

it("offers feedback for Chief's own ready work and only Open for ready work elsewhere", () => {
  const ready = {
    environmentId: EnvironmentId.make("here"),
    threadId: ThreadId.make("notes"),
    threadTitle: "Notes",
    what: "Notes can be edited",
    picture: "/preview.png",
    source: "report" as const,
    failed: false,
    how: null,
    link: null,
    installedOn: [],
    reportedAt: at,
    doneAt: null,
    agedOutAt: null,
    settled: false,
  };
  const input = {
    environmentId: ready.environmentId,
    cards: [],
    ready: [
      ready,
      { ...ready, environmentId: EnvironmentId.make("linked") },
      { ...ready, threadId: ThreadId.make("done"), doneAt: at },
    ],
    workspace: String,
    m: mSource,
  };
  expect(openNotices({ ...input, notify: "questions" }).size).toBe(0);
  const notices = openNotices({ ...input, notify: "questions-and-ready" });
  expect(notices.size).toBe(2);
  const [notice, linked] = [...notices.values()];
  expect(linked?.input.actions).toEqual([{ key: "open", label: "Open" }]);
  expect(linked?.input).not.toHaveProperty("replyPlaceholder");
  expect(
    noticeResponse(linked!, { kind: "reply", text: "It crashed.", id: linked!.input.id }),
  ).toBeNull();
  expect(notice?.picture).toBe("/preview.png");
  // A typed reply is recorded as "It doesn't work", so the field has to ask for that.
  expect(notice?.input.replyPlaceholder).toBe("What’s not right?");
  expect(noticeResponse(notice!, { kind: "action", key: "works", id: notice!.input.id })).toEqual({
    kind: "ready",
    environmentId: "here",
    input: { threadId: "notes", works: true },
  });
});

it("uses the server's clock for quiet hours, including midnight and the first minute of morning", () => {
  const settings = {
    phoneQuietHoursEnabled: true,
    phoneQuietHoursFrom: "22:00",
    phoneQuietHoursTo: "07:00",
  };
  const quiet = (time: string) =>
    quietNow(settings, new Date(`2026-12-01T${time}:00Z`), "America/Chicago");
  expect(quiet("03:59")).toBe(false);
  expect(quiet("04:00")).toBe(true);
  expect(quiet("12:59")).toBe(true);
  expect(quiet("13:00")).toBe(false);
});
