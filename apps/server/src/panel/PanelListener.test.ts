// oxlint-disable effecttsgo/node-builtin-import -- The tests hold ports and send raw request lines.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthRequestsAnswerScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts/auth";
import { RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as HttpServer from "effect/http/HttpServer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as TestClock from "effect/testing/TestClock";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PendingRequestInbox from "../pendingRequests/PendingRequestInbox.ts";
import * as DatabaseMigrationProgress from "../persistence/DatabaseMigrationProgress.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PanelListener from "./PanelListener.ts";

const layerEnvironmentAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-panel-listener-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerTest = Layer.mergeAll(layerEnvironmentAuth, NodeServices.layer, FetchHttpClient.layer);

const INDEX_HTML = "<!doctype html><title>RuCode</title>";
const APP_JS = 'export const panel = "built";';
const FAVICON = "favicon bytes";
const threadId = ThreadId.make("thread:desk");
const requestId = RuntimeRequestId.make("request:ok");
const createdAt = "2026-12-14T18:00:00.000Z";
const listedItem = {
  threadId: "thread:desk",
  requestId: "request:ok",
  projectName: "Alpha",
  threadTitle: "Ship it",
  createdAt,
  answerable: true,
  prompt: { type: "approval", requestKind: "command", prompt: "make clean", reason: null },
};

const makeStaticDir = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const staticDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-panel-static-" });
  yield* fs.makeDirectory(path.join(staticDir, "assets"));
  yield* fs.writeFileString(path.join(staticDir, "index.html"), INDEX_HTML);
  yield* fs.writeFileString(path.join(staticDir, "assets", "app-abcdef12.js"), APP_JS);
  yield* fs.writeFileString(path.join(staticDir, "favicon.ico"), FAVICON);
  return staticDir;
});

// Every call is recorded, so a route that reaches the inbox when it should not shows up.
const makeInbox = (calls: Array<string>, inboxRequestId = requestId) =>
  PendingRequestInbox.PendingRequestInbox.of({
    list: () =>
      Effect.sync(() => calls.push("list")).pipe(
        Effect.as({
          items: [
            {
              threadId,
              requestId: inboxRequestId,
              projectName: "Alpha",
              threadTitle: "Ship it",
              createdAt: DateTime.makeUnsafe(createdAt),
              answerable: true,
              prompt: {
                type: "approval" as const,
                requestKind: "command" as const,
                prompt: "make clean",
                reason: null,
              },
            },
          ],
        }),
      ),
    answer: (input) =>
      Effect.gen(function* () {
        calls.push(`answer:${input.threadId}:${input.requestId}`);
        if (input.threadId !== threadId || input.requestId !== inboxRequestId) {
          return yield* Effect.die(`unexpected answer arguments ${JSON.stringify(input)}`);
        }
        assert.deepStrictEqual(input.body, { type: "decision", decision: "accept" });
        return { outcome: "answered" as const };
      }),
  });

interface PanelResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly text: string;
}

const fetchFrom = (origin: string) =>
  Effect.fnUntraced(function* (
    path: string,
    init: {
      readonly method?: "GET" | "POST" | "DELETE";
      readonly token?: string;
      readonly body?: unknown;
    } = {},
  ) {
    const client = yield* HttpClient.HttpClient;
    const request = HttpClientRequest.make(
      init.method ?? (init.body === undefined ? "GET" : "POST"),
    )(
      `${origin}${path}`,
      init.token === undefined ? {} : { headers: { authorization: `Bearer ${init.token}` } },
    );
    const response = yield* client.execute(
      init.body === undefined
        ? request
        : HttpClientRequest.bodyText(request, JSON.stringify(init.body), "application/json"),
    );
    return {
      status: response.status,
      headers: response.headers,
      text: yield* response.text,
    } satisfies PanelResponse;
  }, Effect.orDie);

// Fetch normalizes dot segments before sending, so a raw request line needs node:http.
const rawGet = (port: number, path: string) =>
  Effect.promise(
    () =>
      new Promise<{ readonly status: number | undefined; readonly text: string }>(
        (resolve, reject) => {
          const request = NodeHttp.request({ host: "127.0.0.1", port, path }, (response) => {
            let text = "";
            response.setEncoding("utf8");
            response.on("data", (chunk: string) => {
              text += chunk;
            });
            response.on("end", () => resolve({ status: response.statusCode, text }));
          });
          request.on("error", reject);
          request.end();
        },
      ),
  );

const serveRoutes = Effect.fnUntraced(function* (
  overrides: Partial<ServerConfig.ServerConfig["Service"]> = {},
  inboxRequestId = requestId,
) {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const config = yield* ServerConfig.ServerConfig.pipe(
    Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-panel-config-" })),
  );
  const staticDir = yield* makeStaticDir();
  const calls: Array<string> = [];
  const services = yield* Layer.build(
    PanelListener.layerServe.pipe(
      Layer.provide(ServerConfig.layer({ ...config, staticDir, ...overrides })),
      Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
      Layer.provide(
        Layer.succeed(PendingRequestInbox.PendingRequestInbox, makeInbox(calls, inboxRequestId)),
      ),
      Layer.provideMerge(NodeHttpServer.layerTest),
    ),
  );
  const address = Context.get(services, HttpServer.HttpServer).address;
  assert(address._tag === "InetAddressV4");
  const issue = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
    auth.issueSession({ scopes, label: "Desk panel" });
  return {
    auth,
    calls,
    issue,
    port: address.port,
    send: fetchFrom(`http://127.0.0.1:${address.port}`),
  };
});

it.effect("serves /panel framed only by the configured origins, query string or not", () =>
  Effect.gen(function* () {
    const { send, calls } = yield* serveRoutes({
      panelFrameAncestors: ["http://192.168.8.8:8123", "https://ha.example"],
    });
    for (const path of ["/panel", "/panel?look=dusk&scale=1.5"]) {
      const response = yield* send(path);
      assert.deepStrictEqual(
        {
          status: response.status,
          text: response.text,
          contentType: response.headers["content-type"],
          csp: response.headers["content-security-policy"],
          frameOptions: response.headers["x-frame-options"],
        },
        {
          status: 200,
          text: INDEX_HTML,
          contentType: "text/html; charset=utf-8",
          csp: "frame-ancestors 'self' http://192.168.8.8:8123 https://ha.example",
          frameOptions: undefined,
        },
      );
    }
    assert.deepStrictEqual(calls, []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("serves /panel with frame-ancestors 'none' and DENY when no ancestors are set", () =>
  Effect.gen(function* () {
    for (const overrides of [{}, { panelFrameAncestors: [] }]) {
      const { send } = yield* serveRoutes(overrides);
      const response = yield* send("/panel");
      assert.deepStrictEqual(
        [
          response.status,
          response.text,
          response.headers["content-security-policy"],
          response.headers["x-frame-options"],
        ],
        [200, INDEX_HTML, "frame-ancestors 'none'", "DENY"],
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("serves built assets and root icons, and 404s a missing one without index.html", () =>
  Effect.gen(function* () {
    const { send, port } = yield* serveRoutes();
    const asset = yield* send("/assets/app-abcdef12.js");
    assert.deepStrictEqual([asset.status, asset.text], [200, APP_JS]);
    const favicon = yield* send("/favicon.ico");
    assert.deepStrictEqual([favicon.status, favicon.text], [200, FAVICON]);
    for (const path of ["/assets/missing.js", "/manifest.webmanifest", "/icon-192x192.png"]) {
      const missing = yield* send(path);
      assert.deepStrictEqual([path, missing.status], [path, 404]);
      assert.notInclude(missing.text, INDEX_HTML);
    }
    for (const path of ["/assets/../index.html", "/assets/%2e%2e/index.html"]) {
      const escaped = yield* rawGet(port, path);
      assert.deepStrictEqual([path, escaped.status], [path, 404]);
      assert.notInclude(escaped.text, INDEX_HTML);
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("answers 404 for every path outside the panel without reaching a handler", () =>
  Effect.gen(function* () {
    const { send, calls, issue } = yield* serveRoutes({
      panelFrameAncestors: ["http://192.168.8.8:8123"],
    });
    const owner = yield* issue([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]);
    for (const path of [
      "/",
      "/index.html",
      "/settings",
      "/panel/x",
      "/%70anel",
      "/favicon.ico/",
      "/ws",
      "/api/orchestration/shell",
      "/api/auth/session",
      "/mcp",
      "/.well-known/t3/environment",
      "/api/pending-requests/thread%3Adesk",
    ]) {
      const response = yield* send(path, { token: owner.token });
      assert.deepStrictEqual([path, response.status], [path, 404]);
      assert.notInclude(response.text, INDEX_HTML);
    }
    for (const [method, path] of [
      ["POST", "/panel"],
      ["POST", "/api/auth/browser-session"],
      ["POST", "/oauth/token"],
      ["POST", "/api/hooks/hook/token"],
      ["DELETE", "/api/pending-requests"],
    ] as const) {
      const response = yield* send(path, { method, token: owner.token });
      assert.deepStrictEqual([method, path, response.status], [method, path, 404]);
    }
    assert.deepStrictEqual(calls, []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("serves /panel from the static directory rather than redirecting to the dev server", () =>
  Effect.gen(function* () {
    const { send } = yield* serveRoutes({ devUrl: new URL("http://127.0.0.1:5733") });
    const response = yield* send("/panel");
    assert.deepStrictEqual([response.status, response.text], [200, INDEX_HTML]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("guards the pending-request endpoints with requests:answer", () =>
  Effect.gen(function* () {
    const { auth, send, calls, issue } = yield* serveRoutes();
    const answerPath = `/api/pending-requests/${encodeURIComponent(threadId)}/${encodeURIComponent(requestId)}/answer`;
    const accept = { type: "decision", decision: "accept" };
    const panel = yield* issue([AuthRequestsAnswerScope]);
    const operator = yield* issue([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]);

    assert.strictEqual((yield* send("/api/pending-requests")).status, 401);
    assert.strictEqual((yield* send(answerPath, { body: accept })).status, 401);

    for (const response of [
      yield* send("/api/pending-requests", { token: operator.token }),
      yield* send(answerPath, { token: operator.token, body: accept }),
    ]) {
      assert.strictEqual(response.status, 403);
      assert.deepInclude(JSON.parse(response.text), {
        code: "insufficient_scope",
        requiredScope: AuthRequestsAnswerScope,
      });
    }
    assert.deepStrictEqual(calls, []);

    const listed = yield* send("/api/pending-requests", { token: panel.token });
    assert.deepStrictEqual(
      [listed.status, JSON.parse(listed.text)],
      [200, { items: [listedItem] }],
    );
    const answered = yield* send(answerPath, { token: panel.token, body: accept });
    assert.deepStrictEqual(
      [answered.status, JSON.parse(answered.text)],
      [200, { outcome: "answered" }],
    );
    assert.deepStrictEqual(calls, ["list", "answer:thread:desk:request:ok"]);

    assert.isTrue(yield* auth.revokeSession(panel.sessionId));
    assert.strictEqual((yield* send("/api/pending-requests", { token: panel.token })).status, 401);
    assert.strictEqual((yield* send(answerPath, { token: panel.token, body: accept })).status, 401);
    assert.deepStrictEqual(calls, ["list", "answer:thread:desk:request:ok"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("routes long encoded request IDs while matching /panel strictly", () =>
  Effect.gen(function* () {
    const longRequestId = RuntimeRequestId.make(
      `runtime-request:provider:codex:native-request:${"a/b:".repeat(36)}`,
    );
    const { send, issue, calls } = yield* serveRoutes({}, longRequestId);
    const panel = yield* issue([AuthRequestsAnswerScope]);
    const answerPath = `/api/pending-requests/${encodeURIComponent(threadId)}/${encodeURIComponent(longRequestId)}/answer`;

    const response = yield* send(answerPath, {
      method: "POST",
      token: panel.token,
      body: { type: "decision", decision: "accept" },
    });
    assert.deepStrictEqual(
      [response.status, response.text],
      [200, JSON.stringify({ outcome: "answered" })],
    );

    for (const path of ["/panel/", "/Panel"]) {
      const missing = yield* send(path, { token: panel.token });
      assert.deepStrictEqual([path, missing.status], [path, 404]);
      assert.notInclude(missing.text, INDEX_HTML);
    }
    assert.deepStrictEqual(calls, [`answer:${threadId}:${longRequestId}`]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("closes connections from or to a non-private address and keeps private ones", () =>
  Effect.gen(function* () {
    const server = yield* PanelListener.makeNodeServer().pipe(
      Effect.provide(DatabaseMigrationProgress.layer),
    );
    const connect = (localAddress: string, remoteAddress: string) => {
      const socket = new NodeNet.Socket();
      Object.defineProperty(socket, "localAddress", { value: localAddress });
      Object.defineProperty(socket, "remoteAddress", { value: remoteAddress });
      server.emit("connection", socket);
      const destroyed = socket.destroyed;
      socket.destroy();
      return destroyed;
    };
    assert.deepStrictEqual(
      [
        connect("192.168.8.10", "8.8.8.8"),
        connect("203.0.113.5", "192.168.8.8"),
        connect("192.168.8.10", "192.168.8.8"),
        connect("127.0.0.1", "127.0.0.1"),
        connect("100.64.0.7", "100.64.0.9"),
      ],
      [true, true, false, false, false],
    );
  }).pipe(Effect.provide(Logger.layer([], { mergeWithExisting: false }))),
);

interface LogEntry {
  readonly level: string;
  readonly message: string;
  readonly fields: unknown;
}

const captureLogs = () => {
  const entries: Array<LogEntry> = [];
  // The logger reads the TestClock, so these show when each line was written in test time.
  const loggedAt: Array<number> = [];
  const waiters: Array<{ readonly count: number; readonly done: Deferred.Deferred<void> }> = [];
  // Only the panel listener's own lines; migrations and auth log on the way up.
  const logger = Logger.make(({ logLevel, message, date }) => {
    const parts = Array.isArray(message) ? message : [message];
    if (!/panel listener/i.test(String(parts[0]))) return;
    entries.push({ level: logLevel, message: String(parts[0]), fields: parts[1] });
    loggedAt.push(date.getTime());
    for (const waiter of waiters) {
      if (entries.length >= waiter.count) Deferred.doneUnsafe(waiter.done, Effect.void);
    }
  });
  const awaitEntries = Effect.fnUntraced(function* (count: number) {
    const done = yield* Deferred.make<void>();
    waiters.push({ count, done });
    if (entries.length >= count) yield* Deferred.succeed(done, undefined);
    yield* Deferred.await(done);
  });
  return {
    entries,
    loggedAt,
    awaitEntries,
    layer: Logger.layer([logger], { mergeWithExisting: false }),
  };
};

const holdPort = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<NodeNet.Server>((resolve) => {
        const holder = NodeNet.createServer();
        holder.listen(0, "127.0.0.1", () => resolve(holder));
      }),
  ),
  (holder) => Effect.promise(() => new Promise<void>((resolve) => holder.close(() => resolve()))),
);

const portOf = (holder: NodeNet.Server) => {
  const address = holder.address();
  assert(address !== null && typeof address === "object");
  return address.port;
};

const releasePort = (holder: NodeNet.Server) =>
  Effect.promise(() => new Promise<void>((resolve) => holder.close(() => resolve())));

const freePort = Effect.scoped(Effect.map(holdPort, portOf));

const buildListener = Effect.fnUntraced(function* (
  overrides: Partial<ServerConfig.ServerConfig["Service"]>,
  policy?: ManagedPolicyDocument,
) {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const config = yield* ServerConfig.ServerConfig.pipe(
    Effect.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-panel-config-" })),
  );
  const staticDir = yield* makeStaticDir();
  yield* Layer.build(
    PanelListener.layer.pipe(
      Layer.provide(ServerConfig.layer({ ...config, staticDir, ...overrides })),
      Layer.provide(ManagedPolicy.layerTest(policy)),
      Layer.provide(DatabaseMigrationProgress.layer),
      Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
      Layer.provide(Layer.succeed(PendingRequestInbox.PendingRequestInbox, makeInbox([]))),
      Layer.provide(NodeHttpServer.layerHttpServices),
    ),
  );
});

it.effect("starts no listener when no panel port is configured", () => {
  const logs = captureLogs();
  return Effect.gen(function* () {
    yield* buildListener({ panelHost: "127.0.0.1", panelFrameAncestors: ["http://a.example"] });
    yield* TestClock.adjust(Duration.minutes(2));
    assert.deepStrictEqual(logs.entries, []);
  }).pipe(Effect.provide(Layer.mergeAll(layerTest, logs.layer)));
});

it.effect("logs a bind failure, keeps the layer up and binds on the 30 second retry", () => {
  const logs = captureLogs();
  return Effect.gen(function* () {
    const holder = yield* holdPort;
    const port = portOf(holder);
    yield* buildListener({
      panelHost: "127.0.0.1",
      panelPort: port,
      panelFrameAncestors: ["http://192.168.8.8:8123"],
    });
    yield* logs.awaitEntries(1);
    assert.deepStrictEqual(logs.entries, [
      {
        level: "Warn",
        message: "Panel listener could not bind; retrying in 30 seconds",
        fields: { host: "127.0.0.1", port, reason: "EADDRINUSE" },
      },
    ]);

    yield* TestClock.adjust(Duration.seconds(30));
    yield* logs.awaitEntries(2);
    assert.deepStrictEqual(logs.entries[1], logs.entries[0]);

    yield* releasePort(holder);
    yield* TestClock.adjust(Duration.seconds(30));
    yield* logs.awaitEntries(3);
    const [firstFailure = 0, ...later] = logs.loggedAt;
    assert.deepStrictEqual(
      later.map((at) => at - firstFailure),
      [30_000, 60_000],
    );
    assert.deepStrictEqual(logs.entries[2], {
      level: "Info",
      message: "Panel listener ready",
      fields: { url: `http://127.0.0.1:${port}/panel` },
    });

    const response = yield* fetchFrom(`http://127.0.0.1:${port}`)("/panel");
    assert.deepStrictEqual(
      [response.status, response.text, response.headers["content-security-policy"]],
      [200, INDEX_HTML, "frame-ancestors 'self' http://192.168.8.8:8123"],
    );
    assert.strictEqual((yield* fetchFrom(`http://127.0.0.1:${port}`)("/")).status, 404);
  }).pipe(Effect.provide(Layer.mergeAll(layerTest, logs.layer)));
});

const localBrowserOnly: ManagedPolicyDocument = {
  schemaVersion: 1,
  organization: "Example Corp",
  limits: { clients: ["local-browser"] },
};

it.effect(
  "refuses a non-loopback panel host when the managed policy allows no remote clients",
  () => {
    const logs = captureLogs();
    return Effect.gen(function* () {
      const port = yield* freePort;
      yield* buildListener({ panelHost: "192.168.8.10", panelPort: port }, localBrowserOnly);
      yield* logs.awaitEntries(1);
      yield* TestClock.adjust(Duration.minutes(2));
      assert.strictEqual(logs.entries.length, 1);
      assert.deepInclude(logs.entries[0], {
        level: "Error",
        message: "The managed policy does not allow the panel listener",
      });
      assert.deepInclude(logs.entries[0]?.fields, { host: "192.168.8.10", port });
    }).pipe(Effect.provide(Layer.mergeAll(layerTest, logs.layer)));
  },
);

it.effect("binds a loopback panel host under a policy that allows only this machine", () => {
  const logs = captureLogs();
  return Effect.gen(function* () {
    const port = yield* freePort;
    yield* buildListener({ panelHost: "127.0.0.1", panelPort: port }, localBrowserOnly);
    yield* logs.awaitEntries(1);
    assert.deepStrictEqual(logs.entries, [
      {
        level: "Info",
        message: "Panel listener ready",
        fields: { url: `http://127.0.0.1:${port}/panel` },
      },
    ]);
    const response = yield* fetchFrom(`http://127.0.0.1:${port}`)("/panel");
    assert.strictEqual(response.status, 200);
  }).pipe(Effect.provide(Layer.mergeAll(layerTest, logs.layer)));
});
