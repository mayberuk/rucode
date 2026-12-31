import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { accountsSchema } from "./accounts.ts";
import { coordinatorSchema } from "./coordinator.ts";
import { scheduledTasksSchema } from "./scheduledTasks.ts";
import { sendLaterSchema } from "./sendLater.ts";
import { slackLocalCopySchema } from "./slackLocalCopy.ts";
import { threadNewsSchema } from "./threadNews.ts";

export type ForkSchemaObject =
  | {
      readonly kind: "table" | "index";
      readonly name: string;
      readonly create: string;
      readonly columns?: ReadonlyArray<string>;
    }
  | {
      /** A column added to one of upstream's tables. */
      readonly kind: "column";
      readonly table: string;
      readonly name: string;
      readonly create: string;
    };

const forkSchemaObjects: ReadonlyArray<ForkSchemaObject> = [
  ...slackLocalCopySchema,
  ...coordinatorSchema,
  ...accountsSchema,
  ...scheduledTasksSchema,
  ...sendLaterSchema,
  ...threadNewsSchema,
];

const extendedTables = [
  ...new Set(
    forkSchemaObjects.flatMap((object) => (object.kind === "column" ? [object.table] : [])),
  ),
];

const labelOf = (object: ForkSchemaObject) =>
  object.kind === "column" ? `${object.table}.${object.name}` : object.name;

const existingObjectNames = Effect.fn("existingObjectNames")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly type: string; readonly name: string }>`
    SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index')
  `;
  const columns = yield* sql<{ readonly name: string }>`
    SELECT object.name || '.' || info.name AS name
    FROM sqlite_master AS object, pragma_table_info(object.name) AS info
    WHERE object.type = 'table' AND object.name IN ${sql.in(extendedTables)}
  `;
  return new Set([
    ...rows.map((row) => `${row.type}:${row.name}`),
    ...columns.map((row) => `column:${row.name}`),
  ]);
});

const isPresent = (existing: ReadonlySet<string>, object: ForkSchemaObject) =>
  existing.has(`${object.kind}:${labelOf(object)}`);

export const missingForkSchemaObjects = Effect.fn("missingForkSchemaObjects")(function* () {
  const existing = yield* existingObjectNames();
  return forkSchemaObjects.filter((object) => !isPresent(existing, object)).map(labelOf);
});

/** Run before anything writes: the refusal tells the reader the database was not changed. */
export const assertExistingForkTablesHaveTheirColumns = Effect.fn(
  "assertExistingForkTablesHaveTheirColumns",
)(function* () {
  const sql = yield* SqlClient.SqlClient;
  const existing = yield* existingObjectNames();
  for (const object of forkSchemaObjects) {
    if (object.kind !== "table" || !isPresent(existing, object)) continue;
    const present = new Set(
      (yield* sql<{ readonly name: string }>`
          SELECT name FROM pragma_table_info(${object.name})
        `).map((row) => row.name),
    );
    const absent = (object.columns ?? []).filter((column) => !present.has(column));
    if (absent.length === 0) continue;
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: `The database table ${object.name} is missing the column${absent.length === 1 ? "" : "s"} ${absent.join(", ")} that this build needs. The database was not changed. It was probably written by a different build: restore the backup taken before the update, or start the build that wrote the database.`,
    });
  }
});

/** Returns the names it created; creates nothing, and opens no transaction, when every object exists. */
export const ensureForkSchema = Effect.fn("ensureForkSchema")(function* (): Effect.fn.Return<
  ReadonlyArray<string>,
  SqlError.SqlError,
  SqlClient.SqlClient
> {
  const sql = yield* SqlClient.SqlClient;
  const existing = yield* existingObjectNames();
  const missing = forkSchemaObjects.filter((object) => !isPresent(existing, object));
  if (missing.length === 0) return [];
  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const object of missing) yield* sql.unsafe(object.create);
    }),
  );
  return missing.map(labelOf);
});
