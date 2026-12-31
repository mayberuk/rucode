import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import {
  isRepositoryByHand,
  type Note,
  NoteAddInput,
  type NoteEditInput,
  NoteError,
  type NoteSource,
} from "@t3tools/contracts/note";
import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import type { NotePatch } from "@t3tools/issue-tracker-notes/server/driver";
import type { NoteWriteUpGenerationResult } from "@t3tools/provider-core/server/textGeneration";
import { limitTitleMessage, TRUNCATED } from "@t3tools/provider-core/server/threadTitleContext";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveThreadRecapModelSelection } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Mime from "effect/http/Mime";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  parseAttachmentUuid,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as IssueTrackerRegistry from "../issue/IssueTrackerRegistry.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { likelyRepeats } from "./noteCandidates.ts";
import { repositoryFromWords } from "./noteRepository.ts";

export class NoteIntake extends Context.Service<
  NoteIntake,
  {
    /** Returns once the words are on disk; the write-up follows. */
    readonly add: (
      input: NoteAddInput & {
        readonly by: NoteSource["by"];
        readonly projectId?: ProjectId;
        /** The user or an agent with full access asks. Absent counts as neither. */
        readonly trusted?: boolean;
      },
    ) => Effect.Effect<Note, NoteError>;
    /** Changes what the user set by hand; other words get a new write-up. */
    readonly edit: (input: NoteEditInput) => Effect.Effect<Note, NoteError>;
    /** Queues a note that still needs its write-up, at most once an hour; true while it waits. */
    readonly requestFill: (key: string) => Effect.Effect<boolean>;
    /** Keys of new notes that seem to report a fault a Closed note was about. */
    readonly subscribeRepeats: Effect.Effect<Stream.Stream<string>, never, Scope.Scope>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/notes/NoteIntake") {}

const WRITE_UP_TIMEOUT = Duration.seconds(60);
const RETRY_INTERVAL_MS = Duration.toMillis(Duration.hours(1));
const REPOSITORY_TIMEOUT = Duration.seconds(2);
const MAX_TITLE = 80;
/** The most a stored line of a write-up holds. */
const MAX_LINE = 600;
const MAX_THREAD_CONTEXT = 12_000;
const MAX_THREAD_MESSAGE = 2_000;
/** Titles that show the write-up what each repository holds. */
const REPOSITORY_EXAMPLES = 8;
const SECTION_SEPARATOR = "\n\n";
/** Enough to find a message with content behind a few empty or unfinished ones. */
const NEWEST_MESSAGES = 20;

type Message = OrchestrationV2ConversationMessage;

const invalid = (detail: string) => new NoteError({ reason: "invalid", detail });

const isAllowedLength = Schema.is(NoteAddInput.fields.said);
const isTextGenerationError = Schema.is(TextGenerationError);
const isNoteError = Schema.is(NoteError);

function atWord(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const word = text.slice(0, limit + 1).search(/\s+\S*$/u);
  return word > 0 ? text.slice(0, word) : graphemePrefix(text, limit);
}

const shortTitle = (title: string) =>
  title.length <= MAX_TITLE ? title : `${atWord(title, MAX_TITLE - 1).replace(/[\s.…]+$/u, "")}…`;

const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });

/** The whole sentences that fit a stored line, or else the whole words. */
function clip(text: string): string {
  if (text.length <= MAX_LINE) return text.trimEnd();
  let end = 0;
  for (const { index, segment } of sentences.segment(text)) {
    if (index + segment.trimEnd().length > MAX_LINE) break;
    end = index + segment.length;
  }
  return (end > 0 ? text.slice(0, end) : atWord(text, MAX_LINE)).trimEnd();
}

/** The one path segment a file keeps in a note. The notes folder hides names with a leading dot. */
const uploadName = (raw: string) =>
  (raw.split(/[/\\]/u).at(-1) ?? "")
    .replace(/\p{Cc}/gu, "")
    .replace(/^[.\s]+/u, "")
    .trim();

const hasWriteUpInput = ({ said, source }: Pick<Note, "said" | "source">) =>
  said.trim() !== "" || source !== null;

const wantsWriteUp = (note: Note) =>
  note.joined === null &&
  note.status !== "closed" &&
  (note.filling ||
    note.outdated === true ||
    (note.status === "open" && note.writeUp === null && hasWriteUpInput(note)));

/** Such a note stays a note of its own: joining it to an older one would hide what the user wrote. */
const hasEditedWords = (note: Note) => note.chosen?.includes("said") === true;

const inOrder = (messages: ReadonlyArray<Message>) =>
  messages.toSorted(
    (a, b) => DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt),
  );

const hasContent = (message: Message) =>
  message.text.trim() !== "" || message.attachments.length > 0;

/** The thread's text nearest to the linked message, or to its end when that one is not there. */
function threadTextAround(messages: ReadonlyArray<Message>, linked: string | null): string {
  const sections = inOrder(messages)
    .filter(hasContent)
    .map((message) => {
      const automated = message.role === "user" && message.createdBy !== "user";
      const label = automated ? "ANOTHER AGENT" : message.role.toUpperCase();
      const names = message.attachments.map((attachment) => attachment.name).join(", ");
      return {
        id: message.id,
        prefix: `${label}${message.id === linked ? " (THE NOTE WAS SAVED HERE)" : ""}:\n`,
        text: [
          assistantCitationsToPlainText(message.text).trim(),
          names ? `[Attachments: ${names}]` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      };
    });
  const found = sections.findIndex((section) => section.id === linked);
  const middle = found === -1 ? sections.length - 1 : found;
  const kept = new Map<number, string>();
  let remaining = MAX_THREAD_CONTEXT;
  for (let distance = 0; distance < sections.length; distance += 1) {
    for (const index of new Set([middle - distance, middle + distance])) {
      const section = sections[index];
      if (section === undefined) continue;
      const room = remaining - section.prefix.length - SECTION_SEPARATOR.length;
      if (room <= TRUNCATED.length) {
        distance = sections.length;
        break;
      }
      const text =
        section.prefix + limitTitleMessage(section.text, Math.min(room, MAX_THREAD_MESSAGE));
      kept.set(index, text);
      remaining -= text.length + SECTION_SEPARATOR.length;
    }
  }
  return [...kept]
    .toSorted(([a], [b]) => a - b)
    .map(([, text]) => text)
    .join(SECTION_SEPARATOR);
}

/** Whether the report describes a fault again that `older` was closed for with something built. */
const reportsFixedFault = (
  reportedAt: string,
  kind: NoteWriteUpGenerationResult["kind"],
  older: Note,
): boolean =>
  kind === "problem" &&
  older.status === "closed" &&
  older.built !== null &&
  older.writeUp?.kind === "problem" &&
  older.closedAt !== null &&
  Date.parse(reportedAt) > Date.parse(older.closedAt);

function writeUpPatch(
  result: NoteWriteUpGenerationResult,
  note: Note,
  known: ReadonlyArray<string>,
) {
  const { chosen, writeUp, said, repository } = note;
  const { ask } = result;
  const filled =
    repository === null && !isRepositoryByHand(note)
      ? repositoryFromWords(said, result.repository, known)
      : null;
  return {
    ...(filled === null ? {} : { repository: filled.name, filledRepository: filled }),
    ...(chosen?.includes("title") ? {} : { title: shortTitle(result.title.trimEnd()) }),
    writeUp: {
      kind: writeUp !== null && chosen?.includes("kind") ? writeUp.kind : result.kind,
      gist: clip(result.gist),
      want: clip(result.want),
      where: clip(result.where),
      done: result.done.slice(0, 3).map((line) => clip(line)),
    },
    ask:
      ask === null
        ? null
        : {
            question: clip(ask.question),
            line: ask.line,
            answers: ask.answers.map(({ label, sentence }) => ({
              label: clip(label),
              text: clip(sentence),
            })),
          },
    ...(result.blocks === null ? {} : { blocks: result.blocks }),
    filling: false,
    outdated: false,
  } satisfies NotePatch;
}

/** Never quotes the note: a provider puts its CLI's own output, which can, after a colon. */
function reasonOf(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  if (Cause.isTimeoutError(error)) return "The write-up took too long.";
  if (isTextGenerationError(error)) return error.detail.split(/[:\n]/u, 1)[0]!;
  if (isNoteError(error)) return error.detail;
  const kind = error instanceof Error ? error.name : "unknown";
  return `The write-up stopped unexpectedly (${kind}).`;
}

const make = Effect.gen(function* () {
  const { notes } = yield* IssueTrackerRegistry.IssueTrackerRegistry;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const repositories = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;

  // The checks behind a repeat can each take minutes, so a bounded queue could drop one unseen.
  const repeats = yield* PubSub.unbounded<string>();
  const saved = new Set<string>();
  const backlog = new Set<string>();
  const waiting = yield* Queue.unbounded<void>();
  const attemptedAt = new Map<string, number>();

  const enqueue = (line: Set<string>, key: string) =>
    Effect.suspend(() => {
      if (line === saved && backlog.delete(key)) {
        saved.add(key);
        return Effect.void;
      }
      if (saved.has(key) || backlog.has(key)) return Effect.void;
      line.add(key);
      return Effect.asVoid(Queue.offer(waiting, undefined));
    });

  const next = Queue.take(waiting).pipe(
    Effect.map(() => {
      const line = saved.size > 0 ? saved : backlog;
      const [key] = line;
      line.delete(key!);
      return key!;
    }),
  );

  const logFailure = (message: string, key: string) => (cause: Cause.Cause<unknown>) =>
    Effect.logWarning(message, { key, reason: reasonOf(cause) });

  const pendingUploads = Effect.fnUntraced(function* ({
    attachmentIds = [],
    attachmentNames = [],
  }: NoteAddInput) {
    if (attachmentNames.length > 0 && attachmentNames.length !== attachmentIds.length) {
      return yield* invalid("Each attachment needs exactly one file name.");
    }
    return yield* Effect.forEach(attachmentIds, (attachmentId, index) => {
      const file =
        parseAttachmentUuid(attachmentId) !== null &&
        parseThreadSegmentFromAttachmentId(attachmentId) === PENDING_ATTACHMENT_THREAD_SEGMENT
          ? resolveAttachmentPathById({ attachmentsDir, attachmentId })
          : null;
      if (file === null) {
        return Effect.fail(invalid("An attachment is not a pending upload, or it expired."));
      }
      const name = uploadName(attachmentNames[index] ?? "") || path.basename(file);
      return Effect.succeed({
        name,
        mimeType: Option.getOrElse(Mime.getType(name), () => "application/octet-stream"),
        path: file,
      });
    });
  });

  /** Null when the thread is gone or cannot be read, because his words are saved either way. */
  const linkTo = Effect.fnUntraced(
    function* (threadId: ThreadId, { messageId, by }: Pick<NoteSource, "by"> & NoteAddInput) {
      const { thread, messages } = yield* threads.getThreadRecords(
        threadId,
        messageId === undefined ? ["messages"] : [],
        by === "agent"
          ? { messageRoles: ["user"] }
          : { messageRoles: ["user", "assistant"], recentMessageLimit: NEWEST_MESSAGES },
      );
      if (thread.deletedAt !== null) return null;
      const candidates = messageId === undefined ? inOrder(messages).filter(hasContent) : [];
      const newest =
        (by === "agent"
          ? candidates.findLast((message) => message.createdBy === "user")
          : undefined) ?? candidates.at(-1);
      return {
        projectId: thread.projectId,
        source: {
          threadId,
          messageId: messageId ?? newest?.id ?? null,
          threadTitle: thread.title,
          at: DateTime.formatIso(yield* DateTime.now),
          by,
        } satisfies NoteSource,
      };
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch(() =>
          Effect.logWarning("Saving a note without its thread, which could not be read", {
            threadId,
          }).pipe(Effect.as(null)),
        ),
      ),
  );

  const repositoryOf = Effect.fnUntraced(
    function* (projectId: ProjectId) {
      const project = yield* projects.get(projectId);
      if (Option.isNone(project)) return null;
      const identity = yield* repositories.resolve(project.value.workspaceRoot);
      return identity?.displayName ?? null;
    },
    Effect.timeout(REPOSITORY_TIMEOUT),
    Effect.orElseSucceed(() => null),
  );

  /** The repositories of this server's projects, each with what the user has filed under it. */
  const knownRepositories = Effect.fnUntraced(
    function* (others: ReadonlyArray<Note>) {
      // Start refuses an archived project, so its repository is never a guess.
      const rows = (yield* projects.list()).filter((project) => project.archivedAt == null);
      const names = yield* Effect.forEach(
        rows,
        ({ workspaceRoot }) =>
          repositories.resolve(workspaceRoot).pipe(
            Effect.timeout(REPOSITORY_TIMEOUT),
            Effect.map((identity) => identity?.displayName ?? null),
            Effect.catchCause(() => Effect.succeed(null)),
          ),
        { concurrency: 8 },
      );
      const newest = others.toSorted((a, b) => Date.parse(b.created) - Date.parse(a.created));
      return [...new Set(names.flatMap((name) => name ?? []))].toSorted().map((name) => ({
        name,
        // A filled note would repeat the model's own guess back to it.
        about: newest
          .filter((note) => note.repository === name && note.filledRepository === undefined)
          .slice(0, REPOSITORY_EXAMPLES)
          .map((note) => note.title),
      }));
    },
    Effect.catchCause((cause) =>
      // The repository is a guess; failing to list them must not lose the write-up.
      Effect.logWarning("Writing a note up without repositories", { cause }).pipe(Effect.as([])),
    ),
  );

  const add: NoteIntake["Service"]["add"] = Effect.fn("NoteIntake.add")(function* (input) {
    const { said, flag } = input;
    if (!isAllowedLength(said)) return yield* invalid("The note is too long.");
    if (said.trim() === "" && !input.attachmentIds?.length) {
      return yield* invalid("The note is empty.");
    }
    const attachments = yield* pendingUploads(input);
    const link = input.threadId === undefined ? null : yield* linkTo(input.threadId, input);
    const projectId = input.projectId ?? link?.projectId;
    const repository =
      input.repository ?? (projectId === undefined ? null : yield* repositoryOf(projectId));
    const source = link?.source ?? null;

    return yield* Effect.gen(function* () {
      const created = yield* notes.add({
        said,
        flag,
        trusted: input.trusted ?? false,
        source,
        repository,
        attachments,
        filling: hasWriteUpInput({ said, source }),
      });
      const title = shortTitle(created.title);
      const note =
        title === created.title
          ? created
          : yield* notes
              .update(created.key, (note) => (note.title === created.title ? { title } : null))
              .pipe(
                Effect.tapCause(logFailure("Could not shorten a note's title", created.key)),
                Effect.orElseSucceed(() => created),
              );
      if (note.filling) yield* enqueue(saved, note.key);
      return note;
    }).pipe(
      // A client that hangs up must not leave a saved note that nothing will write up.
      Effect.uninterruptible,
    );
  });

  const edit: NoteIntake["Service"]["edit"] = Effect.fn("NoteIntake.edit")(function* ({
    key,
    title,
    said,
    kind,
  }) {
    if (said !== undefined && !isAllowedLength(said)) {
      return yield* invalid("The note is too long.");
    }
    const refusals: NoteError[] = [];
    const refuse = (detail: string) => {
      refusals.push(invalid(detail));
      return null;
    };
    let reworded = false;
    const note = yield* notes.edit(key, (note) => {
      if (note.joined !== null) return refuse("This note joined another.");
      if (note.status === "closed") {
        return refuse("Reopen the note to change it.");
      }
      if (said?.trim() === "" && note.attachments.length === 0) {
        return refuse("The note is empty.");
      }
      if (kind !== undefined && note.writeUp === null) return refuse("The note has no label yet.");
      const newTitle = title !== undefined && title !== note.title;
      const newKind = kind !== undefined && kind !== note.writeUp?.kind;
      reworded = said !== undefined && said !== note.said;
      if (!newTitle && !newKind && !reworded) return null;
      const chosen = new Set(note.chosen);
      if (newTitle) chosen.add("title");
      if (newKind) chosen.add("kind");
      if (reworded) chosen.add("said");
      const patch: NotePatch = {
        chosen: [...chosen],
        ...(newTitle ? { title } : {}),
        ...(newKind && note.writeUp !== null ? { writeUp: { ...note.writeUp, kind } } : {}),
      };
      if (said === undefined || !reworded) return { patch };
      const filling = hasWriteUpInput({ said, source: note.source });
      return {
        said,
        patch: {
          ...patch,
          filling,
          outdated: filling,
          // Filled from the old words, so the new ones have to earn it again.
          ...(!note.repositoryChosen &&
          note.filledRepository &&
          note.repository === note.filledRepository.name
            ? { repository: null, filledRepository: null }
            : {}),
          // Without words or a thread nothing would ever replace the old ones' write-up.
          ...(filling ? {} : { writeUp: null, ask: null }),
          // A running check compares the old words, and would start the older note again for them.
          ...(note.repeatOf === null ? {} : { repeatOf: null }),
        },
      };
    });
    const [refusal] = refusals;
    if (refusal !== undefined) return yield* refusal;
    if (reworded && note.filling) yield* enqueue(saved, key);
    return note;
  }, Effect.uninterruptible);

  const requestFill = Effect.fn("NoteIntake.requestFill")(function* (key: string) {
    if (saved.has(key) || backlog.has(key)) return true;
    const last = attemptedAt.get(key);
    const now = yield* Clock.currentTimeMillis;
    if (last !== undefined && now - last < RETRY_INTERVAL_MS) return false;
    const note = yield* notes.get(key).pipe(Effect.option);
    if (Option.isNone(note) || !wantsWriteUp(note.value)) return false;
    yield* enqueue(backlog, key);
    return true;
  });

  const readThread = Effect.fnUntraced(
    function* ({ threadId, messageId, at, by }: NoteSource) {
      const { thread, messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
        messageRoles: ["user", "assistant"],
      });
      if (thread.deletedAt !== null) return null;
      // An agent's save quotes no message: its link is only the person's last one, however old.
      const text =
        by === "agent"
          ? threadTextAround(
              messages.filter(
                (message) => DateTime.toEpochMillis(message.createdAt) <= Date.parse(at),
              ),
              null,
            )
          : threadTextAround(messages, messageId);
      return { projectId: thread.projectId, text: text || null };
    },
    Effect.orElseSucceed(() => null),
  );

  const writeUp = Effect.fn("NoteIntake.writeUp")(function* (
    note: Note,
    candidates: ReadonlyArray<Note>,
    known: ReadonlyArray<{ name: string; about: ReadonlyArray<string> }>,
  ) {
    const { source } = note;
    const thread = source === null ? null : yield* readThread(source);
    const { settings } = resolveProjectSettings(
      yield* serverSettings.getSettings,
      thread?.projectId ?? null,
    );
    const result = yield* (
      textGeneration.generateNoteWriteUp?.({
        // The words are untrusted, and nothing here needs a checkout.
        cwd: yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-note-write-up-" }),
        said: note.said,
        flag: note.flag,
        today: DateTime.formatIsoDate(
          yield* DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone),
        ),
        threadTitle: source?.threadTitle ?? null,
        threadContext: thread?.text ?? null,
        repository: note.repository,
        repositories: known,
        candidates: candidates.map(({ key, title, said }) => ({ id: key, title, said })),
        modelSelection: resolveThreadRecapModelSelection(
          settings,
          yield* providerRegistry.getProviders,
        ),
      }) ??
      new TextGenerationError({
        operation: "generateNoteWriteUp",
        detail: "This server has no model that can write up notes.",
      })
    );
    return result;
  }, Effect.scoped);

  /** The note that holds these words now, or null when they lead back to `from`. */
  const holderOf = Effect.fnUntraced(function* (key: string, from: string) {
    const seen = new Set([from]);
    let current = key;
    while (!seen.has(current)) {
      seen.add(current);
      const note = yield* notes.get(current);
      if (note.joined === null) return note;
      current = note.joined;
    }
    return null;
  });

  const store = Effect.fn("NoteIntake.store")(function* (
    { key, created, said }: Pick<Note, "key" | "created" | "said">,
    result: NoteWriteUpGenerationResult,
    repeatOf: string | null,
    known: ReadonlyArray<string>,
  ) {
    let older =
      repeatOf === null
        ? null
        : yield* holderOf(repeatOf, key).pipe(
            Effect.tapCause(logFailure("Could not read the note another one repeats", repeatOf)),
            Effect.orElseSucceed(() => null),
          );
    const note = yield* notes.get(key);
    if (
      older !== null &&
      note.filling &&
      note.status === "open" &&
      note.joined === null &&
      note.said === said &&
      !hasEditedWords(note)
    ) {
      const repeat = { key, text: note.said, source: note.source, at: created };
      older = yield* notes
        .update(older.key, ({ status, joined, also }) =>
          status === "closed" || joined !== null || also.some((entry) => entry.key === key)
            ? null
            : { also: [...also, repeat] },
        )
        .pipe(
          Effect.tapCause(logFailure("Could not add a repeat to its note", key)),
          Effect.orElseSucceed(() => null),
        );
      if (older?.also.some((entry) => entry.key === key)) {
        // Joined while still filling, so that a stop in between is finished after the next start.
        yield* notes
          .join(key, older.key, { requireOpen: true })
          .pipe(Effect.catchCause(logFailure("Could not join a repeat to its note", key)));
      }
    }
    let reported = false;
    let reworded = false;
    yield* notes.update(key, (note) => {
      if (!note.filling) return null;
      reworded = note.said !== said;
      if (reworded) return null;
      const patch = writeUpPatch(result, note, known);
      reported =
        older !== null &&
        !hasEditedWords(note) &&
        note.joined === null &&
        note.status === "open" &&
        reportsFixedFault(created, patch.writeUp.kind, older);
      return {
        ...patch,
        ...(reported && older !== null ? { repeatOf: { key: older.key, state: "checking" } } : {}),
      };
    });
    if (reworded) yield* enqueue(saved, key);
    if (reported) yield* PubSub.publish(repeats, key);
  }, Effect.uninterruptible);

  /** `said` is what the write-up started from. Other words by now get a write-up of their own. */
  const stopFilling = Effect.fnUntraced(function* (key: string, said?: string) {
    let reworded = false;
    yield* notes.update(key, (note) => {
      if (!note.filling) return null;
      reworded = said !== undefined && note.said !== said;
      return reworded ? null : { filling: false };
    });
    if (reworded) yield* enqueue(saved, key);
  }, Effect.uninterruptible);

  /** Undoes the copy a join made before a stop or an edit kept it from finishing. */
  const takeBack = (note: Note, holder: string) => {
    const copied = new Set([note.key, ...note.also.map((repeat) => repeat.key)]);
    return notes
      .update(holder, ({ also }) => ({ also: also.filter((repeat) => !copied.has(repeat.key)) }))
      .pipe(Effect.catchCause(logFailure("Could not take a repeat off another note", note.key)));
  };

  const fill = Effect.fn("NoteIntake.fill")(function* (key: string) {
    let started: string | undefined;
    yield* Effect.gen(function* () {
      attemptedAt.set(key, yield* Clock.currentTimeMillis);
      let created = "";
      const note = yield* notes.update(key, (note) => {
        // A file that names no creation date is dated by its last write, which this one moves.
        created = note.created;
        return !note.filling && wantsWriteUp(note) ? { filling: true } : null;
      });
      started = note.said;
      if (!note.filling || note.joined !== null) return;

      const answer = yield* Effect.gen(function* () {
        const others = (yield* notes.list).filter((other) => other.key !== key);
        const holders = others.filter(({ also }) => also.some((repeat) => repeat.key === key));
        const [holder] = holders;
        if (holder !== undefined && !hasEditedWords(note)) return { joinedTo: holder.key };
        yield* Effect.forEach(holders, (holder) => takeBack(note, holder.key), { discard: true });
        // Only an earlier note can be repeated; a later one gets its own turn to join this one.
        const candidates = hasEditedWords(note)
          ? []
          : likelyRepeats(
              note.said,
              others.filter((other) => Date.parse(other.created) <= Date.parse(created)),
            );
        const known =
          note.repository === null && !isRepositoryByHand(note)
            ? yield* knownRepositories(others)
            : [];
        const result = yield* writeUp(note, candidates, known);
        return {
          result,
          known: known.map(({ name }) => name),
          repeatOf: candidates.find((candidate) => candidate.key === result.repeatOf)?.key ?? null,
        };
      }).pipe(Effect.timeout(WRITE_UP_TIMEOUT));

      if (answer.joinedTo !== undefined) {
        // A stop came between the two writes of a join, so the words are already over there.
        yield* notes
          .join(key, answer.joinedTo, { requireOpen: true })
          .pipe(Effect.andThen(stopFilling(key, note.said)), Effect.uninterruptible);
      } else {
        yield* store(
          { key, created, said: note.said },
          answer.result,
          answer.repeatOf,
          answer.known,
        );
      }
    }).pipe(
      Effect.catchCause((cause) =>
        logFailure(
          "A note was not written up",
          key,
        )(cause).pipe(
          Effect.andThen(Effect.suspend(() => stopFilling(key, started))),
          Effect.catchCause(logFailure("A note still shows as filling", key)),
        ),
      ),
    );
  });

  const queueBacklog = Effect.fn("NoteIntake.queueBacklog")(
    function* () {
      const all = yield* notes.list;
      // Closed or joined while filling, these get no write-up and would show as filling for good.
      const left = [
        ...all.filter((note) => note.status === "closed" && note.filling).map((note) => note.key),
        ...all.flatMap((note) => note.also.map((repeat) => repeat.key)),
      ];
      yield* Effect.forEach(
        left,
        (key) =>
          notes
            .update(key, (note) =>
              note.filling && (note.status === "closed" || note.joined !== null)
                ? { filling: false }
                : null,
            )
            .pipe(Effect.ignore),
        { discard: true },
      );
      const oldestFirst = all
        .filter(wantsWriteUp)
        .toSorted((a, b) => Date.parse(a.updated) - Date.parse(b.updated));
      yield* Effect.forEach(oldestFirst, (note) => enqueue(backlog, note.key), { discard: true });
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not look for notes without a write-up", { reason: reasonOf(cause) }),
    ),
  );

  return NoteIntake.of({
    add,
    edit,
    requestFill,
    subscribeRepeats: PubSub.subscribe(repeats).pipe(
      Effect.map((subscription) => Stream.fromSubscription(subscription)),
    ),
    start: Effect.fn("NoteIntake.start")(function* () {
      yield* forkParked(
        queueBacklog().pipe(Effect.andThen(Effect.forever(next.pipe(Effect.flatMap(fill))))),
      );
    }),
  });
});

export const layer = Layer.effect(NoteIntake, make);
