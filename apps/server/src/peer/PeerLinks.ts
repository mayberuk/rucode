import {
  AuthMcpClientAccess,
  AuthMcpRegistrationError,
  AuthMcpTokenError,
  MCP_PEER_LINK_SOFTWARE_ID,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import {
  type PeerLink,
  type PeerLinkCreateInput,
  type PeerLinkName,
  type PeerLinkSummary,
  PeerLinkError,
} from "@t3tools/contracts/peerLink";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Arr from "effect/Array";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as NodeNet from "node:net";
import { isLocalLoopbackHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerNameLookup from "./PeerNameLookup.ts";
import type { OrchestratorMcpLinkDiagnosis, OrchestratorMcpLinkReason } from "@t3tools/contracts/orchestratorMcp";
import type { PeerLinksLinkInput } from "@t3tools/contracts/rpc";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";


const PeerHttpApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.mcpOAuth)
  .annotateMerge(EnvironmentHttpApi.annotations);

/** The redirect registered for a link. Nothing ever listens there: the code comes back in the response. */
const LINK_REDIRECT_URI = "http://127.0.0.1/t3code-peer-link";
/**
 * How long a peer's descriptor or MCP handshake may take before a route counts
 * as unreachable. A tailnet or relayed route to a machine that is waking up takes longer.
 */
export const probeTimeout = (origin: string) =>
  isLocalLoopbackHost(new URL(origin).hostname) ? Duration.seconds(3) : Duration.seconds(10);
/** How long a listing waits on a link's addresses; a real call still gives a waking peer `probeTimeout`. */
const LIST_PROBE_TIMEOUT = Duration.seconds(3);
/**
 * One failing peer holds up the whole listing, so this is shorter than a real call's retry delay.
 * It must still outlast a network drop of up to 0.4 s, or a live peer lists as unreachable.
 */
const LIST_PROBE_RETRY_DELAY = Duration.millis(500);

/** Node's TLS verification code in a failed request's cause chain, if any. */
const certificateErrorCode = (error: unknown) => {
  let current = error;
  for (let depth = 0; depth < 6 && Predicate.isObject(current); depth++) {
    if (
      Predicate.hasProperty(current, "code") &&
      typeof current.code === "string" &&
      /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|INVALID_(CA|PURPOSE)|PATH_LENGTH_EXCEEDED|HOSTNAME_MISMATCH/.test(
        current.code,
      )
    )
      return current.code;
    current = Predicate.hasProperty(current, "cause") ? current.cause : undefined;
  }
  return undefined;
};

/** A usable link: where to reach the peer and the token to send there. */
export interface ResolvedPeerLink {
  readonly link: PeerLink;
  /** The first address that answered as this peer. */
  readonly url: string;
  readonly token: string;
  /** What the peer said it can do when it answered. */
  readonly capabilities: ExecutionEnvironmentCapabilities;
  readonly serverVersion?: string;
}

/** What a link's session is called in the peer's Connections, before this environment's label. */
export const LINK_CLIENT_NAME_PREFIX = "RuCode · ";

/**
 * Links from this environment to others. Linking signs this environment in to
 * the peer's `/mcp` as an outside agent with a pairing code from the peer, the
 * same MCP OAuth flow an outside agent uses, without a browser. The peer's
 * session token is kept in the server secret store; the table keeps the rest.
 */
export class PeerLinks extends Context.Service<
  PeerLinks,
  {
    /** Why links are off here, when a managed policy switches them off; links stay unlinkable. */
    readonly disabled?: string | undefined;
    /**
     * A picked machine at this machine's loopback is linked only when it answers with this
     * machine's key and, where the OS says, its port's owner is `expectedLogin`.
     */
    readonly link: (
      input: PeerLinksLinkInput,
      source?: "card",
    ) => Effect.Effect<PeerLink, PeerLinkError>;
    /**
     * Links like `link`, except that a machine whose link has not expired is
     * left as it is, with its pairing code unused.
     */
    readonly linkUnlessLinked: (
      input: PeerLinksLinkInput,
    ) => Effect.Effect<{ readonly link: PeerLink; readonly alreadyLinked: boolean }, PeerLinkError>;
    readonly list: Effect.Effect<ReadonlyArray<PeerLinkSummary>, PeerLinkError>;
    /** The unexpired links' names, from what is stored, without asking any peer. */
    readonly names: Effect.Effect<ReadonlyArray<PeerLinkName>, PeerLinkError>;
    /** The stored link, without asking the peer whether it answers. */
    readonly get: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<PeerLink>, PeerLinkError>;
    /** Forgets the link here, then asks the peer to end the link's session. */
    readonly unlink: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<{ readonly removed: boolean; readonly endedThere: boolean }, PeerLinkError>;
    /**
     * An address that answers as the linked peer, with its token, ready to call.
     * `readOnly` runs the same checks and stores nothing.
     */
    readonly resolve: (
      environmentId: EnvironmentId,
      options?: { readonly readOnly: boolean },
    ) => Effect.Effect<ResolvedPeerLink, PeerLinkError>;
    /** What is stored or remembered about a link, without asking the peer. */
    readonly inspect: (environmentId: EnvironmentId) => Effect.Effect<
      {
        readonly label: string;
        readonly savedLogin: boolean;
        readonly lastRefusal: OrchestratorMcpLinkDiagnosis["lastRefusal"];
      },
      PeerLinkError
    >;
    /**
     * Records the outcome of a call, so listing shows whether the peer answered last time.
     * A `transient` failure is only remembered until restart, never listed as the last error.
     */
    readonly recordOutcome: (
      environmentId: EnvironmentId,
      outcome: {
        readonly error: string | null;
        readonly reason?: OrchestratorMcpLinkReason;
        readonly transient?: boolean;
      },
    ) => Effect.Effect<void>;
    /** Records a later end the peer gives the link's session: using a link renews it there. */
    readonly recordExpiry: (
      environmentId: EnvironmentId,
      expiresAt: DateTime.Utc,
    ) => Effect.Effect<void>;
  }
>()("t3/peer/PeerLinks") {}

interface PeerLinkRow {
  readonly environment_id: string;
  readonly secret_name: string;
  readonly label: string;
  readonly urls_json: string;
  readonly access: string;
  readonly linked_at: string;
  readonly expires_at: string;
  readonly last_reached_at: string | null;
  readonly last_error: string | null;
  readonly fenced: number;
}

const decodeUrls = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeUrls = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeAccess = Schema.decodeUnknownEffect(AuthMcpClientAccess);
const LinkCredential = Schema.fromJsonString(
  Schema.Struct({
    token: Schema.String,
    expectedLogin: Schema.optionalKey(Schema.String),
    // Missing keeps the local-machine check for picked, card and older links. Null records a peer
    // that had no key when linked; it gains one on upgrading, so it is then held to its login alone.
    expectedMachineKey: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
);
type LinkCredential = typeof LinkCredential.Type;
type LoopbackPin = Pick<LinkCredential, "expectedLogin" | "expectedMachineKey">;
const loginPin = (expectedLogin: string | undefined) =>
  expectedLogin === undefined ? undefined : { expectedLogin };
const decodeCredential = Schema.decodeUnknownOption(LinkCredential);
const encodeCredential = Schema.encodeEffect(LinkCredential);

/** Fails with a fixed storage error that keeps its cause; the log gets the details. */
const failStorage = (cause: unknown) =>
  Effect.logWarning("Peer link storage failed", cause).pipe(
    Effect.andThen(
      Effect.fail(
        new PeerLinkError({
          reason: "storage",
          message:
            "Linked environments could not be read or saved here. The server log has details.",
          cause,
        }),
      ),
    ),
  );

/** Whether credentials sent to `url` cross the network unencrypted. */
const sendsInClear = (url: string | URL) => {
  const { protocol, hostname } = url instanceof URL ? url : new URL(url);
  return protocol === "http:" && !isLocalLoopbackHost(hostname) && !isTailnetHost(hostname);
};

/**
 * An RFC 1918 address, as a home or office LAN hands out. Not the shared
 * 100.64.0.0/10 space carrier-grade NAT uses, nor link-local or test ranges:
 * plain http to those can cross networks the user doesn't control.
 */
const isLanAddress = (host: string) =>
  NodeNet.isIPv4(host) && /^(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\./.test(host);

/**
 * The base URL a peer is reached at, normalised to its origin. The pairing
 * code and then the link's token travel to it, so plain http off this machine
 * and the tailnet is accepted only to a LAN address. A name is refused: DNS
 * could resolve it to a public address.
 */
const peerOrigin = (url: string) => {
  const parsed = URL.parse(url);
  if (parsed === null || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return Effect.fail(
      new PeerLinkError({
        reason: "unreachable",
        linkReason: "offline",
        // Never the address as given: it may hold a username, password or query.
        message: "That address is not an http or https address.",
      }),
    );
  }
  if (sendsInClear(parsed) && !isLanAddress(parsed.hostname)) {
    return Effect.fail(
      new PeerLinkError({
        reason: "unreachable",
<<<<<<< ours
        linkReason: "offline",
        message: `${parsed.origin} is plain http, which would send the link's credentials unencrypted. Use its https address, or its Tailscale address.`,
||||||| base
        message: `${parsed.origin} is plain http, which would send the link's credentials unencrypted. Use its https address, or its Tailscale address.`,
=======
        message: `${parsed.origin} is plain http to an address outside the private LAN ranges (10.x, 172.16-31.x, 192.168.x), so the link's credentials could travel unencrypted across networks you don't control. Use its https address, its Tailscale name (.ts.net), or its address on your LAN.`,
>>>>>>> theirs
      }),
    );
  }
  return Effect.succeed(parsed.origin);
};

/**
 * The origins a link may use. Plain http counts only when nothing encrypted is
 * offered, so an unreachable encrypted address never sends a pairing code or
 * token in clear.
 */
const preferEncrypted = (origins: ReadonlyArray<string>) => {
  const encrypted = origins.filter((origin) => !sendsInClear(origin));
  return encrypted.length > 0 ? encrypted : origins;
};

/** The system error under a failed connection, such as ECONNREFUSED or ENOTFOUND. */
const connectionCode = (cause: unknown) =>
  [cause, Predicate.hasProperty(cause, "cause") ? cause.cause : undefined]
    .map((error) => (Predicate.hasProperty(error, "code") ? error.code : undefined))
    .find(Predicate.isString);

/** What a silent linked peer reads as, wherever it is told. */
export const didNotAnswer = (peer: {
  readonly label: string;
  readonly urls: ReadonlyArray<string>;
}) => `${peer.label} did not answer at ${peer.urls.join(", ")}.`;

/**
 * No address of a linked peer answered as that peer. It names the peer and the addresses tried,
 * so a caller that says more about the failure builds its own sentence from them. Clients
 * receive it as the `PeerLinkError` it is.
 */
export class LinkedPeerSilent extends PeerLinkError.extend<LinkedPeerSilent>("LinkedPeerSilent")({
  label: Schema.String,
  urls: Schema.Array(Schema.String),
}) {
  static at(peer: { readonly label: string; readonly urls: ReadonlyArray<string> }) {
    return new LinkedPeerSilent({
      reason: "unreachable",
      message: didNotAnswer(peer),
      label: peer.label,
      urls: peer.urls,
    });
  }
}
export const isLinkedPeerSilent = Schema.is(LinkedPeerSilent);

/** Why `origin` did not answer as RuCode, short enough for a toast. Never echoes a body. */
const probeFailure = (
  origin: string,
  error: HttpClientError.HttpClientError | Schema.SchemaError | Cause.TimeoutError,
  timeout: Duration.Duration,
) => {
  const unreachable = (message: string) =>
    new PeerLinkError({ reason: "unreachable", linkReason: "offline", message });
  const certificate = certificateErrorCode(error);
  if (certificate !== undefined) {
    return unreachable(`${origin} presented a certificate this machine rejected (${certificate}).`);
  }
  if (Cause.isTimeoutError(error)) {
    return unreachable(`${origin} did not answer within ${Duration.toSeconds(timeout)} seconds.`);
  }
  if (HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError") {
    const code = connectionCode(error.reason.cause);
    return unreachable(
      code === undefined ? `${origin} did not answer.` : `${origin} did not answer (${code}).`,
    );
  }
  const gatewayError =
    HttpClientError.isHttpClientError(error) && (error.response?.status ?? 0) >= 500;
  return new PeerLinkError({
    reason: "not_a_t3_environment",
    linkReason: gatewayError ? "offline" : "version_skew",
    message: `${origin} answered, but not as a RuCode environment this version understands.`,
  });
};

/** Whether a host is this machine's own loopback. Tests serve their peers there, so they narrow it. */
export const LoopbackHost = Context.Reference<(host: string) => boolean>(
  "t3/peer/PeerLinks/LoopbackHost",
  { defaultValue: () => isLocalLoopbackHost },
);

/** Reads host files such as `/proc/net/tcp` in place of the file system. Tests set it. */
export const HostFiles = Context.Reference<
  ((path: string) => Effect.Effect<string, PlatformError.PlatformError>) | undefined
>("t3/peer/PeerLinks/HostFiles", { defaultValue: () => undefined });

/** Linux gives people's logins uids from here up; root and system accounts sit below. */
const FIRST_LOGIN_UID = 1000;
const PROC_TCP_LISTEN = "0A";

/** Who owns the socket listening on a loopback port. */
type LoopbackListenerOwner =
  | { readonly _tag: "unsupported" }
  | { readonly _tag: "unreadable" }
  | { readonly _tag: "none" }
  | { readonly _tag: "several" }
  | { readonly _tag: "owner"; readonly uid: number; readonly login: string | null };

/** Whether a `/proc/net/tcp` or `tcp6` local address takes connections made to loopback. */
const takesLoopback = (hex: string) =>
  hex.length === 8
    ? hex === "00000000" || hex.endsWith("7F")
    : hex.length === 32 &&
      (hex === "0".repeat(32) ||
        hex === `${"0".repeat(24)}01000000` ||
        (hex.startsWith(`${"0".repeat(16)}FFFF0000`) && hex.endsWith("7F")));

/** The uids of the loopback listeners on `port` in one table, or undefined for a row it cannot read. */
const listenerUids = (table: string, port: number) => {
  const uids: Array<number> = [];
  for (const line of table.split("\n").slice(1)) {
    const fields = line.trim().split(/\s+/);
    const [address, portHex] = fields[1]?.split(":") ?? [];
    if (fields[3] !== PROC_TCP_LISTEN || address === undefined || portHex === undefined) continue;
    if (Number.parseInt(portHex, 16) !== port || !takesLoopback(address.toUpperCase())) continue;
    const uid = fields[7];
    if (uid === undefined || !/^\d+$/.test(uid)) return undefined;
    uids.push(Number(uid));
  }
  return uids;
};

const passwdLogin = (passwd: string, uid: number) => {
  for (const line of passwd.split("\n")) {
    const [name, , id] = line.split(":");
    if (name !== undefined && name !== "" && id !== undefined && /^\d+$/.test(id)) {
      if (Number(id) === uid) return name;
    }
  }
  return null;
};

/**
 * Reads, once, who owns each loopback listener: a function from a port to its owner. Only
 * Linux says, through `/proc`; elsewhere every port is `unsupported`.
 */
export const readLoopbackOwners = Effect.fn("PeerLinks.readLoopbackOwners")(function* (
  fileSystem: FileSystem.FileSystem,
) {
  if ((yield* HostProcess.Platform) !== "linux") {
    return (_port: number): LoopbackListenerOwner => ({ _tag: "unsupported" });
  }
  const readFile = (yield* HostFiles) ?? ((path: string) => fileSystem.readFileString(path));
  const tcp = yield* readFile("/proc/net/tcp").pipe(Effect.option);
  // A kernel without IPv6 has no tcp6. A listener only it would show is then not found, and refused.
  const tcp6 = yield* readFile("/proc/net/tcp6").pipe(Effect.orElseSucceed(() => ""));
  const passwd = yield* readFile("/etc/passwd").pipe(Effect.orElseSucceed(() => ""));
  return (port: number): LoopbackListenerOwner => {
    if (Option.isNone(tcp)) return { _tag: "unreadable" };
    const v4 = listenerUids(tcp.value, port);
    const v6 = listenerUids(tcp6, port);
    if (v4 === undefined || v6 === undefined) return { _tag: "unreadable" };
    const uids = new Set([...v4, ...v6]);
    const [uid] = uids;
    if (uid === undefined) return { _tag: "none" };
    if (uids.size > 1) return { _tag: "several" };
    return { _tag: "owner", uid, login: passwdLogin(passwd, uid) };
  };
});

/** The login a person may be shown for a listener: one that is a person's, by a name. */
export const listenerLogin = (owner: LoopbackListenerOwner) =>
  owner._tag === "owner" && owner.uid >= FIRST_LOGIN_UID ? owner.login : null;

/**
 * Why a link must not trust whatever listens at a loopback `origin`, or undefined when its
 * owner is the login the person expects. Where the owner cannot be read at all, as on macOS,
 * the machine key stays the only check.
 */
const loopbackOwnerRefusal = (
  origin: string,
  owner: LoopbackListenerOwner,
  expectedLogin: string | undefined,
) => {
  switch (owner._tag) {
    case "unsupported":
      return undefined;
    case "unreadable":
      return `This machine could not read which login listens at ${origin}.`;
    case "none":
      return `Nothing on this machine listens at ${origin}.`;
    case "several":
      return `More than one login listens at ${origin}.`;
    case "owner":
      if (owner.uid < FIRST_LOGIN_UID) {
        return `${origin} is run by root or a system account, not a person's login.`;
      }
      if (owner.login === null) {
        return `${origin} is run by an account this machine cannot name.`;
      }
      if (expectedLogin === undefined) {
        return `${origin} is run by ${owner.login}, and the link did not say which login to expect.`;
      }
      return owner.login === expectedLogin
        ? undefined
        : `${origin} is run by ${owner.login}, not ${expectedLogin}.`;
  }
};

const originPort = (origin: string) => {
  const url = new URL(origin);
  return url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
};

/**
 * The one reason for a link none of whose addresses passed: an address that answered and was
 * refused says more than one that did not answer.
 */
const refusalReason = (refusals: ReadonlyArray<PeerLinkError>): OrchestratorMcpLinkReason =>
  refusals.find((refusal) => refusal.linkReason !== "offline")?.linkReason ?? "offline";

/** Whether a peer holds a linked agent to its limits and keeps its work within its link. */
const linkLimitsHold = (peer: { readonly capabilities: ExecutionEnvironmentCapabilities }) =>
  peer.capabilities.mcpModeLimitHeader === true && peer.capabilities.linkFence === true;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const isOwnLoopback = yield* LoopbackHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const disabled = managedCapabilityDenial(serverSettings.managedPolicy, "linkedEnvironments");
  // In memory, so a restart forgets why a link was last refused.
  const lastRefusals = new Map<
    EnvironmentId,
    NonNullable<OrchestratorMcpLinkDiagnosis["lastRefusal"]>
  >();

  /** A fresh name for one link's token; the row records it. */
  const newSecretName = random.randomBytes(16).pipe(
    Effect.map((bytes) => `peer-link-${Hex.encode(bytes)}`),
    Effect.orDie,
  );

  const readCredential = (name: string) =>
    secrets.get(name).pipe(
      Effect.map(
        Option.flatMap((bytes): Option.Option<LinkCredential> => {
          const value = new TextDecoder().decode(bytes);
          return name.endsWith(".json") ? decodeCredential(value) : Option.some({ token: value });
        }),
      ),
    );

  // Only the origin `peerOrigin` checked may receive a pairing code or token:
  // a redirect could forward them anywhere, including plain http.
  // Their connections look names up through the peer gate, so names the resolver does not
  // answer cannot hold up other outbound requests.
  const clock = yield* Clock.clockWith(Effect.succeed);
  const peerNameResolver =
    (yield* PeerNameLookup.Resolver) ??
    (yield* Effect.acquireRelease(
      Effect.all({
        executable: HostProcess.ExecutablePath,
        isExecutable: HostProcess.IsExecutable,
        environment: HostProcess.Environment,
        platform: HostProcess.Platform,
      }).pipe(Effect.map(PeerNameLookup.makeWorkerResolver)),
      (resolver) => Effect.sync(resolver.close),
    ));
  const peerNames = PeerNameLookup.make(peerNameResolver, () => clock.currentTimeMillisUnsafe());
  const peerFetch = yield* Effect.acquireRelease(
    Effect.sync(() => PeerNameLookup.makeFetch(peerNames.lookup)),
    (made) => Effect.promise(() => made.close()),
  );
  const peerHttpClient = HttpClient.transform(httpClient, (response) =>
    response.pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(FetchHttpClient.Fetch, peerFetch.fetch),
    ),
  );

  const clientFor = (origin: string) =>
    HttpApiClient.make(PeerHttpApi, { baseUrl: origin }).pipe(
      Effect.provideService(HttpClient.HttpClient, peerHttpClient),
    );

  /** The environment answering at `origin`, or why nothing there answers as RuCode. */
  const probe = (origin: string, retryDelay = Duration.seconds(1)) => {
    const timeout = probeTimeout(origin);
    return clientFor(origin).pipe(
      Effect.flatMap((client) => client.metadata.descriptor()),
      // A brief network drop must not list a live peer as down; the timeout still bounds both tries.
      Effect.retry({
        times: 1,
        schedule: Schedule.spaced(retryDelay),
        while: (error) => certificateErrorCode(error) === undefined,
      }),
      Effect.timeout(timeout),
      // No cause: a decode error can carry the response body to the client.
      Effect.mapError((error) => probeFailure(origin, error, timeout)),
    );
  };

  const isLoopback = (origin: string) => isOwnLoopback(new URL(origin).hostname);
  const localMachineKey = environment.getDescriptor.pipe(
    Effect.map(({ host }) => host?.machineKey ?? undefined),
  );

  const checkOwner = Effect.fn("PeerLinks.checkOwner")(function* (
    origin: string,
    expectedLogin: string | undefined,
    addressOnly: boolean,
  ) {
    const owner = (yield* readLoopbackOwners(fileSystem))(originPort(origin));
    const login = expectedLogin ?? (addressOnly ? (listenerLogin(owner) ?? undefined) : undefined);
    const refusal = loopbackOwnerRefusal(origin, owner, login);
    if (refusal !== undefined) {
      return yield* new PeerLinkError({
        reason: "unreachable",
        linkReason: "loopback_refused",
        message: refusal,
      });
    }
    return login;
  });

  const answersAs = Effect.fn("PeerLinks.answersAs")(function* (
    origin: string,
    environmentId: EnvironmentId,
<<<<<<< ours
    { expectedLogin, expectedMachineKey }: LoopbackPin = {},
    name: string = environmentId,
||||||| base
=======
    retryDelay?: Duration.Duration,
>>>>>>> theirs
  ) {
<<<<<<< ours
    if (isLoopback(origin)) {
      const notIt = (cause: string, linkReason: OrchestratorMcpLinkReason = "offline") =>
        new PeerLinkError({
          reason: "unreachable",
          linkReason,
          message: `${origin} is a loopback address here, and it did not prove it is ${name}: ${cause}`,
        });
      // Anything here may answer as the one picked, with this machine's key too: both
      // are public. The login that owns the port is what sets the picked server apart.
      const descriptor = yield* probe(origin).pipe(
        Effect.mapError((error) => notIt(error.message, error.linkReason)),
      );
      if (descriptor.environmentId !== environmentId) {
        return yield* notIt(`it answered as ${descriptor.label} (${descriptor.environmentId}).`);
      }
      if (expectedMachineKey !== null) {
        const machineKey = expectedMachineKey ?? (yield* localMachineKey);
        if (machineKey === undefined) {
          return yield* notIt("this server has no machine key to check it against.");
        }
        const reported = descriptor.host?.machineKey ?? null;
        if (reported !== machineKey) {
          return yield* notIt(
            reported === null
              ? "it answered without a machine key."
              : expectedMachineKey === undefined
                ? "the link expects a server on this machine, and it answered with another machine's key. If this address now forwards to another machine, link it again."
                : "it answered with a different machine key from the one it had when linked.",
          );
        }
      }
      yield* checkOwner(origin, expectedLogin, false);
      return descriptor;
    }
    const descriptor = yield* probe(origin);
    if (descriptor.environmentId !== environmentId) {
      return yield* new PeerLinkError({
        reason: "unreachable",
        linkReason: "offline",
        message: `${origin} answered as another environment, ${descriptor.label}.`,
        answeredAs: descriptor.label,
      });
    }
    return descriptor;
||||||| base
    const found = yield* probe(url).pipe(Effect.option);
    return Option.filter(found, (peer) => peer.environmentId === environmentId);
=======
    const found = yield* probe(url, retryDelay).pipe(Effect.option);
    return Option.filter(found, (peer) => peer.environmentId === environmentId);
>>>>>>> theirs
  });

  const toLink = Effect.fn("PeerLinks.toLink")(function* (row: PeerLinkRow) {
    return {
      environmentId: EnvironmentId.make(row.environment_id),
      label: row.label,
      urls: yield* decodeUrls(row.urls_json),
      access: yield* decodeAccess(row.access),
      linkedAt: DateTime.makeUnsafe(row.linked_at),
      // Its token predates link fencing, so the peer would not fence its work:
      // like an expired link, only a new pairing code brings it back.
      expiresAt: DateTime.makeUnsafe(row.fenced === 1 ? row.expires_at : row.linked_at),
      lastReachedAt: row.last_reached_at === null ? null : DateTime.makeUnsafe(row.last_reached_at),
      lastError: row.last_error,
    } satisfies PeerLink;
  }, Effect.catch(failStorage));

  const readRows = sql<PeerLinkRow>`
    SELECT * FROM peer_environment_links ORDER BY label, environment_id
  `.pipe(NodeSqliteClient.readOnly, Effect.catch(failStorage));

  const readRow = (environmentId: EnvironmentId) =>
    sql<PeerLinkRow>`
      SELECT * FROM peer_environment_links WHERE environment_id = ${environmentId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.catch(failStorage),
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
    );

  /** Signs in to the peer's `/mcp` with a pairing code: register, decide, exchange. */
  const signIn = Effect.fn("PeerLinks.signIn")(
    function* (
      origin: string,
      input: PeerLinkCreateInput,
      self: { readonly label: string; readonly environmentId: EnvironmentId },
    ) {
      const client = yield* clientFor(origin);
      // Only the peer's own refusals are rejections. A dropped connection or
      // an answer this version cannot read is classified below.
      const registered = yield* client.mcpOAuth
        .register({
          payload: {
            client_name: `${LINK_CLIENT_NAME_PREFIX}${self.label}`,
            environment_id: self.environmentId,
            redirect_uris: [LINK_REDIRECT_URI],
            software_id: MCP_PEER_LINK_SOFTWARE_ID,
          },
        })
        .pipe(
          // A plain Schema.Error has no tag to catch by.
          Effect.catchIf(Schema.is(AuthMcpRegistrationError), (error) =>
            Effect.fail(
              new PeerLinkError({
                reason: "pairing_rejected",
                message: `The peer refused to register this environment: ${error.message}`,
              }),
            ),
          ),
        );
      const verifier = Base64Url.encode(yield* random.randomBytes(32));
      const challenge = Base64Url.encode(
        yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)).pipe(Effect.orDie),
      );
      const state = Base64Url.encode(yield* random.randomBytes(16));
      const resource = `${origin}/mcp`;
      const decided = yield* client.mcpOAuth
        .decision({
          headers: {},
          payload: {
            authorization: {
              response_type: "code",
              client_id: registered.client_id,
              redirect_uri: LINK_REDIRECT_URI,
              code_challenge: challenge,
              code_challenge_method: "S256",
              state: Redacted.make(state),
              resource,
            },
            decision: { _tag: "pairing-code", access: input.access, code: input.pairingCode },
          },
        })
        .pipe(
          Effect.catchTags({
            AuthMcpApprovalError: (error) =>
              Effect.fail(
                new PeerLinkError({ reason: "pairing_rejected", message: error.message }),
              ),
          }),
        );
      const redirect = URL.parse(decided.redirectTo);
      if (redirect === null) {
        return yield* new PeerLinkError({
          reason: "incompatible",
          linkReason: "version_skew",
          message: `${origin} answered the sign-in with an address this version cannot read. Update both environments.`,
        });
      }
      const code = redirect.searchParams.get("code");
      if (code === null || redirect.searchParams.get("state") !== state) {
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message:
            redirect.searchParams.get("error_description") ??
            "The peer did not approve the link. Check the pairing code and try again.",
        });
      }
      return yield* client.mcpOAuth
        .token({
          payload: {
            grant_type: "authorization_code",
            code: Redacted.make(code),
            redirect_uri: LINK_REDIRECT_URI,
            client_id: registered.client_id,
            code_verifier: Redacted.make(verifier),
            resource,
          },
        })
        .pipe(
          Effect.catchIf(Schema.is(AuthMcpTokenError), (error) =>
            Effect.fail(
              new PeerLinkError({
                reason: "pairing_rejected",
                message: `The peer refused the sign-in: ${error.message}`,
              }),
            ),
          ),
        );
    },
    (effect, origin) =>
      effect.pipe(
        // Endpoint errors are mapped above; what is left is the transport or an
        // answer this version cannot decode.
        Effect.catchTags({
          SchemaError: (cause) =>
            Effect.fail(
              new PeerLinkError({
                reason: "incompatible",
                linkReason: "version_skew",
                message: `${origin} answered in a shape this version does not understand. Update both environments.`,
                cause,
              }),
            ),
          HttpClientError: (cause) =>
            Effect.fail(
              new PeerLinkError({
                reason: "unreachable",
                linkReason: "offline",
                message: `${origin} stopped answering while linking.`,
                cause,
              }),
            ),
        }),
      ),
  );

  /**
   * The addresses that answer as `environmentId`, in the order given, with
   * what the first one answered. Addresses this environment would not send
   * credentials to are skipped; when none answers as it, the failure says why
   * for each.
   */
  const answeringAs = Effect.fn("PeerLinks.answeringAs")(function* (
    urls: ReadonlyArray<string>,
    environmentId: EnvironmentId,
    name: string,
    expectedLogin: string | undefined,
  ) {
<<<<<<< ours
    const pin = loginPin(expectedLogin);
    const checked = yield* Effect.forEach(
      urls,
      (url) =>
||||||| base
    const checked = yield* Effect.forEach(
      urls,
      (url) =>
=======
    const [valid, invalid] = Arr.separate(
      yield* Effect.forEach(urls, (url) =>
>>>>>>> theirs
        Effect.gen(function* () {
          const origin = yield* peerOrigin(url);
<<<<<<< ours
          const descriptor = yield* answersAs(origin, environmentId, pin, name);
||||||| base
          // Loopback is this machine, where anything may answer as the one picked.
          if (isOwnLoopback(new URL(origin).hostname)) {
            return yield* new PeerLinkError({
              reason: "unreachable",
              message: `${origin} is this machine, not ${name}.`,
            });
          }
          const descriptor = yield* probe(origin);
          if (descriptor.environmentId !== environmentId) {
            return yield* new PeerLinkError({
              reason: "unreachable",
              message: `${origin} answered as another environment, ${descriptor.label}.`,
              answeredAs: descriptor.label,
            });
          }
=======
          // Loopback is this machine, where anything may answer as the one picked.
          if (isOwnLoopback(new URL(origin).hostname)) {
            return yield* new PeerLinkError({
              reason: "unreachable",
              message: `${origin} is this machine, not ${name}.`,
            });
          }
          return origin;
        }).pipe(Effect.result),
      ),
    );
    // Each address is kept once, even when two spellings share an origin.
    const offered = [...new Set(valid)];
    const candidates = preferEncrypted(offered);
    const skipped = offered.filter((origin) => !candidates.includes(origin));
    const checked = yield* Effect.forEach(
      candidates,
      (origin) =>
        Effect.gen(function* () {
          const descriptor = yield* probe(origin);
          if (descriptor.environmentId !== environmentId) {
            return yield* new PeerLinkError({
              reason: "unreachable",
              message: `${origin} answered as another environment, ${descriptor.label}.`,
              answeredAs: descriptor.label,
            });
          }
>>>>>>> theirs
          return { origin, descriptor };
        }).pipe(Effect.result),
      { concurrency: "unbounded" },
    );
    const [matching, unanswered] = Arr.separate(checked);
    const first = matching[0];
    if (first === undefined) {
      const failures = [...invalid, ...unanswered];
      if (skipped.length > 0) {
        failures.push(
          new PeerLinkError({
            reason: "unreachable",
            message: `Refused to fall back to plain http (${skipped.join(", ")}) while an encrypted address is configured. Enter the LAN address explicitly if you intend to link over plain http.`,
          }),
        );
      }
      const answeredAs = failures.find((failure) => failure.answeredAs !== undefined)?.answeredAs;
      return yield* new PeerLinkError({
        reason: "unreachable",
        linkReason: refusalReason(failures),
        message: `This environment could not reach ${name}: ${failures.map((failure) => failure.message).join(" ")}`,
        ...(answeredAs === undefined ? {} : { answeredAs }),
      });
    }
<<<<<<< ours
    // Each address is kept once, even when two spellings share an origin.
    const origins = [...new Set(matching.map((found) => found.origin))];
    return { primary: first.origin, peer: first.descriptor, origins, pin };
||||||| base
    // Each address is kept once, even when two spellings share an origin.
    const origins = [...new Set(matching.map((found) => found.origin))];
    return { primary: first.origin, peer: first.descriptor, origins };
=======
    return {
      primary: first.origin,
      peer: first.descriptor,
      origins: matching.map((found) => found.origin),
    };
>>>>>>> theirs
  });

  /** The peer at `url`, with every address checked for credentials first. */
<<<<<<< ours
  const answeringAt = Effect.fn("PeerLinks.answeringAt")(function* (
    urls: ReadonlyArray<string>,
    expectedLogin: string | undefined,
    source?: "card",
  ) {
    const origins = yield* Effect.forEach(urls, peerOrigin);
    const primary = origins[0]!;
    const peer = yield* probe(primary);
    if (!isLoopback(primary)) {
      return { primary, peer, origins, pin: loginPin(expectedLogin) };
    }
    if (source === "card") {
      const machineKey = yield* localMachineKey;
      if (machineKey === undefined || peer.host?.machineKey !== machineKey) {
        return yield* new PeerLinkError({
          reason: "unreachable",
          linkReason: "offline",
          message: `${primary} did not prove it is on this machine.`,
        });
      }
    }
    const pin = loginPin(yield* checkOwner(primary, expectedLogin, source !== "card"));
    return {
      primary,
      peer,
      origins,
      pin: source === "card" ? pin : { ...pin, expectedMachineKey: peer.host?.machineKey ?? null },
    };
||||||| base
  const answeringAt = Effect.fn("PeerLinks.answeringAt")(function* (urls: ReadonlyArray<string>) {
    const origins = yield* Effect.forEach(urls, peerOrigin);
    const primary = origins[0]!;
    return { primary, peer: yield* probe(primary), origins };
=======
  const answeringAt = Effect.fn("PeerLinks.answeringAt")(function* (urls: ReadonlyArray<string>) {
    const offered = [...new Set(yield* Effect.forEach(urls, peerOrigin))];
    const typed = offered[0]!;
    // Loopback names this machine, so it is no encrypted route to one at a LAN address.
    const origins = preferEncrypted(
      sendsInClear(typed)
        ? offered.filter((origin) => !isOwnLoopback(new URL(origin).hostname))
        : offered,
    );
    // An encrypted address wins over a plain-http one typed first, which may well be offline.
    const candidates = origins.includes(typed) ? [typed] : origins;
    return yield* Effect.firstSuccessOf(
      candidates.map((primary) =>
        probe(primary).pipe(Effect.map((peer) => ({ primary, peer, origins }))),
      ),
    );
>>>>>>> theirs
  });

  const linkWith = Effect.fn("PeerLinks.link")(function* (
    input: PeerLinksLinkInput,
    keepLinked: boolean,
    source?: "card",
  ) {
    if (disabled !== undefined) {
      return yield* new PeerLinkError({ reason: "disabled", message: disabled });
    }
    const urls = [input.url, ...(input.alternateUrls ?? [])];
    // The user picked a machine: link through the addresses that answer as
    // it, so one that now answers as another never receives the pairing code.
    const { primary, peer, origins, pin } =
      input.expectedEnvironmentId === undefined
        ? yield* answeringAt(urls, input.expectedLogin, source)
        : yield* answeringAs(
            urls,
            input.expectedEnvironmentId,
            input.expectedLabel ?? input.expectedEnvironmentId,
            input.expectedLogin,
          );
    const row = yield* readRow(peer.environmentId);
    const stored = Option.isSome(row) ? yield* toLink(row.value) : undefined;
    const current =
      stored !== undefined && DateTime.isGreaterThan(stored.expiresAt, yield* DateTime.now)
        ? stored
        : undefined;
    if (keepLinked && current !== undefined) return { link: current, alreadyLinked: true };
    // Never downgrade a stored encrypted link (active or expired) to plain http,
    // even when picked by environmentId: the user must forget it first.
    if (
      stored !== undefined &&
      sendsInClear(primary) &&
      stored.urls.some((url) => !sendsInClear(url))
    ) {
      return yield* new PeerLinkError({
        reason: "pairing_rejected",
        message: `${stored.label} is already linked over an encrypted address (${stored.urls.join(", ")}), so it will not be replaced with plain http (${primary}). Forget that link first if you intend to switch to plain http.`,
      });
    }
    // Anything can answer as a linked machine, so an address alone renews its
    // link only where the link already reaches it, and never moves it.
    if (
      input.expectedEnvironmentId === undefined &&
      current !== undefined &&
      !current.urls.includes(primary)
    ) {
      return yield* new PeerLinkError({
        reason: "pairing_rejected",
        message: `${primary} answers as ${current.label}, which is already linked at another address. If ${current.label} moved, forget that link first.`,
      });
    }
    const self = yield* environment.getDescriptor;
    if (peer.environmentId === self.environmentId) {
      return yield* new PeerLinkError({
        reason: "self",
        message: "That address is this environment.",
      });
    }
    if (!linkLimitsHold(peer)) {
      return yield* new PeerLinkError({
        reason: "incompatible",
        linkReason: "version_skew",
        message: `${peer.label} runs a RuCode version that cannot keep a linked agent's limits. Update it, then link again.`,
      });
    }
    const issued = yield* signIn(primary, input, self);
    const now = yield* DateTime.now;
    const linked: PeerLink = {
      environmentId: peer.environmentId,
      label: peer.label,
      urls: origins,
      access: input.access,
      linkedAt: now,
      expiresAt: DateTime.add(now, { seconds: issued.expires_in }),
      lastReachedAt: now,
      lastError: null,
    };
    // The token goes under a name of its own before the row points at it,
    // so the row and its token are replaced together.
    const loopback = origins.some(isLoopback) ? pin : undefined;
    const name = yield* newSecretName;
    const secretName = loopback === undefined ? name : `${name}.json`;
    const secret =
      loopback === undefined
        ? issued.access_token
        : yield* encodeCredential({ token: issued.access_token, ...loopback }).pipe(
            Effect.catch(() => failStorage("Could not encode the peer link credential.")),
          );
    yield* secrets
      .set(secretName, new TextEncoder().encode(secret))
      .pipe(Effect.catch(failStorage));
    // A token no row names could never be removed.
    const previous = yield* Effect.gen(function* () {
      const urlsJson = yield* encodeUrls(origins).pipe(Effect.catch(failStorage));
      const { previous, landed } = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const previous = yield* readRow(peer.environmentId);
            // Another link can land during the sign-in, and plain http must not replace it unchecked.
            const landed = sendsInClear(primary)
              ? Option.filter(
                  previous,
                  ({ secret_name }) => Option.isNone(row) || secret_name !== row.value.secret_name,
                )
              : Option.none();
            if (Option.isNone(landed)) {
              yield* sql`
                INSERT INTO peer_environment_links (
                  environment_id, secret_name, label, urls_json, access, linked_at, expires_at,
                  last_reached_at, last_error, fenced
                ) VALUES (
                  ${linked.environmentId}, ${secretName}, ${linked.label}, ${urlsJson}, ${linked.access},
                  ${DateTime.formatIso(linked.linkedAt)}, ${DateTime.formatIso(linked.expiresAt)},
                  ${DateTime.formatIso(now)}, NULL, 1
                )
                ON CONFLICT (environment_id) DO UPDATE SET
                  secret_name = excluded.secret_name,
                  fenced = excluded.fenced,
                  label = excluded.label,
                  urls_json = excluded.urls_json,
                  access = excluded.access,
                  linked_at = excluded.linked_at,
                  expires_at = excluded.expires_at,
                  last_reached_at = excluded.last_reached_at,
                  last_error = NULL
              `;
            }
            return { previous, landed };
          }),
        )
        .pipe(Effect.catchTags({ SqlError: failStorage }));
      if (Option.isSome(landed)) {
        // It may be encrypted, and this link's other addresses never saw the token.
        yield* revokeAtPeer(peer.environmentId, landed.value.urls_json, issued.access_token);
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message: `${peer.label} was linked again while this link was being made, so plain http (${primary}) did not replace it.`,
        });
      }
      return previous;
    }).pipe(Effect.onError(() => secrets.remove(secretName).pipe(Effect.ignore)));
    // Linking again replaces the old token and ends its session there, through the address that
    // just signed in: the old ones may be offline or plain http, and new alternates are unproven.
    // A racing link may leave its own behind; it is unused either way.
    if (Option.isSome(previous) && previous.value.secret_name !== secretName) {
      const credential = yield* readCredential(previous.value.secret_name).pipe(
        Effect.orElseSucceed(() => Option.none()),
      );
      yield* secrets.remove(previous.value.secret_name).pipe(Effect.ignore);
<<<<<<< ours
      if (Option.isSome(credential)) {
        yield* revokeAtPeer(peer.environmentId, previous.value.urls_json, credential.value);
||||||| base
      if (Option.isSome(token)) {
        yield* revokeAtPeer(
          peer.environmentId,
          previous.value.urls_json,
          new TextDecoder().decode(token.value),
        );
=======
      if (Option.isSome(token)) {
        yield* revokeAtPeer(
          peer.environmentId,
          yield* encodeUrls([primary]).pipe(Effect.catch(failStorage)),
          new TextDecoder().decode(token.value),
        );
>>>>>>> theirs
      }
    }
    lastRefusals.delete(peer.environmentId);
    return { link: linked, alreadyLinked: false };
  });

  const link: PeerLinks["Service"]["link"] = (input, source) =>
    linkWith(input, false, source).pipe(Effect.map((result) => result.link));
  const linkUnlessLinked: PeerLinks["Service"]["linkUnlessLinked"] = (input) =>
    linkWith(input, true);

  /** A peer's label follows its machine name, so the link takes the one its own address answers with. */
  const withLabel = (link: PeerLink, label: string) =>
    label === link.label
      ? Effect.succeed(link)
      : sql`
          UPDATE peer_environment_links SET label = ${label}
          WHERE environment_id = ${link.environmentId}
        `.pipe(Effect.ignoreCause({ log: true }), Effect.as({ ...link, label }));

  /** A loopback link that recorded no login cannot pass the owner check on Linux. */
  const lacksLogin = Effect.fn("PeerLinks.lacksLogin")(function* (
    link: PeerLink,
    credential: LinkCredential | undefined,
  ) {
    return (
      credential?.expectedLogin === undefined &&
      link.urls.some(isLoopback) &&
      (yield* HostProcess.Platform) === "linux"
    );
  });

  const statusOf = Effect.fn("PeerLinks.statusOf")(function* (
    row: PeerLinkRow,
    now: DateTime.Utc,
  ): Effect.fn.Return<PeerLinkSummary, PeerLinkError> {
    const link = yield* toLink(row);
    const expired = DateTime.isLessThanOrEqualTo(link.expiresAt, now);
    if (disabled !== undefined) {
      return { ...link, status: expired ? "expired" : "unreachable", lastError: disabled };
    }
    if (expired) return { ...link, status: "expired", reason: "credential_rejected" };
    // A race over no addresses never settles.
    if (link.urls.length === 0) return { ...link, status: "unreachable", reason: "offline" };
    const credential = link.urls.some(isLoopback)
      ? Option.getOrUndefined(
          yield* readCredential(row.secret_name).pipe(Effect.orElseSucceed(Option.none)),
        )
      : undefined;
    const refusals: Array<PeerLinkError> = [];
    const answered = yield* Effect.raceAll(
      link.urls.map((url) =>
<<<<<<< ours
        answersAs(url, link.environmentId, credential).pipe(
          Effect.tapError((error) => Effect.sync(() => refusals.push(error))),
||||||| base
        answersAs(url, link.environmentId).pipe(Effect.flatMap(Effect.fromOption)),
=======
        answersAs(url, link.environmentId, LIST_PROBE_RETRY_DELAY).pipe(
          Effect.flatMap(Effect.fromOption),
>>>>>>> theirs
        ),
      ),
    ).pipe(Effect.timeoutOption(LIST_PROBE_TIMEOUT), Effect.orElseSucceed(Option.none));
    if (Option.isNone(answered)) {
      return {
        ...link,
        status: "unreachable",
        reason: (yield* lacksLogin(link, credential)) ? "no_saved_login" : refusalReason(refusals),
      };
    }
    const reachable = {
      ...(yield* withLabel(link, answered.value.label)),
      status: "reachable" as const,
    };
    // Only the refusal behind the listed error: the address has just answered.
    const refusal = lastRefusals.get(link.environmentId);
    return refusal !== undefined && refusal.message === link.lastError
      ? { ...reachable, reason: refusal.reason }
      : reachable;
  });

  const list: PeerLinks["Service"]["list"] = Effect.gen(function* () {
    const rows = yield* readRows;
    const now = yield* DateTime.now;
    return yield* Effect.forEach(rows, (row) => statusOf(row, now), {
      concurrency: "unbounded",
    });
  });

  const names: PeerLinks["Service"]["names"] = Effect.gen(function* () {
    const links = yield* Effect.forEach(yield* readRows, toLink);
    const now = yield* DateTime.now;
    return links.flatMap((link) =>
      DateTime.isGreaterThan(link.expiresAt, now)
        ? [{ environmentId: link.environmentId, label: link.label }]
        : [],
    );
  });

  const get: PeerLinks["Service"]["get"] = (environmentId) =>
    readRow(environmentId).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeedNone,
          onSome: (row) => Effect.asSome(toLink(row)),
        }),
      ),
    );

  /** Best effort: a peer that is gone or too old to revoke lets its session expire instead. */
  const revokeAtPeer = Effect.fn("PeerLinks.revokeAtPeer")(
    function* (environmentId: EnvironmentId, urlsJson: string, { token, ...pin }: LinkCredential) {
      const urls = yield* decodeUrls(urlsJson);
      // A race over no addresses never settles.
      if (urls.length === 0) return false;
      yield* Effect.raceAll(
        urls.map((url) =>
          // An address can change hands after linking; only the linked peer may see the token.
          answersAs(url, environmentId, pin).pipe(
            Effect.mapError((error) => error.reason),
            Effect.andThen(clientFor(url)),
            Effect.flatMap((client) =>
              client.mcpOAuth
                .revoke({ payload: { token: Redacted.make(token) } })
                .pipe(Effect.timeout(probeTimeout(url))),
            ),
          ),
        ),
      );
      return true;
    },
    Effect.catchCause((cause) =>
      Effect.logDebug("The unlinked peer did not revoke the link's session", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

  const unlink: PeerLinks["Service"]["unlink"] = Effect.fn("PeerLinks.unlink")(
    function* (environmentId) {
      const deleted = yield* sql<{ secret_name: string; urls_json: string }>`
        DELETE FROM peer_environment_links WHERE environment_id = ${environmentId}
        RETURNING secret_name, urls_json
      `.pipe(Effect.catch(failStorage));
      let endedThere = false;
      for (const row of deleted) {
        // Unreadable only skips the revocation; the secret is still removed below.
        lastRefusals.delete(environmentId);
        const credential = yield* readCredential(row.secret_name).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not read the unlinked peer's token", { cause }).pipe(
              Effect.as(Option.none()),
            ),
          ),
        );
        yield* secrets.remove(row.secret_name).pipe(Effect.catch(failStorage));
        if (Option.isSome(credential)) {
          endedThere = yield* revokeAtPeer(environmentId, row.urls_json, credential.value);
        }
      }
      return { removed: deleted.length > 0, endedThere };
    },
  );

  const notLinkedTo = (environmentId: EnvironmentId) =>
    new PeerLinkError({
      reason: "unknown_link",
      message: `This environment is not linked to ${environmentId}. t3_environment_links lists the linked ones.`,
    });

  const inspect: PeerLinks["Service"]["inspect"] = Effect.fn("PeerLinks.inspect")(
    function* (environmentId) {
      const row = yield* readRow(environmentId);
      if (Option.isNone(row)) return yield* notLinkedTo(environmentId);
      const credential = yield* readCredential(row.value.secret_name).pipe(
        Effect.catch(failStorage),
      );
      return {
        label: row.value.label,
        savedLogin: Option.isSome(credential),
        lastRefusal: lastRefusals.get(environmentId) ?? null,
      };
    },
  );

  const resolve: PeerLinks["Service"]["resolve"] = Effect.fn("PeerLinks.resolve")(
    function* (environmentId, options) {
      if (disabled !== undefined) {
        return yield* new PeerLinkError({ reason: "disabled", message: disabled });
      }
      const notLinked = notLinkedTo(environmentId);
      let row = yield* readRow(environmentId);
      if (Option.isNone(row)) return yield* notLinked;
      let link = yield* toLink(row.value);
      let stored: Option.Option<LinkCredential> = Option.none();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (DateTime.isLessThanOrEqualTo(link.expiresAt, yield* DateTime.now)) {
          return yield* new PeerLinkError({
            reason: "expired",
            linkReason: "credential_rejected",
            message: `The link to ${link.label} expired. Link it again with a new pairing code from ${link.label}.`,
          });
        }
        stored = yield* readCredential(row.value.secret_name).pipe(Effect.catch(failStorage));
        if (Option.isSome(stored)) break;
        const latest = yield* readRow(environmentId);
        // An unlink between the two reads removes the row before its secret.
        if (Option.isNone(latest)) return yield* notLinked;
        // A concurrent link renewal rotates the secret_name and removes the previous secret.
        if (latest.value.secret_name !== row.value.secret_name) {
          row = latest;
          link = yield* toLink(row.value);
          continue;
        }
        return yield* new PeerLinkError({
          reason: "unknown_link",
          linkReason: "no_saved_login",
          message: `The link to ${link.label} lost its credential. Link it again.`,
        });
      }
      if (Option.isNone(stored)) {
        return yield* new PeerLinkError({
          reason: "unknown_link",
          linkReason: "no_saved_login",
          message: `The link to ${link.label} lost its credential. Link it again.`,
        });
      }
      // The token goes only to an address that still answers as this peer,
      // so one that now answers as another machine never receives it. The
      // addresses race, so a silent one never delays one that answers.
      const refusals: Array<PeerLinkError> = [];
      const answered =
        link.urls.length === 0
          ? Option.none()
          : yield* Effect.raceAll(
              link.urls.map((url) =>
                answersAs(url, environmentId, stored.value, link.label).pipe(
                  Effect.tapError((error) => Effect.sync(() => refusals.push(error))),
                  Effect.map((peer) => ({ url, peer })),
                ),
              ),
            ).pipe(Effect.option);
      if (Option.isNone(answered)) {
<<<<<<< ours
        const missingLogin = yield* lacksLogin(link, stored.value);
        return yield* new PeerLinkError({
          reason: "unreachable",
          linkReason: missingLogin ? "no_saved_login" : refusalReason(refusals),
          message: missingLogin
            ? `The link to ${link.label} has no saved login. Link it again with a new pairing code.`
            : refusals.length === 0
              ? `${link.label} did not answer at ${link.urls.join(", ")}.`
              : `${link.label} could not be reached: ${refusals.map((error) => error.message).join(" ")}`,
        });
||||||| base
        return yield* new PeerLinkError({
          reason: "unreachable",
          message: `${link.label} did not answer at ${link.urls.join(", ")}.`,
        });
=======
        return yield* LinkedPeerSilent.at(link);
>>>>>>> theirs
      }
      const { url, peer } = answered.value;
      // A link made before the peer had to fence linked work, or a peer moved
      // back to such a version, would carry work past those limits.
      if (!linkLimitsHold(peer)) {
        return yield* new PeerLinkError({
          reason: "incompatible",
          linkReason: "version_skew",
          linkedServerVersion: peer.serverVersion,
          answeredOrigin: url,
          message: `${link.label} runs a RuCode version that cannot keep a linked agent's limits. Update it, then link again.`,
        });
      }
      return {
        link: options?.readOnly === true ? link : yield* withLabel(link, peer.label),
        url,
        token: stored.value.token,
        capabilities: peer.capabilities,
        serverVersion: peer.serverVersion,
      };
    },
  );

  const recordOutcome: PeerLinks["Service"]["recordOutcome"] = (environmentId, outcome) =>
    DateTime.now.pipe(
      Effect.flatMap((now) => {
        if (outcome.error === null) {
          lastRefusals.delete(environmentId);
        } else if (outcome.reason !== undefined) {
          lastRefusals.set(environmentId, {
            reason: outcome.reason,
            message: outcome.error,
            at: DateTime.formatIso(now),
          });
        }
        if (outcome.transient === true) return Effect.void;
        return outcome.error === null
          ? sql`
              UPDATE peer_environment_links
              SET last_reached_at = ${DateTime.formatIso(now)}, last_error = NULL
              WHERE environment_id = ${environmentId}
            `
          : sql`
              UPDATE peer_environment_links SET last_error = ${outcome.error}
              WHERE environment_id = ${environmentId}
            `;
      }),
      Effect.asVoid,
      Effect.ignoreCause({ log: true }),
    );

  const recordExpiry: PeerLinks["Service"]["recordExpiry"] = (environmentId, expiresAt) =>
    sql`
      UPDATE peer_environment_links SET expires_at = ${DateTime.formatIso(expiresAt)}
      WHERE environment_id = ${environmentId} AND expires_at < ${DateTime.formatIso(expiresAt)}
    `.pipe(Effect.asVoid, Effect.ignoreCause({ log: true }));

  return PeerLinks.of({
    disabled,
    link,
    linkUnlessLinked,
    list,
    names,
    get,
    unlink,
    resolve,
    inspect,
    recordOutcome,
    recordExpiry,
  });
});

export const layer = Layer.effect(PeerLinks, make);
