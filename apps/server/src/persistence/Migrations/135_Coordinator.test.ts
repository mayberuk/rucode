import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const COORDINATOR_TABLES = {
  coordinator_kv: ["key", "value_json", "updated_at"],
  coordinator_links: [
    "thread_id",
    "overseer_thread_id",
    "reason",
    "created_at",
    "created_by",
    "released_at",
    "workdir",
  ],
  coordinator_facts: [
    "thread_id",
    "fact_key",
    "value_json",
    "source",
    "observed_at",
    "budget_seconds",
  ],
  coordinator_stage_segments: [
    "id",
    "thread_id",
    "kind",
    "stage",
    "step",
    "source",
    "started_at",
    "ended_at",
  ],
  coordinator_dispatch_runs: [
    "run",
    "wave",
    "pid",
    "role",
    "dir",
    "part",
    "initiative",
    "state",
    "opened_at",
    "last_row_at",
    "every_s",
    "outcome",
    "view_json",
  ],
  coordinator_phase_durations: ["part", "phase", "seconds", "settled_at"],
  coordinator_records: [
    "kind",
    "id",
    "status",
    "thread_id",
    "created_at",
    "updated_at",
    "body_json",
  ],
} as const;

const COORDINATOR_INDEXES = {
  coordinator_stage_segments: ["thread_id", "started_at"],
  coordinator_phase_durations: ["part", "settled_at"],
  coordinator_records: ["kind", "status", "created_at"],
} as const;

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("135_Coordinator", (it) => {
  it.effect("adds the coordinator tables and indexes, records the migration once", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 134 });

      const coordinatorTables = () => sql<{ name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name LIKE 'coordinator\\_%' ESCAPE '\\'
        ORDER BY name
      `;
      assert.deepEqual(yield* coordinatorTables(), []);

      assert.deepEqual(
        (yield* runMigrations({ toMigrationInclusive: 135 })).map(([id, name]) => `${id}_${name}`),
        ["135_Coordinator"],
      );

      assert.deepEqual(
        (yield* coordinatorTables()).map((row) => row.name),
        Object.keys(COORDINATOR_TABLES).toSorted(),
      );
      for (const [table, columns] of Object.entries(COORDINATOR_TABLES)) {
        const info = yield* sql<{ name: string }>`
          SELECT name FROM pragma_table_info(${table}) ORDER BY cid
        `;
        assert.deepEqual(
          info.map((row) => row.name),
          [...columns],
          table,
        );
      }
      for (const [table, columns] of Object.entries(COORDINATOR_INDEXES)) {
        const indexes = yield* sql<{ name: string }>`
          SELECT name FROM pragma_index_list(${table}) WHERE origin = 'c' AND partial = 0
        `;
        assert.strictEqual(indexes.length, 1, table);
        const indexed = yield* sql<{ name: string }>`
          SELECT name FROM pragma_index_info(${indexes[0]!.name}) ORDER BY seqno
        `;
        assert.deepEqual(
          indexed.map((row) => row.name),
          [...columns],
          table,
        );
      }

      const partial = yield* sql<{ name: string; table: string }>`
        SELECT il.name AS name, m.tbl_name AS "table"
        FROM sqlite_master m, pragma_index_list(m.tbl_name) il
        WHERE m.type = 'index' AND m.name = il.name AND il.partial = 1
          AND m.tbl_name LIKE 'coordinator\\_%' ESCAPE '\\'
      `;
      assert.deepEqual(partial, [
        { name: "coordinator_stage_segments_open", table: "coordinator_stage_segments" },
      ]);
      const plan = yield* sql<{ detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT id FROM coordinator_stage_segments WHERE ended_at IS NULL ORDER BY started_at, id
      `;
      assert.isTrue(
        plan.some((row) => row.detail.includes("coordinator_stage_segments_open")),
        plan.map((row) => row.detail).join("; "),
      );

      assert.deepEqual(yield* runMigrations({ toMigrationInclusive: 135 }), []);
      const recorded = yield* sql<{ name: string }>`
        SELECT name FROM effect_sql_migrations WHERE migration_id = 135
      `;
      assert.deepEqual(recorded, [{ name: "Coordinator" }]);
    }),
  );

  it.effect("keys facts, dispatch runs and records on their composite keys", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();

      yield* sql`
        INSERT INTO coordinator_facts (thread_id, fact_key, value_json, source, observed_at)
        VALUES ('t1', 'stage', '{}', 'dispatch-feed', '2026-12-13T00:00:00.000Z')
      `;
      const duplicateFact = yield* Effect.flip(
        sql`
          INSERT INTO coordinator_facts (thread_id, fact_key, value_json, source, observed_at)
          VALUES ('t1', 'stage', '{}', 'dispatch-feed', '2026-12-13T00:00:01.000Z')
        `,
      );
      assert.strictEqual(duplicateFact._tag, "SqlError");

      yield* sql`
        INSERT INTO coordinator_records (kind, id, created_at, updated_at, body_json)
        VALUES ('call', 'call_1', '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z', '{}')
      `;
      yield* sql`
        INSERT INTO coordinator_records (kind, id, created_at, updated_at, body_json)
        VALUES ('watch', 'call_1', '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z', '{}')
      `;
      const duplicateRecord = yield* Effect.flip(
        sql`
          INSERT INTO coordinator_records (kind, id, created_at, updated_at, body_json)
          VALUES ('call', 'call_1', '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z', '{}')
        `,
      );
      assert.strictEqual(duplicateRecord._tag, "SqlError");
    }),
  );
});
