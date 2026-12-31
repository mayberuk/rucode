import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE scheduled_tasks ADD COLUMN check_mode TEXT
      CHECK (check_mode IN ('compare', 'decide'))
  `;
  yield* sql`
    CREATE TABLE scheduled_task_checks (
      message_id TEXT PRIMARY KEY NOT NULL,
      task_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('compare', 'decide')),
      status TEXT NOT NULL CHECK (status IN ('ok', 'broken')),
      error TEXT,
      items_json TEXT,
      wake_keys_json TEXT NOT NULL,
      delivered_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX scheduled_task_checks_recent_deliveries
      ON scheduled_task_checks(task_id, mode, delivered_at)
      WHERE delivered_at IS NOT NULL
  `;
});
