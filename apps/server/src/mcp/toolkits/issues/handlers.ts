import { type ProjectId, type ThreadId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { IssueOperationError, threadIssueKeysEqual, type IssueDetail, type IssueRef, IssueTrackerKind } from "@t3tools/contracts/issue";
import type { OrchestrationV2ThreadShell, OrchestrationV2ConversationMessage, OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as IssueService from "../../../issue/IssueService.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadIssueService from "../../../orchestration-v2/ThreadIssueService.ts";
import { endedNote } from "../../../sourceControl/mergedListPage.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  IssueLinkFailedError,
  IssueProjectNotFoundError,
  IssueProjectRequiredError,
  IssuesToolkit,
  IssueTargetIncompleteError,
  type IssueTargetInput,
  IssueThreadNotFoundError,
  IssueThreadRequiredError,
  type ListThreadIssuesResult,
} from "./tools.ts";
import { NoteError } from "@t3tools/contracts/note";
import type { OrchestratorMcpEnvironmentLink } from "@t3tools/contracts/orchestratorMcp";
import { isGeneratedNoteKey, NOTES_HOST, NOTES_SCOPE, NOTES_TRACKER_KIND } from "@t3tools/issue-tracker-notes/server/driver";
import { questionAnswerEntries } from "@t3tools/shared/questionAnswers";
import * as DateTime from "effect/DateTime";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Tool from "effect/ai/Tool";
import * as NoteActions from "../../../notes/NoteActions.ts";
import * as NoteIntake from "../../../notes/NoteIntake.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import { loadCaller } from "../../threadAccess.ts";


const NOTES_KIND = IssueTrackerKind.make(NOTES_TRACKER_KIND);
/** As `IssueService.list` names the cursor of the notes folder. */
const NOTES_CURSOR = `${NOTES_HOST} ${NOTES_SCOPE}`;
const NOTES_PAGE_SIZE = 50;
const THIS_MACHINE = "this machine";

const SURROUNDING_QUOTES = /^["'`“”‘’„«»]+|["'`“”‘’„«»]+$/gu;
const comparableWords = (text: string) => text.replace(/\s+/gu, " ").trim().toLowerCase();

/** A note's writer as an agent reads it: "you" would name the agent itself. */
const authorOf = (host: string, actor: { readonly login: string } | null | undefined) => {
  if (actor === null || actor === undefined) return null;
  return host === NOTES_HOST && actor.login === "you" ? "user" : actor.login;
};

const ANSWER_ID_PREFIX = "async-answer:";

/** The text of an answer's message also holds the agent's questions; these are the user's words. */
const answerWordsByMessageId = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  new Map<string, string>(
    items.flatMap((item) =>
      item.type === "user_input_request" && item.questionAnswer !== undefined
        ? [
            [
              `${ANSWER_ID_PREFIX}${item.questionAnswer.requestId}`,
              questionAnswerEntries(item.questionAnswer, item.questions)
                .map(({ text }) => text)
                .join("\n"),
            ] as const,
          ]
        : [],
    ),
  );

/** Guests, schedules and the server's own prompts also name the user as sender. */
const isWrittenByUser = (message: OrchestrationV2ConversationMessage) =>
  message.role === "user" &&
  message.createdBy === "user" &&
  message.context?.guest === undefined &&
  message.scheduledTaskId === undefined &&
  // Imported history is the server's record of the user's words, and it never started a run.
  (message.creationSource !== "server" ||
    message.runId === null ||
    message.id.startsWith("approval-feedback:"));

type ListNotesInput = Tool.Parameters<typeof IssuesToolkit.tools.list_notes>;
type ListNotesResult = Tool.Success<typeof IssuesToolkit.tools.list_notes>;
type Cursors = Readonly<Record<string, string>>;
type NotSearched = NonNullable<ListNotesResult["notSearched"]>[number];

type LinkedMachine = Pick<OrchestratorMcpEnvironmentLink, "environmentId" | "label">;

/** One machine's part of a `list_notes` answer, its cursors already named for this caller. */
type MachineNotes = Omit<ListNotesResult, "notSearched"> & {
  readonly notSearched: ReadonlyArray<NotSearched>;
};

const noNotes: MachineNotes = { issues: [], nextCursors: {}, errors: [], notSearched: [] };

const isEnvironmentId = Schema.is(EnvironmentId);

/** Splits cursors into this machine's own and each linked machine's, as that machine named them. */
function cursorsByMachine(cursors: Cursors) {
  const here: Record<string, string> = {};
  const elsewhere = new Map<EnvironmentId, Record<string, string>>();
  for (const [name, cursor] of Object.entries(cursors)) {
    const slash = name.indexOf("/");
    const environmentId = name.slice(0, slash);
    if (slash === -1 || !isEnvironmentId(environmentId)) {
      here[name] = cursor;
      continue;
    }
    const own = elsewhere.get(environmentId) ?? {};
    own[name.slice(slash + 1)] = cursor;
    elsewhere.set(environmentId, own);
  }
  return { here, elsewhere };
}

const cursorsFrom = (environmentId: EnvironmentId, cursors: Cursors) =>
  Object.fromEntries(
    Object.entries(cursors).map(([name, cursor]) => [`${environmentId}/${name}`, cursor]),
  );

/** A machine that gave no notes. Its cursors stay in the answer, so the caller can go on later. */
const notSearched = (
  { environmentId, label }: LinkedMachine,
  reason: string,
  cursors: Cursors = {},
): MachineNotes => ({
  ...noNotes,
  nextCursors: cursorsFrom(environmentId, cursors),
  notSearched: [{ environmentId, machine: label, reason }],
});

const notePosition = (note: { readonly updatedAt: string; readonly key: string }) =>
  `${note.updatedAt} ${note.key}`;

/**
 * Whether a note comes after `position` in the tracker's order: newest updated first, then by key,
 * descending. An unreadable position is the start, since repeating a note beats losing one.
 */
function isAfterPosition(
  position: string,
  note: { readonly updatedAt: string; readonly key: string },
) {
  const space = position.indexOf(" ");
  if (space === -1) return true;
  const difference = Date.parse(note.updatedAt) - Date.parse(position.slice(0, space));
  return difference === 0 ? note.key < position.slice(space + 1) : !(difference > 0);
}

/** Why a link cannot be searched, or undefined when it can. */
function unsearchable(link: OrchestratorMcpEnvironmentLink) {
  if (link.access !== "full-access") return "Its link does not have full access.";
  if (link.status === "expired") return "Its link expired. Link it again.";
  if (link.status === "unreachable") return link.lastError ?? "It did not answer.";
  return undefined;
}

const updatedTime = (note: { readonly updatedAt: string }) => Date.parse(note.updatedAt) || 0;

/** A resolved reference, with the host the link stores and whether it may be written. */
interface ResolvedTarget extends IssueRef {
  readonly host: string;
  readonly url: string | null;
  readonly writable: boolean;
  /** Present when resolving the URL already read the issue. */
  readonly issue?: IssueDetail;
}

// Not `limits`: `t3 note` signs in with full access and no thread, whoever ran it.
const callerHasFullAccess = loadCaller().pipe(
  Effect.map(({ caller }) => caller?.runtimeMode === "full-access"),
);

/** What the tools report from a thread shell; exported so the shape is testable without a layer. */
function listThreadIssues(
  thread: Pick<OrchestrationV2ThreadShell, "issues">,
): ListThreadIssuesResult {
  return {
    issues: (thread.issues ?? []).map((link) => ({
      projectId: link.projectId,
      tracker: link.tracker,
      host: link.host,
      scope: link.scope,
      key: link.key,
      url: link.url,
      source: link.source,
      displayKey: link.displayKey,
      title: link.title,
    })),
  };
}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const issues = yield* IssueService.IssueService;
  const threadIssues = yield* ThreadIssueService.ThreadIssueService;
  const noteIntake = yield* NoteIntake.NoteIntake;
  const noteActions = yield* NoteActions.NoteActions;
  const projects = yield* ProjectService.ProjectService;
  // Optional, as for `McpToolAccess`, so the toolkit builds where nothing is linked.
  const forwarding = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);

  /** The caller's own thread, read when a tool defaults to it. */
  const callerThread = Effect.fn("IssuesToolkit.callerThread")(function* () {
    const scope = yield* McpInvocationContext.requireMcpCapability("issues");
    return scope.thread === undefined
      ? undefined
      : yield* engine.getThreadShell(scope.thread.threadId).pipe(
          Effect.orElseSucceed(() => null),
          Effect.map((shell) => shell ?? undefined),
        );
  });

  const requireThread = Effect.fn("IssuesToolkit.requireThread")(function* (
    requested: ThreadId | undefined,
  ) {
    const scope = yield* McpInvocationContext.requireMcpCapability("issues");
    const threadId = requested ?? scope.thread?.threadId;
    if (threadId === undefined) return yield* new IssueThreadRequiredError();
    const thread = yield* engine.getThreadShell(threadId).pipe(
      Effect.map(Option.fromNullishOr),
      Effect.mapError((cause) => new IssueLinkFailedError({ cause })),
    );
    if (Option.isNone(thread) || thread.value.deletedAt !== null) {
      return yield* new IssueThreadNotFoundError({ threadId });
    }
    return thread.value;
  });

  /** Every project on a machine reaches its one notes folder, so any of them serves a note. */
  const noteProject = Effect.fn("IssuesToolkit.noteProject")(function* (
    requested: ProjectId | undefined,
  ) {
    const own = requested ?? (yield* callerThread())?.projectId;
    if (own !== undefined) return own;
    const [first] = yield* projects.listShells().pipe(
      Effect.mapError(
        (cause) =>
          new IssueOperationError({
            operation: "listProjects",
            detail: "The project list could not be read.",
            cause,
          }),
      ),
    );
    return first?.id;
  });

  const requireNoteProject = (requested: ProjectId | undefined) =>
    noteProject(requested).pipe(
      Effect.filterOrFail(
        (projectId) => projectId !== undefined,
        () =>
          new NoteError({
            reason: "invalid",
            detail: "RuCode has no project on that machine yet. Add one, then retry.",
          }),
      ),
    );

  /** Where a key-only reference is read: the named project's tracker, or the caller's thread's. */
  const requireProjectScope = Effect.fn("IssuesToolkit.requireProjectScope")(function* (
    requested: ProjectId | undefined,
    select?: { readonly key?: string | undefined; readonly scope?: string | undefined },
  ) {
    // A named project skips the caller's thread, so the capability is checked here too.
    yield* McpInvocationContext.requireMcpCapability("issues");
    const projectId =
      select?.key !== undefined && isGeneratedNoteKey(select.key)
        ? yield* requireNoteProject(requested)
        : (requested ?? (yield* callerThread())?.projectId);
    if (projectId === undefined) return yield* new IssueProjectRequiredError();
    return yield* issues.projectScope(projectId, select).pipe(
      Effect.catchTags({
        IssueUnavailableError: () => Effect.fail(new IssueProjectNotFoundError({ projectId })),
      }),
    );
  });

  /** Pinned to RuCode Notes, which a bound tracker scoped "notes" would outrank. */
  const requireNotesScope = Effect.fn("IssuesToolkit.requireNotesScope")(function* (
    requested: ProjectId | undefined,
  ) {
    const projectId = yield* requireNoteProject(requested);
    return {
      ...(yield* requireProjectScope(projectId, { scope: NOTES_SCOPE })),
      tracker: NOTES_KIND,
      host: NOTES_HOST,
      scope: NOTES_SCOPE,
    };
  });

  /**
   * Turns whichever shape the agent passed into one reference. A URL resolves through whichever
   * project here is a checkout of its repository; a key is completed with the named project's
   * binding, or the caller's thread's project.
   */
  const resolveTarget = Effect.fn("IssuesToolkit.resolveTarget")(function* (
    input: IssueTargetInput,
  ) {
    yield* McpInvocationContext.requireMcpCapability("issues");
    if (input.url !== undefined) {
      const preferred = input.projectId ?? (yield* callerThread())?.projectId;
      const resolved = yield* issues.resolveUrl(input.url, preferred);
      return { ...resolved, url: input.url } satisfies ResolvedTarget;
    }
    if (input.key === undefined) return yield* new IssueTargetIncompleteError();
<<<<<<< ours
    const scope = yield* requireProjectScope(input.projectId, { key: input.key });
    const key = input.key.trim();
||||||| base
    const scope = yield* requireProjectScope(input.projectId, { key: input.key });
=======
    // Every tracker's keys are numbers, shown as #7, or case-insensitive like ENG-7; links store them
    // canonical.
    const key = input.key
      .trim()
      .replace(/^#(?=\d+$)/, "")
      .toUpperCase();
    const scope = yield* requireProjectScope(input.projectId, { key });
>>>>>>> theirs
    return {
      ...scope,
<<<<<<< ours
      // Other trackers' keys are numbers or case-insensitive like ENG-7, and links store them
      // canonical; a note's key is its lowercase file name.
      key: scope.tracker === NOTES_TRACKER_KIND ? key : key.toUpperCase(),
||||||| base
      // Every tracker's keys are numbers or case-insensitive like ENG-7; links store them canonical.
      key: input.key.trim().toUpperCase(),
=======
      key,
>>>>>>> theirs
      url: null,
      writable: true,
    } satisfies ResolvedTarget;
  });

  /** Without a URL when the issue was named by key and never read: an empty one is not reusable. */
  const identityOf = (target: ResolvedTarget) => ({
    projectId: target.projectId,
    tracker: target.tracker,
    host: target.host,
    scope: target.scope,
    key: target.key,
    ...(target.url === null ? {} : { url: target.url }),
  });

  const refOf = (target: ResolvedTarget): IssueRef & { readonly host: string } => ({
    projectId: target.projectId,
    tracker: target.tracker,
    host: target.host,
    scope: target.scope,
    key: target.key,
  });

  const readIssue = (target: ResolvedTarget) =>
    target.issue === undefined
      ? issues.detail({ ...refOf(target), brief: true })
      : Effect.succeed(target.issue);

  /** The files with where each is stored. A note also shows those its joined repeats keep. */
  const attachedFiles = Effect.fn("IssuesToolkit.attachedFiles")(function* (
    target: ResolvedTarget,
    detail: IssueDetail,
  ) {
    if (detail.attachments === undefined) return undefined;
    const own = detail.attachments.map((file) => ({ ...file, key: target.key }));
    const files =
      target.tracker === NOTES_TRACKER_KIND
        ? yield* noteActions.get({ key: target.key }).pipe(
            Effect.map((note) => note.attachments),
            Effect.orElseSucceed(() => own),
          )
        : own;
    const found = yield* Effect.forEach(files, ({ key, name, mimeType, sizeBytes }) =>
      issues.attachmentFile({ ...refOf(target), key }, name).pipe(
        Effect.map((path) => ({ name, mimeType, sizeBytes, path })),
        Effect.option,
      ),
    );
    return found.flatMap(Option.toArray);
  });

  /** A link needs the issue's URL, which a key-only reference does not carry; one read fills it. */
  const linkFailure = <E>(cause: Cause.Cause<E>) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.failCause(cause as Cause.Cause<never>)
      : Effect.fail(new IssueLinkFailedError({ cause }));

  /** A tool that changes `threadId`, or the caller's own thread when it is omitted. */
  const writesThread = <P extends { readonly threadId?: ThreadId | undefined }, A, E, R>(
    handle: (params: P) => Effect.Effect<A, E, R>,
  ) => McpToolAccess.writesThreads((params: P) => [params.threadId], handle);

<<<<<<< ours
  /** `host` narrows the listing to one tracker; without it every tracker of the project is read. */
  const listEntries = Effect.fn("IssuesToolkit.listEntries")(function* (
    input: Tool.Parameters<typeof IssuesToolkit.tools.list_issues>,
    host?: string,
  ) {
    const { projectId } = yield* requireProjectScope(input.projectId);
    const result = yield* issues.list({
      projectId,
      ...(host === undefined ? {} : { host }),
      state: input.state ?? "open",
      ...(input.query === undefined ? {} : { query: input.query }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.cursors === undefined ? {} : { cursors: input.cursors }),
    });
    return {
      issues: result.entries.map((entry) => ({
        projectId: entry.projectId,
        tracker: entry.tracker,
        host: entry.host,
        scope: entry.scope,
        key: entry.key,
        url: entry.url,
        displayKey: entry.displayKey,
        title: entry.title,
        state: entry.state,
        author: authorOf(entry.host, entry.author),
        assignees: entry.assignees.map((actor) => actor.login),
        labels: entry.labels.map((label) => label.name),
        updatedAt: entry.updatedAt,
        commentCount: entry.commentCount,
      })),
      nextCursors: result.nextCursors,
      errors: result.errors.map((error) => ({
        projectId: error.projectId,
        message: error.message,
      })),
    };
  });

  const createEntry = Effect.fn("IssuesToolkit.createEntry")(function* (
    input: Tool.Parameters<typeof IssuesToolkit.tools.create_issue>,
  ) {
    const scope = yield* requireProjectScope(input.projectId, { scope: input.scope });
    const created = yield* issues.create({
      ...scope,
      title: input.title,
      body: input.body ?? "",
      labels: input.labels ?? [],
      assignees: input.assignees ?? [],
    });
    return {
      ...scope,
      key: created.key,
      url: created.url,
      displayKey: created.displayKey,
    };
  });

  /** The newest message in which the user wrote these words. */
  const messageSaying = (said: string, threadId: ThreadId) => {
    const words = comparableWords(said.trim().replace(SURROUNDING_QUOTES, ""));
    if (words === "") return Effect.undefined;
    return engine
      .getThreadRecords(threadId, ["messages", "turnItems"], {
        messageRoles: ["user"],
        turnItemTypes: ["user_input_request"],
      })
      .pipe(
        Effect.map(({ messages, turnItems }) => {
          const answers = answerWordsByMessageId(turnItems);
          return messages
            .toSorted(
              (a, b) => DateTime.toEpochMillis(a.createdAt) - DateTime.toEpochMillis(b.createdAt),
            )
            .findLast(
              (message) =>
                isWrittenByUser(message) &&
                comparableWords(
                  message.id.startsWith(ANSWER_ID_PREFIX)
                    ? (answers.get(message.id) ?? "")
                    : message.text,
                ).includes(words),
            )?.id;
        }),
        Effect.orElseSucceed(() => undefined),
      );
  };

  const createNote = Effect.fn("IssuesToolkit.createNote")(function* (
    input: Tool.Parameters<typeof IssuesToolkit.tools.create_note>,
  ) {
    const caller = yield* McpInvocationContext.requireMcpCapability("issues");
    const threadId = caller.thread?.threadId ?? input.threadId;
    const named =
      caller.thread === undefined && input.threadId !== undefined
        ? yield* requireThread(input.threadId)
        : undefined;
    const projectId = input.projectId ?? named?.projectId ?? (yield* callerThread())?.projectId;
    const scope = yield* requireNotesScope(projectId);
    const messageId =
      input.said === undefined || threadId === undefined
        ? undefined
        : yield* messageSaying(input.said, threadId);
    const note = yield* noteIntake.add({
      said: input.said ?? [input.title, input.body].filter(Boolean).join("\n\n"),
      flag: input.flag ?? false,
      by:
        input.said === undefined || (threadId !== undefined && messageId === undefined)
          ? "agent"
          : "user",
      trusted: yield* callerHasFullAccess,
      // Not `scope.projectId`: a borrowed project would file the note under its repository.
      ...(projectId === undefined ? {} : { projectId }),
      ...(threadId === undefined ? {} : { threadId }),
      ...(messageId === undefined ? {} : { messageId }),
    });
    const { url, displayKey } = yield* issues.linkMetadata({ ...scope, key: note.key });
    return { ...scope, key: note.key, url, displayKey };
  });

  const editNote = Effect.fn("IssuesToolkit.editNote")(function* (
    input: Tool.Parameters<typeof IssuesToolkit.tools.edit_note>,
  ) {
    const ref = { ...(yield* requireNotesScope(undefined)), key: input.key };
    yield* issues.update({ ...ref, title: input.title, body: input.body });
    return ref;
  });

  /**
   * One slice of this machine's notes. The tracker pages by count, which repeats or drops notes
   * when one is closed or edited between slices, so a continuation starts from a note instead.
   */
  const notesSlice = Effect.fn("IssuesToolkit.notesSlice")(function* (
    input: ListNotesInput,
    projectId: ProjectId,
    after: string | undefined,
  ) {
    const { cursors: _cursors, ...filter } = input;
    const limit = input.limit ?? NOTES_PAGE_SIZE;
    const listed = yield* listEntries(
      { ...filter, projectId, limit: after === undefined ? limit : Number.MAX_SAFE_INTEGER },
      NOTES_HOST,
    );
    if (after !== undefined && listed.errors.length > 0) {
      return { ...listed, nextCursors: { [NOTES_CURSOR]: after } };
    }
    const left =
      after === undefined
        ? listed.issues
        : listed.issues.filter((note) => isAfterPosition(after, note));
    const slice = left.slice(0, limit);
    const last = slice.at(-1);
    const more = after === undefined ? NOTES_CURSOR in listed.nextCursors : left.length > limit;
    return {
      ...listed,
      issues: slice,
      nextCursors: more && last !== undefined ? { [NOTES_CURSOR]: notePosition(last) } : {},
    };
  });

  const notesHere = Effect.fn("IssuesToolkit.notesHere")(function* (
    input: ListNotesInput,
    environmentId: EnvironmentId,
    after: string | undefined,
  ) {
    const projectId = yield* noteProject(input.projectId);
    if (projectId === undefined) return noNotes;
    const listed = yield* notesSlice(input, projectId, after);
    const errors = [...listed.errors];
    const entries = yield* Effect.forEach(
      listed.issues,
      (entry) =>
        noteActions.get({ key: entry.key }).pipe(
          Effect.map((note) => [
            {
              ...entry,
              status: note.status,
              comesBack: note.comesBack,
              someday: note.someday,
              flag: note.flag,
              built: note.built,
              created: note.created,
              closedAt: note.closedAt,
              repeatOf: note.repeatOf,
              startedByItself: note.brokeAgain !== null,
              environmentId,
              machine: THIS_MACHINE,
            },
          ]),
          Effect.catch((error) =>
            Effect.sync(() => {
              errors.push({
                projectId: entry.projectId,
                message: `${entry.key}: ${error.detail}`,
              });
              return [];
            }),
          ),
        ),
      { concurrency: 8 },
    );
    return { ...listed, issues: entries.flat(), errors, notSearched: [] } satisfies MachineNotes;
  });

  const notesOn = Effect.fn("IssuesToolkit.notesOn")(function* (
    peers: PeerForwarding.PeerForwarding["Service"],
    scope: McpInvocationContext.McpInvocationScope,
    machine: LinkedMachine,
    input: ListNotesInput,
    cursors: Cursors | undefined,
  ) {
    const { environmentId, label } = machine;
    const { cursors: _cursors, ...filter } = input;
    return yield* peers
      .call(scope, IssuesToolkit.tools.list_notes, environmentId, {
        ...filter,
        ...(cursors === undefined ? {} : { cursors }),
      })
      .pipe(
        Effect.map((answer): MachineNotes => ({
          issues: answer.issues.map((note) => ({ ...note, environmentId, machine: label })),
          nextCursors: cursorsFrom(environmentId, answer.nextCursors),
          errors: answer.errors.map((error) => ({
            ...error,
            environmentId,
            message: `${label}: ${error.message}`,
          })),
          notSearched: [],
        })),
        Effect.timeoutOption("10 seconds"),
        Effect.map(
          Option.getOrElse(() =>
            notSearched(machine, "It did not answer within 10 seconds.", cursors),
          ),
        ),
        Effect.catch(({ message }) =>
          Effect.succeed(
            notSearched(
              machine,
              message.includes(new IssueProjectRequiredError().message)
                ? "It runs an older RuCode version. Update it to search its notes."
                : message,
              cursors,
            ),
          ),
        ),
      );
  });

  /** The linked machines' notes: every one, or only those `asked` names a cursor for. */
  const notesElsewhere = Effect.fn("IssuesToolkit.notesElsewhere")(function* (
    input: ListNotesInput,
    scope: McpInvocationContext.McpInvocationScope,
    asked: ReadonlyMap<EnvironmentId, Cursors> | undefined,
  ) {
    if (
      input.projectId !== undefined ||
      // The machine that asked searches its own links, and two linked machines that each asked
      // the other would never stop.
      scope.client?.linked === true ||
      scope.linkedEnvironments === false ||
      Option.isNone(forwarding) ||
      asked?.size === 0
    ) {
      return [];
    }
    const peers = forwarding.value;
    const listed = yield* peers.links(scope).pipe(Effect.result);
    if (Result.isFailure(listed)) {
      if (asked === undefined) return [{ ...noNotes, linksNotListed: listed.failure.message }];
      return [...asked].map(([environmentId, cursors]) =>
        notSearched({ environmentId, label: environmentId }, listed.failure.message, cursors),
      );
    }
    const links = new Map(listed.success.links.map((link) => [link.environmentId, link]));
    return yield* Effect.forEach(
      asked?.keys() ?? links.keys(),
      (environmentId) => {
        const link = links.get(environmentId);
        const cursors = asked?.get(environmentId);
        const refused = link === undefined ? undefined : unsearchable(link);
        // A machine unlinked since its cursor was given is still called: the call says so.
        const machine = link ?? { environmentId, label: environmentId };
        return refused === undefined
          ? notesOn(peers, scope, machine, input, cursors)
          : Effect.succeed(notSearched(machine, refused, cursors));
      },
      { concurrency: 4 },
    );
  });

  const listNotes = Effect.fn("IssuesToolkit.listNotes")(function* (input: ListNotesInput) {
    const scope = yield* McpInvocationContext.requireMcpCapability("issues");
    const asked = input.cursors === undefined ? undefined : cursorsByMachine(input.cursors);
    const after = asked?.here[NOTES_CURSOR];
    const here =
      asked !== undefined && after === undefined
        ? noNotes
        : yield* notesHere(input, scope.environmentId, after);
    const answers: ReadonlyArray<MachineNotes> = [
      here,
      ...(yield* notesElsewhere(input, scope, asked?.elsewhere)),
    ];
    const unlisted = answers.find((answer) => answer.linksNotListed !== undefined);
    return {
      ...(unlisted === undefined ? {} : { linksNotListed: unlisted.linksNotListed }),
      issues: answers
        .flatMap((answer) => answer.issues)
        .toSorted((a, b) => updatedTime(b) - updatedTime(a)),
      nextCursors: Object.assign({}, ...answers.map((answer) => answer.nextCursors)) as Cursors,
      errors: answers.flatMap((answer) => answer.errors),
      notSearched: answers.flatMap((answer) => answer.notSearched),
    };
  });

  return {
    list_issues: McpToolAccess.reads((input) => listEntries(input)),
    list_notes: McpToolAccess.reads(listNotes),
||||||| base
  return {
    list_issues: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projectId } = yield* requireProjectScope(input.projectId);
        const result = yield* issues.list({
          projectId,
          state: input.state ?? "open",
          ...(input.query === undefined ? {} : { query: input.query }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          ...(input.cursors === undefined ? {} : { cursors: input.cursors }),
        });
        return {
          issues: result.entries.map((entry) => ({
            projectId: entry.projectId,
            tracker: entry.tracker,
            host: entry.host,
            scope: entry.scope,
            key: entry.key,
            url: entry.url,
            displayKey: entry.displayKey,
            title: entry.title,
            state: entry.state,
            author: entry.author?.login ?? null,
            assignees: entry.assignees.map((actor) => actor.login),
            labels: entry.labels.map((label) => label.name),
            updatedAt: entry.updatedAt,
            commentCount: entry.commentCount,
          })),
          nextCursors: result.nextCursors,
          errors: result.errors.map((error) => ({
            projectId: error.projectId,
            message: error.message,
          })),
        };
      }),
    ),
=======
  return {
    list_issues: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const { projectId } = yield* requireProjectScope(input.projectId);
        const result = yield* issues.list({
          projectId,
          state: input.state ?? "open",
          ...(input.query === undefined ? {} : { query: input.query }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
          cutToLimit: true,
          ...(input.cursors === undefined ? {} : { cursors: input.cursors }),
        });
        return {
          issues: result.entries.map((entry) => ({
            projectId: entry.projectId,
            tracker: entry.tracker,
            host: entry.host,
            scope: entry.scope,
            key: entry.key,
            url: entry.url,
            displayKey: entry.displayKey,
            title: entry.title,
            state: entry.state,
            author: entry.author?.login ?? null,
            assignees: entry.assignees.map((actor) => actor.login),
            labels: entry.labels.map((label) => label.name),
            updatedAt: entry.updatedAt,
            commentCount: entry.commentCount,
          })),
          nextCursors: result.nextCursors,
          errors: [
            ...result.errors.map((error) => ({
              projectId: error.projectId,
              message: error.message,
            })),
            ...(result.ended ?? []).map(({ projectId, host, scope }) => ({
              projectId,
              message: endedNote({
                name: scope,
                rows: "issues",
                cursorField: Object.keys(result.nextCursors).length === 0 ? null : "nextCursors",
                searches:
                  result.trackers.find((tracker) => tracker.host === host)?.capabilities?.search ===
                  true,
                query: input.query,
                state: input.state,
                limit: input.limit,
              }),
            })),
          ],
        };
      }),
    ),
>>>>>>> theirs
    read_issue: McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const target = yield* resolveTarget(input);
        const detail = yield* readIssue(target);
        const attachments = yield* attachedFiles(target, detail);
        return {
          ...identityOf(target),
          url: target.url ?? detail.url,
          displayKey: detail.displayKey,
          title: detail.title,
          state: detail.state,
          writable: detail.writable,
          capabilities: detail.capabilities,
          states: detail.states,
          author: authorOf(target.host, detail.author),
          assignees: detail.assignees.map((actor) => actor.login),
          labels: detail.labels.map((label) => label.name),
          createdAt: detail.createdAt,
          updatedAt: detail.updatedAt,
          closedAt: detail.closedAt,
          body: detail.body,
          ...(attachments === undefined ? {} : { attachments }),
          comments: detail.comments.map((comment) => ({
            id: comment.id,
            author: comment.author?.login ?? null,
            body: comment.body,
            createdAt: comment.createdAt,
            ...(comment.internal === true ? { internal: true } : {}),
          })),
          commentsTruncated: detail.commentsCursor !== null || detail.commentsUnavailable === true,
          linkedPullRequests: detail.linkedPullRequests.map((pullRequest) => ({
            url: pullRequest.url,
            title: pullRequest.title,
            state: pullRequest.state,
            closesIssue: pullRequest.closesIssue,
          })),
        };
      }),
    ),
    create_issue: McpToolAccess.writesWithCapability((input) => createEntry(input)),
    create_note: McpToolAccess.writesWithCapability(createNote),
    edit_note: McpToolAccess.writesWithCapability(editNote),
    comment_on_issue: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const target = yield* resolveTarget(input);
        yield* issues.comment({ ...refOf(target), body: input.body, audience: input.audience });
        return identityOf(target);
      }),
    ),
    set_issue_state: McpToolAccess.writesWithCapability((input) =>
      Effect.gen(function* () {
        const target = yield* resolveTarget(input);
        const { fixedBy } = input;
        // Checked before the move, so a refused call changes nothing.
        if (
          fixedBy !== undefined &&
          (target.tracker !== NOTES_TRACKER_KIND || !["Closed", "Done"].includes(input.state))
        ) {
          return yield* new NoteError({
            reason: "invalid",
            detail: "fixedBy is only for closing a note.",
          });
        }
        const trusted = fixedBy !== undefined && (yield* callerHasFullAccess);
        yield* issues.setState({
          ...refOf(target),
          state: input.state,
        });
        if (fixedBy !== undefined) {
          yield* noteActions.setStatus({
            key: target.key,
            status: "closed",
            built: { url: fixedBy, label: fixedBy },
            trusted,
          });
        }
        return identityOf(target);
      }),
    ),
    link_issue: writesThread((input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(input.threadId);
        const projectId = input.projectId ?? thread.projectId;
        const target: ResolvedTarget = yield* resolveTarget({ ...input, projectId });
        // A project that only lent its tracker to read the issue does not own the link: the
        // asked-for project's issues would never show it.
        if (!target.writable && target.projectId !== projectId) {
          return yield* new IssueOperationError({
            operation: "link",
            detail: `Project ${projectId} has no ${target.host} issue tracker for ${target.scope}.`,
          });
        }
        // The linked row already has its name, and linking again changes nothing.
        const linked = thread.issues?.find((link) => threadIssueKeysEqual(link, target));
        if (linked !== undefined) {
          return { ...identityOf(target), url: target.url ?? linked.url, alreadyLinked: true };
        }
        // Reading the issue proves it exists and names it for the thread's row.
        const issue = target.issue ?? (yield* issues.linkMetadata(refOf(target)));
        const url = target.url ?? issue.url;
        const { alreadyLinked } = yield* threadIssues
          .link({
            threadId: thread.id,
            ref: refOf(target),
            url,
            displayKey: issue.displayKey,
            title: issue.title,
            source: "agent",
          })
          .pipe(Effect.catchCause(linkFailure));
        return { ...identityOf(target), url, alreadyLinked };
      }),
    ),
    unlink_issue: writesThread((input) =>
      Effect.gen(function* () {
        const thread = yield* requireThread(input.threadId);
        const target = yield* resolveTarget({
          ...input,
          projectId: input.projectId ?? thread.projectId,
        });
        const existing = (thread.issues ?? []).find((link) => threadIssueKeysEqual(link, target));
        if (existing === undefined) return { ...identityOf(target), wasLinked: false };
        const { wasLinked } = yield* threadIssues
          .unlink({ threadId: thread.id, key: target })
          .pipe(Effect.catchCause(linkFailure));
        return { ...identityOf(target), url: existing.url, wasLinked };
      }),
    ),
    list_thread_issues: McpToolAccess.reads((input) =>
      requireThread(input.threadId).pipe(Effect.map(listThreadIssues)),
    ),
  } satisfies McpToolAccess.Handlers<typeof IssuesToolkit.tools>;
});

export const layer = McpToolAccess.toLayer(IssuesToolkit, make, { capability: "issues" });
