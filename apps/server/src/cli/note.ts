import { Note, ProjectId, ThreadId } from "@t3tools/contracts";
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

const Saved = Schema.Struct({ key: Schema.String });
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
  issues: Schema.Array(Schema.Struct({ ...ListedNote.fields, url: Schema.String })),
  nextCursors: Schema.Record(Schema.String, Schema.String),
  errors: Schema.Array(Schema.Struct({ message: Schema.String })),
});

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

const listAllNotes = Effect.fn("cli.note.listAllNotes")(function* (
  tools: ThreadTools,
  projectId: ProjectId,
) {
  const notes = new Map<string, (typeof NotesPage.Type)["issues"][number]>();
  const errors: Array<string> = [];
  let cursors: Record<string, string> = {};
  do {
    const page: typeof NotesPage.Type = yield* tools.call(
      "list_notes",
      {
        projectId,
        state: "all",
        limit: 100,
        ...(Object.keys(cursors).length === 0 ? {} : { cursors }),
      },
      NotesPage,
    );
    // A note saved while paging shifts the pages, which repeats the one at the boundary.
    for (const note of page.issues) notes.set(note.key, note);
    errors.push(...page.errors.map((error) => error.message));
    // A scope that failed keeps its cursor, so asking again would never end.
    cursors = page.errors.length === 0 ? page.nextCursors : {};
  } while (Object.keys(cursors).length > 0);
  return { notes: [...notes.values()], errors };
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
      "Project id or a path inside the project. Defaults to the thread's, or else this directory's.",
    ),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Save the words on standard input as a note and print its key."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const named = Option.getOrUndefined(flags.thread)?.trim() || undefined;
      const inherited = (yield* HostProcess.Environment).T3CODE_THREAD_ID?.trim() || undefined;
      const thread = named ?? inherited;
      const threadId = thread === undefined ? undefined : ThreadId.make(thread);
      const said = yield* Stdio.Stdio.pipe(
        Effect.flatMap((stdio) => stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)),
      );
      if (said.trim() === "") {
        return yield* new ThreadUsageError({ detail: "The note is empty." });
      }
      yield* withNoteTools(
        flags,
        Effect.fn("cli.note.add")(function* (tools) {
          const identifier =
            Option.getOrUndefined(flags.project) ?? (threadId === undefined ? "." : undefined);
          const project =
            identifier === undefined ? undefined : yield* resolveProject(tools, identifier);
          const { key } = yield* tools.call(
            "create_note",
            {
              said,
              flag: flags.flag,
              ...(threadId === undefined ? {} : { threadId }),
              ...(project === undefined ? {} : { projectId: project.id }),
            },
            Saved,
          );
          yield* flags.json ? printJson({ key, saved: true }) : Console.log(key);
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

const noteCloseCommand = Command.make("close", {
  ...projectLocationFlags,
  key: Argument.String("key").pipe(Argument.withDescription("The note's key.")),
  fixedBy: Flag.String("fixed-by").pipe(Flag.withDescription("Address or commit that fixed it.")),
}).pipe(
  Command.withDescription("Close a note and record what fixed it."),
  Command.withHandler((flags) =>
    withNoteTools(
      flags,
      Effect.fn("cli.note.close")(function* (tools) {
        const projectId = yield* anyProjectId(tools);
        let target: { readonly key: string } | { readonly url: string } = { key: flags.key };
        // A bare hand-named key resolves to the project's first tracker, which need not be Notes.
        if (!isGeneratedNoteKey(flags.key)) {
          const { notes } = yield* listAllNotes(tools, projectId);
          const note = notes.find((candidate) => candidate.key === flags.key);
          if (note === undefined) {
            return yield* new ThreadUsageError({ detail: `No note has the key '${flags.key}'.` });
          }
          target = { url: note.url };
        }
        yield* tools.call(
          "set_issue_state",
          { projectId, ...target, state: "Closed", fixedBy: flags.fixedBy },
          Saved,
        );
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
          const { notes, errors } = yield* listAllNotes(tools, yield* anyProjectId(tools));
          // A partial array would be counted as the whole one.
          const [error] = errors;
          if (error !== undefined) {
            return yield* new ThreadToolFailedError({ tool: "list_notes", detail: error });
          }
          yield* printJson(
            notes
              .filter((note) => isSince(note.created) || isSince(note.closedAt))
              .map(({ url: _url, ...note }) => note),
          );
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

export const noteCliCommand = Command.make("note").pipe(
  Command.withDescription("Save, close, and list RuCode Notes on the running server."),
  Command.withSubcommands([noteAddCommand, noteCloseCommand, noteListCommand]),
);
