import { AccountKey } from "@t3tools/contracts/accounts";
import { EnvironmentId, ThreadId, type RunId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type {
  UsageCategoryCost,
  UsageCostSource,
  UsageProviderKind,
} from "@t3tools/contracts/usage";
import {
  ConfirmedLimit,
  USAGE_GROUP_NONE,
  USAGE_GROUP_OTHER,
  USAGE_LEDGER_GROUP_LIMIT,
  USAGE_LEDGER_SERIES_LIMIT,
  type ExpiredAllowance,
  type UsageGroupBy,
  type UsageLedgerFilter,
  type UsageLedgerGroup,
  type UsageLedgerQuery,
  type UsageLedgerResult,
  type UsageRecord,
  type UsageRecordSource,
  type UsageSeriesPoint,
  type UsageTotals,
} from "@t3tools/contracts/usageLedger";
import type { UsageSpeed } from "@t3tools/provider-core/server/usage";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { resetPeriod } from "@t3tools/shared/usageInsights";
import { windowLimitsModel } from "@t3tools/shared/usageLimits";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import type * as Statement from "effect/sql/Statement";

import * as ServerConfig from "../../config.ts";
import { priceUsage, type RateTable } from "../usagePricing.ts";
import {
  applyLedgerUpgrades,
  readFormatVersion,
  USAGE_LEDGER_FORMAT_VERSION,
} from "./ledgerUpgrades.ts";

const LEDGER_FILE = "ledger.sqlite";
// 25 columns per row stays well under SQLite's 32,766 bound parameters per statement.
const INSERT_CHUNK = 500;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
// SQLITE_CORRUPT and SQLITE_NOTADB; node:sqlite reports extended codes whose low byte is the primary code.
const DAMAGED_SQLITE_CODES = new Set([11, 26]);

export const UsageLedgerUnavailableReason = Schema.Literals(["newerFormat", "openFailed"]);
export type UsageLedgerUnavailableReason = typeof UsageLedgerUnavailableReason.Type;

export class UsageLedgerUnavailableError extends Schema.TaggedError<UsageLedgerUnavailableError>()(
  "UsageLedgerUnavailableError",
  { reason: UsageLedgerUnavailableReason },
) {
  override get message(): string {
    return this.reason === "newerFormat"
      ? "The usage ledger was written by a newer RuCode and is read-only to this version."
      : "The usage ledger could not be opened.";
  }
}

/** One folder and time span of records that name no thread. */
export interface LooseSpan {
  readonly key: string;
  readonly folder: string;
  readonly since: number;
  readonly until?: number;
  readonly dispatchOnly?: boolean;
}

export class UsageLedgerStoreError extends Schema.TaggedError<UsageLedgerStoreError>()(
  "UsageLedgerStoreError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Usage ledger operation ${this.operation} failed.`;
  }
}

export type UsageLedgerAvailability =
  | { readonly state: "ready"; readonly reason: null }
  | { readonly state: "unavailable"; readonly reason: UsageLedgerUnavailableReason };

/** A request plus what re-pricing it needs. */
export interface LedgerRecord extends UsageRecord {
  readonly rateModel: string | null;
  readonly speed: UsageSpeed;
  readonly modelCalls?: number;
  /** `priceUsage(...).categoryCostUsd`; absent or null for a cost with no per-category split. */
  readonly categoryCostUsd?: UsageCategoryCost | null;
}

/**
 * `firstAt`/`lastAt` widen the stored span; `compactions` is the session's running count, so
 * the larger value is kept; `latestContextTokens` follows the newer `lastAt`.
 */
export interface LedgerSession {
  readonly provider: UsageProviderKind;
  readonly sessionId: string;
  readonly threadId: ThreadId | null;
  readonly firstAt: DateTime.Utc;
  readonly lastAt: DateTime.Utc;
  readonly latestContextTokens: number | null;
  readonly compactions: number;
}

/** `parserState` must be JSON-serializable. */
export interface LedgerCursor {
  readonly fileId: string;
  readonly path: string;
  readonly resumeOffset: number;
  readonly guardLength: number;
  readonly guardHash: number;
  readonly parserState: unknown;
  readonly mtimeMs: number;
}

export interface LedgerLimitSample {
  readonly accountKey: AccountKey;
  readonly windowId: string;
  readonly kind?: ServerProviderUsageWindow["kind"];
  readonly observedAt: DateTime.Utc;
  readonly usedPercent: number;
  readonly resetsAt: DateTime.Utc | null;
  readonly environmentId: EnvironmentId;
}

export interface LedgerAlias {
  readonly provider: UsageProviderKind;
  readonly providerAccountHash: string;
  readonly accountKey: AccountKey;
}

/** Attribution of a session's newest request inside the window. */
export interface LedgerActiveSession {
  readonly provider: UsageProviderKind;
  readonly sessionId: string;
  readonly lastAt: DateTime.Utc;
  readonly accountKey: AccountKey | null;
  readonly threadId: ThreadId | null;
  readonly initiative: string | null;
  readonly source: UsageRecordSource;
  readonly folder: string | null;
}

export type LedgerLabelGroup = "thread" | "project" | "machine" | "session";

/** Names for group keys the ledger cannot label itself; keys missing from the map stay unlabelled. */
export type UsageLedgerLabelResolver = (
  groupBy: LedgerLabelGroup,
  keys: ReadonlyArray<string>,
) => Effect.Effect<ReadonlyMap<string, string>>;

type Failure = UsageLedgerUnavailableError | UsageLedgerStoreError;

export class UsageLedgerStore extends Context.Service<
  UsageLedgerStore,
  {
    readonly status: () => Effect.Effect<UsageLedgerAvailability>;
    /** Where the last ingest pass that succeeded began; turns ended before it are in the records. */
    readonly readThrough: () => Effect.Effect<DateTime.Utc | null>;
    readonly markReadThrough: (at: DateTime.Utc) => Effect.Effect<void>;
    readonly insertRecords: (
      records: ReadonlyArray<LedgerRecord>,
    ) => Effect.Effect<{ readonly inserted: number; readonly merged: number }, Failure>;
    readonly upsertSessions: (
      sessions: ReadonlyArray<LedgerSession>,
    ) => Effect.Effect<void, Failure>;
    readonly insertLimitSamples: (
      samples: ReadonlyArray<LedgerLimitSample>,
    ) => Effect.Effect<number, Failure>;
    /** Closes the instance's open interval at `at` and opens one for `accountKey` unless it is null. */
    readonly recordBinding: (input: {
      readonly providerInstanceId: ProviderInstanceId;
      readonly accountKey: AccountKey | null;
      readonly at: DateTime.Utc;
    }) => Effect.Effect<boolean, Failure>;
    readonly bindingAt: (
      providerInstanceId: ProviderInstanceId,
      at: DateTime.Utc,
    ) => Effect.Effect<AccountKey | null, Failure>;
    /** The first key learned for a hash stays; a different later key is a logged conflict. */
    readonly learnAlias: (input: {
      readonly provider: UsageProviderKind;
      readonly providerAccountHash: string;
      readonly accountKey: AccountKey;
      readonly learnedAt: DateTime.Utc;
    }) => Effect.Effect<"learned" | "known" | "conflict", Failure>;
    /** Sets the key on rows with this hash and no key; returns how many rows took it. */
    readonly fillAccountKey: (alias: LedgerAlias) => Effect.Effect<number, Failure>;
    readonly aliases: () => Effect.Effect<ReadonlyArray<LedgerAlias>, Failure>;
    readonly readCursor: (fileId: string) => Effect.Effect<LedgerCursor | null, Failure>;
    readonly readCursors: (
      fileIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyMap<string, LedgerCursor>, Failure>;
    readonly writeCursor: (cursor: LedgerCursor) => Effect.Effect<void, Failure>;
    readonly query: (
      query: UsageLedgerQuery,
      labels?: UsageLedgerLabelResolver,
    ) => Effect.Effect<UsageLedgerResult, Failure>;
    /** Spend of each thread that has any; `unpriced` counts its records with no price. */
    readonly threadCosts: (
      wanted: ReadonlyArray<{
        readonly key: string;
        readonly threadId: string;
        readonly since: number;
        readonly until?: number;
      }>,
    ) => Effect.Effect<
      ReadonlyArray<{
        readonly key: string;
        readonly threadId: string;
        readonly usd: number;
        readonly unpriced: number;
      }>,
      Failure
    >;
    /** The folders of records with no thread, from `since` on. */
    readonly looseFolders: (since: number) => Effect.Effect<ReadonlyArray<string>, Failure>;
    /** What the records with no thread in each folder and time span cost, summed by key. */
    readonly looseCosts: (wanted: ReadonlyArray<LooseSpan>) => Effect.Effect<
      ReadonlyArray<{
        readonly key: string;
        readonly usd: number;
        readonly unpriced: number;
        /** The part of `usd` that dispatch's own records make. */
        readonly dispatchUsd: number;
      }>,
      Failure
    >;
    readonly expiredAllowance: (
      now: DateTime.Utc,
    ) => Effect.Effect<ReadonlyArray<ExpiredAllowance>, Failure>;
    readonly confirmedLimits: (
      now: DateTime.Utc,
    ) => Effect.Effect<ReadonlyArray<ConfirmedLimit>, Failure>;
    readonly midTurnWait: (id: RunId) => Effect.Effect<typeof MidTurnWait.Type | null, Failure>;
    readonly saveMidTurnWait: (
      id: RunId,
      wait: typeof MidTurnWait.Type,
      expires: DateTime.Utc | null,
    ) => Effect.Effect<void, Failure>;
    readonly recordConfirmedLimit: (
      limit: ConfirmedLimit,
      failedRunId?: RunId,
    ) => Effect.Effect<void, Failure>;
    readonly clearConfirmedLimits: (
      accountKey: AccountKey,
      windows: { readonly windowIds: ReadonlyArray<string>; readonly unnamed: boolean },
    ) => Effect.Effect<void, Failure>;
    readonly limitSamples: (input: {
      readonly accountKey: AccountKey;
      readonly windowId?: string;
      readonly since: DateTime.Utc;
    }) => Effect.Effect<ReadonlyArray<LedgerLimitSample>, Failure>;
    readonly sessionsActiveSince: (
      since: DateTime.Utc,
    ) => Effect.Effect<ReadonlyArray<LedgerActiveSession>, Failure>;
    /**
     * Sessions with rows under `initiative`, none of them from before `since`. Sessions the registry
     * named as the coordinator are left out: it names one at a time, so it can't confirm them later.
     */
    readonly initiativeSessionsSince: (
      initiative: string,
      since: DateTime.Utc,
    ) => Effect.Effect<ReadonlyArray<string>, Failure>;
    /** Folders of child-tree and fixer-copy rows with no initiative. */
    readonly unlabelledChildTreeFolders: () => Effect.Effect<ReadonlyArray<string>, Failure>;
    /** Labels only rows with no initiative. */
    readonly fillFolderInitiative: (input: {
      readonly folders: ReadonlyArray<string>;
      readonly initiative: string;
    }) => Effect.Effect<void, Failure>;
    /** Labels only the thread's rows from `since` to `until` that have no initiative. */
    readonly fillThreadInitiative: (input: {
      readonly threadId: ThreadId;
      readonly since: DateTime.Utc;
      readonly until: DateTime.Utc;
      readonly initiative: string;
    }) => Effect.Effect<void, Failure>;
    readonly moveSessionInitiative: (input: {
      readonly sessionId: string;
      readonly from: string;
      readonly to: string | null;
    }) => Effect.Effect<void, Failure>;
    /** Prices again the `modelPriced` and `unpriced` rows of each model; returns rows changed. */
    readonly repriceModels: (input: {
      readonly models: ReadonlyArray<string>;
      readonly rates: RateTable;
      readonly overrides?: RateTable;
    }) => Effect.Effect<number, Failure>;
    /** Deletes records and sessions before `recordsBefore` (null keeps them) and samples before `samplesBefore`. */
    readonly prune: (cutoffs: {
      readonly recordsBefore: DateTime.Utc | null;
      readonly samplesBefore: DateTime.Utc;
    }) => Effect.Effect<
      { readonly records: number; readonly sessions: number; readonly samples: number },
      Failure
    >;
  }
>()("t3/usage/ledger/UsageLedgerStore") {}

const isDamagedDatabase = (error: unknown): boolean => {
  const seen = new Set<unknown>();
  let cause: unknown = error;
  while (Predicate.isObject(cause) && !seen.has(cause)) {
    seen.add(cause);
    if (typeof cause.errcode === "number" && DAMAGED_SQLITE_CODES.has(cause.errcode & 0xff)) {
      return true;
    }
    cause = cause.cause ?? cause.reason;
  }
  return false;
};

// Basic ISO 8601 has no colons, which Windows forbids in file names.
const basicIso = (ms: number) =>
  DateTime.formatIso(DateTime.makeUnsafe(ms)).replaceAll("-", "").replaceAll(":", "");

type Opened =
  | { readonly _tag: "ready"; readonly sql: SqlClient.SqlClient }
  | { readonly _tag: "newer" }
  | { readonly _tag: "failed"; readonly cause: PlatformError.PlatformError | SqlError.SqlError };

const isNewerFormat = (version: number) =>
  !Number.isInteger(version) || version > USAGE_LEDGER_FORMAT_VERSION;

// Read-only because closing a writable connection checkpoints a leftover WAL into the file.
const readVersionWithoutWriting = Effect.fn("UsageLedgerStore.readVersionWithoutWriting")(
  function* (filename: string) {
    const fs = yield* FileSystem.FileSystem;
    if (!(yield* fs.exists(filename))) return 0;
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 5000`;
      return yield* readFormatVersion(sql);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename, readonly: true })));
  },
);

const openLedger = Effect.fn("UsageLedgerStore.open")(function* (filename: string) {
  const outer = yield* Effect.scope;
  const scope = yield* Scope.fork(outer);
  const attempt = Effect.gen(function* () {
    if (isNewerFormat(yield* readVersionWithoutWriting(filename))) {
      return { _tag: "newer" } as const;
    }
    const context = yield* Layer.buildWithScope(
      NodeSqliteClient.layer({
        filename,
        writerWorker: true,
        spanAttributes: { "db.name": LEDGER_FILE, "service.name": "t3code-server" },
      }),
      scope,
    );
    const sql = Context.get(context, SqlClient.SqlClient);
    yield* sql`PRAGMA busy_timeout = 5000`;
    yield* sql`PRAGMA journal_mode = WAL`;
    yield* sql`PRAGMA synchronous = NORMAL`;
    yield* sql`PRAGMA temp_store = MEMORY`;
    // Another server may have upgraded the file since the read-only check.
    const { before } = yield* applyLedgerUpgrades(sql);
    if (isNewerFormat(before)) return { _tag: "newer" } as const;
    return { _tag: "ready", sql } as const;
  });
  const opened: Opened = yield* attempt.pipe(
    Effect.catch((cause) => Effect.succeed({ _tag: "failed", cause } as const)),
  );
  if (opened._tag !== "ready") yield* Scope.close(scope, Exit.void);
  return opened;
});

const limitJson = Schema.fromJsonString(Schema.toCodecJson(ConfirmedLimit));
const encodeLimit = Schema.encodeEffect(limitJson);
const decodeLimit = Schema.decodeEffect(limitJson);
const limitKey = ({ accountKey, windowId, modelIds }: ConfirmedLimit) =>
  `confirmedLimit:${JSON.stringify(modelIds === null ? [accountKey, windowId] : [accountKey, windowId, modelIds.toSorted()])}`;

const MidTurnWait = Schema.Struct({
  until: Schema.NullOr(Schema.DateTimeUtc),
  blockedAccountKeys: Schema.Array(AccountKey),
});
const waitJson = Schema.fromJsonString(Schema.toCodecJson(MidTurnWait));
const encodeWait = Schema.encodeEffect(waitJson);
const encodeWindowIds = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeWait = Schema.decodeEffect(waitJson);

// With one max(), SQLite takes rowid and used_percent from the same last pre-reset sample.
// Model windows can share the account reset, so only the plan's own weekly window counts.
const lastWeeklySamples = (sql: SqlClient.SqlClient) => sql`
  SELECT rowid AS id, account_key, resets_at, used_percent, max(observed_at) AS observed_at,
         CAST(round(resets_at / 60000.0) AS INTEGER) AS period
  FROM limit_samples
  WHERE observed_at < resets_at AND (
    window_id IN ('seven_day', 'secondary')
    OR 'weeklyWindow:' || json_array(account_key, window_id, period) IN (SELECT key FROM meta)
  )
  GROUP BY account_key, period
`;

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(stateDir, "usage");
  const filename = path.join(directory, LEDGER_FILE);

  const moveAside = Effect.fn("UsageLedgerStore.moveAside")(function* () {
    const target = `${filename}.unreadable-${basicIso(yield* Clock.currentTimeMillis)}`;
    yield* fs.rename(filename, target);
    for (const suffix of ["-wal", "-shm"]) {
      if (yield* fs.exists(`${filename}${suffix}`)) {
        yield* fs.rename(`${filename}${suffix}`, `${target}${suffix}`);
      }
    }
    return path.basename(target);
  });

  const establish = Effect.gen(function* () {
    const made = yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.result);
    if (made._tag === "Failure") {
      yield* Effect.logWarning("Usage ledger folder could not be created", {
        reason: "openFailed",
        cause: made.failure,
      });
      return { _tag: "unavailable", reason: "openFailed" } as const;
    }
    let opened = yield* openLedger(filename);
    if (opened._tag === "failed" && isDamagedDatabase(opened.cause)) {
      const movedTo = yield* moveAside().pipe(Effect.result);
      if (movedTo._tag === "Success") {
        yield* Effect.logWarning("Usage ledger was unreadable; moved it aside and started anew", {
          reason: "openFailed",
          movedTo: movedTo.success,
        });
        opened = yield* openLedger(filename);
      }
    }
    switch (opened._tag) {
      case "ready":
        return { _tag: "ready", sql: opened.sql } as const;
      case "newer":
        yield* Effect.logWarning("Usage ledger has a newer format; leaving it unchanged", {
          reason: "newerFormat",
        });
        return { _tag: "unavailable", reason: "newerFormat" } as const;
      case "failed":
        yield* Effect.logWarning("Usage ledger could not be opened", {
          reason: "openFailed",
          cause: opened.cause,
        });
        return { _tag: "unavailable", reason: "openFailed" } as const;
    }
  });
  const ledger = yield* establish;

  const availability: UsageLedgerAvailability =
    ledger._tag === "ready"
      ? { state: "ready", reason: null }
      : { state: "unavailable", reason: ledger.reason };
  const status = () => Effect.succeed(availability);
  let readThroughAt: DateTime.Utc | null = null;
  const readThrough = () => Effect.sync(() => readThroughAt);
  const markReadThrough = (at: DateTime.Utc) =>
    Effect.sync(() => {
      readThroughAt = at;
    });

  const withSql = <A>(
    operation: string,
    use: (sql: SqlClient.SqlClient) => Effect.Effect<A, SqlError.SqlError | Schema.SchemaError>,
  ): Effect.Effect<A, Failure> =>
    ledger._tag === "ready"
      ? use(ledger.sql).pipe(
          Effect.mapError((cause) => new UsageLedgerStoreError({ operation, cause })),
        )
      : Effect.fail(new UsageLedgerUnavailableError({ reason: ledger.reason }));

  const changes = (sql: SqlClient.SqlClient) =>
    Effect.map(sql<{ readonly n: number }>`SELECT changes() AS n`, (rows) => rows[0]?.n ?? 0);

  const insertRecords = Effect.fn("UsageLedgerStore.insertRecords")(function* (
    records: ReadonlyArray<LedgerRecord>,
  ) {
    return yield* withSql("insertRecords", (sql) =>
      sql.withTransaction(
        Effect.gen(function* () {
          let inserted = 0;
          let merged = 0;
          for (const chunk of chunks(records)) {
            const seen = new Set<string>();
            const byProvider = new Map<string, Array<string>>();
            for (const record of chunk) {
              const ids = byProvider.get(record.provider) ?? [];
              ids.push(record.requestId);
              byProvider.set(record.provider, ids);
            }
            for (const [provider, ids] of byProvider) {
              const rows = yield* sql<{ readonly request_id: string }>`
                SELECT request_id FROM usage_records
                WHERE provider = ${provider} AND request_id IN ${sql.in(ids)}
              `;
              for (const row of rows) seen.add(`${provider}\0${row.request_id}`);
            }
            for (const record of chunk) {
              const key = `${record.provider}\0${record.requestId}`;
              if (seen.has(key)) merged += 1;
              else {
                inserted += 1;
                seen.add(key);
              }
            }
            yield* sql`
              INSERT INTO usage_records ${sql.insert(Arr.map(chunk, recordRow))}
              ON CONFLICT (provider, request_id) DO UPDATE SET
                at = min(at, excluded.at),
                rate_model = coalesce(rate_model, excluded.rate_model),
                speed = CASE
                  WHEN 'ultrafast' IN (speed, excluded.speed) THEN 'ultrafast'
                  WHEN 'fast' IN (speed, excluded.speed) THEN 'fast'
                  ELSE speed
                END,
                session_id = ${sql.literal(transcriptFirst("session_id"))},
                account_key = coalesce(account_key, excluded.account_key),
                provider_account_hash = coalesce(provider_account_hash, excluded.provider_account_hash),
                provider_instance_id = coalesce(provider_instance_id, excluded.provider_instance_id),
                origin = CASE WHEN excluded.origin = 'transcript' THEN 'transcript' ELSE origin END,
                source = CASE
                  WHEN ${sql.literal(INCOMING_TRANSCRIPT)} THEN excluded.source
                  WHEN source = 'unknown' THEN excluded.source
                  ELSE source
                END,
                project_id = ${sql.literal(transcriptFirst("project_id"))},
                thread_id = ${sql.literal(transcriptFirst("thread_id"))},
                initiative = ${sql.literal(transcriptFirst("initiative"))},
                folder = CASE
                  WHEN ${sql.literal(transcriptFirst("project_id"))} IS NOT NULL THEN NULL
                  ELSE ${sql.literal(transcriptFirst("folder"))}
                END,
                input_tokens = max(input_tokens, excluded.input_tokens),
                cache_write_5m_tokens = max(cache_write_5m_tokens, excluded.cache_write_5m_tokens),
                cache_write_1h_tokens = max(cache_write_1h_tokens, excluded.cache_write_1h_tokens),
                cache_read_tokens = max(cache_read_tokens, excluded.cache_read_tokens),
                output_tokens = max(output_tokens, excluded.output_tokens),
                reasoning_tokens = max(reasoning_tokens, excluded.reasoning_tokens),
                model_calls = coalesce(max(model_calls, excluded.model_calls), model_calls, excluded.model_calls),
                cost_source = CASE WHEN ${sql.literal(INCOMING_COST_WINS)} THEN excluded.cost_source ELSE cost_source END,
                cost_usd = CASE WHEN ${sql.literal(INCOMING_COST_WINS)} THEN excluded.cost_usd ELSE cost_usd END,
                cost_input_usd = CASE WHEN ${sql.literal(INCOMING_COST_WINS)} THEN excluded.cost_input_usd ELSE cost_input_usd END,
                cost_cache_read_usd = CASE WHEN ${sql.literal(INCOMING_COST_WINS)} THEN excluded.cost_cache_read_usd ELSE cost_cache_read_usd END,
                cost_cache_write_usd = CASE WHEN ${sql.literal(INCOMING_COST_WINS)} THEN excluded.cost_cache_write_usd ELSE cost_cache_write_usd END,
                cost_output_usd = CASE WHEN ${sql.literal(INCOMING_COST_WINS)} THEN excluded.cost_output_usd ELSE cost_output_usd END
            `;
          }
          return { inserted, merged };
        }),
      ),
    );
  });

  const upsertSessions = Effect.fn("UsageLedgerStore.upsertSessions")(function* (
    sessions: ReadonlyArray<LedgerSession>,
  ) {
    yield* withSql("upsertSessions", (sql) =>
      sql.withTransaction(
        Effect.forEach(
          chunks(sessions),
          (chunk) => sql`
            INSERT INTO usage_sessions ${sql.insert(
              Arr.map(chunk, (session) => ({
                provider: session.provider,
                session_id: session.sessionId,
                thread_id: session.threadId,
                first_at: DateTime.toEpochMillis(session.firstAt),
                last_at: DateTime.toEpochMillis(session.lastAt),
                latest_context_tokens: session.latestContextTokens,
                compactions: session.compactions,
              })),
            )}
            ON CONFLICT (provider, session_id) DO UPDATE SET
              thread_id = coalesce(excluded.thread_id, thread_id),
              first_at = min(first_at, excluded.first_at),
              last_at = max(last_at, excluded.last_at),
              latest_context_tokens = CASE
                WHEN excluded.last_at >= last_at THEN coalesce(excluded.latest_context_tokens, latest_context_tokens)
                ELSE latest_context_tokens
              END,
              compactions = max(compactions, excluded.compactions)
          `,
          { discard: true },
        ),
      ),
    );
  });

  const insertLimitSamples = Effect.fn("UsageLedgerStore.insertLimitSamples")(function* (
    samples: ReadonlyArray<LedgerLimitSample>,
  ) {
    return yield* withSql("insertLimitSamples", (sql) =>
      sql.withTransaction(
        Effect.gen(function* () {
          let inserted = 0;
          for (const chunk of chunks(samples)) {
            // Codex can reuse a weekly position for a five-hour window in another period.
            const weekly = chunk
              .filter(
                ({ kind, windowId, resetsAt }) =>
                  kind === "weekly" &&
                  resetsAt !== null &&
                  windowLimitsModel({ id: windowId }, null),
              )
              .map(({ accountKey, windowId, resetsAt }) => ({
                key: `weeklyWindow:${JSON.stringify([accountKey, windowId, resetPeriod(resetsAt)])}`,
                value: "1",
              }));
            if (Arr.isArrayNonEmpty(weekly)) {
              yield* sql`INSERT OR IGNORE INTO meta ${sql.insert(weekly)}`;
            }
            yield* sql`
              INSERT OR IGNORE INTO limit_samples ${sql.insert(
                Arr.map(chunk, (sample) => ({
                  account_key: sample.accountKey,
                  window_id: sample.windowId,
                  observed_at: DateTime.toEpochMillis(sample.observedAt),
                  used_percent: sample.usedPercent,
                  resets_at:
                    sample.resetsAt === null ? null : DateTime.toEpochMillis(sample.resetsAt),
                  environment_id: sample.environmentId,
                })),
              )}
            `;
            inserted += yield* changes(sql);
          }
          return inserted;
        }),
      ),
    );
  });

  const recordBinding = Effect.fn("UsageLedgerStore.recordBinding")(function* (input: {
    readonly providerInstanceId: ProviderInstanceId;
    readonly accountKey: AccountKey | null;
    readonly at: DateTime.Utc;
  }) {
    const at = DateTime.toEpochMillis(input.at);
    return yield* withSql("recordBinding", (sql) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const open = yield* sql<{ readonly account_key: string }>`
            SELECT account_key FROM instance_bindings
            WHERE provider_instance_id = ${input.providerInstanceId} AND bound_until IS NULL
            ORDER BY bound_from DESC LIMIT 1
          `;
          if ((open[0]?.account_key ?? null) === input.accountKey) return false;
          yield* sql`
            UPDATE instance_bindings SET bound_until = ${at}
            WHERE provider_instance_id = ${input.providerInstanceId} AND bound_until IS NULL
          `;
          if (input.accountKey !== null) {
            yield* sql`
              INSERT INTO instance_bindings (provider_instance_id, account_key, bound_from, bound_until)
              VALUES (${input.providerInstanceId}, ${input.accountKey}, ${at}, NULL)
              ON CONFLICT (provider_instance_id, bound_from) DO UPDATE SET
                account_key = excluded.account_key,
                bound_until = NULL
            `;
          }
          return true;
        }),
      ),
    );
  });

  const bindingAt = Effect.fn("UsageLedgerStore.bindingAt")(function* (
    providerInstanceId: ProviderInstanceId,
    at: DateTime.Utc,
  ) {
    const ms = DateTime.toEpochMillis(at);
    const rows = yield* withSql(
      "bindingAt",
      (sql) => sql<{ readonly account_key: string }>`
        SELECT account_key FROM instance_bindings
        WHERE provider_instance_id = ${providerInstanceId}
          AND bound_from <= ${ms} AND (bound_until IS NULL OR bound_until > ${ms})
        ORDER BY bound_from DESC LIMIT 1
      `,
    );
    const key = rows[0]?.account_key;
    return key === undefined ? null : AccountKey.make(key);
  });

  const learnAlias = Effect.fn("UsageLedgerStore.learnAlias")(function* (input: {
    readonly provider: UsageProviderKind;
    readonly providerAccountHash: string;
    readonly accountKey: AccountKey;
    readonly learnedAt: DateTime.Utc;
  }) {
    const outcome = yield* withSql("learnAlias", (sql) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const known = yield* sql<{ readonly account_key: string }>`
            SELECT account_key FROM account_aliases
            WHERE provider = ${input.provider} AND provider_account_hash = ${input.providerAccountHash}
          `;
          const existing = known[0]?.account_key;
          if (existing !== undefined) return existing === input.accountKey ? "known" : "conflict";
          yield* sql`
            INSERT INTO account_aliases (provider, provider_account_hash, account_key, learned_at)
            VALUES (${input.provider}, ${input.providerAccountHash}, ${input.accountKey}, ${DateTime.toEpochMillis(input.learnedAt)})
          `;
          return "learned";
        }),
      ),
    );
    if (outcome === "conflict") {
      yield* Effect.logWarning("Provider account is already aliased to another account; kept it", {
        provider: input.provider,
      });
    }
    return outcome;
  });

  const fillAccountKey = Effect.fn("UsageLedgerStore.fillAccountKey")(function* (
    alias: LedgerAlias,
  ) {
    return yield* withSql("fillAccountKey", (sql) =>
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE usage_records SET account_key = ${alias.accountKey}
            WHERE provider = ${alias.provider}
              AND provider_account_hash = ${alias.providerAccountHash}
              AND account_key IS NULL
          `;
          return yield* changes(sql);
        }),
      ),
    );
  });

  const aliases = Effect.fn("UsageLedgerStore.aliases")(function* () {
    const rows = yield* withSql(
      "aliases",
      (sql) =>
        sql<{
          readonly provider: UsageProviderKind;
          readonly provider_account_hash: string;
          readonly account_key: string;
        }>`SELECT provider, provider_account_hash, account_key FROM account_aliases`,
    );
    return rows.map((row): LedgerAlias => ({
      provider: row.provider,
      providerAccountHash: row.provider_account_hash,
      accountKey: AccountKey.make(row.account_key),
    }));
  });

  const readCursor = Effect.fn("UsageLedgerStore.readCursor")(function* (fileId: string) {
    const rows = yield* withSql(
      "readCursor",
      (sql) => sql<{
        readonly path: string;
        readonly resume_offset: number;
        readonly guard_length: number;
        readonly guard_hash: number;
        readonly parser_state: string | null;
        readonly mtime_ms: number;
      }>`
        SELECT path, resume_offset, guard_length, guard_hash, parser_state, mtime_ms
        FROM ingest_cursors WHERE file_id = ${fileId}
      `,
    );
    const row = rows[0];
    if (row === undefined) return null;
    return {
      fileId,
      path: row.path,
      resumeOffset: row.resume_offset,
      guardLength: row.guard_length,
      guardHash: row.guard_hash,
      parserState: row.parser_state === null ? undefined : yield* decodeState(row.parser_state),
      mtimeMs: row.mtime_ms,
    } satisfies LedgerCursor;
  });

  const readCursors = Effect.fn("UsageLedgerStore.readCursors")(function* (
    fileIds: ReadonlyArray<string>,
  ) {
    if (fileIds.length === 0) return new Map<string, LedgerCursor>();
    const rows = yield* withSql(
      "readCursors",
      (sql) => sql<{
        readonly file_id: string;
        readonly path: string;
        readonly resume_offset: number;
        readonly guard_length: number;
        readonly guard_hash: number;
        readonly parser_state: string | null;
        readonly mtime_ms: number;
      }>`
      SELECT file_id, path, resume_offset, guard_length, guard_hash, parser_state, mtime_ms
      FROM ingest_cursors WHERE file_id IN (SELECT value FROM json_each(${JSON.stringify(fileIds)}))
    `,
    );
    const cursors = new Map<string, LedgerCursor>();
    for (const row of rows) {
      cursors.set(row.file_id, {
        fileId: row.file_id,
        path: row.path,
        resumeOffset: row.resume_offset,
        guardLength: row.guard_length,
        guardHash: row.guard_hash,
        parserState: row.parser_state === null ? undefined : yield* decodeState(row.parser_state),
        mtimeMs: row.mtime_ms,
      });
    }
    return cursors;
  });

  const writeCursor = Effect.fn("UsageLedgerStore.writeCursor")(function* (cursor: LedgerCursor) {
    const parserState =
      cursor.parserState === undefined ? null : yield* encodeState(cursor.parserState);
    yield* withSql(
      "writeCursor",
      (sql) => sql`
        INSERT INTO ingest_cursors ${sql.insert({
          file_id: cursor.fileId,
          path: cursor.path,
          resume_offset: cursor.resumeOffset,
          guard_length: cursor.guardLength,
          guard_hash: cursor.guardHash,
          parser_state: parserState,
          mtime_ms: cursor.mtimeMs,
        })}
        ON CONFLICT (file_id) DO UPDATE SET
          path = excluded.path,
          resume_offset = excluded.resume_offset,
          guard_length = excluded.guard_length,
          guard_hash = excluded.guard_hash,
          parser_state = excluded.parser_state,
          mtime_ms = excluded.mtime_ms
      `,
    );
  });

  const query = Effect.fn("UsageLedgerStore.query")(function* (
    input: UsageLedgerQuery,
    labels?: UsageLedgerLabelResolver,
  ) {
    const result = yield* withSql("query", (sql) => sql.withTransaction(runQuery(sql, input)));
    const resolver = labelGroupOf(input.groupBy);
    if (labels === undefined || resolver === null) return result;
    const keys = result.groups
      .map((group) => group.key)
      .filter((key) => key !== USAGE_GROUP_NONE && key !== USAGE_GROUP_OTHER);
    if (keys.length === 0) return result;
    const names = yield* labels(resolver, keys);
    return {
      ...result,
      groups: result.groups.map((group) => {
        const label = names.get(group.key);
        return label === undefined ? group : { ...group, label };
      }),
    } satisfies UsageLedgerResult;
  });

  const expiredAllowance = Effect.fn("UsageLedgerStore.expiredAllowance")(function* (
    now: DateTime.Utc,
  ) {
    const rows = yield* withSql(
      "expiredAllowance",
      (sql) => sql<{
        readonly account_key: string;
        readonly resets_at: number;
        readonly used_percent: number;
        readonly observed_at: number;
      }>`
        SELECT account_key, resets_at, used_percent, observed_at FROM (${lastWeeklySamples(sql)})
        WHERE resets_at <= ${now.epochMilliseconds}
        ORDER BY resets_at DESC, account_key
      `,
    );
    return rows.map((row) => ({
      accountKey: AccountKey.make(row.account_key),
      resetsAt: DateTime.makeUnsafe(row.resets_at),
      leftPercent: 100 - row.used_percent,
      sampleAgeMs: row.resets_at - row.observed_at,
    }));
  });

  const confirmedLimits = Effect.fn("UsageLedgerStore.confirmedLimits")(function* (
    now: DateTime.Utc,
  ) {
    return yield* withSql("confirmedLimits", (sql) =>
      Effect.gen(function* () {
        const rows = yield* sql<{ readonly value: string }>`
          SELECT value FROM meta WHERE key GLOB 'confirmedLimit:*'
            AND json_extract(value, '$.until') > ${DateTime.formatIso(now)}
          ORDER BY key
        `;
        return yield* Effect.forEach(rows, ({ value }) => decodeLimit(value));
      }),
    );
  });

  const dropExpired = (sql: SqlClient.SqlClient, now: DateTime.Utc) => sql`
    DELETE FROM meta WHERE key GLOB 'confirmedLimit:*'
      AND json_extract(value, '$.until') <= ${DateTime.formatIso(now)}
  `;

  const midTurnWait = Effect.fn("UsageLedgerStore.midTurnWait")(function* (id: RunId) {
    return yield* withSql("midTurnWait", (sql) =>
      Effect.gen(function* () {
        const [row] = yield* sql<{
          value: string;
        }>`SELECT value FROM meta WHERE key = ${"midTurnWait:" + id}`;
        return row ? yield* decodeWait(row.value) : null;
      }),
    );
  });
  const saveMidTurnWait = Effect.fn("UsageLedgerStore.saveMidTurnWait")(function* (
    id: RunId,
    wait: typeof MidTurnWait.Type,
    expires: DateTime.Utc | null,
  ) {
    return yield* withSql("saveMidTurnWait", (sql) =>
      Effect.gen(function* () {
        const value = yield* encodeWait(wait);
        const now = yield* DateTime.now;
        const fallback = DateTime.add(now, { days: 7 });
        yield* sql`UPDATE meta SET value = json_set(value, '$.expires', max(${DateTime.formatIso(fallback)}, coalesce(json_extract(value, '$.until'), '')))
          WHERE key GLOB 'midTurnWait:*' AND json_extract(value, '$.expires') IS NULL`;
        yield* sql`DELETE FROM meta WHERE key GLOB 'midTurnWait:*' AND json_extract(value, '$.expires') <= ${DateTime.formatIso(now)}`;
        const expiry = expires ?? DateTime.max(fallback, wait.until ?? now);
        yield* sql`INSERT OR IGNORE INTO meta (key, value) VALUES (${"midTurnWait:" + id}, json_set(${value}, '$.expires', ${DateTime.formatIso(expiry)}))`;
      }),
    );
  });

  const recordConfirmedLimit = Effect.fn("UsageLedgerStore.recordConfirmedLimit")(function* (
    limit: ConfirmedLimit,
    failedRunId?: RunId,
  ) {
    return yield* withSql("recordConfirmedLimit", (sql) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          yield* dropExpired(sql, now);
          if (!DateTime.isGreaterThan(limit.until, now)) return;
          if (failedRunId) {
            // A continuation and the reactor see the same failure, even after a credit has cleared it.
            yield* sql`DELETE FROM meta WHERE key GLOB 'limitFailure:*' AND value <= ${DateTime.formatIso(now)}`;
            const inserted =
              yield* sql`INSERT OR IGNORE INTO meta(key,value) VALUES (${"limitFailure:" + failedRunId},${DateTime.formatIso(limit.until)}) RETURNING key`;
            if (!inserted.length) return;
          }
          const value = yield* encodeLimit(limit);
          yield* sql`
            INSERT INTO meta (key, value) VALUES (${limitKey(limit)}, ${value})
            ON CONFLICT (key) DO UPDATE SET value = excluded.value
            WHERE json_extract(excluded.value, '$.until') > json_extract(meta.value, '$.until')
          `;
        }),
      ),
    );
  });

  const clearConfirmedLimits: UsageLedgerStore["Service"]["clearConfirmedLimits"] = Effect.fn(
    "UsageLedgerStore.clearConfirmedLimits",
  )(function* (accountKey, windows) {
    return yield* withSql("clearConfirmedLimits", (sql) =>
      sql.withTransaction(
        Effect.gen(function* () {
          yield* dropExpired(sql, yield* DateTime.now);
          const ids = yield* encodeWindowIds(windows.windowIds);
          yield* sql`DELETE FROM meta WHERE key GLOB 'confirmedLimit:*'
            AND json_extract(value,'$.accountKey') = ${accountKey}
            AND ((json_extract(value,'$.windowId') IS NULL AND ${windows.unnamed ? 1 : 0}=1)
              OR json_extract(value,'$.windowId') IN (SELECT value FROM json_each(${ids})))`;
        }),
      ),
    );
  });

  const limitSamples = Effect.fn("UsageLedgerStore.limitSamples")(function* (input: {
    readonly accountKey: AccountKey;
    readonly windowId?: string;
    readonly since: DateTime.Utc;
  }) {
    const rows = yield* withSql(
      "limitSamples",
      (sql) => sql<{
        readonly window_id: string;
        readonly observed_at: number;
        readonly used_percent: number;
        readonly resets_at: number | null;
        readonly environment_id: string;
      }>`
        SELECT window_id, observed_at, used_percent, resets_at, environment_id FROM limit_samples
        WHERE account_key = ${input.accountKey}
          AND observed_at >= ${DateTime.toEpochMillis(input.since)}
          ${input.windowId === undefined ? sql`` : sql`AND window_id = ${input.windowId}`}
        ORDER BY observed_at, window_id
      `,
    );
    return rows.map((row): LedgerLimitSample => ({
      accountKey: input.accountKey,
      windowId: row.window_id,
      observedAt: DateTime.makeUnsafe(row.observed_at),
      usedPercent: row.used_percent,
      resetsAt: row.resets_at === null ? null : DateTime.makeUnsafe(row.resets_at),
      environmentId: EnvironmentId.make(row.environment_id),
    }));
  });

  const sessionsActiveSince = Effect.fn("UsageLedgerStore.sessionsActiveSince")(function* (
    since: DateTime.Utc,
  ) {
    // With exactly one max() aggregate, SQLite takes the bare columns from the row holding it.
    const rows = yield* withSql(
      "sessionsActiveSince",
      (sql) => sql<{
        readonly provider: UsageProviderKind;
        readonly session_id: string;
        readonly last_at: number;
        readonly account_key: string | null;
        readonly thread_id: string | null;
        readonly initiative: string | null;
        readonly source: UsageRecordSource;
        readonly folder: string | null;
      }>`
        SELECT provider, session_id, max(at) AS last_at, account_key, thread_id, initiative, source, folder
        FROM usage_records
        WHERE at >= ${DateTime.toEpochMillis(since)} AND session_id IS NOT NULL
        GROUP BY provider, session_id
        ORDER BY last_at DESC
      `,
    );
    return rows.map((row): LedgerActiveSession => ({
      provider: row.provider,
      sessionId: row.session_id,
      lastAt: DateTime.makeUnsafe(row.last_at),
      accountKey: row.account_key === null ? null : AccountKey.make(row.account_key),
      threadId: row.thread_id === null ? null : ThreadId.make(row.thread_id),
      initiative: row.initiative,
      source: row.source,
      folder: row.folder,
    }));
  });

  const initiativeSessionsSince = Effect.fn("UsageLedgerStore.initiativeSessionsSince")(function* (
    initiative: string,
    since: DateTime.Utc,
  ) {
    const rows = yield* withSql(
      "initiativeSessionsSince",
      (sql) => sql<{ readonly session_id: string }>`
        SELECT session_id FROM usage_records
        WHERE initiative = ${initiative} AND session_id IS NOT NULL
        GROUP BY session_id
        HAVING min(at) >= ${DateTime.toEpochMillis(since)} AND max(source = 'coordinator') = 0
      `,
    );
    return rows.map((row) => row.session_id);
  });

  const moveSessionInitiative = Effect.fn("UsageLedgerStore.moveSessionInitiative")(
    function* (input: {
      readonly sessionId: string;
      readonly from: string;
      readonly to: string | null;
    }) {
      yield* withSql(
        "moveSessionInitiative",
        (sql) => sql`
          UPDATE usage_records SET
            initiative = ${input.to},
            source = CASE WHEN ${input.to} IS NULL AND source = 'dispatch' THEN 'terminal' ELSE source END
          WHERE session_id = ${input.sessionId} AND initiative = ${input.from}
        `,
      );
    },
  );

  const unlabelledChildTreeFolders = Effect.fn("UsageLedgerStore.unlabelledChildTreeFolders")(
    function* () {
      // `_` matches either path separator.
      const rows = yield* withSql(
        "unlabelledChildTreeFolders",
        (sql) => sql<{ readonly folder: string }>`
          SELECT DISTINCT folder FROM usage_records
          WHERE initiative IS NULL
            AND (folder LIKE '%dispatch_child-trees_%' OR folder LIKE '%dp-fix-copy-%')
        `,
      );
      return rows.map((row) => row.folder);
    },
  );

  const fillFolderInitiative = Effect.fn("UsageLedgerStore.fillFolderInitiative")(
    function* (input: { readonly folders: ReadonlyArray<string>; readonly initiative: string }) {
      yield* withSql(
        "fillFolderInitiative",
        (sql) => sql`
          UPDATE usage_records SET
            initiative = ${input.initiative},
            source = CASE WHEN source = 'terminal' THEN 'dispatch' ELSE source END
          WHERE initiative IS NULL
            AND folder IN (SELECT value FROM json_each(${JSON.stringify(input.folders)}))
        `,
      );
    },
  );

  const fillThreadInitiative = Effect.fn("UsageLedgerStore.fillThreadInitiative")(
    function* (input: {
      readonly threadId: ThreadId;
      readonly since: DateTime.Utc;
      readonly until: DateTime.Utc;
      readonly initiative: string;
    }) {
      yield* withSql(
        "fillThreadInitiative",
        (sql) => sql`
          UPDATE usage_records SET initiative = ${input.initiative}
          WHERE thread_id = ${input.threadId}
            AND at BETWEEN ${DateTime.toEpochMillis(input.since)} AND ${DateTime.toEpochMillis(input.until)}
            AND initiative IS NULL
        `,
      );
    },
  );

  const repriceModels = Effect.fn("UsageLedgerStore.repriceModels")(function* (input: {
    readonly models: ReadonlyArray<string>;
    readonly rates: RateTable;
    readonly overrides?: RateTable;
  }) {
    let changed = 0;
    for (const model of new Set(input.models)) {
      changed += yield* withSql("repriceModels", (sql) =>
        sql.withTransaction(
          Effect.gen(function* () {
            // Only rows without a provider-reported cost: those keep what the provider billed.
            const rows = yield* sql<RepriceRow>`
              SELECT provider, request_id, model, rate_model, speed, input_tokens,
                cache_write_5m_tokens, cache_write_1h_tokens, cache_read_tokens, output_tokens,
                reasoning_tokens, cost_usd, cost_source, model_calls, cost_input_usd,
                cost_cache_read_usd, cost_cache_write_usd, cost_output_usd
              FROM usage_records
              WHERE model = ${model} AND cost_source IN ('modelPriced', 'unpriced')
            `;
            const updates = rows.flatMap((row) => {
              const priced = priceUsage(input.rates, pricedRecord(row), input.overrides);
              return priced.costUsd === row.cost_usd &&
                priced.costSource === row.cost_source &&
                sameSplit(row, priced.categoryCostUsd)
                ? []
                : [{ row, priced }];
            });
            for (const chunk of chunks(updates)) {
              const values = chunk.map(({ row, priced }) => {
                const split = priced.categoryCostUsd;
                return sql`(${row.provider}, ${row.request_id}, ${priced.costUsd}, ${priced.costSource}, ${split?.input ?? null}, ${split?.cacheRead ?? null}, ${split?.cacheWrite ?? null}, ${split?.output ?? null})`;
              });
              yield* sql`
                WITH repriced (
                  provider, request_id, cost_usd, cost_source,
                  cost_input_usd, cost_cache_read_usd, cost_cache_write_usd, cost_output_usd
                ) AS (
                  VALUES ${sql.csv(values)}
                )
                UPDATE usage_records SET
                  cost_usd = repriced.cost_usd,
                  cost_source = repriced.cost_source,
                  cost_input_usd = repriced.cost_input_usd,
                  cost_cache_read_usd = repriced.cost_cache_read_usd,
                  cost_cache_write_usd = repriced.cost_cache_write_usd,
                  cost_output_usd = repriced.cost_output_usd
                FROM repriced
                WHERE usage_records.provider = repriced.provider
                  AND usage_records.request_id = repriced.request_id
              `;
            }
            return updates.length;
          }),
        ),
      );
    }
    return changed;
  });

  const prune = Effect.fn("UsageLedgerStore.prune")(function* (cutoffs: {
    readonly recordsBefore: DateTime.Utc | null;
    readonly samplesBefore: DateTime.Utc;
  }) {
    return yield* withSql("prune", (sql) =>
      sql.withTransaction(
        Effect.gen(function* () {
          let records = 0;
          let sessions = 0;
          if (cutoffs.recordsBefore !== null) {
            const before = DateTime.toEpochMillis(cutoffs.recordsBefore);
            yield* sql`DELETE FROM usage_records WHERE at < ${before}`;
            records = yield* changes(sql);
            yield* sql`DELETE FROM usage_sessions WHERE last_at < ${before}`;
            sessions = yield* changes(sql);
          }
          yield* sql`
            DELETE FROM limit_samples WHERE observed_at < ${DateTime.toEpochMillis(cutoffs.samplesBefore)}
              AND rowid NOT IN (SELECT id FROM (${lastWeeklySamples(sql)}))
          `;
          const samples = yield* changes(sql);
          return { records, sessions, samples };
        }),
      ),
    );
  });

  const threadCosts = Effect.fn("UsageLedgerStore.threadCosts")(function* (
    wanted: ReadonlyArray<{
      readonly key: string;
      readonly threadId: string;
      readonly since: number;
      readonly until?: number;
    }>,
  ) {
    return yield* withSql(
      "threadCosts",
      (sql) => sql<{
        readonly key: string;
        readonly threadId: string;
        readonly usd: number;
        readonly unpriced: number;
      }>`
        WITH wanted AS (
          SELECT json_extract(value, '$.key') AS key,
            CAST(json_extract(value, '$.threadId') AS TEXT) AS thread_id,
            json_extract(value, '$.since') AS since,
            coalesce(json_extract(value, '$.until'), ${Number.MAX_SAFE_INTEGER}) AS until
          FROM json_each(${JSON.stringify(wanted)})
        )
        SELECT wanted.key AS "key", u.thread_id AS "threadId", sum(u.cost_usd) AS "usd",
          sum(u.cost_source = 'unpriced') AS "unpriced"
        FROM wanted
        CROSS JOIN usage_records u ON u.thread_id = wanted.thread_id
          AND u.at >= wanted.since AND u.at <= wanted.until
        GROUP BY wanted.key, u.thread_id
      `,
    );
  });

  const looseFolders = Effect.fn("UsageLedgerStore.looseFolders")(function* (since: number) {
    const rows = yield* withSql(
      "looseFolders",
      (sql) => sql<{ readonly folder: string }>`
        SELECT DISTINCT folder FROM usage_records
        WHERE thread_id IS NULL AND at >= ${since} AND folder IS NOT NULL
      `,
    );
    return rows.map((row) => row.folder);
  });

  const looseCosts = Effect.fn("UsageLedgerStore.looseCosts")(function* (
    wanted: ReadonlyArray<LooseSpan>,
  ) {
    return yield* withSql(
      "looseCosts",
      (sql) => sql<{
        readonly key: string;
        readonly usd: number;
        readonly unpriced: number;
        readonly dispatchUsd: number;
      }>`
        WITH wanted AS MATERIALIZED (
          -- The cast gives the column text affinity, without which SQLite cannot index the join
          -- and compares every record with every folder.
          SELECT json_extract(value, '$.key') AS key,
            CAST(json_extract(value, '$.folder') AS TEXT) AS folder,
            json_extract(value, '$.since') AS since,
            json_extract(value, '$.until') AS until,
            json_extract(value, '$.dispatchOnly') AS dispatch_only
          FROM json_each(${JSON.stringify(wanted)})
        )
        SELECT wanted.key AS "key", sum(u.cost_usd) AS "usd",
          sum(u.cost_source = 'unpriced') AS "unpriced",
          sum(iif(u.source = 'dispatch', u.cost_usd, 0)) AS "dispatchUsd"
        FROM usage_records u
        CROSS JOIN wanted ON wanted.folder = u.folder
        WHERE u.thread_id IS NULL AND u.at >= wanted.since
          AND (wanted.until IS NULL OR u.at <= wanted.until)
          AND (wanted.dispatch_only IS NOT 1 OR u.source = 'dispatch')
          -- A bound the index on time can use; the one above is per row.
          AND u.at >= (SELECT min(since) FROM wanted)
        GROUP BY wanted.key
      `,
    );
  });

  return UsageLedgerStore.of({
    status,
    readThrough,
    markReadThrough,
    threadCosts,
    looseFolders,
    looseCosts,
    insertRecords,
    upsertSessions,
    insertLimitSamples,
    recordBinding,
    bindingAt,
    learnAlias,
    fillAccountKey,
    aliases,
    readCursor,
    readCursors,
    writeCursor,
    query,
    expiredAllowance,
    confirmedLimits,
    midTurnWait,
    saveMidTurnWait,
    recordConfirmedLimit,
    clearConfirmedLimits,
    limitSamples,
    sessionsActiveSince,
    initiativeSessionsSince,
    unlabelledChildTreeFolders,
    fillFolderInitiative,
    fillThreadInitiative,
    moveSessionInitiative,
    repriceModels,
    prune,
  });
});

export const layer = Layer.effect(UsageLedgerStore, make);

const ParserStateJson = Schema.fromJsonString(Schema.Unknown);
const decodeParserState = Schema.decodeEffect(ParserStateJson);
const encodeParserState = Schema.encodeEffect(ParserStateJson);
const decodeState = (text: string) =>
  decodeParserState(text).pipe(
    Effect.mapError((cause) => new UsageLedgerStoreError({ operation: "readCursor", cause })),
  );
const encodeState = (state: unknown) =>
  encodeParserState(state).pipe(
    Effect.mapError((cause) => new UsageLedgerStoreError({ operation: "writeCursor", cause })),
  );

// A transcript reads attribution from the session itself, so its values beat an OTel or SDK row's;
// otherwise the first value set stays. The account key is never part of this: it only fills.
const INCOMING_TRANSCRIPT = "excluded.origin = 'transcript' AND origin <> 'transcript'";
const transcriptFirst = (column: string) =>
  `CASE WHEN ${INCOMING_TRANSCRIPT} THEN coalesce(excluded.${column}, ${column}) ELSE coalesce(${column}, excluded.${column}) END`;

// What the provider billed beats any estimate, however large; otherwise the larger cost stays.
const INCOMING_COST_WINS = `CASE
  WHEN (excluded.cost_source = 'providerReported') = (cost_source = 'providerReported')
    THEN excluded.cost_usd > cost_usd
  ELSE excluded.cost_source = 'providerReported'
END`;

const chunks = <A>(items: ReadonlyArray<A>) => Arr.chunksOf(items, INSERT_CHUNK);

const recordRow = (record: LedgerRecord) => ({
  provider: record.provider,
  request_id: record.requestId,
  at: DateTime.toEpochMillis(record.at),
  model: record.model,
  rate_model: record.rateModel,
  speed: record.speed,
  session_id: record.sessionId,
  account_key: record.accountKey,
  provider_account_hash: record.providerAccountHash,
  provider_instance_id: record.providerInstanceId,
  environment_id: record.environmentId,
  origin: record.origin,
  source: record.source,
  project_id: record.projectId,
  thread_id: record.threadId,
  initiative: record.initiative,
  folder: record.projectId === null ? record.folder : null,
  input_tokens: record.tokens.input,
  cache_write_5m_tokens: record.tokens.cacheWrite5m,
  cache_write_1h_tokens: record.tokens.cacheWrite1h,
  cache_read_tokens: record.tokens.cacheRead,
  output_tokens: record.tokens.output,
  reasoning_tokens: record.tokens.reasoning,
  cost_usd: record.costUsd,
  cost_source: record.costSource,
  cost_input_usd: record.categoryCostUsd?.input ?? null,
  cost_cache_read_usd: record.categoryCostUsd?.cacheRead ?? null,
  cost_cache_write_usd: record.categoryCostUsd?.cacheWrite ?? null,
  cost_output_usd: record.categoryCostUsd?.output ?? null,
  model_calls: record.modelCalls ?? null,
});

interface RepriceRow {
  readonly provider: string;
  readonly request_id: string;
  readonly model: string;
  readonly rate_model: string | null;
  readonly speed: UsageSpeed;
  readonly input_tokens: number;
  readonly cache_write_5m_tokens: number;
  readonly cache_write_1h_tokens: number;
  readonly cache_read_tokens: number;
  readonly output_tokens: number;
  readonly reasoning_tokens: number;
  readonly cost_usd: number;
  readonly cost_source: UsageCostSource;
  readonly model_calls: number | null;
  readonly cost_input_usd: number | null;
  readonly cost_cache_read_usd: number | null;
  readonly cost_cache_write_usd: number | null;
  readonly cost_output_usd: number | null;
}

const sameSplit = (row: RepriceRow, split: UsageCategoryCost | null) =>
  row.cost_input_usd === (split?.input ?? null) &&
  row.cost_cache_read_usd === (split?.cacheRead ?? null) &&
  row.cost_cache_write_usd === (split?.cacheWrite ?? null) &&
  row.cost_output_usd === (split?.output ?? null);

const pricedRecord = (row: RepriceRow) => ({
  model: row.model,
  ...(row.rate_model === null ? {} : { rateModel: row.rate_model }),
  totals: {
    uncachedInputTokens: row.input_tokens,
    cachedInputTokens: row.cache_read_tokens,
    cacheCreationTokens: row.cache_write_5m_tokens + row.cache_write_1h_tokens,
    outputTokens: row.output_tokens,
    reasoningTokens: row.reasoning_tokens,
  },
  cacheCreation1hTokens: row.cache_write_1h_tokens,
  speed: row.speed,
  ...(row.model_calls === null ? {} : { modelCalls: row.model_calls }),
  reportedCostUsd: null,
});

const GROUP_KEY: Record<UsageGroupBy, string> = {
  account: `coalesce(account_key, '${USAGE_GROUP_NONE}')`,
  model: "model",
  machine: "environment_id",
  project: `coalesce(project_id, folder, '${USAGE_GROUP_NONE}')`,
  thread: `coalesce(thread_id, '${USAGE_GROUP_NONE}')`,
  initiative: `coalesce(initiative, '${USAGE_GROUP_NONE}')`,
  source: "source",
  day: "strftime('%Y-%m-%d', at / 1000, 'unixepoch')",
  session: `coalesce(session_id, '${USAGE_GROUP_NONE}')`,
};

const labelGroupOf = (groupBy: UsageGroupBy): LedgerLabelGroup | null => {
  switch (groupBy) {
    case "thread":
    case "project":
    case "machine":
    case "session":
      return groupBy;
    default:
      return null;
  }
};

interface AggregateRow {
  readonly k: string;
  readonly input: number;
  readonly cache_write_5m: number;
  readonly cache_write_1h: number;
  readonly cache_read: number;
  readonly output: number;
  readonly reasoning: number;
  readonly cost: number;
  readonly cost_input: number;
  readonly cost_cache_read: number;
  readonly cost_cache_write: number;
  readonly cost_output: number;
  readonly requests: number;
  readonly unpriced: number;
  readonly folder_group: number;
  readonly sessions: number;
  readonly active_ms: number;
  readonly latest_context: number | null;
  readonly compactions: number | null;
}

const EMPTY_TOTALS: UsageTotals = {
  tokens: { input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0, reasoning: 0 },
  costUsd: 0,
  costByType: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, other: 0 },
  requests: 0,
  unpricedRequests: 0,
  sessions: 0,
  activeHours: 0,
};

const totalsOf = (row: AggregateRow | undefined): UsageTotals =>
  row === undefined
    ? EMPTY_TOTALS
    : {
        tokens: {
          input: row.input,
          cacheWrite5m: row.cache_write_5m,
          cacheWrite1h: row.cache_write_1h,
          cacheRead: row.cache_read,
          output: row.output,
          reasoning: row.reasoning,
        },
        costUsd: row.cost,
        costByType: {
          input: row.cost_input,
          cacheRead: row.cost_cache_read,
          cacheWrite: row.cost_cache_write,
          output: row.cost_output,
          other: Math.max(
            0,
            row.cost -
              row.cost_input -
              row.cost_cache_read -
              row.cost_cache_write -
              row.cost_output,
          ),
        },
        requests: row.requests,
        unpricedRequests: row.unpriced,
        sessions: row.sessions,
        activeHours: row.active_ms / HOUR_MS,
      };

const runQuery = Effect.fn("UsageLedgerStore.runQuery")(function* (
  sql: SqlClient.SqlClient,
  input: UsageLedgerQuery,
) {
  const startMs = DateTime.toEpochMillis(input.start);
  const endMs = DateTime.toEpochMillis(input.end);
  const key = GROUP_KEY[input.groupBy];
  const filters = filterClauses(sql, input.filter);

  const aggregate = (options: {
    readonly key: string;
    readonly start: number;
    readonly end: number;
    readonly clipToDay?: boolean;
    readonly extra?: Statement.Fragment;
  }) => {
    const dayStart = sql.literal(`(at / ${DAY_MS}) * ${DAY_MS}`);
    const spanStart = options.clipToDay
      ? sql`max(${options.start}, ${dayStart})`
      : sql`${options.start}`;
    const spanEnd = options.clipToDay
      ? sql`min(${options.end}, ${dayStart} + ${DAY_MS})`
      : sql`${options.end}`;
    const where = sql.and([
      sql`at >= ${options.start}`,
      sql`at < ${options.end}`,
      ...filters,
      ...(options.extra === undefined ? [] : [options.extra]),
    ]);
    // With exactly one max() aggregate in spans, SQLite takes latest_context_tokens from its row.
    return sql<AggregateRow>`
      WITH base AS (
        SELECT ${sql.literal(options.key)} AS k, ${spanStart} AS span_start, ${spanEnd} AS span_end, *
        FROM usage_records WHERE ${where}
      ),
      totals AS (
        SELECT k,
          sum(input_tokens) AS input,
          sum(cache_write_5m_tokens) AS cache_write_5m,
          sum(cache_write_1h_tokens) AS cache_write_1h,
          sum(cache_read_tokens) AS cache_read,
          sum(output_tokens) AS output,
          sum(reasoning_tokens) AS reasoning,
          sum(cost_usd) AS cost,
          coalesce(sum(cost_input_usd), 0) AS cost_input,
          coalesce(sum(cost_cache_read_usd), 0) AS cost_cache_read,
          coalesce(sum(cost_cache_write_usd), 0) AS cost_cache_write,
          coalesce(sum(cost_output_usd), 0) AS cost_output,
          count(*) AS requests,
          sum(cost_source = 'unpriced') AS unpriced,
          max(project_id IS NULL AND folder IS NOT NULL) AS folder_group
        FROM base GROUP BY k
      ),
      spans AS (
        SELECT d.k AS k,
          count(DISTINCT d.provider || ':' || d.session_id) AS sessions,
          sum(max(0, min(s.last_at, d.span_end) - max(s.first_at, d.span_start))) AS active_ms,
          max(s.last_at) AS latest_at,
          s.latest_context_tokens AS latest_context,
          sum(s.compactions) AS compactions
        FROM (
          SELECT DISTINCT k, span_start, span_end, provider, session_id
          FROM base WHERE session_id IS NOT NULL
        ) d
        LEFT JOIN usage_sessions s ON s.provider = d.provider AND s.session_id = d.session_id
        GROUP BY d.k
      )
      SELECT totals.*,
        coalesce(spans.sessions, 0) AS sessions,
        coalesce(spans.active_ms, 0) AS active_ms,
        spans.latest_context AS latest_context,
        spans.compactions AS compactions
      FROM totals LEFT JOIN spans ON spans.k = totals.k
      ORDER BY totals.cost DESC, totals.k
    `;
  };

  const overall = yield* aggregate({ key: "''", start: startMs, end: endMs });
  const previous = input.compareWithPrevious
    ? yield* aggregate({ key: "''", start: startMs - (endMs - startMs), end: startMs })
    : null;
  const clipToDay = input.groupBy === "day";
  const grouped = yield* aggregate({ key, start: startMs, end: endMs, clipToDay });

  const top = grouped.slice(0, USAGE_LEDGER_GROUP_LIMIT);
  const contextual = input.groupBy === "thread" || input.groupBy === "session";
  const groups: Array<UsageLedgerGroup> = top.map((row) => {
    const named = row.k !== USAGE_GROUP_NONE;
    return {
      key: row.k,
      label: input.groupBy === "project" && named && row.folder_group === 1 ? row.k : null,
      totals: totalsOf(row),
      latestContextTokens: contextual && named ? row.latest_context : null,
      compactions: contextual && named ? (row.compactions ?? 0) : null,
    };
  });
  if (grouped.length > USAGE_LEDGER_GROUP_LIMIT) {
    const rest = yield* aggregate({
      key: `'${USAGE_GROUP_OTHER}'`,
      start: startMs,
      end: endMs,
      clipToDay,
      extra: sql`${sql.literal(key)} NOT IN ${sql.in(top.map((row) => row.k))}`,
    });
    groups.push({
      key: USAGE_GROUP_OTHER,
      label: null,
      totals: totalsOf(rest[0]),
      latestContextTokens: null,
      compactions: null,
    });
  }

  const bucketMs = input.bucket === "hour" ? HOUR_MS : DAY_MS;
  const seriesKeys = grouped.slice(0, USAGE_LEDGER_SERIES_LIMIT).map((row) => row.k);
  const seriesKey =
    grouped.length > USAGE_LEDGER_SERIES_LIMIT
      ? sql`CASE WHEN ${sql.literal(key)} IN ${sql.in(seriesKeys)} THEN ${sql.literal(key)} ELSE ${sql.literal(`'${USAGE_GROUP_OTHER}'`)} END`
      : sql.literal(key);
  const seriesRows = yield* sql<{
    readonly bucket: number;
    readonly k: string;
    readonly cost: number;
    readonly tokens: number;
  }>`
    SELECT (at / ${sql.literal(String(bucketMs))}) * ${sql.literal(String(bucketMs))} AS bucket,
      ${seriesKey} AS k,
      sum(cost_usd) AS cost,
      sum(input_tokens + cache_write_5m_tokens + cache_write_1h_tokens + cache_read_tokens + output_tokens) AS tokens
    FROM usage_records
    WHERE ${sql.and([sql`at >= ${startMs}`, sql`at < ${endMs}`, ...filters])}
    GROUP BY bucket, k
  `;
  const rank = new Map(seriesKeys.map((k, index) => [k, index]));
  const byBucket = new Map<number, Array<UsageSeriesPoint["values"][number]>>();
  for (const row of seriesRows) {
    const values = byBucket.get(row.bucket) ?? [];
    values.push({ key: row.k, costUsd: row.cost, tokens: row.tokens });
    byBucket.set(row.bucket, values);
  }
  const series = [...byBucket.entries()]
    .toSorted(([a], [b]) => a - b)
    .map(([bucket, values]): UsageSeriesPoint => ({
      bucketStart: DateTime.makeUnsafe(bucket),
      values: values.toSorted(
        (a, b) =>
          (rank.get(a.key) ?? Number.MAX_SAFE_INTEGER) -
          (rank.get(b.key) ?? Number.MAX_SAFE_INTEGER),
      ),
    }));

  const oldest = yield* sql<{
    readonly at: number | null;
  }>`SELECT min(at) AS at FROM usage_records`;
  const oldestAt = oldest[0]?.at ?? null;

  return {
    totals: totalsOf(overall[0]),
    previousTotals: previous === null ? null : totalsOf(previous[0]),
    groups,
    series,
    oldestRecordAt: oldestAt === null ? null : DateTime.makeUnsafe(oldestAt),
  } satisfies UsageLedgerResult;
});

const filterClauses = (sql: SqlClient.SqlClient, filter: UsageLedgerFilter) => {
  const clauses: Array<Statement.Fragment> = [];
  const add = (expression: string, values: ReadonlyArray<string> | undefined) => {
    if (values !== undefined) clauses.push(sql`${sql.literal(expression)} IN ${sql.in(values)}`);
  };
  add(GROUP_KEY.account, filter.accountKeys);
  add(GROUP_KEY.model, filter.models);
  add(GROUP_KEY.machine, filter.environmentIds);
  add(GROUP_KEY.project, filter.projectIds);
  add(GROUP_KEY.thread, filter.threadIds);
  add(GROUP_KEY.initiative, filter.initiatives);
  add(GROUP_KEY.source, filter.sources);
  add(GROUP_KEY.session, filter.sessionIds);
  return clauses;
};
