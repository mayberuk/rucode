import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { coordinatorSchema } from "./coordinator.ts";
import { slackLocalCopySchema } from "./slackLocalCopy.ts";

export interface ForkSchemaObject {
  readonly kind: "table" | "index";
  readonly name: string;
  readonly create: string;
  readonly columns?: ReadonlyArray<string>;
}

export const forkSchemaObjects: ReadonlyArray<ForkSchemaObject> = [
  ...slackLocalCopySchema,
  ...coordinatorSchema,
];

const existingObjectNames = Effect.fn("existingObjectNames")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly type: string; readonly name: string }>`
    SELECT type, name FROM sqlite_master WHERE type IN ('table', 'index')
  `;
  return new Set(rows.map((row) => `${row.type}:${row.name}`));
});

const isPresent = (existing: ReadonlySet<string>, object: ForkSchemaObject) =>
  existing.has(`${object.kind}:${object.name}`);

export const missingForkSchemaObjects = Effect.fn("missingForkSchemaObjects")(function* (
  objects: ReadonlyArray<ForkSchemaObject>,
) {
  const existing = yield* existingObjectNames();
  return objects.filter((object) => !isPresent(existing, object)).map((object) => object.name);
});

const assertExistingTablesHaveTheirColumns = Effect.fn("assertExistingTablesHaveTheirColumns")(
  function* (existing: ReadonlySet<string>) {
    const sql = yield* SqlClient.SqlClient;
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
  },
);

/** Returns the names it created; creates nothing, and opens no transaction, when every object exists. */
export const ensureForkSchema = Effect.fn("ensureForkSchema")(function* (): Effect.fn.Return<
  ReadonlyArray<string>,
  Migrator.MigrationError | SqlError.SqlError,
  SqlClient.SqlClient
> {
  const sql = yield* SqlClient.SqlClient;
  const existing = yield* existingObjectNames();
  yield* assertExistingTablesHaveTheirColumns(existing);
  const missing = forkSchemaObjects.filter((object) => !isPresent(existing, object));
  if (missing.length === 0) return [];
  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const object of missing) yield* sql.unsafe(object.create);
    }),
  );
  return missing.map((object) => object.name);
});
