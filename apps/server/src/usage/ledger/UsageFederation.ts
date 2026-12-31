import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PEER_LINK_USAGE_READ_ROUTE, type PeerLinkSummary } from "@t3tools/contracts/peerLink";
import {
  UsageMachineAnswer,
  UsageReadRequest,
  type UsageFleetRead,
  type UsageMachine,
  type UsageReach,
} from "@t3tools/contracts/usageLedger";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as OtlpUsageReceiver from "./OtlpUsageReceiver.ts";
import * as UsageInsights from "./UsageInsights.ts";
import * as UsageLedgerIngest from "./UsageLedgerIngest.ts";

// Bounds each peer from resolving its link to its answer, so one asleep machine never holds the read.
const PEER_READ_TIMEOUT = Duration.seconds(5);
const INGEST_FRESH_FOR = Duration.seconds(30);
// Below the peer timeout, so a slow pass leaves a peer's answer a little older rather than missing.
const INGEST_WAIT = Duration.seconds(3);
const LIMITS_WAIT = Duration.seconds(3);
// A re-read starts every provider's CLI, and an account that cannot be read stays stale.
const LIMITS_REFRESH_COOLDOWN = Duration.minutes(5);

const encodeRequest = Schema.encodeEffect(
  Schema.fromJsonString(Schema.toCodecJson(UsageReadRequest)),
);
const decodeAnswer = Schema.decodeUnknownEffect(Schema.toCodecJson(UsageMachineAnswer));

export class UsageFederation extends Context.Service<
  UsageFederation,
  {
    /** `machine` answers for this machine alone; `fleet` adds every linked peer's own answer. */
    readonly read: (input: {
      readonly request: UsageReadRequest;
      readonly reach: UsageReach;
    }) => Effect.Effect<UsageFleetRead>;
  }
>()("t3/usage/ledger/UsageFederation") {}

interface MachineRead {
  readonly machine: UsageMachine;
  readonly answer: UsageMachineAnswer | null;
}

type PeerOutcome =
  | { readonly _tag: "answered"; readonly answer: UsageMachineAnswer; readonly label: string }
  | { readonly _tag: "offline"; readonly error: string | null }
  | { readonly _tag: "failed"; readonly error: string | null; readonly label: string }
  | { readonly _tag: "unsupported"; readonly label: string };

const make = Effect.gen(function* () {
  const insights = yield* UsageInsights.UsageInsights;
  const ingest = yield* UsageLedgerIngest.UsageLedgerIngest;
  const receiver = yield* OtlpUsageReceiver.OtlpUsageReceiver;
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const layerScope = yield* Effect.scope;

  // Forked into the layer's scope, so a read that stops waiting never interrupts a pass half done.
  const freshen = Effect.fn("UsageFederation.freshen")(function* () {
    const status = yield* ingest.status();
    if (status.state !== "ready" || status.lastIngestAt === null) return;
    const age = DateTime.distance(status.lastIngestAt, yield* DateTime.now);
    if (Duration.isLessThanOrEqualTo(age, INGEST_FRESH_FOR)) return;
    const pass = yield* Effect.forkIn(ingest.ingestNow(), layerScope);
    yield* Fiber.join(pass).pipe(Effect.timeoutOption(INGEST_WAIT));
  });

  const limitsRefresh = yield* Ref.make<{
    readonly startedAt: DateTime.Utc;
    readonly pass: Fiber.Fiber<void>;
  } | null>(null);
  const refreshLimits = Effect.fn("UsageFederation.refreshLimits")(function* () {
    const now = yield* DateTime.now;
    const last = yield* Ref.get(limitsRefresh);
    let pass = last?.pass;
    if (
      last === null ||
      Duration.isGreaterThan(DateTime.distance(last.startedAt, now), LIMITS_REFRESH_COOLDOWN)
    ) {
      pass = yield* Effect.forkIn(providers.refreshUsageLimits(), layerScope);
      yield* Ref.set(limitsRefresh, { startedAt: now, pass });
    }
    if (pass) yield* Fiber.await(pass).pipe(Effect.timeoutOption(LIMITS_WAIT));
  });

  const readInsights = Effect.fn("UsageFederation.readInsights")(function* (
    request: UsageReadRequest,
  ) {
    const answer = yield* insights.read(request);
    if (request._tag !== "accounts" || !request.refreshStale) return answer;
    if (answer.body._tag !== "accounts") return answer;
    const stale = answer.body.result.some((account) =>
      account.windows.some((window) => window.stale),
    );
    if (!stale) return answer;
    yield* refreshLimits();
    return yield* insights.read(request).pipe(Effect.orElseSucceed(() => answer));
  });

  const local = Effect.fn("UsageFederation.local")(function* (
    request: UsageReadRequest,
  ): Effect.fn.Return<MachineRead> {
    const descriptor = yield* environment.getDescriptor;
    if (request._tag !== "accounts") yield* freshen();
    const read = yield* readInsights(request).pipe(Effect.result);
    if (read._tag === "Failure") {
      yield* Effect.logWarning("Could not read this machine's usage", { cause: read.failure });
      return {
        machine: {
          environmentId: descriptor.environmentId,
          label: descriptor.label,
          state: "failed",
          lastSeenAt: null,
        },
        answer: null,
      };
    }
    const ingestStatus = yield* ingest.status();
    const answer: UsageMachineAnswer = {
      ...read.success,
      status: { ...ingestStatus, otelReceiver: receiver.status },
    };
    return {
      machine: {
        environmentId: descriptor.environmentId,
        label: descriptor.label,
        state: "answered",
        lastSeenAt: answer.asOf,
      },
      answer,
    };
  });

  const askPeer = Effect.fn("UsageFederation.askPeer")(function* (
    environmentId: EnvironmentId,
    body: string,
    linkLabel: string,
  ): Effect.fn.Return<PeerOutcome> {
    const resolved = yield* links.resolve(environmentId).pipe(Effect.result);
    if (resolved._tag === "Failure") {
      return resolved.failure.reason === "unreachable"
        ? { _tag: "offline", error: null }
        : { _tag: "failed", error: null, label: linkLabel };
    }
    const { url, token, capabilities, link } = resolved.success;
    if (capabilities.linkUsageRead !== true) return { _tag: "unsupported", label: link.label };
    const response = yield* httpClient
      .execute(
        HttpClientRequest.post(`${url}${PEER_LINK_USAGE_READ_ROUTE}`).pipe(
          HttpClientRequest.setHeaders({ authorization: `Bearer ${token}` }),
          HttpClientRequest.bodyText(body, "application/json"),
        ),
      )
      .pipe(Effect.result);
    if (response._tag === "Failure") {
      return { _tag: "offline", error: `${link.label} did not answer the usage read.` };
    }
    if (response.success.status !== 200) {
      return {
        _tag: "failed",
        error: `${link.label} refused the usage read (HTTP ${response.success.status}).`,
        label: link.label,
      };
    }
    const renewed = Option.flatMap(
      Option.fromNullishOr(response.success.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
      DateTime.make,
    );
    if (Option.isSome(renewed)) yield* links.recordExpiry(environmentId, renewed.value);
    const answer = yield* response.success.json.pipe(Effect.flatMap(decodeAnswer), Effect.option);
    // An answer for another machine or another view is not this peer's answer to this read.
    if (Option.isNone(answer) || answer.value.environmentId !== environmentId) {
      return {
        _tag: "failed",
        error: `${link.label} answered the usage read in a shape this version cannot read.`,
        label: link.label,
      };
    }
    return { _tag: "answered", answer: answer.value, label: link.label };
  });

  const peer = Effect.fn("UsageFederation.peer")(function* (
    summary: PeerLinkSummary,
    body: string,
    requestTag: UsageReadRequest["_tag"],
  ): Effect.fn.Return<MachineRead> {
    const offline: MachineRead = {
      machine: {
        environmentId: summary.environmentId,
        label: summary.label,
        state: "offline",
        lastSeenAt: summary.lastReachedAt,
      },
      answer: null,
    };
    if (summary.status === "unreachable") return offline;
    const outcome = yield* askPeer(summary.environmentId, body, summary.label).pipe(
      Effect.timeoutOption(PEER_READ_TIMEOUT),
      Effect.map(
        Option.getOrElse((): PeerOutcome => ({
          _tag: "offline",
          error: `${summary.label} did not answer the usage read within ${Duration.toSeconds(PEER_READ_TIMEOUT)} seconds.`,
        })),
      ),
    );
    switch (outcome._tag) {
      case "answered": {
        if (outcome.answer.body._tag !== requestTag) {
          yield* links.recordOutcome(summary.environmentId, {
            error: `${outcome.label} answered a different usage view.`,
          });
          return {
            machine: { ...offline.machine, label: outcome.label, state: "failed" },
            answer: null,
          };
        }
        yield* links.recordOutcome(summary.environmentId, { error: null });
        return {
          machine: {
            environmentId: summary.environmentId,
            label: outcome.label,
            state: "answered",
            lastSeenAt: outcome.answer.asOf,
          },
          answer: outcome.answer,
        };
      }
      case "offline":
        if (outcome.error !== null) {
          yield* links.recordOutcome(summary.environmentId, { error: outcome.error });
        }
        return offline;
      case "failed":
        if (outcome.error !== null) {
          yield* links.recordOutcome(summary.environmentId, { error: outcome.error });
        }
        return {
          machine: { ...offline.machine, label: outcome.label, state: "failed" },
          answer: null,
        };
      case "unsupported":
        return {
          machine: { ...offline.machine, label: outcome.label, state: "unsupported" },
          answer: null,
        };
    }
  });

  const peers = Effect.fn("UsageFederation.peers")(function* (request: UsageReadRequest) {
    if (links.disabled !== undefined) return [];
    const listed = yield* links.list.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not list linked environments for a usage read", { cause }).pipe(
          Effect.as([]),
        ),
      ),
    );
    if (listed.length === 0) return [];
    const body = yield* encodeRequest(request).pipe(Effect.orDie);
    return yield* Effect.forEach(listed, (summary) => peer(summary, body, request._tag), {
      concurrency: "unbounded",
    });
  });

  const read: UsageFederation["Service"]["read"] = Effect.fn("UsageFederation.read")(function* ({
    request,
    reach,
  }) {
    const [own, others] = yield* Effect.all(
      [local(request), reach === "fleet" ? peers(request) : Effect.succeed([])],
      { concurrency: "unbounded" },
    );
    const reads = [own, ...others];
    return {
      asOf: yield* DateTime.now,
      partial: reads.some((entry) => entry.machine.state !== "answered"),
      machines: reads.map((entry) => entry.machine),
      answers: reads.flatMap((entry) => (entry.answer === null ? [] : [entry.answer])),
    } satisfies UsageFleetRead;
  });

  return UsageFederation.of({ read });
});

export const layer = Layer.effect(UsageFederation, make);
