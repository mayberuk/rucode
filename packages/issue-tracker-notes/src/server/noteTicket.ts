// oxlint-disable effecttsgo/global-date -- Parsing a stamp a person may have typed needs no clock.
/**
 * What a note holds beyond the user's words: the `ticket` map in its front matter. People can edit
 * it by hand, so reading never fails, and each field falls back on its own.
 */
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import {
  Note,
  NOTE_TITLE_MAX_LENGTH,
  NoteHistoryEntry,
  NoteKey,
  NoteRepeat,
  NoteTitle,
  type NoteSource,
  type NoteStatus,
} from "@t3tools/contracts";

import {
  firstHeading,
  type NoteChanges,
  type NoteDocument,
  type NoteStateValue,
} from "./noteFile.ts";

const STATE_OF_STATUS = {
  open: "open",
  "picked-up": "in-progress",
  closed: "done",
} as const satisfies Record<NoteStatus, NoteStateValue>;

export const STATUS_OF_STATE = {
  open: "open",
  "in-progress": "picked-up",
  done: "closed",
} as const satisfies Record<NoteStateValue, NoteStatus>;

const optional = Schema.optionalKey;

/** The user's words have no field here, so no caller of `NotesStore.update` can reach them. */
export const NotePatch = Schema.Struct({
  title: optional(NoteTitle),
  status: optional(Note.fields.status),
  someday: optional(Note.fields.someday),
  filling: optional(Note.fields.filling),
  repository: optional(Note.fields.repository),
  source: optional(Note.fields.source),
  also: optional(Note.fields.also),
  writeUp: optional(Note.fields.writeUp),
  ask: optional(Note.fields.ask),
  comesBack: optional(Note.fields.comesBack),
  skips: optional(Note.fields.skips),
  skippedOn: optional(Note.fields.skippedOn),
  blocks: optional(Note.fields.blocks),
  picked: optional(Note.fields.picked),
  built: optional(Note.fields.built),
  /** The key of the note this one repeats, which takes this one out of every list. */
  joined: optional(Schema.NullOr(NoteKey)),
});
export type NotePatch = typeof NotePatch.Type;

export interface NoteTicket extends Pick<
  Note,
  | "someday"
  | "filling"
  | "source"
  | "also"
  | "writeUp"
  | "ask"
  | "history"
  | "comesBack"
  | "skips"
  | "skippedOn"
  | "blocks"
  | "picked"
  | "built"
  | "closedAt"
> {
  /** Null until a write has to keep words the file would otherwise lose. */
  readonly said: string | null;
  readonly joined: string | null;
}

/** A note as its file states it, with every date settled. */
export interface StoredNote {
  readonly doc: NoteDocument;
  readonly ticket: NoteTicket;
  readonly created: string;
  readonly closedAt: string | null;
}

const isStamp = (value: string) => !Number.isNaN(Date.parse(value));

const reader = <A>(schema: Schema.Codec<A, unknown>) => {
  const decode = Schema.decodeUnknownOption(schema);
  return (value: unknown, fallback: A): A => Option.getOrElse(decode(value), () => fallback);
};

const listReader = <A extends { readonly at: string }>(schema: Schema.Codec<A, unknown>) => {
  const decode = Schema.decodeUnknownOption(schema);
  return (value: unknown): ReadonlyArray<A> =>
    Array.isArray(value)
      ? value.flatMap((entry) =>
          Option.toArray(Option.filter(decode(entry), ({ at }) => isStamp(at))),
        )
      : [];
};

const readFlag = reader(Schema.Boolean);
const readSkips = reader(Note.fields.skips);
const readText = reader(Schema.NullOr(Schema.String));
const readSource = reader(Note.fields.source);
const readWriteUp = reader(Note.fields.writeUp);
const readAsk = reader(Note.fields.ask);
const readComesBack = reader(Note.fields.comesBack);
const readDay = reader(Note.fields.skippedOn);
const readPicked = reader(Note.fields.picked);
const readBuilt = reader(Note.fields.built);
const readJoined = reader(Schema.NullOr(NoteKey));
const readRepeats = listReader(NoteRepeat);
const readHistory = listReader(NoteHistoryEntry);

export function readNoteTicket(doc: NoteDocument): NoteTicket {
  const raw = Predicate.isReadonlyObject(doc.ticket) ? doc.ticket : {};
  const source = readSource(raw["source"], null);
  const closedAt = readText(raw["closedAt"], null);
  return {
    said: readText(raw["said"], null),
    someday: readFlag(raw["someday"], false),
    filling: readFlag(raw["filling"], false),
    source: source !== null && isStamp(source.at) ? source : null,
    also: readRepeats(raw["also"]),
    writeUp: readWriteUp(raw["writeUp"], null),
    ask: readAsk(raw["ask"], null),
    history: readHistory(raw["history"]),
    comesBack: readComesBack(raw["comesBack"], null),
    skips: readSkips(raw["skips"], 0),
    skippedOn: readDay(raw["skippedOn"], null),
    blocks: readFlag(raw["blocks"], false),
    picked: readPicked(raw["picked"], null),
    built: readBuilt(raw["built"], null),
    closedAt: closedAt !== null && isStamp(closedAt) ? new Date(closedAt).toISOString() : null,
    joined: readJoined(raw["joined"], null),
  };
}

export const noteStatus = ({ fields }: NoteDocument): NoteStatus => STATUS_OF_STATE[fields.state];

/** The user's own words: as stored, or the title and body of a note no write-up has touched. */
export function noteSaid({ doc, ticket }: Pick<StoredNote, "doc" | "ticket">): string {
  if (ticket.said !== null) return ticket.said;
  const { title, id } = doc.fields;
  if (doc.body.trim() === "") return title === id ? doc.body : title;
  // A title read off the key or the body's own heading is not something the user said besides.
  return title === id || title === firstHeading(doc.body) ? doc.body : `${title}\n\n${doc.body}`;
}

/** The stored history, or what the file's own dates say of a note that has none. */
export function noteHistory({ ticket, created, closedAt }: StoredNote): Note["history"] {
  if (ticket.history.length > 0) return ticket.history;
  return [
    { at: created, event: "opened" },
    ...(closedAt === null ? [] : [{ at: closedAt, event: "closed" } as const]),
  ];
}

/**
 * The one way a note changes, whoever asks. Keeps what the write would otherwise lose: the user's
 * words before a first new title, and the closing date a new `updated` stamp would move.
 */
export function noteChanges(note: StoredNote, patch: NotePatch, at: string): NoteChanges {
  const { title, status, repository, also, ...rest } = patch;
  const { doc, ticket } = note;
  const before = noteStatus(doc);
  const set: Record<string, unknown> = { ...rest };
  const append: Record<string, ReadonlyArray<unknown>> = {};

  if (title !== undefined && title !== doc.fields.title && ticket.said === null) {
    set["said"] = noteSaid(note);
  }
  if (note.closedAt !== null && ticket.closedAt === null) set["closedAt"] = note.closedAt;
  if (also !== undefined) {
    const kept = ticket.also.length;
    if (!Equal.equals(also.slice(0, kept), ticket.also)) set["also"] = also;
    else if (also.length > kept) append["also"] = also.slice(kept);
  }
  if (status === "open") {
    if (rest.picked || ticket.picked !== null) set["picked"] = null;
    if (rest.built || ticket.built !== null) set["built"] = null;
  }
  if (status !== undefined && status !== before) {
    const entry: NoteHistoryEntry = { at, event: status === "open" ? "reopened" : status };
    set["closedAt"] = status === "closed" ? at : null;
    append["history"] = ticket.history.length > 0 ? [entry] : [...noteHistory(note), entry];
  }

  return {
    updated: at,
    ...(title === undefined ? {} : { title }),
    ...(status === undefined ? {} : { state: STATE_OF_STATUS[status] }),
    ...(repository === undefined ? {} : { repository }),
    ...(Object.keys(set).length + Object.keys(append).length === 0
      ? {}
      : { ticket: { set, append } }),
  };
}

/** What `NotesStore.add` puts in the file for words that have no title yet. */
export function newNoteText(
  key: string,
  said: string,
): { readonly title: string; readonly body: string } {
  const line = said.trim().split(/\r?\n/u, 1)[0]!.trim();
  // Cutting between the halves of a surrogate pair would leave text no file can hold.
  const title = line
    .slice(0, NOTE_TITLE_MAX_LENGTH)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trim();
  return { title: title || key, body: title === said.trim() ? "" : said };
}

export interface NoteDraft {
  readonly said: string;
  readonly source: NoteSource | null;
  readonly repository: string | null;
  readonly filling: boolean;
  readonly blocks: boolean;
}

export function newNoteTicket(draft: NoteDraft, at: string): NonNullable<NoteChanges["ticket"]> {
  const opened: NoteHistoryEntry = { at, event: "opened" };
  return {
    set: {
      said: draft.said,
      ...(draft.source === null ? {} : { source: draft.source }),
      ...(draft.filling ? { filling: true } : {}),
      ...(draft.blocks ? { blocks: true } : {}),
    },
    append: { history: [opened] },
  };
}
