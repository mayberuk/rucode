import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { IssueAttachmentFile, IssueCreateInput } from "./issue.ts";
import { THREAD_SEARCH_QUERY_MAX_LENGTH } from "./threadSearch.ts";

export const NoteStatus = Schema.Literals(["open", "picked-up", "closed"]);
export type NoteStatus = typeof NoteStatus.Type;

export const NoteKey = TrimmedNonEmptyString.check(Schema.isMaxLength(255));
export type NoteKey = typeof NoteKey.Type;

/** `YYYY-MM-DD` in the user's own time zone, which only the client knows. */
export const NoteDay = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
export type NoteDay = typeof NoteDay.Type;

export const NOTE_TITLE_MAX_LENGTH = 200;
/** A title being written. `Note.title` has no limit, because older notes hold longer ones. */
export const NoteTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(NOTE_TITLE_MAX_LENGTH));
export type NoteTitle = typeof NoteTitle.Type;

const NoteLine = Schema.String.check(Schema.isMaxLength(600));

/** Where the user's words came from. `messageId` is null when only the thread is known. */
export const NoteSource = Schema.Struct({
  threadId: ThreadId,
  messageId: Schema.NullOr(MessageId),
  threadTitle: Schema.String,
  at: IsoDateTime,
  by: Schema.Literals(["user", "agent"]),
});
export type NoteSource = typeof NoteSource.Type;

/** The part a model writes under the user's words. */
export const NoteWriteUp = Schema.Struct({
  kind: Schema.Literals(["problem", "idea"]),
  gist: NoteLine,
  want: NoteLine,
  where: NoteLine,
  done: Schema.Array(NoteLine).check(Schema.isMaxLength(3)),
});
export type NoteWriteUp = typeof NoteWriteUp.Type;

export const NoteKind = NoteWriteUp.fields.kind;
export type NoteKind = typeof NoteKind.Type;

/** What the writer was not sure of. Picking an answer replaces the write-up's `line` with `text`. */
export const NoteAsk = Schema.Struct({
  question: NoteLine,
  line: Schema.Literals(["gist", "want", "where"]),
  answers: Schema.Array(Schema.Struct({ label: NoteLine, text: NoteLine })).check(
    Schema.isMinLength(2),
    Schema.isMaxLength(3),
  ),
});
export type NoteAsk = typeof NoteAsk.Type;

/** What brings a note back: a day, another note closing, or something only the user can see. */
export const NoteComesBack = Schema.Union([
  Schema.Struct({ type: Schema.Literal("date"), day: NoteDay }),
  Schema.Struct({ type: Schema.Literal("note"), key: NoteKey, title: Schema.String }),
  Schema.Struct({ type: Schema.Literal("event"), text: NoteLine }),
]);
export type NoteComesBack = typeof NoteComesBack.Type;

/** A repeat that joined this note. `key` names the repeat's own note, which stays readable. */
export const NoteRepeat = Schema.Struct({
  key: NoteKey,
  text: Schema.String,
  source: Schema.NullOr(NoteSource),
  at: IsoDateTime,
});
export type NoteRepeat = typeof NoteRepeat.Type;

export const NoteHistoryEntry = Schema.Struct({
  at: IsoDateTime,
  event: Schema.Literals(["opened", "picked-up", "closed", "reopened", "broke-again", "stopped"]),
});
export type NoteHistoryEntry = typeof NoteHistoryEntry.Type;

/** `key` names the note that keeps the file, which is a joined repeat for some of them. */
export const NoteAttachment = Schema.Struct({
  key: NoteKey,
  ...IssueAttachmentFile.fields,
});
export type NoteAttachment = typeof NoteAttachment.Type;

const NoteBuilt = Schema.Struct({ url: TrimmedNonEmptyString, label: TrimmedNonEmptyString });

const NoteRepositoryName = TrimmedNonEmptyString.check(Schema.isMaxLength(512));

/** A repository the write-up filled in, and the words of the note it rests on. */
export const NoteFilledRepository = Schema.Struct({
  name: NoteRepositoryName,
  quote: NoteLine,
});
export type NoteFilledRepository = typeof NoteFilledRepository.Type;

/** How a quote is matched against a note's words, when filling a repository and when dropping it. */
export const plainNoteWords = (text: string) => text.replace(/\s+/gu, " ").trim().toLowerCase();

/** Set or cleared by someone, in the app or by deleting the line in the file. */
export const isRepositoryByHand = (note: {
  readonly repository: string | null;
  readonly filledRepository?: NoteFilledRepository;
  readonly repositoryChosen?: boolean;
}) =>
  note.repositoryChosen === true ||
  (note.repository === null && note.filledRepository !== undefined);

export const Note = Schema.Struct({
  key: NoteKey,
  title: TrimmedNonEmptyString,
  /** The user's own words, unchanged by any write-up. */
  said: Schema.String,
  /** The Markdown under the file's front matter. */
  body: Schema.String,
  status: NoteStatus,
  someday: Schema.Boolean,
  /** Saved, with its write-up still to come. */
  filling: Schema.Boolean,
  repository: Schema.NullOr(TrimmedNonEmptyString),
  /** What a write-up filled in. A different `repository` was set by someone else since. */
  filledRepository: Schema.optionalKey(NoteFilledRepository),
  /** `repository` was set or cleared by hand. No write-up changes it after that. */
  repositoryChosen: Schema.optionalKey(Schema.Boolean),
  attachments: Schema.Array(NoteAttachment),
  source: Schema.NullOr(NoteSource),
  also: Schema.Array(NoteRepeat),
  writeUp: Schema.NullOr(NoteWriteUp),
  ask: Schema.NullOr(NoteAsk),
  /** Oldest first. */
  history: Schema.Array(NoteHistoryEntry),
  comesBack: Schema.NullOr(NoteComesBack),
  /** How many days the user put this note off, the last of them `skippedOn`. */
  skips: NonNegativeInt,
  skippedOn: Schema.NullOr(NoteDay),
  /** The user reported something broken. */
  flag: Schema.Boolean,
  /** The name of the job waiting on this note. */
  blocks: Schema.NullOr(Schema.String),
  /** The note that holds this one's words, which leaves this one out of every list. */
  joined: Schema.NullOr(NoteKey),
  /**
   * The Closed note this one seems to report again. `checking` until the check ends. `unclear`
   * (any answer but the same fault) and `held-twice` (the same fault, whose fix already failed
   * once today) are final, and leave this a note of its own.
   */
  repeatOf: Schema.NullOr(
    Schema.Struct({
      key: NoteKey,
      state: Schema.Literals(["checking", "same", "unclear", "held-twice"]),
    }),
  ),
  /** Set while this note is worked on again because of the report `key` names. */
  brokeAgain: Schema.NullOr(
    Schema.Struct({
      key: NoteKey,
      at: IsoDateTime,
      /** The `built` that did not hold, when one was recorded. */
      earlier: Schema.optionalKey(NoteBuilt),
    }),
  ),
  /** The thread working on it, kept once closed so the ticket can still link there. */
  picked: Schema.NullOr(Schema.Struct({ threadId: ThreadId })),
  /** What closing it produced, for the user to try. */
  built: Schema.NullOr(NoteBuilt),
  /**
   * The user, or an agent with full access, wrote this and closed it. Without both, a repeat waits
   * for the user: work that starts by itself can have more access than the agent that caused it.
   */
  trustedReport: Schema.optionalKey(Schema.Boolean),
  trustedClose: Schema.optionalKey(Schema.Boolean),
  /** What the user set by hand. No later write-up changes it. */
  chosen: Schema.optionalKey(Schema.Array(Schema.Literals(["title", "kind", "said"]))),
  /** The user changed the words, and no write-up of the new ones has succeeded yet. */
  outdated: Schema.optionalKey(Schema.Boolean),
  created: IsoDateTime,
  updated: IsoDateTime,
  closedAt: Schema.NullOr(IsoDateTime),
});
export type Note = typeof Note.Type;

export const NoteRow = Schema.Struct({
  key: Note.fields.key,
  title: Note.fields.title,
  status: Note.fields.status,
  someday: Note.fields.someday,
  filling: Note.fields.filling,
  repository: Note.fields.repository,
  source: Note.fields.source,
  /** Null without a write-up; absent on older servers. */
  kind: Schema.optionalKey(Schema.NullOr(NoteKind)),
  comesBack: Note.fields.comesBack,
  blocks: Note.fields.blocks,
  built: Note.fields.built,
  checking: Schema.Boolean,
  picked: Schema.optionalKey(Note.fields.picked),
  brokeAgain: Schema.Boolean,
  /** Reports a fault whose fix failed twice within a day, so it waits for the user. */
  heldTwice: Schema.Boolean,
  created: Note.fields.created,
  closedAt: Note.fields.closedAt,
});
export type NoteRow = typeof NoteRow.Type;

export const NoteAddInput = Schema.Struct({
  /** Not trimmed: these are the user's words. Blank only makes sense beside an attachment. */
  said: Schema.String.check(Schema.isMaxLength(65_536)),
  /** The user reported something broken. */
  flag: Schema.Boolean,
  threadId: Schema.optional(ThreadId),
  messageId: Schema.optional(MessageId),
  repository: IssueCreateInput.fields.repository,
  attachmentIds: IssueCreateInput.fields.attachmentIds,
  attachmentNames: IssueCreateInput.fields.attachmentNames,
});
export type NoteAddInput = typeof NoteAddInput.Type;

/** Only the fields to change. A field equal to the stored one counts as not sent. */
export const NoteEditInput = Schema.Struct({
  key: NoteKey,
  title: Schema.optional(NoteTitle),
  said: Schema.optional(NoteAddInput.fields.said),
  kind: Schema.optional(NoteKind),
});
export type NoteEditInput = typeof NoteEditInput.Type;

export const NoteKeyInput = Schema.Struct({ key: NoteKey });
export type NoteKeyInput = typeof NoteKeyInput.Type;

export const NoteAuthorFilter = Schema.Literals(["yours", "agents", "all"]);
export type NoteAuthorFilter = typeof NoteAuthorFilter.Type;

export const NotesListInput = Schema.Struct({
  tab: Schema.Literals(["open", "closed", "someday"]),
  today: NoteDay,
  /** Absent, as older clients send it, lists the user's notes first and then agents'. */
  by: Schema.optional(NoteAuthorFilter),
  repository: Schema.optional(NoteRepositoryName),
  cursor: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(4_096))),
  order: Schema.optional(Schema.Literal("date")),
  /** Reads tab counts and repository names without opening a page of notes. */
  metadataOnly: Schema.optional(Schema.Literal(true)),
});
export type NotesListInput = typeof NotesListInput.Type;

export const NotesListResult = Schema.Struct({
  rows: Schema.Array(NoteRow),
  order: NotesListInput.fields.order,
  /** Sent back as `cursor` for the next page; null on the last one. */
  nextCursor: Schema.NullOr(TrimmedNonEmptyString),
  pickedUp: Schema.Array(Schema.Struct({ key: NoteKey, title: Note.fields.title })),
  /** The whole tab by author, on the first page only; absent on older servers. */
  counts: Schema.optional(Schema.Struct({ yours: NonNegativeInt, agents: NonNegativeInt })),
  /** Every repository the tab names, on the first page only; absent on older servers. */
  repositories: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type NotesListResult = typeof NotesListResult.Type;

export const NoteStartInput = Schema.Struct({
  key: NoteKey,
  /** Where to start the thread when the note's repository does not settle it. */
  projectId: Schema.optional(ProjectId),
});
export type NoteStartInput = typeof NoteStartInput.Type;

export const NoteSetStatusInput = Schema.Struct({
  key: NoteKey,
  status: NoteStatus,
  /** The thread working on it. Picked up needs one. */
  threadId: Schema.optional(ThreadId),
  /** What fixed it, only with Closed. A fault that comes back starts by itself only if it has one. */
  built: Schema.optional(NoteBuilt),
});
export type NoteSetStatusInput = typeof NoteSetStatusInput.Type;

export const NoteLaterInput = Schema.Struct({ key: NoteKey, today: NoteDay });
export type NoteLaterInput = typeof NoteLaterInput.Type;

export const NoteComesBackInput = Schema.Struct({
  key: NoteKey,
  /** Null clears it. */
  comesBack: Schema.NullOr(NoteComesBack),
  someday: Schema.Boolean,
});
export type NoteComesBackInput = typeof NoteComesBackInput.Type;

/** `undo` as the change returned it. Refused once anyone has moved the note since. */
export const NoteUndoInput = Schema.Struct({ key: NoteKey, undo: TrimmedNonEmptyString });
export type NoteUndoInput = typeof NoteUndoInput.Type;

export const NoteChanged = Schema.Struct({
  ...Note.fields,
  /** Null when the request changed nothing; absent on older servers. */
  undo: Schema.optionalKey(Schema.NullOr(NoteUndoInput.fields.undo)),
});
export type NoteChanged = typeof NoteChanged.Type;

export const NoteAnswerInput = Schema.Struct({
  key: NoteKey,
  /** The question as the client showed it, so an answer to a replaced question is refused. */
  question: NoteAsk.fields.question,
  /** The picked answer's `label`. */
  answer: NoteLine,
});
export type NoteAnswerInput = typeof NoteAnswerInput.Type;

export const NotesFiveInput = Schema.Struct({ today: NoteDay });
export type NotesFiveInput = typeof NotesFiveInput.Type;

export const NotesSearchInput = Schema.Struct({
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(THREAD_SEARCH_QUERY_MAX_LENGTH)),
  page: Schema.optional(
    Schema.Struct({
      offset: NonNegativeInt,
      repository: Schema.optional(NoteRepositoryName),
    }),
  ),
});
export type NotesSearchInput = typeof NotesSearchInput.Type;

export const NoteMatch = Schema.Struct({
  key: NoteKey,
  title: Note.fields.title,
  status: NoteStatus,
  someday: Schema.Boolean,
  snippet: Schema.NullOr(Schema.String),
  row: Schema.optionalKey(NoteRow),
  /** On the scale of `OrchestrationThreadSearchMatch.quality`. */
  quality: Schema.Finite,
  created: IsoDateTime,
});
export type NoteMatch = typeof NoteMatch.Type;

export const NotesSearchResult = Schema.Struct({
  matches: Schema.Array(NoteMatch),
  nextOffset: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
});
export type NotesSearchResult = typeof NotesSearchResult.Type;

export class NoteError extends Schema.TaggedError<NoteError>()("NoteError", {
  reason: Schema.Literals(["not_found", "invalid", "failed", "start_failed"]),
  /** Shown to the user and logged, so it never quotes a note. */
  detail: TrimmedNonEmptyString,
}) {
  override get message(): string {
    return this.detail;
  }
}
