import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DATABASE_MIGRATIONS_FINISHED_MESSAGE } from "@t3tools/shared/databaseMigrationLog";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { runServicePreflight } from "../cloud/servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import { databaseMigrationHead, recordedMigrations } from "./databaseMigrationHead.ts";
import { accountsSchema } from "./ForkSchema/accounts.ts";
import { coordinatorSchema } from "./ForkSchema/coordinator.ts";
import rejudgeThreadOwners from "./ForkSchema/rejudgeThreadOwners.ts";
import { scheduledTasksSchema } from "./ForkSchema/scheduledTasks.ts";
import { sendLaterSchema } from "./ForkSchema/sendLater.ts";
import { threadNewsSchema } from "./ForkSchema/threadNews.ts";
import { slackLocalCopySchema } from "./ForkSchema/slackLocalCopy.ts";
import { hasPendingMigrations, migrationManifest, runMigrations } from "./Migrations.ts";
import OrchestrationV2 from "./Migrations/055_OrchestrationV2.ts";
import { reconciledForkHistory, reconcileForkMigrations } from "./reconcileForkMigrations.ts";

type Row = { readonly id: number; readonly name: string };

const SLACK_TABLES = [
  "slack_conversations",
  "slack_history_sync",
  "slack_list_entries",
  "slack_list_fetches",
  "slack_messages",
  "slack_meta",
  "slack_people",
];
const COORDINATOR_TABLES = [
  "coordinator_dispatch_runs",
  "coordinator_facts",
  "coordinator_kv",
  "coordinator_links",
  "coordinator_phase_durations",
  "coordinator_records",
  "coordinator_stage_segments",
];
const FORK_TABLES = [...COORDINATOR_TABLES, ...SLACK_TABLES];

const upstream133: ReadonlyArray<Row> = migrationManifest
  .filter(([id]) => id <= 133)
  .map(([id, name]) => ({ id, name }));
const manifestAbove = (head: number) => migrationManifest.filter(([id]) => id > head);
const slackRow: Row = { id: 134, name: "SlackLocalCopy" };
const coordinatorRow: Row = { id: 135, name: "Coordinator" };
const callOutputRow: Row = { id: 136, name: "CoordinatorCallInlineWorkOutput" };
const live = [...upstream133, slackRow, coordinatorRow];
const liveWithCallOutput = [...live, callOutputRow];
const renamedAt = (id: number, name: string) =>
  upstream133.map((row) => (row.id === id ? { id, name } : row));

const database = () => NodeSqliteClient.layer({ filename: ":memory:" });

const ledger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ migration_id: number; name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const ledgerWithTimes = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
});

const schemaRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name`;
});

const tableNames = (names: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ${sql.in(names)}
      ORDER BY name
    `;
    return rows.map((row) => row.name);
  });

const forkNamedRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql`
    SELECT migration_id FROM effect_sql_migrations
    WHERE name IN ('SlackLocalCopy', 'Coordinator', 'CoordinatorCallInlineWorkOutput')
  `;
});

const createObjects = (schema: typeof slackLocalCopySchema) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const object of schema) yield* sql.unsafe(object.create);
  });

// The fork builds recorded these through the migrator, which also stamps created_at.
const recordForkMigrations = (last: 134 | 135 | 136) =>
  Migrator.make({})({
    loader: Migrator.fromRecord({
      "134_SlackLocalCopy": createObjects(slackLocalCopySchema),
      ...(last >= 135 ? { "135_Coordinator": createObjects(coordinatorSchema) } : {}),
      ...(last >= 136 ? { "136_CoordinatorCallInlineWorkOutput": Effect.void } : {}),
    }),
  });

const seedSlackRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO slack_people (user_id, name, is_bot, deleted, updated_at)
    VALUES ('U1', 'ada', 0, 0, 1700000000)`;
  yield* sql`INSERT INTO slack_conversations (channel_id, kind, name, readable, updated_at)
    VALUES ('C1', 'channel', 'general', 1, 1700000000)`;
  yield* sql`INSERT INTO slack_messages (channel_id, ts, ts_key, text, files_json, reactions_json,
      reply_count, reply_user_ids_json, fetched_at)
    VALUES ('C1', '1700000001.000001', '001700000001.000001', 'hello', '[]', '[]', 0, '[]', 1700000002)`;
  yield* sql`INSERT INTO slack_history_sync (channel_id, synced_at, complete) VALUES ('C1', 1, 1)`;
  yield* sql`INSERT INTO slack_list_entries (tab, channel_id, sort_ts, sort_key)
    VALUES ('dms', 'C1', '1700000001.000001', '001700000001.000001')`;
  yield* sql`INSERT INTO slack_list_fetches (tab, fetched_at) VALUES ('dms', 1700000003)`;
  yield* sql`INSERT INTO slack_meta (key, value) VALUES ('team', 'T1')`;
});

const seedCoordinatorRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const at = "2026-12-13T09:00:00.000Z";
  yield* sql`INSERT INTO coordinator_kv (key, value_json, updated_at) VALUES ('budget', '50', ${at})`;
  yield* sql`INSERT INTO coordinator_links
      (thread_id, overseer_thread_id, reason, created_at, created_by)
    VALUES ('t1', 'overseer', 'dispatch-driver', ${at}, 'auto')`;
  yield* sql`INSERT INTO coordinator_facts (thread_id, fact_key, value_json, source, observed_at)
    VALUES ('t1', 'stage', '{}', 'dispatch-feed', ${at})`;
  yield* sql`INSERT INTO coordinator_stage_segments (thread_id, kind, source, started_at)
    VALUES ('t1', 'stage', 'dispatch-feed', ${at})`;
  yield* sql`INSERT INTO coordinator_dispatch_runs
      (run, wave, pid, role, dir, part, state, opened_at, last_row_at, every_s, view_json)
    VALUES ('r-1', 1, 10, 'wave-run', '/workspace/run', 'part', 'open', ${at}, ${at}, 60, '{}')`;
  yield* sql`INSERT INTO coordinator_phase_durations (part, phase, seconds, settled_at)
    VALUES ('part', '1', 30, ${at})`;
  yield* sql`INSERT INTO coordinator_records (kind, id, created_at, updated_at, body_json)
    VALUES ('watch', 'w1', ${at}, ${at}, '{}')`;
});

const tableContents = (tables: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const contents: Record<string, ReadonlyArray<unknown>> = {};
    for (const table of tables) contents[table] = yield* sql.unsafe(`SELECT * FROM ${table}`);
    return contents;
  });

const seedForkShape = (last: 135 | 136) =>
  Effect.gen(function* () {
    yield* runMigrations({ toMigrationInclusive: 133 });
    yield* recordForkMigrations(last);
    yield* seedSlackRows;
    yield* seedCoordinatorRows;
  });
const seedLiveShape = seedForkShape(135);

const seedTurnItems = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const items = [
    ["raised", "dynamic_tool", "mcp__t3-code__coordinator_raise_call", 0],
    ["raised-bare-name", "dynamic_tool", "coordinator_raise_call", 0],
    ["other-tool", "dynamic_tool", "mcp__t3-code__coordinator_status", 0],
    ["not-a-tool", "assistant_message", "mcp__t3-code__coordinator_raise_call", 0],
    ["already-inline", "dynamic_tool", "mcp__t3-code__delegate_task", 1],
  ] as const;
  for (const [index, [id, type, toolName, inline]] of items.entries()) {
    yield* sql`INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, ordinal,
        type, status, updated_at, payload_json, inline_work_output)
      VALUES (${id}, 't1', ${index}, ${type}, 'completed', '2026-12-21T09:00:00.000Z',
        ${JSON.stringify({ id, toolName })}, ${inline})`;
  }
});

const inlineFlags = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ turn_item_id: string; inline_work_output: number }>`
    SELECT turn_item_id, inline_work_output FROM orchestration_v2_projection_turn_items
  `;
  return Object.fromEntries(rows.map((row) => [row.turn_item_id, row.inline_work_output]));
});

const insertLedgerRows = (rows: ReadonlyArray<Row>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const row of rows) {
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${row.id}, ${row.name})`;
    }
  });

const renameLedgerRow = (id: number, name: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE effect_sql_migrations SET name = ${name} WHERE migration_id = ${id}`;
  });

describe("fork ledger repair", () => {
  it.effect(
    "removes both fork rows on a live database, keeps every fork row, and writes nothing on the next start",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seedLiveShape;
        const before = yield* tableContents(FORK_TABLES);
        for (const table of FORK_TABLES) assert.lengthOf(before[table]!, 1, table);
        assert.isTrue(yield* hasPendingMigrations());

        const finished: Array<unknown> = [];
        const logger = Logger.make((options) => {
          if (String(options.message) === DATABASE_MIGRATIONS_FINISHED_MESSAGE) {
            finished.push(options.fiber.getRef(References.CurrentLogAnnotations));
          }
        });
        const executed = yield* runMigrations().pipe(
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        );

        assert.deepStrictEqual(executed, manifestAbove(133));
        assert.lengthOf(finished, 1);
        assert.deepInclude(finished[0] as object, {
          forkLedgerRowsRemoved: ["134_SlackLocalCopy", "135_Coordinator"],
        });
        assert.deepStrictEqual(yield* ledger, migrationManifest);
        assert.deepStrictEqual(yield* tableContents(FORK_TABLES), before);
        assert.isFalse(yield* hasPendingMigrations());

        const schemaBefore = yield* schemaRows;
        const ledgerBefore = yield* ledgerWithTimes;
        yield* sql`PRAGMA query_only = ON`;
        assert.deepStrictEqual(yield* runMigrations(), []);
        assert.deepStrictEqual(yield* reconcileForkMigrations(), []);
        assert.deepStrictEqual(yield* schemaRows, schemaBefore);
        assert.deepStrictEqual(yield* ledgerWithTimes, ledgerBefore);
        assert.deepStrictEqual(yield* tableContents(FORK_TABLES), before);
      }).pipe(Effect.provide(database())),
  );

  it.effect("returns the removed rows and leaves every other ledger row as it was", () =>
    Effect.gen(function* () {
      yield* seedLiveShape;
      const before = yield* ledgerWithTimes;

      assert.deepStrictEqual(yield* reconcileForkMigrations(), [
        "134_SlackLocalCopy",
        "135_Coordinator",
      ]);
      assert.deepStrictEqual(
        yield* ledgerWithTimes,
        before.filter((row) => Number(row.migration_id) <= 133),
      );
      assert.lengthOf(yield* ledgerWithTimes, 133);
    }).pipe(Effect.provide(database())),
  );

  it.effect("removes all three fork rows and keeps every fork table row", () =>
    Effect.gen(function* () {
      yield* seedForkShape(136);
      const before = yield* tableContents(FORK_TABLES);
      const upstreamBefore = (yield* ledgerWithTimes).slice(0, 133);
      assert.isTrue(yield* hasPendingMigrations());

      assert.deepStrictEqual(yield* reconcileForkMigrations(), [
        "134_SlackLocalCopy",
        "135_Coordinator",
        "136_CoordinatorCallInlineWorkOutput",
      ]);
      assert.deepStrictEqual(yield* ledgerWithTimes, upstreamBefore);
      assert.deepStrictEqual(yield* runMigrations(), manifestAbove(133));

      assert.deepStrictEqual(yield* tableContents(FORK_TABLES), before);
      assert.isFalse(yield* hasPendingMigrations());
    }).pipe(Effect.provide(database())),
  );

  it.effect.each([{ last: 134 as const }, { last: 135 as const }])(
    "marks earlier coordinator calls as inline output when the ledger ends at $last",
    ({ last }) =>
      Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: 133 });
        yield* recordForkMigrations(last);
        yield* seedTurnItems;

        yield* runMigrations();

        assert.deepStrictEqual(yield* inlineFlags, {
          raised: 1,
          "raised-bare-name": 1,
          "other-tool": 0,
          "not-a-tool": 0,
          "already-inline": 1,
        });
      }).pipe(Effect.provide(database())),
  );

  it.effect("does not mark coordinator calls again when the ledger holds the call output row", () =>
    Effect.gen(function* () {
      yield* seedForkShape(136);
      yield* seedTurnItems;

      yield* reconcileForkMigrations();

      assert.strictEqual((yield* inlineFlags).raised, 0);
    }).pipe(Effect.provide(database())),
  );

  it.effect("refuses a fork table lacking a column before removing the fork rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedForkShape(136);
      yield* sql`ALTER TABLE slack_history_sync DROP COLUMN newest_synced_ts`;
      const ledgerBefore = yield* ledgerWithTimes;
      const schemaBefore = yield* schemaRows;

      const failure = yield* Effect.flip(runMigrations());

      assert.instanceOf(failure, Migrator.MigrationError);
      assert.include(failure.message, "slack_history_sync is missing the column newest_synced_ts");
      assert.include(failure.message, "The database was not changed.");
      assert.deepStrictEqual(yield* ledgerWithTimes, ledgerBefore);
      assert.deepStrictEqual(yield* schemaRows, schemaBefore);
    }).pipe(Effect.provide(database())),
  );

  it.effect("refuses a misplaced fork name before reconciling a V2 preview history", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 52 });
      yield* Migrator.make({})({
        loader: Migrator.fromRecord({ "53_OrchestrationV2": OrchestrationV2 }),
      });
      yield* renameLedgerRow(10, "SlackLocalCopy");
      const ledgerBefore = yield* ledgerWithTimes;
      const schemaBefore = yield* schemaRows;

      const failure = yield* Effect.flip(runMigrations());

      assert.include(failure.message, "10_SlackLocalCopy");
      assert.include(failure.message, "The database was not changed.");
      assert.deepStrictEqual(yield* ledgerWithTimes, ledgerBefore);
      assert.deepStrictEqual(yield* schemaRows, schemaBefore);
    }).pipe(Effect.provide(database())),
  );

  it.effect("keeps the fork rows when marking earlier coordinator calls fails", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedLiveShape;
      yield* seedTurnItems;
      yield* sql`CREATE TRIGGER refuse_update BEFORE UPDATE ON orchestration_v2_projection_turn_items
        BEGIN SELECT RAISE(ABORT, 'refused'); END`;
      const before = yield* ledgerWithTimes;

      yield* Effect.flip(reconcileForkMigrations());

      assert.deepStrictEqual(yield* ledgerWithTimes, before);
    }).pipe(Effect.provide(database())),
  );

  it.effect(
    "removes the Slack row alone, keeps the Slack rows, and creates the coordinator tables",
    () =>
      Effect.gen(function* () {
        yield* runMigrations({ toMigrationInclusive: 133 });
        yield* recordForkMigrations(134);
        yield* seedSlackRows;
        const slackBefore = yield* tableContents(SLACK_TABLES);
        assert.deepStrictEqual(yield* tableNames(COORDINATOR_TABLES), []);

        yield* runMigrations();

        assert.deepStrictEqual(yield* ledger, migrationManifest);
        assert.deepStrictEqual(yield* tableContents(SLACK_TABLES), slackBefore);
        assert.deepStrictEqual(yield* tableNames(COORDINATOR_TABLES), COORDINATOR_TABLES);
      }).pipe(Effect.provide(database())),
  );

  it.effect("leaves an upstream-only ledger at 133 untouched and creates the fork tables", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 133 });
      const before = yield* ledgerWithTimes;
      assert.deepStrictEqual(yield* tableNames(FORK_TABLES), []);

      assert.deepStrictEqual(yield* reconcileForkMigrations(), []);
      assert.deepStrictEqual(yield* ledgerWithTimes, before);
      assert.deepStrictEqual(yield* runMigrations(), manifestAbove(133));

      assert.deepStrictEqual(yield* tableNames(FORK_TABLES), FORK_TABLES);
    }).pipe(Effect.provide(database())),
  );

  it.effect("records only upstream's ledger on a fresh database and creates the fork tables", () =>
    Effect.gen(function* () {
      yield* runMigrations();

      assert.deepStrictEqual(yield* ledger, migrationManifest);
      assert.deepStrictEqual(yield* forkNamedRows, []);
      assert.deepStrictEqual(yield* tableNames(FORK_TABLES), FORK_TABLES);
    }).pipe(Effect.provide(database())),
  );

  it.effect.each([
    {
      label: "a fork name at id 121",
      shape: renameLedgerRow(121, "SlackLocalCopy"),
      named: ["121_SlackLocalCopy"],
    },
    {
      label: "the coordinator row without the Slack row",
      shape: insertLedgerRows([coordinatorRow]),
      named: ["135_Coordinator"],
    },
    {
      label: "the call output row alone",
      shape: insertLedgerRows([callOutputRow]),
      named: ["136_CoordinatorCallInlineWorkOutput"],
    },
    {
      label: "the call output row without the coordinator row",
      shape: insertLedgerRows([slackRow, callOutputRow]),
      named: ["134_SlackLocalCopy", "136_CoordinatorCallInlineWorkOutput"],
    },
    {
      label: "the call output row without the Slack row",
      shape: insertLedgerRows([coordinatorRow, callOutputRow]),
      named: ["135_Coordinator", "136_CoordinatorCallInlineWorkOutput"],
    },
    {
      label: "both fork rows and an unknown row at 136",
      shape: insertLedgerRows([slackRow, coordinatorRow, { id: 136, name: "X" }]),
      named: ["134_SlackLocalCopy", "135_Coordinator", "136_X"],
    },
    {
      label: "both fork rows and a mismatched name at 100",
      shape: Effect.andThen(
        insertLedgerRows([slackRow, coordinatorRow]),
        renameLedgerRow(100, "Mismatched"),
      ),
      named: ["134_SlackLocalCopy", "135_Coordinator", "100_TurnStartReadIndexes", "Mismatched"],
    },
    {
      label: "the Slack row above a history that ends at 90",
      shape: Effect.andThen(
        Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql`DELETE FROM effect_sql_migrations WHERE migration_id > 90`,
        ),
        insertLedgerRows([slackRow]),
      ),
      named: ["134_SlackLocalCopy", "nothing recorded at 133"],
    },
  ])("refuses $label, naming the rows, and changes nothing", ({ shape, named }) =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 133 });
      yield* shape;
      const ledgerBefore = yield* ledgerWithTimes;
      const schemaBefore = yield* schemaRows;

      const attempts = [Effect.flip(runMigrations()), Effect.flip(reconcileForkMigrations())];
      for (const attempt of attempts) {
        const failure = yield* attempt;
        assert.instanceOf(failure, Migrator.MigrationError);
        assert.strictEqual(failure instanceof Migrator.MigrationError && failure.kind, "BadState");
        assert.include(failure.message, "The database was not changed.");
        for (const fragment of named) assert.include(failure.message, fragment);
        assert.deepStrictEqual(yield* ledgerWithTimes, ledgerBefore);
        assert.deepStrictEqual(yield* schemaRows, schemaBefore);
      }
    }).pipe(Effect.provide(database())),
  );

  it.effect("does not touch an upstream migration recorded at 134 without fork rows", () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 133 });
      yield* insertLedgerRows([{ id: 134, name: "RefreshLinkLabelSearchText" }]);
      const before = yield* ledgerWithTimes;

      assert.deepStrictEqual(yield* reconcileForkMigrations(), []);
      assert.deepStrictEqual(yield* runMigrations(), manifestAbove(134));
      assert.deepStrictEqual((yield* ledgerWithTimes).slice(0, 134), before);
    }).pipe(Effect.provide(database())),
  );

  it.effect("lets a later build apply and record its own migrations 134 and 135", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedLiveShape;
      yield* runMigrations({ toMigrationInclusive: 133 });

      const createTable = (name: string) => sql.unsafe(`CREATE TABLE ${name} (id INTEGER)`);
      const applied = yield* Migrator.make({})({
        loader: Migrator.fromRecord({
          "134_UpstreamAfterSync": createTable("upstream_after_sync_134"),
          "135_UpstreamAfterSyncAgain": createTable("upstream_after_sync_135"),
        }),
      });

      assert.deepStrictEqual(applied, [
        [134, "UpstreamAfterSync"],
        [135, "UpstreamAfterSyncAgain"],
      ]);
      assert.deepStrictEqual(
        yield* tableNames(["upstream_after_sync_134", "upstream_after_sync_135"]),
        ["upstream_after_sync_134", "upstream_after_sync_135"],
      );
      assert.deepStrictEqual((yield* ledger).slice(-3), [
        [133, "StripStoredToolOutputImageBytes"],
        [134, "UpstreamAfterSync"],
        [135, "UpstreamAfterSyncAgain"],
      ]);
    }).pipe(Effect.provide(database())),
  );
});

const ACCOUNT_TABLES = [
  "thread_owner_facts",
  "thread_owner_causes",
  "thread_owner_mode",
  "thread_owner_unjudged",
];
const secondRun = [
  "180_ThreadAccountOwner",
  "181_ThreadAccountOwnerRejudge",
  "182_ScheduledTaskCheckReportsBroken",
  "183_AccountAsks",
  "184_SendLater",
  "185_ScheduledTaskChecks",
  "186_ThreadNews",
] as const;

const seedSecondRun = (last: number) =>
  Effect.gen(function* () {
    yield* runMigrations({ toMigrationInclusive: 179 });
    const [promptEditors, reportsBroken, ...checks] = scheduledTasksSchema;
    const owners = accountsSchema.filter((object) =>
      ["thread_owner_facts", "thread_owner_causes", "thread_owner_mode"].includes(object.name),
    );
    const steps = [
      createObjects([...owners, promptEditors!]),
      rejudgeThreadOwners,
      createObjects([reportsBroken!]),
      createObjects(accountsSchema.filter((object) => object.name === "account_asks")),
      createObjects(sendLaterSchema),
      createObjects(checks),
      createObjects(threadNewsSchema),
    ];
    yield* Migrator.make({})({
      loader: Migrator.fromRecord(
        Object.fromEntries(
          secondRun.slice(0, last - 179).map((name, index) => [name, steps[index]!]),
        ),
      ),
    });
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO thread_owner_facts VALUES ('work', '{"roots":["company"]}'), ('home', '{"roots":["personal"]}')`;
    yield* sql`INSERT INTO thread_owner_causes VALUES ('work', 'cause')`;
    yield* sql`INSERT INTO thread_owner_mode VALUES (1, 'stop')`;
    if (last >= 183) {
      yield* sql`INSERT INTO account_asks VALUES ('a1', 't1', 'k', 'r', '{}', 'why', 5, 'open', NULL, 'now')`;
    }
    if (last >= 184) {
      yield* sql`INSERT INTO send_later_messages VALUES ('m1', 't1', 2, 1, '{"text":"hi"}', NULL, NULL, 0)`;
    }
    if (last >= 185) {
      yield* sql`INSERT INTO scheduled_task_checks VALUES ('m1', 'task', 'now', 5, 'compare', 'ok', NULL, NULL, '[]', NULL)`;
    }
    if (last >= 186) {
      yield* sql`INSERT INTO thread_news VALUES (1, 't1', 'watch', 's', 'k', 'Merged', 'l', 'now', '{}', 'waiting', NULL, NULL, 0, 0, 0, NULL)`;
    }
  });

describe("fork ledger repair from row 180", () => {
  it.effect.each([181, 182, 183, 184, 185, 186].map((last) => ({ last })))(
    "a ledger ending at $last keeps its rows and gets upstream's own migrations from 180",
    ({ last }) =>
      Effect.gen(function* () {
        yield* seedSecondRun(last);
        const tables = [
          ...ACCOUNT_TABLES,
          ...(last >= 183 ? ["account_asks"] : []),
          ...(last >= 184 ? ["send_later_messages"] : []),
          ...(last >= 185 ? ["scheduled_task_checks"] : []),
          ...(last >= 186 ? ["thread_news"] : []),
        ];
        const before = yield* tableContents(tables);

        assert.deepStrictEqual(yield* runMigrations(), manifestAbove(179));

        assert.deepStrictEqual(yield* ledger, migrationManifest);
        assert.deepStrictEqual(yield* tableContents(tables), before);
        assert.isFalse(yield* hasPendingMigrations());
      }).pipe(Effect.provide(database())),
  );

  it.effect("judges owners again when the ledger ends before that step", () =>
    Effect.gen(function* () {
      yield* seedSecondRun(180);

      yield* runMigrations();

      const contents = yield* tableContents(["thread_owner_facts"]);
      assert.deepStrictEqual(contents, {
        thread_owner_facts: [{ thread_id: "work", facts_json: '{"roots":["company"]}' }],
      });
      assert.isFalse(yield* hasPendingMigrations());
    }).pipe(Effect.provide(database())),
  );

  it("refuses a gap in the rows, and upstream rows mixed with them", () => {
    const upstream179 = migrationManifest
      .filter(([id]) => id <= 179)
      .map(([id, name]) => ({ id, name }));
    const owner = { id: 180, name: "ThreadAccountOwner" };
    const checks = { id: 182, name: "ScheduledTaskCheckReportsBroken" };
    assert.deepStrictEqual(reconciledForkHistory([...upstream179, owner]), upstream179);
    assert.isNull(reconciledForkHistory([...upstream179, owner, checks]));
    assert.isNull(reconciledForkHistory([...upstream179, owner, { id: 185, name: "Upstream" }]));
  });
});

describe("reconciledForkHistory", () => {
  it.each([
    { label: "an empty history", history: [], expected: [] },
    { label: "upstream through 133", history: upstream133, expected: upstream133 },
    { label: "the live fork shape", history: live, expected: upstream133 },
    {
      label: "the live shape with the call output row",
      history: liveWithCallOutput,
      expected: upstream133,
    },
    {
      label: "the call output row alone",
      history: [...upstream133, callOutputRow],
      expected: null,
    },
    {
      label: "the call output row without the coordinator row",
      history: [...upstream133, slackRow, callOutputRow],
      expected: null,
    },
    {
      label: "the call output row without the Slack row",
      history: [...upstream133, coordinatorRow, callOutputRow],
      expected: null,
    },
    { label: "the Slack-only shape", history: [...upstream133, slackRow], expected: upstream133 },
    {
      label: "an upstream name at 134",
      history: [...upstream133, { id: 134, name: "RefreshLinkLabelSearchText" }],
      expected: [...upstream133, { id: 134, name: "RefreshLinkLabelSearchText" }],
    },
    { label: "a fork name at 121", history: renamedAt(121, "SlackLocalCopy"), expected: null },
    {
      label: "the coordinator row alone",
      history: [...upstream133, coordinatorRow],
      expected: null,
    },
    {
      label: "the fork names swapped",
      history: [
        ...upstream133,
        { id: 134, name: "Coordinator" },
        { id: 135, name: "SlackLocalCopy" },
      ],
      expected: null,
    },
    {
      label: "the Slack row above a history that ends at 132",
      history: [...upstream133.slice(0, 132), slackRow],
      expected: null,
    },
    { label: "fork rows and 136", history: [...live, { id: 136, name: "X" }], expected: null },
    {
      label: "fork rows and a mismatched name at 55",
      history: [...renamedAt(55, "Mismatched"), slackRow, coordinatorRow],
      expected: null,
    },
    {
      label: "fork rows and a mismatched name at 133",
      history: [...renamedAt(133, "Mismatched"), slackRow, coordinatorRow],
      expected: null,
    },
  ])("returns the expected history for $label", ({ history, expected }) => {
    assert.deepStrictEqual(reconciledForkHistory(history), expected);
  });

  it("returns a history without fork rows as the same array", () => {
    assert.strictEqual(reconciledForkHistory(upstream133), upstream133);
  });
});

it.layer(NodeServices.layer)("read-only readers of a fork database file", (it) => {
  const writeDatabase = (rows: ReadonlyArray<Row>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const databasePath = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-fork-ledger-" }),
        "statev2.sqlite",
      );
      const db = new NodeSqlite.DatabaseSync(databasePath);
      db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)");
      const insert = db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const row of rows) insert.run(row.id, row.name);
      db.close();
      return databasePath;
    });
  const preflight = (databasePath: string) =>
    runServicePreflight({
      databasePath,
      launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      version: "9.8.7",
    });

  it.effect("reads the live shape as upstream through 133 and the preflight is ready", () =>
    Effect.gen(function* () {
      const databasePath = yield* writeDatabase(live);
      assert.deepStrictEqual(recordedMigrations(databasePath), upstream133);
      assert.strictEqual(databaseMigrationHead(databasePath), migrationManifest.at(-1)![0]);
      assert.deepStrictEqual(preflight(databasePath), {
        status: "ready",
        version: "9.8.7",
        launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
      });
    }),
  );

  it.effect("reads all three fork rows as upstream through 133 and the preflight is ready", () =>
    Effect.gen(function* () {
      const databasePath = yield* writeDatabase(liveWithCallOutput);
      assert.deepStrictEqual(recordedMigrations(databasePath), upstream133);
      assert.strictEqual(databaseMigrationHead(databasePath), migrationManifest.at(-1)![0]);
      assert.strictEqual(preflight(databasePath).status, "ready");
    }),
  );

  it.effect("reads a refused shape raw and the preflight blocks it", () =>
    Effect.gen(function* () {
      const withUnknown = [...live, { id: 136, name: "X" }];
      const unknownPath = yield* writeDatabase(withUnknown);
      assert.deepStrictEqual(recordedMigrations(unknownPath), withUnknown);
      const unknownResult = preflight(unknownPath);
      const reason = unknownResult.status === "blocked" ? unknownResult.reason : "";
      assert.include(reason, "in a shape this build does not recognise");
      assert.include(reason, "136_X");
      assert.notInclude(reason, "newer");

      const misplaced = renamedAt(121, "SlackLocalCopy");
      const databasePath = yield* writeDatabase(misplaced);
      assert.deepStrictEqual(recordedMigrations(databasePath), misplaced);
      const result = preflight(databasePath);
      assert.strictEqual(result.status, "blocked");
      assert.include(result.status === "blocked" ? result.reason : "", "121_SlackLocalCopy");
    }),
  );
});
