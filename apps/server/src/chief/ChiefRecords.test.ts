import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ChiefDone } from "@t3tools/contracts/chief";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ChiefRecords from "./ChiefRecords.ts";
import * as Services from "./services.ts";

const schema = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name`;
  const migrations =
    yield* sql`SELECT migration_id FROM effect_sql_migrations ORDER BY migration_id`;
  return { tables, migrations };
});

it.effect("lists the 100 soonest Chief reminders in due order", () =>
  Effect.gen(function* () {
    const { comingUp } = yield* Services.ChiefRecords;
    const times = Array.from({ length: 101 }, (_, i) =>
      DateTime.formatIso(DateTime.makeUnsafe((i + 1) * 1000)),
    );
    for (const at of times.toReversed()) {
      yield* comingUp.remind({ at, title: "Check alerts", workspaceId: null });
    }
    expect((yield* comingUp.list).map((entry) => entry.at)).toEqual(times.slice(0, 100));
  }).pipe(
    Effect.provide(
      ChiefRecords.layer.pipe(
        Layer.provide(CoordinatorStore.layer),
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
  ),
);

it.effect("keeps Chief's records and their reversals across restarts in the existing tables", () =>
  Effect.gen(function* () {
    const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const path = (yield* Path.Path).join(dir, "records.sqlite");
    const database = SqlitePersistence.layerFromPath(path);
    const records = ChiefRecords.layer.pipe(
      Layer.provide(CoordinatorStore.layer),
      Layer.provideMerge(database),
    );
    const before = yield* schema.pipe(Effect.provide(database));
    const done: ChiefDone = {
      id: "change",
      at: "2026-11-01T00:00:00.000Z",
      title: "Notifications",
      why: "Fewer interruptions",
      from: "all",
      to: "questions",
      environmentId: EnvironmentId.make("desk"),
      undo: "available",
    };
    const { memory, reminder } = yield* Effect.gen(function* () {
      const service = yield* Services.ChiefRecords;
      yield* service.done.append(done);
      const memory = yield* service.memories.put({ text: "Keep alerts brief", workspaceId: null });
      const reminder = yield* service.comingUp.remind({
        at: "2026-11-02T10:00:00.000Z",
        title: "Check alerts",
        workspaceId: null,
      });
      expect(memory).toEqual({
        id: expect.stringMatching(/.+/),
        text: "Keep alerts brief",
        workspaceId: null,
        always: false,
        at: "1970-01-01T00:00:00.000Z",
      });
      expect(reminder).toEqual({
        id: expect.stringMatching(/.+/),
        at: "2026-11-02T10:00:00.000Z",
        title: "Check alerts",
        kind: "reminder",
        workspaceId: null,
        cardId: null,
      });
      return { memory, reminder };
    }).pipe(Effect.provide(records));

    yield* Effect.gen(function* () {
      const service = yield* Services.ChiefRecords;
      const sql = yield* SqlClient.SqlClient;
      expect(
        yield* sql`
        SELECT kind FROM coordinator_records WHERE kind LIKE 'chief-%' ORDER BY kind
      `,
      ).toEqual([{ kind: "chief-coming-up" }, { kind: "chief-done" }, { kind: "chief-memory" }]);
      expect(yield* service.done.list).toEqual([done]);
      expect(yield* service.memories.list).toEqual([memory]);
      expect(yield* service.comingUp.list).toEqual([reminder]);
      yield* service.done.undo(done.id);
      yield* service.memories.forget(memory.id);
      const card = { ...reminder, id: "card", kind: "question" as const, cardId: "card" };
      yield* service.comingUp.put(card);
      expect(yield* service.comingUp.finish([reminder.id, "card", "gone"])).toEqual([reminder]);
      expect(yield* service.comingUp.list).toEqual([card]);
      yield* service.comingUp.remove("card");
    }).pipe(Effect.provide(records));

    yield* Effect.gen(function* () {
      const service = yield* Services.ChiefRecords;
      expect(yield* service.done.list).toEqual([{ ...done, undo: "done" }]);
      expect(yield* service.memories.list).toEqual([]);
      expect(yield* service.comingUp.list).toEqual([]);
      for (const id of [done.id, "missing"]) {
        expect(yield* Effect.flip(service.done.undo(id))).toMatchObject({
          _tag: "ChiefError",
          reason: "cannot-undo",
          detail: "Undo is unavailable.",
        });
      }
      expect(yield* schema).toEqual(before);
    }).pipe(Effect.provide(records));
  }).pipe(Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer))),
);
