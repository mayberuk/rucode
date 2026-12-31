// oxlint-disable effecttsgo/global-date -- Fixed instants keep the date assertions exact.
import { describe, expect, it } from "@effect/vitest";
import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { NoteStatus } from "@t3tools/contracts/note";

import { parseNoteFile, rewriteNote } from "./noteFile.ts";
import {
  newNoteText,
  noteChanges,
  noteHistory,
  noteSaid,
  readNoteTicket,
  type NotePatch,
  type NoteTicket,
  type StoredNote,
} from "./noteTicket.ts";

const CREATED = "2026-12-01T09:00:00.000Z";
const CLOSED = "2026-12-03T09:00:00.000Z";
const NOW = "2026-12-10T09:00:00.000Z";

const DEFAULTS: NoteTicket = {
  said: null,
  saidAbove: null,
  someday: false,
  filling: false,
  source: null,
  also: [],
  writeUp: null,
  ask: null,
  history: [],
  comesBack: null,
  skips: 0,
  skippedOn: null,
  flag: false,
  blocks: null,
  picked: null,
  built: null,
  closedAt: null,
  joined: null,
  repeatOf: null,
  brokeAgain: null,
};

const parse = (text: string) =>
  parseNoteFile(text, { key: "2026-12-01-ab12cd34", modified: new Date(CREATED) });

const ticketOf = (...lines: ReadonlyArray<string>) =>
  readNoteTicket(parse(["---", "title: T", ...lines, "---", "Body\n"].join("\n")));

const stored = (text: string, closedAt: string | null = null): StoredNote => {
  const doc = parse(text);
  return { doc, ticket: readNoteTicket(doc), created: CREATED, closedAt };
};

describe("readNoteTicket", () => {
  it.each([
    ["no ticket", []],
    ["an empty ticket", ["ticket:"]],
    ["a ticket that is text", ["ticket: call Sam"]],
    ["a ticket that is a list", ["ticket: [1, 2]"]],
    [
      "a ticket whose every field is wrong",
      [
        "ticket:",
        "  said: 5",
        "  someday: maybe",
        "  filling: 1",
        "  source: { threadId: t }",
        "  also: nope",
        "  writeUp: { kind: rant, gist: g, want: w, where: h, done: [] }",
        "  ask: { question: q, line: gist, answers: [{ label: only, text: one }] }",
        "  history: { at: now }",
        "  comesBack: { type: date, day: tomorrow }",
        "  skips: -1",
        "  skippedOn: 5 Dec",
        "  flag: yes please",
        "  blocks: true",
        "  repeatOf: { key: a, state: maybe }",
        "  brokeAgain: { key: a, at: someday }",
        "  picked: thread-1",
        "  built: { url: https://example.com }",
        "  closedAt: last week",
        "  joined: [a]",
        "  chosen: title",
        "  outdated: maybe",
      ],
    ],
  ])("reads %s as defaults", (_name, lines) => {
    expect(ticketOf(...lines)).toEqual(DEFAULTS);
  });

  it("reads every field, and drops only the field or entry that is broken", () => {
    const source = [
      "threadId: thread-1",
      "messageId: message-1",
      "threadTitle: Study plan",
      `at: ${CREATED}`,
      "by: agent",
    ].join(", ");
    expect(
      ticketOf(
        "ticket:",
        "  said: my words",
        "  saidAbove: my",
        "  someday: true",
        "  filling: true",
        `  source: { ${source} }`,
        "  also:",
        `    - { key: a, text: again, source: null, at: ${CREATED} }`,
        "    - { key: b, text: no date, source: null, at: someday }",
        "    - just text",
        "  writeUp: { kind: idea, gist: g, want: w, where: h, done: [one, two, three] }",
        "  ask: broken",
        "  history:",
        `    - { at: ${CREATED}, event: opened }`,
        `    - { at: ${CREATED}, event: exploded }`,
        `    - { at: ${CLOSED}, event: closed }`,
        "  comesBack: { type: note, key: other, title: Other note }",
        "  skips: 2",
        "  skippedOn: 2026-12-05",
        "  flag: true",
        "  blocks: the release",
        "  repeatOf: { key: fixed, state: checking }",
        `  brokeAgain: { key: report, at: ${CREATED} }`,
        "  picked: { threadId: thread-2 }",
        "  built: { url: https://example.com/1, label: 'PR 1' }",
        "  closedAt: 2026-12-03T10:00:00+01:00",
        "  joined: parent",
        "  trustedReport: true",
        "  trustedClose: yes please",
        "  chosen: [title, colour, said]",
        "  outdated: true",
      ),
    ).toEqual({
      said: "my words",
      saidAbove: "my",
      someday: true,
      filling: true,
      source: {
        threadId: "thread-1",
        messageId: "message-1",
        threadTitle: "Study plan",
        at: CREATED,
        by: "agent",
      },
      also: [{ key: "a", text: "again", source: null, at: CREATED }],
      writeUp: { kind: "idea", gist: "g", want: "w", where: "h", done: ["one", "two", "three"] },
      ask: null,
      history: [
        { at: CREATED, event: "opened" },
        { at: CLOSED, event: "closed" },
      ],
      comesBack: { type: "note", key: "other", title: "Other note" },
      skips: 2,
      skippedOn: "2026-12-05",
      flag: true,
      blocks: "the release",
      repeatOf: { key: "fixed", state: "checking" },
      brokeAgain: { key: "report", at: CREATED },
      picked: { threadId: "thread-2" },
      built: { url: "https://example.com/1", label: "PR 1" },
      closedAt: CLOSED,
      joined: "parent",
      trustedReport: true,
      chosen: ["title", "said"],
      outdated: true,
    });
  });
});

describe("noteSaid", () => {
  it.each([
    ["the title alone when the body is empty", "---\ntitle: Fix it\n---\n", "Fix it"],
    [
      "the title, then the body",
      "---\ntitle: Fix it\n---\nLine one\n\nLine two\n",
      "Fix it\n\nLine one\n\nLine two\n",
    ],
    [
      "the body alone when its heading is the title",
      "Before\n\n# Ship it\n\nAfter\n",
      "Before\n\n# Ship it\n\nAfter\n",
    ],
    ["the body alone when the title is only the key", "Just a thought\n", "Just a thought\n"],
    [
      "the stored words and the body when nothing says how they relate",
      "---\ntitle: Tidy\nticket:\n  said: messy words\n---\nBody\n",
      "messy words\n\nBody\n",
    ],
    [
      "the stored words over a later title when they hold the body",
      "---\ntitle: Tidy\nticket:\n  said: messy words and Body\n---\nBody\n",
      "messy words and Body",
    ],
    [
      "the original title over an edited body",
      '---\ntitle: Tidy\nticket:\n  said: "messy\\n\\nb"\n  saidAbove: messy\n---\nnew words\n',
      "messy\n\nnew words\n",
    ],
    [
      "the stored words when the body was emptied",
      '---\ntitle: Tidy\nticket:\n  said: messy words\n  saidAbove: ""\n---\n',
      "messy words",
    ],
  ])("is %s", (_name, text, said) => {
    expect(noteSaid(stored(text))).toBe(said);
  });
});

describe("noteHistory", () => {
  it("is Opened alone for an open note without one, and adds Closed for a closed note", () => {
    const text = "---\ntitle: T\n---\n";
    expect(noteHistory(stored(text))).toEqual([{ at: CREATED, event: "opened" }]);
    expect(noteHistory(stored(text, CLOSED))).toEqual([
      { at: CREATED, event: "opened" },
      { at: CLOSED, event: "closed" },
    ]);
  });
});

describe("noteChanges", () => {
  const states: Record<NoteStatus, string> = {
    open: "open",
    "picked-up": "in-progress",
    closed: "done",
  };
  const picked = { threadId: ThreadId.make("thread-1") };
  const built = { url: "https://example.com/1", label: "PR 1" };
  const kept = { picked, built };
  const cleared = { picked: null, built: null };

  const repeatOf = { key: "fixed", state: "same" } as const;
  const brokeAgain = { key: "report", at: CREATED };

  it.each<{
    from: NoteStatus;
    to: NoteStatus;
    event: string | null;
    links: typeof kept | typeof cleared;
    /** Which of the two marks is still there afterwards. */
    repeats: boolean;
    broke: boolean;
  }>([
    {
      from: "open",
      to: "picked-up",
      event: "picked-up",
      links: kept,
      repeats: false,
      broke: true,
    },
    { from: "open", to: "closed", event: "closed", links: kept, repeats: false, broke: true },
    { from: "picked-up", to: "closed", event: "closed", links: kept, repeats: false, broke: true },
    {
      from: "picked-up",
      to: "open",
      event: "reopened",
      links: cleared,
      repeats: true,
      broke: false,
    },
    { from: "closed", to: "open", event: "reopened", links: cleared, repeats: true, broke: false },
    {
      from: "closed",
      to: "picked-up",
      event: "picked-up",
      links: kept,
      repeats: false,
      broke: true,
    },
    { from: "closed", to: "closed", event: null, links: kept, repeats: true, broke: true },
    { from: "picked-up", to: "picked-up", event: null, links: kept, repeats: true, broke: true },
  ])("moves $from to $to, adding $event", ({ from, to, event, links, repeats, broke }) => {
    const closedLine = from === "closed" ? [`  closedAt: ${CLOSED}`] : [];
    const before = stored(
      [
        "---",
        "title: T",
        `state: ${states[from]}`,
        "ticket:",
        "  picked: { threadId: thread-1 }",
        "  built: { url: https://example.com/1, label: PR 1 }",
        "  repeatOf: { key: fixed, state: same }",
        `  brokeAgain: { key: report, at: ${CREATED} }`,
        "  history:",
        `    - { at: ${CREATED}, event: opened }`,
        ...closedLine,
        "---",
        "",
      ].join("\n"),
      from === "closed" ? CLOSED : null,
    );
    const after = parse(rewriteNote(before.doc, noteChanges(before, { status: to }, NOW)));
    expect(after.fields.state).toBe(states[to]);
    expect(after.fields.updated).toBe(NOW);
    expect(readNoteTicket(after)).toEqual({
      ...DEFAULTS,
      ...links,
      repeatOf: repeats ? repeatOf : null,
      brokeAgain: broke ? brokeAgain : null,
      history: [{ at: CREATED, event: "opened" }, ...(event === null ? [] : [{ at: NOW, event }])],
      closedAt: to !== "closed" ? null : from === "closed" ? CLOSED : NOW,
    });
  });

  const moved = (state: string, history: ReadonlyArray<string>) =>
    stored(
      [
        "---",
        "title: T",
        `state: ${state}`,
        "ticket:",
        "  built: { url: https://example.com/1, label: PR 1 }",
        "  history:",
        ...history.map((event) => `    - { at: ${CREATED}, event: ${event} }`),
        "---",
        "",
      ].join("\n"),
    );

  it.each<{
    state: string;
    history: ReadonlyArray<string>;
    patch: NotePatch;
    events: ReadonlyArray<string>;
    builtAfter: typeof built | null;
  }>([
    {
      state: "done",
      history: ["opened", "closed"],
      patch: { status: "picked-up", cause: "broke-again" },
      events: ["opened", "closed", "broke-again"],
      builtAfter: null,
    },
    {
      state: "in-progress",
      history: ["opened", "picked-up"],
      patch: { status: "open", cause: "stopped" },
      events: ["opened", "picked-up", "stopped"],
      builtAfter: null,
    },
    {
      state: "in-progress",
      history: ["opened", "picked-up"],
      patch: { status: "open", cause: "start-failed" },
      events: ["opened"],
      builtAfter: null,
    },
    {
      state: "open",
      history: ["opened", "reopened"],
      patch: { status: "open", cause: "start-failed" },
      events: ["opened", "reopened"],
      builtAfter: null,
    },
  ])(
    "from $state, $patch.cause leaves the history $events",
    ({ state, history, patch, events, builtAfter }) => {
      const before = moved(state, history);
      const text = rewriteNote(before.doc, noteChanges(before, patch, NOW));
      const after = readNoteTicket(parse(text));
      expect(after.history.map((entry) => entry.event)).toEqual(events);
      expect(after.built).toEqual(builtAfter);
      expect(text).not.toContain("cause");
    },
  );

  it("keeps the trusted mark of a closing only until the next change of status or fix", () => {
    const apply = (note: StoredNote, patch: NotePatch) =>
      stored(rewriteNote(note.doc, noteChanges(note, patch, NOW)));
    const open = stored("---\ntitle: T\n---\n");
    const closed = apply(open, { status: "closed", trustedClose: true });
    expect(closed.ticket.trustedClose).toBe(true);
    expect(apply(closed, { title: "Renamed" }).ticket.trustedClose).toBe(true);

    expect(apply(closed, { built }).ticket.trustedClose).toBeUndefined();
    const reopened = apply(closed, { status: "open" });
    expect(reopened.ticket.trustedClose).toBeUndefined();
    expect(apply(reopened, { status: "closed" }).ticket.trustedClose).toBeUndefined();
    expect(apply(open, { status: "open", trustedClose: true }).ticket.trustedClose).toBeUndefined();
  });

  it("undoes a start of a note that had no stored history", () => {
    const fresh = stored("---\ntitle: T\n---\n");
    const started = stored(
      rewriteNote(fresh.doc, noteChanges(fresh, { status: "picked-up" }, NOW)),
    );
    const undone = rewriteNote(
      started.doc,
      noteChanges(started, { status: "open", cause: "start-failed" }, NOW),
    );
    expect(readNoteTicket(parse(undone)).history).toEqual([{ at: CREATED, event: "opened" }]);
  });

  it("undoes a start without touching the history entries a person typed", () => {
    const text = [
      "---",
      "title: T",
      "state: open",
      "ticket:",
      "  history:",
      "    # from the phone",
      `    - { at: ${CREATED}, event: opened }`,
      `    - { at: ${CREATED}, event: called }`,
      "    - { at: last tuesday, event: closed }",
      "---",
      "",
    ].join("\n");
    const before = stored(text);
    const started = stored(
      rewriteNote(before.doc, noteChanges(before, { status: "picked-up" }, NOW)),
    );
    expect(readNoteTicket(started.doc).history.map((entry) => entry.event)).toEqual([
      "opened",
      "picked-up",
    ]);
    const undone = rewriteNote(
      started.doc,
      noteChanges(started, { status: "open", cause: "start-failed" }, NOW),
    );
    expect(undone).toContain("# from the phone");
    expect(undone).toContain("event: called");
    expect(undone).toContain("at: last tuesday");
    expect(undone).not.toContain("picked-up");
    expect(readNoteTicket(parse(undone)).history).toEqual([{ at: CREATED, event: "opened" }]);
  });

  it("adds and removes repeats without touching the entries a person broke or commented", () => {
    const first = { key: "a", text: "one", source: null, at: CREATED };
    const second = {
      key: "b",
      text: "two\nlines",
      source: {
        threadId: ThreadId.make("thread-1"),
        messageId: MessageId.make("message-1"),
        threadTitle: "Plan",
        at: CREATED,
        by: "user",
      },
      at: NOW,
    } as const;
    const before = stored(
      [
        "---",
        "title: T",
        "ticket:",
        "  also:",
        `    - { key: a, text: one, source: null, at: ${CREATED} } # from the train`,
        "    - half a thought",
        "---",
        "",
      ].join("\n"),
    );
    const grown = rewriteNote(before.doc, noteChanges(before, { also: [first, second] }, NOW));
    expect(grown).toContain("# from the train\n    - half a thought\n");
    expect(readNoteTicket(parse(grown)).also).toEqual([first, second]);

    const shrunk = rewriteNote(
      stored(grown).doc,
      noteChanges(stored(grown), { also: [second] }, NOW),
    );
    expect(readNoteTicket(parse(shrunk)).also).toEqual([second]);
    expect(shrunk).toContain("# from the train");
    expect(shrunk).toContain("- half a thought");
  });
});

describe("newNoteText", () => {
  it.each([
    ["one short line is all title", "Fix the login", { title: "Fix the login", body: "" }],
    [
      "more than one line keeps every word in the body",
      "\n  Fix the login\r\nIt spins.\n",
      { title: "Fix the login", body: "\n  Fix the login\r\nIt spins.\n" },
    ],
    ["a line of 200 characters fits", "a".repeat(200), { title: "a".repeat(200), body: "" }],
    [
      "a longer line is cut in the title and whole in the body",
      "a".repeat(201),
      { title: "a".repeat(200), body: "a".repeat(201) },
    ],
    [
      "a cut never splits an emoji",
      `${"a".repeat(199)}🙂`,
      { title: "a".repeat(199), body: `${"a".repeat(199)}🙂` },
    ],
    ["no words leave the key as the title", " \n", { title: "the-key", body: "" }],
  ])("%s", (_name, said, expected) => {
    expect(newNoteText("the-key", said)).toEqual(expected);
  });
});
