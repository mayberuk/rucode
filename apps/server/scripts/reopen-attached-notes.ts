#!/usr/bin/env node
/**
 * One-off repair for notes that attaching them to a message had marked Picked up, and that settling
 * that chat then closed. `list` only reads; `apply` changes what its list says to; `undo` puts the
 * files back. Delete this script once the notes folders have been repaired.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeOS from "node:os";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import type { Note } from "@t3tools/contracts/note";
import * as NotesDriver from "@t3tools/issue-tracker-notes/server/driver";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

/** Beside the notes, where the tracker never reads: it lists only the folder's own `.md` files. */
const REPAIR_FOLDER = ".reopen-attached-notes";

const Entry = Schema.Struct({
  key: Schema.String,
  title: Schema.String,
  writtenBy: Schema.Literals(["you", "agent"]),
  status: Schema.Literals(["picked-up", "closed"]),
  closedAt: Schema.NullOr(Schema.String),
  how: Schema.String,
  /** Change "leave" to "reopen" to have `apply` reopen a note the list left. */
  decision: Schema.Literals(["reopen", "leave"]),
  why: Schema.String,
  /** The note's last change when it was listed. `apply` skips a note that has changed since. */
  updated: Schema.String,
});
type Entry = typeof Entry.Type;

const Plan = fromJsonStringPretty(
  Schema.Struct({ notesDirectory: Schema.String, notes: Schema.Array(Entry) }),
);
const Applied = fromJsonStringPretty(Schema.Struct({ reopened: Schema.Array(Schema.String) }));
const encodePlan = Schema.encodeEffect(Plan);
const decodePlan = Schema.decodeEffect(Plan);
const encodeApplied = Schema.encodeEffect(Applied);
const decodeApplied = Schema.decodeEffect(Applied);

export class RepairRefused extends Schema.TaggedError<RepairRefused>()("RepairRefused", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

/** What the database says of a note's chat. */
interface Chat {
  readonly title: string | null;
  /** Start, or an automatic restart, launched this chat for this very note. */
  readonly startedForNote: boolean;
}

function chatOf(database: NodeSqlite.DatabaseSync, threadId: string, key: string): Chat | null {
  const thread = database
    .prepare("SELECT title FROM orchestration_v2_projection_threads WHERE thread_id = ?")
    .get(threadId);
  if (thread === undefined) return null;
  // The id `NoteActions` gives the first message of a chat it starts for a note.
  const first = database
    .prepare("SELECT payload_json FROM orchestration_v2_projection_messages WHERE message_id = ?")
    .get(`note:start:${threadId}`);
  const said = String(first?.["payload_json"] ?? "");
  // The message names the note by its file address, which percent-encodes a hand-named file.
  const inAddress = NodeURL.pathToFileURL(`/${key}.md`).pathname.split("/").at(-1)!;
  return {
    title: String(thread["title"]),
    startedForNote: said.includes(key) || said.includes(inAddress),
  };
}

function judge(note: Note, chat: Chat | null): Pick<Entry, "how" | "decision" | "why"> {
  const threadId = note.picked?.threadId;
  const chatName = chat?.title ? `"${chat.title}"` : (threadId ?? "unknown");
  const closedByItsChat =
    note.built !== null && parseThreadLinkHref(note.built.url)?.threadId === threadId;
  const how =
    note.status === "picked-up"
      ? `still Picked up by chat ${chatName}`
      : note.built === null
        ? "marked Closed by a person or an agent"
        : closedByItsChat
          ? `closed when chat ${chatName} was settled`
          : `closed with ${note.built.url}, while picked up by chat ${chatName}`;
  const leave = (why: string) => ({ how, decision: "leave" as const, why });

  if (chat === null) return leave("the chat is not in the database, so nothing shows how it began");
  if (chat.startedForNote) return leave("the chat was started for this note");
  if (note.brokeAgain !== null) return leave("work on it started by itself");
  const events = note.history.map(({ event }) => event);
  if (note.status === "picked-up") {
    return events.at(-1) === "picked-up"
      ? { how, decision: "reopen", why: "picked up only because it was attached to a message" }
      : leave("its history does not end with the pick-up");
  }
  if (note.built === null) return leave("someone closed it on purpose");
  if (!closedByItsChat) {
    return leave("closed by a pull request or an agent's link, which may have fixed it");
  }
  return events.at(-2) === "picked-up" && events.at(-1) === "closed"
    ? {
        how,
        decision: "reopen",
        why: "attached to the chat, not started for it, then closed by settling; the chat may still have done it",
      }
    : leave("its history does not read as a pick-up followed by this close");
}

const storeFor = (directory: string) =>
  NotesDriver.make({ directory: Effect.succeed(directory) }).pipe(Effect.map(({ notes }) => notes));

export const list = Effect.fn("reopenAttachedNotes.list")(function* (input: {
  readonly notesDirectory: string;
  readonly databasePath: string;
}) {
  const store = yield* storeFor(input.notesDirectory);
  const notes = yield* store.list;
  const database = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(input.databasePath, { readOnly: true })),
    (open) => Effect.sync(() => open.close()),
  );
  return notes
    .flatMap((note): ReadonlyArray<Entry> => {
      // A note nothing picked up was closed by hand or by an agent, never by attaching it.
      if (note.picked === null || note.status === "open") return [];
      return [
        {
          key: note.key,
          title: note.title,
          writtenBy: note.source?.by === "agent" ? "agent" : "you",
          status: note.status,
          closedAt: note.closedAt,
          ...judge(note, chatOf(database, note.picked.threadId, note.key)),
          updated: note.updated,
        },
      ];
    })
    .toSorted(
      (left, right) =>
        right.decision.localeCompare(left.decision) || left.key.localeCompare(right.key),
    );
}, Effect.scoped);

const repairPaths = Effect.fnUntraced(function* (notesDirectory: string) {
  const path = yield* Path.Path;
  const folder = path.join(notesDirectory, REPAIR_FOLDER);
  return {
    folder,
    applied: path.join(folder, "applied.json"),
    note: (key: string) => path.join(notesDirectory, `${key}.md`),
    before: (key: string) => path.join(folder, "before", `${key}.md`),
    after: (key: string) => path.join(folder, "after", `${key}.md`),
  };
});

export const apply = Effect.fn("reopenAttachedNotes.apply")(function* (input: {
  readonly notesDirectory: string;
  readonly entries: ReadonlyArray<Entry>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const paths = yield* repairPaths(input.notesDirectory);
  if (yield* fs.exists(paths.applied)) {
    return yield* new RepairRefused({
      reason: `This folder was already repaired. Run undo first (${paths.applied}).`,
    });
  }
  yield* fs.makeDirectory(path.join(paths.folder, "before"), { recursive: true });
  yield* fs.makeDirectory(path.join(paths.folder, "after"), { recursive: true });
  const store = yield* storeFor(input.notesDirectory);
  const reopened: string[] = [];
  const skipped: string[] = [];
  const record = Effect.gen(function* () {
    const text = yield* encodeApplied({ reopened });
    yield* fs.writeFileString(paths.applied, text);
  });
  yield* record;
  for (const entry of input.entries) {
    if (entry.decision !== "reopen") continue;
    const note = yield* store.get(entry.key);
    if (note.status !== entry.status || note.updated !== entry.updated) {
      skipped.push(entry.key);
      continue;
    }
    yield* fs.copyFile(paths.note(entry.key), paths.before(entry.key));
    // Named before the write, so that undo knows of a note even if the run stops half way.
    reopened.push(entry.key);
    yield* record;
    yield* store.update(entry.key, () => ({ status: "open" }));
    yield* fs.copyFile(paths.note(entry.key), paths.after(entry.key));
  }
  return { reopened, skipped };
});

export const undo = Effect.fn("reopenAttachedNotes.undo")(function* (input: {
  readonly notesDirectory: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const paths = yield* repairPaths(input.notesDirectory);
  if (!(yield* fs.exists(paths.applied))) {
    return yield* new RepairRefused({ reason: "Nothing here was repaired." });
  }
  const { reopened } = yield* fs.readFileString(paths.applied).pipe(Effect.flatMap(decodeApplied));
  const restored: string[] = [];
  const kept: string[] = [];
  const readOrNull = (file: string) => fs.readFileString(file).pipe(Effect.option);
  for (const key of reopened) {
    const [now, before, after] = yield* Effect.all([
      readOrNull(paths.note(key)),
      readOrNull(paths.before(key)),
      readOrNull(paths.after(key)),
    ]);
    if (Option.isNone(before) || Option.isNone(now)) {
      kept.push(key);
    } else if (now.value === before.value) {
      restored.push(key);
    } else if (Option.isSome(after) && now.value === after.value) {
      // Renamed over the note, so that a reader never sees half a file.
      const temporary = `${paths.note(key)}.undo`;
      yield* fs.writeFileString(temporary, before.value);
      yield* fs.rename(temporary, paths.note(key));
      restored.push(key);
    } else {
      kept.push(key);
    }
  }
  yield* fs.rename(paths.applied, `${paths.applied}.undone`);
  return { restored, kept };
});

const expandHome = (value: string) =>
  value === "~" || value.startsWith("~/") ? `${NodeOS.homedir()}${value.slice(1)}` : value;

const notesDirectory = Flag.String("notes-dir").pipe(
  Flag.withDescription("The notes folder."),
  Flag.withDefault("~/.t3/notes"),
  Flag.map(expandHome),
);
const databasePath = Flag.String("database").pipe(
  Flag.withDescription("The server's database, opened read-only."),
  Flag.withDefault("~/.t3/userdata/statev2.sqlite"),
  Flag.map(expandHome),
);
const planPath = Argument.String("plan").pipe(Argument.withDescription("The list, as JSON."));

const listCommand = Command.make(
  "list",
  { plan: planPath, notesDirectory, databasePath },
  Effect.fnUntraced(function* (input) {
    const fs = yield* FileSystem.FileSystem;
    const notes = yield* list(input);
    yield* fs.writeFileString(
      input.plan,
      yield* encodePlan({ notesDirectory: input.notesDirectory, notes }),
    );
    for (const note of notes) {
      yield* Console.log(
        [
          note.decision.toUpperCase().padEnd(6),
          note.key,
          `by ${note.writtenBy}`,
          note.title,
          `\n       ${note.closedAt ? `${note.closedAt}, ` : ""}${note.how}\n       ${note.why}`,
        ].join("  "),
      );
    }
    const count = notes.filter((note) => note.decision === "reopen").length;
    yield* Console.log(
      `\n${count} to reopen, ${notes.length - count} to leave. Nothing was changed. List: ${input.plan}`,
    );
  }),
).pipe(Command.withDescription("Write what would be reopened, and why. Changes nothing."));

const applyCommand = Command.make(
  "apply",
  { plan: planPath },
  Effect.fnUntraced(function* (input) {
    const fs = yield* FileSystem.FileSystem;
    const plan = yield* fs.readFileString(input.plan).pipe(Effect.flatMap(decodePlan));
    const result = yield* apply({
      notesDirectory: plan.notesDirectory,
      entries: plan.notes,
    });
    yield* Console.log(`Reopened ${result.reopened.length}: ${result.reopened.join(" ")}`);
    if (result.skipped.length > 0) {
      yield* Console.log(`Left, changed since the list: ${result.skipped.join(" ")}`);
    }
  }),
).pipe(Command.withDescription("Reopen the notes a list marks reopen. Refuses a second run."));

const undoCommand = Command.make(
  "undo",
  { notesDirectory },
  Effect.fnUntraced(function* (input) {
    const result = yield* undo(input);
    yield* Console.log(`Restored ${result.restored.length}: ${result.restored.join(" ")}`);
    if (result.kept.length > 0) {
      yield* Console.log(`Left, changed since the repair: ${result.kept.join(" ")}`);
    }
  }),
).pipe(Command.withDescription("Put back the files apply changed, unless edited since."));

if (import.meta.main) {
  Command.make("reopen-attached-notes").pipe(
    Command.withSubcommands([listCommand, applyCommand, undoCommand]),
    Command.run({ version: "0.0.0" }),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
