import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Drops every stored owner not proven work, since counting could record one before the sign-in was
 * checked. Only chats first run after the check arrived are judged again by that run: one that ran
 * before it stays personal.
 */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS thread_owner_unjudged (thread_id TEXT PRIMARY KEY)`;
  const unproven = sql`
    json_extract(facts_json, '$.unknown')
    OR EXISTS (SELECT 1 FROM json_each(facts_json, '$.roots') WHERE value = 'personal')
  `;
  yield* sql`
    INSERT OR IGNORE INTO thread_owner_unjudged (thread_id)
    SELECT thread_id FROM thread_owner_facts
    WHERE (${unproven}) AND (
      SELECT MIN(datetime(json_extract(run.payload_json, '$.createdAt')))
      FROM orchestration_v2_projection_provider_threads AS run
      WHERE run.thread_id = thread_owner_facts.thread_id
        AND json_extract(run.payload_json, '$.nativeThreadRef') IS NOT NULL
    ) >= (SELECT datetime(created_at) FROM effect_sql_migrations WHERE migration_id = 180 AND name = 'ThreadAccountOwner')
  `;
  yield* sql`DELETE FROM thread_owner_facts WHERE ${unproven}`;
});
