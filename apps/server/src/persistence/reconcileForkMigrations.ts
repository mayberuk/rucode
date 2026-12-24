import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { FIRST_V2_MIGRATION_ID, migrationManifest } from "./Migrations.ts";

type MigrationRow = { readonly id: number; readonly name: string };

/** Ledger rows earlier fork builds recorded, in id order. Each build recorded every row up to its
 * last, so only a leading run of this list is a shape a fork build could have written. */
export const FORK_LEDGER_ROWS: ReadonlyArray<MigrationRow> = [
  { id: 134, name: "SlackLocalCopy" },
  { id: 135, name: "Coordinator" },
  { id: 136, name: "CoordinatorCallInlineWorkOutput" },
];

const FORK_NAMES = FORK_LEDGER_ROWS.map((row) => row.name);
// The fork rows sat directly above upstream's head of the time, so any other row from there up is unexplained.
const FIRST_FORK_ID = Math.min(...FORK_LEDGER_ROWS.map((row) => row.id));

const isForkNamed = (row: MigrationRow) => FORK_NAMES.includes(row.name);
const isForkRow = (row: MigrationRow) =>
  FORK_LEDGER_ROWS.some((fork) => fork.id === row.id && fork.name === row.name);
const label = (row: MigrationRow) => `${row.id}_${row.name}`;
const LAST_UPSTREAM_ID = FIRST_FORK_ID - 1;
const hasLastUpstreamRow = (history: ReadonlyArray<MigrationRow>) =>
  history.some((row) => row.id === LAST_UPSTREAM_ID);

const skippedV2Migrations = (history: ReadonlyArray<MigrationRow>) => {
  const latest = Math.max(0, ...history.map((row) => row.id));
  const names = new Map(history.map((row) => [row.id, row.name]));
  return migrationManifest
    .filter(([id, name]) => id >= FIRST_V2_MIGRATION_ID && id <= latest && names.get(id) !== name)
    .map(([id, name]) => `${id}_${name} (recorded: ${names.get(id) ?? "nothing"})`);
};

/** The history as startup's fork repair leaves it: unchanged without fork-named rows, minus the
 * fork rows for a shape the repair accepts, and null for a shape startup refuses. */
export function reconciledForkHistory(
  history: ReadonlyArray<MigrationRow>,
): ReadonlyArray<MigrationRow> | null {
  const forkNamed = history.filter(isForkNamed);
  if (forkNamed.length === 0) return history;
  if (!forkNamed.every(isForkRow)) return null;
  const leadingRows = FORK_LEDGER_ROWS.slice(0, forkNamed.length);
  if (!leadingRows.every((fork) => forkNamed.some((row) => row.id === fork.id))) return null;
  const remaining = history.filter((row) => !isForkNamed(row));
  if (remaining.some((row) => row.id >= FIRST_FORK_ID)) return null;
  if (!hasLastUpstreamRow(remaining)) return null;
  return skippedV2Migrations(remaining).length === 0 ? remaining : null;
}

const unrecognisedRows = (history: ReadonlyArray<MigrationRow>) => {
  const remaining = history.filter((row) => !isForkNamed(row));
  return [
    ...history.filter((row) => isForkNamed(row) || row.id >= FIRST_FORK_ID).map(label),
    ...skippedV2Migrations(remaining),
    ...(hasLastUpstreamRow(remaining) ? [] : [`nothing recorded at ${LAST_UPSTREAM_ID}`]),
  ];
};

/** Why startup refuses this history, or null when the repair accepts it. */
export const forkHistoryRefusal = (history: ReadonlyArray<MigrationRow>): string | null =>
  reconciledForkHistory(history) === null
    ? `This database's migration history has RuCode fork entries in a shape this build does not recognise: ${unrecognisedRows(history).join(", ")}. The database was not changed. Restore the backup taken before the update, or start the build that wrote the database.`
    : null;

const readHistory = Effect.fn("readHistory")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => ({ id: Number(row.migration_id), name: row.name }));
});

const hasForkRows = Effect.fn("hasForkRows")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return false;
  const found = yield* sql`
    SELECT migration_id FROM effect_sql_migrations WHERE name IN ${sql.in(FORK_NAMES)}
  `;
  return found.length > 0;
});

const readRepairableHistory = Effect.fn("readRepairableHistory")(function* () {
  const history = yield* readHistory();
  const message = forkHistoryRefusal(history);
  if (message !== null) return yield* new Migrator.MigrationError({ kind: "BadState", message });
  return history;
});

/** Reads only, so startup can refuse before the V2 preview reconciliation writes. */
export const assertForkLedgerIsRepairable = Effect.fn("assertForkLedgerIsRepairable")(function* () {
  if (yield* hasForkRows()) yield* readRepairableHistory();
});

const sameHistory = (a: ReadonlyArray<MigrationRow>, b: ReadonlyArray<MigrationRow>) =>
  a.length === b.length && a.every((row, index) => label(row) === label(b[index]!));

// Migration 095's backfill predates coordinator calls; keep in step with ProjectionStore's INLINE_TOOL_NAME.
const markCoordinatorCallsInline = Effect.fn("markCoordinatorCallsInline")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE orchestration_v2_projection_turn_items
    SET inline_work_output = 1
    WHERE type = 'dynamic_tool'
      AND inline_work_output = 0
      AND payload_json LIKE '%"toolName":"%coordinator_raise_call"%'
  `;
});

/** Removes the fork ledger rows in one write transaction; returns them as `id_name`. A database
 * without the CoordinatorCallInlineWorkOutput row gets that row's data update in the same transaction. */
export const reconcileForkMigrations = Effect.fn("reconcileForkMigrations")(
  function* (): Effect.fn.Return<
    ReadonlyArray<string>,
    Migrator.MigrationError | SqlError.SqlError,
    SqlClient.SqlClient
  > {
    const sql = yield* SqlClient.SqlClient;
    // Read before locking: a database without fork rows must not take the write lock.
    if (!(yield* hasForkRows())) return [];

    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const history = yield* readRepairableHistory();
        const expected = history.filter((row) => !isForkRow(row));
        const removed = history.filter(isForkRow);
        for (const row of removed) {
          yield* sql`
            DELETE FROM effect_sql_migrations WHERE migration_id = ${row.id} AND name = ${row.name}
          `;
        }
        const after = yield* readHistory();
        if (!sameHistory(after, expected)) {
          return yield* new Migrator.MigrationError({
            kind: "BadState",
            message: `Removing the RuCode fork entries ${removed.map(label).join(", ")} from this database's migration history left an unexpected history, so the change was rolled back. The database was not changed. Restore the backup taken before the update, or start the build that wrote the database.`,
          });
        }
        if (!removed.some((row) => row.name === "CoordinatorCallInlineWorkOutput")) {
          yield* markCoordinatorCallsInline();
        }
        return removed.map(label);
      }),
    );
  },
);
