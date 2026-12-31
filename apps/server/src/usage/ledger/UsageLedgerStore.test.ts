import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AccountKey } from "@t3tools/contracts/accounts";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  UsageLedgerQuery,
  UsageLedgerResult,
  UsageTokenSplit,
  UsageTotals,
} from "@t3tools/contracts/usageLedger";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import { parseRateTable, priceUsage } from "../usagePricing.ts";
import * as UsageLedgerStore from "./UsageLedgerStore.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const utc = (ms: number) => DateTime.makeUnsafe(ms);
const env = EnvironmentId.make("env-devbox");
const main = AccountKey.make("acct-main");
const spare = AccountKey.make("acct-spare");
const work = AccountKey.make("acct-work");

const testEnv = ServerConfig.layerTest(process.cwd(), { prefix: "t3-usage-ledger-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const ledgerTest = <E>(
  name: string,
  body: () => Effect.Effect<
    void,
    E,
    ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path | Scope.Scope
  >,
) => it.effect(name, () => body().pipe(Effect.scoped, Effect.provide(testEnv)));

const openStore = Effect.map(Layer.build(UsageLedgerStore.layer), (context) =>
  Context.get(context, UsageLedgerStore.UsageLedgerStore),
);

const ledgerPath = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  return (yield* Path.Path).join(stateDir, "usage", "ledger.sqlite");
});

const readLedger = <A>(use: (sql: SqlClient.SqlClient) => Effect.Effect<A, SqlError.SqlError>) =>
  Effect.gen(function* () {
    const filename = yield* ledgerPath;
    return yield* SqlClient.SqlClient.pipe(
      Effect.flatMap(use),
      Effect.provide(NodeSqliteClient.layer({ filename, readonly: true })),
    );
  });

const tokens = (split: Partial<UsageTokenSplit> = {}): UsageTokenSplit => ({
  input: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  cacheRead: 0,
  output: 0,
  reasoning: 0,
  ...split,
});

const record = (
  requestId: string,
  fields: Partial<UsageLedgerStore.LedgerRecord> = {},
): UsageLedgerStore.LedgerRecord => ({
  provider: "claude",
  requestId,
  at: utc(T0),
  model: "claude-sonnet-4-5",
  sessionId: null,
  accountKey: null,
  providerAccountHash: null,
  providerInstanceId: null,
  environmentId: env,
  origin: "transcript",
  source: "thread",
  projectId: null,
  threadId: null,
  initiative: null,
  folder: null,
  tokens: tokens(),
  costUsd: 0,
  costSource: "modelPriced",
  rateModel: null,
  speed: "standard",
  ...fields,
});

const totals = (fields: Partial<UsageTotals> & { readonly tokens?: UsageTokenSplit }) => ({
  tokens: tokens(),
  costUsd: 0,
  costByType: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, other: fields.costUsd ?? 0 },
  requests: 0,
  unpricedRequests: 0,
  sessions: 0,
  activeHours: 0,
  ...fields,
});

const query = (fields: Partial<UsageLedgerQuery> = {}): UsageLedgerQuery => ({
  start: utc(T0),
  end: utc(T0 + DAY),
  bucket: "hour",
  groupBy: "account",
  filter: {},
  compareWithPrevious: false,
  ...fields,
});

interface RecordRow {
  readonly request_id: string;
  readonly at: number;
  readonly account_key: string | null;
  readonly provider_account_hash: string | null;
  readonly origin: string;
  readonly source: string;
  readonly project_id: string | null;
  readonly thread_id: string | null;
  readonly initiative: string | null;
  readonly folder: string | null;
  readonly input_tokens: number;
  readonly cache_write_5m_tokens: number;
  readonly cache_write_1h_tokens: number;
  readonly cache_read_tokens: number;
  readonly output_tokens: number;
  readonly reasoning_tokens: number;
  readonly cost_usd: number;
  readonly cost_source: string;
  readonly speed: string;
}

const readRecords = readLedger(
  (sql) => sql<RecordRow>`
    SELECT request_id, at, account_key, provider_account_hash, origin, source, project_id,
      thread_id, initiative, folder, input_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
      cache_read_tokens, output_tokens, reasoning_tokens, cost_usd, cost_source, speed
    FROM usage_records ORDER BY provider, request_id
  `,
);

const unavailable = (reason: UsageLedgerStore.UsageLedgerUnavailableReason) =>
  new UsageLedgerStore.UsageLedgerUnavailableError({ reason });

ledgerTest(
  "creates the ledger in the state directory's usage folder at format version 1, apart from the main database",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const store = yield* openStore;
      assert.deepStrictEqual(yield* store.status(), { state: "ready", reason: null });
      assert.isTrue(yield* fs.exists(`${config.stateDir}/usage/ledger.sqlite`));
      assert.isFalse(yield* fs.exists(config.dbPath));
      const meta = yield* readLedger(
        (sql) => sql<{ readonly key: string; readonly value: string }>`SELECT key, value FROM meta`,
      );
      assert.deepStrictEqual(meta, [{ key: "format_version", value: "1" }]);
      const migrations = yield* readLedger(
        (sql) => sql`SELECT name FROM sqlite_schema WHERE name = 'effect_sql_migrations'`,
      );
      assert.deepStrictEqual(migrations, []);
    }),
);

ledgerTest("reopening a version 1 ledger keeps its rows and upgrades nothing", () =>
  Effect.gen(function* () {
    yield* Effect.scoped(
      Effect.flatMap(openStore, (store) => store.insertRecords([record("req-1")])),
    );
    const store = yield* openStore;
    assert.deepStrictEqual(yield* store.status(), { state: "ready", reason: null });
    assert.deepStrictEqual(
      (yield* readRecords).map((row) => row.request_id),
      ["req-1"],
    );
  }),
);

ledgerTest("leaves a newer-format ledger unchanged and refuses every read and write", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const filename = yield* ledgerPath;
    yield* fs.makeDirectory(`${config.stateDir}/usage`, { recursive: true });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;
      yield* sql`INSERT INTO meta VALUES ('format_version', '2')`;
      yield* sql`CREATE TABLE usage_records_v2 (anything TEXT)`;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
    const before = yield* fs.readFile(filename);

    yield* Effect.scoped(
      Effect.gen(function* () {
        const store = yield* openStore;
        const refused = unavailable("newerFormat");
        assert.deepStrictEqual(yield* store.status(), {
          state: "unavailable",
          reason: "newerFormat",
        });
        const attempts = [
          store.query(query()),
          store.aliases(),
          store.readCursor("file-1"),
          store.bindingAt(ProviderInstanceId.make("claude-a"), utc(T0)),
          store.limitSamples({ accountKey: main, since: utc(T0) }),
          store.expiredAllowance(utc(T0)),
          store.confirmedLimits(utc(T0)),
          store.recordConfirmedLimit({
            accountKey: main,
            windowId: null,
            modelIds: null,
            confirmedAt: utc(T0),
            until: utc(T0 + HOUR),
          }),
          store.clearConfirmedLimits(main, { windowIds: [], unnamed: true }),
          store.sessionsActiveSince(utc(T0)),
          store.insertRecords([record("req-1")]),
          store.upsertSessions([]),
          store.insertLimitSamples([]),
          store.recordBinding({
            providerInstanceId: ProviderInstanceId.make("claude-a"),
            accountKey: main,
            at: utc(T0),
          }),
          store.learnAlias({
            provider: "claude",
            providerAccountHash: "0123456789abcdef",
            accountKey: main,
            learnedAt: utc(T0),
          }),
          store.fillAccountKey({
            provider: "claude",
            providerAccountHash: "0123456789abcdef",
            accountKey: main,
          }),
          store.writeCursor({
            fileId: "file-1",
            path: "/x",
            resumeOffset: 0,
            guardLength: 0,
            guardHash: 0,
            parserState: undefined,
            mtimeMs: 0,
          }),
          store.repriceModels({ models: ["m"], rates: parseRateTable({}) }),
          store.prune({ recordsBefore: utc(T0), samplesBefore: utc(T0) }),
        ];
        for (const attempt of attempts) {
          assert.deepStrictEqual(yield* Effect.flip(attempt), refused);
        }
      }),
    );

    assert.deepStrictEqual(yield* fs.readFile(filename), before);
    assert.isFalse(yield* fs.exists(`${filename}-wal`));
  }),
);

ledgerTest("leaves a newer-format ledger and its leftover WAL byte-identical", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const filename = yield* ledgerPath;
    yield* fs.makeDirectory(`${config.stateDir}/usage`, { recursive: true });
    const live = `${config.stateDir}/live.sqlite`;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;
      yield* sql`INSERT INTO meta VALUES ('format_version', '2')`;
      // Copied while the connection is open, as a crash leaves them: the stamp is only in the WAL.
      yield* fs.copyFile(live, filename);
      yield* fs.copyFile(`${live}-wal`, `${filename}-wal`);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: live })));
    const database = yield* fs.readFile(filename);
    const wal = yield* fs.readFile(`${filename}-wal`);
    assert.isAbove(wal.length, 0);

    const status = yield* Effect.scoped(Effect.flatMap(openStore, (store) => store.status()));

    assert.deepStrictEqual(status, { state: "unavailable", reason: "newerFormat" });
    assert.deepStrictEqual(yield* fs.readFile(filename), database);
    assert.isTrue(yield* fs.exists(`${filename}-wal`));
    assert.deepStrictEqual(yield* fs.readFile(`${filename}-wal`), wal);
  }),
);

ledgerTest("moves an unreadable ledger aside under a timestamped name and starts a new one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    const filename = yield* ledgerPath;
    const garbage = "this is not a SQLite database\n".repeat(200);
    yield* fs.makeDirectory(`${config.stateDir}/usage`, { recursive: true });
    yield* fs.writeFileString(filename, garbage);

    const logs: Array<unknown> = [];
    const logger = Logger.make(({ message }) => {
      logs.push(message);
    });
    const store = yield* openStore.pipe(
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    );

    assert.deepStrictEqual(yield* store.status(), { state: "ready", reason: null });
    // The test clock starts at the epoch; the stamp is that instant in basic ISO 8601.
    const aside = "ledger.sqlite.unreadable-19700101T000000.000Z";
    assert.deepStrictEqual((yield* fs.readDirectory(`${config.stateDir}/usage`)).toSorted(), [
      "ledger.sqlite",
      "ledger.sqlite-shm",
      "ledger.sqlite-wal",
      aside,
    ]);
    assert.strictEqual(yield* fs.readFileString(`${config.stateDir}/usage/${aside}`), garbage);
    const openFailed = logs.filter((message) => JSON.stringify(message).includes("openFailed"));
    assert.strictEqual(openFailed.length, 1);
    assert.deepStrictEqual(yield* store.insertRecords([record("req-1")]), {
      inserted: 1,
      merged: 0,
    });
    const meta = yield* readLedger(
      (sql) => sql<{ readonly value: string }>`SELECT value FROM meta WHERE key = 'format_version'`,
    );
    assert.deepStrictEqual(meta, [{ value: "1" }]);
  }),
);

ledgerTest("reports openFailed without moving anything when the usage folder cannot exist", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    yield* fs.writeFileString(`${config.stateDir}/usage`, "a file where the folder goes");
    const store = yield* openStore;
    assert.deepStrictEqual(yield* store.status(), { state: "unavailable", reason: "openFailed" });
    assert.deepStrictEqual(yield* Effect.flip(store.query(query())), unavailable("openFailed"));
    assert.strictEqual(
      yield* fs.readFileString(`${config.stateDir}/usage`),
      "a file where the folder goes",
    );
  }),
);

ledgerTest("merges a repeated request into one row with the larger value of each token count", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const first = record("req-1", {
      tokens: tokens({
        input: 100,
        cacheWrite5m: 10,
        cacheWrite1h: 0,
        cacheRead: 500,
        output: 20,
        reasoning: 5,
      }),
      costUsd: 0.5,
    });
    const second = record("req-1", {
      tokens: tokens({
        input: 90,
        cacheWrite5m: 30,
        cacheWrite1h: 4,
        cacheRead: 400,
        output: 25,
        reasoning: 2,
      }),
      costUsd: 0.6,
    });
    assert.deepStrictEqual(yield* store.insertRecords([first]), { inserted: 1, merged: 0 });
    assert.deepStrictEqual(yield* store.insertRecords([second]), { inserted: 0, merged: 1 });
    const rows = yield* readRecords;
    assert.strictEqual(rows.length, 1);
    assert.deepInclude(rows[0], {
      input_tokens: 100,
      cache_write_5m_tokens: 30,
      cache_write_1h_tokens: 4,
      cache_read_tokens: 500,
      output_tokens: 25,
      reasoning_tokens: 5,
      cost_usd: 0.6,
    });

    assert.deepStrictEqual(
      yield* store.insertRecords([
        record("req-2", { tokens: tokens({ input: 1 }) }),
        record("req-2", { tokens: tokens({ input: 3 }) }),
        record("req-2", { provider: "codex", tokens: tokens({ input: 7 }) }),
      ]),
      { inserted: 2, merged: 1 },
    );
    assert.deepStrictEqual(
      (yield* readRecords).map((row) => [row.request_id, row.input_tokens]),
      [
        ["req-1", 100],
        ["req-2", 3],
        ["req-2", 7],
      ],
    );
  }),
);

ledgerTest("a provider-reported cost beats a larger estimate in either insertion order", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const insertBothOrders = (
      name: string,
      a: Partial<UsageLedgerStore.LedgerRecord>,
      b: Partial<UsageLedgerStore.LedgerRecord>,
    ) =>
      Effect.gen(function* () {
        yield* store.insertRecords([record(`${name}-ab`, a), record(`${name}-ba`, b)]);
        yield* store.insertRecords([record(`${name}-ab`, b), record(`${name}-ba`, a)]);
      });
    const estimate = { costUsd: 0.5, costSource: "modelPriced" } as const;
    const reported = { costUsd: 0.4, costSource: "providerReported" } as const;
    yield* insertBothOrders("larger-estimate", estimate, reported);
    yield* insertBothOrders("smaller-estimate", { ...estimate, costUsd: 0.3 }, reported);
    yield* insertBothOrders("two-reported", reported, { ...reported, costUsd: 0.2 });
    yield* insertBothOrders("two-estimates", estimate, { ...estimate, costUsd: 0.6 });

    assert.deepStrictEqual(
      (yield* readRecords).map((row) => [row.request_id, row.cost_usd, row.cost_source]),
      [
        ["larger-estimate-ab", 0.4, "providerReported"],
        ["larger-estimate-ba", 0.4, "providerReported"],
        ["smaller-estimate-ab", 0.4, "providerReported"],
        ["smaller-estimate-ba", 0.4, "providerReported"],
        ["two-estimates-ab", 0.6, "modelPriced"],
        ["two-estimates-ba", 0.6, "modelPriced"],
        ["two-reported-ab", 0.4, "providerReported"],
        ["two-reported-ba", 0.4, "providerReported"],
      ],
    );
  }),
);

ledgerTest("a merged row keeps the faster speed in either insertion order", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const pairs = [
      ["standard", "fast", "fast"],
      ["fast", "standard", "fast"],
      ["standard", "ultrafast", "ultrafast"],
      ["ultrafast", "fast", "ultrafast"],
      ["standard", "standard", "standard"],
    ] as const;
    for (const [index, [first, second]] of pairs.entries()) {
      yield* store.insertRecords([record(`req-${index}`, { speed: first })]);
      yield* store.insertRecords([record(`req-${index}`, { speed: second })]);
    }
    assert.deepStrictEqual(
      (yield* readRecords).map((row) => row.speed),
      pairs.map(([, , kept]) => kept),
    );
  }),
);

ledgerTest(
  "a transcript row and an OTel row for one request merge, keeping the transcript's thread",
  () =>
    Effect.gen(function* () {
      const store = yield* openStore;
      const thread = ThreadId.make("thread-1");
      const project = ProjectId.make("project-rucode");
      yield* store.insertRecords([
        record("req-transcript-first", {
          at: utc(T0 + 1000),
          threadId: thread,
          projectId: project,
          source: "thread",
        }),
      ]);
      yield* store.insertRecords([
        record("req-transcript-first", {
          at: utc(T0),
          origin: "otel",
          source: "unknown",
          providerAccountHash: "0123456789abcdef",
          accountKey: main,
        }),
      ]);

      yield* store.insertRecords([
        record("req-otel-first", {
          origin: "otel",
          source: "terminal",
          threadId: ThreadId.make("thread-from-otel"),
          initiative: "ledger",
          folder: "~/scratch",
          providerAccountHash: "fedcba9876543210",
        }),
      ]);
      yield* store.insertRecords([
        record("req-otel-first", {
          threadId: ThreadId.make("thread-2"),
          projectId: project,
          source: "subagent",
          providerAccountHash: "1111111111111111",
        }),
      ]);

      yield* store.insertRecords([
        record("req-two-otel", { origin: "otel", source: "unknown", accountKey: main }),
      ]);
      yield* store.insertRecords([
        record("req-two-otel", {
          origin: "sdkResult",
          source: "textGeneration",
          accountKey: spare,
        }),
      ]);

      const rows = yield* readRecords;
      assert.deepInclude(rows[2], {
        request_id: "req-two-otel",
        origin: "otel",
        source: "textGeneration",
        account_key: "acct-main",
      });
      assert.deepInclude(rows[0], {
        request_id: "req-otel-first",
        origin: "transcript",
        source: "subagent",
        thread_id: "thread-2",
        initiative: "ledger",
        project_id: "project-rucode",
        folder: null,
        provider_account_hash: "fedcba9876543210",
      });
      assert.deepInclude(rows[1], {
        request_id: "req-transcript-first",
        at: T0,
        origin: "transcript",
        source: "thread",
        thread_id: "thread-1",
        project_id: "project-rucode",
        provider_account_hash: "0123456789abcdef",
        account_key: "acct-main",
      });
    }),
);

ledgerTest("groups by account with totals equal to the sum of the rows", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    yield* store.insertRecords([
      record("a1", { accountKey: main, costUsd: 1, tokens: tokens({ input: 10, output: 1 }) }),
      record("a2", { accountKey: main, costUsd: 2, tokens: tokens({ cacheRead: 20, output: 2 }) }),
      record("b1", {
        accountKey: spare,
        costUsd: 4,
        tokens: tokens({ input: 40, reasoning: 3, output: 4 }),
      }),
      record("n1", { costUsd: 0, costSource: "unpriced", tokens: tokens({ cacheWrite1h: 5 }) }),
      record("w-out", { accountKey: work, at: utc(T0 + DAY), costUsd: 9 }),
    ]);
    const result = yield* store.query(query());
    assert.deepStrictEqual(
      result.totals,
      totals({
        tokens: tokens({ input: 50, cacheRead: 20, cacheWrite1h: 5, output: 7, reasoning: 3 }),
        costUsd: 7,
        requests: 4,
        unpricedRequests: 1,
      }),
    );
    assert.deepStrictEqual(result.groups, [
      {
        key: "acct-spare",
        label: null,
        totals: totals({
          tokens: tokens({ input: 40, reasoning: 3, output: 4 }),
          costUsd: 4,
          requests: 1,
        }),
        latestContextTokens: null,
        compactions: null,
      },
      {
        key: "acct-main",
        label: null,
        totals: totals({
          tokens: tokens({ input: 10, cacheRead: 20, output: 3 }),
          costUsd: 3,
          requests: 2,
        }),
        latestContextTokens: null,
        compactions: null,
      },
      {
        key: "none",
        label: null,
        totals: totals({ tokens: tokens({ cacheWrite1h: 5 }), requests: 1, unpricedRequests: 1 }),
        latestContextTokens: null,
        compactions: null,
      },
    ]);
    assert.strictEqual(result.previousTotals, null);
    assert.deepStrictEqual(result.oldestRecordAt, utc(T0));

    const onlyUnattributed = yield* store.query(query({ filter: { accountKeys: ["none"] } }));
    assert.deepStrictEqual(
      onlyUnattributed.groups.map((group) => group.key),
      ["none"],
    );
    const nothing = yield* store.query(query({ filter: { accountKeys: [] } }));
    assert.deepStrictEqual(nothing.totals, totals({}));
    assert.deepStrictEqual(nothing.groups, []);
  }),
);

ledgerTest("caps 205 thread groups at the 200 costliest plus other", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    yield* store.insertRecords(
      Array.from({ length: 205 }, (_, index) =>
        record(`req-${index}`, {
          threadId: ThreadId.make(`thread-${index}`),
          costUsd: index + 1,
          tokens: tokens({ input: index + 1 }),
        }),
      ),
    );
    const top200 = Array.from({ length: 200 }, (_, index) => `thread-${204 - index}`);
    const asked: Array<ReadonlyArray<string>> = [];
    const result = yield* store.query(query({ groupBy: "thread" }), (groupBy, keys) =>
      groupBy === "thread"
        ? Effect.sync(() => {
            asked.push(keys);
            return new Map(keys.map((key) => [key, `Title of ${key}`]));
          })
        : Effect.die(`labels asked for ${groupBy}`),
    );

    assert.strictEqual(result.groups.length, 201);
    assert.deepStrictEqual(
      result.groups.slice(0, 200).map((group) => group.key),
      top200,
    );
    assert.strictEqual(result.groups[0]?.label, "Title of thread-204");
    assert.deepStrictEqual(result.groups[200], {
      key: "other",
      label: null,
      totals: totals({ tokens: tokens({ input: 15 }), costUsd: 15, requests: 5 }),
      latestContextTokens: null,
      compactions: null,
    });
    // 1 + 2 + ... + 205
    assert.strictEqual(result.totals.costUsd, 21_115);
    assert.strictEqual(
      result.groups.reduce((sum, group) => sum + group.totals.costUsd, 0),
      21_115,
    );
    assert.strictEqual(
      result.groups.reduce((sum, group) => sum + group.totals.requests, 0),
      205,
    );
    assert.deepStrictEqual(asked, [top200]);
  }),
);

ledgerTest(
  "totals the equally long period before start, with session hours clipped to each range",
  () =>
    Effect.gen(function* () {
      const store = yield* openStore;
      yield* store.insertRecords([
        record("cur-start", { at: utc(T0), costUsd: 1 }),
        record("cur-s", { at: utc(T0 + HOUR), costUsd: 2, sessionId: "s-1" }),
        record("cur-end", { at: utc(T0 + DAY), costUsd: 100 }),
        record("prev-s", { at: utc(T0 - HOUR), costUsd: 4, sessionId: "s-1" }),
        record("prev-start", { at: utc(T0 - DAY), costUsd: 8 }),
        record("too-old", { at: utc(T0 - DAY - 1), costUsd: 16 }),
      ]);
      yield* store.upsertSessions([
        {
          provider: "claude",
          sessionId: "s-1",
          threadId: null,
          firstAt: utc(T0 - 2 * HOUR),
          lastAt: utc(T0 + 3 * HOUR),
          latestContextTokens: 1000,
          compactions: 0,
        },
      ]);
      const result = yield* store.query(query({ compareWithPrevious: true }));
      assert.deepStrictEqual(
        result.totals,
        totals({ costUsd: 3, requests: 2, sessions: 1, activeHours: 3 }),
      );
      assert.deepStrictEqual(
        result.previousTotals,
        totals({ costUsd: 12, requests: 2, sessions: 1, activeHours: 2 }),
      );
    }),
);

ledgerTest("a query reads one snapshot while other fibers insert", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const threadRecord = (index: number) =>
      record(`req-${index}`, { threadId: ThreadId.make(`thread-${index}`), costUsd: index + 1 });
    yield* store.insertRecords(Array.from({ length: 205 }, (_, index) => threadRecord(index)));
    const [result] = yield* Effect.all(
      [
        store.query(query({ groupBy: "thread" })),
        ...Array.from({ length: 10 }, (_, index) =>
          store.insertRecords([threadRecord(205 + index)]),
        ),
      ],
      { concurrency: "unbounded" },
    );
    const grouped = result.groups.reduce((sum, group) => sum + group.totals.requests, 0);
    const charted = result.series.flatMap((point) => point.values);
    assert.strictEqual(grouped, result.totals.requests);
    assert.strictEqual(
      result.groups.reduce((sum, group) => sum + group.totals.costUsd, 0),
      result.totals.costUsd,
    );
    assert.strictEqual(
      charted.reduce((sum, value) => sum + value.costUsd, 0),
      result.totals.costUsd,
    );
  }),
);

ledgerTest("day groups clip session hours to the day being grouped and to the range", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    yield* store.insertRecords([
      record("day-1", { at: utc(T0 + 23 * HOUR), sessionId: "s-1", costUsd: 2 }),
      record("day-2", { at: utc(T0 + 25 * HOUR), sessionId: "s-1", costUsd: 1 }),
    ]);
    yield* store.upsertSessions([
      {
        provider: "claude",
        sessionId: "s-1",
        threadId: null,
        firstAt: utc(T0 + 20 * HOUR),
        lastAt: utc(T0 + 29 * HOUR),
        latestContextTokens: null,
        compactions: 0,
      },
    ]);
    const hoursByDay = (result: UsageLedgerResult) =>
      result.groups.map((group) => [group.key, group.totals.sessions, group.totals.activeHours]);

    const whole = yield* store.query(query({ groupBy: "day", end: utc(T0 + 2 * DAY) }));
    assert.deepStrictEqual(hoursByDay(whole), [
      ["2026-12-01", 1, 4],
      ["2026-12-02", 1, 5],
    ]);
    assert.strictEqual(whole.totals.activeHours, 9);

    const narrow = yield* store.query(
      query({ groupBy: "day", start: utc(T0 + 22 * HOUR), end: utc(T0 + 27 * HOUR) }),
    );
    assert.deepStrictEqual(hoursByDay(narrow), [
      ["2026-12-01", 1, 2],
      ["2026-12-02", 1, 3],
    ]);
  }),
);

ledgerTest(
  "days beyond the group limit count a session once and only its hours on those days",
  () =>
    Effect.gen(function* () {
      const store = yield* openStore;
      yield* store.insertRecords(
        Array.from({ length: 202 }, (_, index) =>
          record(`req-${index}`, {
            at: utc(T0 + index * DAY),
            sessionId: "s-long",
            costUsd: index + 1,
          }),
        ),
      );
      yield* store.upsertSessions([
        {
          provider: "claude",
          sessionId: "s-long",
          threadId: null,
          firstAt: utc(T0),
          lastAt: utc(T0 + 202 * DAY),
          latestContextTokens: null,
          compactions: 0,
        },
      ]);
      const result = yield* store.query(query({ groupBy: "day", end: utc(T0 + 202 * DAY) }));
      // The two cheapest days fall under other: 1 + 2 dollars over 2 * 24 hours.
      assert.deepInclude(result.groups[200], {
        key: "other",
        totals: totals({ costUsd: 3, requests: 2, sessions: 1, activeHours: 48 }),
      });
    }),
);

ledgerTest("series with 25 groups carry the 20 costliest plus other in every bucket", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const models = Array.from(
      { length: 25 },
      (_, index) => `model-${String(index).padStart(2, "0")}`,
    );
    yield* store.insertRecords(
      models.flatMap((model, index) => [
        record(`${model}-h0`, {
          model,
          at: utc(T0 + 10),
          costUsd: index + 1,
          tokens: tokens({ input: 1 }),
        }),
        record(`${model}-h1`, {
          model,
          at: utc(T0 + HOUR + 10),
          costUsd: index + 1,
          tokens: tokens({ output: 2 }),
        }),
      ]),
    );
    const result = yield* store.query(query({ groupBy: "model" }));
    const top20 = models.toReversed().slice(0, 20);
    assert.deepStrictEqual(
      result.series.map((point) => point.bucketStart),
      [utc(T0), utc(T0 + HOUR)],
    );
    for (const [bucket, perRecordTokens] of [
      [0, 1],
      [1, 2],
    ] as const) {
      const point = result.series[bucket];
      assert.deepStrictEqual(
        point?.values.map((value) => value.key),
        [...top20, "other"],
      );
      // model-00 .. model-04 cost 1 + 2 + 3 + 4 + 5.
      assert.deepStrictEqual(point?.values.at(-1), {
        key: "other",
        costUsd: 15,
        tokens: 5 * perRecordTokens,
      });
      assert.deepStrictEqual(point?.values[0], {
        key: "model-24",
        costUsd: 25,
        tokens: perRecordTokens,
      });
    }

    const daily = yield* store.query(
      query({ groupBy: "model", bucket: "day", filter: { models: ["model-01", "model-02"] } }),
    );
    assert.deepStrictEqual(daily.series, [
      {
        bucketStart: utc(T0),
        values: [
          { key: "model-02", costUsd: 6, tokens: 3 },
          { key: "model-01", costUsd: 4, tokens: 3 },
        ],
      },
    ]);
  }),
);

ledgerTest("thread and session groups carry the latest context size and compactions", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const thread = ThreadId.make("thread-ctx");
    yield* store.insertRecords([
      record("r1", { threadId: thread, sessionId: "s-old", at: utc(T0 + HOUR) }),
      record("r2", { threadId: thread, sessionId: "s-new", at: utc(T0 + 2 * HOUR) }),
    ]);
    const session = (sessionId: string, lastAt: number, context: number, compactions: number) => ({
      provider: "claude" as const,
      sessionId,
      threadId: thread,
      firstAt: utc(T0 + HOUR),
      lastAt: utc(lastAt),
      latestContextTokens: context,
      compactions,
    });
    yield* store.upsertSessions([
      session("s-old", T0 + HOUR, 50_000, 1),
      session("s-new", T0 + 2 * HOUR, 9_000, 2),
    ]);
    // An older report neither shrinks the span nor replaces the newer context size.
    yield* store.upsertSessions([session("s-new", T0 + HOUR, 70_000, 1)]);

    const byThread = yield* store.query(query({ groupBy: "thread" }));
    assert.deepInclude(byThread.groups[0], {
      key: "thread-ctx",
      latestContextTokens: 9_000,
      compactions: 3,
    });
    const bySession = yield* store.query(query({ groupBy: "session" }));
    assert.deepStrictEqual(
      bySession.groups.map((group) => [group.key, group.latestContextTokens, group.compactions]),
      [
        ["s-new", 9_000, 2],
        ["s-old", 50_000, 1],
      ],
    );
  }),
);

ledgerTest("bindingAt returns the binding valid at a past time after a rebind", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const instance = ProviderInstanceId.make("claude-a");
    const other = ProviderInstanceId.make("claude-b");
    assert.isTrue(
      yield* store.recordBinding({ providerInstanceId: instance, accountKey: main, at: utc(T0) }),
    );
    assert.isFalse(
      yield* store.recordBinding({
        providerInstanceId: instance,
        accountKey: main,
        at: utc(T0 + HOUR),
      }),
    );
    assert.isTrue(
      yield* store.recordBinding({
        providerInstanceId: instance,
        accountKey: spare,
        at: utc(T0 + 2 * HOUR),
      }),
    );
    assert.isTrue(
      yield* store.recordBinding({
        providerInstanceId: instance,
        accountKey: null,
        at: utc(T0 + 3 * HOUR),
      }),
    );
    assert.isFalse(
      yield* store.recordBinding({
        providerInstanceId: instance,
        accountKey: null,
        at: utc(T0 + 4 * HOUR),
      }),
    );
    const expected: ReadonlyArray<readonly [number, AccountKey | null]> = [
      [T0 - 1, null],
      [T0, main],
      [T0 + 2 * HOUR - 1, main],
      [T0 + 2 * HOUR, spare],
      [T0 + 3 * HOUR - 1, spare],
      [T0 + 3 * HOUR, null],
    ];
    for (const [at, key] of expected) {
      assert.strictEqual(yield* store.bindingAt(instance, utc(at)), key, `at ${at - T0}`);
    }
    assert.strictEqual(yield* store.bindingAt(other, utc(T0 + HOUR)), null);
  }),
);

ledgerTest("fillAccountKey keys rows with the hash and no account, leaving set keys alone", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const hash = "0123456789abcdef";
    yield* store.insertRecords([
      record("unkeyed", { providerAccountHash: hash }),
      record("keyed", { providerAccountHash: hash, accountKey: work }),
      record("other-hash", { providerAccountHash: "fedcba9876543210" }),
      record("other-provider", { provider: "codex", providerAccountHash: hash }),
    ]);
    assert.strictEqual(
      yield* store.fillAccountKey({
        provider: "claude",
        providerAccountHash: hash,
        accountKey: main,
      }),
      1,
    );
    assert.deepStrictEqual(
      (yield* readRecords).map((row) => [row.request_id, row.account_key]),
      [
        ["keyed", "acct-work"],
        ["other-hash", null],
        ["unkeyed", "acct-main"],
        ["other-provider", null],
      ],
    );
  }),
);

ledgerTest("learnAlias keeps the first key for a hash and reports a conflict", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const alias = {
      provider: "claude" as const,
      providerAccountHash: "0123456789abcdef",
      learnedAt: utc(T0),
    };
    assert.strictEqual(yield* store.learnAlias({ ...alias, accountKey: main }), "learned");
    assert.strictEqual(yield* store.learnAlias({ ...alias, accountKey: main }), "known");
    assert.strictEqual(yield* store.learnAlias({ ...alias, accountKey: spare }), "conflict");
    assert.strictEqual(
      yield* store.learnAlias({ ...alias, provider: "codex", accountKey: spare }),
      "learned",
    );
    assert.deepStrictEqual(
      (yield* store.aliases()).toSorted((a, b) => a.provider.localeCompare(b.provider)),
      [
        { provider: "claude", providerAccountHash: "0123456789abcdef", accountKey: main },
        { provider: "codex", providerAccountHash: "0123456789abcdef", accountKey: spare },
      ],
    );
  }),
);

ledgerTest("re-pricing changes only modelPriced and unpriced rows of the named model", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const usage = tokens({ input: 1000, output: 100 });
    yield* store.insertRecords([
      record("priced", { model: "model-a", tokens: usage, costUsd: 0.5 }),
      record("reported", {
        model: "model-a",
        tokens: usage,
        costUsd: 0.7,
        costSource: "providerReported",
      }),
      record("unlisted", { model: "model-a", tokens: usage, costUsd: 0, costSource: "unpriced" }),
      record("other-model", { model: "model-b", tokens: usage, costUsd: 0.9 }),
    ]);
    const rates = parseRateTable({
      "model-a": { input_cost_per_token: 2e-6, output_cost_per_token: 1e-5 },
      "model-b": { input_cost_per_token: 1, output_cost_per_token: 1 },
    });
    assert.strictEqual(yield* store.repriceModels({ models: ["model-a"], rates }), 2);
    const rows = new Map((yield* readRecords).map((row) => [row.request_id, row]));
    // 1000 input at $2/M plus 100 output at $10/M.
    assert.closeTo(rows.get("priced")?.cost_usd ?? 0, 0.003, 1e-12);
    assert.strictEqual(rows.get("priced")?.cost_source, "modelPriced");
    assert.closeTo(rows.get("unlisted")?.cost_usd ?? 0, 0.003, 1e-12);
    assert.strictEqual(rows.get("unlisted")?.cost_source, "modelPriced");
    assert.deepInclude(rows.get("reported"), { cost_usd: 0.7, cost_source: "providerReported" });
    assert.deepInclude(rows.get("other-model"), { cost_usd: 0.9, cost_source: "modelPriced" });
    assert.strictEqual(yield* store.repriceModels({ models: ["model-a"], rates }), 0);
  }),
);

const sonnetRates = parseRateTable({
  "model-a": {
    input_cost_per_token: 3e-6,
    output_cost_per_token: 1.5e-5,
    cache_read_input_token_cost: 3e-7,
    cache_creation_input_token_cost: 3.75e-6,
    cache_creation_input_token_cost_above_1hr: 6e-6,
  },
});
const splitUsage = tokens({
  input: 1000,
  cacheRead: 10_000,
  cacheWrite5m: 2000,
  cacheWrite1h: 1000,
  output: 200,
});
// 1000 input at $3/M, 10000 cache reads at $0.30/M, 2000 five-minute writes at $3.75/M plus
// 1000 one-hour writes at $6/M, and 200 output at $15/M.
const SPLIT_COST = { input: 0.003, cacheRead: 0.003, cacheWrite: 0.0135, output: 0.003, other: 0 };
const pricedSplit = (split: UsageTokenSplit = splitUsage) => {
  const priced = priceUsage(sonnetRates, {
    model: "model-a",
    totals: {
      uncachedInputTokens: split.input,
      cachedInputTokens: split.cacheRead,
      cacheCreationTokens: split.cacheWrite5m + split.cacheWrite1h,
      outputTokens: split.output,
      reasoningTokens: split.reasoning,
    },
    cacheCreation1hTokens: split.cacheWrite1h,
    speed: "standard",
    reportedCostUsd: null,
  });
  return { costUsd: priced.costUsd, categoryCostUsd: priced.categoryCostUsd };
};
const assertSplit = (
  actual: UsageTotals["costByType"],
  expected: NonNullable<UsageTotals["costByType"]>,
) => {
  assert.isDefined(actual);
  for (const key of ["input", "cacheRead", "cacheWrite", "output", "other"] as const) {
    assert.closeTo(actual?.[key] ?? Number.NaN, expected[key], 1e-12, key);
  }
};

ledgerTest("a priced record's cost splits by type and the five parts sum to its cost", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    yield* store.insertRecords([
      record("priced", { model: "model-a", tokens: splitUsage, ...pricedSplit() }),
    ]);
    const result = yield* store.query(query());
    assert.closeTo(result.totals.costUsd, 0.0225, 1e-12);
    assertSplit(result.totals.costByType, SPLIT_COST);
    const parts = Object.values(result.totals.costByType ?? {});
    assert.closeTo(
      parts.reduce((total, part) => total + part, 0),
      result.totals.costUsd,
      1e-12,
    );
  }),
);

ledgerTest("a provider-reported record with no split lands entirely in other", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    yield* store.insertRecords([
      record("reported", {
        model: "model-a",
        tokens: splitUsage,
        costUsd: 0.7,
        costSource: "providerReported",
      }),
      record("unpriced", { model: "model-z", costUsd: 0, costSource: "unpriced" }),
    ]);
    const result = yield* store.query(query());
    assert.deepStrictEqual(result.totals.costByType, {
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      other: 0.7,
    });
  }),
);

ledgerTest("a group's cost by type sums its split and unsplit rows", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    yield* store.insertRecords([
      record("a1", { accountKey: main, model: "model-a", tokens: splitUsage, ...pricedSplit() }),
      record("a2", { accountKey: main, model: "model-a", tokens: splitUsage, ...pricedSplit() }),
      record("a3", { accountKey: main, costUsd: 0.5, costSource: "providerReported" }),
      record("b1", { accountKey: spare, costUsd: 1 }),
    ]);
    const result = yield* store.query(query());
    const mainGroup = result.groups.find((group) => group.key === "acct-main");
    assertSplit(mainGroup?.totals.costByType, {
      input: 0.006,
      cacheRead: 0.006,
      cacheWrite: 0.027,
      output: 0.006,
      other: 0.5,
    });
    assertSplit(result.totals.costByType, {
      input: 0.006,
      cacheRead: 0.006,
      cacheWrite: 0.027,
      output: 0.006,
      other: 1.5,
    });
  }),
);

ledgerTest("a merged request's split follows the cost that wins", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const estimate = record("req", { model: "model-a", tokens: splitUsage, ...pricedSplit() });
    const reported = record("req", { costUsd: 0.4, costSource: "providerReported" });
    yield* store.insertRecords([estimate, record("other", { costUsd: 0, costSource: "unpriced" })]);
    yield* store.insertRecords([{ ...estimate, costUsd: 0.001, categoryCostUsd: null }]);
    assertSplit((yield* store.query(query())).totals.costByType, SPLIT_COST);

    yield* store.insertRecords([reported]);
    assert.deepStrictEqual((yield* store.query(query())).totals.costByType, {
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      other: 0.4,
    });
    const columns = yield* readLedger(
      (sql) =>
        sql<{ readonly cost_input_usd: number | null }>`
          SELECT cost_input_usd FROM usage_records WHERE request_id = 'req'
        `,
    );
    assert.strictEqual(columns[0]?.cost_input_usd, null);
  }),
);

ledgerTest("re-pricing fills the split, and a row whose cost is unchanged still gains it", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    yield* store.insertRecords([
      record("stale", { model: "model-a", tokens: splitUsage, costUsd: 0.5 }),
      record("same-cost", {
        model: "model-a",
        tokens: splitUsage,
        costUsd: pricedSplit().costUsd,
      }),
    ]);
    assert.closeTo(
      (yield* store.query(query())).totals.costByType?.other ?? Number.NaN,
      0.5225,
      1e-12,
    );
    assert.strictEqual(yield* store.repriceModels({ models: ["model-a"], rates: sonnetRates }), 2);
    const result = yield* store.query(query());
    assertSplit(result.totals.costByType, {
      input: 0.006,
      cacheRead: 0.006,
      cacheWrite: 0.027,
      output: 0.006,
      other: 0,
    });
    assert.closeTo(result.totals.costUsd, 0.045, 1e-12);
    assert.strictEqual(yield* store.repriceModels({ models: ["model-a"], rates: sonnetRates }), 0);
  }),
);

ledgerTest("re-pricing a multi-call record with unchanged rates keeps the first price tier", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const usage = tokens({ input: 150_000, output: 1000 });
    const rates = parseRateTable({
      tiered: {
        input_cost_per_token: 1e-6,
        output_cost_per_token: 4e-6,
        input_cost_per_token_above_100k_tokens: 2e-6,
        output_cost_per_token_above_100k_tokens: 8e-6,
      },
    });
    const { categoryCostUsd } = priceUsage(rates, {
      model: "tiered",
      totals: {
        uncachedInputTokens: 150_000,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 1000,
        reasoningTokens: 0,
      },
      speed: "standard",
      modelCalls: 2,
      reportedCostUsd: null,
    });
    const turn = record("turn", {
      model: "tiered",
      tokens: usage,
      costUsd: 0.154,
      categoryCostUsd,
      modelCalls: 2,
    });
    yield* store.insertRecords([turn]);
    yield* store.insertRecords([{ ...turn, modelCalls: 1 }]);
    yield* store.insertRecords([
      record("turn", { model: "tiered", tokens: usage, costUsd: 0.154, categoryCostUsd }),
    ]);
    assert.strictEqual(yield* store.repriceModels({ models: ["tiered"], rates }), 0);
    // 75k per call stays under the 100k tier: 150k input at $1/M plus 1k output at $4/M.
    assert.closeTo((yield* readRecords)[0]?.cost_usd ?? 0, 0.154, 1e-12);
  }),
);

ledgerTest("reclaims waits with no reset time without dropping longer confirmed waits", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    const store = yield* openStore;
    const unknown = RunId.make("no-reset");
    const known = RunId.make("known-reset");
    const wait = { until: null, blockedAccountKeys: [main] };
    yield* store.saveMidTurnWait(unknown, wait, null);
    yield* store.saveMidTurnWait(known, wait, utc(T0 + 10 * DAY));
    assert.deepStrictEqual(yield* store.midTurnWait(unknown), wait);
    yield* TestClock.adjust("8 days");
    yield* store.saveMidTurnWait(RunId.make("new"), wait, null);
    assert.isNull(yield* store.midTurnWait(unknown));
    assert.deepStrictEqual(yield* store.midTurnWait(known), wait);
  }),
);

ledgerTest("keeps model limits side by side and clears only the refilled window", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    const store = yield* openStore;
    const a = {
      accountKey: main,
      windowId: "primary",
      modelIds: ["a"],
      confirmedAt: utc(T0),
      until: utc(T0 + DAY),
    };
    const b = { ...a, modelIds: ["b"], until: utc(T0 + HOUR) };
    const c = { ...a, windowId: "secondary" };
    for (const limit of [a, b, c]) yield* store.recordConfirmedLimit(limit);
    assert.deepStrictEqual(yield* store.confirmedLimits(utc(T0)), [a, b, c]);
    yield* store.clearConfirmedLimits(main, { windowIds: ["primary"], unnamed: false });
    assert.deepStrictEqual(yield* store.confirmedLimits(utc(T0)), [c]);
  }),
);

ledgerTest(
  "reopens the later confirmation per account and window and drops expired keys on write",
  () =>
    Effect.gen(function* () {
      const limit = {
        accountKey: main,
        windowId: "seven_day",
        modelIds: null,
        confirmedAt: utc(T0),
        until: utc(T0 + DAY),
      };
      const shorter = { ...limit, until: utc(T0 + HOUR) };
      const unnamed = { ...shorter, windowId: null };
      yield* TestClock.setTime(T0);
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* openStore;
          yield* store.recordConfirmedLimit(shorter);
          yield* store.recordConfirmedLimit(limit);
          yield* store.recordConfirmedLimit(shorter);
          yield* store.recordConfirmedLimit(unnamed);
        }),
      );
      const reopened = yield* openStore;
      assert.deepStrictEqual(yield* reopened.confirmedLimits(utc(T0 + HOUR)), [limit]);
      const meta = readLedger(
        (sql) => sql<{ value: string }>`SELECT value FROM meta WHERE key <> 'format_version'`,
      );
      assert.strictEqual((yield* meta).length, 2);
      yield* TestClock.setTime(T0 + HOUR);
      yield* reopened.recordConfirmedLimit({ ...shorter, accountKey: spare });
      assert.deepStrictEqual(
        (yield* meta).map(({ value }) => JSON.parse(value)),
        [
          {
            accountKey: main,
            windowId: "seven_day",
            modelIds: null,
            confirmedAt: "2026-12-01T00:00:00.000Z",
            until: "2026-12-02T00:00:00.000Z",
          },
        ],
      );
      yield* TestClock.setTime(T0 + DAY);
      yield* reopened.clearConfirmedLimits(spare, { windowIds: ["seven_day"], unnamed: false });
      assert.deepStrictEqual(yield* meta, []);
    }),
);

ledgerTest(
  "reports only sampled, ended account weeks using the last reading strictly before each reset",
  () =>
    Effect.gen(function* () {
      const store = yield* openStore;
      const sample = (
        accountKey: AccountKey,
        windowId: string,
        observed: number,
        usedPercent: number,
        reset: number | null,
      ) => ({
        accountKey,
        windowId,
        observedAt: utc(observed),
        usedPercent,
        resetsAt: reset === null ? null : utc(reset),
        environmentId: env,
      });
      yield* store.insertLimitSamples([
        sample(main, "seven_day", T0 - 1, 78.25, T0),
        sample(main, "seven_day", T0 - HOUR, 96, T0),
        sample(main, "seven_day", T0, 99, T0),
        sample(main, "seven_day", T0 - 14 * DAY - HOUR, 100, T0 - 14 * DAY),
        sample(spare, "secondary", T0 - 15_000, 0, T0),
        sample(work, "primary", T0 - 1, 21, T0),
        sample(work, "five_hour", T0 - 1, 22, T0),
        sample(work, "seven_day_fable", T0 - 1, 23, T0),
        sample(work, "seven_day", T0 - 1, 24, null),
        sample(work, "seven_day", T0 - 2, 25, T0 + 1),
      ]);
      assert.deepStrictEqual(yield* store.expiredAllowance(utc(T0)), [
        { accountKey: main, resetsAt: utc(T0), leftPercent: 21.75, sampleAgeMs: 1 },
        { accountKey: spare, resetsAt: utc(T0), leftPercent: 100, sampleAgeMs: 15_000 },
        { accountKey: main, resetsAt: utc(T0 - 14 * DAY), leftPercent: 0, sampleAgeMs: HOUR },
      ]);
    }),
);

ledgerTest("keeps one Claude week when the reported reset differs by milliseconds", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const reset = T0 + 8 * HOUR;
    const sample = {
      accountKey: main,
      windowId: "seven_day",
      observedAt: utc(reset - HOUR),
      usedPercent: 40,
      resetsAt: utc(reset - 400),
      environmentId: env,
    };
    yield* store.insertLimitSamples([
      sample,
      { ...sample, observedAt: utc(reset - 60_000), usedPercent: 85, resetsAt: utc(reset) },
    ]);
    assert.deepStrictEqual(yield* store.expiredAllowance(utc(reset)), [
      { accountKey: main, resetsAt: utc(reset), leftPercent: 15, sampleAgeMs: 60_000 },
    ]);
    const pruned = yield* store.prune({ recordsBefore: null, samplesBefore: utc(reset + DAY) });
    assert.strictEqual(pruned.samples, 1);
  }),
);

ledgerTest("retains a weekly Codex primary through pruning and excludes a five-hour primary", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const sample = {
      accountKey: main,
      windowId: "primary",
      observedAt: utc(T0 - HOUR),
      usedPercent: 40,
      resetsAt: utc(T0),
      environmentId: env,
    };
    yield* store.insertLimitSamples([
      { ...sample, kind: "weekly" },
      { ...sample, kind: "weekly", observedAt: utc(T0 - 60_000), usedPercent: 85 },
      { ...sample, kind: "session", accountKey: spare },
    ]);
    const expected = [
      { accountKey: main, resetsAt: utc(T0), leftPercent: 15, sampleAgeMs: 60_000 },
    ];
    const reopened = yield* openStore;
    const before = yield* reopened.expiredAllowance(utc(T0));
    const pruned = yield* reopened.prune({ recordsBefore: null, samplesBefore: utc(T0 + DAY) });
    const after = yield* reopened.expiredAllowance(utc(T0 + 36 * DAY));
    assert.deepStrictEqual([before, pruned.samples, after], [expected, 2, expected]);
  }),
);

ledgerTest("keeps only the weekly period when primary changes duration", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const primary = {
      accountKey: main,
      windowId: "primary",
      observedAt: utc(T0 - HOUR),
      usedPercent: 85,
      resetsAt: utc(T0),
      environmentId: env,
    };
    yield* store.insertLimitSamples([
      { ...primary, kind: "weekly" },
      { ...primary, kind: "session", observedAt: utc(T0 + HOUR), resetsAt: utc(T0 + 5 * HOUR) },
    ]);
    assert.deepStrictEqual(yield* store.expiredAllowance(utc(T0 + DAY)), [
      { accountKey: main, resetsAt: utc(T0), leftPercent: 15, sampleAgeMs: HOUR },
    ]);
  }),
);

ledgerTest("pruning keeps rows inside the retention window", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const cutoff = T0;
    yield* store.insertRecords([
      record("old", { at: utc(cutoff - 1), sessionId: "s-old" }),
      record("edge", { at: utc(cutoff) }),
      record("new", { at: utc(cutoff + DAY) }),
    ]);
    const session = (sessionId: string, lastAt: number) => ({
      provider: "claude" as const,
      sessionId,
      threadId: null,
      firstAt: utc(lastAt - HOUR),
      lastAt: utc(lastAt),
      latestContextTokens: null,
      compactions: 0,
    });
    yield* store.upsertSessions([session("s-old", cutoff - 1), session("s-new", cutoff)]);
    const sample = (observedAt: number) => ({
      accountKey: main,
      windowId: "five_hour",
      observedAt: utc(observedAt),
      usedPercent: 10,
      resetsAt: null,
      environmentId: env,
    });
    assert.strictEqual(
      yield* store.insertLimitSamples([sample(cutoff - 2 * DAY), sample(cutoff), sample(cutoff)]),
      2,
    );

    assert.deepStrictEqual(
      yield* store.prune({ recordsBefore: null, samplesBefore: utc(cutoff - DAY) }),
      { records: 0, sessions: 0, samples: 1 },
    );
    assert.deepStrictEqual(
      yield* store.prune({ recordsBefore: utc(cutoff), samplesBefore: utc(cutoff - DAY) }),
      { records: 1, sessions: 1, samples: 0 },
    );
    assert.deepStrictEqual(
      (yield* readRecords).map((row) => row.request_id),
      ["edge", "new"],
    );
    const sessions = yield* readLedger(
      (sql) => sql<{ readonly session_id: string }>`SELECT session_id FROM usage_sessions`,
    );
    assert.deepStrictEqual(sessions, [{ session_id: "s-new" }]);
    assert.deepStrictEqual(yield* store.limitSamples({ accountKey: main, since: utc(0) }), [
      sample(cutoff),
    ]);
  }),
);

ledgerTest("limit samples read back by account, window and time, oldest first", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    const sample = (accountKey: AccountKey, windowId: string, observedAt: number) => ({
      accountKey,
      windowId,
      observedAt: utc(observedAt),
      usedPercent: 40,
      resetsAt: utc(T0 + 5 * HOUR),
      environmentId: env,
    });
    yield* store.insertLimitSamples([
      sample(main, "seven_day", T0 + 2),
      sample(main, "five_hour", T0 + 1),
      sample(main, "five_hour", T0 - 1),
      sample(spare, "five_hour", T0 + 1),
    ]);
    assert.deepStrictEqual(yield* store.limitSamples({ accountKey: main, since: utc(T0) }), [
      sample(main, "five_hour", T0 + 1),
      sample(main, "seven_day", T0 + 2),
    ]);
    assert.deepStrictEqual(
      yield* store.limitSamples({ accountKey: main, windowId: "five_hour", since: utc(T0 - 1) }),
      [sample(main, "five_hour", T0 - 1), sample(main, "five_hour", T0 + 1)],
    );
  }),
);

ledgerTest("sessionsActiveSince reports each session's newest attribution inside the window", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    yield* store.insertRecords([
      record("s1-early", { sessionId: "s-1", at: utc(T0 + 1), accountKey: main }),
      record("s1-late", {
        sessionId: "s-1",
        at: utc(T0 + 5),
        accountKey: spare,
        initiative: "ledger",
        source: "dispatch",
      }),
      record("s2-before", { sessionId: "s-2", at: utc(T0 - 1), accountKey: main }),
      record("no-session", { at: utc(T0 + 2) }),
    ]);
    assert.deepStrictEqual(yield* store.sessionsActiveSince(utc(T0)), [
      {
        provider: "claude",
        sessionId: "s-1",
        lastAt: utc(T0 + 5),
        accountKey: spare,
        threadId: null,
        initiative: "ledger",
        source: "dispatch",
        folder: null,
      },
    ]);
  }),
);

ledgerTest("ingest cursors round-trip and a rewrite replaces the stored position", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    assert.strictEqual(yield* store.readCursor("dev:ino"), null);
    const cursor = {
      fileId: "dev:ino",
      path: "/home/u/.claude/projects/p/s.jsonl",
      resumeOffset: 4096,
      guardLength: 64,
      guardHash: 123_456,
      parserState: { seen: ["a", "b"], depth: 2 },
      mtimeMs: T0,
    };
    yield* store.writeCursor(cursor);
    assert.deepStrictEqual(yield* store.readCursor("dev:ino"), cursor);
    const moved = { ...cursor, resumeOffset: 8192, parserState: undefined, mtimeMs: T0 + 1 };
    yield* store.writeCursor(moved);
    assert.deepStrictEqual(yield* store.readCursor("dev:ino"), moved);
  }),
);
