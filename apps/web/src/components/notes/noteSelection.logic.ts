/** Which listed notes are ticked. An id names the environment too: two can hold the same key. */
export interface NoteSelection {
  readonly ids: ReadonlySet<string>;
  /** Where a range starts from. */
  readonly anchor: string | null;
}

export const NO_NOTES_SELECTED: NoteSelection = { ids: new Set(), anchor: null };

export function toggleNote({ ids, anchor }: NoteSelection, id: string): NoteSelection {
  const next = new Set(ids);
  if (next.delete(id)) return { ids: next, anchor: anchor === id ? null : anchor };
  return { ids: next.add(id), anchor: id };
}

/** Adds everything between the anchor and `id` in the order shown, across any headings. */
export function selectRangeTo(
  { ids, anchor }: NoteSelection,
  id: string,
  ordered: ReadonlyArray<string>,
): NoteSelection {
  const from = anchor === null ? -1 : ordered.indexOf(anchor);
  const to = ordered.indexOf(id);
  if (from === -1 || to === -1) return { ids: new Set(ids).add(id), anchor: id };
  const range = ordered.slice(Math.min(from, to), Math.max(from, to) + 1);
  return { ids: new Set([...ids, ...range]), anchor };
}

/** Drops the ids that left the list; the same object when none did. */
export function keepListed(
  selection: NoteSelection,
  ordered: ReadonlyArray<string>,
): NoteSelection {
  const listed = new Set(ordered);
  const kept = [...selection.ids].filter((id) => listed.has(id));
  const anchor =
    selection.anchor !== null && listed.has(selection.anchor) ? selection.anchor : null;
  if (kept.length === selection.ids.size && anchor === selection.anchor) return selection;
  return { ids: new Set(kept), anchor };
}
