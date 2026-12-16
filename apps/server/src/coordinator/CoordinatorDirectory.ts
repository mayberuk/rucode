import {
  CoordinatorDirectoryResult,
  type CoordinatorPeer,
  type PeerLinkSummary,
} from "@t3tools/contracts";
import { pickCoordinatorForSubject } from "@t3tools/shared/coordinator";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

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
    readonly resolveFor: (subject: Subject) => Effect.Effect<Resolution>;
  }
>()("t3/coordinator/CoordinatorDirectory") {}

const make = Effect.gen(function* () {
  const links = yield* PeerLinks;
  const client = yield* PeerMcpClient;
  const store = yield* CoordinatorStore;
  let previous = new Map<string, CoordinatorPeer | undefined>();
  const observe = Effect.fn("CoordinatorDirectory.observe")(function* (link: PeerLinkSummary) {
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
      const last = previous.get(environmentId);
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
    // Matching scopes use link order, regardless of the order in which peers answer.
    const current = new Map(
      listed.map(({ environmentId }) => [environmentId, previous.get(environmentId)]),
    );
    previous = current;
    yield* Effect.forEach(
      listed,
      (link) =>
        observe(link).pipe(
          Effect.map((peer) => {
            if (peer === null) current.delete(link.environmentId);
            else current.set(link.environmentId, peer);
          }),
        ),
      { concurrency: "unbounded", discard: true },
    );
  });
  // Only the first lookup in a cache window waits briefly for fresh routing data.
  // The directory scope owns the refresh so a slow peer cannot hold up later reads.
  const refreshOnce = yield* Effect.cachedWithTTL(
    refresh.pipe(
      Effect.forkIn(scope),
      Effect.flatMap(Fiber.join),
      Effect.timeoutOption("100 millis"),
    ),
    "60 seconds",
  );
  const enabledPeers = Effect.gen(function* () {
    if (!(yield* links.enabled)) return [];
    yield* refreshOnce;
    return [...previous.values()].filter((peer) => peer !== undefined);
  });
  const resolveFor = Effect.fn("CoordinatorDirectory.resolveFor")(function* (
    subject: Subject,
  ): Effect.fn.Return<Resolution> {
    const known = yield* enabledPeers;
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
  return CoordinatorDirectory.of({ peers: enabledPeers, resolveFor });
});

export const layer = Layer.effect(CoordinatorDirectory, make);
