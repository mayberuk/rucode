import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

/** Raise only by appending a step to `USAGE_LEDGER_UPGRADES`; never edit a released step. */
export const USAGE_LEDGER_FORMAT_VERSION = 1;

export interface UsageLedgerUpgrade {
  readonly version: number;
  readonly apply: (sql: SqlClient.SqlClient) => Effect.Effect<void, SqlError.SqlError>;
}

export const USAGE_LEDGER_UPGRADES: ReadonlyArray<UsageLedgerUpgrade> = [
  {
    version: 1,
    apply: Effect.fn("UsageLedger.upgradeToVersion1")(function* (sql: SqlClient.SqlClient) {
      yield* sql`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;
      yield* sql`
          CREATE TABLE usage_records (
            provider TEXT NOT NULL,
            request_id TEXT NOT NULL,
            at INTEGER NOT NULL,
            model TEXT NOT NULL,
            rate_model TEXT,
            speed TEXT NOT NULL,
            session_id TEXT,
            account_key TEXT,
            provider_account_hash TEXT,
            provider_instance_id TEXT,
            environment_id TEXT NOT NULL,
            origin TEXT NOT NULL,
            source TEXT NOT NULL,
            project_id TEXT,
            thread_id TEXT,
            initiative TEXT,
            folder TEXT,
            input_tokens INTEGER NOT NULL,
            cache_write_5m_tokens INTEGER NOT NULL,
            cache_write_1h_tokens INTEGER NOT NULL,
            cache_read_tokens INTEGER NOT NULL,
            output_tokens INTEGER NOT NULL,
            reasoning_tokens INTEGER NOT NULL,
            cost_usd REAL NOT NULL,
            cost_source TEXT NOT NULL,
            cost_input_usd REAL,
            cost_cache_read_usd REAL,
            cost_cache_write_usd REAL,
            cost_output_usd REAL,
            model_calls INTEGER,
            PRIMARY KEY (provider, request_id)
          )
        `;
      yield* sql`CREATE INDEX usage_records_at ON usage_records (at)`;
      yield* sql`CREATE INDEX usage_records_account_at ON usage_records (account_key, at)`;
      yield* sql`CREATE INDEX usage_records_thread_at ON usage_records (thread_id, at)`;
      yield* sql`CREATE INDEX usage_records_initiative_at ON usage_records (initiative, at)`;
      yield* sql`CREATE INDEX usage_records_session ON usage_records (session_id)`;
      yield* sql`
          CREATE TABLE usage_sessions (
            provider TEXT NOT NULL,
            session_id TEXT NOT NULL,
            thread_id TEXT,
            first_at INTEGER NOT NULL,
            last_at INTEGER NOT NULL,
            latest_context_tokens INTEGER,
            compactions INTEGER NOT NULL,
            PRIMARY KEY (provider, session_id)
          )
        `;
      yield* sql`
          CREATE TABLE ingest_cursors (
            file_id TEXT PRIMARY KEY,
            path TEXT NOT NULL,
            resume_offset INTEGER NOT NULL,
            guard_length INTEGER NOT NULL,
            guard_hash INTEGER NOT NULL,
            parser_state TEXT,
            mtime_ms INTEGER NOT NULL
          )
        `;
      yield* sql`
          CREATE TABLE account_aliases (
            provider TEXT NOT NULL,
            provider_account_hash TEXT NOT NULL,
            account_key TEXT NOT NULL,
            learned_at INTEGER NOT NULL,
            PRIMARY KEY (provider, provider_account_hash)
          )
        `;
      yield* sql`
          CREATE TABLE instance_bindings (
            provider_instance_id TEXT NOT NULL,
            account_key TEXT NOT NULL,
            bound_from INTEGER NOT NULL,
            bound_until INTEGER,
            PRIMARY KEY (provider_instance_id, bound_from)
          )
        `;
      yield* sql`
          CREATE TABLE limit_samples (
            account_key TEXT NOT NULL,
            window_id TEXT NOT NULL,
            observed_at INTEGER NOT NULL,
            used_percent REAL NOT NULL,
            resets_at INTEGER,
            environment_id TEXT NOT NULL
          )
        `;
      yield* sql`
          CREATE UNIQUE INDEX limit_samples_window
          ON limit_samples (account_key, window_id, observed_at)
        `;
    }),
  },
];

/** 0 for a database without the ledger's meta table; NaN when the stamp is not a number. */
export const readFormatVersion = Effect.fn("UsageLedger.readFormatVersion")(function* (
  sql: SqlClient.SqlClient,
) {
  const tables = yield* sql<{
    readonly name: string;
  }>`SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'meta'`;
  if (tables.length === 0) return 0;
  const rows = yield* sql<{
    readonly value: string;
  }>`SELECT value FROM meta WHERE key = 'format_version'`;
  const value = rows[0]?.value;
  return value === undefined ? 0 : Number(value);
});

/**
 * Applies every step above the file's version in one transaction. A file stamped newer than
 * `steps` knows, or with an unreadable stamp, is left untouched; `before` then reports it.
 */
export const applyLedgerUpgrades = Effect.fn("UsageLedger.applyUpgrades")(function* (
  sql: SqlClient.SqlClient,
  steps: ReadonlyArray<UsageLedgerUpgrade> = USAGE_LEDGER_UPGRADES,
) {
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const before = yield* readFormatVersion(sql);
      const latest = steps.at(-1)?.version ?? 0;
      if (!Number.isInteger(before) || before >= latest) return { before, after: before };
      for (const step of steps) {
        if (step.version <= before) continue;
        yield* step.apply(sql);
        yield* sql`
          INSERT INTO meta (key, value) VALUES ('format_version', ${String(step.version)})
          ON CONFLICT (key) DO UPDATE SET value = excluded.value
        `;
      }
      return { before, after: latest };
    }),
  );
});
