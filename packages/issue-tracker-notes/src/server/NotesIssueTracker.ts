// oxlint-disable effecttsgo/global-date -- The options' `now` and the note file API both deal in plain Dates.
/**
 * A folder of Markdown notes as an issue tracker. Each note is `<key>.md` with its files in
 * `attachments/<key>/`. Editors, agents and sync tools change the folder behind this tracker's
 * back, so nothing is held in memory but a parse cache: every call reads the folder again.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as PlatformError from "effect/PlatformError";
import {
  IssueTrackerKind,
  type IssueActor,
  type IssueCapabilities,
  type IssueState,
} from "@t3tools/contracts/issue";
import {
  NoteError,
  NoteSource,
  plainNoteWords,
  type Note,
  type NoteAttachment,
} from "@t3tools/contracts/note";
import {
  IssueTrackerError,
  type IssueTrackerApi,
  type TrackerAttachmentUpload,
  type TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

import {
  hasBrokenFrontMatter,
  isNoteFileName,
  isStrayFileName,
  newNoteKey,
  parseNoteFile,
  rewriteNote,
  serializeNewNote,
  type NoteChanges,
  type NoteDocument,
  type NoteFields,
  type NoteStateValue,
} from "./noteFile.ts";
import {
  newNoteText,
  newNoteTicket,
  newWordsChanges,
  noteChanges,
  noteHistory,
  NotePatch,
  noteSaid,
  noteStatus,
  readNoteTicket,
  STATUS_OF_STATE,
  type NoteDraft,
  type NoteTicket,
  type StoredNote,
} from "./noteTicket.ts";

export const NOTES_TRACKER_KIND = "notes";
export const NOTES_HOST = "notes";
export const NOTES_SCOPE = "notes";

export interface NotesTrackerOptions {
  /** Resolved on every call so a changed setting applies without a restart. */
  readonly directory: Effect.Effect<string>;
  readonly now?: () => Date;
  readonly random?: () => number;
}

export interface NewNote extends NoteDraft {
  readonly attachments: ReadonlyArray<TrackerAttachmentUpload>;
}

/** The notes as tickets, over the same files, cache and write locks as the tracker. */
export interface NotesStore {
  /** Every readable note that has not joined another, in no particular order. */
  readonly list: Effect.Effect<ReadonlyArray<Note>, NoteError>;
  readonly get: (key: string) => Effect.Effect<Note, NoteError>;
  readonly add: (note: NewNote) => Effect.Effect<Note, NoteError>;
  /**
   * Runs `change` on a fresh read while no other write to the note can start, so two callers never
   * lose each other's work. Null writes nothing. Returns the note as it then stands.
   */
  readonly update: (
    key: string,
    change: (note: Note) => NotePatch | null,
  ) => Effect.Effect<Note, NoteError>;
  /** As `update`, for the user's own edit: the only call that can replace the note's words. */
  readonly edit: (
    key: string,
    change: (note: Note) => { readonly patch: NotePatch; readonly said?: string } | null,
  ) => Effect.Effect<Note, NoteError>;
  /**
   * Moves the repeat `key` and what it collected to `into`, or to the note `into` has joined, and
   * returns that note. Safe to run again after a stop. A repeat reworded meanwhile stays its own
   * note and leaves nothing there. `requireOpen` also keeps one whose words the user ever edited,
   * and one that is no longer open, whose words can still land on the target.
   */
  readonly join: (
    key: string,
    into: string,
    options?: { readonly requireOpen: boolean },
  ) => Effect.Effect<Note, NoteError>;
}

const KIND = IssueTrackerKind.make(NOTES_TRACKER_KIND);

const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: false,
  labels: true,
  assignees: false,
  reactions: false,
  templates: false,
  linkedPullRequests: false,
  events: false,
  search: true,
  attachments: true,
};

/** Notes have no accounts: whoever runs this server wrote every one of them. */
const VIEWER: IssueActor = { login: "you", name: null, avatarUrl: null };
const AGENT: IssueActor = { login: "agent", name: null, avatarUrl: null };

const NOTE_STATES: ReadonlyArray<{
  readonly value: NoteStateValue;
  readonly state: IssueState;
  /** What older apps, which know the states by their first names, still ask for. */
  readonly formerName?: string;
}> = [
  { value: "open", state: { category: "open", name: "Open" } },
  {
    value: "in-progress",
    state: { category: "open", name: "Picked up" },
    formerName: "In progress",
  },
  { value: "done", state: { category: "closed", name: "Closed" }, formerName: "Done" },
];

const ATTACHMENTS_FOLDER = "attachments";
const MAX_KEY_ATTEMPTS = 8;
/** How many notes `join` follows from one to the one it joined. */
const MAX_JOIN_STEPS = 10;
/** Far above any note a person writes; a bigger `.md` is a log or a dump that would sit in memory. */
const MAX_NOTE_BYTES = 1024 * 1024;
/** In UTF-8 bytes: leaves room under the 255-byte file name limit for a de-duplicating suffix. */
const MAX_ATTACHMENT_NAME_BYTES = 200;

const utf8 = new TextEncoder();
const byteLength = (text: string) => utf8.encode(text).length;

function truncateToBytes(text: string, max: number): string {
  let kept = "";
  let bytes = 0;
  for (const char of text) {
    bytes += byteLength(char);
    if (bytes > max) break;
    kept += char;
  }
  return kept;
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  heic: "image/heic",
  pdf: "application/pdf",
  json: "application/json",
  zip: "application/zip",
  txt: "text/plain",
  log: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  html: "text/html",
  mp4: "video/mp4",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
};

const mimeTypeOf = (name: string) => {
  const dot = name.lastIndexOf(".");
  return (
    (dot > 0 ? MIME_TYPES[name.slice(dot + 1).toLowerCase()] : undefined) ??
    "application/octet-stream"
  );
};

const fail = (
  operation: string,
  reason: IssueTrackerError["reason"],
  detail: string,
  cause?: unknown,
) =>
  new IssueTrackerError({
    tracker: KIND,
    operation,
    reason,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";

const sameFile = (a: FileSystem.File.Info, b: FileSystem.File.Info) =>
  a.type === b.type &&
  a.dev === b.dev &&
  Option.getOrUndefined(a.ino) === Option.getOrUndefined(b.ino) &&
  Number(a.size) === Number(b.size) &&
  Option.getOrUndefined(Option.map(a.mtime, (date) => date.getTime())) ===
    Option.getOrUndefined(Option.map(b.mtime, (date) => date.getTime()));

const notFound = (operation: string) =>
  fail(operation, "not-found", "There is no note by that key.");

const toNoteError = (error: IssueTrackerError) =>
  new NoteError({
    reason: error.reason === "not-found" ? "not_found" : "failed",
    detail: error.detail.trim() || "The notes folder could not be used.",
  });

// Decoding also drops fields the type does not name, such as the user's words.
const decodePatch = Schema.decodeEffect(NotePatch);
const decodeSource = Schema.decodeEffect(Schema.NullOr(NoteSource));

const invalid = (detail: string) => new NoteError({ reason: "invalid", detail });

const failedOn =
  (operation: string) =>
  <A, R>(effect: Effect.Effect<A, PlatformError.PlatformError, R>) =>
    Effect.mapError(effect, (cause) => fail(operation, "failed", cause.message, cause));

/**
 * A key names exactly one note file directly inside the folder, never a path out of it. Edge
 * whitespace is refused because the wire trims keys, so such a note could be listed but not opened.
 */
const isNoteKey = (key: string) =>
  key.length > 0 &&
  key.trim() === key &&
  key !== "." &&
  key !== ".." &&
  !/[/\\\0]/u.test(key) &&
  isNoteFileName(`${key}.md`);

function cleanAttachmentName(raw: string): string {
  const segment = (raw.split(/[/\\]/u).at(-1) ?? "")
    .split("")
    .filter((char) => char.charCodeAt(0) >= 0x20 && char.charCodeAt(0) !== 0x7f)
    .join("")
    .trim();
  return segment === "" || segment === "." || segment === ".." ? "attachment" : segment;
}

function attachmentFileName(raw: string): string {
  const name = cleanAttachmentName(raw);
  if (byteLength(name) <= MAX_ATTACHMENT_NAME_BYTES) return name;
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : "";
  const stem = extension === "" ? name : name.slice(0, dot);
  return truncateToBytes(stem, MAX_ATTACHMENT_NAME_BYTES - byteLength(extension)) + extension;
}

function uniqueName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${stem}-${suffix}${extension}`;
    if (!taken.has(candidate)) return candidate;
  }
}

const isoOfMillis = (millis: number) => new Date(millis).toISOString();

/** Front matter a person wrote may hold any date spelling; the wire wants ISO-8601. */
const isoOr = (value: string, fallback: string) => {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed.toISOString();
};

interface CachedNote {
  readonly mtimeMs: number;
  readonly size: number;
  readonly doc: NoteDocument;
  readonly ticket: NoteTicket;
}

interface ListedNote extends StoredNote {
  readonly summary: TrackerIssueSummary;
}

export const make = Effect.fn("NotesIssueTracker.make")(function* (
  options: NotesTrackerOptions,
): Effect.fn.Return<
  IssueTrackerApi & { readonly notes: NotesStore },
  never,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = options.now ?? (() => new Date());
  const random = options.random ?? Math.random;

  const parsed = new Map<string, CachedNote>();
  const warned = new Map<string, string>();
  const writing = new Map<string, Semaphore.Semaphore>();
  // Two joins in opposite directions would each pass the circle check and hide both notes.
  const joining = Semaphore.makeUnsafe(1);

  // A relative setting would resolve against the server's working directory, which nobody chose.
  const folderFor = (operation: string) =>
    options.directory.pipe(
      Effect.flatMap((folder) => {
        const resolved = path.resolve(folder);
        return path.isAbsolute(folder) && path.dirname(resolved) !== resolved
          ? Effect.succeed(resolved)
          : Effect.fail(
              fail(
                operation,
                "failed",
                "The notes folder setting must be an absolute path that is not a filesystem root.",
              ),
            );
      }),
    );
  const notePath = (folder: string, key: string) => path.join(folder, `${key}.md`);
  const attachmentsPath = (folder: string, key: string) =>
    path.join(folder, ATTACHMENTS_FOLDER, key);

  const fileUrl = (file: string) =>
    path.toFileUrl(file).pipe(
      Effect.map((url) => url.href),
      Effect.orElseSucceed(() => `file://${file}`),
    );

  const requireKey = (operation: string, key: string) =>
    isNoteKey(key) ? Effect.succeed(key) : Effect.fail(notFound(operation));

  /**
   * The folder resolved, or null when a link inside the notes folder leads out of it (a synced
   * folder can carry links to anywhere on the machine).
   */
  const realSubfolder = Effect.fnUntraced(function* (
    root: string,
    ...segments: ReadonlyArray<string>
  ) {
    const [realRoot, real] = yield* Effect.all([
      fs.realPath(root),
      fs.realPath(path.join(root, ...segments)),
    ]);
    return real === path.join(realRoot, ...segments) ? real : null;
  });

  /** Null when no regular file is there. Never follows a link, and never reads an oversized file. */
  const readNoteText = Effect.fnUntraced(function* (operation: string, file: string) {
    // Saves rename over the note without blocking readers, so a read that lost that race repeats.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = yield* fs.lstat(file).pipe(
        Effect.catchIf(isNotFound, () => Effect.succeed(null)),
        failedOn(operation),
      );
      if (before === null) return null;
      if (before.type === "SymbolicLink") {
        return yield* fail(
          operation,
          "failed",
          "The note is a link, and notes do not follow links.",
        );
      }
      if (before.type !== "File") return null;
      if (Number(before.size) > MAX_NOTE_BYTES) {
        return yield* fail(operation, "failed", "The note file is over 1 MiB, so it is not read.");
      }
      const text = yield* fs.readFileString(file).pipe(failedOn(operation));
      // The read follows a link swapped in after the first check; this catches the swap.
      const after = yield* fs.lstat(file).pipe(failedOn(operation));
      if (sameFile(before, after)) return { text, info: before };
    }
    return yield* fail(operation, "failed", "The note changed while it was being read.");
  });

  const toNote = Effect.fnUntraced(function* (file: string, key: string, note: CachedNote) {
    const { doc, ticket } = note;
    const { fields } = doc;
    const createdAt = isoOr(fields.created, isoOfMillis(note.mtimeMs));
    const stamped = isoOr(fields.updated, createdAt);
    // An editor or an agent changes the file without touching its front matter.
    const updatedAt = Date.parse(stamped) >= note.mtimeMs ? stamped : isoOfMillis(note.mtimeMs);
    const known = NOTE_STATES.find((entry) => entry.value === fields.state) ?? NOTE_STATES[0]!;
    const closedAt = known.state.category === "closed" ? (ticket.closedAt ?? stamped) : null;
    const repository = fields.repository?.trim();
    const labels = [
      ...new Set(fields.labels.map((label) => label.trim()).filter((label) => label !== "")),
    ];
    const summary: TrackerIssueSummary = {
      key,
      displayKey: key,
      title: fields.title.trim() || key,
      url: yield* fileUrl(file),
      author: ticket.source?.by === "agent" ? AGENT : VIEWER,
      state: known.state,
      createdAt,
      updatedAt,
      closedAt,
      assignees: [],
      labels: labels.map((name) => ({ name, color: null })),
      commentCount: 0,
      ...(repository && repository.length <= 512 ? { repository } : {}),
    };
    return { summary, doc, ticket, created: createdAt, closedAt } satisfies ListedNote;
  });

  const parseCached = (key: string, text: string, modified: Date, size: number): CachedNote => {
    const doc = parseNoteFile(text, { key, modified });
    return { mtimeMs: modified.getTime(), size, doc, ticket: readNoteTicket(doc) };
  };

  /** Null when no regular note file is there. */
  const readCached = Effect.fnUntraced(function* (operation: string, file: string, key: string) {
    const info = yield* fs.lstat(file).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed(null)),
      failedOn(operation),
    );
    if (info === null) return null;
    const cached = parsed.get(file);
    if (cached !== undefined && info.type === "File") {
      const mtimeMs = Option.getOrElse(info.mtime, () => new Date(0)).getTime();
      if (cached.mtimeMs === mtimeMs && cached.size === Number(info.size)) return cached;
    }
    const read = yield* readNoteText(operation, file);
    if (read === null) return null;
    const modified = Option.getOrElse(read.info.mtime, () => new Date(0));
    const note = parseCached(key, read.text, modified, Number(read.info.size));
    parsed.set(file, note);
    return note;
  });

  const readListed = Effect.fnUntraced(function* (folder: string, name: string) {
    const key = name.slice(0, -".md".length);
    const file = path.join(folder, name);
    // One bad file is skipped with a warning and never fails the listing.
    const note = yield* readCached("listIssues", file, key).pipe(
      Effect.catch((cause) => {
        const signature = cause.detail;
        if (warned.get(file) === signature) return Effect.succeed(null);
        warned.set(file, signature);
        return Effect.logWarning("Skipping a note that could not be read", {
          path: file,
          cause: signature,
        }).pipe(Effect.as(null));
      }),
    );
    if (note === null) return null;
    warned.delete(file);
    return yield* toNote(file, key, note);
  });

  const readFolder = Effect.fn("NotesIssueTracker.readFolder")(function* (folder: string) {
    const names = yield* fs.readDirectory(folder).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed<ReadonlyArray<string>>([])),
      failedOn("listIssues"),
    );
    const noteNames = names.filter(
      (name) => name.endsWith(".md") && isNoteKey(name.slice(0, -".md".length)),
    );
    const present = new Set(noteNames.map((name) => path.join(folder, name)));
    for (const file of parsed.keys()) {
      if (path.dirname(file) === folder && !present.has(file)) parsed.delete(file);
    }
    const notes = yield* Effect.forEach(noteNames, (name) => readListed(folder, name), {
      concurrency: 16,
    });
    return notes.filter((note) => note !== null).filter((note) => note.ticket.joined === null);
  });

  const readOne = Effect.fn("NotesIssueTracker.readOne")(function* (
    operation: string,
    rawKey: string,
  ) {
    const key = yield* requireKey(operation, rawKey);
    const file = notePath(yield* folderFor(operation), key);
    const note = yield* readCached(operation, file, key);
    if (note === null) return yield* notFound(operation);
    return yield* toNote(file, key, note);
  });

  /** A reader only ever sees the old file or the whole new one, never half a write. */
  const writeAtomically = Effect.fn("NotesIssueTracker.writeAtomically")(function* (
    operation: string,
    file: string,
    text: string,
  ) {
    // The reader refuses a bigger file, so writing one would lose the note from every list.
    if (byteLength(text) > MAX_NOTE_BYTES) {
      return yield* fail(operation, "failed", "The note would be over 1 MiB, so it is not saved.");
    }
    const nonce = yield* Random.nextIntBetween(0, 2 ** 31);
    const temp = path.join(path.dirname(file), `.${path.basename(file)}.${nonce.toString(36)}.tmp`);
    yield* fs.writeFileString(temp, text).pipe(
      Effect.andThen(fs.rename(temp, file)),
      Effect.onError(() => fs.remove(temp, { force: true }).pipe(Effect.ignore)),
      failedOn(operation),
    );
  });

  const copyAttachments = Effect.fnUntraced(function* (
    attachments: ReadonlyArray<TrackerAttachmentUpload>,
    folder: string,
    taken: Set<string>,
    added?: string[],
  ) {
    for (const attachment of attachments) {
      const name = uniqueName(attachmentFileName(attachment.name), taken);
      const file = path.join(folder, name);
      taken.add(name);
      added?.push(file);
      yield* fs.copyFile(attachment.path, file);
    }
  });

  const updateAttachments = Effect.fn("NotesIssueTracker.updateAttachments")(function* (
    root: string,
    key: string,
    additions: ReadonlyArray<TrackerAttachmentUpload>,
    removals: ReadonlyArray<string>,
    write: Effect.Effect<void, IssueTrackerError>,
  ) {
    if (additions.length === 0 && removals.length === 0) return yield* write;
    if (removals.some((name) => cleanAttachmentName(name) !== name || isStrayFileName(name))) {
      return yield* fail("update", "failed", "An attachment must be named by its plain file name.");
    }
    if (additions.length > 0 && removals.length === 0) {
      yield* fs
        .makeDirectory(path.join(root, ATTACHMENTS_FOLDER), { recursive: true })
        .pipe(failedOn("update"));
      const base = yield* realSubfolder(root, ATTACHMENTS_FOLDER).pipe(failedOn("update"));
      if (base === null) {
        return yield* fail(
          "update",
          "failed",
          "The attachments folder inside the notes folder is a link.",
        );
      }
      yield* fs.makeDirectory(path.join(base, key)).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.void,
        ),
        failedOn("update"),
      );
    }
    const folder = yield* realSubfolder(root, ATTACHMENTS_FOLDER, key).pipe(failedOn("update"));
    if (folder === null) {
      return yield* fail("update", "failed", "The note's attachment folder is a link.");
    }
    const taken = new Set(yield* fs.readDirectory(folder).pipe(failedOn("update")));
    const filesToRemove = [...new Set(removals)];
    for (const name of filesToRemove) {
      if (!taken.has(name)) {
        return yield* fail("update", "not-found", "There is no attachment by that name.");
      }
      const info = yield* fs.lstat(path.join(folder, name)).pipe(failedOn("update"));
      if (info.type !== "File") {
        return yield* fail("update", "failed", "Only regular attachment files can be removed.");
      }
    }

    // Keep removed bytes until the note write commits so a failed edit can restore them.
    const added: string[] = [];
    const removed: Array<{ original: string; backup: string }> = [];
    let backupFolder: string | undefined;
    const cleanBackup = Effect.suspend(() =>
      backupFolder === undefined
        ? Effect.void
        : fs.remove(backupFolder, { recursive: true, force: true }),
    );
    yield* Effect.gen(function* () {
      yield* copyAttachments(additions, folder, taken, added).pipe(failedOn("update"));
      if (filesToRemove.length > 0) {
        backupFolder = yield* fs
          .makeTempDirectory({ directory: folder, prefix: ".removed-" })
          .pipe(failedOn("update"));
        for (const name of filesToRemove) {
          const original = path.join(folder, name);
          const backup = path.join(backupFolder, name);
          yield* fs.rename(original, backup).pipe(failedOn("update"));
          removed.push({ original, backup });
        }
      }
      yield* write;
    }).pipe(
      Effect.onError(() =>
        Effect.gen(function* () {
          yield* Effect.forEach(
            added,
            (file) => fs.remove(file, { force: true }).pipe(Effect.ignore),
            { discard: true },
          );
          yield* Effect.forEach(removed, ({ original, backup }) => fs.rename(backup, original), {
            discard: true,
          });
          yield* cleanBackup;
        }).pipe(Effect.ignore),
      ),
      Effect.andThen(cleanBackup.pipe(Effect.ignore)),
      Effect.uninterruptible,
    );
  });

  const readAttachmentFiles = Effect.fnUntraced(function* (
    operation: "listIssues" | "listAttachments",
    root: string,
    key: string,
  ) {
    const names = yield* fs.readDirectory(attachmentsPath(root, key)).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed<ReadonlyArray<string>>([])),
      failedOn(operation),
    );
    const kept = names.filter((name) => !isStrayFileName(name));
    if (kept.length === 0) return [];
    const folder = yield* realSubfolder(root, ATTACHMENTS_FOLDER, key).pipe(
      Effect.catchIf(isNotFound, () => Effect.succeed(null)),
      failedOn(operation),
    );
    if (folder === null) return [];
    const listingDetails = operation === "listAttachments";
    const files = yield* Effect.forEach(
      listingDetails ? kept.sort() : kept,
      (name) => {
        const file = path.join(folder, name);
        return fs.lstat(file).pipe(
          Effect.map((info) =>
            info.type === "File" ? { name, sizeBytes: Number(info.size), path: file } : null,
          ),
          Effect.catchIf(isNotFound, () => Effect.succeed(null)),
          failedOn(operation),
        );
      },
      { concurrency: listingDetails ? 16 : 1 },
    );
    return files.filter((file) => file !== null);
  });

  /** Read immediately before writing, so a field edited elsewhere since the last read survives. */
  const rewrite = Effect.fn("NotesIssueTracker.rewrite")(function* <E>(
    operation: string,
    rawKey: string,
    /** Null leaves the file as it is. */
    change: (note: ListedNote, at: string) => Effect.Effect<NoteChanges | null, E>,
    additions: ReadonlyArray<TrackerAttachmentUpload> = [],
    removals: ReadonlyArray<string> = [],
  ) {
    const key = yield* requireKey(operation, rawKey);
    const folder = yield* folderFor(operation);
    const file = notePath(folder, key);
    let lock = writing.get(file);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      writing.set(file, lock);
    }
    return yield* Effect.gen(function* () {
      const read = yield* readNoteText(operation, file);
      if (read === null) return yield* notFound(operation);
      if (hasBrokenFrontMatter(read.text)) {
        return yield* fail(
          operation,
          "failed",
          "The front matter at the top of this note is not valid YAML. Fix it in the file, then try again.",
        );
      }
      const modified = Option.getOrElse(read.info.mtime, () => new Date(0));
      const note = yield* toNote(
        file,
        key,
        parseCached(key, read.text, modified, Number(read.info.size)),
      );
      const at = now();
      const changes = yield* change(note, at.toISOString());
      if (changes === null) return note;
      const text = rewriteNote(note.doc, changes);
      yield* updateAttachments(
        folder,
        key,
        additions,
        removals,
        writeAtomically(operation, file, text),
      );
      return yield* toNote(file, key, parseCached(key, text, at, byteLength(text)));
    }).pipe(Semaphore.withPermit(lock));
  });

  const freshKey = Effect.fn("NotesIssueTracker.freshKey")(function* (folder: string) {
    for (let attempt = 0; attempt < MAX_KEY_ATTEMPTS; attempt += 1) {
      const key = newNoteKey(now(), random);
      const taken = yield* Effect.all([
        fs.exists(notePath(folder, key)),
        fs.exists(attachmentsPath(folder, key)),
      ]).pipe(failedOn("create"));
      if (!taken.some(Boolean)) return key;
    }
    return yield* fail("create", "failed", "Could not pick an unused name for the note.");
  });

  const newFields = (key: string, created: string) =>
    ({
      id: key,
      title: key,
      state: "open",
      repository: null,
      labels: [],
      created,
      updated: created,
    }) satisfies NoteFields;

  const createNote = Effect.fn("NotesIssueTracker.createNote")(function* (
    attachments: ReadonlyArray<TrackerAttachmentUpload>,
    textOf: (key: string, created: string) => string,
  ) {
    const folder = yield* folderFor("create");
    yield* fs.makeDirectory(folder, { recursive: true }).pipe(failedOn("create"));
    const key = yield* freshKey(folder);
    // Files land before the note, so no reader sees a note naming files not there yet.
    if (attachments.length > 0) {
      const base = yield* fs
        .makeDirectory(path.join(folder, ATTACHMENTS_FOLDER), { recursive: true })
        .pipe(Effect.andThen(realSubfolder(folder, ATTACHMENTS_FOLDER)), failedOn("create"));
      if (base === null) {
        return yield* fail(
          "create",
          "failed",
          "The attachments folder inside the notes folder is a link out of it, so no files are copied.",
        );
      }
      const target = path.join(base, key);
      // Removed on failure only once made here: a folder that already existed is not this note's.
      yield* fs
        .makeDirectory(target)
        .pipe(
          Effect.andThen(
            copyAttachments(attachments, target, new Set()).pipe(
              Effect.onError(() =>
                fs.remove(target, { recursive: true, force: true }).pipe(Effect.ignore),
              ),
            ),
          ),
          failedOn("create"),
        );
    }
    const at = now();
    const text = textOf(key, at.toISOString());
    const file = notePath(folder, key);
    yield* writeAtomically("create", file, text);
    return yield* toNote(file, key, parseCached(key, text, at, byteLength(text)));
  });

  const attachmentsOf = Effect.fnUntraced(function* (root: string, keys: ReadonlyArray<string>) {
    // A repeat's key comes from front matter a person can edit, so it is checked like a caller's.
    const files = yield* Effect.forEach([...new Set(keys)].filter(isNoteKey), (key) =>
      readAttachmentFiles("listAttachments", root, key).pipe(
        Effect.map((found) =>
          found.map(({ name, sizeBytes }): NoteAttachment => ({
            key,
            name,
            mimeType: mimeTypeOf(name),
            sizeBytes,
          })),
        ),
      ),
    );
    return files.flat();
  });

  const attachmentKeys = ({ summary, ticket }: ListedNote) => [
    summary.key,
    ...ticket.also.map((repeat) => repeat.key),
  ];

  const toTicketNote = (listed: ListedNote, attachments: ReadonlyArray<NoteAttachment>): Note => {
    const { summary, doc, ticket } = listed;
    const { said: _said, saidAbove: _saidAbove, ...fields } = ticket;
    return {
      ...fields,
      key: summary.key,
      title: summary.title,
      said: noteSaid(listed),
      body: doc.body,
      status: noteStatus(doc),
      repository: summary.repository ?? null,
      attachments,
      history: noteHistory(listed),
      created: listed.created,
      updated: summary.updatedAt,
      closedAt: listed.closedAt,
    };
  };

  const withAttachments = Effect.fnUntraced(function* (root: string, listed: ListedNote) {
    return toTicketNote(listed, yield* attachmentsOf(root, attachmentKeys(listed)));
  });

  const changeNote = Effect.fnUntraced(function* (
    key: string,
    change: Parameters<NotesStore["edit"]>[1],
  ) {
    const folder = yield* folderFor("update").pipe(Effect.mapError(toNoteError));
    const listed = yield* rewrite("update", key, (note, at) =>
      Effect.gen(function* () {
        const wanted = change(yield* withAttachments(folder, note));
        if (wanted === null) return null;
        const patch = yield* decodePatch(wanted.patch).pipe(
          Effect.mapError(() => invalid("The change to this note is not valid.")),
        );
        if (patch.joined === key) return yield* invalid("A note cannot join itself.");
        return wanted.said === undefined
          ? noteChanges(note, patch, at)
          : newWordsChanges(note, wanted.said, patch, at);
      }),
    ).pipe(Effect.mapError((error) => (error._tag === "NoteError" ? error : toNoteError(error))));
    return yield* withAttachments(folder, listed).pipe(Effect.mapError(toNoteError));
  });

  const notes: NotesStore = {
    list: Effect.gen(function* () {
      const folder = yield* folderFor("listIssues");
      const listed = yield* readFolder(folder);
      const withFiles = new Set(
        yield* fs.readDirectory(path.join(folder, ATTACHMENTS_FOLDER)).pipe(
          Effect.catchIf(isNotFound, () => Effect.succeed<ReadonlyArray<string>>([])),
          failedOn("listIssues"),
        ),
      );
      return yield* Effect.forEach(
        listed,
        (note) =>
          attachmentsOf(
            folder,
            attachmentKeys(note).filter((key) => withFiles.has(key)),
          ).pipe(Effect.map((attachments) => toTicketNote(note, attachments))),
        { concurrency: 16 },
      );
    }).pipe(Effect.mapError(toNoteError), Effect.withSpan("NotesStore.list")),

    get: Effect.fn("NotesStore.get")(function* (key) {
      const listed = yield* readOne("getIssue", key);
      return yield* withAttachments(yield* folderFor("getIssue"), listed);
    }, Effect.mapError(toNoteError)),

    add: Effect.fn("NotesStore.add")(function* (draft) {
      const source = yield* decodeSource(draft.source).pipe(
        Effect.mapError(() => invalid("The link to the thread is not valid.")),
      );
      const listed = yield* createNote(draft.attachments, (key, created) => {
        const { title, body } = newNoteText(key, draft.said);
        return serializeNewNote(
          { ...newFields(key, created), title, repository: draft.repository },
          body,
          newNoteTicket({ ...draft, source }, body, created),
        );
      }).pipe(Effect.mapError(toNoteError));
      return yield* folderFor("create").pipe(
        Effect.flatMap((folder) => withAttachments(folder, listed)),
        Effect.mapError(toNoteError),
      );
    }),

    update: Effect.fn("NotesStore.update")((key, change) =>
      changeNote(key, (note) => {
        const patch = change(note);
        return patch === null ? null : { patch };
      }),
    ),

    edit: Effect.fn("NotesStore.edit")(changeNote),

    join: Effect.fn("NotesStore.join")(function* (key, into, options) {
      // Not `get`: an update refuses broken front matter, whose raw text would pass for the words.
      const repeat = yield* notes.update(key, () => null);
      const seen = new Set([key]);
      let target = into;
      let older: Note;
      for (let step = 0; ; step += 1) {
        if (seen.has(target)) {
          return yield* invalid("A note cannot join itself or a note that joined it.");
        }
        seen.add(target);
        older = yield* notes.get(target);
        const next = older.joined;
        if (next === null) break;
        if (step === MAX_JOIN_STEPS) {
          return yield* invalid("That note leads through too many joined notes.");
        }
        target = next;
      }
      // Joined elsewhere, its words are already on that note and would land here a second time.
      if (
        repeat.joined !== null &&
        repeat.joined !== target &&
        !older.also.some((entry) => entry.key === key)
      ) {
        return yield* invalid("That note has already joined another one.");
      }
      const own = { key, text: repeat.said, source: repeat.source, at: repeat.created };
      // The words land before `joined` hides the repeat, so a stop in between loses nothing.
      const kept = yield* notes.update(target, (note) => {
        const known = new Set([note.key, ...note.also.map((entry) => entry.key)]);
        const added = [own, ...repeat.also].filter((entry) => !known.has(entry.key));
        return added.length === 0 ? null : { also: [...note.also, ...added] };
      });
      const copied = kept.also.find((entry) => entry.key === key)?.text;
      let reworded = false;
      yield* notes.update(key, (note) => {
        if (note.joined === target) return null;
        reworded =
          note.said !== copied ||
          (options?.requireOpen === true && note.chosen?.includes("said") === true);
        return reworded || (options?.requireOpen && note.status !== "open")
          ? null
          : { joined: target };
      });
      if (!reworded) return kept;
      const moved = new Set([key, ...repeat.also.map((entry) => entry.key)]);
      return yield* notes.update(target, ({ also }) => ({
        also: also.filter((entry) => !moved.has(entry.key)),
      }));
    }, Semaphore.withPermit(joining)),
  };

  const api: IssueTrackerApi = {
    kind: KIND,
    capabilities: CAPABILITIES,

    getViewer: () => Effect.succeed(VIEWER.login),

    listIssues: Effect.fn("NotesIssueTracker.listIssues")(function* (input) {
      const folder = yield* folderFor("listIssues");
      const notes = yield* readFolder(folder);
      const query = input.query?.trim().toLowerCase();
      const labels = (input.labels ?? []).map((label) => label.trim().toLowerCase());
      const involved =
        input.involvement === "all" ||
        (input.involvement === "authored" && input.viewer === VIEWER.login);
      const kept = notes.filter(({ summary, doc }) => {
        if (!involved || input.assignee !== undefined) return false;
        if (input.involvement === "authored" && summary.author?.login !== VIEWER.login) {
          return false;
        }
        if (input.state !== "all" && summary.state.category !== input.state) return false;
        const own = new Set(summary.labels.map((label) => label.name.toLowerCase()));
        if (!labels.every((label) => own.has(label))) return false;
        return (
          query === undefined ||
          query === "" ||
          summary.title.toLowerCase().includes(query) ||
          doc.body.toLowerCase().includes(query)
        );
      });
      const at = (summary: TrackerIssueSummary) =>
        input.sort === "created" ? summary.createdAt : summary.updatedAt;
      const sorted = kept
        .map((note) => note.summary)
        .toSorted(
          (a, b) =>
            Date.parse(at(b)) - Date.parse(at(a)) || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0),
        );
      const start = /^\d+$/u.test(input.cursor ?? "") ? Number(input.cursor) : 0;
      const end = start + input.limit;
      return {
        items: yield* Effect.forEach(
          sorted.slice(start, end),
          (item) =>
            readAttachmentFiles("listIssues", folder, item.key).pipe(
              Effect.map((files) => ({ ...item, attachmentCount: files.length })),
            ),
          { concurrency: 16 },
        ),
        nextCursor: end < sorted.length ? String(end) : null,
      };
    }),

    getIssue: Effect.fn("NotesIssueTracker.getIssue")(function* (input) {
      const { summary, doc } = yield* readOne("getIssue", input.key);
      return {
        ...summary,
        body: doc.body,
        viewer: VIEWER.login,
        viewerPermissions: {
          setState: true,
          comment: false,
          edit: true,
          labels: true,
          assignees: false,
        },
        states: NOTE_STATES.map((entry) => entry.state),
        comments: [],
        commentsCursor: null,
        events: [],
        linkedPullRequests: [],
      };
    }),

    getComments: () => Effect.succeed({ comments: [], nextCursor: null }),

    create: Effect.fn("NotesIssueTracker.create")(function* (input) {
      const { summary } = yield* createNote(input.attachments ?? [], (key, created) =>
        serializeNewNote(
          {
            ...newFields(key, created),
            title: input.title,
            repository: input.repository ?? null,
            labels: input.labels.map((label) => label.trim()).filter((label) => label !== ""),
          },
          input.body,
        ),
      );
      return { key: summary.key, displayKey: summary.displayKey, url: summary.url };
    }),

    update: Effect.fn("NotesIssueTracker.update")(function* (input) {
      if (input.assignees !== undefined && input.assignees.length > 0) {
        return yield* fail("update", "failed", "Notes have no assignees.");
      }
      yield* rewrite(
        "update",
        input.key,
        (note, at) => {
          const filled = note.ticket.filledRepository;
          // A filled repository rests on its quoted words, so an edit that drops them drops it.
          const quotes = (words: string) =>
            filled !== undefined && plainNoteWords(words).includes(plainNoteWords(filled.quote));
          const lostWords =
            input.body !== undefined &&
            input.repository === undefined &&
            !note.ticket.repositoryChosen &&
            note.summary.repository === filled?.name &&
            quotes(noteSaid(note)) &&
            !quotes(noteSaid({ ...note, doc: { ...note.doc, body: input.body } }));
          return Effect.succeed({
            ...noteChanges(
              note,
              {
                ...(input.title === undefined ? {} : { title: input.title }),
                ...(input.repository === undefined
                  ? {}
                  : { repository: input.repository, repositoryChosen: true }),
                ...(lostWords ? { repository: null, filledRepository: null } : {}),
              },
              at,
            ),
            ...(input.body === undefined ? {} : { body: input.body }),
            ...(input.labels === undefined
              ? {}
              : {
                  labels: input.labels.map((label) => label.trim()).filter((label) => label !== ""),
                }),
          });
        },
        input.addAttachments,
        input.removeAttachmentNames,
      );
    }),

    setState: Effect.fn("NotesIssueTracker.setState")(function* (input) {
      const wanted = NOTE_STATES.find(
        (entry) => entry.state.name === input.state || entry.formerName === input.state,
      );
      if (wanted === undefined) {
        return yield* fail(
          "setState",
          "failed",
          `A note has no state "${input.state}". Use ${NOTE_STATES.map((entry) => `"${entry.state.name}"`).join(", ")}.`,
        );
      }
      const status = STATUS_OF_STATE[wanted.value];
      yield* rewrite("setState", input.key, (note, at) =>
        Effect.succeed(
          noteChanges(
            note,
            status === "picked-up" && note.ticket.built !== null
              ? { status, built: null }
              : { status },
            at,
          ),
        ),
      );
    }),

    listAttachments: Effect.fn("NotesIssueTracker.listAttachments")(function* (input) {
      const key = yield* requireKey("listAttachments", input.key);
      const root = yield* folderFor("listAttachments");
      const files = yield* readAttachmentFiles("listAttachments", root, key);
      return files.map((file) => ({ ...file, mimeType: mimeTypeOf(file.name) }));
    }),

    attachmentPath: Effect.fn("NotesIssueTracker.attachmentPath")(function* ({ key, name }) {
      const operation = "attachmentPath";
      yield* requireKey(operation, key);
      if (cleanAttachmentName(name) !== name || isStrayFileName(name)) {
        return yield* fail(
          operation,
          "failed",
          "An attachment must be named by its plain file name.",
        );
      }
      const root = yield* folderFor(operation);
      const folder = yield* realSubfolder(root, ATTACHMENTS_FOLDER, key).pipe(failedOn(operation));
      if (folder === null) {
        return yield* fail(operation, "failed", "The note's attachment folder is a link.");
      }
      const file = path.join(folder, name);
      const info = yield* fs.lstat(file).pipe(failedOn(operation));
      if (info.type !== "File") {
        return yield* fail(operation, "failed", "Only regular attachment files can be read.");
      }
      return file;
    }),
  };
  return { ...api, notes };
});
