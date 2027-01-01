import type { IssueListEntry } from "@t3tools/contracts/issue";

import type { NoteChipRef } from "~/lib/noteContext";

import { noteQueryWords, noteTitleMatches } from "./noteSearch";

export interface NotePickerSection<Row extends IssueListEntry = IssueListEntry> {
  readonly by: "yours" | "agents";
  readonly rows: ReadonlyArray<Row>;
}

/** The person's own notes, then the agents', each newest first. */
export function notePickerSections<Row extends IssueListEntry>(
  rows: ReadonlyArray<Row>,
  query: string,
): ReadonlyArray<NotePickerSection<Row>> {
  const words = noteQueryWords(query);
  const matching = rows
    .filter((row) => row.state.category === "open" && noteTitleMatches(row.title, words))
    .toSorted((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt));
  return (["yours", "agents"] as const).flatMap((by) => {
    const written = matching.filter((row) => (row.author?.login === "agent") === (by === "agents"));
    return written.length > 0 ? [{ by, rows: written }] : [];
  });
}

/** Keeps the note itself, so one whose machine drops out of the list is still the one attached. */
export function togglePickerNote(
  selection: ReadonlyMap<string, NoteChipRef>,
  id: string,
  note: NoteChipRef,
): ReadonlyMap<string, NoteChipRef> {
  const next = new Map(selection);
  if (!next.delete(id)) next.set(id, note);
  return next;
}

export function notePickerAttachCount(
  selected: ReadonlyArray<NoteChipRef>,
  highlighted: NoteChipRef | undefined,
): number {
  return selected.length || Number(highlighted !== undefined);
}
