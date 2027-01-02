import type {
  NoteAuthorFilter,
  NoteComesBack,
  NoteSource,
  NoteStatus,
} from "@t3tools/contracts/note";

export interface NoteListFields {
  readonly key: string;
  readonly status: NoteStatus;
  readonly someday: boolean;
  readonly blocks: string | null;
  readonly created: string;
  readonly closedAt: string | null;
  /** A reminder's `day` is `YYYY-MM-DD`, as is every `today` here. */
  readonly comesBack: NoteComesBack | null;
  readonly skippedOn: string | null;
  readonly waitingOnOpenNote: boolean;
  readonly source: Pick<NoteSource, "by"> | null;
}

export type NoteTab = "open" | "closed" | "someday";

const PICK_LIMIT = 5;
const SKIPS_UNTIL_SOMEDAY = 3;

type OrderFields = Pick<
  NoteListFields,
  "key" | "status" | "blocks" | "created" | "closedAt" | "comesBack"
>;

type AuthoredOrderFields = OrderFields & Pick<NoteListFields, "source">;

/** A note with no source is the person's. */
export const isAgentNote = (note: Pick<NoteListFields, "source">): boolean =>
  note.source?.by === "agent";

export const isByAuthor = (
  note: Pick<NoteListFields, "source">,
  by: NoteAuthorFilter | undefined,
): boolean => by === undefined || by === "all" || isAgentNote(note) === (by === "agents");

export function noteTab(note: Pick<NoteListFields, "status" | "someday">): NoteTab {
  if (note.status === "closed") return "closed";
  return note.status === "open" && note.someday ? "someday" : "open";
}

const reminderDay = ({ comesBack }: Pick<NoteListFields, "comesBack">): string | null =>
  comesBack?.type === "date" ? comesBack.day : null;

export function isNoteDue(note: Pick<NoteListFields, "comesBack">, today: string): boolean {
  const day = reminderDay(note);
  return day !== null && day <= today;
}

function openRank(note: OrderFields, today: string): number {
  if (note.status === "picked-up") return 0;
  if (isNoteDue(note, today)) return 1;
  return note.blocks === null ? 3 : 2;
}

// ISO dates and keys order by code unit; a locale collation could differ between server and browser.
function ascending(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** The order for clients that send no author filter: the person's notes, then agents' notes. */
export function compareNotes(
  tab: NoteTab,
  today: string,
): (a: AuthoredOrderFields, b: AuthoredOrderFields) => number {
  const within = compareNotesIgnoringAuthor(tab, today);
  return (a, b) => Number(isAgentNote(a)) - Number(isAgentNote(b)) || within(a, b);
}

export function compareNotesIgnoringAuthor(
  tab: NoteTab,
  today: string,
  order?: "date",
): (a: OrderFields, b: OrderFields) => number {
  return (a, b) => {
    const rank =
      tab !== "open"
        ? 0
        : order === "date"
          ? Number(b.status === "picked-up") - Number(a.status === "picked-up")
          : openRank(a, today) - openRank(b, today);
    const newest =
      tab === "closed"
        ? ascending(b.closedAt ?? "", a.closedAt ?? "")
        : ascending(b.created, a.created);
    return rank || newest || ascending(a.key, b.key);
  };
}

export function pickFive<
  Note extends OrderFields & Pick<NoteListFields, "someday" | "skippedOn" | "waitingOnOpenNote">,
>(notes: ReadonlyArray<Note>, today: string): ReadonlyArray<Note> {
  return notes
    .filter((note) => {
      const day = reminderDay(note);
      return (
        note.status === "open" &&
        !note.someday &&
        note.skippedOn !== today &&
        !(day !== null && day > today) &&
        !note.waitingOnOpenNote
      );
    })
    .sort(compareNotesIgnoringAuthor("open", today))
    .slice(0, PICK_LIMIT);
}

export function skipNote(
  note: { readonly skips: number; readonly skippedOn: string | null },
  today: string,
): { skips: number; skippedOn: string; someday: boolean } {
  const skips = note.skippedOn === today ? note.skips : note.skips + 1;
  return { skips, skippedOn: today, someday: skips >= SKIPS_UNTIL_SOMEDAY };
}
