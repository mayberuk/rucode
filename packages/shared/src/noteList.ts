export interface NoteListFields {
  readonly key: string;
  readonly status: "open" | "picked-up" | "closed";
  readonly someday: boolean;
  readonly blocks: string | null;
  readonly created: string;
  readonly closedAt: string | null;
  /** `date` is `YYYY-MM-DD`, as is every `today` here. A reminder without one is free text. */
  readonly comesBack: { readonly date?: string | null | undefined } | null;
  readonly skippedOn: string | null;
  readonly waitingOnOpenNote: boolean;
}

export type NoteTab = "open" | "closed" | "someday";

const PICK_LIMIT = 5;
const SKIPS_UNTIL_SOMEDAY = 3;

export function noteTab(note: NoteListFields): NoteTab {
  if (note.status === "closed") return "closed";
  return note.status === "open" && note.someday ? "someday" : "open";
}

export function isNoteDue(note: NoteListFields, today: string): boolean {
  const date = note.comesBack?.date;
  return date != null && date <= today;
}

function openRank(note: NoteListFields, today: string): number {
  if (note.status === "picked-up") return 0;
  if (isNoteDue(note, today)) return 1;
  return note.blocks === null ? 3 : 2;
}

// ISO dates and keys order by code unit; a locale collation could differ between server and browser.
function ascending(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

export function compareNotes(
  tab: NoteTab,
  today: string,
): (a: NoteListFields, b: NoteListFields) => number {
  return (a, b) => {
    const rank = tab === "open" ? openRank(a, today) - openRank(b, today) : 0;
    const newest =
      tab === "closed"
        ? ascending(b.closedAt ?? "", a.closedAt ?? "")
        : ascending(b.created, a.created);
    return rank || newest || ascending(a.key, b.key);
  };
}

export function pickFive<Note extends NoteListFields>(
  notes: ReadonlyArray<Note>,
  today: string,
): ReadonlyArray<Note> {
  return notes
    .filter(
      (note) =>
        note.status === "open" &&
        !note.someday &&
        note.skippedOn !== today &&
        !(note.comesBack?.date != null && note.comesBack.date > today) &&
        !note.waitingOnOpenNote,
    )
    .sort(compareNotes("open", today))
    .slice(0, PICK_LIMIT);
}

export function skipNote(
  note: { readonly skips: number; readonly skippedOn: string | null },
  today: string,
): { skips: number; skippedOn: string; someday: boolean } {
  const skips = note.skippedOn === today ? note.skips : note.skips + 1;
  return { skips, skippedOn: today, someday: skips >= SKIPS_UNTIL_SOMEDAY };
}
