import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as CliError from "effect/cli/CliError";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const migrationRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ migration_id: number; name: string; created_at: string }>`
    SELECT migration_id, name, created_at FROM effect_sql_migrations ORDER BY migration_id
  `;
});

it.effect("copies every table, index and migration row without rerunning migrations", () =>
  Effect.gen(function* () {
    const readSchema = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const objects = yield* sql`
        SELECT type, name, tbl_name, sql FROM sqlite_schema
        WHERE type IN ('table', 'index') ORDER BY type, name
      `;
      const migrations = yield* migrationRows;
      return { objects, migrations };
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));

    const first = yield* readSchema;
    const second = yield* readSchema;
    assert.strictEqual(SqlitePersistence.lastSetup.migrated, false);
    assert.deepStrictEqual(
      first.migrations.map(({ migration_id, name }) => [migration_id, name] as const),
      migrationManifest,
    );
    assert.deepStrictEqual(second, first);
  }),
);

it.effect("applies connection pragmas when opening a copy", () =>
  Effect.gen(function* () {
    yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerMemory));
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      assert.strictEqual(SqlitePersistence.lastSetup.migrated, false);
      assert.deepStrictEqual(yield* sql`PRAGMA busy_timeout`, [{ timeout: 5000 }]);
      assert.deepStrictEqual(yield* sql`PRAGMA foreign_keys`, [{ foreign_keys: 1 }]);
      assert.deepStrictEqual(yield* sql`PRAGMA synchronous`, [{ synchronous: 1 }]);
      assert.deepStrictEqual(yield* sql`PRAGMA auto_vacuum`, [{ auto_vacuum: 2 }]);
      assert.deepStrictEqual(yield* sql`PRAGMA journal_mode`, [{ journal_mode: "memory" }]);
      assert.deepStrictEqual(yield* sql`PRAGMA checkpoint_fullfsync`, [
        { checkpoint_fullfsync: 1 },
      ]);
      assert.deepStrictEqual(yield* sql`PRAGMA journal_size_limit`, [
        { journal_size_limit: 134217728 },
      ]);
      assert.deepStrictEqual(yield* sql`PRAGMA temp_store`, [{ temp_store: 2 }]);
    }).pipe(Effect.provide(SqlitePersistence.layerMemory));
  }),
);

it.effect("keeps writes out of the snapshot taken from the first database", () =>
  Effect.gen(function* () {
    vi.resetModules();
    const { layerMemory } = yield* Effect.promise(() => import("./Sqlite.ts"));
    const readEvents = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql`SELECT event_id FROM orchestration_v2_events ORDER BY event_id`;
    });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO orchestration_v2_events (event_id, thread_id, event_type, occurred_at, payload_json)
        VALUES ('local-event', 'thread-1', 'test-event', '2026-01-01T00:00:00Z', '{}')
      `;
      assert.deepStrictEqual(yield* readEvents, [{ event_id: "local-event" }]);
    }).pipe(Effect.provide(layerMemory));
    assert.deepStrictEqual(yield* readEvents.pipe(Effect.provide(layerMemory)), []);
  }),
);

it.effect.each([
  { stage: "migration", query: "CREATE TABLE orchestration_v2_events (" },
  { stage: "post-migration setup", query: "PRAGMA temp_store = MEMORY;" },
])("starts from scratch after $stage fails on the first build", ({ stage, query }) =>
  Effect.gen(function* () {
    vi.resetModules();
    const { layerMemory, lastSetup } = yield* Effect.promise(() => import("./Sqlite.ts"));
    const prepare = NodeSqlite.DatabaseSync.prototype.prepare;
    const failureMessage = `test failure during ${stage}`;
    let fail = true;
    let initialMigrationRuns = 0;
    using _prepare = vi
      .spyOn(NodeSqlite.DatabaseSync.prototype, "prepare")
      .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql) {
        if (sql.trimStart().startsWith("CREATE TABLE IF NOT EXISTS orchestration_events (")) {
          initialMigrationRuns++;
        }
        if (fail && sql.trimStart().startsWith(query)) {
          fail = false;
          throw new Error(failureMessage);
        }
        return prepare.call(this, sql);
      });

    const first = yield* Effect.void.pipe(Effect.provide(layerMemory), Effect.exit);
    assert.isTrue(Exit.isFailure(first));
    if (Exit.isFailure(first)) {
      assert.include(Cause.pretty(first.cause), failureMessage);
    }
    assert.strictEqual(initialMigrationRuns, 1);

    const rows = yield* migrationRows.pipe(Effect.provide(layerMemory));
    assert.deepStrictEqual(
      rows.map(({ migration_id, name }) => [migration_id, name] as const),
      migrationManifest,
    );
    assert.strictEqual(lastSetup.migrated, true);
    assert.strictEqual(initialMigrationRuns, 2);
  }),
);

const makeRecordingSqliteClientLayer = () => {
  const opened: Array<NodeSqliteClient.SqliteClientConfig> = [];
  const layer = Layer.succeed(SqlitePersistence.SqliteClientLayer, (config) => {
    opened.push(config);
    return NodeSqliteClient.layer(config);
  });
  return { opened, layer };
};

it.effect(
  "starts each memory database at the migration head without the previous user's writes",
  () =>
    Effect.gen(function* () {
      const inFreshDatabase = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const head = yield* sql<{
          readonly id: number;
        }>`SELECT MAX(migration_id) AS id FROM effect_sql_migrations`;
        assert.equal(head[0]?.id, BUILD_MIGRATION_HEAD);
        const settings = yield* sql<{ readonly foreign_keys: number }>`PRAGMA foreign_keys`;
        assert.equal(settings[0]?.foreign_keys, 1);

        // A reused connection or an image captured at teardown would fail the next CREATE.
        yield* sql`CREATE TABLE private_to_this_scope (id INTEGER PRIMARY KEY)`;
        yield* sql`PRAGMA foreign_keys = OFF`;
      }).pipe(Effect.provide(SqlitePersistence.layerMemory));

      yield* inFreshDatabase;
      yield* inFreshDatabase;
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("upgrades an existing database on a read-write worker connection", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-upgrade-" });
    const dbPath = path.join(tempDir, "state.sqlite");
    const recorded = makeRecordingSqliteClientLayer();

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* runMigrations({ toMigrationInclusive: 81 });
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        rows.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
      assert.deepStrictEqual(
        yield* sql`
          SELECT name FROM sqlite_schema WHERE type = 'index' AND name IN (
            'orchestration_v2_projection_nodes_parent_idx',
            'orchestration_v2_projection_nodes_provider_turn_idx',
            'orchestration_v2_projection_turn_items_provider_turn_idx'
          )
        `,
        [],
      );
    }).pipe(
      Effect.provide(
        SqlitePersistence.layerFromPath(dbPath).pipe(
          Layer.provide(Layer.merge(NodeServices.layer, recorded.layer)),
        ),
      ),
    );
    expect(recorded.opened).toContainEqual(
      expect.objectContaining({
        filename: dbPath,
        readerWorker: true,
        writerWorker: true,
      }),
    );
    expect(
      recorded.opened.some(
        (config) => config.filename === dbPath && config.writerWorker === true && !config.readonly,
      ),
    ).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

const ownT3Home = Effect.fn(function* () {
  const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
  // An empty home, so no boot service installed on this machine is read.
  const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  yield* ServerOwnership.acquireServerOwnership(serverRuntimeStatePath).pipe(
    Effect.provide(ProcessRunner.layer),
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(HostProcess.Environment, {}),
  );
});

const migrateTo = (toMigrationInclusive?: number) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* runMigrations({ toMigrationInclusive }).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename: dbPath })),
    );
  });

const latestRecordedMigrationId = Effect.gen(function* () {
  const { dbPath } = yield* ServerConfig.ServerConfig;
  const rows = yield* Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly id: number }>`
      SELECT MAX(migration_id) AS id FROM effect_sql_migrations
    `;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  return rows[0]?.id;
});

const layerT3Home = ServerConfig.layerTest(process.cwd(), { prefix: "t3-sqlite-cli-" });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("layerCliConfig", (it) => {
  it.effect("does not migrate a RuCode home a running server owns", () =>
    Effect.gen(function* () {
      const recorded = BUILD_MIGRATION_HEAD - 1;
      yield* migrateTo(recorded);
      yield* ownT3Home();

      const opened = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.result,
      );

      assert.equal(yield* latestRecordedMigrationId, recorded);
      assert.equal(opened._tag, "Failure");
      if (opened._tag === "Failure") {
        assert.instanceOf(opened.failure, SqlitePersistence.ServerOwnsDatabaseError);
        assert.equal(CliError.getUserMessage(opened.failure), opened.failure.message);
      }
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );

  it.effect("does not repair a forked RuCode home a running server owns", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      yield* migrateTo(133);
      const forkRows = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql<{ readonly migration_id: number; readonly name: string }>`
          SELECT migration_id, name FROM effect_sql_migrations
          WHERE name IN ('SlackLocalCopy', 'Coordinator', 'CoordinatorCallInlineWorkOutput')
          ORDER BY migration_id
        `;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (134, 'SlackLocalCopy'), (135, 'Coordinator'),
            (136, 'CoordinatorCallInlineWorkOutput')
        `;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      yield* ownT3Home();

      const opened = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.result,
      );

      assert.equal(opened._tag, "Failure");
      if (opened._tag === "Failure") {
        assert.instanceOf(opened.failure, SqlitePersistence.ServerOwnsDatabaseError);
      }
      assert.deepStrictEqual(yield* forkRows, [
        { migration_id: 134, name: "SlackLocalCopy" },
        { migration_id: 135, name: "Coordinator" },
        { migration_id: 136, name: "CoordinatorCallInlineWorkOutput" },
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );

  it.effect("rejects a newer schema before changing the journal mode or clearing statistics", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* migrateTo();
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureLayout')`;
        yield* sql`ANALYZE`;
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

      const before = yield* fs.readFile(dbPath);
      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig),
        Effect.flip,
      );
      assert.include(failure.message, "FutureLayout");
      assert.deepEqual(yield* fs.readFile(dbPath), before);
    }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect("refuses a migration committed only in the WAL without checkpointing it", () =>
    Effect.gen(function* () {
      const { dbPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      yield* migrateTo();
      // Save a crash snapshot before closing the last connection checkpoints the WAL.
      const { main, wal } = yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`PRAGMA journal_mode = WAL`;
        const main = yield* fs.readFile(dbPath);
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (${BUILD_MIGRATION_HEAD + 1}, 'FutureInWal')`;
        return { main, wal: yield* fs.readFile(`${dbPath}-wal`) };
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
      yield* fs.writeFile(dbPath, main);
      yield* fs.writeFile(`${dbPath}-wal`, wal);

      const recorded = makeRecordingSqliteClientLayer();
      const failure = yield* Effect.void.pipe(
        Effect.provide(SqlitePersistence.layerCliConfig.pipe(Layer.provide(recorded.layer))),
        Effect.flip,
      );
      assert.include(failure.message, "FutureInWal");
      expect(recorded.opened).toContainEqual(
        expect.objectContaining({ filename: dbPath, readonly: true }),
      );
      expect(recorded.opened.some((config) => !config.readonly)).toBe(false);
      assert.deepEqual(yield* fs.readFile(dbPath), main);
      assert.deepEqual(yield* fs.readFile(`${dbPath}-wal`), wal);
    }).pipe(Effect.provide(layerT3Home)),
  );

  it.effect("opens a current RuCode home while a running server owns it", () =>
    Effect.gen(function* () {
      yield* migrateTo();
      yield* ownT3Home();

      yield* Effect.void.pipe(Effect.provide(SqlitePersistence.layerCliConfig));
    }).pipe(Effect.scoped, Effect.provide(layerT3Home)),
  );
});
