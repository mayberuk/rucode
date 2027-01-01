import { NOTE_TITLE_MAX_LENGTH } from "@t3tools/contracts/note";
import { NOTES_HOST, NOTES_SCOPE } from "@t3tools/issue-tracker-notes/server/driver";

import { LIST_ANSWER_MAX_CHARACTERS, LONG_LIST_ROW_CHARACTERS } from "../../listAnswer.ts";
import type { ListNotesResult } from "./tools.ts";

type Cursors = ListNotesResult["nextCursors"];
type Note = ListNotesResult["issues"][number];
type Position = Pick<Note, "updatedAt" | "key">;

export type MachineNotes = Omit<ListNotesResult, "notSearched"> & {
  readonly notSearched: NonNullable<ListNotesResult["notSearched"]>;
  readonly cursorName?: string;
  readonly after?: string | undefined;
};

export const NOTES_CURSOR = `${NOTES_HOST} ${NOTES_SCOPE}`;

export const notePosition = (note: Position) => `${note.updatedAt} ${note.key}`;

/** An unreadable position starts from the newest note, so no note is lost. */
export function isAfterPosition(position: string, note: Position) {
  const space = position.indexOf(" ");
  if (space === -1) return true;
  const difference = Date.parse(note.updatedAt) - Date.parse(position.slice(0, space));
  return difference === 0 ? note.key < position.slice(space + 1) : !(difference > 0);
}

const updatedTime = (note: Note) => Date.parse(note.updatedAt) || 0;
const sizeOf = (value: unknown) => JSON.stringify(value).length;

const clip = (text: string, limit = 500) =>
  text.length > limit ? `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "")}…` : text;

function shortenNote(note: Note): Note {
  const { comesBack, built, author, machine } = note;
  return {
    ...note,
    title: clip(note.title, NOTE_TITLE_MAX_LENGTH),
    state: { ...note.state, name: clip(note.state.name) },
    author: author === null ? null : clip(author),
    assignees: note.assignees.map((name) => clip(name)),
    labels: note.labels.map((label) => clip(label)),
    ...(machine === undefined ? {} : { machine: clip(machine) }),
    comesBack:
      comesBack?.type === "note"
        ? { ...comesBack, title: clip(comesBack.title) }
        : comesBack?.type === "event"
          ? { ...comesBack, text: clip(comesBack.text) }
          : comesBack,
    built: built === null ? null : { ...built, label: clip(built.label) },
  };
}

function cursorsOf(parts: ReadonlyArray<MachineNotes>): Cursors {
  return Object.fromEntries(parts.flatMap((part) => Object.entries(part.nextCursors)));
}

export function notesAnswer(
  parts: ReadonlyArray<MachineNotes>,
  limit = LIST_ANSWER_MAX_CHARACTERS,
): ListNotesResult {
  const received = parts.reduce((sum, part) => sum + part.issues.length, 0);
  const upstreamLeft = parts.reduce((sum, part) => sum + (part.leftOut ?? 0), 0);
  const unknown = parts.some(
    (part) =>
      part.leftOut === undefined &&
      (part.more === true || Object.keys(part.nextCursors).length > 0),
  );
  const upstreamMore = unknown || parts.some((part) => part.more === true);
  const linksNotListed = parts.find((part) => part.linksNotListed !== undefined)?.linksNotListed;
  const metadata = {
    errors: parts.flatMap((part) => part.errors),
    notSearched: parts.flatMap((part) => part.notSearched),
    ...(linksNotListed === undefined ? {} : { linksNotListed }),
  };
  const counts = (shown: number) => {
    const leftOut = upstreamLeft + received - shown;
    return { ...(unknown ? {} : { leftOut }), more: upstreamMore || leftOut > 0 };
  };
  const render = (pages: ReadonlyArray<MachineNotes>): ListNotesResult => {
    const issues = pages
      .flatMap((part) => part.issues)
      .toSorted((a, b) => updatedTime(b) - updatedTime(a));
    return { ...metadata, issues, nextCursors: cursorsOf(pages), ...counts(issues.length) };
  };

  const joined = render(parts);
  if (limit === Infinity || sizeOf(joined) <= limit || received === 0) return joined;

  const occupied = parts.filter((part) => part.issues.length > 0);
  const empty = parts.filter((part) => part.issues.length === 0);
  const room =
    limit -
    sizeOf({
      ...metadata,
      issues: [],
      nextCursors: cursorsOf(empty),
      ...counts(0),
      more: false,
    });
  const share = Math.floor(room / occupied.length);
  const machines = occupied.map((part) => {
    const entry = (index: number) => {
      const note = part.issues[index]!;
      let length = sizeOf(note);
      const row = length > LONG_LIST_ROW_CHARACTERS ? shortenNote(note) : note;
      if (row !== note) length = sizeOf(row);
      const cursors =
        index + 1 === part.issues.length
          ? part.nextCursors
          : { [part.cursorName ?? NOTES_CURSOR]: notePosition(note) };
      // Reserve a comma for joining this row and this machine's cursor to the answer.
      return { row, length: length + 1, cursors, cursorLength: sizeOf(cursors) - 1 };
    };
    const first = entry(0);
    return { part, entry, first, minimum: first.length + first.cursorLength };
  });
  let spare = room - machines.reduce((sum, machine) => sum + machine.minimum, 0);
  if (spare < 0) {
    // When one note per machine won't fit, retain the incoming positions of deferred machines.
    const deferred = machines.map(({ part }): MachineNotes => ({
      ...part,
      issues: [],
      nextCursors: { [part.cursorName ?? NOTES_CURSOR]: part.after ?? "" },
    }));
    let available = limit - sizeOf(render([...deferred, ...empty])) - 1;
    const pages = machines.map(({ part, first, minimum }, index): MachineNotes => {
      const waiting = deferred[index]!;
      const cost = minimum - (sizeOf(waiting.nextCursors) - 1);
      if (cost > available) return waiting;
      available -= cost;
      return { ...part, issues: [first.row], nextCursors: first.cursors };
    });
    return render([...pages, ...empty]);
  }

  const pages = machines.map(({ part, entry, first, minimum }): MachineNotes => {
    const issues = [first.row];
    let nextCursors = first.cursors;
    let used = first.length;
    let cost = minimum;
    const budget = minimum + Math.max(0, Math.min(share - minimum, spare));
    for (let index = 1; index < part.issues.length; index++) {
      const candidate = entry(index);
      const nextCost = used + candidate.length + candidate.cursorLength;
      if (nextCost > budget) break;
      nextCursors = candidate.cursors;
      used += candidate.length;
      cost = nextCost;
      issues.push(candidate.row);
    }
    spare -= cost - minimum;
    return { ...part, issues, nextCursors };
  });
  return render([...pages, ...empty]);
}
