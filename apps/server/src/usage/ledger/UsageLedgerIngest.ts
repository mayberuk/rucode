// oxlint-disable effecttsgo/node-builtin-import -- The file id must match the dev:ino the transcript reader stamps on its positions.
import * as NodeFSP from "node:fs/promises";

import type {
  AccountKey,
  AccountRegistrySnapshot,
  AccountSignIn,
} from "@t3tools/contracts/accounts";
import { ProjectId, ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageProviderKind } from "@t3tools/contracts/usage";
import type { UsageRecord as ParsedUsageRecord } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as AccountRegistry from "../../accounts/AccountRegistry.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { dispatchInitiativesRoot } from "../../pluginCards/dispatch/liveRegistry.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { mapUsageRecordModel, resolveModelAliases } from "../usageAggregation.ts";
import {
  attributeSessionsToInitiatives,
  listClosedPairs,
  readStoredRowLabels,
  type SessionTranscript,
  type TranscriptCwdCache,
} from "../usageInitiativeAttribution.ts";
import { createOverrideRateTable, priceUsage, type RateTable } from "../usagePricing.ts";
import * as UsageService from "../UsageService.ts";
import {
  listTranscriptFiles,
  readTranscriptRecords,
  type TranscriptFile,
  type TranscriptParseResult,
} from "../usageTranscriptReader.ts";
import {
  attributeRecord,
  recordInstanceId,
  type ProjectRoot,
  type SessionJoin,
} from "./ledgerAttribution.ts";
import { withTranscriptFacts, type FactsFormat, type RecordFacts } from "./transcriptFacts.ts";
import {
  UsageLedgerStore,
  type LedgerCursor,
  type LedgerRecord,
  type LedgerSession,
  type UsageLedgerUnavailableReason,
} from "./UsageLedgerStore.ts";

const INGEST_INTERVAL = Duration.seconds(60);
const FILE_CONCURRENCY = 4;
// Files per attribution batch: the initiative registry and the thread join are read once per batch.
const BATCH_FILES = 32;
const DAY_MS = 86_400_000;
const DETAILED_SAMPLE_RETENTION_DAYS = 35;
const ADVISOR_SUFFIX = ":advisor:";
const UUID_LENGTH = 36;

export interface UsageLedgerIngestStatus {
  readonly state: "ready" | "backfilling" | "unavailable";
  readonly reason: UsageLedgerUnavailableReason | null;
  readonly lastIngestAt: DateTime.Utc | null;
}

export class UsageLedgerIngest extends Context.Service<
  UsageLedgerIngest,
  {
    /** Returns once a pass that started after the call has finished; concurrent calls share one pass. */
    readonly ingestNow: () => Effect.Effect<void>;
    readonly status: () => Effect.Effect<UsageLedgerIngestStatus>;
  }
>()("t3/usage/ledger/UsageLedgerIngest") {}

interface ListedFile extends TranscriptFile {
  readonly source: UsageService.UsageTranscriptDirectory;
  readonly directoryInstanceId: ProviderInstanceId | null;
}

interface ReadFile {
  readonly file: ListedFile;
  readonly fileId: string;
  readonly parsed: TranscriptParseResult;
  readonly facts: FactsFormat | undefined;
}

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const signInKey = (signIn: AccountSignIn, current: AccountKey | null): AccountKey | null => {
  switch (signIn.status) {
    case "mismatch":
      return signIn.observedAccountKey ?? current;
    case "signedIn":
    case "expiring":
      return signIn.accountKey;
    default:
      return current ?? signIn.accountKey;
  }
};

const promptTokens = (record: ParsedUsageRecord) =>
  record.totals.uncachedInputTokens +
  record.totals.cachedInputTokens +
  record.totals.cacheCreationTokens;

// A bound account has one hash, so a second hash under the binding means the sign-in has moved on.
const hasOtherAlias = (
  aliases: ReadonlyMap<string, AccountKey>,
  provider: UsageProviderKind,
  hash: string,
  accountKey: AccountKey,
) => {
  const own = `${provider}\0${hash}`;
  for (const [alias, key] of aliases) {
    if (key === accountKey && alias !== own && alias.startsWith(`${provider}\0`)) return true;
  }
  return false;
};

const codexResponseId = (dedupeKey: string | null): string | null => {
  if (dedupeKey === null) return null;
  try {
    const parsed: unknown = JSON.parse(dedupeKey);
    return Array.isArray(parsed) && typeof parsed[2] === "string" ? parsed[2] : null;
  } catch {
    return null;
  }
};

function requestIdOf(
  record: ParsedUsageRecord,
  facts: RecordFacts | undefined,
  fileId: string,
): string | null {
  switch (record.provider) {
    case "claude": {
      const requestId = facts?.requestId ?? null;
      if (requestId === null) return null;
      const advisor = record.dedupeKey?.indexOf(ADVISOR_SUFFIX) ?? -1;
      return advisor === -1 ? requestId : `${requestId}${record.dedupeKey!.slice(advisor)}`;
    }
    case "codex":
      // A snapshot without a response id is keyed by its own time: a turn holds many requests.
      return (
        codexResponseId(record.dedupeKey) ??
        `codex:${record.sessionId || fileId}:${record.timestampMs}`
      );
    default:
      return (
        record.dedupeKey ??
        `${record.provider}:${record.sessionId || fileId}:${record.timestampMs}:${record.model}`
      );
  }
}

const make = Effect.gen(function* () {
  const store = yield* UsageLedgerStore;
  const usage = yield* UsageService.UsageLedgerInputs;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const registry = yield* AccountRegistry.AccountRegistry;
  const environmentId: EnvironmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const initiativesRoot = yield* dispatchInitiativesRoot;

  const factsFormats = new Map<UsageProviderKind, FactsFormat>();
  const factsFormatFor = (source: UsageService.UsageTranscriptDirectory) => {
    if (source.provider !== "claude" && source.provider !== "codex") return undefined;
    let wrapped = factsFormats.get(source.provider);
    if (wrapped === undefined) {
      wrapped = withTranscriptFacts(source.provider, source.format);
      factsFormats.set(source.provider, wrapped);
    }
    return wrapped;
  };

  const cwdCache: TranscriptCwdCache = new Map();
  const attribute = (sessions: ReadonlyArray<SessionTranscript>) =>
    attributeSessionsToInitiatives(initiativesRoot, sessions, cwdCache).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const warnedPaths = new Set<string>();
  let backfilled = false;
  let releasedClosedPairs = false;
  let filledChildTrees = false;
  let lastIngestAt: DateTime.Utc | null = null;
  let lastPruneAtMs: number | null = null;
  let pricedWith: { readonly rates: RateTable; readonly overrides: string } | null = null;

  const bindingLock = yield* Semaphore.make(1);
  let boundInstances = new Set<ProviderInstanceId>();

  const syncBindings = Effect.fn("UsageLedgerIngest.syncBindings")(
    function* (snapshot: AccountRegistrySnapshot) {
      const at = yield* DateTime.now;
      const seen = new Set<ProviderInstanceId>();
      for (const signIn of snapshot.signIns) {
        seen.add(signIn.instanceId);
        const current = yield* store.bindingAt(signIn.instanceId, at);
        const next = signInKey(signIn, current);
        if (next !== current) {
          yield* store.recordBinding({
            providerInstanceId: signIn.instanceId,
            accountKey: next,
            at,
          });
        }
      }
      for (const instanceId of boundInstances) {
        if (!seen.has(instanceId)) {
          yield* store.recordBinding({ providerInstanceId: instanceId, accountKey: null, at });
        }
      }
      boundInstances = seen;
    },
    bindingLock.withPermits(1),
    Effect.catch((cause) => Effect.logWarning("Could not record account bindings", { cause })),
  );

  const currentSnapshot = registry.subscribe().pipe(Stream.take(1), Stream.runHead);

  const readProjects = sql<{ readonly project_id: string; readonly workspace_root: string }>`
    SELECT project_id, workspace_root FROM projection_projects WHERE deleted_at IS NULL
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows): ReadonlyArray<ProjectRoot> =>
      rows.map((row) => ({
        projectId: ProjectId.make(row.project_id),
        workspaceRoot: row.workspace_root,
      })),
    ),
    Effect.catch((cause) =>
      Effect.logWarning("Could not read projects for usage attribution", { cause }).pipe(
        Effect.as([]),
      ),
    ),
  );

  // Provider threads name the native session; run attempts keep it when a provider thread is reused.
  const joinSessions = Effect.fn("UsageLedgerIngest.joinSessions")(function* (
    sessionIds: ReadonlyArray<string>,
  ) {
    const joins = new Map<string, SessionJoin>();
    if (sessionIds.length === 0) return joins;
    const rows = yield* sql<{
      readonly native_id: string;
      readonly thread_id: string;
      readonly project_id: string | null;
      readonly instance_id: string | null;
    }>`
      SELECT joined.native_id, joined.thread_id, thread.project_id, joined.instance_id
      FROM (
        SELECT json_extract(payload_json, '$.nativeThreadRef.nativeId') AS native_id, thread_id,
          json_extract(payload_json, '$.providerInstanceId') AS instance_id, 0 AS preference, rowid AS ord
        FROM orchestration_v2_projection_provider_threads WHERE thread_id IS NOT NULL
        UNION ALL
        SELECT json_extract(payload_json, '$.nativeThreadId'), thread_id,
          json_extract(payload_json, '$.providerInstanceId'), 1, rowid
        FROM orchestration_v2_projection_run_attempts
      ) AS joined
      JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = joined.thread_id
      WHERE joined.native_id IN (SELECT value FROM json_each(${encodeIds(sessionIds)}))
      ORDER BY joined.preference, joined.ord DESC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.catch((cause) =>
        Effect.logWarning("Could not join usage sessions to threads", { cause }).pipe(
          Effect.as([]),
        ),
      ),
    );
    for (const row of rows) {
      if (joins.has(row.native_id)) continue;
      joins.set(row.native_id, {
        threadId: ThreadId.make(row.thread_id),
        projectId: row.project_id === null ? null : ProjectId.make(row.project_id),
        providerInstanceId:
          row.instance_id === null ? null : ProviderInstanceId.make(row.instance_id),
      });
    }
    return joins;
  });

  const listFiles = Effect.fn("UsageLedgerIngest.listFiles")(function* (sinceMs: number) {
    const sources = yield* usage
      .transcriptSources()
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not resolve usage transcript folders", { cause }).pipe(
            Effect.as([]),
          ),
        ),
      );
    const listings = new Map<string, UsageService.UsageTranscriptDirectory>();
    for (const source of sources) {
      const listingKey = `${source.provider}\0${source.dir}\0${source.fileName ?? ""}`;
      if (!listings.has(listingKey)) listings.set(listingKey, source);
    }
    const seenPaths = new Set<string>();
    const files: Array<ListedFile> = [];
    for (const source of listings.values()) {
      const listed = yield* Effect.promise(() =>
        listTranscriptFiles(
          [source.dir],
          sinceMs,
          source.fileName === undefined ? undefined : { fileName: source.fileName },
        ),
      );
      const directoryInstanceId = source.instanceCount === 1 ? source.instanceId : null;
      for (const file of listed.files) {
        if (seenPaths.has(file.path)) continue;
        seenPaths.add(file.path);
        files.push({ ...file, source, directoryInstanceId });
      }
    }
    return files.toSorted((a, b) => a.mtimeMs - b.mtimeMs);
  });

  const readFile = Effect.fnUntraced(function* (
    file: ListedFile,
    fileId: string,
    cursor: LedgerCursor | null,
  ) {
    const compressed = file.path.endsWith(".jsonl.zst");
    if (
      cursor !== null &&
      cursor.mtimeMs === file.mtimeMs &&
      (compressed || cursor.resumeOffset === file.size)
    ) {
      return null;
    }
    const facts = factsFormatFor(file.source);
    const format = facts?.format ?? file.source.format;
    const parsed = yield* Effect.promise(() =>
      readTranscriptRecords(
        file.path,
        format,
        cursor === null
          ? undefined
          : {
              fileId,
              resumeOffset: cursor.resumeOffset,
              guardLength: cursor.guardLength,
              guardHash: cursor.guardHash,
              state: cursor.parserState ?? null,
            },
      ),
    );
    yield* Effect.yieldNow;
    if (parsed === null) {
      if (!warnedPaths.has(file.path)) {
        warnedPaths.add(file.path);
        yield* Effect.logWarning(
          "Skipped a usage transcript that could not be read; retrying next pass",
          {
            path: file.path,
          },
        );
      }
      return null;
    }
    warnedPaths.delete(file.path);
    return { file, fileId, parsed, facts } satisfies ReadFile;
  });

  const ingestBatch = Effect.fn("UsageLedgerIngest.ingestBatch")(function* (
    files: ReadonlyArray<ReadFile>,
    context: {
      readonly rates: RateTable;
      readonly overrides: RateTable;
      readonly modelAliases: ReadonlyMap<string, string>;
      readonly projects: ReadonlyArray<ProjectRoot>;
      readonly aliases: Map<string, AccountKey>;
      readonly sinceMs: number;
    },
  ) {
    const sessionIds = new Set<string>();
    const transcripts = new Map<string, string>();
    for (const { file, parsed } of files) {
      for (const record of parsed.records) {
        if (record.sessionId.length === 0) continue;
        sessionIds.add(record.sessionId);
        if (!transcripts.has(record.sessionId)) transcripts.set(record.sessionId, file.path);
      }
    }
    const joins = yield* joinSessions([...sessionIds]);
    const initiatives = yield* attribute(
      [...transcripts].map(([sessionId, transcriptPath]) => ({ sessionId, transcriptPath })),
    );

    const resolvedSpeeds = yield* usage.resolveServiceTiers(
      files.flatMap(({ parsed }) =>
        parsed.records.filter(
          (record) =>
            record.timestampMs >= context.sinceMs &&
            record.unresolvedServiceTierTurnId !== undefined,
        ),
      ),
    );

    const now = yield* DateTime.now;
    const records: Array<LedgerRecord> = [];
    const sessions = new Map<string, LedgerSession>();
    const contextAt = new Map<string, DateTime.Utc>();
    const learned: Array<{ readonly provider: UsageProviderKind; readonly hash: string }> = [];
    let withoutRequestId = 0;

    for (const { file, fileId, parsed, facts } of files) {
      const endFacts = facts?.decodeFacts(parsed.position.state) ?? null;
      // An owner line written after a session's first requests still names their account.
      const fileHash =
        parsed.records.map((record) => facts?.factsOf(record)?.providerAccountHash).find(Boolean) ??
        endFacts?.providerAccountHash ??
        null;
      for (const record of parsed.records) {
        // Pruned history must not return when a rewritten file is read from its start.
        if (record.timestampMs < context.sinceMs) continue;
        const recordFacts = facts?.factsOf(record);
        const requestId = requestIdOf(record, recordFacts, fileId);
        if (requestId === null) {
          withoutRequestId += 1;
          continue;
        }
        const at = DateTime.makeUnsafe(record.timestampMs);
        const hash = recordFacts?.providerAccountHash ?? fileHash;
        const session =
          record.sessionId.length === 0 ? null : (joins.get(record.sessionId) ?? null);
        const aliasKey =
          hash === null ? null : (context.aliases.get(`${record.provider}\0${hash}`) ?? null);
        const instanceId = recordInstanceId({
          session,
          directoryInstanceId: file.directoryInstanceId,
        });
        const bindingKey =
          aliasKey === null && instanceId !== null ? yield* store.bindingAt(instanceId, at) : null;
        const attribution = attributeRecord({
          origin: "transcript",
          textGeneration: false,
          aliasAccountKey: aliasKey,
          bindingAccountKey: bindingKey,
          session,
          directoryInstanceId: file.directoryInstanceId,
          sidechain: recordFacts?.sidechain ?? false,
          initiative: initiatives.get(record.sessionId) ?? null,
          otel: null,
          cwd: recordFacts?.cwd ?? endFacts?.cwd ?? null,
          projects: context.projects,
          homeDirectory,
        });
        if (
          aliasKey === null &&
          bindingKey !== null &&
          hash !== null &&
          !hasOtherAlias(context.aliases, record.provider, hash, bindingKey)
        ) {
          const outcome = yield* store.learnAlias({
            provider: record.provider,
            providerAccountHash: hash,
            accountKey: bindingKey,
            learnedAt: now,
          });
          if (outcome === "learned") {
            context.aliases.set(`${record.provider}\0${hash}`, bindingKey);
            learned.push({ provider: record.provider, hash });
          }
        }
        const speed = resolvedSpeeds.get(record) ?? record.speed;
        const mapped = mapUsageRecordModel(
          { ...record, speed },
          {
            rates: context.rates,
            modelAliases: context.modelAliases,
            rateModel: UsageService.providerRateModelFor,
          },
        );
        const priced = priceUsage(context.rates, mapped, context.overrides);
        const cacheWrite1h = Math.min(
          record.cacheCreation1hTokens ?? 0,
          record.totals.cacheCreationTokens,
        );
        records.push({
          provider: record.provider,
          requestId,
          at,
          model: mapped.model,
          rateModel: mapped.rateModel ?? null,
          speed,
          ...(record.modelCalls === undefined ? {} : { modelCalls: record.modelCalls }),
          sessionId: record.sessionId.length === 0 ? null : record.sessionId,
          providerAccountHash: hash,
          environmentId,
          origin: "transcript",
          ...attribution,
          tokens: {
            input: record.totals.uncachedInputTokens,
            cacheWrite5m: record.totals.cacheCreationTokens - cacheWrite1h,
            cacheWrite1h,
            cacheRead: record.totals.cachedInputTokens,
            output: record.totals.outputTokens,
            reasoning: record.totals.reasoningTokens,
          },
          costUsd: priced.costUsd,
          costSource: priced.costSource,
          categoryCostUsd: priced.costSource === "modelPriced" ? priced.categoryCostUsd : null,
        });
        if (record.sessionId.length > 0) {
          const key = `${record.provider}\0${record.sessionId}`;
          const previous = sessions.get(key);
          const later = previous === undefined || !DateTime.isLessThan(at, previous.lastAt);
          const lastContextAt = contextAt.get(key);
          const ownRequest =
            recordFacts?.sidechain !== true &&
            !(record.dedupeKey?.includes(ADVISOR_SUFFIX) ?? false) &&
            (lastContextAt === undefined || !DateTime.isLessThan(at, lastContextAt));
          if (ownRequest) contextAt.set(key, at);
          sessions.set(key, {
            provider: record.provider,
            sessionId: record.sessionId,
            threadId: session?.threadId ?? null,
            firstAt:
              previous === undefined || DateTime.isLessThan(at, previous.firstAt)
                ? at
                : previous.firstAt,
            lastAt: later ? at : previous.lastAt,
            latestContextTokens: ownRequest
              ? promptTokens(record)
              : (previous?.latestContextTokens ?? null),
            compactions: Math.max(previous?.compactions ?? 0, endFacts?.compactions ?? 0),
          });
        }
      }
    }

    yield* store.insertRecords(records);
    for (const { provider, hash } of learned) {
      yield* store.fillAccountKey({
        provider,
        providerAccountHash: hash,
        accountKey: context.aliases.get(`${provider}\0${hash}`)!,
      });
    }
    yield* store.upsertSessions([...sessions.values()]);
    for (const { file, fileId, parsed } of files) {
      yield* store.writeCursor({
        fileId,
        path: file.path,
        resumeOffset: parsed.position.resumeOffset,
        guardLength: parsed.position.guardLength,
        guardHash: parsed.position.guardHash,
        parserState: parsed.position.state ?? undefined,
        mtimeMs: file.mtimeMs,
      } satisfies LedgerCursor);
    }
    if (withoutRequestId > 0) {
      yield* Effect.logInfo("Skipped usage records without a request id", {
        count: withoutRequestId,
      });
    }
  });

  // Earlier versions charged a closed pair for every later session in its folder. A session with
  // no transcript left keeps its initiative, because nothing tells where it ran.
  const releaseClosedPairs = Effect.fn("UsageLedgerIngest.releaseClosedPairs")(function* (
    files: ReadonlyArray<ListedFile>,
  ) {
    if (releasedClosedPairs) return;
    const pairs = yield* listClosedPairs(initiativesRoot).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    // Claude names a transcript by its session id, and Codex ends the name with it.
    const transcripts = new Map(
      files.map((file) => [path.basename(file.path, ".jsonl").slice(-UUID_LENGTH), file.path]),
    );
    for (const { slug, closedAt } of pairs) {
      const sessions = (yield* store.initiativeSessionsSince(slug, closedAt)).flatMap(
        (sessionId) => {
          const transcriptPath = transcripts.get(sessionId);
          return transcriptPath === undefined ? [] : [{ sessionId, transcriptPath }];
        },
      );
      const initiatives = yield* attribute(sessions);
      for (const { sessionId } of sessions) {
        const to = initiatives.get(sessionId)?.slug ?? null;
        if (to !== slug) yield* store.moveSessionInitiative({ sessionId, from: slug, to });
      }
    }
    releasedClosedPairs = true;
  });

  // Every thread that has overseen another is a coordinator's, not only the current one.
  const coordinatorThreads = sql<{ readonly thread_id: string | null }>`
    SELECT json_extract(value_json, '$') AS thread_id FROM coordinator_kv
    WHERE key = 'setting:coordinatorThreadId'
    UNION SELECT overseer_thread_id FROM coordinator_links
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => new Set(rows.map((row) => row.thread_id))),
    Effect.catch((cause) =>
      Effect.logWarning("Could not read coordinator threads for usage attribution", { cause }).pipe(
        Effect.as(undefined),
      ),
    ),
  );

  // A driver chat changes sessions and the registry names only the current one, so its earlier
  // sessions are labelled by thread.
  const fillEmptyInitiatives = Effect.fn("UsageLedgerIngest.fillEmptyInitiatives")(function* () {
    const { drivers, childTreeInitiative } = yield* readStoredRowLabels(initiativesRoot).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (!filledChildTrees) {
      const foldersBySlug = new Map<string, Array<string>>();
      for (const folder of yield* store.unlabelledChildTreeFolders()) {
        const slug = childTreeInitiative(folder);
        if (slug === undefined) continue;
        const folders = foldersBySlug.get(slug) ?? [];
        folders.push(folder);
        foldersBySlug.set(slug, folders);
      }
      for (const [initiative, folders] of foldersBySlug) {
        yield* store.fillFolderInitiative({ initiative, folders });
      }
      filledChildTrees = true;
    }
    if (drivers.length === 0) return;
    const coordinators = yield* coordinatorThreads;
    if (coordinators === undefined) return;
    const joins = yield* joinSessions(drivers.map((driver) => driver.sessionId));
    // Latest started first, so a thread that drove two initiatives gives each row the later one.
    for (const { slug, sessionId, startedAt, endsAt } of drivers) {
      const threadId = joins.get(sessionId)?.threadId;
      if (threadId === undefined || coordinators.has(threadId)) continue;
      yield* store.fillThreadInitiative({
        threadId,
        since: DateTime.makeUnsafe(startedAt),
        until: DateTime.makeUnsafe(endsAt),
        initiative: slug,
      });
    }
  });

  const repriceIfChanged = Effect.fn("UsageLedgerIngest.repriceIfChanged")(function* (
    rates: RateTable,
    overrides: RateTable,
    overridesKey: string,
    now: DateTime.Utc,
  ) {
    if (pricedWith?.rates === rates && pricedWith.overrides === overridesKey) return;
    const models = yield* store.query({
      start: DateTime.makeUnsafe(0),
      end: DateTime.add(now, { days: 1 }),
      bucket: "day",
      groupBy: "model",
      filter: {},
      compareWithPrevious: false,
    });
    yield* store.repriceModels({
      models: models.groups.map((group) => group.key),
      rates,
      overrides,
    });
    pricedWith = { rates, overrides: overridesKey };
  });

  const pruneIfDue = Effect.fn("UsageLedgerIngest.pruneIfDue")(function* (
    retentionDays: number | "unlimited",
    now: DateTime.Utc,
  ) {
    const nowMs = DateTime.toEpochMillis(now);
    if (lastPruneAtMs !== null && nowMs - lastPruneAtMs < DAY_MS) return;
    yield* store.prune({
      recordsBefore:
        retentionDays === "unlimited" ? null : DateTime.makeUnsafe(nowMs - retentionDays * DAY_MS),
      samplesBefore: DateTime.makeUnsafe(nowMs - DETAILED_SAMPLE_RETENTION_DAYS * DAY_MS),
    });
    lastPruneAtMs = nowMs;
  });

  const runPass = Effect.fn("UsageLedgerIngest.pass")(function* () {
    if ((yield* store.status()).state !== "ready") return;
    const settings = yield* settingsService.getSettings;
    const snapshot = yield* currentSnapshot;
    if (Option.isSome(snapshot)) yield* syncBindings(snapshot.value);
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    const retention = settings.usageHistoryRetentionDays;
    const sinceMs = retention === "unlimited" ? 0 : nowMs - retention * DAY_MS;
    const rates = yield* usage.currentRates;
    const overridesKey = encodeJson(settings.usagePriceOverrides);
    const overrides = createOverrideRateTable(settings.usagePriceOverrides);
    const knownAliases = yield* store.aliases();
    const context = {
      rates,
      overrides,
      modelAliases: resolveModelAliases(settings.usageModelAliases),
      projects: yield* readProjects,
      aliases: new Map(
        knownAliases.map(
          (alias) => [`${alias.provider}\0${alias.providerAccountHash}`, alias.accountKey] as const,
        ),
      ),
      sinceMs,
    };
    // A pass that stopped after learning an alias never filled the rows stored under it.
    for (const alias of knownAliases) yield* store.fillAccountKey(alias);
    const files = yield* listFiles(sinceMs);
    for (const batch of Arr.chunksOf(files, BATCH_FILES)) {
      const identified = yield* Effect.forEach(
        batch,
        (file) =>
          Effect.promise(() =>
            NodeFSP.stat(file.path, { bigint: true }).then(
              (stats) => ({ file, fileId: `${stats.dev}:${stats.ino}` }),
              () => null,
            ),
          ),
        { concurrency: FILE_CONCURRENCY },
      );
      const present = identified.filter((item) => item !== null);
      const cursors = yield* store.readCursors(present.map(({ fileId }) => fileId));
      const read = yield* Effect.forEach(
        present,
        ({ file, fileId }) => readFile(file, fileId, cursors.get(fileId) ?? null),
        { concurrency: FILE_CONCURRENCY },
      );
      yield* ingestBatch(
        read.filter((file) => file !== null),
        context,
      );
    }
    yield* releaseClosedPairs(files);
    yield* fillEmptyInitiatives();
    yield* pruneIfDue(retention, now);
    yield* repriceIfChanged(rates, overrides, overridesKey, now);
    lastIngestAt = now;
    // The coordinator sits below this service, so it reads how far the pass got from the store.
    yield* store.markReadThrough(now);
    backfilled = true;
  });

  const passLock = yield* Semaphore.make(1);
  let requested = 0;
  let completedThrough = 0;
  const ingestNow = () =>
    Effect.suspend(() => {
      const ticket = ++requested;
      return passLock.withPermits(1)(
        Effect.suspend(() => {
          if (completedThrough >= ticket) return Effect.void;
          const covers = requested;
          return runPass().pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Usage ledger ingest pass failed", { cause }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                completedThrough = Math.max(completedThrough, covers);
              }),
            ),
          );
        }),
      );
    }).pipe(Effect.withSpan("UsageLedgerIngest.ingestNow"));

  const status = () =>
    Effect.map(store.status(), (availability): UsageLedgerIngestStatus =>
      availability.state === "unavailable"
        ? { state: "unavailable", reason: availability.reason, lastIngestAt }
        : { state: backfilled ? "ready" : "backfilling", reason: null, lastIngestAt },
    );

  const watchBindings = registry.subscribe().pipe(Stream.runForEach(syncBindings));

  return { service: UsageLedgerIngest.of({ ingestNow, status }), watchBindings };
});

export const layer = Layer.effect(
  UsageLedgerIngest,
  Effect.gen(function* () {
    const { service, watchBindings } = yield* make;
    yield* watchBindings.pipe(forkParked);
    yield* service.ingestNow().pipe(Effect.repeat(Schedule.spaced(INGEST_INTERVAL)), forkParked);
    return service;
  }),
);
