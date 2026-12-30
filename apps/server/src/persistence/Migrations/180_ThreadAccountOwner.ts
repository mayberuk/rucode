import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** What each chat came from, for the check that keeps personal chats off company accounts. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS thread_owner_facts (thread_id TEXT PRIMARY KEY, facts_json TEXT NOT NULL)`;
  yield* sql`
    CREATE TABLE IF NOT EXISTS thread_owner_causes (
      thread_id TEXT NOT NULL,
      cause_thread_id TEXT NOT NULL,
      PRIMARY KEY (thread_id, cause_thread_id)
    )
  `;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN last_edited_from_json TEXT`;
});
