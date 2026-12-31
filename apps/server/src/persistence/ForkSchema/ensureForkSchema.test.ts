import { assert, describe, it } from "@effect/vitest";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
} from "@t3tools/shared/databaseMigrationLog";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as SqlClient from "effect/sql/SqlClient";

import { hasPendingMigrations, runMigrations } from "../Migrations.ts";
import { slackLocalCopySchema } from "./slackLocalCopy.ts";
import { ensureForkSchema } from "./ensureForkSchema.ts";

const SLACK_TABLES = {
  slack_people: [
    "user_id",
    "name",
    "display_name",
    "real_name",
    "avatar_url",
    "is_bot",
    "deleted",
    "updated_at",
  ],
  slack_conversations: [
    "channel_id",
    "kind",
    "name",
    "topic",
    "team_id",
    "dm_user_id",
    "last_read_ts",
    "unread_count",
    "latest_ts",
    "readable",
    "updated_at",
  ],
  slack_messages: [
    "channel_id",
    "ts",
    "ts_key",
    "thread_ts",
    "user_id",
    "author_name",
    "text",
    "subtype",
    "files_json",
    "reactions_json",
    "reply_count",
    "reply_user_ids_json",
    "latest_reply_ts",
    "edited_ts",
    "permalink",
    "fetched_at",
  ],
  slack_history_sync: [
    "channel_id",
    "thread_ts",
    "synced_at",
    "oldest_ts",
    "complete",
    "newest_synced_ts",
  ],
  slack_list_entries: ["tab", "channel_id", "thread_ts", "sort_ts", "sort_key", "reason"],
  slack_list_fetches: ["tab", "fetched_at"],
  slack_meta: ["key", "value"],
} as const;

const COORDINATOR_TABLES = {
  coordinator_kv: ["key", "value_json", "updated_at"],
  coordinator_links: [
    "thread_id",
    "overseer_thread_id",
    "reason",
    "created_at",
    "created_by",
    "released_at",
    "workdir",
  ],
  coordinator_facts: [
    "thread_id",
    "fact_key",
    "value_json",
    "source",
    "observed_at",
    "budget_seconds",
  ],
  coordinator_stage_segments: [
    "id",
    "thread_id",
    "kind",
    "stage",
    "step",
    "source",
    "started_at",
    "ended_at",
  ],
  coordinator_dispatch_runs: [
    "run",
    "wave",
    "pid",
    "role",
    "dir",
    "part",
    "initiative",
    "state",
    "opened_at",
    "last_row_at",
    "every_s",
    "outcome",
    "view_json",
  ],
  coordinator_phase_durations: ["part", "phase", "seconds", "settled_at"],
  coordinator_records: [
    "kind",
    "id",
    "status",
    "thread_id",
    "created_at",
    "updated_at",
    "body_json",
  ],
} as const;

const LATER_TABLES = {
  scheduled_task_checks: [
    "message_id",
    "task_id",
    "started_at",
    "duration_ms",
    "mode",
    "status",
    "error",
    "items_json",
    "wake_keys_json",
    "delivered_at",
  ],
  thread_owner_facts: ["thread_id", "facts_json"],
  thread_owner_causes: ["thread_id", "cause_thread_id"],
  thread_owner_mode: ["id", "mode"],
  thread_owner_unjudged: ["thread_id"],
  account_asks: [
    "id",
    "thread_id",
    "account_key",
    "request_key",
    "request_json",
    "words",
    "limit_usd",
    "state",
    "reason",
    "created_at",
  ],
  send_later_messages: [
    "message_id",
    "thread_id",
    "send_at",
    "created_at",
    "message_json",
    "hold_reason",
    "hold_detail",
    "attempt",
  ],
  thread_news: [
    "id",
    "thread_id",
    "source",
    "subject",
    "happening_key",
    "sentence",
    "link",
    "happened_at",
    "detail_json",
    "state",
    "command_id",
    "message_id",
    "tries",
    "next_try",
    "uncertain",
    "finished_at",
  ],
} as const;
const FORK_TABLES = { ...SLACK_TABLES, ...COORDINATOR_TABLES, ...LATER_TABLES };

const FORK_INDEXES = {
  slack_messages_thread: ["channel_id", "thread_ts", "ts_key"],
  slack_messages_channel_time: ["channel_id", "ts_key"],
  coordinator_stage_segments_thread_time: ["thread_id", "started_at"],
  coordinator_stage_segments_open: ["thread_id"],
  coordinator_phase_durations_part_time: ["part", "settled_at"],
  coordinator_records_kind_status_time: ["kind", "status", "created_at"],
  send_later_messages_thread: ["thread_id", "send_at"],
  scheduled_task_checks_recent_deliveries: ["task_id", "mode", "delivered_at"],
  thread_news_open: ["thread_id", "next_try"],
  thread_news_expiry: ["finished_at"],
} as const;

const SLACK_OBJECT_NAMES = [
  ...Object.keys(SLACK_TABLES),
  "slack_messages_thread",
  "slack_messages_channel_time",
];
const COORDINATOR_OBJECT_NAMES = [
  ...Object.keys(COORDINATOR_TABLES),
  "coordinator_stage_segments_thread_time",
  "coordinator_stage_segments_open",
  "coordinator_phase_durations_part_time",
  "coordinator_records_kind_status_time",
];

const LATER_OBJECT_NAMES = [
  ...Object.keys(LATER_TABLES),
  "send_later_messages_thread",
  "scheduled_task_checks_recent_deliveries",
  "thread_news_open",
  "thread_news_expiry",
];
const ADDED_COLUMNS = [
  "scheduled_tasks.prompt_editors_json",
  "scheduled_tasks.gate_reports_broken",
  "scheduled_tasks.check_mode",
];

const sorted = (names: ReadonlyArray<string>) => names.toSorted();

const forkObjectNames = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ name: string }>`
    SELECT name FROM sqlite_master
    WHERE type IN ('table', 'index')
      AND (name LIKE 'slack\\_%' ESCAPE '\\' OR name LIKE 'coordinator\\_%' ESCAPE '\\'
        OR name IN ${sql.in(LATER_OBJECT_NAMES)})
  `;
  return sorted(rows.map((row) => row.name));
});

const schemaRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name`;
});

const ledger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ migration_id: number; name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
});

const columnsOf = (table: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const info = yield* sql<{ name: string }>`
      SELECT name FROM pragma_table_info(${table}) ORDER BY cid
    `;
    return info.map((row) => row.name);
  });

const seedSlackRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO slack_people (user_id, name, is_bot, deleted, updated_at)
    VALUES ('U1', 'ada', 0, 0, 1700000000)
  `;
  yield* sql`
    INSERT INTO slack_meta (key, value) VALUES ('team', 'T1')
  `;
});

const slackRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return [
    yield* sql`SELECT * FROM slack_people ORDER BY user_id`,
    yield* sql`SELECT * FROM slack_meta ORDER BY key`,
  ];
});

const database = () => NodeSqliteClient.layer({ filename: ":memory:" });

describe("ensureForkSchema", () => {
  it.effect("a full start on a fresh database creates every fork table and index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();

      assert.deepEqual(
        yield* forkObjectNames,
        sorted([...Object.keys(FORK_TABLES), ...Object.keys(FORK_INDEXES)]),
      );
      for (const [table, columns] of Object.entries(FORK_TABLES)) {
        assert.deepEqual(yield* columnsOf(table), [...columns], table);
      }
      for (const [index, columns] of Object.entries(FORK_INDEXES)) {
        const indexed = yield* sql<{ name: string }>`
          SELECT name FROM pragma_index_info(${index}) ORDER BY seqno
        `;
        assert.deepEqual(
          indexed.map((row) => row.name),
          [...columns],
          index,
        );
      }
    }).pipe(Effect.provide(database())),
  );

  it.effect(
    "creates every fork object on a database with none, records nothing in the ledger, and is a no-op the second time",
    () =>
      Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: 133 });
        assert.deepEqual(yield* forkObjectNames, []);
        const ledgerBefore = yield* ledger;

        const created = yield* ensureForkSchema();

        assert.deepEqual(
          sorted(created),
          sorted([
            ...SLACK_OBJECT_NAMES,
            ...COORDINATOR_OBJECT_NAMES,
            ...LATER_OBJECT_NAMES,
            ...ADDED_COLUMNS,
          ]),
        );
        assert.deepEqual(
          yield* forkObjectNames,
          sorted(created.filter((name) => !ADDED_COLUMNS.includes(name))),
        );
        assert.deepEqual(yield* ledger, ledgerBefore);
        assert.deepEqual(yield* ensureForkSchema(), []);
        assert.deepEqual(yield* ledger, ledgerBefore);
      }).pipe(Effect.provide(database())),
  );

  it.effect(
    "creates every object but the Slack ones when the Slack tables exist, keeps their rows, and allows extra columns",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 133 });
        for (const object of slackLocalCopySchema) yield* sql.unsafe(object.create);
        yield* seedSlackRows;
        yield* sql`ALTER TABLE slack_people ADD COLUMN note TEXT`;
        const slackBefore = yield* slackRows;
        assert.deepEqual(yield* forkObjectNames, sorted(SLACK_OBJECT_NAMES));

        const created = yield* ensureForkSchema();

        assert.deepEqual(
          sorted(created),
          sorted([...COORDINATOR_OBJECT_NAMES, ...LATER_OBJECT_NAMES, ...ADDED_COLUMNS]),
        );
        assert.deepEqual(
          yield* forkObjectNames,
          sorted([...SLACK_OBJECT_NAMES, ...COORDINATOR_OBJECT_NAMES, ...LATER_OBJECT_NAMES]),
        );
        assert.deepEqual(yield* slackRows, slackBefore);
      }).pipe(Effect.provide(database())),
  );

  it.effect("creates a single missing index and nothing else", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`DROP INDEX coordinator_records_kind_status_time`;

      assert.isTrue(yield* hasPendingMigrations());
      assert.deepEqual(yield* ensureForkSchema(), ["coordinator_records_kind_status_time"]);
      assert.isFalse(yield* hasPendingMigrations());
    }).pipe(Effect.provide(database())),
  );

  it.effect(
    "reports migrations as pending while a fork table is missing, until a start creates it",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        assert.isFalse(yield* hasPendingMigrations());

        yield* sql`DROP TABLE slack_meta`;
        assert.isTrue(yield* hasPendingMigrations());

        assert.deepEqual(yield* runMigrations(), []);
        assert.deepEqual(yield* columnsOf("slack_meta"), ["key", "value"]);
        assert.isFalse(yield* hasPendingMigrations());
      }).pipe(Effect.provide(database())),
  );

  it.effect("writes nothing when every fork object exists, even under query_only", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const schemaBefore = yield* schemaRows;
      const ledgerBefore = yield* ledger;

      yield* sql`PRAGMA query_only = ON`;
      assert.deepEqual(yield* runMigrations(), []);
      assert.deepEqual(yield* ensureForkSchema(), []);

      assert.deepEqual(yield* schemaRows, schemaBefore);
      assert.deepEqual(yield* ledger, ledgerBefore);
    }).pipe(Effect.provide(database())),
  );

  it.effect.each([
    {
      label: "one missing column",
      table: "slack_messages",
      dropped: ["ts_key"],
    },
    {
      label: "two missing columns",
      table: "coordinator_kv",
      dropped: ["value_json", "updated_at"],
    },
  ])(
    "refuses an existing table with $label, naming them, and changes nothing",
    ({ table, dropped }) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 132 });
        const kept = FORK_TABLES[table as keyof typeof FORK_TABLES].filter(
          (column) => !dropped.includes(column),
        );
        yield* sql.unsafe(`CREATE TABLE ${table} (${kept.join(", ")})`);
        const schemaBefore = yield* schemaRows;
        const ledgerBefore = yield* ledger;

        const failure = yield* Effect.flip(runMigrations());

        assert.strictEqual(failure._tag, "MigrationError");
        assert.strictEqual("kind" in failure ? failure.kind : undefined, "BadState");
        assert.include(failure.message, table);
        for (const column of dropped) assert.include(failure.message, column);
        for (const column of kept) assert.notMatch(failure.message, new RegExp(`\\b${column}\\b`));
        assert.deepEqual(yield* schemaRows, schemaBefore);
        assert.deepEqual(yield* ledger, ledgerBefore);
      }).pipe(Effect.provide(database())),
  );

  it.effect(
    "refuses a full start over a table lacking a column and creates no other missing fork object",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        yield* sql`DROP TABLE slack_messages`;
        yield* sql`CREATE TABLE slack_messages (channel_id, ts)`;
        yield* sql`DROP TABLE coordinator_kv`;

        const failure = yield* Effect.flip(runMigrations());

        assert.strictEqual(failure._tag, "MigrationError");
        assert.include(failure.message, "ts_key");
        assert.notInclude(yield* forkObjectNames, "coordinator_kv");
      }).pipe(Effect.provide(database())),
  );

  it.effect("re-running the Slack statements on a database that has the tables does not fail", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* seedSlackRows;
      const slackBefore = yield* slackRows;
      const schemaBefore = yield* schemaRows;

      for (const object of slackLocalCopySchema) yield* sql.unsafe(object.create);

      assert.deepEqual(yield* slackRows, slackBefore);
      assert.deepEqual(yield* schemaRows, schemaBefore);
    }).pipe(Effect.provide(database())),
  );

  it.effect(
    "keys history and list tables on an empty thread_ts for a conversation's top level",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();

        yield* sql`
          INSERT INTO slack_history_sync (channel_id, synced_at, complete) VALUES ('C1', 1, 0)
        `;
        yield* sql`
          INSERT INTO slack_list_entries (tab, channel_id, sort_ts, sort_key)
          VALUES ('dms', 'C1', '1700000001.000001', '001700000001.000001')
        `;
        const rows = yield* sql<{ thread_ts: string }>`
          SELECT thread_ts FROM slack_history_sync
          UNION ALL SELECT thread_ts FROM slack_list_entries
        `;
        assert.deepEqual(rows, [{ thread_ts: "" }, { thread_ts: "" }]);

        const duplicate = yield* Effect.flip(
          sql`
            INSERT INTO slack_list_entries (tab, channel_id, sort_ts, sort_key)
            VALUES ('dms', 'C1', '1700000002.000001', '001700000002.000001')
          `,
        );
        assert.strictEqual(duplicate._tag, "SqlError");
      }).pipe(Effect.provide(database())),
  );

  it.effect("serves open stage segments from the one partial coordinator index", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();

      const partial = yield* sql<{ name: string; table: string }>`
        SELECT il.name AS name, m.tbl_name AS "table"
        FROM sqlite_master m, pragma_index_list(m.tbl_name) il
        WHERE m.type = 'index' AND m.name = il.name AND il.partial = 1
          AND m.tbl_name LIKE 'coordinator\\_%' ESCAPE '\\'
      `;
      assert.deepEqual(partial, [
        { name: "coordinator_stage_segments_open", table: "coordinator_stage_segments" },
      ]);
      const plan = yield* sql<{ detail: string }>`
        EXPLAIN QUERY PLAN
        SELECT id FROM coordinator_stage_segments WHERE ended_at IS NULL ORDER BY started_at, id
      `;
      assert.isTrue(
        plan.some((row) => row.detail.includes("coordinator_stage_segments_open")),
        plan.map((row) => row.detail).join("; "),
      );
    }).pipe(Effect.provide(database())),
  );

  it.effect("keys coordinator facts and records on their composite keys", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();

      yield* sql`
        INSERT INTO coordinator_facts (thread_id, fact_key, value_json, source, observed_at)
        VALUES ('t1', 'stage', '{}', 'dispatch-feed', '2026-12-13T00:00:00.000Z')
      `;
      const duplicateFact = yield* Effect.flip(
        sql`
          INSERT INTO coordinator_facts (thread_id, fact_key, value_json, source, observed_at)
          VALUES ('t1', 'stage', '{}', 'dispatch-feed', '2026-12-13T00:00:01.000Z')
        `,
      );
      assert.strictEqual(duplicateFact._tag, "SqlError");

      yield* sql`
        INSERT INTO coordinator_records (kind, id, created_at, updated_at, body_json)
        VALUES ('call', 'call_1', '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z', '{}')
      `;
      yield* sql`
        INSERT INTO coordinator_records (kind, id, created_at, updated_at, body_json)
        VALUES ('watch', 'call_1', '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z', '{}')
      `;
      const duplicateRecord = yield* Effect.flip(
        sql`
          INSERT INTO coordinator_records (kind, id, created_at, updated_at, body_json)
          VALUES ('call', 'call_1', '2026-12-13T00:00:00.000Z', '2026-12-13T00:00:00.000Z', '{}')
        `,
      );
      assert.strictEqual(duplicateRecord._tag, "SqlError");
    }).pipe(Effect.provide(database())),
  );

  it.effect(
    "logs the finished line after the started line, and only creates fork objects once",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        yield* sql`DROP TABLE coordinator_kv`;
        const messages: Array<string> = [];
        const logger = Logger.make((options) => {
          messages.push(String(options.message));
        });
        const logged = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));

        yield* logged(runMigrations());
        assert.deepEqual(
          messages.filter((message) =>
            [DATABASE_MIGRATIONS_STARTED_MESSAGE, DATABASE_MIGRATIONS_FINISHED_MESSAGE].includes(
              message,
            ),
          ),
          [DATABASE_MIGRATIONS_STARTED_MESSAGE, DATABASE_MIGRATIONS_FINISHED_MESSAGE],
        );

        messages.length = 0;
        yield* logged(runMigrations());
        assert.deepEqual(
          messages.filter((message) =>
            [DATABASE_MIGRATIONS_STARTED_MESSAGE, DATABASE_MIGRATIONS_FINISHED_MESSAGE].includes(
              message,
            ),
          ),
          [],
        );
      }).pipe(Effect.provide(database())),
  );
});
