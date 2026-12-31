import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { IssueState } from "@t3tools/contracts/issue";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  groupNotesByRepository,
  noteChipRefFromEntry,
  noteStateChoices,
  settleWithin,
} from "./noteSelection.logic";

afterEach(() => {
  vi.useRealTimers();
});

describe("noteChipRefFromEntry", () => {
  const entry = {
    environmentId: EnvironmentId.make("local"),
    projectId: ProjectId.make("project-1"),
    host: "notes",
    scope: "notes",
    key: "2026-12-01-aaaaaaaa",
    title: "Alpha",
  };

  it("names the note a notes row stands for", () => {
    expect(noteChipRefFromEntry({ ...entry, tracker: "notes" })).toEqual({
      ...entry,
      tracker: "notes",
    });
  });

  it("is null for a row of any other tracker", () => {
    expect(noteChipRefFromEntry({ ...entry, tracker: "github" })).toBeNull();
    expect(noteChipRefFromEntry({ ...entry, tracker: "Notes" })).toBeNull();
  });
});

describe("settleWithin", () => {
  it("passes an answer that arrives in time", async () => {
    expect(await settleWithin(async () => 7, 1_000)).toEqual({ status: "ok", value: 7 });
  });

  it("reports a rejection as a failure", async () => {
    const error = new Error("no");

    expect(
      await settleWithin(async () => {
        throw error;
      }, 1_000),
    ).toEqual({ status: "failed", error });
  });

  it("reports silence past the deadline as timed out, and not before it", async () => {
    vi.useFakeTimers();
    let settled = false;
    const result = settleWithin(() => new Promise<number>(() => {}), 1_000).then((value) => {
      settled = true;
      return value;
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect(await result).toEqual({ status: "timed-out" });
  });
});

describe("noteStateChoices", () => {
  const open: IssueState = { category: "open", name: "Open" };
  const progress: IssueState = { category: "open", name: "In progress" };
  const done: IssueState = { category: "closed", name: "Done" };

  it("offers a done note's way back to Open as Reopen, and leaves In progress as it is", () => {
    expect(noteStateChoices([open, progress], done)).toEqual([
      { state: open, reopen: true },
      { state: progress, reopen: false },
    ]);
  });

  it("offers no Reopen on a note that is not done", () => {
    expect(noteStateChoices([progress, done], open)).toEqual([
      { state: progress, reopen: false },
      { state: done, reopen: false },
    ]);
  });

  it("reopens through the first open state when none is named Open", () => {
    expect(noteStateChoices([progress], done)).toEqual([{ state: progress, reopen: true }]);
  });
});

describe("groupNotesByRepository", () => {
  it("lists repositories by name with the notes that have none last, rows in their order", () => {
    const rows = [
      { key: "1", repository: "zed/app" },
      { key: "2" },
      { key: "3", repository: "acme/api" },
      { key: "4", repository: "zed/app" },
      { key: "5" },
    ];

    expect(
      groupNotesByRepository(rows).map((group) => [group.repository, group.rows.map((r) => r.key)]),
    ).toEqual([
      ["acme/api", ["3"]],
      ["zed/app", ["1", "4"]],
      [null, ["2", "5"]],
    ]);
  });

  it("has no group for notes with no repository when every note has one", () => {
    expect(groupNotesByRepository([{ key: "1", repository: "acme/api" }])).toHaveLength(1);
  });

  it("has no groups for no rows", () => {
    expect(groupNotesByRepository([])).toEqual([]);
  });
});
