// oxlint-disable effecttsgo/global-date -- Parsing a stamp a person may have typed needs no clock.
/**
 * What a note holds beyond the user's words: the `ticket` map in its front matter. People can edit
 * it by hand, so reading never fails, and each field falls back on its own.
 */
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import { isNode, isSeq, parseDocument } from "yaml";
import {
  Note,
  NOTE_TITLE_MAX_LENGTH,
  NoteFilledRepository,
  NoteHistoryEntry,
  NoteRepeat,
  NoteTitle,
  type NoteSource,
  type NoteStatus,
} from "@t3tools/contracts/note";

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

// Which status each cause explains; with any other, the history would record a move never made.
const STATUS_OF_CAUSE = {
  "broke-again": "picked-up",
  stopped: "open",
  "start-failed": "open",
} as const;

/** The user's words have no field here: only `NotesStore.edit` can replace them. */
export const NotePatch = Schema.Struct({
  title: optional(NoteTitle),
  status: optional(Note.fields.status),
  someday: optional(Note.fields.someday),
  filling: optional(Note.fields.filling),
  repository: optional(Note.fields.repository),
  filledRepository: optional(Schema.NullOr(NoteFilledRepository)),
  repositoryChosen: Note.fields.repositoryChosen,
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
  joined: optional(Note.fields.joined),
  repeatOf: optional(Note.fields.repeatOf),
  brokeAgain: optional(Note.fields.brokeAgain),
  /** Counts only beside a change to Closed, which otherwise happens now. */
  closedAt: optional(Note.fields.closedAt),
  /** Counts only beside a change to Closed or a new `built`, which otherwise take the mark away. */
  trustedClose: Note.fields.trustedClose,
  chosen: Note.fields.chosen,
  outdated: Note.fields.outdated,
  /** Why the status changes. Shapes the history and is not stored. */
  cause: optional(Schema.Literals(["broke-again", "stopped", "start-failed"])),
}).check(
  Schema.makeFilter(
    ({ cause, status }) => cause === undefined || status === STATUS_OF_CAUSE[cause],
  ),
);
export type NotePatch = typeof NotePatch.Type;

export interface NoteTicket extends Pick<
  Note,
  | "someday"
  | "filling"
  | "filledRepository"
  | "repositoryChosen"
  | "source"
  | "also"
  | "writeUp"
  | "ask"
  | "history"
  | "comesBack"
  | "skips"
  | "skippedOn"
  | "flag"
  | "blocks"
  | "joined"
  | "repeatOf"
  | "brokeAgain"
  | "picked"
  | "built"
  | "closedAt"
  | "trustedReport"
  | "trustedClose"
  | "chosen"
  | "outdated"
> {
  /** Null until a write has to keep words the file would otherwise lose. */
  readonly said: string | null;
  /** The part of `said` that was never in the body, so that an edited body can replace the rest. */
  readonly saidAbove: string | null;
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
const readFilledRepository = reader(Schema.NullOr(NoteFilledRepository));
const readWriteUp = reader(Note.fields.writeUp);
const readAsk = reader(Note.fields.ask);
const readComesBack = reader(Note.fields.comesBack);
const readDay = reader(Note.fields.skippedOn);
const readPicked = reader(Note.fields.picked);
const readBuilt = reader(Note.fields.built);
const readJoined = reader(Note.fields.joined);
const readRepeatOf = reader(Note.fields.repeatOf);
const readBrokeAgain = reader(Note.fields.brokeAgain);
const readRepeats = listReader(NoteRepeat);
const readHistory = listReader(NoteHistoryEntry);
const isChosen = Schema.is(Schema.Literals(["title", "kind", "said"]));

export function readNoteTicket(doc: NoteDocument): NoteTicket {
  const raw = Predicate.isReadonlyObject(doc.ticket) ? doc.ticket : {};
  const source = readSource(raw["source"], null);
  const closedAt = readText(raw["closedAt"], null);
  const brokeAgain = readBrokeAgain(raw["brokeAgain"], null);
  const filled = readFilledRepository(raw["filledRepository"], null);
  const chosen = Array.isArray(raw["chosen"]) ? raw["chosen"].filter(isChosen) : [];
  return {
    said: readText(raw["said"], null),
    saidAbove: readText(raw["saidAbove"], null),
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
    flag: readFlag(raw["flag"], false),
    blocks: readText(raw["blocks"], null),
    picked: readPicked(raw["picked"], null),
    built: readBuilt(raw["built"], null),
    closedAt: closedAt !== null && isStamp(closedAt) ? new Date(closedAt).toISOString() : null,
    joined: readJoined(raw["joined"], null),
    repeatOf: readRepeatOf(raw["repeatOf"], null),
    brokeAgain: brokeAgain !== null && isStamp(brokeAgain.at) ? brokeAgain : null,
    ...(filled === null ? {} : { filledRepository: filled }),
    ...(raw["repositoryChosen"] === true ? { repositoryChosen: true } : {}),
    ...(raw["trustedReport"] === true ? { trustedReport: true } : {}),
    ...(raw["trustedClose"] === true ? { trustedClose: true } : {}),
    ...(chosen.length > 0 ? { chosen } : {}),
    ...(raw["outdated"] === true ? { outdated: true } : {}),
  };
}

export const noteStatus = ({ fields }: NoteDocument): NoteStatus => STATUS_OF_STATE[fields.state];

/** A title read off the key or the body's own heading is not something the user said besides. */
const titleAbove = ({ fields: { title, id }, body }: NoteDocument) =>
  title === id || title === firstHeading(body) ? "" : title;

/** The user's words as they stand: people edit the body in the file, so it wins over `said`. */
export function noteSaid({ doc, ticket }: Pick<StoredNote, "doc" | "ticket">): string {
  const { said, saidAbove } = ticket;
  const { body } = doc;
  if (body.trim() === "") return said ?? (titleAbove(doc) || body);
  if (said !== null && saidAbove === null) {
    // Nothing tells which of these words the body once held, so none of them is dropped.
    return said.includes(body.trim()) ? said : `${said}\n\n${body}`;
  }
  const above = saidAbove ?? titleAbove(doc);
  return above === "" ? body : `${above}\n\n${body}`;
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
 * The file's own list without the entries `pick` chooses, or null when it chooses none. A list
 * rebuilt from what reads would drop the comments and unreadable entries a person typed.
 */
function listWithout(
  { source, body, ticket }: NoteDocument,
  name: "history" | "also",
  pick: (entries: ReadonlyArray<unknown>) => ReadonlyArray<number>,
) {
  const entries = Predicate.isReadonlyObject(ticket) ? ticket[name] : null;
  const picked = Array.isArray(entries) ? pick(entries) : [];
  if (picked.length === 0) return null;
  const front = source.slice(0, source.length - body.length);
  const yaml = front.slice(front.indexOf("\n") + 1).replace(/---[ \t]*\r?\n?$/u, "");
  const list = parseDocument(yaml).getIn(["ticket", name], true);
  if (!isSeq(list)) return null;
  for (const index of picked.toSorted((a, b) => b - a)) {
    const [removed] = list.items.splice(index, 1);
    const comments = isNode(removed)
      ? [removed.commentBefore, removed.comment].filter((comment) => comment != null)
      : [];
    if (comments.length === 0) continue;
    const next = list.items[index];
    const holder = isNode(next) ? next : list;
    const key = holder === list ? "comment" : "commentBefore";
    holder[key] = [...comments, holder[key]].filter((comment) => comment != null).join("\n");
  }
  return list;
}

const historyUndone = (doc: NoteDocument) =>
  listWithout(doc, "history", (entries) => {
    const last = entries.findLastIndex((entry) => readHistory([entry]).length > 0);
    return last === -1 ? [] : [last];
  });

const repeatsLeft = (doc: NoteDocument, left: ReadonlyArray<NoteRepeat>) => {
  const keys = new Set(left.map(({ key }) => key));
  return listWithout(doc, "also", (entries) =>
    entries.flatMap((entry, index) =>
      readRepeats([entry]).some(({ key }) => !keys.has(key)) ? [index] : [],
    ),
  );
};

/**
 * The one way a note changes, whoever asks. Keeps what the write would otherwise lose: the user's
 * words before a first new title, and the closing date a new `updated` stamp would move.
 */
export function noteChanges(note: StoredNote, patch: NotePatch, at: string): NoteChanges {
  const { title, status, repository, also, cause, trustedClose, outdated, closedAt, ...rest } =
    patch;
  const { doc, ticket } = note;
  const before = noteStatus(doc);
  // A YAML node among these values is written as it is, with its comments.
  const set: Record<string, unknown> = { ...rest };
  const append: Record<string, ReadonlyArray<unknown>> = {};

  if (title !== undefined && title !== doc.fields.title && ticket.said === null) {
    set["said"] = noteSaid(note);
    set["saidAbove"] = titleAbove(doc);
  }
  if (outdated === true) set["outdated"] = true;
  else if (outdated === false && ticket.outdated === true) set["outdated"] = null;
  if (note.closedAt !== null && ticket.closedAt === null) set["closedAt"] = note.closedAt;
  if (also !== undefined) {
    const kept = ticket.also.length;
    const keys = new Set(also.map(({ key }) => key));
    const left = ticket.also.filter(({ key }) => keys.has(key));
    if (left.length < kept && Equal.equals(also, left))
      set["also"] = repeatsLeft(doc, left) ?? also;
    else if (!Equal.equals(also.slice(0, kept), ticket.also)) set["also"] = also;
    else if (also.length > kept) append["also"] = also.slice(kept);
  }
  if (status === "open") {
    if (rest.picked || ticket.picked !== null) set["picked"] = null;
    if (rest.built || ticket.built !== null) set["built"] = null;
  }
  if (cause === "broke-again" && (rest.built || ticket.built !== null)) set["built"] = null;
  if (rest.built || (status !== undefined && status !== before)) {
    const trusted = trustedClose === true && (status ?? before) === "closed";
    if (trusted) set["trustedClose"] = true;
    else if (ticket.trustedClose === true) set["trustedClose"] = null;
  }
  if (status !== undefined && status !== before) {
    if (status === "open") {
      if (rest.brokeAgain || ticket.brokeAgain !== null) set["brokeAgain"] = null;
    } else if (rest.repeatOf || ticket.repeatOf !== null) {
      set["repeatOf"] = null;
    }
    set["closedAt"] = status === "closed" ? (closedAt ?? at) : null;
    if (cause === "start-failed") {
      const history = historyUndone(doc);
      if (history !== null) set["history"] = history;
    } else {
      const moved = status === "open" ? "reopened" : status;
      const entry: NoteHistoryEntry = { at, event: cause ?? moved };
      append["history"] = ticket.history.length > 0 ? [entry] : [...noteHistory(note), entry];
    }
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

/** `patch` with `said` in place of all the user's words, above and in the body. */
export function newWordsChanges(
  note: StoredNote,
  said: string,
  patch: NotePatch,
  at: string,
): NoteChanges {
  const { ticket, ...changes } = noteChanges(note, patch, at);
  return {
    // A file without a title takes it from the body, which goes away here.
    title: note.doc.fields.title,
    ...changes,
    body: said.trim() === "" ? "" : said,
    ticket: { append: {}, ...ticket, set: { ...ticket?.set, said, saidAbove: "" } },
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
  readonly flag: boolean;
  /** Whether the user, or an agent with full access, wrote this. */
  readonly trusted?: boolean;
}

export function newNoteTicket(
  draft: NoteDraft,
  body: string,
  at: string,
): NonNullable<NoteChanges["ticket"]> {
  const opened: NoteHistoryEntry = { at, event: "opened" };
  return {
    set: {
      said: draft.said,
      saidAbove: body === "" ? draft.said : "",
      ...(draft.source === null ? {} : { source: draft.source }),
      ...(draft.filling ? { filling: true } : {}),
      ...(draft.flag ? { flag: true } : {}),
      ...(draft.trusted ? { trustedReport: true } : {}),
      // Given at save, so no guess: deleted from the file, a write-up must not fill it again.
      ...(draft.repository === null ? {} : { repositoryChosen: true }),
    },
    append: { history: [opened] },
  };
}
