import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { CoordinatorDirectoryResult, type CoordinatorPeer } from "@t3tools/contracts/coordinator";
import type { PeerLinkSummary } from "@t3tools/contracts/peerLink";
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
  | { readonly kind: "unreachable"; readonly peer: CoordinatorPeer }
  | { readonly kind: "none"; readonly unreachable: readonly CoordinatorPeer[] };

type LinkedChief = NonNullable<CoordinatorDirectoryResult["chief"]> & {
  readonly environmentId: EnvironmentId;
};

interface Observed {
  readonly environmentId: EnvironmentId;
  readonly peer: CoordinatorPeer | null;
  readonly chief: LinkedChief | null;
  readonly unreachable: boolean;
  readonly wasChief: boolean;
}

type Subject = Parameters<typeof pickCoordinatorForSubject>[1];

export class CoordinatorDirectory extends Context.Service<
  CoordinatorDirectory,
  {
    readonly peers: Effect.Effect<readonly CoordinatorPeer[]>;
    /** The Chiefs that are on, on servers linked with full access. Waits for the first answers. */
    readonly chiefs: Effect.Effect<readonly LinkedChief[]>;
    readonly chiefRoutes?: Effect.Effect<readonly Omit<Observed, "peer">[]>;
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
  let cache: { observed: readonly Observed[]; expiresAt: number } | undefined;
  let refreshing: { fiber: Fiber.Fiber<readonly Observed[]>; waitUntil: number } | undefined;
  const observe = Effect.fn("CoordinatorDirectory.observe")(function* (
    link: PeerLinkSummary,
    last: Observed | undefined,
  ) {
    const { environmentId } = link;
    const fullAccess = link.access === "full-access";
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
        peer: last?.peer ? { ...last.peer, reachable: false, observedAt } : null,
        chief: null,
        unreachable: fullAccess && link.status !== "expired",
        wasChief: fullAccess && (last?.wasChief ?? false),
      } satisfies Observed;
    }
    const { environmentLabel, profile, chief } = response.value;
    return {
      environmentId,
      peer:
        profile === null
          ? null
          : {
              environmentId,
              environmentLabel,
              name: profile.name,
              scope: profile.scope,
              reachable: true,
              observedAt,
            },
      chief: fullAccess && chief !== undefined ? { environmentId, ...chief } : null,
      unreachable: false,
      wasChief: fullAccess && chief !== undefined,
    } satisfies Observed;
  });
  const scope = yield* Effect.scope;
  const refresh = Effect.gen(function* () {
    const listed = yield* links.list.pipe(Effect.orElseSucceed(() => []));
    const previous = new Map(cache?.observed.map((entry) => [entry.environmentId, entry]));
    const observed = yield* Effect.forEach(
      listed,
      (link) => observe(link, previous.get(link.environmentId)),
      { concurrency: "unbounded" },
    );
    cache = { observed, expiresAt: (yield* Clock.currentTimeMillis) + 60_000 };
    return observed;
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
  const peersOf = (observed: readonly Observed[]) =>
    observed.flatMap(({ peer }) => (peer === null ? [] : [peer]));
  const read: Effect.Effect<
    | { readonly observed: readonly Observed[] }
    | { readonly ready: Effect.Effect<readonly Observed[]> }
  > = Effect.gen(function* () {
    if (links.disabled !== undefined) return { observed: [] };
    const { running, now } = yield* startRefresh;
    if (running !== undefined) {
      const ready = Fiber.join(running.fiber);
      const wait = running.waitUntil - now;
      if (wait > 0) {
        const completed = yield* ready.pipe(Effect.timeoutOption(wait));
        if (Option.isSome(completed)) return { observed: completed.value };
      }
      if (cache === undefined) return { ready };
    }
    return { observed: cache?.observed ?? [] };
  });
  const resolve = Effect.fnUntraced(function* (
    subject: Subject,
    known: readonly CoordinatorPeer[],
  ): Effect.fn.Return<Resolution> {
    const local = yield* store.getSetting("coordinatorProfile").pipe(
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    );
    // An unreachable peer keeps its last scope, so its threads wait for it instead of falling to a local catch-all.
    const key = pickCoordinatorForSubject(
      [
        ...(local === null ? [] : [{ key: "local", scope: local.scope }]),
        ...known.map((peer) => ({ key: "peer:" + peer.environmentId, scope: peer.scope })),
      ],
      subject,
    );
    if (key === "local") return { kind: "local" };
    const peer = known.find((candidate) => "peer:" + candidate.environmentId === key);
    if (peer !== undefined) return { kind: peer.reachable ? "peer" : "unreachable", peer };
    return { kind: "none", unreachable: known.filter((peer) => !peer.reachable) };
  });
  const resolveFor = Effect.fn("CoordinatorDirectory.resolveFor")(function* (subject: Subject) {
    const known = yield* read;
    if ("observed" in known) return yield* resolve(subject, peersOf(known.observed));
    return {
      kind: "pending" as const,
      ready: known.ready.pipe(Effect.flatMap((observed) => resolve(subject, peersOf(observed)))),
    };
  });
  return CoordinatorDirectory.of({
    peers: read.pipe(Effect.map((known) => ("observed" in known ? peersOf(known.observed) : []))),
    chiefRoutes: Effect.sync(() => cache?.observed ?? []),
    chiefs: Effect.gen(function* () {
      if (links.disabled !== undefined) return [];
      const { running } = yield* startRefresh;
      return running ? yield* Fiber.join(running.fiber) : (cache?.observed ?? []);
    }).pipe(
      Effect.map((observed) => observed.flatMap(({ chief }) => (chief === null ? [] : [chief]))),
    ),
    resolveFor,
  });
});

export const layer = Layer.effect(CoordinatorDirectory, make);
