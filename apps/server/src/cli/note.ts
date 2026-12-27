import { EnvironmentId, Note, ProjectId, ThreadId } from "@t3tools/contracts";
import { isGeneratedNoteKey } from "@t3tools/issue-tracker-notes/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";

import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import {
  jsonFlag,
  printJson,
  reportThreadErrors,
  resolveProject,
  ThreadServerNotRunningError,
  type ThreadTools,
  ThreadToolFailedError,
  ThreadUsageError,
  withThreadTools,
} from "./thread.ts";

/** `Date.parse` also reads forms such as `1`, which would silently widen the listing. */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

/** A project id holds no separator, so these can only have been meant as a path. */
const PATH_LIKE = /^(?:\.\.?$|~)|[/\\]/;

const Saved = Schema.Struct({ key: Schema.String });
const ReadNote = Schema.StructWithRest(Schema.Struct({ body: Schema.String }), [
  Schema.Record(Schema.String, Schema.Unknown),
]);
const Links = Schema.Struct({
  environmentId: EnvironmentId,
  links: Schema.Array(Schema.Struct({ environmentId: EnvironmentId, label: Schema.String })),
});
const AnyProject = Schema.Struct({ projects: Schema.Array(Schema.Struct({ id: ProjectId })) });

const ListedNote = Schema.Struct({
  key: Note.fields.key,
  title: Schema.String,
  flag: Note.fields.flag,
  status: Note.fields.status,
  created: Note.fields.created,
  closedAt: Note.fields.closedAt,
  built: Note.fields.built,
  repeatOf: Note.fields.repeatOf,
});
const NotesPage = Schema.Struct({
  issues: Schema.Array(
    Schema.Struct({
      ...ListedNote.fields,
      url: Schema.String,
      environmentId: Schema.optionalKey(EnvironmentId),
    }),
  ),
  nextCursors: Schema.Record(Schema.String, Schema.String),
  errors: Schema.Array(
    Schema.Struct({ environmentId: Schema.optionalKey(EnvironmentId), message: Schema.String }),
  ),
  notSearched: Schema.optionalKey(
    Schema.Array(Schema.Struct({ environmentId: EnvironmentId, reason: Schema.String })),
  ),
});

const machineFlag = Flag.String("machine").pipe(
  Flag.withDescription("Linked machine's name or id. Defaults to this machine."),
  Flag.optional,
);

const readStdin = Stdio.Stdio.pipe(
  Effect.flatMap((stdio) => stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)),
);

const withNoteTools = Effect.fn("cli.note.withNoteTools")(function* <A, E, R>(
  flags: { readonly baseDir: Option.Option<string> },
  run: (tools: ThreadTools) => Effect.Effect<A, E, R>,
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, {
    quietLogs: true,
    prepareDirectories: false,
  });
  // Checked before `withThreadTools`, whose sign-in layers write files even with no server.
  if (Option.isNone(yield* readLiveServerRuntimeState(config.serverRuntimeStatePath))) {
    return yield* new ThreadServerNotRunningError({ baseDir: config.baseDir });
  }
  // Always quiet: a caller reads the key or the array from stdout, and one line from stderr.
  return yield* withThreadTools(
    { baseDir: flags.baseDir, json: true, clientLabel: "t3 note cli" },
    run,
  );
});

/** Notes are one folder for every project, but the tools still ask for a project to read it through. */
const anyProjectId = Effect.fn("cli.note.anyProjectId")(function* (tools: ThreadTools) {
  const { projects } = yield* tools.call("t3_project_list", { cursor: 0, limit: 1 }, AnyProject);
  const [project] = projects;
  if (project === undefined) {
    return yield* new ThreadUsageError({
      detail: "RuCode has no project yet. Add one, then retry.",
    });
  }
  return project.id;
});

interface Machine {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  /** `list_notes` names a linked machine's cursors and errors, and leaves this one's bare. */
  readonly ownsCursor: (key: string) => boolean;
  readonly ownError: (error: (typeof NotesPage.Type)["errors"][number]) => string | undefined;
}

const resolveMachine = Effect.fn("cli.note.resolveMachine")(function* (
  tools: ThreadTools,
  flag: Option.Option<string>,
) {
  if (Option.isNone(flag)) return undefined;
  const named = flag.value;
  const { environmentId: here, links } = yield* tools.call("t3_environment_links", {}, Links).pipe(
    Effect.catchTags({
      ThreadToolMissingError: () =>
        Effect.fail(
          new ThreadUsageError({
            detail:
              "This RuCode server cannot reach other machines. Update RuCode or turn on linked environments, then retry.",
          }),
        ),
    }),
  );
  const fold = (name: string) => name.trim().toLowerCase();
  const byId = [here, ...links.map((link) => link.environmentId)].find((id) => id === named);
  const matches =
    byId === undefined
      ? links.filter((link) => fold(link.label) === fold(named)).map((link) => link.environmentId)
      : [byId];
  const [environmentId] = matches;
  if (environmentId === undefined) {
    const linked =
      links.length === 0
        ? "This machine has no links."
        : `Linked: ${links.map((link) => link.label.trim()).join(", ")}.`;
    return yield* new ThreadUsageError({
      detail: `No linked machine is called '${named}'. ${linked}`,
    });
  }
  if (matches.length > 1) {
    return yield* new ThreadUsageError({
      detail: `Several linked machines are called '${named}'. Pass one's id: ${matches.join(", ")}.`,
    });
  }
  const link = links.find((candidate) => candidate.environmentId === environmentId);
  const machine: Machine =
    link === undefined
      ? {
          environmentId,
          name: "This machine",
          ownsCursor: (key) => !links.some((other) => key.startsWith(`${other.environmentId}/`)),
          ownError: (error) => (error.environmentId === undefined ? error.message : undefined),
        }
      : {
          environmentId,
          name: link.label.trim(),
          ownsCursor: (key) => key.startsWith(`${environmentId}/`),
          ownError: (error) =>
            error.environmentId === environmentId
              ? error.message.slice(link.label.length + 2)
              : undefined,
        };
  return machine;
});

/**
 * A project keeps the listing on this machine. A machine searches every link and keeps that one's
 * notes, failing when it was not searched.
 */
const listAllNotes = Effect.fn("cli.note.listAllNotes")(function* (
  tools: ThreadTools,
  from: { readonly projectId: ProjectId } | { readonly machine: Machine },
) {
  const machine = "machine" in from ? from.machine : undefined;
  const notes = new Map<string, (typeof NotesPage.Type)["issues"][number]>();
  const errors: Array<string> = [];
  let cursors: Record<string, string> = {};
  do {
    const page: typeof NotesPage.Type = yield* tools.call(
      "list_notes",
      {
        ...("projectId" in from ? { projectId: from.projectId } : {}),
        state: "all",
        limit: 100,
        ...(Object.keys(cursors).length === 0 ? {} : { cursors }),
      },
      NotesPage,
    );
    const missed = page.notSearched?.find(
      (entry) => entry.environmentId === machine?.environmentId,
    );
    if (machine !== undefined && missed !== undefined) {
      return yield* new ThreadToolFailedError({
        tool: "list_notes",
        detail: `${machine.name} was not searched: ${missed.reason}`,
      });
    }
    // A note saved while paging shifts the pages, which repeats the one at the boundary.
    for (const note of page.issues) {
      if (machine === undefined || note.environmentId === machine.environmentId) {
        notes.set(note.key, note);
      }
    }
    const failed = page.errors.flatMap((error) => {
      if (machine === undefined) return [error.message];
      const own = machine.ownError(error);
      return own === undefined ? [] : [`${machine.name} was not searched: ${own}`];
    });
    errors.push(...failed);
    // A scope that failed keeps its cursor, so asking again would never end.
    cursors =
      failed.length > 0
        ? {}
        : Object.fromEntries(
            Object.entries(page.nextCursors).filter(([key]) => machine?.ownsCursor(key) ?? true),
          );
  } while (Object.keys(cursors).length > 0);
  return { notes: [...notes.values()], errors };
});

/** What names an existing note to `read_issue`, `comment_on_issue` and `set_issue_state`. */
const noteTarget = Effect.fn("cli.note.noteTarget")(function* (
  tools: ThreadTools,
  key: string,
  machine: Machine | undefined,
) {
  const from = machine === undefined ? { projectId: yield* anyProjectId(tools) } : { machine };
  const place = "projectId" in from ? from : { environmentId: from.machine.environmentId };
  if (isGeneratedNoteKey(key)) return { ...place, key };
  // A bare hand-named key resolves to the project's first tracker, which need not be Notes.
  const { notes, errors } = yield* listAllNotes(tools, from);
  const note = notes.find((candidate) => candidate.key === key);
  if (note === undefined) {
    const [failed] = errors;
    return yield* failed === undefined
      ? new ThreadUsageError({ detail: `No note has the key '${key}'.` })
      : new ThreadToolFailedError({ tool: "list_notes", detail: failed });
  }
  return { ...place, url: note.url };
});

const noteAddCommand = Command.make("add", {
  ...projectLocationFlags,
  thread: Flag.String("thread").pipe(
    Flag.withDescription("Thread the note comes from. Defaults to $T3CODE_THREAD_ID."),
    Flag.optional,
  ),
  flag: Flag.Boolean("flag").pipe(
    Flag.withDescription("Something is broken."),
    Flag.withDefault(false),
  ),
  project: Flag.String("project").pipe(
    Flag.withDescription(
      "Project id or a path inside the project. Defaults to the thread's, or else this directory's. With --machine, a project id on that machine.",
    ),
    Flag.optional,
  ),
  machine: machineFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Save the words on standard input as a note and print its key."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const named = Option.getOrUndefined(flags.thread)?.trim() || undefined;
      const inherited = (yield* HostProcess.Environment).T3CODE_THREAD_ID?.trim() || undefined;
      // The inherited thread and this directory exist only on this machine.
      const elsewhere = Option.isSome(flags.machine);
      const thread = named ?? (elsewhere ? undefined : inherited);
      const threadId = thread === undefined ? undefined : ThreadId.make(thread);
      const givenProject = Option.getOrUndefined(flags.project);
      if (elsewhere && givenProject !== undefined && PATH_LIKE.test(givenProject)) {
        return yield* new ThreadUsageError({
          detail: "With --machine, --project takes a project id.",
        });
      }
      const said = yield* readStdin;
      if (said.trim() === "") {
        return yield* new ThreadUsageError({ detail: "The note is empty." });
      }
      yield* withNoteTools(
        flags,
        Effect.fn("cli.note.add")(function* (tools) {
          const machine = yield* resolveMachine(tools, flags.machine);
          const identifier = givenProject ?? (threadId === undefined ? "." : undefined);
          const projectId =
            machine !== undefined
              ? givenProject
              : identifier === undefined
                ? undefined
                : (yield* resolveProject(tools, identifier)).id;
          const { key } = yield* tools.call(
            "create_note",
            {
              said,
              flag: flags.flag,
              ...(machine === undefined ? {} : { environmentId: machine.environmentId }),
              ...(threadId === undefined ? {} : { threadId }),
              ...(projectId === undefined ? {} : { projectId }),
            },
            Saved,
          );
          yield* flags.json ? printJson({ key, saved: true }) : Console.log(key);
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const existingNoteFlags = {
  ...projectLocationFlags,
  key: Argument.String("key").pipe(Argument.withDescription("The note's key.")),
  machine: machineFlag,
};

const noteReadCommand = Command.make("read", { ...existingNoteFlags, json: jsonFlag }).pipe(
  Command.withDescription("Print a note's body."),
  Command.withHandler((flags) =>
    withNoteTools(
      flags,
      Effect.fn("cli.note.read")(function* (tools) {
        const machine = yield* resolveMachine(tools, flags.machine);
        const target = yield* noteTarget(tools, flags.key, machine);
        const note = yield* tools.call("read_issue", target, ReadNote);
        yield* flags.json ? printJson(note) : Console.log(note.body);
      }),
    ).pipe(reportThreadErrors),
  ),
);

const noteEditCommand = Command.make("edit", {
  ...existingNoteFlags,
  title: Flag.String("title").pipe(Flag.withDescription("The new title."), Flag.optional),
  body: Flag.Boolean("body").pipe(
    Flag.withDescription("Replace the body with the words on standard input."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Change a note's title or body."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const title = Option.getOrUndefined(flags.title);
      if (title === undefined && !flags.body) {
        return yield* new ThreadUsageError({ detail: "Pass --title or --body." });
      }
      // Not read otherwise: an agent's pipe can stay open and would hang the command.
      const body = flags.body ? yield* readStdin : undefined;
      if (body?.trim() === "") {
        return yield* new ThreadUsageError({ detail: "The new body is empty." });
      }
      yield* withNoteTools(
        flags,
        Effect.fn("cli.note.edit")(function* (tools) {
          const machine = yield* resolveMachine(tools, flags.machine);
          yield* tools.call(
            "edit_note",
            {
              ...(machine === undefined ? {} : { environmentId: machine.environmentId }),
              key: flags.key,
              ...(title === undefined ? {} : { title }),
              ...(body === undefined ? {} : { body }),
            },
            Saved,
          );
          yield* Console.log(flags.key);
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const noteCommentCommand = Command.make("comment", existingNoteFlags).pipe(
  Command.withDescription("Add the words on standard input to a note as a comment."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const body = yield* readStdin;
      if (body.trim() === "") {
        return yield* new ThreadUsageError({ detail: "The comment is empty." });
      }
      yield* withNoteTools(
        flags,
        Effect.fn("cli.note.comment")(function* (tools) {
          const machine = yield* resolveMachine(tools, flags.machine);
          const target = yield* noteTarget(tools, flags.key, machine);
          yield* tools.call("comment_on_issue", { ...target, body }, Saved);
          yield* Console.log(flags.key);
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const noteCloseCommand = Command.make("close", {
  ...existingNoteFlags,
  fixedBy: Flag.String("fixed-by").pipe(Flag.withDescription("Address or commit that fixed it.")),
}).pipe(
  Command.withDescription("Close a note and record what fixed it."),
  Command.withHandler((flags) =>
    withNoteTools(
      flags,
      Effect.fn("cli.note.close")(function* (tools) {
        const machine = yield* resolveMachine(tools, flags.machine);
        const target = yield* noteTarget(tools, flags.key, machine);
        yield* tools.call(
          "set_issue_state",
          { ...target, state: "Closed", fixedBy: flags.fixedBy },
          Saved,
        );
        yield* Console.log(flags.key);
      }),
    ).pipe(reportThreadErrors),
  ),
);

const noteReopenCommand = Command.make("reopen", existingNoteFlags).pipe(
  Command.withDescription("Reopen a closed note."),
  Command.withHandler((flags) =>
    withNoteTools(
      flags,
      Effect.fn("cli.note.reopen")(function* (tools) {
        const machine = yield* resolveMachine(tools, flags.machine);
        const target = yield* noteTarget(tools, flags.key, machine);
        yield* tools.call("set_issue_state", { ...target, state: "Open" }, Saved);
        yield* Console.log(flags.key);
      }),
    ).pipe(reportThreadErrors),
  ),
);

const noteListCommand = Command.make("list", {
  ...projectLocationFlags,
  since: Flag.String("since").pipe(
    Flag.withDescription("ISO time. Lists notes created or closed at or after it."),
  ),
  machine: machineFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Print the notes created or closed since a time, as a JSON array."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const parsed = ISO_TIME.test(flags.since) ? DateTime.make(flags.since) : Option.none();
      if (Option.isNone(parsed)) {
        return yield* new ThreadUsageError({
          detail: `'${flags.since}' is not an ISO time, such as 2026-12-20T00:00:00Z.`,
        });
      }
      const since = DateTime.toEpochMillis(parsed.value);
      const isSince = (time: string | null) => time !== null && Date.parse(time) >= since;
      yield* withNoteTools(
        flags,
        Effect.fn("cli.note.list")(function* (tools) {
          const machine = yield* resolveMachine(tools, flags.machine);
          const { notes, errors } = yield* listAllNotes(
            tools,
            machine === undefined ? { projectId: yield* anyProjectId(tools) } : { machine },
          );
          // A partial array would be counted as the whole one.
          const [error] = errors;
          if (error !== undefined) {
            return yield* new ThreadToolFailedError({ tool: "list_notes", detail: error });
          }
          yield* printJson(
            notes
              .filter((note) => isSince(note.created) || isSince(note.closedAt))
              .map(({ url: _url, environmentId: _environmentId, ...note }) => note),
          );
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

export const noteCliCommand = Command.make("note").pipe(
  Command.withDescription(
    "Save, read, change and close RuCode Notes, here or on a linked machine.",
  ),
  Command.withSubcommands([
    noteAddCommand,
    noteReadCommand,
    noteEditCommand,
    noteCommentCommand,
    noteCloseCommand,
    noteReopenCommand,
    noteListCommand,
  ]),
);
