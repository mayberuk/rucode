import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqlite from "node:sqlite";
import * as NotesDriver from "@t3tools/issue-tracker-notes/server/driver";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { apply, list, undo } from "./reopen-attached-notes.ts";

it.layer(NodeServices.layer)("reopen-attached-notes", (it) => {
  it.effect("reopens only what attaching closed, once, and can put it back", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const scratch = yield* fs.makeTempDirectoryScoped({ prefix: "reopen-notes-" });
      const notesDirectory = path.join(scratch, "notes");
      const databasePath = path.join(scratch, "state.sqlite");
      const { notes } = yield* NotesDriver.make({ directory: Effect.succeed(notesDirectory) });

      const add = (said: string) =>
        notes.add({
          said,
          source: null,
          repository: null,
          filling: false,
          flag: false,
          attachments: [],
        });
      // A settled chat records itself as what closed the note.
      const closedBy = Effect.fnUntraced(function* (said: string, chat: string, url?: string) {
        const { key } = yield* add(said);
        yield* notes.update(key, () => ({
          status: "picked-up",
          picked: { threadId: ThreadId.make(chat) },
        }));
        yield* notes.update(key, () => ({
          status: "closed",
          built: { url: url ?? `t3-thread://v2/env/${chat}`, label: chat },
        }));
        return key;
      });

      const generated = yield* closedBy("Started from a hand-named file", "named");
      yield* fs.rename(
        path.join(notesDirectory, `${generated}.md`),
        path.join(notesDirectory, "My note.md"),
      );
      const attached = yield* closedBy("Only attached", "talk");
      const started = yield* closedBy("Started", "work");
      const merged = yield* closedBy("Merged", "talk", "https://example.test/acme/app/pull/1");
      const unknown = yield* closedBy("Chat gone", "gone");
      const { key: byHand } = yield* add("Closed by hand");
      yield* notes.update(byHand, () => ({ status: "closed" }));
      const { key: stillPicked } = yield* add("Still picked up");
      yield* notes.update(stillPicked, () => ({
        status: "picked-up",
        picked: { threadId: ThreadId.make("talk") },
      }));

      const database = new NodeSqlite.DatabaseSync(databasePath);
      database.exec(`
        CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, title TEXT);
        CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, payload_json TEXT);
        INSERT INTO orchestration_v2_projection_threads VALUES ('talk', 'A talk'), ('work', 'Work'), ('named', 'Named');
        INSERT INTO orchestration_v2_projection_messages
          VALUES ('note:start:work', 'Link: file:///notes/${started}.md'),
            ('note:start:named', 'Link: file:///notes/My%20note.md');
      `);
      database.close();

      const read = (key: string) => fs.readFileString(path.join(notesDirectory, `${key}.md`));
      const keys = [attached, started, merged, unknown, byHand, stillPicked];
      const original = yield* Effect.forEach(keys, read);

      const entries = yield* list({ notesDirectory, databasePath });
      assert.deepStrictEqual(
        Object.fromEntries(entries.map((entry) => [entry.key, entry.decision])),
        {
          [attached]: "reopen",
          [stillPicked]: "reopen",
          [started]: "leave",
          [merged]: "leave",
          [unknown]: "leave",
          "My note": "leave",
        },
      );
      assert.deepStrictEqual(yield* Effect.forEach(keys, read), original);

      const result = yield* apply({ notesDirectory, entries });
      assert.sameMembers([...result.reopened], [attached, stillPicked]);
      const after = yield* notes.get(attached);
      assert.deepStrictEqual(
        [after.status, after.picked, after.built, after.history.at(-1)?.event],
        ["open", null, null, "reopened"],
      );
      assert.strictEqual((yield* notes.get(merged)).status, "closed");
      const refused = yield* Effect.flip(apply({ notesDirectory, entries }));
      assert.include(refused.message, "already repaired");

      // An edit made since the repair is newer than anything undo holds.
      const edited = `${yield* read(stillPicked)}\nA later line\n`;
      yield* fs.writeFileString(path.join(notesDirectory, `${stillPicked}.md`), edited);
      const undone = yield* undo({ notesDirectory });
      assert.deepStrictEqual(undone, { restored: [attached], kept: [stillPicked] });
      assert.strictEqual(yield* read(attached), original[0]);
      assert.strictEqual(yield* read(stillPicked), edited);
    }),
  );
});
