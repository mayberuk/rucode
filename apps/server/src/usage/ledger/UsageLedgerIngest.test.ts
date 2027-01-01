// oxlint-disable effecttsgo/node-builtin-import -- The suite writes transcript trees and reads the ledger file directly.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  AccountKey,
  type AccountRegistrySnapshot,
  type AccountSignIn,
  type AccountSignInStatus,
} from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderUsageAccess,
} from "@t3tools/contracts/providerInstance";
import { UsageDay } from "@t3tools/contracts/usage";
import * as CursorAccountReader from "@t3tools/provider-cursor/server/CursorAccountReader";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import { MuseUsageHome } from "@t3tools/provider-muse/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as AccountRegistry from "../../accounts/AccountRegistry.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as AntigravityUsage from "../../provider/Drivers/AntigravityUsage.ts";
import * as ProviderHostLive from "../../provider/ProviderHostLive.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as CodexUsageHistory from "../CodexUsageHistory.ts";
import * as UsageService from "../UsageService.ts";
import * as UsageLedgerIngest from "./UsageLedgerIngest.ts";
import * as UsageLedgerStore from "./UsageLedgerStore.ts";

const T0 = Date.parse("2026-12-01T12:00:00.000Z");
const MINUTE = 60_000;
const ENV = EnvironmentId.make("env-devbox");
const MAIN = AccountKey.make("claude:main:none");
const SPARE = AccountKey.make("claude:spare:none");
const WORK = AccountKey.make("claude:work:org-work");
const PRO = AccountKey.make("codex:pro:none");
const DEFAULT_CLAUDE = ProviderInstanceId.make("claudeAgent");
const SPARE_CLAUDE = ProviderInstanceId.make("claude_account_1");
const WORK_CLAUDE = ProviderInstanceId.make("claude_account_2");

const ACCOUNT = "0d5c-account-uuid-raw-7781";
const ORG_ONE = "a1b2-org-uuid-raw-one";
const ORG_TWO = "c3d4-org-uuid-raw-two";
const CREATOR = "codex-creator-raw-4410";
const EMAIL = "person@example.com";
const ORG_NAME = "Acme Holdings Org Name";
const PROMPT = "PROMPT-SECRET-please-refactor";
const RESPONSE = "RESPONSE-SECRET-here-you-go";
const TOOL_OUTPUT = "TOOL-OUTPUT-SECRET-ls-result";
const MODEL = "claude-sonnet-4-5";
// Per-token prices for MODEL; a 10-in, 5-out request costs 10 * 3e-6 + 5 * 1.5e-5.
const CODEX_MODEL = "gpt-5.5";
const RATES = {
  [MODEL]: { input_cost_per_token: 3e-6, output_cost_per_token: 1.5e-5 },
  [CODEX_MODEL]: {
    input_cost_per_token: 2e-6,
    output_cost_per_token: 1e-5,
    input_cost_per_token_priority: 4e-6,
    output_cost_per_token_priority: 2e-5,
  },
};
const REQUEST_COST = 10 * 3e-6 + 5 * 1.5e-5;

// The rule names the input: first 16 hex of SHA-256 over "<account id>:<organization id or none>".
const specHash = (account: string, organization: string | null) =>
  NodeCrypto.createHash("sha256")
    .update(`${account}:${organization ?? "none"}`)
    .digest("hex")
    .slice(0, 16);

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const json = (value: unknown) => `${JSON.stringify(value)}\n`;

const ownerLine = (account: string, organization: string) =>
  json({
    type: "session-owner",
    accountUuid: account,
    organizationUuid: organization,
    emailAddress: EMAIL,
    organizationName: ORG_NAME,
  });

const requestLine = (input: {
  readonly requestId?: string;
  readonly atMs: number;
  readonly sessionId: string;
  readonly cwd: string;
  readonly sidechain?: boolean;
  readonly inputTokens?: number;
  readonly costUsd?: number;
  readonly iterations?: ReadonlyArray<unknown>;
}) =>
  json({
    type: "assistant",
    timestamp: iso(input.atMs),
    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
    sessionId: input.sessionId,
    cwd: input.cwd,
    isSidechain: input.sidechain ?? false,
    ...(input.costUsd === undefined ? {} : { costUSD: input.costUsd }),
    message: {
      id: `msg-${input.requestId ?? "none"}`,
      model: MODEL,
      content: [{ type: "text", text: RESPONSE }],
      usage: {
        input_tokens: input.inputTokens ?? 10,
        output_tokens: 5,
        ...(input.iterations === undefined ? {} : { iterations: input.iterations }),
      },
    },
  });

const signIn = (
  instanceId: ProviderInstanceId,
  accountKey: AccountKey,
  status: AccountSignInStatus = "signedIn",
  observedAccountKey: AccountKey | null = null,
): AccountSignIn => ({
  instanceId,
  accountKey,
  origin: "addAccount",
  status,
  mismatchKind: status === "mismatch" ? "otherAccount" : null,
  observedAccountKey: status === "mismatch" ? observedAccountKey : accountKey,
  loginExpiresAt: null,
  boundaryOverride: false,
  eligibleForAutomatic: status === "signedIn",
  checkedAt: null,
});

const snapshot = (signIns: ReadonlyArray<AccountSignIn>): AccountRegistrySnapshot => ({
  environmentId: ENV,
  machineScope: "any",
  accounts: [],
  pools: [],
  signIns,
});

interface LedgerRow {
  readonly provider: string;
  readonly request_id: string;
  readonly at: number;
  readonly model: string;
  readonly session_id: string | null;
  readonly account_key: string | null;
  readonly provider_account_hash: string | null;
  readonly provider_instance_id: string | null;
  readonly source: string;
  readonly project_id: string | null;
  readonly thread_id: string | null;
  readonly initiative: string | null;
  readonly folder: string | null;
  readonly [column: string]: unknown;
}

const instance = (
  driver: string,
  config: Record<string, unknown>,
  usageAccess: ProviderUsageAccess = "allowed",
) => ({
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  usageAccess,
  config,
});

const recordingStore = (inserted: Array<UsageLedgerStore.LedgerRecord> | undefined) =>
  inserted === undefined
    ? UsageLedgerStore.layer
    : Layer.effect(
        UsageLedgerStore.UsageLedgerStore,
        Effect.gen(function* () {
          const store = Context.get(
            yield* Layer.build(UsageLedgerStore.layer),
            UsageLedgerStore.UsageLedgerStore,
          );
          return {
            ...store,
            insertRecords: (records) => {
              inserted.push(...records);
              return store.insertRecords(records);
            },
          };
        }),
      );

const makeWorld = (options: {
  readonly signIns?: ReadonlyArray<AccountSignIn>;
  readonly deniedInstances?: ReadonlyArray<ProviderInstanceId>;
  readonly ratesGate?: Deferred.Deferred<void>;
  readonly inserted?: Array<UsageLedgerStore.LedgerRecord>;
}) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(T0);
    const home = yield* Effect.promise(() =>
      NodeFSP.realpath(NodeOS.tmpdir()).then((tmp) =>
        NodeFSP.mkdtemp(NodePath.join(tmp, "usage-ledger-ingest-")),
      ),
    );
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
    );
    const mainDbPath = NodePath.join(home, "state.sqlite");
    const mainDb = new NodeSqlite.DatabaseSync(mainDbPath);
    mainDb.exec(`
      CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, payload_json TEXT NOT NULL);
      CREATE TABLE orchestration_v2_projection_run_attempts (attempt_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, run_id TEXT, provider_thread_id TEXT, payload_json TEXT NOT NULL);
      CREATE TABLE orchestration_v2_projection_provider_turns (provider_turn_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, provider_thread_id TEXT, run_attempt_id TEXT, payload_json TEXT NOT NULL);
      CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, aggregate_kind TEXT NOT NULL, stream_id TEXT NOT NULL, event_type TEXT NOT NULL, application_event_version INTEGER NOT NULL, payload_json TEXT NOT NULL);
      CREATE INDEX orchestration_events_v2_run_updated_idx ON orchestration_events(stream_id, sequence) WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND event_type = 'run.updated';
      CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT NOT NULL);
      CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT NOT NULL, deleted_at TEXT);
      CREATE TABLE coordinator_kv (key TEXT PRIMARY KEY, value_json TEXT NOT NULL);
      CREATE TABLE coordinator_links (thread_id TEXT PRIMARY KEY, overseer_thread_id TEXT NOT NULL);
    `);
    mainDb
      .prepare("INSERT INTO projection_projects VALUES (?, ?, NULL)")
      .run("project-rucode", NodePath.join(home, "dev", "rucode"));
    mainDb
      .prepare("INSERT INTO projection_projects VALUES (?, ?, ?)")
      .run("project-deleted", NodePath.join(home, "scratch"), "2026-11-01T00:00:00.000Z");
    yield* Effect.addFinalizer(() => Effect.sync(() => mainDb.close()));

    const registry = yield* SubscriptionRef.make(snapshot(options.signIns ?? []));
    const settings = {
      providerInstances: {
        [DEFAULT_CLAUDE]: instance("claudeAgent", { homePath: NodePath.join(home, "claude-main") }),
        [SPARE_CLAUDE]: instance("claudeAgent", { homePath: NodePath.join(home, "claude-spare") }),
        [WORK_CLAUDE]: instance("claudeAgent", { homePath: NodePath.join(home, "claude-work") }),
        [ProviderInstanceId.make("codex")]: instance("codex", {
          homePath: NodePath.join(home, "codex"),
        }),
        [ProviderInstanceId.make("codex_account_1")]: instance(
          "codex",
          {
            homePath: NodePath.join(home, "codex"),
            shadowHomePath: NodePath.join(home, "codex-shadow"),
          },
          options.deniedInstances?.includes(ProviderInstanceId.make("codex_account_1"))
            ? "denied"
            : "allowed",
        ),
      },
    };
    const mainSql = NodeSqliteClient.layer({ filename: mainDbPath });
    const dependencies = Layer.fresh(CursorUsageAccounts.layer).pipe(
      Layer.provide(CursorAccountReader.layer),
      Layer.provideMerge(AntigravityUsage.layer),
      Layer.provideMerge(MuseUsageHome.layer),
      Layer.provideMerge(ProviderHostLive.layer),
      Layer.provideMerge(CodexUsageHistory.layer),
      Layer.provideMerge(mainSql),
      Layer.provideMerge(Layer.mock(BackgroundPolicy.BackgroundPolicy)({})),
      Layer.provideMerge(
        Layer.mock(ServerSecretStore.ServerSecretStore)({ get: () => Effect.succeedNone }),
      ),
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), NodePath.join(home, "t3"))),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer)),
      Layer.provideMerge(Layer.succeed(HostProcess.Platform, "linux")),
      Layer.provideMerge(Layer.succeed(HostProcess.Hostname, "devbox")),
      Layer.provideMerge(Layer.succeed(HostProcess.HomeDirectory, home)),
      Layer.provideMerge(
        Layer.succeed(HostProcess.Environment, {
          HOME: home,
          DISPATCH_INITIATIVES_ROOT: NodePath.join(home, "initiatives"),
        }),
      ),
      Layer.provideMerge(ServerSettings.layerTest(settings)),
      Layer.provideMerge(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            (options.ratesGate === undefined
              ? Effect.void
              : Deferred.await(options.ratesGate)
            ).pipe(Effect.as(HttpClientResponse.fromWeb(request, Response.json(RATES)))),
          ),
        ),
      ),
      Layer.provideMerge(
        Layer.mock(AccountRegistry.AccountRegistry)({
          subscribe: () => SubscriptionRef.changes(registry),
        }),
      ),
      Layer.provideMerge(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(ENV),
        }),
      ),
    );
    const context = yield* Layer.build(
      UsageLedgerIngest.layer.pipe(
        Layer.provideMerge(recordingStore(options.inserted)),
        Layer.provideMerge(UsageService.layer),
        Layer.provideMerge(dependencies),
      ),
    );
    const ingest = Context.get(context, UsageLedgerIngest.UsageLedgerIngest);
    const store = Context.get(context, UsageLedgerStore.UsageLedgerStore);
    const usage = Context.get(context, UsageService.UsageService);
    const ledgerFile = NodePath.join(
      Context.get(context, ServerConfig.ServerConfig).stateDir,
      "usage",
      "ledger.sqlite",
    );
    const withLedger = <A>(use: (db: NodeSqlite.DatabaseSync) => A, readOnly = true) => {
      const db = new NodeSqlite.DatabaseSync(ledgerFile, { readOnly });
      try {
        return use(db);
      } finally {
        db.close();
      }
    };
    const rows = () =>
      withLedger(
        (db) =>
          db
            .prepare("SELECT * FROM usage_records ORDER BY request_id")
            .all() as unknown as Array<LedgerRow>,
      );
    const write = (relative: string, contents: string) =>
      Effect.promise(async () => {
        const file = NodePath.join(home, relative);
        await NodeFSP.mkdir(NodePath.dirname(file), { recursive: true });
        await NodeFSP.writeFile(file, contents);
        return file;
      });
    const append = (file: string, contents: string) =>
      Effect.promise(() => NodeFSP.appendFile(file, contents));
    const setSignIns = (signIns: ReadonlyArray<AccountSignIn>) =>
      SubscriptionRef.set(registry, snapshot(signIns));
    return { home, mainDb, ingest, store, usage, rows, withLedger, write, append, setSignIns };
  });

const pick = (row: LedgerRow | undefined, columns: ReadonlyArray<keyof LedgerRow>) =>
  row === undefined
    ? undefined
    : Object.fromEntries(columns.map((column) => [column, row[column]]));

describe("UsageLedgerIngest", () => {
  it.effect("reads file cursors once per batch without per-file spans", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({});
      for (let index = 0; index < 5; index++) {
        yield* world.write(
          `claude-main/projects/test/s-${index}.jsonl`,
          requestLine({
            requestId: `request-${index}`,
            atMs: T0,
            sessionId: `session-${index}`,
            cwd: world.home,
          }),
        );
      }
      const names: Array<string> = [];
      const queries: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (time, exit) => {
            end(time, exit);
            names.push(span.name);
            const query = span.attributes.get("db.query.text");
            if (typeof query === "string") queries.push(query);
          };
          return span;
        },
      });
      yield* world.ingest.ingestNow().pipe(Effect.withTracer(tracer));
      assert.lengthOf(world.rows(), 5);
      assert.lengthOf(
        queries.filter((query) => /SELECT[\s\S]*FROM ingest_cursors/i.test(query)),
        1,
      );
      assert.lengthOf(
        names.filter(
          (name) => name === "UsageLedgerIngest.readFile" || name === "UsageLedgerStore.readCursor",
        ),
        0,
      );
    }).pipe(Effect.scoped),
  );
  it.effect("at 35 days keeps only the last pre-reset sample of each older week", () =>
    Effect.gen(function* () {
      const { store, ingest } = yield* makeWorld({});
      const day = 24 * 60 * MINUTE;
      const cutoff = T0 - 35 * day;
      const sample = (windowId: string, time: number, reset: number) => ({
        accountKey: MAIN,
        windowId,
        observedAt: DateTime.makeUnsafe(time),
        usedPercent: 30,
        resetsAt: DateTime.makeUnsafe(reset),
        environmentId: ENV,
      });
      const first = sample("seven_day", cutoff - 8 * day, cutoff - 7 * day);
      const second = sample("seven_day", cutoff - MINUTE, cutoff);
      const edge = sample("five_hour", cutoff, cutoff + MINUTE);
      const codex = { ...sample("secondary", cutoff - 2 * MINUTE, cutoff), accountKey: PRO };
      yield* store.insertLimitSamples([
        first,
        second,
        edge,
        codex,
        sample("seven_day", cutoff - 9 * day, cutoff - 7 * day),
        sample("seven_day", cutoff - 3 * MINUTE, cutoff),
        sample("seven_day", cutoff - 1, cutoff - 7 * day),
        sample("five_hour", cutoff - 1, cutoff),
      ]);
      yield* ingest.ingestNow();
      const since = DateTime.makeUnsafe(0);
      assert.deepStrictEqual(yield* store.limitSamples({ accountKey: MAIN, since }), [
        first,
        second,
        edge,
      ]);
      assert.deepStrictEqual(yield* store.limitSamples({ accountKey: PRO, since }), [codex]);
    }).pipe(Effect.scoped),
  );

  it.effect("attributes a Claude file with a session-owner line by its known alias", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({});
      const hash = specHash(ACCOUNT, ORG_ONE);
      yield* world.store.learnAlias({
        provider: "claude",
        providerAccountHash: hash,
        accountKey: MAIN,
        learnedAt: DateTime.makeUnsafe(T0),
      });
      const cwd = NodePath.join(world.home, "dev", "rucode");
      yield* world.write(
        "claude-main/projects/rucode/s-alias.jsonl",
        ownerLine(ACCOUNT, ORG_ONE) +
          requestLine({ requestId: "req-a1", atMs: T0 + MINUTE, sessionId: "s-alias", cwd }) +
          requestLine({ requestId: "req-a2", atMs: T0 + 2 * MINUTE, sessionId: "s-alias", cwd }),
      );
      yield* world.ingest.ingestNow();
      const columns = [
        "request_id",
        "account_key",
        "provider_account_hash",
        "provider_instance_id",
      ] as const;
      assert.deepStrictEqual(
        world.rows().map((row) => pick(row, columns)),
        [
          {
            request_id: "req-a1",
            account_key: MAIN,
            provider_account_hash: hash,
            provider_instance_id: DEFAULT_CLAUDE,
          },
          {
            request_id: "req-a2",
            account_key: MAIN,
            provider_account_hash: hash,
            provider_instance_id: DEFAULT_CLAUDE,
          },
        ],
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "attributes a bound Claude home by binding, one row per request, and learns the alias",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ signIns: [signIn(SPARE_CLAUDE, SPARE)] });
        const cwd = NodePath.join(world.home, "dev", "rucode");
        const block = requestLine({
          requestId: "req-b1",
          atMs: T0 + MINUTE,
          sessionId: "s-bound",
          cwd,
        });
        yield* world.write(
          "claude-spare/projects/rucode/s-bound.jsonl",
          ownerLine(ACCOUNT, ORG_ONE) +
            block +
            block +
            requestLine({ requestId: "req-b2", atMs: T0 + 2 * MINUTE, sessionId: "s-bound", cwd }) +
            requestLine({ atMs: T0 + 3 * MINUTE, sessionId: "s-bound", cwd }),
        );
        yield* TestClock.adjust("5 minutes");
        yield* world.ingest.ingestNow();
        assert.deepStrictEqual(
          world
            .rows()
            .map((row) => pick(row, ["request_id", "account_key", "provider_instance_id"])),
          [
            { request_id: "req-b1", account_key: SPARE, provider_instance_id: SPARE_CLAUDE },
            { request_id: "req-b2", account_key: SPARE, provider_instance_id: SPARE_CLAUDE },
          ],
        );
        assert.deepStrictEqual(yield* world.store.aliases(), [
          {
            provider: "claude",
            providerAccountHash: specHash(ACCOUNT, ORG_ONE),
            accountKey: SPARE,
          },
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "attributes requests before a rebind to the earlier account and later ones to the new",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ signIns: [signIn(SPARE_CLAUDE, MAIN)] });
        const cwd = NodePath.join(world.home, "dev", "rucode");
        const file = yield* world.write(
          "claude-spare/projects/rucode/s-rebind.jsonl",
          requestLine({ requestId: "req-r1", atMs: T0 + MINUTE, sessionId: "s-rebind", cwd }),
        );
        yield* TestClock.adjust("2 minutes");
        yield* world.setSignIns([signIn(SPARE_CLAUDE, SPARE)]);
        yield* world.ingest.ingestNow();
        yield* world.append(
          file,
          requestLine({ requestId: "req-r2", atMs: T0 + 3 * MINUTE, sessionId: "s-rebind", cwd }),
        );
        yield* TestClock.adjust("2 minutes");
        yield* world.ingest.ingestNow();
        assert.deepStrictEqual(
          world.rows().map((row) => pick(row, ["request_id", "account_key"])),
          [
            { request_id: "req-r1", account_key: MAIN },
            { request_id: "req-r2", account_key: SPARE },
          ],
        );
      }).pipe(Effect.scoped),
  );

  it.effect("attributes a mismatched home to the observed account until it signs back in", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ signIns: [signIn(SPARE_CLAUDE, MAIN)] });
      const cwd = NodePath.join(world.home, "dev", "rucode");
      const line = (requestId: string, minutes: number) =>
        requestLine({ requestId, atMs: T0 + minutes * MINUTE, sessionId: "s-mismatch", cwd });
      const file = yield* world.write(
        "claude-spare/projects/rucode/s-mismatch.jsonl",
        line("req-m1", 1),
      );
      yield* TestClock.adjust("2 minutes");
      yield* world.setSignIns([signIn(SPARE_CLAUDE, MAIN, "mismatch", WORK)]);
      yield* world.ingest.ingestNow();
      yield* world.append(file, line("req-m2", 3));
      yield* TestClock.adjust("2 minutes");
      yield* world.setSignIns([signIn(SPARE_CLAUDE, MAIN, "unknown")]);
      yield* world.ingest.ingestNow();
      yield* world.append(file, line("req-m3", 5));
      yield* TestClock.adjust("2 minutes");
      yield* world.setSignIns([signIn(SPARE_CLAUDE, MAIN)]);
      yield* world.ingest.ingestNow();
      yield* world.append(file, line("req-m4", 7));
      yield* TestClock.adjust("2 minutes");
      yield* world.ingest.ingestNow();
      assert.deepStrictEqual(
        world.rows().map((row) => pick(row, ["request_id", "account_key"])),
        [
          { request_id: "req-m1", account_key: MAIN },
          { request_id: "req-m2", account_key: WORK },
          { request_id: "req-m3", account_key: WORK },
          { request_id: "req-m4", account_key: MAIN },
        ],
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "gives earlier rows the account once their alias is learned and leaves set keys alone",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({});
        const hash = specHash(ACCOUNT, ORG_TWO);
        const cwd = NodePath.join(world.home, "dev", "rucode");
        yield* world.write(
          "claude-main/projects/rucode/s-history.jsonl",
          ownerLine(ACCOUNT, ORG_TWO) +
            requestLine({
              requestId: "req-h1",
              atMs: T0 - 60 * MINUTE,
              sessionId: "s-history",
              cwd,
            }),
        );
        yield* world.ingest.ingestNow();
        assert.strictEqual(world.rows()[0]?.account_key, null);
        yield* world.store.insertRecords([
          {
            provider: "claude",
            requestId: "req-otel",
            at: DateTime.makeUnsafe(T0 - 30 * MINUTE),
            model: MODEL,
            rateModel: null,
            speed: "standard",
            sessionId: null,
            accountKey: WORK,
            providerAccountHash: hash,
            providerInstanceId: null,
            environmentId: ENV,
            origin: "otel",
            source: "unknown",
            projectId: null,
            threadId: null,
            initiative: null,
            folder: null,
            tokens: {
              input: 1,
              cacheWrite5m: 0,
              cacheWrite1h: 0,
              cacheRead: 0,
              output: 1,
              reasoning: 0,
            },
            costUsd: 0,
            costSource: "unpriced",
          },
        ]);
        yield* TestClock.adjust("1 minute");
        yield* world.setSignIns([signIn(SPARE_CLAUDE, SPARE)]);
        yield* world.write(
          "claude-spare/projects/rucode/s-learn.jsonl",
          ownerLine(ACCOUNT, ORG_TWO) +
            requestLine({ requestId: "req-h2", atMs: T0 + 2 * MINUTE, sessionId: "s-learn", cwd }),
        );
        yield* TestClock.adjust("2 minutes");
        yield* world.ingest.ingestNow();
        assert.deepStrictEqual(
          world
            .rows()
            .map((row) => pick(row, ["request_id", "account_key", "provider_account_hash"])),
          [
            { request_id: "req-h1", account_key: SPARE, provider_account_hash: hash },
            { request_id: "req-h2", account_key: SPARE, provider_account_hash: hash },
            { request_id: "req-otel", account_key: WORK, provider_account_hash: hash },
          ],
        );
      }).pipe(Effect.scoped),
  );

  it.effect("prices a Codex request with no recorded tier by the tier RuCode ran the turn on", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({});
      const insert = (table: string, row: Record<string, string | number | null>) =>
        world.mainDb
          .prepare(
            `INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row)
              .map(() => "?")
              .join(", ")})`,
          )
          .run(...Object.values(row));
      insert("orchestration_v2_projection_run_attempts", {
        attempt_id: "attempt-fast",
        thread_id: "thread-fast",
        run_id: "run-fast",
        provider_thread_id: "provider-thread-fast",
        payload_json: JSON.stringify({ nativeThreadId: "cx-fast" }),
      });
      insert("orchestration_v2_projection_provider_turns", {
        provider_turn_id: "turn-row-fast",
        thread_id: "thread-fast",
        provider_thread_id: "provider-thread-fast",
        run_attempt_id: "attempt-fast",
        payload_json: JSON.stringify({
          nativeTurnRef: { driver: "codex", nativeId: "turn-fast", strength: "strong" },
        }),
      });
      insert("orchestration_events", {
        aggregate_kind: "thread",
        stream_id: "thread-fast",
        event_type: "run.updated",
        application_event_version: 2,
        payload_json: JSON.stringify({
          id: "run-fast",
          activeAttemptId: "attempt-fast",
          status: "running",
          modelSelection: {
            instanceId: "codex",
            model: CODEX_MODEL,
            options: [{ id: "serviceTier", value: "fast" }],
          },
        }),
      });
      yield* world.write(
        "codex/sessions/2026/12/01/rollout-2026-12-01-cx-fast.jsonl",
        json({
          type: "session_meta",
          timestamp: iso(T0),
          payload: { id: "cx-fast", model_provider: "openai" },
        }) +
          json({
            type: "turn_context",
            timestamp: iso(T0),
            payload: { turn_id: "turn-fast", model: CODEX_MODEL },
          }) +
          json({
            type: "token_usage_record",
            timestamp: iso(T0 + MINUTE),
            payload: {
              response_id: "resp-fast",
              usage: { input_tokens: 100, output_tokens: 10 },
            },
          }),
      );
      yield* world.ingest.ingestNow();
      const [row] = world.rows();
      assert.strictEqual(row?.speed, "fast");
      assert.closeTo(Number(row?.cost_usd), 100 * 4e-6 + 10 * 2e-5, 1e-12);
    }).pipe(Effect.scoped),
  );

  it.effect("gives rows the account of an alias learned before the pass that stopped filling", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({});
      const cwd = NodePath.join(world.home, "dev", "rucode");
      yield* world.write(
        "claude-main/projects/rucode/s-stopped.jsonl",
        ownerLine(ACCOUNT, ORG_ONE) +
          requestLine({ requestId: "req-s1", atMs: T0 + MINUTE, sessionId: "s-stopped", cwd }),
      );
      yield* world.ingest.ingestNow();
      assert.strictEqual(world.rows()[0]?.account_key, null);
      yield* world.store.learnAlias({
        provider: "claude",
        providerAccountHash: specHash(ACCOUNT, ORG_ONE),
        accountKey: MAIN,
        learnedAt: DateTime.makeUnsafe(T0),
      });
      yield* TestClock.adjust("1 minute");
      yield* world.ingest.ingestNow();
      assert.deepStrictEqual(
        world.rows().map((row) => pick(row, ["request_id", "account_key"])),
        [{ request_id: "req-s1", account_key: MAIN }],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("attributes requests after a rebind by the new owner line of the session", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ signIns: [signIn(SPARE_CLAUDE, MAIN)] });
      const cwd = NodePath.join(world.home, "dev", "rucode");
      const file = yield* world.write(
        "claude-spare/projects/rucode/s-owned-rebind.jsonl",
        ownerLine(ACCOUNT, ORG_ONE) +
          requestLine({ requestId: "req-o1", atMs: T0 + MINUTE, sessionId: "s-owned-rebind", cwd }),
      );
      yield* TestClock.adjust("2 minutes");
      yield* world.setSignIns([signIn(SPARE_CLAUDE, SPARE)]);
      yield* world.ingest.ingestNow();
      yield* world.append(
        file,
        ownerLine(ACCOUNT, ORG_TWO) +
          requestLine({
            requestId: "req-o2",
            atMs: T0 + 3 * MINUTE,
            sessionId: "s-owned-rebind",
            cwd,
          }),
      );
      yield* TestClock.adjust("2 minutes");
      yield* world.ingest.ingestNow();
      assert.deepStrictEqual(
        world.rows().map((row) => pick(row, ["request_id", "account_key"])),
        [
          { request_id: "req-o1", account_key: MAIN },
          { request_id: "req-o2", account_key: SPARE },
        ],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("attributes a mismatched home with owner lines to the observed account", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ signIns: [signIn(SPARE_CLAUDE, MAIN)] });
      const cwd = NodePath.join(world.home, "dev", "rucode");
      const line = (requestId: string, minutes: number) =>
        requestLine({ requestId, atMs: T0 + minutes * MINUTE, sessionId: "s-owned-mismatch", cwd });
      const file = yield* world.write(
        "claude-spare/projects/rucode/s-owned-mismatch.jsonl",
        ownerLine(ACCOUNT, ORG_ONE) + line("req-w1", 1),
      );
      yield* TestClock.adjust("2 minutes");
      yield* world.setSignIns([signIn(SPARE_CLAUDE, MAIN, "mismatch", WORK)]);
      yield* world.ingest.ingestNow();
      yield* world.append(file, ownerLine(ACCOUNT, ORG_TWO) + line("req-w2", 3));
      yield* TestClock.adjust("2 minutes");
      yield* world.setSignIns([signIn(SPARE_CLAUDE, MAIN)]);
      yield* world.ingest.ingestNow();
      yield* world.append(file, ownerLine(ACCOUNT, ORG_ONE) + line("req-w3", 5));
      yield* TestClock.adjust("2 minutes");
      yield* world.ingest.ingestNow();
      assert.deepStrictEqual(
        world.rows().map((row) => pick(row, ["request_id", "account_key"])),
        [
          { request_id: "req-w1", account_key: MAIN },
          { request_id: "req-w2", account_key: WORK },
          { request_id: "req-w3", account_key: MAIN },
        ],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("does not learn a second hash for a bound account before the mismatch is seen", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ signIns: [signIn(SPARE_CLAUDE, MAIN)] });
      const cwd = NodePath.join(world.home, "dev", "rucode");
      const line = (requestId: string, minutes: number) =>
        requestLine({ requestId, atMs: T0 + minutes * MINUTE, sessionId: "s-stale", cwd });
      const file = yield* world.write(
        "claude-spare/projects/rucode/s-stale.jsonl",
        ownerLine(ACCOUNT, ORG_ONE) + line("req-t1", 1),
      );
      yield* TestClock.adjust("2 minutes");
      yield* world.ingest.ingestNow();
      yield* world.append(file, ownerLine(ACCOUNT, ORG_TWO) + line("req-t2", 3));
      yield* TestClock.adjust("2 minutes");
      yield* world.ingest.ingestNow();
      yield* world.setSignIns([signIn(SPARE_CLAUDE, MAIN, "mismatch", WORK)]);
      yield* world.ingest.ingestNow();
      yield* world.append(file, line("req-t3", 5));
      yield* TestClock.adjust("2 minutes");
      yield* world.ingest.ingestNow();
      assert.deepStrictEqual(
        world.rows().map((row) => pick(row, ["request_id", "account_key"])),
        [
          { request_id: "req-t1", account_key: MAIN },
          { request_id: "req-t2", account_key: MAIN },
          { request_id: "req-t3", account_key: WORK },
        ],
      );
      assert.deepStrictEqual(
        (yield* world.store.aliases()).toSorted((a, b) => a.accountKey.localeCompare(b.accountKey)),
        [
          { provider: "claude", providerAccountHash: specHash(ACCOUNT, ORG_ONE), accountKey: MAIN },
          { provider: "claude", providerAccountHash: specHash(ACCOUNT, ORG_TWO), accountKey: WORK },
        ],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("keeps one Claude login in two organizations as two accounts", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({
        signIns: [signIn(SPARE_CLAUDE, SPARE), signIn(WORK_CLAUDE, WORK)],
      });
      const cwd = NodePath.join(world.home, "dev", "rucode");
      yield* world.write(
        "claude-spare/projects/rucode/s-org1.jsonl",
        ownerLine(ACCOUNT, ORG_ONE) +
          requestLine({ requestId: "req-o1", atMs: T0 + MINUTE, sessionId: "s-org1", cwd }),
      );
      yield* world.write(
        "claude-work/projects/rucode/s-org2.jsonl",
        ownerLine(ACCOUNT, ORG_TWO) +
          requestLine({ requestId: "req-o2", atMs: T0 + MINUTE, sessionId: "s-org2", cwd }),
      );
      yield* TestClock.adjust("2 minutes");
      yield* world.ingest.ingestNow();
      yield* world.write(
        "claude-main/projects/rucode/s-org2-again.jsonl",
        ownerLine(ACCOUNT, ORG_TWO) +
          requestLine({
            requestId: "req-o3",
            atMs: T0 + 3 * MINUTE,
            sessionId: "s-org2-again",
            cwd,
          }),
      );
      yield* world.ingest.ingestNow();
      assert.deepStrictEqual(
        world.rows().map((row) => pick(row, ["request_id", "account_key", "provider_instance_id"])),
        [
          { request_id: "req-o1", account_key: SPARE, provider_instance_id: SPARE_CLAUDE },
          { request_id: "req-o2", account_key: WORK, provider_instance_id: WORK_CLAUDE },
          { request_id: "req-o3", account_key: WORK, provider_instance_id: DEFAULT_CLAUDE },
        ],
      );
      assert.deepStrictEqual(
        (yield* world.store.aliases()).toSorted((a, b) => a.accountKey.localeCompare(b.accountKey)),
        [
          {
            provider: "claude",
            providerAccountHash: specHash(ACCOUNT, ORG_ONE),
            accountKey: SPARE,
          },
          { provider: "claude", providerAccountHash: specHash(ACCOUNT, ORG_TWO), accountKey: WORK },
        ],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("attributes a shared Codex sessions file by its creator alias with no instance", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({});
      const hash = specHash(CREATOR, null);
      yield* world.store.learnAlias({
        provider: "codex",
        providerAccountHash: hash,
        accountKey: PRO,
        learnedAt: DateTime.makeUnsafe(T0),
      });
      const snapshotAt = T0 + MINUTE;
      yield* world.write(
        "codex/sessions/2026/12/01/rollout-2026-12-01-cx-1.jsonl",
        json({
          type: "session_meta",
          timestamp: iso(T0),
          payload: {
            id: "cx-1",
            creator_account_id: CREATOR,
            cwd: NodePath.join(world.home, "dev", "rucode"),
          },
        }) +
          json({
            type: "turn_context",
            timestamp: iso(T0),
            payload: { turn_id: "turn-1", model: "gpt-5.5" },
          }) +
          json({
            type: "event_msg",
            timestamp: iso(snapshotAt),
            payload: {
              type: "token_count",
              info: {
                last_token_usage: { input_tokens: 50, output_tokens: 5, total_tokens: 55 },
                total_token_usage: { input_tokens: 50, output_tokens: 5, total_tokens: 55 },
              },
            },
          }) +
          json({
            type: "token_usage_record",
            timestamp: iso(T0 + 2 * MINUTE),
            payload: { response_id: "resp-1", usage: { input_tokens: 70, output_tokens: 9 } },
          }),
      );
      yield* world.ingest.ingestNow();
      const columns = [
        "provider",
        "request_id",
        "account_key",
        "provider_account_hash",
        "provider_instance_id",
        "project_id",
        "source",
      ] as const;
      assert.deepStrictEqual(
        world.rows().map((row) => pick(row, columns)),
        [
          {
            provider: "codex",
            request_id: `codex:cx-1:${snapshotAt}`,
            account_key: PRO,
            provider_account_hash: hash,
            provider_instance_id: null,
            project_id: "project-rucode",
            source: "terminal",
          },
          {
            provider: "codex",
            request_id: "resp-1",
            account_key: PRO,
            provider_account_hash: hash,
            provider_instance_id: null,
            project_id: "project-rucode",
            source: "terminal",
          },
        ],
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "leaves the instance null for a Codex sessions folder shared with a denied instance",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({
          signIns: [signIn(ProviderInstanceId.make("codex"), PRO)],
          deniedInstances: [ProviderInstanceId.make("codex_account_1")],
        });
        yield* world.write(
          "codex/sessions/2026/12/01/rollout-2026-12-01-cx-denied.jsonl",
          json({
            type: "session_meta",
            timestamp: iso(T0),
            payload: { id: "cx-denied", creator_account_id: CREATOR },
          }) +
            json({
              type: "turn_context",
              timestamp: iso(T0),
              payload: { turn_id: "turn-1", model: "gpt-5.5" },
            }) +
            json({
              type: "token_usage_record",
              timestamp: iso(T0 + MINUTE),
              payload: {
                response_id: "resp-denied",
                usage: { input_tokens: 70, output_tokens: 9 },
              },
            }),
        );
        yield* world.ingest.ingestNow();
        assert.deepStrictEqual(
          world
            .rows()
            .map((row) => pick(row, ["request_id", "account_key", "provider_instance_id"])),
          [{ request_id: "resp-denied", account_key: null, provider_instance_id: null }],
        );
        assert.deepStrictEqual(yield* world.store.aliases(), []);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "stores a request found in two files once and skips Claude records without a request id",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({});
        const cwd = NodePath.join(world.home, "dev", "rucode");
        const shared = requestLine({
          requestId: "req-dup",
          atMs: T0 + MINUTE,
          sessionId: "s-one",
          cwd,
        });
        yield* world.write(
          "claude-main/projects/rucode/s-one.jsonl",
          shared + requestLine({ atMs: T0 + 2 * MINUTE, sessionId: "s-one", cwd }),
        );
        yield* world.write("claude-spare/projects/rucode/s-one.jsonl", shared);
        yield* world.ingest.ingestNow();
        assert.deepStrictEqual(
          world.rows().map((row) => row.request_id),
          ["req-dup"],
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "counts a turn, its subagent, a delegated child and a switched or forked copy once in every total",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({
          signIns: [signIn(DEFAULT_CLAUDE, MAIN), signIn(SPARE_CLAUDE, SPARE)],
        });
        const cwd = NodePath.join(world.home, "dev", "rucode");
        const request = (
          requestId: string,
          minute: number,
          inputTokens: number,
          sessionId: string,
          sidechain = false,
        ) =>
          requestLine({
            requestId,
            atMs: T0 + minute * MINUTE,
            inputTokens,
            sessionId,
            cwd,
            sidechain,
          });
        const turn = (sessionId: string) => request("req-1-turn", 1, 10, sessionId);
        yield* world.write("claude-main/projects/rucode/s-parent.jsonl", turn("s-parent"));
        yield* world.write(
          "claude-main/projects/rucode/s-parent/subagents/agent-1.jsonl",
          request("req-2-subagent", 2, 20, "s-parent", true),
        );
        yield* world.write(
          "claude-main/projects/rucode/s-child.jsonl",
          request("req-3-child", 3, 30, "s-child"),
        );
        yield* world.ingest.ingestNow();
        yield* world.write(
          "claude-spare/projects/rucode/s-parent.jsonl",
          turn("s-parent") + request("req-4-switched", 4, 40, "s-parent"),
        );
        yield* world.write(
          "claude-spare/projects/rucode/s-fork.jsonl",
          turn("s-fork") + request("req-5-fork", 5, 50, "s-fork"),
        );
        yield* world.ingest.ingestNow();

        assert.deepStrictEqual(
          world.rows().map((row) => pick(row, ["request_id", "account_key", "input_tokens"])),
          [
            { request_id: "req-1-turn", account_key: MAIN, input_tokens: 10 },
            { request_id: "req-2-subagent", account_key: MAIN, input_tokens: 20 },
            { request_id: "req-3-child", account_key: MAIN, input_tokens: 30 },
            { request_id: "req-4-switched", account_key: SPARE, input_tokens: 40 },
            { request_id: "req-5-fork", account_key: SPARE, input_tokens: 50 },
          ],
        );
        const costUsd = 150 * 3e-6 + 5 * 5 * 1.5e-5;
        const ledger = yield* world.store.query({
          start: DateTime.makeUnsafe(T0),
          end: DateTime.makeUnsafe(T0 + 60 * MINUTE),
          bucket: "day",
          groupBy: "account",
          filter: {},
          compareWithPrevious: false,
        });
        assert.closeTo(ledger.totals.costUsd ?? NaN, costUsd, 1e-12);

        const day = UsageDay.make("2026-12-01");
        const { buckets } = yield* world.usage.readSummary({
          timeZone: "UTC",
          sinceDay: day,
          untilDay: day,
        });
        const sum = (of: (bucket: (typeof buckets)[number]) => number) =>
          buckets.reduce((total, bucket) => total + of(bucket), 0);
        assert.strictEqual(
          sum(({ totals }) => totals.uncachedInputTokens),
          150,
        );
        assert.closeTo(
          sum((bucket) => bucket.costUsd),
          costUsd,
          1e-12,
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "attributes a joined session to its thread and project, and its sidechain as a subagent",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({});
        world.mainDb
          .prepare("INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?)")
          .run(
            "pt-1",
            "thread-1",
            JSON.stringify({
              nativeThreadRef: { nativeId: "s-joined" },
              providerInstanceId: "claude_account_2",
            }),
          );
        world.mainDb
          .prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, ?)")
          .run("thread-1", "project-homebase");
        const cwd = NodePath.join(world.home, "dev", "rucode");
        yield* world.write(
          "claude-main/projects/rucode/s-joined.jsonl",
          requestLine({ requestId: "req-j1", atMs: T0 + MINUTE, sessionId: "s-joined", cwd }),
        );
        yield* world.write(
          "claude-main/projects/rucode/s-joined/subagents/agent-1.jsonl",
          requestLine({
            requestId: "req-j2",
            atMs: T0 + 2 * MINUTE,
            sessionId: "s-joined",
            cwd,
            sidechain: true,
          }),
        );
        yield* world.ingest.ingestNow();
        const columns = [
          "request_id",
          "source",
          "thread_id",
          "project_id",
          "folder",
          "provider_instance_id",
        ] as const;
        assert.deepStrictEqual(
          world.rows().map((row) => pick(row, columns)),
          [
            {
              request_id: "req-j1",
              source: "thread",
              thread_id: "thread-1",
              project_id: "project-homebase",
              folder: null,
              provider_instance_id: WORK_CLAUDE,
            },
            {
              request_id: "req-j2",
              source: "subagent",
              thread_id: "thread-1",
              project_id: "project-homebase",
              folder: null,
              provider_instance_id: WORK_CLAUDE,
            },
          ],
        );
        const sessions = world.withLedger((db) =>
          db
            .prepare(
              "SELECT provider, session_id, thread_id, first_at, last_at, latest_context_tokens, compactions FROM usage_sessions",
            )
            .all(),
        );
        assert.deepStrictEqual(sessions, [
          {
            provider: "claude",
            session_id: "s-joined",
            thread_id: "thread-1",
            first_at: T0 + MINUTE,
            last_at: T0 + 2 * MINUTE,
            latest_context_tokens: 10,
            compactions: 0,
          },
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "sets a session's context size from its own requests, not a subagent's or advisor's",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({});
        const cwd = NodePath.join(world.home, "dev", "rucode");
        yield* world.write(
          "claude-main/projects/rucode/s-context.jsonl",
          requestLine({
            requestId: "req-c1",
            atMs: T0 + MINUTE,
            sessionId: "s-context",
            cwd,
            inputTokens: 10,
          }) +
            requestLine({
              requestId: "req-c2",
              atMs: T0 + 3 * MINUTE,
              sessionId: "s-context",
              cwd,
              inputTokens: 30,
              iterations: [
                { type: "advisor_message", model: "claude-opus-4-1", input_tokens: 900 },
              ],
            }),
        );
        yield* world.write(
          "claude-main/projects/rucode/s-context/subagents/agent-1.jsonl",
          requestLine({
            requestId: "req-c3",
            atMs: T0 + 4 * MINUTE,
            sessionId: "s-context",
            cwd,
            sidechain: true,
            inputTokens: 700,
          }),
        );
        yield* world.ingest.ingestNow();
        assert.strictEqual(world.rows().length, 4);
        assert.deepStrictEqual(
          world.withLedger((db) =>
            db.prepare("SELECT last_at, latest_context_tokens FROM usage_sessions").all(),
          ),
          [{ last_at: T0 + 4 * MINUTE, latest_context_tokens: 30 }],
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "attributes a session the initiative registry matches, with no thread, to a dispatch run",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({});
        const cwd = NodePath.join(world.home, "initiatives", "account-fleet", "work");
        yield* Effect.promise(() => NodeFSP.mkdir(cwd, { recursive: true }));
        yield* world.write(
          "claude-main/projects/fleet/s-dispatch.jsonl",
          requestLine({ requestId: "req-d1", atMs: T0 + MINUTE, sessionId: "s-dispatch", cwd }),
        );
        yield* world.ingest.ingestNow();
        assert.deepStrictEqual(
          world.rows().map((row) => pick(row, ["request_id", "source", "initiative", "thread_id"])),
          [
            {
              request_id: "req-d1",
              source: "dispatch",
              initiative: "account-fleet",
              thread_id: null,
            },
          ],
        );
      }).pipe(Effect.scoped),
  );

  it.effect("takes back sessions a closed pair was charged for after it closed", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({});
      const checkout = NodePath.join(world.home, "dev", "rucode");
      const worktree = NodePath.join(world.home, "worktrees", "feature");
      const sessionId = (name: string) => name.padEnd(36, "0");
      yield* world.write(
        "initiatives/.pairs/old-work/record.json",
        json({
          initiative: "old-work",
          dir: checkout,
          state: "closed",
          closed_at: "2026-12-01T12:10:00.123456789Z",
          roles: { driver: { session_id: sessionId("seat") } },
        }),
      );
      yield* world.write(
        "initiatives/.live/new-work.json",
        json({
          slug: "new-work",
          closed: false,
          totalWave: 1,
          totalRunning: 0,
          totalSettled: 0,
          totalCostUsd: 0,
          started: iso(T0),
          touched: iso(T0),
          liveUntil: iso(T0),
          repos: [{ root: checkout, worktrees: [worktree] }],
        }),
      );
      const charged = (
        name: string,
        minutes: number,
        { provider = "claude", source = "dispatch" } = {},
      ) =>
        world.withLedger(
          (db) =>
            db
              .prepare(
                `INSERT INTO usage_records (
                  provider, request_id, at, model, speed, session_id, environment_id, origin, source,
                  initiative, input_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
                  cache_read_tokens, output_tokens, reasoning_tokens, cost_usd, cost_source
                ) VALUES (?, ?, ?, ?, 'standard', ?, ?, 'transcript', ?, 'old-work', 1, 0, 0, 0, 1, 0, 1, 'modelPriced')`,
              )
              .run(provider, name, T0 + minutes * MINUTE, MODEL, sessionId(name), ENV, source),
          false,
        );
      const claudeFile = (name: string, cwd = checkout) =>
        world.write(`claude-main/projects/rucode/${sessionId(name)}.jsonl`, json({ cwd }));
      charged("before", 5);
      yield* claudeFile("before");
      charged("later", 20);
      yield* claudeFile("later");
      charged("moved", 20);
      yield* claudeFile("moved", worktree);
      charged("seat", 20);
      yield* claudeFile("seat");
      charged("transcript-gone", 20);
      charged("coordinator", 20, { source: "coordinator" });
      yield* claudeFile("coordinator");
      charged("thread", 20, { source: "thread" });
      yield* claudeFile("thread");
      charged("codex", 20, { provider: "codex" });
      yield* world.write(
        `codex/sessions/2026/12/01/rollout-2026-12-01T12-20-00-${sessionId("codex")}.jsonl`,
        json({ type: "session_meta", payload: { id: sessionId("codex"), cwd: checkout } }),
      );

      yield* world.ingest.ingestNow();
      assert.deepStrictEqual(
        Object.fromEntries(
          world.rows().map((row) => [row.request_id, [row.initiative, row.source]]),
        ),
        {
          before: ["old-work", "dispatch"],
          later: [null, "terminal"],
          moved: ["new-work", "dispatch"],
          seat: ["old-work", "dispatch"],
          "transcript-gone": ["old-work", "dispatch"],
          coordinator: ["old-work", "coordinator"],
          thread: [null, "thread"],
          codex: [null, "terminal"],
        },
      );
    }).pipe(Effect.scoped),
  );

  it.effect("fills empty initiative labels on stored child-tree and driver-thread rows", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({});
      const live = (slug: string, orchestratorSession: string, worktrees: ReadonlyArray<string>) =>
        world.write(
          `initiatives/.live/${slug}.json`,
          json({
            slug,
            orchestratorSession,
            closed: false,
            totalWave: 1,
            totalRunning: 0,
            totalSettled: 0,
            totalCostUsd: 0,
            started: iso(T0 + 10 * MINUTE),
            touched: iso(T0),
            liveUntil: iso(T0),
            repos: [{ root: "/work/repo", worktrees }],
          }),
        );
      yield* live("tabbed", "driver-now", ["/work/tabs"]);
      yield* live("steered", "coordinator-now", []);
      for (const [session, thread] of [
        ["driver-now", "driver-thread"],
        ["coordinator-now", "coordinator-thread"],
      ] as const) {
        world.mainDb
          .prepare(
            "INSERT INTO orchestration_v2_projection_run_attempts VALUES (?, ?, NULL, NULL, ?)",
          )
          .run(session, thread, json({ nativeThreadId: session }));
        world.mainDb
          .prepare("INSERT INTO orchestration_v2_projection_threads VALUES (?, 'project-rucode')")
          .run(thread);
      }
      world.mainDb
        .prepare("INSERT INTO coordinator_kv VALUES ('setting:coordinatorThreadId', ?)")
        .run(json("coordinator-thread"));
      const stored = (
        name: string,
        row: {
          readonly minutes?: number;
          readonly source?: string;
          readonly thread?: string;
          readonly folder?: string;
          readonly initiative?: string;
        },
      ) =>
        world.withLedger(
          (db) =>
            db
              .prepare(
                `INSERT INTO usage_records (
                  provider, request_id, at, model, speed, environment_id, origin, source, thread_id,
                  folder, initiative, input_tokens, cache_write_5m_tokens, cache_write_1h_tokens,
                  cache_read_tokens, output_tokens, reasoning_tokens, cost_usd, cost_source
                ) VALUES ('claude', ?, ?, ?, 'standard', ?, 'transcript', ?, ?, ?, ?, 1, 0, 0, 0, 1, 0, 1, 'modelPriced')`,
              )
              .run(
                name,
                T0 + (row.minutes ?? 20) * MINUTE,
                MODEL,
                ENV,
                row.source ?? "thread",
                row.thread ?? null,
                row.folder ?? null,
                row.initiative ?? null,
              ),
          false,
        );
      const childTree = "~/.local/state/dispatch/child-trees/tabs-42e78233/1";
      stored("child", { source: "terminal", folder: childTree });
      stored("fixer", { source: "terminal", folder: "/tmp/dp-fix-copy-tabs-42e78233-1/repo" });
      stored("child-labelled", { source: "dispatch", folder: childTree, initiative: "other" });
      stored("driver-earlier", { thread: "driver-thread" });
      stored("driver-before-start", { thread: "driver-thread", minutes: 5 });
      stored("driver-days-later", { thread: "driver-thread", minutes: 2 * 24 * 60 });
      stored("driver-labelled", { thread: "driver-thread", initiative: "other" });
      stored("coordinator", { thread: "coordinator-thread" });

      yield* world.ingest.ingestNow();
      assert.deepStrictEqual(
        Object.fromEntries(
          world.rows().map((row) => [row.request_id, [row.initiative, row.source]]),
        ),
        {
          child: ["tabbed", "dispatch"],
          fixer: ["tabbed", "dispatch"],
          "child-labelled": ["other", "dispatch"],
          "driver-earlier": ["tabbed", "thread"],
          "driver-before-start": [null, "thread"],
          "driver-days-later": [null, "thread"],
          "driver-labelled": ["other", "thread"],
          coordinator: [null, "thread"],
        },
      );
    }).pipe(Effect.scoped),
  );

  it.effect("writes a terminal run's folder from home when it is outside every project", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({});
      yield* world.write(
        "claude-main/projects/scratch/s-terminal.jsonl",
        requestLine({
          requestId: "req-t1",
          atMs: T0 + MINUTE,
          sessionId: "s-terminal",
          cwd: NodePath.join(world.home, "scratch", "thing"),
        }) +
          requestLine({
            requestId: "req-t2",
            atMs: T0 + 2 * MINUTE,
            sessionId: "s-terminal",
            cwd: NodePath.join(world.home, "dev", "rucode", "apps"),
          }),
      );
      yield* world.ingest.ingestNow();
      assert.deepStrictEqual(
        world.rows().map((row) => pick(row, ["request_id", "source", "project_id", "folder"])),
        [
          { request_id: "req-t1", source: "terminal", project_id: null, folder: "~/scratch/thing" },
          { request_id: "req-t2", source: "terminal", project_id: "project-rucode", folder: null },
        ],
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "stores no prompt, response, tool output, email, organization name or raw account id",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ signIns: [signIn(SPARE_CLAUDE, SPARE)] });
        const cwd = NodePath.join(world.home, "dev", "rucode");
        yield* world.write(
          "claude-spare/projects/rucode/s-private.jsonl",
          ownerLine(ACCOUNT, ORG_ONE) +
            json({
              type: "user",
              timestamp: iso(T0 + MINUTE),
              sessionId: "s-private",
              cwd,
              message: { role: "user", content: `${PROMPT} ${EMAIL}` },
            }) +
            requestLine({
              requestId: "req-p1",
              atMs: T0 + 2 * MINUTE,
              sessionId: "s-private",
              cwd,
            }) +
            json({
              type: "user",
              timestamp: iso(T0 + 3 * MINUTE),
              sessionId: "s-private",
              cwd,
              toolUseResult: { stdout: TOOL_OUTPUT },
              message: { role: "user", content: [{ type: "tool_result", content: TOOL_OUTPUT }] },
            }),
        );
        yield* TestClock.adjust("5 minutes");
        yield* world.ingest.ingestNow();
        const rows = world.rows();
        assert.deepStrictEqual(rows, [
          {
            provider: "claude",
            request_id: "req-p1",
            at: T0 + 2 * MINUTE,
            model: MODEL,
            rate_model: null,
            speed: "standard",
            session_id: "s-private",
            account_key: SPARE,
            provider_account_hash: specHash(ACCOUNT, ORG_ONE),
            provider_instance_id: SPARE_CLAUDE,
            environment_id: ENV,
            origin: "transcript",
            source: "terminal",
            project_id: "project-rucode",
            thread_id: null,
            initiative: null,
            folder: null,
            input_tokens: 10,
            cache_write_5m_tokens: 0,
            cache_write_1h_tokens: 0,
            cache_read_tokens: 0,
            output_tokens: 5,
            reasoning_tokens: 0,
            cost_usd: REQUEST_COST,
            cost_source: "modelPriced",
            cost_input_usd: 10 * 3e-6,
            cost_cache_read_usd: 0,
            cost_cache_write_usd: 0,
            cost_output_usd: 5 * 1.5e-5,
            model_calls: null,
          },
        ]);
        const everyCell = world.withLedger((db) =>
          [
            "usage_records",
            "usage_sessions",
            "account_aliases",
            "instance_bindings",
            "ingest_cursors",
          ].flatMap((table) =>
            (db.prepare(`SELECT * FROM ${table}`).all() as Array<Record<string, unknown>>).flatMap(
              (row) => Object.values(row).map(String),
            ),
          ),
        );
        for (const secret of [PROMPT, RESPONSE, TOOL_OUTPUT, EMAIL, ORG_NAME, ACCOUNT, ORG_ONE]) {
          assert.isFalse(
            everyCell.some((cell) => cell.includes(secret)),
            `the ledger holds ${secret}`,
          );
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "hands the store a category split for a rate-priced request and none for a reported one",
    () =>
      Effect.gen(function* () {
        const inserted: Array<UsageLedgerStore.LedgerRecord> = [];
        const world = yield* makeWorld({ inserted });
        const cwd = NodePath.join(world.home, "dev", "rucode");
        yield* world.write(
          "claude-main/projects/rucode/s-split.jsonl",
          requestLine({ requestId: "req-s1", atMs: T0 + MINUTE, sessionId: "s-split", cwd }) +
            requestLine({
              requestId: "req-s2",
              atMs: T0 + 2 * MINUTE,
              sessionId: "s-split",
              cwd,
              costUsd: 0.5,
            }),
        );
        yield* world.ingest.ingestNow();
        const byRequest = (id: string) => inserted.find((record) => record.requestId === id);
        const priced = byRequest("req-s1");
        assert.strictEqual(priced?.costSource, "modelPriced");
        assert.deepStrictEqual(priced?.categoryCostUsd, {
          input: 10 * 3e-6,
          cacheRead: 0,
          cacheWrite: 0,
          output: 5 * 1.5e-5,
        });
        const split = priced?.categoryCostUsd;
        assert.closeTo(
          (split?.input ?? NaN) +
            (split?.cacheRead ?? NaN) +
            (split?.cacheWrite ?? NaN) +
            (split?.output ?? NaN),
          priced?.costUsd ?? NaN,
          1e-12,
        );
        const reported = byRequest("req-s2");
        assert.strictEqual(reported?.costSource, "providerReported");
        assert.strictEqual(reported?.costUsd, 0.5);
        assert.isNull(reported?.categoryCostUsd ?? null);
      }).pipe(Effect.scoped),
  );

  it.effect("resumes a grown file from its cursor instead of rereading it", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({});
      const cwd = NodePath.join(world.home, "dev", "rucode");
      const file = yield* world.write(
        "claude-main/projects/rucode/s-grow.jsonl",
        requestLine({ requestId: "req-g1", atMs: T0 + MINUTE, sessionId: "s-grow", cwd }),
      );
      yield* world.ingest.ingestNow();
      assert.deepStrictEqual(
        world.rows().map((row) => row.request_id),
        ["req-g1"],
      );
      // Removing the row shows whether the next pass rereads the file's start.
      world.withLedger((db) => db.exec("DELETE FROM usage_records"), false);
      yield* world.append(
        file,
        requestLine({ requestId: "req-g2", atMs: T0 + 2 * MINUTE, sessionId: "s-grow", cwd }),
      );
      yield* world.ingest.ingestNow();
      assert.deepStrictEqual(
        world.rows().map((row) => row.request_id),
        ["req-g2"],
      );
      const size = (yield* Effect.promise(() => NodeFSP.stat(file))).size;
      assert.deepStrictEqual(
        world.withLedger((db) =>
          db.prepare("SELECT path, resume_offset FROM ingest_cursors").all(),
        ),
        [{ path: file, resume_offset: size }],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("reports backfilling until the first pass finishes, then ready", () =>
    Effect.gen(function* () {
      const ratesGate = yield* Deferred.make<void>();
      const world = yield* makeWorld({ ratesGate });
      yield* world.write(
        "claude-main/projects/rucode/s-backfill.jsonl",
        requestLine({
          requestId: "req-bf",
          atMs: T0 - MINUTE,
          sessionId: "s-backfill",
          cwd: NodePath.join(world.home, "dev", "rucode"),
        }),
      );
      assert.deepStrictEqual(yield* world.ingest.status(), {
        state: "backfilling",
        reason: null,
        lastIngestAt: null,
      });
      yield* Deferred.succeed(ratesGate, undefined);
      yield* world.ingest.ingestNow();
      assert.deepStrictEqual(yield* world.ingest.status(), {
        state: "ready",
        reason: null,
        lastIngestAt: DateTime.makeUnsafe(T0),
      });
      assert.deepStrictEqual(yield* world.store.readThrough(), DateTime.makeUnsafe(T0));
      assert.deepStrictEqual(
        world.rows().map((row) => row.request_id),
        ["req-bf"],
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "skips a file that cannot be read with one warning and reads it on a later pass",
    () => {
      const logs: Array<string> = [];
      const logger = Logger.make(({ message }) => {
        logs.push(JSON.stringify(message));
      });
      return Effect.gen(function* () {
        const world = yield* makeWorld({});
        const cwd = NodePath.join(world.home, "dev", "rucode");
        const locked = yield* world.write(
          "claude-main/projects/rucode/s-locked.jsonl",
          requestLine({ requestId: "req-l1", atMs: T0 + MINUTE, sessionId: "s-locked", cwd }),
        );
        yield* world.write(
          "claude-main/projects/rucode/s-open.jsonl",
          requestLine({ requestId: "req-l2", atMs: T0 + MINUTE, sessionId: "s-open", cwd }),
        );
        yield* Effect.promise(() => NodeFSP.chmod(locked, 0o000));
        yield* world.ingest.ingestNow();
        yield* world.ingest.ingestNow();
        assert.deepStrictEqual(
          world.rows().map((row) => row.request_id),
          ["req-l2"],
        );
        assert.strictEqual(logs.filter((log) => log.includes("could not be read")).length, 1);
        yield* Effect.promise(() => NodeFSP.chmod(locked, 0o644));
        yield* world.ingest.ingestNow();
        assert.deepStrictEqual(
          world.rows().map((row) => row.request_id),
          ["req-l1", "req-l2"],
        );
      }).pipe(Effect.scoped, Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
    },
  );
});
