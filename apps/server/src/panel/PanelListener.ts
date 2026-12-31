// oxlint-disable effecttsgo/node-builtin-import -- The panel listener is its own node:http server.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { PENDING_PANEL_PATH } from "@t3tools/contracts/pendingRequestInbox";
import { formatHostForUrl } from "@t3tools/shared/hostClassification";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as FindMyWay from "effect/http/FindMyWay";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as EnvironmentAuthPolicy from "../auth/EnvironmentAuthPolicy.ts";
import * as AuthHttp from "../auth/http.ts";
import { isRemoteReachableHost } from "../auth/utils.ts";
import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import {
  guardHttpResponseWriteErrors,
  rejectRequestsUntilServing,
} from "../httpResponseErrorGuard.ts";
import * as PendingRequestsHttp from "../pendingRequests/http.ts";
import * as DatabaseMigrationProgress from "../persistence/DatabaseMigrationProgress.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { requestUrl } from "../requestUrl.ts";
import { closeNonPrivateNetworkConnections } from "../startupAccess.ts";

// The root files apps/web/index.html links; every other built file lives under /assets.
const PANEL_ROOT_FILES = [
  "/favicon.ico",
  "/favicon-16x16.png",
  "/favicon-32x32.png",
  "/apple-touch-icon.png",
  "/icon-192x192.png",
  "/icon-512x512.png",
  "/manifest.webmanifest",
] as const;

const PANEL_BIND_RETRY_INTERVAL = Duration.seconds(30);

class PanelHttpApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.pendingRequests,
) {}

const notFound = () => HttpServerResponse.text("Not Found", { status: 404 });

const layerRoutes = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const immutableBuildAssets = yield* ServerHttp.loadImmutableBuildAssets;
    const unframeable = ServerHttp.panelFrameHeaders([]);
    const serveFile = (requestPath: string) =>
      ServerHttp.staticFileResponse(requestPath, {
        htmlHeaders: unframeable,
        fallbackToIndex: false,
        immutableBuildAssets,
      });
    return Layer.mergeAll(
      HttpRouter.add(
        "GET",
        PENDING_PANEL_PATH,
        ServerHttp.staticFileResponse("/index.html", {
          htmlHeaders: ServerHttp.panelFrameHeaders(config.panelFrameAncestors ?? []),
          fallbackToIndex: false,
          immutableBuildAssets,
        }),
      ),
      HttpRouter.add(
        "GET",
        "/assets/*",
        Effect.gen(function* () {
          // The route matches the raw path; a dot segment can resolve outside /assets.
          const url = requestUrl(yield* HttpServerRequest.HttpServerRequest);
          if (Option.isNone(url) || !url.value.pathname.startsWith("/assets/")) return notFound();
          return yield* serveFile(url.value.pathname);
        }),
      ),
      ...PANEL_ROOT_FILES.map((file) => HttpRouter.add("GET", file, serveFile(file))),
      HttpApiBuilder.layer(PanelHttpApi).pipe(
        Layer.provide(PendingRequestsHttp.layer),
        Layer.provide(AuthHttp.layerAuthenticatedAuth),
        Layer.provide(ServerHttp.layerApiBodyLimit),
      ),
    );
  }),
);

/**
 * Serves only the panel's routes, so any other path is a 404 without running a handler. Strict
 * matching keeps `/panel/` or `/Panel` from resolving to `/panel`.
 */
export const layerServe = HttpRouter.serve(layerRoutes, {
  disableListenLog: true,
  disableLogger: true,
  routerConfig: { ...ServerHttp.HTTP_ROUTER_CONFIG, ...FindMyWay.strictConfig },
}).pipe(ServerHttp.withRootRequestSpans);

/**
 * The panel listener's Node server: it answers 503 until its routes are attached and closes
 * every connection from or to a non-private address before reading a request.
 */
export const makeNodeServer = Effect.fnUntraced(function* () {
  const migrationProgress = yield* DatabaseMigrationProgress.DatabaseMigrationProgress;
  const server = rejectRequestsUntilServing(
    guardHttpResponseWriteErrors(NodeHttp.createServer()),
    () => Ref.getUnsafe(migrationProgress.current),
  );
  yield* closeNonPrivateNetworkConnections(server);
  return server;
});

const bindFailureReason = (cause: unknown): string =>
  Predicate.hasProperty(cause, "code") && Predicate.isString(cause.code)
    ? cause.code
    : cause instanceof Error
      ? cause.message
      : "unknown";

// Untraced: a span that lasts the whole process would parent every request the panel serves.
const listen = Effect.fnUntraced(function* (host: string, port: number) {
  const config = yield* ServerConfig.ServerConfig;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const bindHost = yield* ManagedLimits.checkServerReachability(policy, {
    authPolicy: isRemoteReachableHost(host)
      ? "remote-reachable"
      : EnvironmentAuthPolicy.resolveServerAuthPolicy(config),
    host,
    tailscaleServeEnabled: false,
  }).pipe(
    Effect.catchTags({
      ManagedPolicyRefusedError: (error) =>
        Effect.logError("The managed policy does not allow the panel listener", {
          host,
          port,
          reason: error.message,
        }).pipe(Effect.as(undefined)),
    }),
  );
  if (bindHost === undefined) return;

  const serveUntilInterrupted = Effect.gen(function* () {
    const server = yield* makeNodeServer();
    yield* Layer.build(
      layerServe.pipe(
        Layer.provide(
          NodeHttpServer.layerServer(() => server, {
            host: bindHost,
            port,
            gracefulShutdownTimeout: 0,
          }),
        ),
      ),
    );
    yield* Effect.logInfo("Panel listener ready", {
      url: `http://${formatHostForUrl(bindHost)}:${port}${PENDING_PANEL_PATH}`,
    });
    return yield* Effect.never;
  }).pipe(Effect.scoped);

  return yield* serveUntilInterrupted.pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Panel listener could not bind; retrying in 30 seconds", {
        host: bindHost,
        port,
        reason: bindFailureReason(error.cause),
      }),
    ),
    // oxlint-disable-next-line t3code/no-unbounded-retry -- a taken port can free up at any time; ends when the bind succeeds or the listener is interrupted
    Effect.retry(Schedule.spaced(PANEL_BIND_RETRY_INTERVAL)),
  );
});

/**
 * A second listener serving only the desk panel, when a panel port is configured. It binds in
 * the background, so the main server never waits for it or stops with it.
 */
export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    if (config.panelPort === undefined) return Layer.empty;
    return Layer.effectDiscard(
      listen(config.panelHost ?? "127.0.0.1", config.panelPort).pipe(Effect.forkScoped),
    );
  }),
);
