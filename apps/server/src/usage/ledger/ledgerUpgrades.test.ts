import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  applyLedgerUpgrades,
  readFormatVersion,
  USAGE_LEDGER_FORMAT_VERSION,
  USAGE_LEDGER_UPGRADES,
  type UsageLedgerUpgrade,
} from "./ledgerUpgrades.ts";

const memory = NodeSqliteClient.layer({ filename: ":memory:" });

const schemaObjects = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql<{ readonly type: string; readonly name: string }>`
      SELECT type, name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name
    `,
    (rows) => rows.map((row) => `${row.type}:${row.name}`),
  );

const VERSION_1_OBJECTS = [
  "index:limit_samples_window",
  "index:usage_records_account_at",
  "index:usage_records_at",
  "index:usage_records_initiative_at",
  "index:usage_records_session",
  "index:usage_records_thread_at",
  "table:account_aliases",
  "table:ingest_cursors",
  "table:instance_bindings",
  "table:limit_samples",
  "table:meta",
  "table:usage_records",
  "table:usage_sessions",
];

it.effect("a new database reaches format version 1 with every ledger table and index", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    assert.deepStrictEqual(yield* applyLedgerUpgrades(sql), { before: 0, after: 1 });
    assert.strictEqual(yield* readFormatVersion(sql), 1);
    assert.deepStrictEqual(yield* schemaObjects(sql), VERSION_1_OBJECTS);
    assert.deepStrictEqual(yield* applyLedgerUpgrades(sql), { before: 1, after: 1 });
    assert.deepStrictEqual(yield* schemaObjects(sql), VERSION_1_OBJECTS);
  }).pipe(Effect.provide(memory)),
);

it.effect("indexes the record columns the grouped queries filter on", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* applyLedgerUpgrades(sql);
    const columns = (index: string) =>
      Effect.map(
        sql<{ readonly name: string }>`SELECT name FROM pragma_index_info(${index}) ORDER BY seqno`,
        (rows) => rows.map((row) => row.name),
      );
    assert.deepStrictEqual(yield* columns("usage_records_at"), ["at"]);
    assert.deepStrictEqual(yield* columns("usage_records_account_at"), ["account_key", "at"]);
    assert.deepStrictEqual(yield* columns("usage_records_thread_at"), ["thread_id", "at"]);
    assert.deepStrictEqual(yield* columns("usage_records_initiative_at"), ["initiative", "at"]);
    assert.deepStrictEqual(yield* columns("usage_records_session"), ["session_id"]);
    assert.deepStrictEqual(yield* columns("limit_samples_window"), [
      "account_key",
      "window_id",
      "observed_at",
    ]);
    const keys = yield* sql<{ readonly name: string }>`
      SELECT name FROM pragma_table_info('usage_records') WHERE pk > 0 ORDER BY pk
    `;
    assert.deepStrictEqual(
      keys.map((row) => row.name),
      ["provider", "request_id"],
    );
  }).pipe(Effect.provide(memory)),
);

it.effect("records carry nullable per-category cost columns", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* applyLedgerUpgrades(sql);
    const columns = yield* sql<{
      readonly name: string;
      readonly type: string;
      readonly notnull: number;
    }>`
      SELECT name, type, "notnull" FROM pragma_table_info('usage_records')
      WHERE name IN ('cost_input_usd', 'cost_cache_read_usd', 'cost_cache_write_usd', 'cost_output_usd')
      ORDER BY name
    `;
    assert.deepStrictEqual(columns, [
      { name: "cost_cache_read_usd", type: "REAL", notnull: 0 },
      { name: "cost_cache_write_usd", type: "REAL", notnull: 0 },
      { name: "cost_input_usd", type: "REAL", notnull: 0 },
      { name: "cost_output_usd", type: "REAL", notnull: 0 },
    ]);
  }).pipe(Effect.provide(memory)),
);

it.effect("leaves a database stamped with a newer format untouched", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;
    yield* sql`INSERT INTO meta VALUES ('format_version', '2')`;
    assert.deepStrictEqual(yield* applyLedgerUpgrades(sql), { before: 2, after: 2 });
    assert.deepStrictEqual(yield* schemaObjects(sql), ["table:meta"]);
  }).pipe(Effect.provide(memory)),
);

it.effect("leaves a database with an unreadable stamp untouched", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;
    yield* sql`INSERT INTO meta VALUES ('format_version', 'later')`;
    const result = yield* applyLedgerUpgrades(sql);
    assert.isNaN(result.before);
    assert.deepStrictEqual(yield* schemaObjects(sql), ["table:meta"]);
  }).pipe(Effect.provide(memory)),
);

it.effect("rolls back every step and the stamp when a later step fails", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const failing: ReadonlyArray<UsageLedgerUpgrade> = [
      ...USAGE_LEDGER_UPGRADES,
      { version: 2, apply: (client) => client`CREATE TABLE usage_records (x)` },
    ];
    const failure = yield* Effect.flip(applyLedgerUpgrades(sql, failing));
    assert.strictEqual(failure._tag, "SqlError");
    assert.strictEqual(yield* readFormatVersion(sql), 0);
    assert.deepStrictEqual(yield* schemaObjects(sql), []);
  }).pipe(Effect.provide(memory)),
);

it("numbers its steps from 1 without gaps up to the format version", () => {
  assert.deepStrictEqual(
    USAGE_LEDGER_UPGRADES.map((step) => step.version),
    Array.from({ length: USAGE_LEDGER_FORMAT_VERSION }, (_, index) => index + 1),
  );
});
