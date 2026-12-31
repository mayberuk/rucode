import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import rejudgeThreadOwners from "./ForkSchema/rejudgeThreadOwners.ts";
import { FIRST_V2_MIGRATION_ID, migrationManifest } from "./Migrations.ts";

type MigrationRow = { readonly id: number; readonly name: string };

/** Ledger rows earlier fork builds recorded, in id order, one run per time the fork numbered its own.
 * Each build recorded every row up to its last, directly above upstream's head of the time, so only a
 * leading part of one run is a shape a fork build could have written. */
const FORK_LEDGER_RUNS: ReadonlyArray<ReadonlyArray<MigrationRow>> = [
  [
    { id: 134, name: "SlackLocalCopy" },
    { id: 135, name: "Coordinator" },
    { id: 136, name: "CoordinatorCallInlineWorkOutput" },
  ],
  [
    { id: 180, name: "ThreadAccountOwner" },
    { id: 181, name: "ThreadAccountOwnerRejudge" },
    { id: 182, name: "ScheduledTaskCheckReportsBroken" },
    { id: 183, name: "AccountAsks" },
    { id: 184, name: "SendLater" },
    { id: 185, name: "ScheduledTaskChecks" },
    { id: 186, name: "ThreadNews" },
  ],
];
export const FORK_LEDGER_ROWS = FORK_LEDGER_RUNS.flat();

const FORK_NAMES = FORK_LEDGER_ROWS.map((row) => row.name);

const isForkNamed = (row: MigrationRow) => FORK_NAMES.includes(row.name);
const isForkRow = (row: MigrationRow) =>
  FORK_LEDGER_ROWS.some((fork) => fork.id === row.id && fork.name === row.name);
const label = (row: MigrationRow) => `${row.id}_${row.name}`;
const runOf = (row: MigrationRow) =>
  FORK_LEDGER_RUNS.find((run) => run.some((fork) => fork.name === row.name));
const hasRow = (history: ReadonlyArray<MigrationRow>, id: number) =>
  history.some((row) => row.id === id);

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
  const run = runOf(forkNamed[0]!)!;
  if (!run.slice(0, forkNamed.length).every((fork) => hasRow(forkNamed, fork.id))) return null;
  const firstForkId = run[0]!.id;
  const remaining = history.filter((row) => !isForkNamed(row));
  if (remaining.some((row) => row.id >= firstForkId)) return null;
  if (!hasRow(remaining, firstForkId - 1)) return null;
  return skippedV2Migrations(remaining).length === 0 ? remaining : null;
}

const unrecognisedRows = (history: ReadonlyArray<MigrationRow>) => {
  const remaining = history.filter((row) => !isForkNamed(row));
  const firstForkId = runOf(history.find(isForkNamed)!)![0]!.id;
  return [
    ...history.filter((row) => isForkNamed(row) || row.id >= firstForkId).map(label),
    ...skippedV2Migrations(remaining),
    ...(hasRow(remaining, firstForkId - 1) ? [] : [`nothing recorded at ${firstForkId - 1}`]),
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

/** Removes the fork ledger rows in one write transaction; returns them as `id_name`. A database whose
 * run stopped before a row that changed data gets that change in the same transaction. */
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
        const recorded = (name: string) => removed.some((row) => row.name === name);
        // Reads when the ThreadAccountOwner row was recorded, so it runs before that row goes.
        if (recorded("ThreadAccountOwner") && !recorded("ThreadAccountOwnerRejudge")) {
          yield* rejudgeThreadOwners;
        }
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
        if (recorded("SlackLocalCopy") && !recorded("CoordinatorCallInlineWorkOutput")) {
          yield* markCoordinatorCallsInline();
        }
        return removed.map(label);
      }),
    );
  },
);
