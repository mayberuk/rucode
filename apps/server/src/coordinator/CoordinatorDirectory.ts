import {
  CoordinatorDirectoryResult,
  type CoordinatorPeer,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import { pickCoordinatorForSubject } from "@t3tools/shared/coordinator";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { withoutParentSpan } from "../serverActivation.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import { CoordinatorStore } from "../persistence/CoordinatorStore.ts";

export type Resolution =
  | { readonly kind: "local" }
  | { readonly kind: "peer"; readonly peer: CoordinatorPeer }
  | { readonly kind: "none"; readonly unreachable: readonly CoordinatorPeer[] };

type Subject = Parameters<typeof pickCoordinatorForSubject>[1];

export class CoordinatorDirectory extends Context.Service<
  CoordinatorDirectory,
  {
    readonly peers: Effect.Effect<readonly CoordinatorPeer[]>;
    readonly resolveFor: (
      subject: Subject,
    ) => Effect.Effect<
      Resolution | { readonly kind: "pending"; readonly ready: Effect.Effect<Resolution> }
    >;
  }
>()("t3/coordinator/CoordinatorDirectory") {}

const make = Effect.gen(function* () {
  const links = yield* PeerLinks;
  const client = yield* PeerMcpClient;
  const store = yield* CoordinatorStore;
  let cache: { peers: readonly CoordinatorPeer[]; expiresAt: number } | undefined;
  let refreshing: { fiber: Fiber.Fiber<readonly CoordinatorPeer[]>; waitUntil: number } | undefined;
  const observe = Effect.fn("CoordinatorDirectory.observe")(function* (
    link: PeerLinkSummary,
    last: CoordinatorPeer | undefined,
  ) {
    const { environmentId } = link;
    const response =
      link.status === "reachable"
        ? yield* client
            .call({
              environmentId,
              tool: "coordinator_directory",
              arguments: {},
              limits: { runtimeMode: "approval-required", interactionMode: "plan" },
              success: CoordinatorDirectoryResult,
            })
            .pipe(Effect.timeout("10 seconds"), Effect.option)
        : Option.none();
    const observedAt = DateTime.formatIso(yield* DateTime.now);
    if (Option.isNone(response) || response.value.environmentId !== environmentId) {
      return {
        environmentId,
        environmentLabel: last?.environmentLabel ?? link.label,
        name: last?.name ?? "Coordinator",
        scope: last?.scope ?? { patterns: [], unmatched: false },
        reachable: false,
        observedAt,
      } satisfies CoordinatorPeer;
    }
    const { environmentLabel, profile } = response.value;
    if (profile === null) return null;
    return {
      environmentId,
      environmentLabel,
      name: profile.name,
      scope: profile.scope,
      reachable: true,
      observedAt,
    } satisfies CoordinatorPeer;
  });
  const scope = yield* Effect.scope;
  const refresh = Effect.gen(function* () {
    const listed = yield* links.list.pipe(Effect.orElseSucceed(() => []));
    const previous = new Map(cache?.peers.map((peer) => [peer.environmentId, peer]));
    const observed = yield* Effect.forEach(
      listed,
      (link) => observe(link, previous.get(link.environmentId)),
      { concurrency: "unbounded" },
    );
    const peers = observed.filter((peer) => peer !== null);
    cache = { peers, expiresAt: (yield* Clock.currentTimeMillis) + 60_000 };
    return peers;
  });
  const startRefresh = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (refreshing === undefined && (cache === undefined || now >= cache.expiresAt)) {
      const fiber = yield* withoutParentSpan(refresh).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            refreshing = undefined;
          }),
        ),
        Effect.forkIn(scope, { uninterruptible: false }),
      );
      refreshing = { fiber, waitUntil: now + 100 };
    }
    return { running: refreshing, now };
  }).pipe(Effect.uninterruptible);
  const readPeers: Effect.Effect<
    | { readonly peers: readonly CoordinatorPeer[] }
    | { readonly ready: Effect.Effect<readonly CoordinatorPeer[]> }
  > = Effect.gen(function* () {
    if (!(yield* links.enabled)) return { peers: [] };
    const { running, now } = yield* startRefresh;
    if (running !== undefined) {
      const ready = Fiber.join(running.fiber);
      const wait = running.waitUntil - now;
      if (wait > 0) {
        const completed = yield* ready.pipe(Effect.timeoutOption(wait));
        if (Option.isSome(completed)) return { peers: completed.value };
      }
      if (cache === undefined) return { ready };
    }
    return { peers: cache?.peers ?? [] };
  });
  const resolve = Effect.fnUntraced(function* (
    subject: Subject,
    known: readonly CoordinatorPeer[],
  ): Effect.fn.Return<Resolution> {
    const local = yield* store.getSetting("coordinatorProfile").pipe(
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    );
    const reachable = known.filter((peer) => peer.reachable);
    const key = pickCoordinatorForSubject(
      [
        ...(local === null ? [] : [{ key: "local", scope: local.scope }]),
        ...reachable.map((peer) => ({ key: "peer:" + peer.environmentId, scope: peer.scope })),
      ],
      subject,
    );
    if (key === "local") return { kind: "local" };
    const peer = reachable.find((candidate) => "peer:" + candidate.environmentId === key);
    if (peer !== undefined) return { kind: "peer", peer };
    return { kind: "none", unreachable: known.filter((peer) => !peer.reachable) };
  });
  const resolveFor = Effect.fn("CoordinatorDirectory.resolveFor")(function* (subject: Subject) {
    const read = yield* readPeers;
    if ("peers" in read) return yield* resolve(subject, read.peers);
    return {
      kind: "pending" as const,
      ready: read.ready.pipe(
        Effect.flatMap((peers) =>
          links.enabled.pipe(Effect.flatMap((enabled) => resolve(subject, enabled ? peers : []))),
        ),
      ),
    };
  });
  return CoordinatorDirectory.of({
    peers: readPeers.pipe(Effect.map((read) => ("peers" in read ? read.peers : []))),
    resolveFor,
  });
});

export const layer = Layer.effect(CoordinatorDirectory, make);
