import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, servePeer } from "./PeerLinks.testkit.ts";
import * as PeerNameLookup from "./PeerNameLookup.ts";
import * as SameMachineDiscovery from "./SameMachineDiscovery.ts";

const MACHINE_KEY = "56f9032bb6288093c17f4efbb656de2c";
const OTHER_KEY = "ffffffffffffffffffffffffffffffff";
const onMachine = (
  descriptor: ExecutionEnvironmentDescriptor,
  machineKey: string | null = MACHINE_KEY,
): ExecutionEnvironmentDescriptor => ({
  ...descriptor,
  host: { machineKey, machineLabel: "devbox" },
});

const personal = onMachine(descriptorOf("environment-personal", "Personal"));
const work = onMachine(descriptorOf("environment-work", "Work"));

const EnvironmentLogin = Schema.Struct({ login: Schema.optionalKey(Schema.String) });
const LoginToolkit = Toolkit.make(
  Tool.make("t3_environment_read", {
    description: "Reads this server's login, as a linked caller sees it.",
    success: EnvironmentLogin,
    failure: OrchestratorMcpFailure,
    failureMode: "return",
  }),
);

/** A served environment whose `t3_environment_read` answers with whatever `login` holds. */
const serveEnvironment = (descriptor: ExecutionEnvironmentDescriptor, login?: string) =>
  Effect.gen(function* () {
    const answer = yield* Ref.make<string | undefined>(login);
    const reads = yield* Ref.make(0);
    const server = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
    const peer = yield* servePeer(
      descriptor,
      McpHttpServer.toolkitRegistration(
        LoginToolkit,
        McpToolAccess.toLayer(LoginToolkit, {
          t3_environment_read: McpToolAccess.reads(() =>
            Ref.update(reads, (count) => count + 1).pipe(
              Effect.andThen(Ref.get(answer)),
              Effect.map((current) => (current === undefined ? {} : { login: current })),
            ),
          ),
        }),
      ),
    ).pipe(Effect.provideContext(server));
    return { ...peer, port: Number(new URL(peer.url).port), answer, reads };
  });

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
        return address.port;
      }).pipe(Effect.provideContext(server)),
    ),
  );

/** A port nothing listens on: one a server held and has let go of. */
const closedPort = Effect.scoped(serveRaw(() => Effect.succeed(HttpServerResponse.empty())));

const PROC_HEADER =
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode";
const procTable = (listeners: ReadonlyArray<readonly [port: number, uid: number]>) =>
  [
    PROC_HEADER,
    ...listeners.map(
      ([port, uid]) =>
        `   0: 0100007F:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  ${uid}        0 4242 1 0000000000000000 100 0 0 10 0`,
    ),
    "",
  ].join("\n");
const PASSWD = [
  "root:x:0:0:root:/root:/bin/bash",
  "biruk:x:1000:1000::/home/biruk:/bin/zsh",
  "work:x:1002:1002::/home/work:/bin/zsh",
  "",
].join("\n");

const linuxHostFiles = (listeners: ReadonlyArray<readonly [port: number, uid: number]>) => {
  const files: Record<string, string> = {
    "/proc/net/tcp": procTable(listeners),
    "/proc/net/tcp6": procTable([]),
    "/etc/passwd": PASSWD,
  };
  return (path: string): Effect.Effect<string, PlatformError.PlatformError> =>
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
};

const onLinux =
  (listeners: ReadonlyArray<readonly [port: number, uid: number]>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(PeerLinks.HostFiles, linuxHostFiles(listeners)),
      Effect.provideService(HostProcess.Platform, "linux"),
    );

const scanning =
  (ports: ReadonlyArray<number>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideService(effect, SameMachineDiscovery.ScanPorts, ports);

/** This server: its links, and discovery on top of them. */
const makeHere = (
  descriptor: ExecutionEnvironmentDescriptor,
  settings = ServerSettings.layerTest(),
) =>
  SameMachineDiscovery.layer.pipe(
    // As the linking side's own links do, only `localhost` stands for this machine here.
    Layer.provide(Layer.succeed(PeerLinks.LoopbackHost, (host) => host === "localhost")),
    Layer.provideMerge(layerLinkingEnvironment(descriptor, undefined, undefined, settings)),
    Layer.provide(FetchHttpClient.layer),
    Layer.build,
    Effect.provideService(PeerNameLookup.Resolver, {
      concurrent: 4,
      lookup: () => Promise.resolve([{ address: "127.0.0.1", family: 4 }]),
    }),
    Effect.map((context) => ({
      discovery: Context.get(context, SameMachineDiscovery.SameMachineDiscovery),
      links: Context.get(context, PeerLinks.PeerLinks),
    })),
  );

it.effect(
  "lists the non-dev servers on this machine's key with their loopback origin and owner, and nothing else",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const workServer = yield* serveEnvironment(work);
        const spare = yield* serveEnvironment(
          onMachine(descriptorOf("environment-spare", "Spare")),
        );
        const unnamed = yield* serveEnvironment(
          onMachine(descriptorOf("environment-unnamed", "Unnamed")),
        );
        const elsewhere = yield* serveEnvironment(
          onMachine(descriptorOf("environment-elsewhere", "Elsewhere"), OTHER_KEY),
        );
        const keyless = yield* serveEnvironment(
          onMachine(descriptorOf("environment-keyless", "Keyless"), null),
        );
        const older = yield* serveEnvironment(descriptorOf("environment-older", "Older"));
        const dev = yield* serveEnvironment({
          ...onMachine(descriptorOf("environment-dev", "Dev")),
          devServer: true,
        });
        const notDev = yield* serveEnvironment({
          ...onMachine(descriptorOf("environment-not-dev", "Not dev")),
          devServer: false,
        });
        // This server answers on a port of its own too.
        const self = yield* serveEnvironment(personal);
        const garbage = yield* serveRaw(() =>
          Effect.succeed(HttpServerResponse.text("not a descriptor", { status: 200 })),
        );
        // A redirect to a server that would be listed is not followed.
        const redirect = yield* serveRaw(() =>
          Effect.succeed(
            HttpServerResponse.empty({
              status: 302,
              headers: { location: `${workServer.url}/.well-known/t3/environment` },
            }),
          ),
        );
        const nothing = yield* closedPort;
        const here = yield* makeHere(personal);

        const listed = yield* here.discovery.list.pipe(
          scanning([
            nothing,
            garbage,
            redirect,
            self.port,
            elsewhere.port,
            keyless.port,
            older.port,
            dev.port,
            workServer.port,
            spare.port,
            unnamed.port,
            notDev.port,
          ]),
          onLinux([
            [workServer.port, 1002],
            [spare.port, 0],
            [unnamed.port, 1001],
            [notDev.port, 1000],
          ]),
        );
        expect(listed).toEqual([
          {
            environmentId: work.environmentId,
            label: "Work",
            origin: `http://127.0.0.1:${workServer.port}`,
            login: "work",
            linked: false,
          },
          {
            environmentId: EnvironmentId.make("environment-spare"),
            label: "Spare",
            origin: `http://127.0.0.1:${spare.port}`,
            login: null,
            linked: false,
          },
          {
            environmentId: EnvironmentId.make("environment-unnamed"),
            label: "Unnamed",
            origin: `http://127.0.0.1:${unnamed.port}`,
            login: null,
            linked: false,
          },
          {
            environmentId: EnvironmentId.make("environment-not-dev"),
            label: "Not dev",
            origin: `http://127.0.0.1:${notDev.port}`,
            login: "biruk",
            linked: false,
          },
        ]);
        // Finding them sends no credential.
        for (const peer of [workServer, spare, unnamed, elsewhere, dev, self]) {
          expect(yield* Ref.get(peer.bearers)).toEqual([]);
        }
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lists nothing when no port answers, or when this server has no machine key", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const nothing = yield* closedPort;
      const here = yield* makeHere(personal);
      expect(yield* here.discovery.list.pipe(scanning([nothing]), onLinux([]))).toEqual([]);
      expect(yield* here.discovery.list.pipe(scanning([]), onLinux([]))).toEqual([]);

      const workServer = yield* serveEnvironment(onMachine(work, null));
      const keyless = yield* makeHere(onMachine(personal, null));
      expect(
        yield* keyless.discovery.list.pipe(
          scanning([workServer.port]),
          onLinux([[workServer.port, 1002]]),
        ),
      ).toEqual([]);
      expect(yield* Ref.get(workServer.probes)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("names no login where the OS cannot say who owns the port", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const workServer = yield* serveEnvironment(work);
      const here = yield* makeHere(personal);
      const listed = yield* here.discovery.list.pipe(
        scanning([workServer.port]),
        Effect.provideService(PeerLinks.HostFiles, (path) =>
          Effect.die(`read ${path} on a machine without /proc`),
        ),
        Effect.provideService(HostProcess.Platform, "darwin"),
      );
      expect(listed).toEqual([
        {
          environmentId: work.environmentId,
          label: "Work",
          origin: `http://127.0.0.1:${workServer.port}`,
          login: null,
          linked: false,
        },
      ]);

      const unreadable = yield* makeHere(personal);
      expect(
        (yield* unreadable.discovery.list.pipe(
          scanning([workServer.port]),
          Effect.provideService(PeerLinks.HostFiles, (path) =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "readFileString",
                pathOrDescriptor: path,
              }),
            ),
          ),
          Effect.provideService(HostProcess.Platform, "linux"),
        )).map((server) => server.login),
      ).toEqual([null]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("gives up on a port that has not answered within 500 ms", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const workServer = yield* serveEnvironment(work);
      const asked = yield* Queue.unbounded<void>();
      const release = yield* Ref.make(yield* Deferred.make<void>());
      const slow = yield* serveRaw(() =>
        Effect.gen(function* () {
          yield* Queue.offer(asked, undefined);
          yield* Deferred.await(yield* Ref.get(release));
          return yield* HttpServerResponse.json(
            onMachine(descriptorOf("environment-slow", "Slow")),
          );
        }),
      );
      const here = yield* makeHere(personal);
      const list = here.discovery.list.pipe(
        scanning([slow, workServer.port]),
        onLinux([
          [slow, 1000],
          [workServer.port, 1002],
        ]),
        Effect.map((servers) => servers.map((server) => server.label)),
      );

      const inTime = yield* Effect.forkScoped(list);
      yield* Queue.take(asked);
      yield* TestClock.adjust(Duration.millis(499));
      yield* Deferred.succeed(yield* Ref.get(release), undefined);
      expect(yield* Fiber.join(inTime)).toEqual(["Slow", "Work"]);

      // Past the cached scan, the same port now holds its answer until the probe gives up.
      yield* Ref.set(release, yield* Deferred.make<void>());
      yield* TestClock.adjust(Duration.seconds(30));
      const late = yield* Effect.forkScoped(list);
      yield* Queue.take(asked);
      yield* TestClock.adjust(Duration.millis(500));
      expect(yield* Fiber.join(late)).toEqual(["Work"]);
      yield* Deferred.succeed(yield* Ref.get(release), undefined);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("probes again only once its last scan is 30 seconds old, and marks links fresh", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const workServer = yield* serveEnvironment(work, "work");
      const here = yield* makeHere(personal);
      const list = here.discovery.list.pipe(
        scanning([workServer.port]),
        onLinux([[workServer.port, 1002]]),
      );

      expect((yield* list).map((server) => server.linked)).toEqual([false]);
      expect(yield* Ref.get(workServer.probes)).toBe(1);
      yield* TestClock.adjust(Duration.millis(29_999));
      yield* list;
      expect(yield* Ref.get(workServer.probes)).toBe(1);

      // A link made meanwhile shows at once, from the links rather than the scan.
      const pairing = yield* workServer.auth.issuePairingCredential();
      yield* here.discovery
        .link({
          url: `http://localhost:${workServer.port}`,
          pairingCode: pairing.credential,
          access: "auto",
          expectedEnvironmentId: work.environmentId,
          expectedLogin: "work",
        })
        .pipe(onLinux([[workServer.port, 1002]]));
      const probesAfterLinking = yield* Ref.get(workServer.probes);
      expect((yield* list).map((server) => server.linked)).toEqual([true]);
      expect(yield* Ref.get(workServer.probes)).toBe(probesAfterLinking);

      yield* TestClock.adjust(Duration.millis(1));
      expect((yield* list).map((server) => server.linked)).toEqual([true]);
      expect(yield* Ref.get(workServer.probes)).toBe(probesAfterLinking + 1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses to look when a managed policy turns links off, and probes nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const workServer = yield* serveEnvironment(work);
      const here = yield* makeHere(
        personal,
        ServerSettings.layerTest(
          {},
          {
            organization: "Example Corp",
            lockedSettings: [],
            limits: { linkedEnvironments: false },
          },
        ),
      );
      const refused = yield* here.discovery.list.pipe(
        scanning([workServer.port]),
        onLinux([[workServer.port, 1002]]),
        Effect.flip,
      );
      expect(refused).toMatchObject({
        _tag: "PeerLinkError",
        reason: "disabled",
        message: "Example Corp's policy does not allow linked environments.",
      });
      expect(yield* Ref.get(workServer.probes)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "keeps a loopback link only when the server names, over the new link, the login the person expected",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const workServer = yield* serveEnvironment(work, "work");
        const here = yield* makeHere(personal);
        const url = `http://localhost:${workServer.port}`;
        const linkWork = (expectedLogin?: string) =>
          workServer.auth.issuePairingCredential().pipe(
            Effect.flatMap((pairing) =>
              here.discovery.link({
                url,
                pairingCode: pairing.credential,
                access: "auto",
                expectedEnvironmentId: work.environmentId,
                expectedLabel: "Work",
                ...(expectedLogin === undefined ? {} : { expectedLogin }),
              }),
            ),
          );
        const stored = here.links.get(work.environmentId).pipe(Effect.map(Option.isSome));

        const kept = yield* linkWork("work").pipe(onLinux([[workServer.port, 1002]]));
        expect(kept).toMatchObject({ environmentId: work.environmentId, urls: [url] });
        expect(yield* Ref.get(workServer.reads)).toBe(1);
        expect(yield* stored).toBe(true);
        expect((yield* workServer.linkedSessions).length).toBe(1);

        yield* here.links.unlink(work.environmentId).pipe(onLinux([[workServer.port, 1002]]));
        // The port's owner checked out before pairing, then another login answers over the link.
        yield* Ref.set(workServer.answer, "intruder");
        const other = yield* linkWork("work").pipe(onLinux([[workServer.port, 1002]]), Effect.flip);
        expect(other).toMatchObject({
          reason: "pairing_rejected",
          message: "Work runs as intruder, not work, so the link was removed.",
        });
        expect(yield* stored).toBe(false);
        expect(yield* workServer.linkedSessions).toEqual([]);

        yield* Ref.set(workServer.answer, undefined);
        const silent = yield* linkWork("work").pipe(
          onLinux([[workServer.port, 1002]]),
          Effect.flip,
        );
        expect(silent).toMatchObject({
          reason: "pairing_rejected",
          message: "Work did not say which login runs it, so the link was removed.",
        });
        expect(yield* stored).toBe(false);
        expect(yield* workServer.linkedSessions).toEqual([]);
        expect(yield* Ref.get(workServer.reads)).toBe(3);

        // Without /proc no login was shown, so none is asked for.
        const unchecked = yield* linkWork().pipe(
          Effect.provideService(PeerLinks.HostFiles, (path) => Effect.die(`read ${path}`)),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        expect(unchecked).toMatchObject({ urls: [url] });
        expect(yield* Ref.get(workServer.reads)).toBe(3);
        expect(yield* stored).toBe(true);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("asks no login of a link made at an address that is not this machine", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const workServer = yield* serveEnvironment(work, "someone");
      const here = yield* makeHere(personal);
      const pairing = yield* workServer.auth.issuePairingCredential();
      const linked = yield* here.discovery.link({
        url: workServer.url,
        pairingCode: pairing.credential,
        access: "auto",
        expectedEnvironmentId: work.environmentId,
        expectedLogin: "work",
      });
      expect(linked).toMatchObject({ environmentId: work.environmentId, urls: [workServer.url] });
      expect(yield* Ref.get(workServer.reads)).toBe(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("searches loopback ports 3773 through 3799 unless told otherwise", () =>
  Effect.gen(function* () {
    const ports = yield* SameMachineDiscovery.ScanPorts;
    expect(ports).toEqual([
      3773, 3774, 3775, 3776, 3777, 3778, 3779, 3780, 3781, 3782, 3783, 3784, 3785, 3786, 3787,
      3788, 3789, 3790, 3791, 3792, 3793, 3794, 3795, 3796, 3797, 3798, 3799,
    ]);
  }),
);
