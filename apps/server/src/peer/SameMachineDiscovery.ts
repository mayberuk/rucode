import {
  ExecutionEnvironmentDescriptor,
  type PeerLink,
  PeerLinkError,
  type PeerLinksLinkInput,
  type SameMachineServer,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

const WELL_KNOWN_ENVIRONMENT_PATH = "/.well-known/t3/environment";

/** The loopback ports searched for other servers on this machine. Tests serve theirs elsewhere. */
export const ScanPorts = Context.Reference<ReadonlyArray<number>>(
  "t3/peer/SameMachineDiscovery/ScanPorts",
  { defaultValue: () => Array.from({ length: 27 }, (_, index) => 3773 + index) },
);

/** Loopback answers in milliseconds; a port that holds the request longer is not a server to list. */
const PROBE_TIMEOUT = Duration.millis(500);
const SCAN_CACHED_FOR = Duration.seconds(30);

/** What `t3_environment_read` answers a linked caller with, as far as a login check needs. */
const EnvironmentLogin = Schema.Struct({ login: Schema.optionalKey(Schema.String) });

/**
 * Other RuCode servers on this machine: those on its loopback ports that answer with its
 * machine key. Finding them sends no credential; linking one goes through `PeerLinks`.
 */
export class SameMachineDiscovery extends Context.Service<
  SameMachineDiscovery,
  {
    /** The servers found, dev servers left out, each with whether a link to it is unexpired. */
    readonly list: Effect.Effect<ReadonlyArray<SameMachineServer>, PeerLinkError>;
    /**
     * Links as `PeerLinks.link` does. A link over loopback that expects a login then reads the
     * login over the new link, and is undone when the server names none or another one.
     */
    readonly link: (input: PeerLinksLinkInput) => Effect.Effect<PeerLink, PeerLinkError>;
  }
>()("t3/peer/SameMachineDiscovery") {}

export const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const isOwnLoopback = yield* PeerLinks.LoopbackHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const httpClient = HttpClient.transform(yield* HttpClient.HttpClient, (response) =>
    response.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" })),
  );

  const probePort = (port: number) => {
    const origin = `http://127.0.0.1:${port}`;
    return httpClient
      .execute(HttpClientRequest.get(`${origin}${WELL_KNOWN_ENVIRONMENT_PATH}`))
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap(HttpClientResponse.schemaBodyJson(ExecutionEnvironmentDescriptor)),
        Effect.timeout(PROBE_TIMEOUT),
        Effect.option,
        Effect.map(Option.map((descriptor) => ({ origin, port, descriptor }))),
      );
  };

  const scan = Effect.gen(function* () {
    const self = yield* environment.getDescriptor;
    const machineKey = self.host?.machineKey ?? null;
    if (machineKey === null) return [];
    const answered = yield* Effect.forEach(yield* ScanPorts, probePort, {
      concurrency: "unbounded",
    });
    const found = answered
      .flatMap(Option.toArray)
      .filter(
        ({ descriptor }) =>
          descriptor.host?.machineKey === machineKey &&
          descriptor.environmentId !== self.environmentId &&
          descriptor.devServer !== true,
      );
    if (found.length === 0) return [];
    const ownerOf = yield* PeerLinks.readLoopbackOwners(fileSystem);
    return found.map(({ origin, port, descriptor }) => ({
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      origin,
      login: PeerLinks.listenerLogin(ownerOf(port)),
    }));
  }).pipe(Effect.withSpan("SameMachineDiscovery.scan"));
  const cachedScan = yield* Effect.cachedWithTTL(scan, SCAN_CACHED_FOR);

  const list: SameMachineDiscovery["Service"]["list"] = Effect.gen(function* () {
    if (!(yield* links.enabled)) {
      return yield* new PeerLinkError({
        reason: "disabled",
        message: PeerLinks.LINKED_ENVIRONMENTS_OFF,
      });
    }
    const servers = yield* cachedScan;
    const linked = new Set((yield* links.names).map((name) => name.environmentId));
    return servers.map((server) => ({ ...server, linked: linked.has(server.environmentId) }));
  }).pipe(Effect.withSpan("SameMachineDiscovery.list"));

  const link: SameMachineDiscovery["Service"]["link"] = Effect.fn("SameMachineDiscovery.link")(
    function* (input) {
      const linked = yield* links.link(input);
      const expectedLogin = input.expectedLogin;
      if (
        expectedLogin === undefined ||
        !linked.urls.some((url) => isOwnLoopback(new URL(url).hostname))
      ) {
        return linked;
      }
      // The port's owner was checked before pairing; this asks the server itself, now that it
      // holds the link, so one that took the port since then is cut off.
      const answered = yield* peers
        .call({
          environmentId: linked.environmentId,
          tool: "t3_environment_read",
          arguments: {},
          limits: { runtimeMode: "approval-required", interactionMode: "default" },
          success: EnvironmentLogin,
        })
        .pipe(Effect.option);
      const login = Option.getOrUndefined(answered)?.login;
      if (login === expectedLogin) return linked;
      yield* links.unlink(linked.environmentId);
      return yield* new PeerLinkError({
        reason: "pairing_rejected",
        message:
          login === undefined
            ? `${linked.label} did not say which login runs it, so the link was removed.`
            : `${linked.label} runs as ${login}, not ${expectedLogin}, so the link was removed.`,
      });
    },
  );

  return SameMachineDiscovery.of({ list, link });
});

export const layer = Layer.effect(SameMachineDiscovery, make);
