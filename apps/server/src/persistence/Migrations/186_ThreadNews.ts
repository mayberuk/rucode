import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS thread_news (
    id INTEGER PRIMARY KEY,
    thread_id TEXT NOT NULL,
    source TEXT NOT NULL,
    subject TEXT NOT NULL,
    happening_key TEXT NOT NULL,
    sentence TEXT NOT NULL,
    link TEXT NOT NULL,
    happened_at TEXT NOT NULL,
    detail_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('waiting','sent','told','dropped')),
    command_id TEXT,
    message_id TEXT,
    tries INTEGER NOT NULL DEFAULT 0,
    next_try INTEGER NOT NULL DEFAULT 0,
    uncertain INTEGER NOT NULL DEFAULT 0,
    finished_at INTEGER,
    UNIQUE(thread_id, subject, happening_key)
  )`;
  yield* sql`CREATE INDEX IF NOT EXISTS thread_news_open ON thread_news(thread_id, next_try)
    WHERE state IN ('waiting','sent')`;
  yield* sql`CREATE INDEX IF NOT EXISTS thread_news_expiry ON thread_news(finished_at)
    WHERE finished_at IS NOT NULL`;
});
