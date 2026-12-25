import { assert, describe, it } from "@effect/vitest";

import { likelyRepeats } from "./noteCandidates.ts";

const note = (title: string, said: string, day = "01") => ({
  title,
  said,
  created: `2026-12-${day}T00:00:00.000Z`,
});

describe("likelyRepeats", () => {
  it.each([
    {
      name: "ranks by how many different words are shared, wherever they stand",
      said: "The SIDEBAR flickers on every switch",
      notes: [
        note("one word", "sidebar sidebar sidebar", "09"),
        note("Sidebar flickers", "on a thread switch"),
        note("two words", "flickers, sidebar"),
      ],
      expected: ["Sidebar flickers", "two words", "one word"],
    },
    {
      name: "counts words of four letters or more only",
      said: "the tab bar and menu",
      notes: [note("three letters", "the tab bar and"), note("four letters", "menu")],
      expected: ["four letters"],
    },
    {
      name: "puts the newest first among equals",
      said: "menu",
      notes: [
        note("older", "menu", "01"),
        note("newest", "menu", "03"),
        note("newer", "menu", "02"),
      ],
      expected: ["newest", "newer", "older"],
    },
    {
      name: "reads words in any alphabet",
      said: "Größe ändern",
      notes: [note("german", "die größe"), note("ascii", "gre")],
      expected: ["german"],
    },
    {
      name: "finds nothing for words that are all short",
      said: "it is so",
      notes: [note("any", "it is so")],
      expected: [],
    },
  ])("$name", ({ said, notes, expected }) => {
    assert.deepStrictEqual(
      likelyRepeats(said, notes).map(({ title }) => title),
      expected,
    );
  });

  it("returns 20 notes, or as many as asked for", () => {
    const notes = Array.from({ length: 30 }, (_, index) => note(`menu ${index}`, ""));

    assert.strictEqual(likelyRepeats("menu", notes).length, 20);
    assert.strictEqual(likelyRepeats("menu", notes, 3).length, 3);
  });
});
