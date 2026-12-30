import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Starts an agent asked for on an account only a person may choose, until the person answers. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS account_asks (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      account_key TEXT NOT NULL,
      request_key TEXT NOT NULL,
      request_json TEXT NOT NULL,
      words TEXT NOT NULL,
      limit_usd REAL,
      state TEXT NOT NULL,
      reason TEXT,
      created_at TEXT NOT NULL
    )
  `;
});
