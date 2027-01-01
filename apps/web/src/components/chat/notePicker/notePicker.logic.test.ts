import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind, type IssueListEntry } from "@t3tools/contracts/issue";
import { describe, expect, it } from "vite-plus/test";

import type { NoteChipRef } from "~/lib/noteContext";

import { notePickerAttachCount, notePickerSections, togglePickerNote } from "./notePicker.logic";

function note(
  key: string,
  title: string,
  createdAt: string,
  repository?: string,
  state: IssueListEntry["state"] = { category: "open", name: "Open" },
): IssueListEntry {
  return {
    tracker: IssueTrackerKind.make("notes"),
    host: "notes",
    scope: "notes",
    key,
    displayKey: key,
    title,
    url: `file:///notes/${key}.md`,
    projectId: ProjectId.make("widgets"),
    projectTitle: "Widgets",
    state,
    createdAt,
    updatedAt: createdAt,
    closedAt: state.category === "closed" ? createdAt : null,
    author: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    ...(repository === undefined ? {} : { repository }),
  };
}

const agent = (entry: IssueListEntry): IssueListEntry => ({
  ...entry,
  author: { login: "agent", name: null, avatarUrl: null },
});
const mine = (entry: IssueListEntry): IssueListEntry => ({
  ...entry,
  author: { login: "you", name: null, avatarUrl: null },
});

const oldest = mine(note("draft", "Draft the announcement", "2026-06-07T19:00:00.000Z"));
const newest = mine(note("release-copy", "Review the release copy", "2026-06-12T17:00:00.000Z"));
// A note from before authors were recorded counts as the person's own.
const unsigned = note("flowers", "Order flowers", "2026-06-12T12:00:00.000Z");
const agentOlder = agent(note("budget", "Review the budget", "2026-06-11T22:00:00.000Z"));
const agentNewest = agent(
  note("onboarding", "Sketch the onboarding copy", "2026-06-12T18:00:00.000Z", "acme/widgets"),
);
const done = note("done", "Tighten release notes", "2026-06-12T06:00:00.000Z", "acme/done", {
  category: "closed",
  name: "Done",
});
const rows = [oldest, agentOlder, newest, done, unsigned, agentNewest];

describe("notePickerSections", () => {
  it("lists the person's notes before agents' notes, each newest first", () => {
    expect(notePickerSections(rows, "")).toEqual([
      { by: "yours", rows: [newest, unsigned, oldest] },
      { by: "agents", rows: [agentNewest, agentOlder] },
    ]);
  });

  it("omits a group with no notes", () => {
    expect(notePickerSections([agentOlder], " \t ")).toEqual([
      { by: "agents", rows: [agentOlder] },
    ]);
  });

  it.each(["release review", "  REVIEW   ReLeAsE\t"])(
    "matches every title word in %j despite order, case and spacing",
    (query) => {
      expect(notePickerSections(rows, query)).toEqual([{ by: "yours", rows: [newest] }]);
    },
  );

  it.each([
    ["empty rows", [], ""],
    ["only closed notes", [done], ""],
    ["no matching title", rows, "release absent"],
    ["a word present only in a repository", [agentNewest], "widgets"],
  ] as const)("omits sections for %s", (_case, entries, query) => {
    expect(notePickerSections(entries, query)).toEqual([]);
  });
});

const checklistRef: NoteChipRef = {
  environmentId: EnvironmentId.make("local"),
  projectId: ProjectId.make("widgets"),
  tracker: "notes",
  host: "notes",
  scope: "notes",
  key: "checklist",
  title: "Tighten the release checklist",
};
const onboardingRef: NoteChipRef = {
  ...checklistRef,
  key: "onboarding",
  title: "Sketch the onboarding copy",
};
describe("picker selection", () => {
  it("adds and resolves in the order selected", () => {
    const initial = new Map<string, NoteChipRef>();
    const first = togglePickerNote(initial, "onboarding", onboardingRef);
    const second = togglePickerNote(first, "checklist", checklistRef);

    expect([...initial]).toEqual([]);
    expect([...first.values()]).toEqual([onboardingRef]);
    expect([...second.values()]).toEqual([onboardingRef, checklistRef]);
  });

  it("removes a second toggle and appends a reselected item at the end", () => {
    const selected = new Map([
      ["onboarding", onboardingRef],
      ["checklist", checklistRef],
    ]);
    const removed = togglePickerNote(selected, "onboarding", onboardingRef);

    expect([...removed.values()]).toEqual([checklistRef]);
    expect([...togglePickerNote(removed, "onboarding", onboardingRef).values()]).toEqual([
      checklistRef,
      onboardingRef,
    ]);
  });

  it.each([
    ["neither selection nor highlight", [], undefined, 0],
    ["one highlighted note", [], checklistRef, 1],
    ["a selection and a different highlight", [onboardingRef], checklistRef, 1],
    ["two selected notes without any highlight", [onboardingRef, checklistRef], undefined, 2],
  ] as const)("counts %s", (_case, selection, highlighted, count) => {
    expect(notePickerAttachCount(selection, highlighted)).toBe(count);
  });
});
