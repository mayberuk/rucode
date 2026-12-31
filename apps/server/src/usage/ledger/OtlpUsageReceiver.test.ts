// oxlint-disable effecttsgo/node-builtin-import -- Fixtures set file modes the Effect file system cannot.
import * as NodeFS from "node:fs";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { AccountKey } from "@t3tools/contracts/accounts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import { ServerEnvironmentIdentity } from "../../environment/ServerEnvironment.ts";
import * as Receiver from "./OtlpUsageReceiver.ts";
import * as UsageLedgerStore from "./UsageLedgerStore.ts";

const environmentId = EnvironmentId.make("env-devbox");
const AT_MS = Date.parse("2026-12-21T10:30:00.000Z");
const MIB = 1024 * 1024;
const OLD_TOKEN = "ab".repeat(32);
const FIRST_PORT = 41_001;
const SECOND_PORT = 41_002;
const THIRD_PORT = 41_005;

const testEnv = ServerConfig.layerTest(process.cwd(), { prefix: "t3-otel-receiver-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const identity = Layer.succeed(ServerEnvironmentIdentity, {
  getEnvironmentId: Effect.succeed(environmentId),
});

type Env = ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path | Scope.Scope;
const receiverTest = <E>(name: string, body: () => Effect.Effect<void, E, Env>) =>
  it.effect(name, () => body().pipe(Effect.scoped, Effect.provide(testEnv)));

const usageDir = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  return (yield* Path.Path).join(stateDir, "usage");
});
const receiverFile = Effect.map(usageDir, (dir) => `${dir}/otel-receiver.json`);
const readReceiverFile = Effect.map(receiverFile, (file) => ({
  contents: JSON.parse(NodeFS.readFileSync(file, "utf8")) as Record<string, unknown>,
  mode: NodeFS.statSync(file).mode & 0o777,
}));
const writeReceiverFile = (contents: unknown, mode: number) =>
  Effect.gen(function* () {
    const file = yield* receiverFile;
    NodeFS.mkdirSync(yield* usageDir, { recursive: true });
    NodeFS.writeFileSync(file, JSON.stringify(contents), { mode });
    NodeFS.chmodSync(file, mode);
  });

/** A listener that records each port asked for and answers from `ports` in order. */
const fakeListener = (
  ports: ReadonlyArray<number | "inUse" | "refused">,
): {
  readonly bind: Receiver.BindLoopback;
  readonly asked: Array<number>;
  readonly handler: () => Receiver.OtlpRequestHandler;
} => {
  const asked: Array<number> = [];
  let handler: Receiver.OtlpRequestHandler | undefined;
  return {
    asked,
    handler: () => {
      if (handler === undefined) throw new Error("The receiver never bound.");
      return handler;
    },
    bind: (port, handle) => {
      const answer = ports[asked.length];
      asked.push(port);
      if (typeof answer === "number") {
        handler = handle;
        return Effect.succeed(answer);
      }
      return Effect.fail(
        new Receiver.OtlpReceiverBindError({
          port,
          addressInUse: answer === "inUse",
          cause: new Error(answer ?? "unexpected bind"),
        }),
      );
    },
  };
};

const start = (listener: ReturnType<typeof fakeListener>) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      Receiver.layerWith(listener.bind).pipe(
        Layer.provideMerge(UsageLedgerStore.layer),
        Layer.provide(identity),
      ),
    );
    return {
      receiver: Context.get(context, Receiver.OtlpUsageReceiver),
      store: Context.get(context, UsageLedgerStore.UsageLedgerStore),
    };
  });

const startListening = Effect.gen(function* () {
  const listener = fakeListener([FIRST_PORT]);
  const started = yield* start(listener);
  const { contents } = yield* readReceiverFile;
  return { ...started, handle: listener.handler(), token: String(contents.token) };
});

const request = (input: {
  readonly path?: string;
  readonly method?: string;
  readonly headers?: Record<string, string>;
  readonly chunks?: ReadonlyArray<Uint8Array | string>;
}): Receiver.OtlpRequest => ({
  method: input.method ?? "POST",
  url: input.path ?? "/v1/logs",
  headers: input.headers ?? {},
  async *[Symbol.asyncIterator]() {
    yield* input.chunks ?? [];
  },
});

const jsonHeaders = (token: string) => ({
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
});

const attrs = (values: Record<string, unknown>) =>
  Object.entries(values).map(([key, value]) => ({ key, value }));

const apiRequest = (requestId: string, extra: Record<string, unknown> = {}) => ({
  timeUnixNano: (BigInt(AT_MS) * 1_000_000n).toString(),
  attributes: attrs({
    "event.name": { stringValue: "claude_code.api_request" },
    request_id: { stringValue: requestId },
    model: { stringValue: "claude-opus-4-5" },
    input_tokens: { intValue: "12" },
    output_tokens: { intValue: "340" },
    cache_read_tokens: { intValue: "5600" },
    cache_creation_5m_tokens: { intValue: "70" },
    cache_creation_1h_tokens: { intValue: "800" },
    cost_usd: { doubleValue: 0.125 },
    "session.id": { stringValue: "session-a" },
    "user.account_uuid": { stringValue: "acct-uuid-1" },
    "organization.id": { stringValue: "org-1" },
    ...extra,
  }),
});

const otlpBody = (logRecords: ReadonlyArray<unknown>) =>
  JSON.stringify({
    resourceLogs: [
      {
        resource: { attributes: attrs({ "t3.initiative": { stringValue: "account-fleet" } }) },
        scopeLogs: [{ scope: { name: "com.anthropic.claude_code.events" }, logRecords }],
      },
    ],
  });

interface StoredRow {
  readonly [column: string]: unknown;
}
const storedRows = Effect.gen(function* () {
  const filename = `${yield* usageDir}/ledger.sqlite`;
  return yield* SqlClient.SqlClient.pipe(
    Effect.flatMap((sql) => sql<StoredRow>`SELECT * FROM usage_records ORDER BY request_id`),
    Effect.provide(NodeSqliteClient.layer({ filename, readonly: true })),
  );
});

describe("OtlpUsageReceiver start", () => {
  receiverTest("first start picks a free port, writes a 0600 token file and listens", () =>
    Effect.gen(function* () {
      const listener = fakeListener([FIRST_PORT]);
      const { receiver } = yield* start(listener);
      const { contents, mode } = yield* readReceiverFile;
      assert.deepStrictEqual(listener.asked, [0]);
      assert.strictEqual(receiver.status, "listening");
      assert.strictEqual(receiver.endpoint, `http://127.0.0.1:${FIRST_PORT}/v1/logs`);
      assert.strictEqual(contents.version, 1);
      assert.strictEqual(contents.port, FIRST_PORT);
      assert.match(String(contents.token), /^[0-9a-f]{64}$/);
      assert.strictEqual(mode, 0o600);
    }),
  );

  receiverTest("a later start reuses the port and token and narrows a wider file to 0600", () =>
    Effect.gen(function* () {
      yield* writeReceiverFile({ version: 1, port: FIRST_PORT, token: OLD_TOKEN }, 0o644);
      const listener = fakeListener([FIRST_PORT]);
      const { receiver } = yield* start(listener);
      assert.deepStrictEqual(listener.asked, [FIRST_PORT]);
      assert.strictEqual(receiver.endpoint, `http://127.0.0.1:${FIRST_PORT}/v1/logs`);
      assert.deepStrictEqual(yield* readReceiverFile, {
        contents: { version: 1, port: FIRST_PORT, token: OLD_TOKEN },
        mode: 0o600,
      });
    }),
  );

  receiverTest("a taken port moves to a free one and keeps the token", () =>
    Effect.gen(function* () {
      yield* writeReceiverFile({ version: 1, port: FIRST_PORT, token: OLD_TOKEN }, 0o600);
      const listener = fakeListener(["inUse", SECOND_PORT]);
      const { receiver } = yield* start(listener);
      assert.deepStrictEqual(listener.asked, [FIRST_PORT, 0]);
      assert.strictEqual(receiver.endpoint, `http://127.0.0.1:${SECOND_PORT}/v1/logs`);
      assert.deepStrictEqual(yield* readReceiverFile, {
        contents: { version: 1, port: SECOND_PORT, token: OLD_TOKEN },
        mode: 0o600,
      });
    }),
  );

  receiverTest("a malformed receiver file is replaced with a fresh token", () =>
    Effect.gen(function* () {
      yield* writeReceiverFile({ version: 1, port: FIRST_PORT, token: "short" }, 0o600);
      const listener = fakeListener([THIRD_PORT]);
      yield* start(listener);
      const { contents } = yield* readReceiverFile;
      assert.deepStrictEqual(listener.asked, [0]);
      assert.strictEqual(contents.port, THIRD_PORT);
      assert.match(String(contents.token), /^[0-9a-f]{64}$/);
    }),
  );

  receiverTest("a bind failure reports failed, writes nothing and still builds", () =>
    Effect.gen(function* () {
      const listener = fakeListener(["refused"]);
      const { receiver, store } = yield* start(listener);
      assert.deepStrictEqual(listener.asked, [0]);
      assert.deepStrictEqual(
        { status: receiver.status, endpoint: receiver.endpoint },
        { status: "failed", endpoint: null },
      );
      assert.isFalse(NodeFS.existsSync(yield* receiverFile));
      assert.strictEqual((yield* store.status()).state, "ready");
    }),
  );

  receiverTest("a taken old port with no free port left reports failed", () =>
    Effect.gen(function* () {
      yield* writeReceiverFile({ version: 1, port: FIRST_PORT, token: OLD_TOKEN }, 0o600);
      const listener = fakeListener(["inUse", "refused"]);
      const { receiver } = yield* start(listener);
      assert.deepStrictEqual(listener.asked, [FIRST_PORT, 0]);
      assert.strictEqual(receiver.status, "failed");
    }),
  );

  receiverTest("a ledger in a newer format leaves the receiver off without binding", () =>
    Effect.gen(function* () {
      NodeFS.mkdirSync(yield* usageDir, { recursive: true });
      yield* SqlClient.SqlClient.pipe(
        Effect.flatMap((sql) =>
          Effect.gen(function* () {
            yield* sql`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;
            yield* sql`INSERT INTO meta (key, value) VALUES ('format_version', '999')`;
          }),
        ),
        Effect.provide(NodeSqliteClient.layer({ filename: `${yield* usageDir}/ledger.sqlite` })),
      );
      const listener = fakeListener([FIRST_PORT]);
      const { receiver } = yield* start(listener);
      assert.deepStrictEqual(listener.asked, []);
      assert.deepStrictEqual(
        { status: receiver.status, endpoint: receiver.endpoint },
        { status: "off", endpoint: null },
      );
    }),
  );
});

describe("OtlpUsageReceiver requests", () => {
  const refusals = [
    {
      name: "no token",
      input: { headers: { "content-type": "application/json" } },
      status: 401,
    },
    {
      name: "a wrong token of the same length",
      input: { headers: jsonHeaders("cd".repeat(32)) },
      status: 401,
    },
    {
      name: "a wrong token of another length",
      input: { headers: jsonHeaders("cd") },
      status: 401,
    },
    {
      name: "the token without the Bearer scheme",
      input: { token: true, headers: { "content-type": "application/json" } },
      status: 401,
    },
    {
      name: "another path",
      input: { path: "/v1/metrics", authorized: true },
      status: 404,
    },
    {
      name: "a path below the logs path",
      input: { path: "/v1/logs/extra", authorized: true },
      status: 404,
    },
    {
      name: "a GET",
      input: { method: "GET", authorized: true },
      status: 405,
    },
  ] as const;

  it.effect.each(refusals)("answers $status to $name and stores nothing", ({ input, status }) =>
    Effect.gen(function* () {
      const { handle, token } = yield* startListening;
      const headers =
        "authorized" in input
          ? jsonHeaders(token)
          : "token" in input
            ? { ...input.headers, authorization: token }
            : input.headers;
      const response = yield* handle(
        request({
          ...("path" in input ? { path: input.path } : {}),
          ...("method" in input ? { method: input.method } : {}),
          headers,
          chunks: [otlpBody([apiRequest("req_refused")])],
        }),
      );
      assert.strictEqual(response.status, status);
      assert.deepStrictEqual(yield* storedRows, []);
    }).pipe(Effect.scoped, Effect.provide(testEnv)),
  );

  it.effect.each(["application/x-protobuf", "application/protobuf", "text/plain"])(
    "answers 415 naming http/json to content type %s",
    (contentType) =>
      Effect.gen(function* () {
        const { handle, token } = yield* startListening;
        const response = yield* handle(
          request({
            headers: { authorization: `Bearer ${token}`, "content-type": contentType },
            chunks: [otlpBody([apiRequest("req_proto")])],
          }),
        );
        assert.strictEqual(response.status, 415);
        assert.include(response.body, "OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json");
        assert.deepStrictEqual(yield* storedRows, []);
      }).pipe(Effect.scoped, Effect.provide(testEnv)),
  );

  const padded = (size: number) => {
    const json = otlpBody([apiRequest("req_sized")]);
    return json + " ".repeat(size - Buffer.byteLength(json));
  };
  const sizes = [
    { name: "a 2 MiB body", chunks: [padded(MIB), padded(MIB)], headers: {}, status: 413 },
    {
      name: "a body one byte over 1 MiB",
      chunks: [padded(MIB - 1), "  "],
      headers: {},
      status: 413,
    },
    {
      name: "a declared length over 1 MiB",
      chunks: [otlpBody([apiRequest("req_sized")])],
      headers: { "content-length": String(MIB + 1) },
      status: 413,
    },
    { name: "a body of exactly 1 MiB", chunks: [padded(MIB)], headers: {}, status: 200 },
  ];
  it.effect.each(sizes)("answers $status to $name", ({ chunks, headers, status }) =>
    Effect.gen(function* () {
      const { handle, token } = yield* startListening;
      const response = yield* handle(
        request({ headers: { ...jsonHeaders(token), ...headers }, chunks }),
      );
      assert.strictEqual(response.status, status);
      const stored = (yield* storedRows).map((row) => row.request_id);
      assert.deepStrictEqual(stored, status === 200 ? ["req_sized"] : []);
    }).pipe(Effect.scoped, Effect.provide(testEnv)),
  );

  receiverTest("answers 400 to a body that is not JSON", () =>
    Effect.gen(function* () {
      const { handle, token } = yield* startListening;
      const response = yield* handle(
        request({ headers: jsonHeaders(token), chunks: ["{not json"] }),
      );
      assert.strictEqual(response.status, 400);
      assert.deepStrictEqual(yield* storedRows, []);
    }),
  );

  receiverTest("stores the api_request event, drops the other and answers 200 {}", () =>
    Effect.gen(function* () {
      const { handle, token } = yield* startListening;
      const other = {
        attributes: attrs({
          "event.name": { stringValue: "claude_code.tool_result" },
          request_id: { stringValue: "req_tool" },
          model: { stringValue: "claude-opus-4-5" },
        }),
      };
      const json = otlpBody([other, apiRequest("req_011")]);
      const response = yield* handle(
        request({
          headers: { ...jsonHeaders(token), "content-type": "application/json; charset=utf-8" },
          chunks: [json.slice(0, 40), Buffer.from(json.slice(40))],
        }),
      );
      assert.deepStrictEqual(response, { status: 200, body: "{}" });
      const rows = yield* storedRows;
      assert.strictEqual(rows.length, 1);
      assert.deepInclude(rows[0], {
        provider: "claude",
        request_id: "req_011",
        at: AT_MS,
        model: "claude-opus-4-5",
        session_id: "session-a",
        account_key: null,
        provider_account_hash: "2313e166c31de932",
        provider_instance_id: null,
        environment_id: environmentId,
        origin: "otel",
        source: "dispatch",
        project_id: null,
        thread_id: null,
        initiative: "account-fleet",
        folder: null,
        input_tokens: 12,
        cache_write_5m_tokens: 70,
        cache_write_1h_tokens: 800,
        cache_read_tokens: 5600,
        output_tokens: 340,
        reasoning_tokens: 0,
        cost_usd: 0.125,
        cost_source: "providerReported",
        cost_input_usd: null,
        cost_cache_read_usd: null,
        cost_cache_write_usd: null,
        cost_output_usd: null,
      });
    }),
  );

  receiverTest("takes the account key from a learned alias", () =>
    Effect.gen(function* () {
      const { handle, token, store } = yield* startListening;
      const main = AccountKey.make("claudeAgent:main:none");
      yield* store.learnAlias({
        provider: "claude",
        providerAccountHash: "2313e166c31de932",
        accountKey: main,
        learnedAt: DateTime.makeUnsafe(AT_MS),
      });
      yield* handle(
        request({ headers: jsonHeaders(token), chunks: [otlpBody([apiRequest("req_011")])] }),
      );
      assert.deepStrictEqual(
        (yield* storedRows).map((row) => row.account_key),
        [main],
      );
    }),
  );

  receiverTest("merges into the transcript row with the same request id", () =>
    Effect.gen(function* () {
      const { handle, token, store } = yield* startListening;
      const threadId = ThreadId.make("thread-1");
      yield* store.insertRecords([
        {
          provider: "claude",
          requestId: "req_011",
          at: DateTime.makeUnsafe(AT_MS),
          model: "claude-opus-4-5",
          sessionId: "session-a",
          accountKey: null,
          providerAccountHash: null,
          providerInstanceId: null,
          environmentId,
          origin: "transcript",
          source: "thread",
          projectId: null,
          threadId,
          initiative: null,
          folder: null,
          tokens: {
            input: 12,
            cacheWrite5m: 70,
            cacheWrite1h: 800,
            cacheRead: 5600,
            output: 340,
            reasoning: 0,
          },
          costUsd: 0.1,
          costSource: "modelPriced",
          rateModel: null,
          speed: "standard",
        },
      ]);
      const response = yield* handle(
        request({ headers: jsonHeaders(token), chunks: [otlpBody([apiRequest("req_011")])] }),
      );
      assert.strictEqual(response.status, 200);
      const rows = yield* storedRows;
      assert.strictEqual(rows.length, 1);
      assert.deepInclude(rows[0], {
        request_id: "req_011",
        origin: "transcript",
        source: "thread",
        thread_id: threadId,
        cost_usd: 0.125,
        cost_source: "providerReported",
      });
      const result = yield* store.query({
        start: DateTime.makeUnsafe(AT_MS - 3_600_000),
        end: DateTime.makeUnsafe(AT_MS + 3_600_000),
        bucket: "hour",
        groupBy: "account",
        filter: {},
        compareWithPrevious: false,
      });
      assert.strictEqual(result.totals.requests, 1);
    }),
  );

  receiverTest("keeps prompt-bearing attributes out of every stored column", () =>
    Effect.gen(function* () {
      const { handle, token } = yield* startListening;
      const secrets = {
        prompt: { stringValue: "SECRET-PROMPT" },
        tool_input: { stringValue: "SECRET-TOOL-INPUT" },
        "user.email": { stringValue: "SECRET-EMAIL" },
        response: { stringValue: "SECRET-RESPONSE" },
      };
      const userPrompt = {
        attributes: attrs({
          "event.name": { stringValue: "claude_code.user_prompt" },
          request_id: { stringValue: "req_prompt" },
          model: { stringValue: "claude-opus-4-5" },
          ...secrets,
        }),
      };
      yield* handle(
        request({
          headers: jsonHeaders(token),
          chunks: [otlpBody([userPrompt, apiRequest("req_011", secrets)])],
        }),
      );
      const rows = yield* storedRows;
      assert.strictEqual(rows.length, 1);
      const stored = JSON.stringify(rows);
      for (const secret of ["SECRET-", "acct-uuid-1", "org-1"]) {
        assert.notInclude(stored, secret);
      }
    }),
  );
});
