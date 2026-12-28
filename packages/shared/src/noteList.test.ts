import { describe, expect, it } from "vite-plus/test";

import {
  compareNotes,
  isNoteDue,
  type NoteListFields,
  noteTab,
  pickFive,
  skipNote,
} from "./noteList.ts";

const TODAY = "2026-12-12";

function note(key: string, fields: Partial<NoteListFields> = {}): NoteListFields {
  return {
    key,
    status: "open",
    someday: false,
    blocks: null,
    created: "2026-12-01T09:00:00.000Z",
    closedAt: null,
    comesBack: null,
    skippedOn: null,
    waitingOnOpenNote: false,
    source: null,
    ...fields,
  };
}

const on = (day: string) => ({ type: "date", day }) as const;
const EVENT = { type: "event", text: "Sam replies" } as const;
const OTHER_NOTE = { type: "note", key: "other", title: "Other" } as const;
const BY_AGENT = { by: "agent" } as const;
const BY_USER = { by: "user" } as const;

const keys = (notes: ReadonlyArray<NoteListFields>) => notes.map((entry) => entry.key);

describe("noteTab", () => {
  it.each([
    { status: "open", someday: false, tab: "open" },
    { status: "picked-up", someday: false, tab: "open" },
    { status: "picked-up", someday: true, tab: "open" },
    { status: "open", someday: true, tab: "someday" },
    { status: "closed", someday: false, tab: "closed" },
    { status: "closed", someday: true, tab: "closed" },
  ] as const)("files $status, someday $someday under $tab", ({ status, someday, tab }) => {
    expect(noteTab(note("a", { status, someday }))).toBe(tab);
  });
});

describe("isNoteDue", () => {
  it.each([
    { comesBack: on("2026-11-30"), due: true },
    { comesBack: on("2026-12-12"), due: true },
    { comesBack: on("2026-12-13"), due: false },
    { comesBack: EVENT, due: false },
    { comesBack: OTHER_NOTE, due: false },
    { comesBack: null, due: false },
  ])("reads $comesBack as due: $due", ({ comesBack, due }) => {
    expect(isNoteDue(note("a", { comesBack }), TODAY)).toBe(due);
  });
});

describe("compareNotes", () => {
  it.each(["open", "closed", "someday"] as const)(
    "puts the person's notes before agents' notes on %s",
    (tab) => {
      const older = { created: "2026-11-01T09:00:00.000Z", closedAt: "2026-11-01T09:00:00.000Z" };
      const newer = { created: "2026-12-05T09:00:00.000Z", closedAt: "2026-12-05T09:00:00.000Z" };
      const notes = [
        note("agent-old", { ...older, source: BY_AGENT }),
        note("agent-new", { ...newer, source: BY_AGENT, blocks: "release" }),
        note("no-source", older),
        note("said", { ...newer, source: BY_USER }),
      ];

      expect(keys(notes.toSorted(compareNotes(tab, TODAY)))).toEqual([
        "said",
        "no-source",
        "agent-new",
        "agent-old",
      ]);
    },
  );

  it("orders Open by picked up, due, blocking, newest, then key", () => {
    const notes = [
      note("plain-old", { created: "2026-12-02T09:00:00.000Z" }),
      note("tie-b", { created: "2026-12-03T09:00:00.000Z" }),
      note("later", {
        created: "2026-12-10T09:00:00.000Z",
        comesBack: on("2026-12-13"),
      }),
      note("blocking", { blocks: "release", created: "2026-11-02T09:00:00.000Z" }),
      note("due", { comesBack: on(TODAY), created: "2026-11-01T09:00:00.000Z" }),
      note("tie-a", { created: "2026-12-03T09:00:00.000Z" }),
      note("picked", { status: "picked-up", created: "2026-10-01T09:00:00.000Z" }),
    ];

    expect(keys(notes.toSorted(compareNotes("open", TODAY)))).toEqual([
      "picked",
      "due",
      "blocking",
      "later",
      "tie-a",
      "tie-b",
      "plain-old",
    ]);
  });

  it("orders Closed by newest closing date, then key", () => {
    const closed = (key: string, closedAt: string | null, created: string) =>
      note(key, { status: "closed", closedAt, created });
    const notes = [
      closed("first-closed", "2026-12-04T09:00:00.000Z", "2026-12-03T09:00:00.000Z"),
      closed("undated", null, "2026-12-11T09:00:00.000Z"),
      closed("tie-b", "2026-12-08T09:00:00.000Z", "2026-12-07T09:00:00.000Z"),
      closed("last-closed", "2026-12-09T09:00:00.000Z", "2026-11-01T09:00:00.000Z"),
      closed("tie-a", "2026-12-08T09:00:00.000Z", "2026-12-01T09:00:00.000Z"),
    ];

    expect(keys(notes.toSorted(compareNotes("closed", TODAY)))).toEqual([
      "last-closed",
      "tie-a",
      "tie-b",
      "first-closed",
      "undated",
    ]);
  });

  it("orders Someday by newest only, then key", () => {
    const notes = [
      note("old-blocking", {
        someday: true,
        blocks: "release",
        comesBack: on(TODAY),
        created: "2026-11-01T09:00:00.000Z",
      }),
      note("tie-b", { someday: true }),
      note("new", { someday: true, created: "2026-12-05T09:00:00.000Z" }),
      note("tie-a", { someday: true }),
    ];

    expect(keys(notes.toSorted(compareNotes("someday", TODAY)))).toEqual([
      "new",
      "tie-a",
      "tie-b",
      "old-blocking",
    ]);
  });
});

describe("pickFive", () => {
  it("leaves out notes that cannot be worked on today", () => {
    const notes = [
      note("picked", { status: "picked-up" }),
      note("closed", { status: "closed" }),
      note("someday", { someday: true }),
      note("skipped-today", { skippedOn: TODAY }),
      note("future", { comesBack: on("2026-12-13") }),
      note("waiting", { waitingOnOpenNote: true }),
      note("skipped-yesterday", { skippedOn: "2026-12-11" }),
      note("due-today", { comesBack: on(TODAY) }),
      note("event-reminder", { comesBack: EVENT }),
      note("note-reminder", { comesBack: OTHER_NOTE }),
    ];

    expect(keys(pickFive(notes, TODAY))).toEqual([
      "due-today",
      "event-reminder",
      "note-reminder",
      "skipped-yesterday",
    ]);
  });

  it("takes the first five in Open order, whoever wrote them", () => {
    const notes = ["01", "02", "03", "04", "05", "06"].map((day) =>
      note(`day-${day}`, {
        created: `2026-12-${day}T09:00:00.000Z`,
        source: day === "06" ? BY_AGENT : null,
      }),
    );
    notes.push(
      note("blocking", {
        blocks: "release",
        created: "2026-11-01T09:00:00.000Z",
        source: BY_AGENT,
      }),
    );

    expect(keys(pickFive(notes, TODAY))).toEqual([
      "blocking",
      "day-06",
      "day-05",
      "day-04",
      "day-03",
    ]);
  });
});

describe("skipNote", () => {
  it("moves a note to Someday on the third day it is skipped", () => {
    const first = skipNote({ skips: 0, skippedOn: null }, "2026-12-10");
    const second = skipNote(first, "2026-12-11");
    const third = skipNote(second, "2026-12-12");

    expect([first, second, third]).toEqual([
      { skips: 1, skippedOn: "2026-12-10", someday: false },
      { skips: 2, skippedOn: "2026-12-11", someday: false },
      { skips: 3, skippedOn: "2026-12-12", someday: true },
    ]);
  });

  it.each([
    { skips: 1, someday: false },
    { skips: 2, someday: false },
    { skips: 3, someday: true },
  ])("counts a second skip on one day once at $skips", ({ skips, someday }) => {
    expect(skipNote({ skips, skippedOn: TODAY }, TODAY)).toEqual({
      skips,
      skippedOn: TODAY,
      someday,
    });
  });
});
