import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS coordinator_kv (
      key TEXT NOT NULL PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS coordinator_links (
      thread_id TEXT NOT NULL PRIMARY KEY,
      overseer_thread_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL,
      released_at TEXT,
      workdir TEXT
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS coordinator_facts (
      thread_id TEXT NOT NULL,
      fact_key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      source TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      budget_seconds REAL,
      PRIMARY KEY (thread_id, fact_key)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS coordinator_stage_segments (
      id INTEGER PRIMARY KEY,
      thread_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      stage TEXT,
      step TEXT,
      source TEXT NOT NULL,
      started_at TEXT NOT NULL,
      ended_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS coordinator_stage_segments_thread_time
    ON coordinator_stage_segments (thread_id, started_at)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS coordinator_stage_segments_open
    ON coordinator_stage_segments (thread_id) WHERE ended_at IS NULL
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS coordinator_dispatch_runs (
      run TEXT NOT NULL,
      wave INTEGER NOT NULL,
      pid INTEGER NOT NULL,
      role TEXT NOT NULL,
      dir TEXT NOT NULL,
      part TEXT NOT NULL,
      initiative TEXT,
      state TEXT NOT NULL,
      opened_at TEXT NOT NULL,
      last_row_at TEXT NOT NULL,
      every_s REAL NOT NULL,
      outcome TEXT,
      view_json TEXT NOT NULL,
      PRIMARY KEY (run, wave, pid)
    ) WITHOUT ROWID
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS coordinator_phase_durations (
      part TEXT NOT NULL,
      phase TEXT NOT NULL,
      seconds REAL NOT NULL,
      settled_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS coordinator_phase_durations_part_time
    ON coordinator_phase_durations (part, settled_at)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS coordinator_records (
      kind TEXT NOT NULL,
      id TEXT NOT NULL,
      status TEXT,
      thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      body_json TEXT NOT NULL,
      PRIMARY KEY (kind, id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS coordinator_records_kind_status_time
    ON coordinator_records (kind, status, created_at)
  `;
});
