import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpLinkDiagnosis,
} from "@t3tools/contracts/orchestratorMcp";
import type * as Undici from "undici";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { loadUndici } from "../outboundHttp.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  servePeer,
  type ServedPeer,
} from "./PeerLinks.testkit.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import * as PeerNameLookup from "./PeerNameLookup.ts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";

/** What B's probe saw: the calling client and the modes it may start work with. */
const Probe = Schema.Struct({
  linkedEnvironmentId: Schema.optionalKey(EnvironmentId),
  caller: Schema.String,
  modes: Schema.String,
});

const ProbeToolkit = Toolkit.make(
  Tool.make("probe", {
    description: "Reports the calling client and the modes it may start work with.",
    success: Probe,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
    dependencies: [McpInvocationContext.McpInvocationContext],
  }),
  Tool.make("refuse", {
    description: "Always refuses.",
    success: Probe,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
  }),
);

const probeHandlers = McpToolAccess.toLayer(ProbeToolkit, {
  probe: McpToolAccess.reads(() =>
    McpInvocationContext.McpInvocationContext.pipe(
      Effect.map((scope) => {
        const modes = McpInvocationContext.clientModeCeiling(scope.client);
        return {
          ...(scope.client?.linkedEnvironmentId === undefined
            ? {}
            : { linkedEnvironmentId: scope.client.linkedEnvironmentId }),
          caller: scope.client?.label ?? "none",
          modes: `${modes.runtimeMode}/${modes.interactionMode}`,
        };
      }),
    ),
  ),
  refuse: McpToolAccess.reads(() =>
    Effect.fail(
      new OrchestratorMcpFailure({ code: "thread_not_found", message: "No such thread." }),
    ),
  ),
});

const serveB = (descriptor: ExecutionEnvironmentDescriptor) =>
  servePeer(descriptor, McpHttpServer.toolkitRegistration(ProbeToolkit, probeHandlers));

/** Environment A, which links to B. */
const makeA = (
  descriptor: ExecutionEnvironmentDescriptor,
  secrets?: typeof ServerSecretStore.layer,
  httpClient?: Layer.Layer<HttpClient.HttpClient>,
) =>
  layerLinkingEnvironment(descriptor, secrets, undefined, undefined, httpClient).pipe(
    Layer.build,
    Effect.map((context) => ({
      links: Context.get(context, PeerLinks.PeerLinks),
      peer: Context.get(context, PeerMcpClient.PeerMcpClient),
      sql: Context.get(context, SqlClient.SqlClient),
      settings: Context.get(context, ServerSettings.ServerSettingsService),
    })),
  );

/**
 * Routes TCP connections for `host` to 127.0.0.1 while keeping the original Host header.
 * `beforeRequest` runs before each request there, with its path.
 */
const layerRouteHostToLoopback = (
  host: string,
  beforeRequest: (path: string) => Effect.Effect<void>,
) =>
  Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const undici = loadUndici();
      const connect = undici.buildConnector({});
      const dispatcher = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new undici.Agent({
              allowH2: false,
              connect: (options, callback) =>
                connect(
                  {
                    ...options,
                    hostname: options.hostname === host ? "127.0.0.1" : options.hostname,
                  },
                  callback,
                ),
            }),
        ),
        (agent) => Effect.promise(() => agent.destroy()),
      );
      const routedFetch = ((input, init) =>
        undici.fetch(
          input as Undici.RequestInfo,
          { ...init, dispatcher } as Undici.RequestInit,
        )) as typeof globalThis.fetch;
      const base = yield* HttpClient.HttpClient;
      return HttpClient.transform(base, (effect, request) => {
        const url = new URL(request.url);
        return Effect.provideService(
          url.hostname === host ? Effect.andThen(beforeRequest(url.pathname), effect) : effect,
          FetchHttpClient.Fetch,
          routedFetch,
        );
      });
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const probe = (
  a: Effect.Success<ReturnType<typeof makeA>>,
  limits: PeerMcpClient.PeerCallLimits = { runtimeMode: "full-access", interactionMode: "default" },
  tool = "probe",
) =>
  a.peer.call({
    environmentId: box.environmentId,
    tool,
    arguments: {},
    limits,
    success: Probe,
  });

const linkedSessions = (b: ServedPeer) => b.linkedSessions;

/** Another environment on a socket of its own, answering as `descriptor`. */
const serveApart = (descriptor: ExecutionEnvironmentDescriptor) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) => serveB(descriptor).pipe(Effect.provideContext(server))),
  );

it.effect("links with a pairing code, and the peer holds its agents to the limits they carry", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);

      const refused = yield* a.links
        .link({ url: b.url, pairingCode: "not-a-code", access: "auto" })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("pairing_rejected");
      expect(yield* linkedSessions(b)).toEqual([]);

      const pairing = yield* b.auth.issuePairingCredential({
        access: "auto",
        purpose: "peer-link",
      });
      const linked = yield* a.links.link({
        url: b.url,
        pairingCode: pairing.credential,
        access: "auto",
      });
      expect(linked).toMatchObject({
        environmentId: box.environmentId,
        label: "Box",
        urls: [b.url],
        access: "auto",
      });
      // B lists the link under A's name, where it can be revoked.
      expect((yield* linkedSessions(b)).map((session) => session.client.label)).toEqual([
        "RuCode · Laptop",
      ]);
      expect(
        (yield* a.links.list).map(({ environmentId, status }) => [environmentId, status]),
      ).toEqual([[box.environmentId, "reachable"]]);

      // The caller's limits narrow the link's access; they never widen it.
      expect(
        yield* probe(a, { runtimeMode: "approval-required", interactionMode: "plan" }),
      ).toEqual({
        linkedEnvironmentId: "environment-laptop",
        caller: "RuCode · Laptop",
        modes: "approval-required/plan",
      });
      expect(yield* probe(a)).toEqual({
        linkedEnvironmentId: "environment-laptop",
        caller: "RuCode · Laptop",
        modes: "auto/default",
      });

      // A refusal keeps the peer's reason.
      const notFound = yield* probe(a, undefined, "refuse").pipe(Effect.flip);
      expect(notFound).toMatchObject({ code: "thread_not_found", message: "No such thread." });

      // Linking again ends the session it replaces on B.
      const again = yield* b.auth.issuePairingCredential({
        access: "read-only",
        purpose: "peer-link",
      });
      yield* a.links.link({ url: b.url, pairingCode: again.credential, access: "read-only" });
      expect(yield* linkedSessions(b)).toHaveLength(1);

      // Unlinking ends the session on B too, instead of leaving a live credential behind.
      expect(yield* a.links.unlink(box.environmentId)).toEqual({ removed: true, endedThere: true });
      expect(yield* linkedSessions(b)).toEqual([]);

      // An address that now answers as another environment never receives the token.
      const other = yield* serveApart(descriptorOf("environment-other", "Other"));
      const relink = yield* b.auth.issuePairingCredential({ access: "auto", purpose: "peer-link" });
      yield* a.links.link({ url: b.url, pairingCode: relink.credential, access: "auto" });
      yield* a.sql`UPDATE peer_environment_links SET urls_json = ${JSON.stringify([other.url])}`;
      expect(yield* a.links.unlink(box.environmentId)).toEqual({
        removed: true,
        endedThere: false,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("the peer names a linked environment by its current name after it is renamed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const renamable: { -readonly [K in keyof typeof laptop]: (typeof laptop)[K] } = { ...laptop };
      const a = yield* makeA(renamable);
      yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential({
          access: "auto",
          purpose: "peer-link",
        })).credential,
        access: "auto",
      });
      expect((yield* probe(a)).caller).toBe("RuCode · Laptop");

      renamable.label = "Desk";
      expect((yield* probe(a)).caller).toBe("RuCode · Desk");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** A bare HTTP server on a socket of its own, answering with `handle`. */
const serveRaw = <E, R>(
  handle: (
    request: HttpServerRequest.HttpServerRequest,
  ) => Effect.Effect<HttpServerResponse.HttpServerResponse, E, R>,
) =>
  Layer.build(Layer.fresh(NodeHttpServer.layerTest)).pipe(
    Effect.flatMap((server) =>
      Effect.gen(function* () {
        yield* HttpServer.serve(Effect.flatMap(HttpServerRequest.HttpServerRequest, handle)).pipe(
          Layer.build,
        );
        const address = (yield* HttpServer.HttpServer).address;
        if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
        return `http://127.0.0.1:${address.port}`;
      }).pipe(Effect.provideContext(server)),
    ),
  );

it.effect("never follows a peer's redirect with the pairing code", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const received = yield* Ref.make<ReadonlyArray<string>>([]);
      const elsewhere = yield* serveRaw((request) =>
        Ref.update(received, (seen) => [...seen, `${request.method} ${request.url}`]).pipe(
          Effect.as(HttpServerResponse.empty({ status: 404 })),
        ),
      );
      // Answers as B, then sends every linking request on to another address.
      const front = yield* serveRaw((request) =>
        request.url.startsWith("/.well-known/t3/environment")
          ? HttpClient.get(`${b.url}${request.url}`).pipe(
              Effect.flatMap((response) => response.text),
              Effect.map((body) =>
                HttpServerResponse.text(body, { contentType: "application/json" }),
              ),
              Effect.provide(FetchHttpClient.layer),
              Effect.orDie,
            )
          : Effect.succeed(
              HttpServerResponse.empty({
                status: 307,
                headers: { location: `${elsewhere}${request.url}` },
              }),
            ),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links
        .link({ url: front, pairingCode: pairing.credential, access: "auto" })
        .pipe(Effect.flip);
      expect(yield* Ref.get(received)).toEqual([]);
      expect(yield* a.links.list).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("never sends a link's token to an address that stops answering as that peer", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* probe(a);
      expect((yield* Ref.get(b.bearers)).length).toBeGreaterThan(0);

      // The address now answers as another environment, as a reused LAN address would.
      yield* Ref.set(b.descriptor, descriptorOf("environment-impostor", "Impostor"));
      yield* Ref.set(b.bearers, []);
      const failed = yield* probe(a).pipe(Effect.flip);
      expect(failed.message).toContain("answered as another environment, Impostor.");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["unreachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lists a peer asleep at every address as unreachable within one probe budget", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      // Another address of the same machine, asleep too.
      const wake = yield* Deferred.make<void>();
      const elsewhere = yield* serveRaw(() =>
        Deferred.await(wake).pipe(Effect.as(HttpServerResponse.empty({ status: 503 }))),
      );
      yield* Effect.addFinalizer(() => Deferred.succeed(wake, undefined));
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({
        url: b.url,
        alternateUrls: [elsewhere],
        pairingCode: pairing.credential,
        access: "auto",
      });

      yield* Ref.set(b.asleep, true);
      const listing = yield* a.links.list.pipe(Effect.forkScoped);
      yield* Queue.take(b.unanswered);
      yield* TestClock.adjust(Duration.seconds(3));
      const listed = yield* Fiber.join(listing);
      expect(listed.map((link) => link.status)).toEqual(["unreachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

/** The served peer's address under a host name that is not this machine's own `localhost`. */
const byHostName = (peer: ServedPeer) => peer.url.replace("127.0.0.1", "localhost.");

const LOOPBACK = [{ address: "127.0.0.1", family: 4 }];

/** The served peer's address under another host name, which the test's resolver decides. */
const underName = (peer: ServedPeer, host: string) => peer.url.replace("127.0.0.1", host);

/** One more link, listed under `label`, to an environment whose only address is `url`. */
const linkAlso = (a: Effect.Success<ReturnType<typeof makeA>>, url: string, label: string) => a.sql`
  INSERT INTO peer_environment_links (
    environment_id, secret_name, label, urls_json, access, linked_at, expires_at,
    last_reached_at, last_error, fenced
  )
  SELECT ${`environment-${label}`}, secret_name, ${label}, ${JSON.stringify([url])}, access,
    linked_at, expires_at, last_reached_at, last_error, fenced
  FROM peer_environment_links WHERE environment_id = ${box.environmentId}
`;

it.effect("reaches a peer saved under a host name while other peers' names do not resolve", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const slow = Array.from({ length: 8 }, (_, index) => `asleep-${index}.tailnet.ts.net`);
      const stalled = new Map<string, (addresses: typeof LOOPBACK) => void>();
      const allStalled = yield* Deferred.make<void>();
      const a = yield* makeA(laptop).pipe(
        Effect.provideService(PeerNameLookup.Resolver, {
          concurrent: 32,
          lookup: (host) =>
            slow.includes(host)
              ? new Promise((resolve) => {
                  stalled.set(host, resolve);
                  if (stalled.size === slow.length) Deferred.doneUnsafe(allStalled, Effect.void);
                })
              : Promise.resolve(LOOPBACK),
        }),
      );
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* a.sql`
        UPDATE peer_environment_links SET urls_json = ${JSON.stringify([byHostName(b)])}
      `;
      // Eight more links, listed before Box, whose names the resolver does not answer.
      for (const [index, host] of slow.entries()) {
        yield* linkAlso(a, underName(b, host), `A sleeper ${index}`);
      }

      const listing = yield* a.links.list.pipe(Effect.forkScoped);
      yield* Deferred.await(allStalled);
      // A call goes through while all eight lookups are still held.
      expect((yield* probe(a)).caller).toContain("Laptop");
      // The resolver answers at last, with an address where another environment lives.
      for (const resolve of stalled.values()) resolve(LOOPBACK);
      const listed = yield* Fiber.join(listing);
      expect(listed.map((link) => link.status)).toEqual([
        ...slow.map(() => "unreachable"),
        "reachable",
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reaches a peer by host name while unseen slow names are held and more names queue", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const aliases = Array.from({ length: 8 }, (_, index) => `box-${index}.tailnet.ts.net`);
      const lookedUp: Array<string> = [];
      const sleepers = ["asleep-a.tailnet.ts.net", "asleep-b.tailnet.ts.net"];
      const release: Array<(addresses: typeof LOOPBACK) => void> = [];
      const stalled = yield* Deferred.make<void>();
      const a = yield* makeA(laptop).pipe(
        Effect.provideService(PeerNameLookup.Resolver, {
          concurrent: 3,
          lookup: (host) => {
            lookedUp.push(host);
            if (!sleepers.includes(host)) return Promise.resolve(LOOPBACK);
            return new Promise((resolve) => {
              release.push(resolve);
              if (release.length === sleepers.length) Deferred.doneUnsafe(stalled, Effect.void);
            });
          },
        }),
      );
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      // More names than may be looked up at once, all of them Box's. Its session uses the first.
      yield* a.sql`
        UPDATE peer_environment_links
        SET urls_json = ${JSON.stringify([byHostName(b), ...aliases.map((host) => underName(b, host))])}
      `;
      for (const [index, host] of sleepers.entries()) {
        yield* linkAlso(a, underName(b, host), `A sleeper ${index}`);
      }

      const listing = yield* a.links.list.pipe(Effect.forkScoped);
      yield* Deferred.await(stalled);
      // The sleepers hold two of the three slots; the calls to Box queue for the third.
      expect((yield* probe(a)).caller).toContain("Laptop");
      expect(lookedUp).toEqual(expect.arrayContaining([...aliases, "localhost."]));
      for (const resolve of release) resolve(LOOPBACK);
      const listed = yield* Fiber.join(listing);
      expect(listed.map((link) => link.status)).toEqual([
        "unreachable",
        "unreachable",
        "reachable",
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lists a peer as reachable at another address while its first one sleeps", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const described = yield* HttpClient.get(`${b.url}/.well-known/t3/environment`).pipe(
        Effect.flatMap((response) => response.text),
        Effect.provide(FetchHttpClient.layer),
      );
      // Another address of the same machine that answers.
      const elsewhere = yield* serveRaw(() =>
        Effect.succeed(HttpServerResponse.text(described, { contentType: "application/json" })),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({
        url: b.url,
        alternateUrls: [elsewhere],
        pairingCode: pairing.credential,
        access: "auto",
      });

      yield* Ref.set(b.asleep, true);
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["reachable"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("resolves a link at its answering address without waiting out a sleeping first", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const described = yield* HttpClient.get(`${b.url}/.well-known/t3/environment`).pipe(
        Effect.flatMap((response) => response.text),
        Effect.provide(FetchHttpClient.layer),
      );
      const elsewhere = yield* serveRaw(() =>
        Effect.succeed(HttpServerResponse.text(described, { contentType: "application/json" })),
      );
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({
        url: b.url,
        alternateUrls: [elsewhere],
        pairingCode: pairing.credential,
        access: "auto",
      });

      yield* Ref.set(b.asleep, true);
      const first = yield* a.links.resolve(box.environmentId).pipe(Effect.forkScoped);
      yield* Queue.take(b.unanswered);
      yield* TestClock.adjust(Duration.seconds(3));
      expect((yield* Fiber.join(first)).url).toBe(elsewhere);

      // The clock no longer moves: a resolve that probes the sleeping address first never returns.
      expect((yield* a.links.resolve(box.environmentId)).url).toBe(elsewhere);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("tells the agent to link again once the peer revokes the link or it expires", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(box);
      const a = yield* makeA(laptop);
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
      yield* probe(a);

      const [session] = yield* linkedSessions(b);
      yield* b.auth.revokeSession(session!.sessionId);
      const revoked = yield* probe(a).pipe(Effect.flip);
      expect(revoked.code).toBe("capability_denied");
      expect(revoked.message).toContain("revoked there");
      const lastRefusal = {
        reason: "credential_rejected",
        message: revoked.message,
        at: DateTime.formatIso(yield* DateTime.now),
      };
      expect(yield* a.links.list).toMatchObject([
        { status: "reachable", reason: "credential_rejected", lastError: revoked.message },
      ]);
      expect(yield* a.peer.diagnose(box.environmentId)).toMatchObject({
        reachableOrigin: b.url,
        savedLogin: true,
        reason: "credential_rejected",
        check: "the sign-in, expiry or links-off check",
        detail: revoked.message,
        lastRefusal,
      });

      yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential()).credential,
        access: "auto",
      });
      // A link made with a peer that later answers without the fence, as
      // one made before the fence or a peer moved back to such a version.
      yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box", { linkFence: false }));
      yield* Ref.set(b.bearers, []);
      const unfenced = yield* probe(a).pipe(Effect.flip);
      expect(unfenced.code).toBe("capability_denied");
      expect(unfenced.message).toContain("cannot keep a linked agent's limits");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect(yield* a.links.list).toMatchObject([{ status: "reachable", reason: "version_skew" }]);
      yield* Ref.set(b.descriptor, {
        ...descriptorOf("environment-box", "Box", { linkFence: false }),
        serverVersion: "0.0.0-old",
      });
      expect(yield* a.peer.diagnose(box.environmentId)).toMatchObject({
        reachableOrigin: b.url,
        serverVersion: "0.0.0-test",
        linkedServerVersion: "0.0.0-old",
        reason: "version_skew",
        check: "the version check",
      });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      yield* Ref.set(b.descriptor, box);

      // A link stored before links were marked: its session there is not a
      // link's, so the peer would not fence its work even though it can.
      yield* a.sql`UPDATE peer_environment_links SET fenced = 0`;
      // Linking again is its only way back, as for an expired link.
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["expired"]);
      const legacy = yield* probe(a).pipe(Effect.flip);
      expect(legacy.code).toBe("capability_denied");
      expect(legacy.message).toContain("Link it again");
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      yield* a.links.link({
        url: b.url,
        pairingCode: (yield* b.auth.issuePairingCredential()).credential,
        access: "auto",
      });
      yield* probe(a);

      yield* TestClock.adjust(Duration.days(31));
      expect((yield* a.links.list).map((link) => link.status)).toEqual(["expired"]);
      expect(yield* a.links.names).toEqual([]);
      yield* Ref.set(b.bearers, []);
      const expired = yield* probe(a).pipe(Effect.flip);
      expect(expired.code).toBe("capability_denied");
      expect(expired.message).toContain("expired");
      expect(yield* a.links.list).toMatchObject([{ reason: "credential_rejected" }]);
      expect(yield* a.peer.diagnose(box.environmentId)).toMatchObject({
        reachableOrigin: null,
        savedLogin: true,
        reason: "credential_rejected",
        detail: expired.message,
      });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "refuses to link itself, plain http that could leave the private network, or a peer that cannot hold a linked agent to its limits",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(
          descriptorOf("environment-box", "Box", { mcpModeLimitHeader: false }),
        );
        const a = yield* makeA(laptop);
        const pairing = yield* b.auth.issuePairingCredential();
        const older = yield* a.links
          .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(older.reason).toBe("incompatible");
        // Nor one whose link's work could reach the user's own threads there.
        yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Box", { linkFence: false }));
        const unfenced = yield* a.links
          .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(unfenced.reason).toBe("incompatible");

        // Plain http to a public address would carry the code and token in clear.
        const exposed = yield* a.links
          .link({
            url: "http://203.0.113.7:3773",
            pairingCode: pairing.credential,
            access: "auto",
          })
          .pipe(Effect.flip);
        expect(exposed.message).toContain("plain http");
        const exposedAlternate = yield* a.links
          .link({
            url: b.url,
            alternateUrls: ["http://203.0.113.7:3773"],
            pairingCode: pairing.credential,
            access: "auto",
          })
          .pipe(Effect.flip);
        expect(exposedAlternate.message).toContain("plain http");
        // A name can resolve to a public address; CGNAT, link-local and
        // IPv4-mapped IPv6 are not private LAN IPv4 literals.
        for (const url of [
          "http://box.local:3773",
          "http://100.100.1.2:3773",
          "http://169.254.169.254:3773",
          "http://[::ffff:192.168.1.20]:3773",
        ]) {
          const refused = yield* a.links
            .link({ url, pairingCode: pairing.credential, access: "auto" })
            .pipe(Effect.flip);
          expect(refused.message).toContain("plain http");
        }

        yield* Ref.set(b.descriptor, laptop);
        const self = yield* a.links
          .link({ url: b.url, pairingCode: pairing.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(self.reason).toBe("self");
        // Neither attempt spent the pairing code on a session.
        expect(yield* linkedSessions(b)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "links over plain http on a private network, but never downgrades an encrypted route or link onto it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(box);
        const asleepEncrypted = yield* serveApart(box);
        const port = new URL(b.url).port;
        const lan = `http://192.168.1.20:${port}`;
        const lanRequests = yield* Ref.make(0);
        const tokenAsked = yield* Queue.unbounded<void>();
        const tokenGate = yield* Ref.make(Effect.void);
        const a = yield* makeA(
          laptop,
          undefined,
          layerRouteHostToLoopback("192.168.1.20", (path) =>
            Effect.gen(function* () {
              yield* Ref.update(lanRequests, (count) => count + 1);
              if (path !== "/oauth/mcp/token") return;
              yield* Queue.offer(tokenAsked, undefined);
              yield* yield* Ref.get(tokenGate);
            }),
          ),
        );

        // Duplicate spellings deduplicate before probing, and own-loopback
        // alternates are never kept alongside a remote LAN address.
        yield* Ref.set(b.probes, 0);
        const linked = yield* a.links.link({
          url: lan,
          alternateUrls: [`${lan}/`, `http://localhost:${port}`],
          pairingCode: (yield* b.auth.issuePairingCredential()).credential,
          access: "auto",
        });
        expect(linked.urls).toEqual([lan]);
        expect(yield* Ref.get(b.probes)).toBe(1);
        yield* probe(a);
        expect((yield* Ref.get(b.bearers)).length).toBeGreaterThan(0);

        // If an encrypted address is offered and unreachable, never silently fall
        // back to plain http or send the fresh pairing code there.
        const sessionsBeforeFallback = (yield* linkedSessions(b)).length;
        yield* Ref.set(b.probes, 0);
        yield* Ref.set(asleepEncrypted.asleep, true);
        const fallbackAttempt = yield* a.links
          .link({
            url: asleepEncrypted.url,
            alternateUrls: [lan],
            pairingCode: (yield* b.auth.issuePairingCredential()).credential,
            access: "auto",
            expectedEnvironmentId: box.environmentId,
          })
          .pipe(Effect.flip, Effect.forkScoped);
        yield* Queue.take(asleepEncrypted.unanswered);
        yield* TestClock.adjust(Duration.seconds(3));
        const refusedFallback = yield* Fiber.join(fallbackAttempt);
        expect(refusedFallback.reason).toBe("unreachable");
        expect(refusedFallback.message).toContain("Refused to fall back to plain http");
        expect(yield* Ref.get(b.probes)).toBe(0);
        expect((yield* linkedSessions(b)).length).toBe(sessionsBeforeFallback);

        // Upgrading a LAN link when an encrypted address answers drops the LAN route,
        // and ends the old session without sending its token there again.
        yield* Ref.set(lanRequests, 0);
        const upgraded = yield* a.links.link({
          url: lan,
          alternateUrls: [b.url],
          pairingCode: (yield* b.auth.issuePairingCredential()).credential,
          access: "auto",
          expectedEnvironmentId: box.environmentId,
        });
        expect(upgraded.urls).toEqual([b.url]);
        expect(yield* Ref.get(lanRequests)).toBe(0);
        expect((yield* linkedSessions(b)).length).toBe(1);
        expect((yield* a.links.resolve(box.environmentId)).url).toBe(b.url);

        // Renewing an encrypted link over plain http is refused even when
        // expectedEnvironmentId is supplied or the link has expired, leaving
        // the stored encrypted link intact until forgotten.
        const sessionsBeforeDowngrade = (yield* linkedSessions(b)).length;
        const refusedDowngrade = yield* a.links
          .link({
            url: lan,
            pairingCode: (yield* b.auth.issuePairingCredential()).credential,
            access: "auto",
            expectedEnvironmentId: box.environmentId,
          })
          .pipe(Effect.flip);
        expect(refusedDowngrade.reason).toBe("pairing_rejected");
        expect(refusedDowngrade.message).toContain("already linked over an encrypted address");
        expect((yield* linkedSessions(b)).length).toBe(sessionsBeforeDowngrade);
        expect(Option.getOrUndefined(yield* a.links.get(box.environmentId))?.urls).toEqual([b.url]);

        yield* TestClock.adjust(Duration.days(31));
        const refusedExpiredDowngrade = yield* a.links
          .link({
            url: lan,
            pairingCode: (yield* b.auth.issuePairingCredential()).credential,
            access: "auto",
            expectedEnvironmentId: box.environmentId,
          })
          .pipe(Effect.flip);
        expect(refusedExpiredDowngrade.reason).toBe("pairing_rejected");
        expect(refusedExpiredDowngrade.message).toContain(
          "already linked over an encrypted address",
        );
        expect(yield* linkedSessions(b)).toEqual([]);
        expect(Option.getOrUndefined(yield* a.links.get(box.environmentId))?.urls).toEqual([b.url]);

        // Typed encrypted primary drops a LAN alternate and keeps a local tunnel.
        const encryptedPrimary = yield* a.links.link({
          url: b.url,
          alternateUrls: [lan, `http://localhost:${port}`],
          pairingCode: (yield* b.auth.issuePairingCredential()).credential,
          access: "auto",
        });
        expect(encryptedPrimary.urls).toEqual([b.url, `http://localhost:${port}`]);

        // Renewing ends the old session without offering its token to an alternate.
        yield* Ref.set(asleepEncrypted.probes, 0);
        yield* a.links.link({
          url: b.url,
          alternateUrls: [asleepEncrypted.url],
          pairingCode: (yield* b.auth.issuePairingCredential()).credential,
          access: "auto",
        });
        expect(yield* Ref.get(asleepEncrypted.probes)).toBe(0);
        expect((yield* linkedSessions(b)).length).toBe(1);

        // An encrypted alternate is used even when the LAN address typed first is offline.
        yield* a.links.unlink(box.environmentId);
        const typed = yield* a.links.link({
          url: "http://192.168.1.99:3773",
          alternateUrls: [b.url],
          pairingCode: (yield* b.auth.issuePairingCredential()).credential,
          access: "auto",
        });
        expect(typed.urls).toEqual([b.url]);

        // An encrypted link that lands while a LAN one is signing in is not replaced by it.
        yield* a.links.unlink(box.environmentId);
        yield* Queue.clear(tokenAsked);
        const release = yield* Deferred.make<void>();
        yield* Ref.set(tokenGate, Deferred.await(release));
        const racing = yield* a.links
          .link({
            url: lan,
            pairingCode: (yield* b.auth.issuePairingCredential()).credential,
            access: "auto",
          })
          .pipe(Effect.flip, Effect.forkScoped);
        yield* Queue.take(tokenAsked);
        yield* a.links.link({
          url: b.url,
          pairingCode: (yield* b.auth.issuePairingCredential()).credential,
          access: "auto",
        });
        yield* Ref.set(lanRequests, 0);
        yield* Deferred.succeed(release, undefined);
        expect((yield* Fiber.join(racing)).message).toContain("did not replace it");
        expect(yield* Ref.get(lanRequests)).toBe(0);
        expect(Option.getOrUndefined(yield* a.links.get(box.environmentId))?.urls).toEqual([b.url]);
        expect((yield* linkedSessions(b)).length).toBe(1);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "linking a picked machine skips an address that answers as another, and never signs in there",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const impostor = yield* serveApart(descriptorOf("environment-impostor", "Impostor"));
        const b = yield* serveB(box);
        const a = yield* makeA(laptop).pipe(resolveToLoopback);
        const pairing = yield* b.auth.issuePairingCredential();
        const linked = yield* a.links.link({
          url: impostor.url,
          alternateUrls: [b.url],
          pairingCode: pairing.credential,
          access: "auto",
          expectedEnvironmentId: box.environmentId,
        });
        expect(linked).toMatchObject({ environmentId: box.environmentId, urls: [b.url] });
        // A picked machine is never linked at this machine's own loopback.
        const own = yield* a.links
          .link({
            url: b.url.replace("127.0.0.1", "localhost"),
            pairingCode: pairing.credential,
            access: "auto",
            expectedEnvironmentId: box.environmentId,
          })
          .pipe(Effect.flip);
        expect(own.message).toContain("is a loopback address here");
        yield* probe(a);
        expect(yield* linkedSessions(impostor)).toEqual([]);
        expect(yield* Ref.get(impostor.bearers)).toEqual([]);
        expect((yield* linkedSessions(b)).length).toBe(1);

        // An address alone that answers as the linked box never takes over its link.
        yield* Ref.set(impostor.descriptor, box);
        const second = yield* impostor.auth.issuePairingCredential();
        const taken = yield* a.links
          .link({ url: impostor.url, pairingCode: second.credential, access: "auto" })
          .pipe(Effect.flip);
        expect(taken.message).toContain("already linked");
        expect(yield* linkedSessions(impostor)).toEqual([]);
        expect(Option.getOrUndefined(yield* a.links.get(box.environmentId))?.urls).toEqual([b.url]);
        // The address the link already has still renews it.
        const renewal = yield* b.auth.issuePairingCredential();
        expect(
          yield* a.links.link({ url: b.url, pairingCode: renewal.credential, access: "auto" }),
        ).toMatchObject({ urls: [b.url] });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const MACHINE_KEY = "56f9032bb6288093c17f4efbb656de2c";
const onThisMachine = (descriptor: ExecutionEnvironmentDescriptor, machineKey = MACHINE_KEY) => ({
  ...descriptor,
  host: { machineKey, machineLabel: "devbox" },
});
const laptopHere = onThisMachine(laptop);
const boxHere = onThisMachine(box);

const resolveToLoopback = Effect.provideService(PeerNameLookup.Resolver, {
  concurrent: 4,
  lookup: () => Promise.resolve(LOOPBACK),
});

/** The served peer at this machine's own loopback name, which the linking side treats as itself. */
const atOwnLoopback = (peer: ServedPeer) => peer.url.replace("127.0.0.1", "localhost");
const portOf = (peer: ServedPeer) => Number(new URL(peer.url).port);

const PROC_HEADER =
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
/** One `/proc/net/tcp` or `tcp6` row: `address` in the kernel's hex, `state` 0A for listening. */
const procRow = (row: {
  readonly address: string;
  readonly port: number;
  readonly uid: string | number;
  readonly state?: string;
}) =>
  `   0: ${row.address}:${row.port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 ${row.state ?? "0A"} 00000000:00000000 00:00000000 00000000  ${row.uid}        0 4242 1 0000000000000000 100 0 0 10 0`;
const procTable = (rows: ReadonlyArray<Parameters<typeof procRow>[0]>) =>
  [PROC_HEADER, ...rows.map(procRow), ""].join("\n");
const PASSWD = [
  "root:x:0:0:root:/root:/bin/bash",
  "systemd-oom:x:999:999:OOM killer:/:/usr/sbin/nologin",
  "biruk:x:1000:1000::/home/biruk:/bin/zsh",
  "work:x:1002:1002::/home/work:/bin/zsh",
  "",
].join("\n");
const IPV4_LOOPBACK = "0100007F";

/** Host files as Linux would show them; a path left out fails to read. */
const hostFiles =
  (files: Readonly<Record<string, string>>) =>
  (path: string): Effect.Effect<string, PlatformError.PlatformError> =>
    path in files
      ? Effect.succeed(files[path]!)
      : Effect.fail(
          PlatformError.systemError({
            _tag: "NotFound",
            module: "FileSystem",
            method: "readFileString",
            pathOrDescriptor: path,
          }),
        );
const linuxListener = (port: number, uid: number | string, address = IPV4_LOOPBACK) =>
  hostFiles({
    "/proc/net/tcp": procTable([{ address, port, uid }]),
    "/proc/net/tcp6": procTable([]),
    "/etc/passwd": PASSWD,
  });

const onLinux =
  (files: (path: string) => Effect.Effect<string, PlatformError.PlatformError>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(PeerLinks.HostFiles, files),
      Effect.provideService(HostProcess.Platform, "linux"),
    );

it.effect("checks and pins the loopback owner before spending an address-only pairing code", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(boxHere);
      const a = yield* makeA(laptopHere).pipe(resolveToLoopback);
      const port = portOf(b);
      const input = {
        url: atOwnLoopback(b),
        pairingCode: (yield* b.auth.issuePairingCredential()).credential,
        access: "auto",
      } as const;
      const owner = linuxListener(port, 1000);
      const link = a.links.link(input);
      for (const files of [
        linuxListener(port, 0),
        linuxListener(port, 999),
        linuxListener(port, 1001),
        hostFiles({}),
        hostFiles({ "/proc/net/tcp": procTable([]) }),
        hostFiles({
          "/proc/net/tcp": procTable(
            [1000, 1002].map((uid) => ({ address: IPV4_LOOPBACK, port, uid })),
          ),
          "/etc/passwd": PASSWD,
        }),
      ]) {
        expect((yield* link.pipe(onLinux(files), Effect.flip)).reason).toBe("unreachable");
      }
      expect(yield* a.links.link(input, "card").pipe(onLinux(owner), Effect.flip)).toMatchObject({
        reason: "unreachable",
      });
      expect(
        yield* a.links.link({ ...input, expectedLogin: "work" }).pipe(onLinux(owner), Effect.flip),
      ).toMatchObject({ reason: "unreachable" });
      expect(yield* linkedSessions(b)).toHaveLength(0);
      yield* link.pipe(onLinux(owner));
      expect((yield* probe(a).pipe(onLinux(owner))).caller).toBe("RuCode · Laptop");
      expect(
        (yield* a.links
          .resolve(box.environmentId)
          .pipe(onLinux(linuxListener(port, 1002)), Effect.flip)).reason,
      ).toBe("unreachable");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  {
    peer: "forwarded",
    descriptor: onThisMachine(box, "ffffffffffffffffffffffffffffffff"),
    keptOnRestartWithThisMachinesKey: false,
  },
  { peer: "keyless", descriptor: box, keptOnRestartWithThisMachinesKey: true },
])(
  "pins the $peer peer's machine key and login at a loopback address",
  ({ descriptor, keptOnRestartWithThisMachinesKey: kept }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(descriptor);
        const a = yield* makeA(laptopHere).pipe(resolveToLoopback);
        const owner = onLinux(linuxListener(portOf(b), 1000));
        const input = {
          url: atOwnLoopback(b),
          pairingCode: (yield* b.auth.issuePairingCredential()).credential,
          access: "auto",
        } as const;
        expect(
          (yield* a.links
            .link({ ...input, expectedLogin: "biruk" }, "card")
            .pipe(owner, Effect.flip)).reason,
        ).toBe("unreachable");
        yield* a.links.link(input).pipe(owner);
        expect((yield* a.links.list.pipe(owner))[0]?.status).toBe("reachable");
        expect((yield* probe(a).pipe(owner)).caller).toBe("RuCode · Laptop");
        const resolve = a.links.resolve(box.environmentId);
        expect(
          (yield* resolve.pipe(onLinux(linuxListener(portOf(b), 1002)), Effect.flip)).reason,
        ).toBe("unreachable");
        yield* Ref.set(b.descriptor, boxHere);
        expect(
          (yield* resolve.pipe(onLinux(linuxListener(portOf(b), 1002)), Effect.flip)).reason,
        ).toBe("unreachable");
        expect(Result.isSuccess(yield* resolve.pipe(owner, Effect.result))).toBe(kept);
        expect((yield* a.links.list.pipe(owner))[0]?.status).toBe(
          kept ? "reachable" : "unreachable",
        );
        expect((yield* a.links.unlink(box.environmentId).pipe(owner)).endedThere).toBe(kept);
        expect(yield* linkedSessions(b)).toHaveLength(kept ? 0 : 1);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "links a picked server at this machine's loopback when it proves this machine's key and its port's owner is the login expected",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(boxHere);
        const a = yield* makeA(laptopHere).pipe(resolveToLoopback);
        const url = atOwnLoopback(b);
        const linkAt = (
          files: (path: string) => Effect.Effect<string, PlatformError.PlatformError>,
          expectedLogin: string,
        ) =>
          b.auth.issuePairingCredential().pipe(
            Effect.flatMap((pairing) =>
              a.links.link({
                url,
                pairingCode: pairing.credential,
                access: "auto",
                expectedEnvironmentId: box.environmentId,
                expectedLabel: "Box",
                expectedLogin,
              }),
            ),
            onLinux(files),
          );

        // The first uid Linux gives a person's login.
        const originalOwner = linuxListener(portOf(b), 1000);
        const linked = yield* linkAt(originalOwner, "biruk");
        expect(linked).toMatchObject({ environmentId: box.environmentId, urls: [url] });
        expect((yield* linkedSessions(b)).length).toBe(1);
        expect((yield* a.links.list.pipe(onLinux(originalOwner)))[0]?.status).toBe("reachable");
        expect(yield* probe(a).pipe(onLinux(originalOwner))).toEqual({
          linkedEnvironmentId: "environment-laptop",
          caller: "RuCode · Laptop",
          modes: "auto/default",
        });

        // A wildcard listener takes loopback connections too, in either table.
        expect(yield* linkAt(linuxListener(portOf(b), 1002, "00000000"), "work")).toMatchObject({
          urls: [url],
        });
        const resolve = a.links.resolve(box.environmentId).pipe(Effect.map((peer) => peer.url));
        expect(yield* resolve.pipe(onLinux(linuxListener(portOf(b), 1002)))).toBe(url);
        expect((yield* resolve.pipe(onLinux(originalOwner), Effect.flip)).reason).toBe(
          "unreachable",
        );
        expect(
          yield* linkAt(
            hostFiles({
              "/proc/net/tcp": procTable([]),
              "/proc/net/tcp6": procTable([
                { address: "0".repeat(32), port: portOf(b), uid: 1000 },
              ]),
              "/etc/passwd": PASSWD,
            }),
            "biruk",
          ),
        ).toMatchObject({ urls: [url] });
        expect(
          yield* linkAt(
            hostFiles({
              "/proc/net/tcp": procTable([]),
              "/proc/net/tcp6": procTable([
                { address: "0000000000000000FFFF00000100007F", port: portOf(b), uid: 1000 },
              ]),
              "/etc/passwd": PASSWD,
            }),
            "biruk",
          ),
        ).toMatchObject({ urls: [url] });
        // A kernel without IPv6 has no tcp6 table.
        expect(
          yield* linkAt(
            hostFiles({
              "/proc/net/tcp": procTable([{ address: IPV4_LOOPBACK, port: portOf(b), uid: 1000 }]),
              "/etc/passwd": PASSWD,
            }),
            "biruk",
          ),
        ).toMatchObject({ urls: [url] });
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect.each([
  {
    change: "port owner",
    uid: 1002,
    descriptor: boxHere,
    reason: "loopback_refused",
    check: "the loopback owner check",
  },
  {
    change: "machine key",
    uid: 1000,
    descriptor: onThisMachine(box, "ffffffffffffffffffffffffffffffff"),
    reason: "offline",
    check: "the address or identity check",
  },
])(
  "withholds the loopback token on resolve and unlink after the $change changes",
  ({ uid, descriptor, reason, check }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(boxHere);
        const a = yield* makeA(laptopHere).pipe(resolveToLoopback);
        const url = atOwnLoopback(b);
        yield* a.links
          .link({
            url,
            pairingCode: (yield* b.auth.issuePairingCredential()).credential,
            access: "auto",
            expectedEnvironmentId: box.environmentId,
            expectedLogin: "biruk",
          })
          .pipe(onLinux(linuxListener(portOf(b), 1000)));

        yield* Ref.set(b.descriptor, descriptor);
        const after = onLinux(linuxListener(portOf(b), uid));
        const refused = yield* a.links
          .resolve(box.environmentId)
          .pipe(after, Effect.asVoid, Effect.flip);
        expect(refused.reason).toBe("unreachable");
        expect(yield* a.links.list.pipe(after)).toMatchObject([{ status: "unreachable", reason }]);
        expect(yield* a.peer.diagnose(box.environmentId).pipe(after)).toMatchObject({
          reachableOrigin: null,
          savedLogin: true,
          reason,
          check,
          detail: refused.message,
        });
        yield* probe(a).pipe(after, Effect.flip);
        expect(yield* Ref.get(b.bearers)).toEqual([]);
        expect(yield* a.links.unlink(box.environmentId).pipe(after)).toEqual({
          removed: true,
          endedThere: false,
        });
        expect(yield* linkedSessions(b)).toHaveLength(1);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "says which check refused a loopback link that now reaches another machine, not that it did not answer",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(boxHere);
        const a = yield* makeA(laptopHere).pipe(resolveToLoopback);
        const url = atOwnLoopback(b);
        const owner = onLinux(linuxListener(portOf(b), 1000));
        yield* a.links
          .link({
            url,
            pairingCode: (yield* b.auth.issuePairingCredential()).credential,
            access: "auto",
            expectedEnvironmentId: box.environmentId,
            expectedLabel: "Box",
            expectedLogin: "biruk",
          })
          .pipe(owner);

        // The same port now forwards to Box on another machine, as an ssh tunnel would.
        yield* Ref.set(b.descriptor, onThisMachine(box, "ffffffffffffffffffffffffffffffff"));
        const refused = yield* a.links
          .resolve(box.environmentId)
          .pipe(owner, Effect.asVoid, Effect.flip);
        expect(refused.reason).toBe("unreachable");
        expect(refused.message).not.toContain("did not answer");
        expect(refused.message).not.toContain("is this machine");
        expect(refused.message).toContain(new URL(url).origin);
        expect(refused.message).toContain(
          "the link expects a server on this machine, and it answered with another machine\x27s key.",
        );
        expect(yield* Ref.get(b.bearers)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a non-loopback route still works when the loopback owner changes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveB(boxHere);
      const a = yield* makeA(laptopHere).pipe(resolveToLoopback);
      yield* a.links
        .link({
          url: atOwnLoopback(b),
          alternateUrls: [b.url],
          pairingCode: (yield* b.auth.issuePairingCredential()).credential,
          access: "auto",
          expectedEnvironmentId: box.environmentId,
          expectedLogin: "biruk",
        })
        .pipe(onLinux(linuxListener(portOf(b), 1000)));
      const after = onLinux(linuxListener(portOf(b), 1002));
      expect((yield* a.links.resolve(box.environmentId).pipe(after)).url).toBe(b.url);
      expect((yield* probe(a).pipe(after)).caller).toBe("RuCode · Laptop");
      expect((yield* a.links.unlink(box.environmentId).pipe(after)).endedThere).toBe(true);
      expect(yield* linkedSessions(b)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "refuses a loopback server that does not prove both the expected environment and this machine's key, with the loopback error",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(boxHere);
        const url = atOwnLoopback(b);
        const refusal = (cause: string) =>
          `This environment could not reach Box: ${new URL(url).origin} is a loopback address here, and it did not prove it is Box: ${cause}`;
        const refusedFor = (
          here: ExecutionEnvironmentDescriptor,
          there: ExecutionEnvironmentDescriptor,
          expectedEnvironmentId = box.environmentId,
        ) =>
          Effect.gen(function* () {
            yield* Ref.set(b.descriptor, there);
            const a = yield* makeA(here).pipe(resolveToLoopback);
            const pairing = yield* b.auth.issuePairingCredential();
            return yield* a.links
              .link({
                url,
                pairingCode: pairing.credential,
                access: "auto",
                expectedEnvironmentId,
                expectedLabel: "Box",
                expectedLogin: "biruk",
              })
              .pipe(onLinux(linuxListener(portOf(b), 1000)), Effect.flip);
          });

        const otherKey =
          "the link expects a server on this machine, and it answered with another machine's key. If this address now forwards to another machine, link it again.";
        const noPeerKey = "it answered without a machine key.";
        const noOwnKey = "this server has no machine key to check it against.";
        for (const [here, there, expected, cause] of [
          [
            laptopHere,
            onThisMachine(box, "ffffffffffffffffffffffffffffffff"),
            box.environmentId,
            otherKey,
          ],
          [
            laptopHere,
            { ...box, host: { machineKey: null, machineLabel: "devbox" } },
            box.environmentId,
            noPeerKey,
          ],
          [laptopHere, box, box.environmentId, noPeerKey],
          [
            { ...laptop, host: { machineKey: null, machineLabel: "devbox" } },
            boxHere,
            box.environmentId,
            noOwnKey,
          ],
          [laptop, boxHere, box.environmentId, noOwnKey],
          [
            laptopHere,
            boxHere,
            EnvironmentId.make("environment-elsewhere"),
            "it answered as Box (environment-box).",
          ],
        ] as const) {
          const refused = yield* refusedFor(here, there, expected);
          expect(refused).toMatchObject({ reason: "unreachable", message: refusal(cause) });
          expect(refused.answeredAs).toBeUndefined();
        }
        expect(yield* linkedSessions(b)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "refuses a same-key loopback server whose port is not owned by the person's login, saying why",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(boxHere);
        const a = yield* makeA(laptopHere).pipe(resolveToLoopback);
        const url = atOwnLoopback(b);
        const origin = new URL(url).origin;
        const port = portOf(b);
        const refusal = (
          files: (path: string) => Effect.Effect<string, PlatformError.PlatformError>,
          expectedLogin: string | null = "biruk",
        ) =>
          Effect.gen(function* () {
            const pairing = yield* b.auth.issuePairingCredential();
            const refused = yield* a.links
              .link({
                url,
                pairingCode: pairing.credential,
                access: "auto",
                expectedEnvironmentId: box.environmentId,
                expectedLabel: "Box",
                ...(expectedLogin === null ? {} : { expectedLogin }),
              })
              .pipe(onLinux(files), Effect.flip);
            return [refused.reason, refused.message];
          });
        const because = (why: string) => [
          "unreachable",
          `This environment could not reach Box: ${why}`,
        ];
        const withTables = (tcp: string, tcp6 = procTable([])) =>
          hostFiles({ "/proc/net/tcp": tcp, "/proc/net/tcp6": tcp6, "/etc/passwd": PASSWD });

        expect(yield* refusal(withTables(procTable([])))).toEqual(
          because(`Nothing on this machine listens at ${origin}.`),
        );
        expect(
          yield* refusal(
            withTables(procTable([{ address: IPV4_LOOPBACK, port: port + 1, uid: 1000 }])),
          ),
        ).toEqual(because(`Nothing on this machine listens at ${origin}.`));
        expect(
          yield* refusal(
            withTables(procTable([{ address: IPV4_LOOPBACK, port, uid: 1000, state: "01" }])),
          ),
        ).toEqual(because(`Nothing on this machine listens at ${origin}.`));
        expect(
          yield* refusal(withTables(procTable([{ address: "0501A8C0", port, uid: 1000 }]))),
        ).toEqual(because(`Nothing on this machine listens at ${origin}.`));
        expect(yield* refusal(linuxListener(port, 0))).toEqual(
          because(`${origin} is run by root or a system account, not a person's login.`),
        );
        expect(yield* refusal(linuxListener(port, 999))).toEqual(
          because(`${origin} is run by root or a system account, not a person's login.`),
        );
        expect(yield* refusal(linuxListener(port, 1001))).toEqual(
          because(`${origin} is run by an account this machine cannot name.`),
        );
        expect(
          yield* refusal(
            hostFiles({
              "/proc/net/tcp": procTable([{ address: IPV4_LOOPBACK, port, uid: 1000 }]),
              "/proc/net/tcp6": procTable([]),
            }),
          ),
        ).toEqual(because(`${origin} is run by an account this machine cannot name.`));
        expect(yield* refusal(linuxListener(port, 1002))).toEqual(
          because(`${origin} is run by work, not biruk.`),
        );
        expect(yield* refusal(linuxListener(port, 1000), null)).toEqual(
          because(`${origin} is run by biruk, and the link did not say which login to expect.`),
        );
        expect(
          yield* refusal(
            withTables(
              procTable([{ address: IPV4_LOOPBACK, port, uid: 1000 }]),
              procTable([{ address: "0".repeat(32), port, uid: 1002 }]),
            ),
          ),
        ).toEqual(because(`More than one login listens at ${origin}.`));
        expect(
          yield* refusal(hostFiles({ "/proc/net/tcp6": procTable([]), "/etc/passwd": PASSWD })),
        ).toEqual(because(`This machine could not read which login listens at ${origin}.`));
        expect(
          yield* refusal(withTables(procTable([{ address: IPV4_LOOPBACK, port, uid: "-1" }]))),
        ).toEqual(because(`This machine could not read which login listens at ${origin}.`));
        // None of them spent a pairing code on a session.
        expect(yield* linkedSessions(b)).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "without /proc, links a same-key loopback server on the machine key alone and reads no host file",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(boxHere);
        const a = yield* makeA(laptopHere).pipe(resolveToLoopback);
        const pairing = yield* b.auth.issuePairingCredential();
        const withoutProc = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(PeerLinks.HostFiles, (path) =>
              Effect.die(`read ${path} on a machine without /proc`),
            ),
            Effect.provideService(HostProcess.Platform, "darwin"),
          );
        const linked = yield* a.links
          .link({
            url: atOwnLoopback(b),
            pairingCode: pairing.credential,
            access: "auto",
            expectedEnvironmentId: box.environmentId,
          })
          .pipe(withoutProc);
        expect(linked).toMatchObject({
          environmentId: box.environmentId,
          urls: [atOwnLoopback(b)],
        });
        expect((yield* linkedSessions(b)).length).toBe(1);
        const resolve = a.links.resolve(box.environmentId).pipe(Effect.map((peer) => peer.url));
        expect(yield* resolve.pipe(withoutProc)).toBe(atOwnLoopback(b));
        const legacy = yield* resolve.pipe(onLinux(linuxListener(portOf(b), 1000)), Effect.flip);
        expect(legacy.reason).toBe("unreachable");
        expect(legacy.message).toMatch(/link .*again/i);
        const onItsLinux = onLinux(linuxListener(portOf(b), 1000));
        expect(yield* a.peer.diagnose(box.environmentId).pipe(onItsLinux)).toMatchObject({
          savedLogin: false,
          reason: "no_saved_login",
          check: "the stored login",
        });
        expect(yield* a.links.list.pipe(onItsLinux)).toMatchObject([{ reason: "no_saved_login" }]);
        yield* Ref.set(b.descriptor, box);
        expect((yield* resolve.pipe(withoutProc, Effect.flip)).reason).toBe("unreachable");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const encodeDiagnosis = Schema.encodeEffect(Schema.fromJsonString(OrchestratorMcpLinkDiagnosis));

it.effect(
  "diagnoses a working, broken or unknown link without changing it or leaking secrets",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveB(box);
        const a = yield* makeA(laptop);
        const pairing = yield* b.auth.issuePairingCredential();
        yield* a.links.link({ url: b.url, pairingCode: pairing.credential, access: "auto" });
        const rows = a.sql`SELECT * FROM peer_environment_links`;
        const linked = yield* rows;
        yield* Ref.set(b.bearers, []);
        // A later day and a new name there: a call would store both, a diagnosis neither.
        yield* TestClock.adjust("2 days");
        yield* Ref.set(b.descriptor, descriptorOf("environment-box", "Renamed box"));

        const healthy = yield* a.peer.diagnose(box.environmentId);
        expect(healthy).toEqual({
          environmentId: box.environmentId,
          label: "Box",
          reachableOrigin: b.url,
          serverVersion: "0.0.0-test",
          linkedServerVersion: "0.0.0-test",
          savedLogin: true,
          reason: null,
          check: null,
          detail: null,
          lastRefusal: null,
        });
        expect(yield* rows).toEqual(linked);
        const bearer = (yield* Ref.get(b.bearers))[0]!;
        const token = bearer.slice("Bearer ".length);
        expect(token.length).toBeGreaterThan(20);

        yield* Ref.set(b.descriptor, descriptorOf("environment-other", "Other"));
        const elsewhere = yield* a.peer.diagnose(box.environmentId);
        expect(elsewhere).toMatchObject({
          reachableOrigin: null,
          linkedServerVersion: null,
          savedLogin: true,
          reason: "offline",
          check: "the address or identity check",
        });
        expect(yield* a.links.list).toMatchObject([{ status: "unreachable", reason: "offline" }]);

        yield* a.sql`UPDATE peer_environment_links SET secret_name = 'peer-link-gone'`;
        const loggedOut = yield* a.peer.diagnose(box.environmentId);
        expect(loggedOut).toMatchObject({
          savedLogin: false,
          reason: "no_saved_login",
          check: "the stored login",
          lastRefusal: null,
        });

        for (const diagnosis of [healthy, elsewhere, loggedOut]) {
          const encoded = yield* encodeDiagnosis(diagnosis);
          expect(encoded).not.toContain(token);
          expect(encoded).not.toContain(pairing.credential);
        }

        const unknown = yield* a.peer
          .diagnose(EnvironmentId.make("environment-nowhere"))
          .pipe(Effect.flip);
        expect(unknown.code).toBe("invalid_request");
        expect(unknown.message).toContain("t3_environment_links lists the linked ones");
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
