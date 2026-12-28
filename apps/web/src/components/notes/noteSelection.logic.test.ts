import { describe, expect, it } from "vite-plus/test";

import {
  keepListed,
  NO_NOTES_SELECTED,
  type NoteSelection,
  selectRangeTo,
  toggleNote,
} from "./noteSelection.logic";

// The person's two notes, then two from agents, one of them under a key the first machine also has.
const ORDERED = ["laptop:a", "laptop:b", "laptop:c", "server:a"];

const picked = ({ ids, anchor }: NoteSelection) => ({
  ids: ORDERED.filter((id) => ids.has(id)),
  anchor,
});

describe("selectRangeTo", () => {
  it.each([
    { from: "laptop:b", to: "server:a", range: ["laptop:b", "laptop:c", "server:a"] },
    { from: "laptop:c", to: "laptop:a", range: ["laptop:a", "laptop:b", "laptop:c"] },
  ])("takes everything from $from to $to and keeps the anchor", ({ from, to, range }) => {
    const selection = selectRangeTo(toggleNote(NO_NOTES_SELECTED, from), to, ORDERED);

    expect(picked(selection)).toEqual({ ids: range, anchor: from });
  });

  it("takes only the note asked for once the anchor was unticked", () => {
    const unticked = toggleNote(toggleNote(NO_NOTES_SELECTED, "laptop:a"), "laptop:a");

    expect(picked(selectRangeTo(unticked, "laptop:c", ORDERED))).toEqual({
      ids: ["laptop:c"],
      anchor: "laptop:c",
    });
  });
});

describe("keepListed", () => {
  it("drops the notes that left the list, and ranges no longer start from one of them", () => {
    const selection = toggleNote(toggleNote(NO_NOTES_SELECTED, "server:a"), "laptop:b");
    const kept = keepListed(selection, ["laptop:a", "server:a"]);

    expect(picked(kept)).toEqual({ ids: ["server:a"], anchor: null });
    expect(keepListed(selection, ORDERED)).toBe(selection);
  });
});
