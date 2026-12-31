// oxlint-disable effecttsgo/node-builtin-import -- Effect has no raw loopback HTTP listener or constant-time compare.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";

import { PortSchema } from "@t3tools/contracts/baseSchemas";
import type { UsageLedgerStatus } from "@t3tools/contracts/usageLedger";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import * as ServerConfig from "../../config.ts";
import { ServerEnvironmentIdentity } from "../../environment/ServerEnvironment.ts";
import { usageRecordsFromOtlpLogs } from "./otlpUsageEvents.ts";
import {
  type LedgerAlias,
  UsageLedgerStore,
  type UsageLedgerStoreError,
  type UsageLedgerUnavailableError,
} from "./UsageLedgerStore.ts";

export const OTEL_RECEIVER_FILE = "otel-receiver.json";
export const OTLP_LOGS_PATH = "/v1/logs";
export const MAX_OTLP_BODY_BYTES = 1024 * 1024;
const LOOPBACK_HOST = "127.0.0.1";
const PICK_FREE_PORT = 0;
const OWNER_ONLY = 0o600;

export const OtelReceiverFile = Schema.Struct({
  version: Schema.Literal(1),
  port: PortSchema,
  token: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});
export type OtelReceiverFile = typeof OtelReceiverFile.Type;
const OtelReceiverFileJson = Schema.fromJsonString(OtelReceiverFile);
const decodeReceiverFile = Schema.decodeUnknownOption(OtelReceiverFileJson);
const encodeReceiverFile = Schema.encodeEffect(OtelReceiverFileJson);
const decodeJsonBody = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export type OtelReceiverStatus = UsageLedgerStatus["otelReceiver"];

export class OtlpUsageReceiver extends Context.Service<
  OtlpUsageReceiver,
  {
    readonly status: OtelReceiverStatus;
    /** The OTLP logs URL while listening, else null. */
    readonly endpoint: string | null;
  }
>()("t3/usage/ledger/OtlpUsageReceiver") {}

export class OtlpReceiverBindError extends Schema.TaggedError<OtlpReceiverBindError>()(
  "OtlpReceiverBindError",
  { port: Schema.Number, addressInUse: Schema.Boolean, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The usage receiver could not listen on ${LOOPBACK_HOST}:${String(this.port)}.`;
  }
}

class OtlpBodyReadError extends Schema.TaggedError<OtlpBodyReadError>()("OtlpBodyReadError", {
  cause: Schema.Defect(),
}) {}

type IngestError = UsageLedgerUnavailableError | UsageLedgerStoreError;

export interface OtlpRequest extends AsyncIterable<Uint8Array | string> {
  readonly method?: string | undefined;
  readonly url?: string | undefined;
  readonly headers: NodeHttp.IncomingHttpHeaders;
}

export interface OtlpResponse {
  readonly status: number;
  readonly body: string;
}

export type OtlpRequestHandler = (request: OtlpRequest) => Effect.Effect<OtlpResponse>;

/** Listens on loopback for the life of the scope and succeeds with the bound port. */
export type BindLoopback = (
  port: number,
  handle: OtlpRequestHandler,
) => Effect.Effect<number, OtlpReceiverBindError, Scope.Scope>;

export const otelReceiverEndpoint = (port: number) =>
  `http://${LOOPBACK_HOST}:${String(port)}${OTLP_LOGS_PATH}`;

export const otelReceiverFilePath = Effect.fn("OtlpUsageReceiver.filePath")(function* (
  stateDir: string,
) {
  return (yield* Path.Path).join(stateDir, "usage", OTEL_RECEIVER_FILE);
});

/** None when the file is missing, unreadable or not a receiver file. */
export const readOtelReceiverFile = Effect.fn("OtlpUsageReceiver.readFile")(function* (
  filePath: string,
) {
  const text = yield* (yield* FileSystem.FileSystem).readFileString(filePath).pipe(Effect.option);
  return Option.flatMap(text, decodeReceiverFile);
});

const digest = (value: string) => NodeCrypto.createHash("sha256").update(value).digest();
// Equal-length digests let timingSafeEqual compare without leaking the token's length.
const tokensMatch = (presented: string, expected: string) =>
  NodeCrypto.timingSafeEqual(digest(presented), digest(expected));

const BEARER = /^Bearer\s+(\S+)\s*$/i;

const reply = (status: number, message?: string): OtlpResponse => ({
  status,
  body: JSON.stringify(message === undefined ? {} : { message }),
});

const singleHeader = (value: string | ReadonlyArray<string> | undefined) =>
  typeof value === "string" ? value : undefined;

// Reads by hand rather than `for await`: leaving that loop early destroys the socket before 413 is sent.
const readBody = (request: OtlpRequest) =>
  Effect.tryPromise({
    try: async () => {
      const iterator = request[Symbol.asyncIterator]();
      const chunks: Array<Buffer> = [];
      let size = 0;
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
        const chunk = typeof next.value === "string" ? Buffer.from(next.value) : next.value;
        size += chunk.byteLength;
        if (size > MAX_OTLP_BODY_BYTES) return null;
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks).toString("utf8");
    },
    catch: (cause) => new OtlpBodyReadError({ cause }),
  });

/** Answers one OTLP/HTTP request; `ingest` runs only for an authorized JSON body within the size limit. */
export const makeOtlpRequestHandler =
  (input: {
    readonly token: string;
    readonly ingest: (body: unknown) => Effect.Effect<void, IngestError>;
  }): OtlpRequestHandler =>
  (request) =>
    Effect.gen(function* () {
      const url = URL.parse(request.url ?? "/", `http://${LOOPBACK_HOST}`);
      if (url?.pathname !== OTLP_LOGS_PATH) return reply(404, "Not found.");
      if (request.method !== "POST") return reply(405, "Use POST.");
      const presented = BEARER.exec(singleHeader(request.headers.authorization) ?? "")?.[1];
      if (presented === undefined || !tokensMatch(presented, input.token)) {
        return reply(401, "Missing or wrong bearer token. Run `t3 usage otel-env` for the header.");
      }
      const mediaType = (singleHeader(request.headers["content-type"]) ?? "")
        .split(";", 1)[0]!
        .trim()
        .toLowerCase();
      if (mediaType !== "application/json") {
        return reply(
          415,
          "This receiver accepts OTLP/HTTP JSON only. Set OTEL_EXPORTER_OTLP_LOGS_PROTOCOL=http/json.",
        );
      }
      if (Number(singleHeader(request.headers["content-length"]) ?? 0) > MAX_OTLP_BODY_BYTES) {
        return reply(413, "The body is larger than 1 MiB.");
      }
      const text = yield* readBody(request).pipe(Effect.option);
      if (Option.isNone(text)) return reply(400, "The body could not be read.");
      if (text.value === null) return reply(413, "The body is larger than 1 MiB.");
      const body = decodeJsonBody(text.value);
      if (Option.isNone(body)) return reply(400, "The body is not JSON.");
      const stored = yield* input.ingest(body.value).pipe(
        Effect.tapCause((cause) =>
          Effect.logWarning("The usage receiver could not store a batch.", cause),
        ),
        Effect.exit,
      );
      return Exit.isSuccess(stored) ? reply(200) : reply(503, "The usage ledger is unavailable.");
    });

const bindNodeLoopback: BindLoopback = Effect.fn("OtlpUsageReceiver.bindLoopback")(function* (
  port: number,
  handle: OtlpRequestHandler,
) {
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const server = yield* Effect.acquireRelease(
    Effect.callback<NodeHttp.Server, OtlpReceiverBindError>((resume) => {
      const server = NodeHttp.createServer((request, response) => {
        runFork(
          handle(request).pipe(
            Effect.flatMap(({ status, body }) =>
              Effect.sync(() => {
                if (response.headersSent) return;
                response
                  .writeHead(status, {
                    "content-type": "application/json",
                    ...(status === 413 ? { connection: "close" } : {}),
                  })
                  .end(body);
              }),
            ),
          ),
        );
      });
      let listening = false;
      server.on("error", (cause: NodeJS.ErrnoException) => {
        if (listening) return;
        resume(
          Effect.fail(
            new OtlpReceiverBindError({ port, addressInUse: cause.code === "EADDRINUSE", cause }),
          ),
        );
      });
      server.listen(port, LOOPBACK_HOST, () => {
        listening = true;
        resume(Effect.succeed(server));
      });
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        server.closeAllConnections();
        server.close(() => resume(Effect.void));
      }),
  );
  const address = server.address();
  return typeof address === "object" && address !== null ? address.port : port;
});

const startReceiver = Effect.fn("OtlpUsageReceiver.start")(function* (
  bind: BindLoopback,
  ingest: (body: unknown) => Effect.Effect<void, IngestError>,
) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const platform = yield* HostProcess.Platform;
  const filePath = yield* otelReceiverFilePath(stateDir);
  const previous = Option.getOrUndefined(yield* readOtelReceiverFile(filePath));
  const token = previous?.token ?? NodeCrypto.randomBytes(32).toString("hex");
  const handle = makeOtlpRequestHandler({ token, ingest });
  const port = yield* previous === undefined
    ? bind(PICK_FREE_PORT, handle)
    : bind(previous.port, handle).pipe(
        Effect.catchIf(
          (error) => error.addressInUse,
          () => bind(PICK_FREE_PORT, handle),
        ),
      );
  const tooOpen =
    previous !== undefined &&
    platform !== "win32" &&
    ((yield* fs.stat(filePath)).mode & 0o077) !== 0;
  if (previous?.port !== port || previous.token !== token || tooOpen) {
    const file: OtelReceiverFile = { version: 1, port, token };
    yield* writeFileStringAtomically({
      filePath,
      contents: `${yield* encodeReceiverFile(file)}\n`,
    });
    // A replaced file keeps its old mode through the atomic write.
    if (platform !== "win32") yield* fs.chmod(filePath, OWNER_ONLY);
  }
  return port;
});

const withAliasKey = (aliases: ReadonlyArray<LedgerAlias>) => {
  const byHash = new Map(
    aliases.map((alias) => [`${alias.provider}\u0000${alias.providerAccountHash}`, alias]),
  );
  return (provider: string, hash: string | null) =>
    hash === null ? null : (byHash.get(`${provider}\u0000${hash}`)?.accountKey ?? null);
};

const makeReceiver = Effect.fn("OtlpUsageReceiver.make")(function* (bind: BindLoopback) {
  const store = yield* UsageLedgerStore;
  if ((yield* store.status()).state !== "ready") {
    return OtlpUsageReceiver.of({ status: "off", endpoint: null });
  }
  const environmentId = yield* (yield* ServerEnvironmentIdentity).getEnvironmentId;
  const ingest = Effect.fn("OtlpUsageReceiver.ingest")(function* (body: unknown) {
    const records = usageRecordsFromOtlpLogs(body, {
      environmentId,
      now: yield* DateTime.now,
    });
    if (records.length === 0) return;
    const accountKeyOf = withAliasKey(yield* store.aliases());
    yield* store.insertRecords(
      records.map((record) => ({
        ...record,
        accountKey: accountKeyOf(record.provider, record.providerAccountHash),
        rateModel: null,
        speed: "standard" as const,
      })),
    );
  });

  const scope = yield* Scope.fork(yield* Effect.scope);
  const started = yield* startReceiver(bind, ingest).pipe(Scope.provide(scope), Effect.exit);
  if (Exit.isFailure(started)) {
    yield* Scope.close(scope, started);
    yield* Effect.logWarning(
      "The usage receiver for outside Claude Code runs is off for this run.",
      Cause.pretty(started.cause),
    );
    return OtlpUsageReceiver.of({ status: "failed", endpoint: null });
  }
  return OtlpUsageReceiver.of({
    status: "listening",
    endpoint: otelReceiverEndpoint(started.value),
  });
});

/** Takes the listener as an argument so tests drive the handler without binding a port. */
export const layerWith = (bind: BindLoopback) =>
  Layer.effect(OtlpUsageReceiver, makeReceiver(bind));

export const layer = layerWith(bindNodeLoopback);
