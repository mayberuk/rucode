import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Messages waiting for their time, or held until a person acts. A sent or cancelled one has no row. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS send_later_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      send_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      message_json TEXT NOT NULL,
      hold_reason TEXT,
      hold_detail TEXT,
      attempt INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS send_later_messages_thread
    ON send_later_messages (thread_id, send_at)
  `;
});
