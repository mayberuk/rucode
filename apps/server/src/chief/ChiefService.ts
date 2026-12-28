import { ChiefError, CoordinatorDirectoryResult, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as Coordinator from "../coordinator/CoordinatorService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { ChiefService, notAvailable } from "./services.ts";

export const unavailable = ChiefService.of({
  current: Effect.succeed(null),
  snapshot: Stream.succeed({
    chiefThreadId: null,
    profile: null,
    cards: [],
    comingUp: [],
    done: [],
    finished: [],
    handedOn: [],
    memories: [],
  }),
  create: notAvailable,
  update: notAvailable,
  tell: notAvailable,
  folder: Effect.succeed(null),
});

const linkedSnapshots = Effect.gen(function* () {
  const links = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const client = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
  if (Option.isNone(links) || Option.isNone(client) || links.value.disabled !== undefined)
    return [];
  const peers = yield* links.value.list.pipe(Effect.orElseSucceed(() => []));
  const entries = yield* Effect.forEach(
    peers.filter((peer) => peer.status === "reachable" && peer.access === "full-access"),
    ({ environmentId }) =>
      client.value
        .call({
          environmentId,
          tool: "coordinator_directory",
          arguments: {},
          limits: { runtimeMode: "full-access", interactionMode: "default" },
          success: CoordinatorDirectoryResult,
        })
        .pipe(
          Effect.timeout("10 seconds"),
          Effect.orElseSucceed(() => null),
          Effect.map((entry) =>
            entry?.environmentId === environmentId &&
            entry.threadId !== null &&
            entry.snapshot?.coordinatorThreadId === entry.threadId
              ? entry.snapshot
              : null,
          ),
        ),
    { concurrency: "unbounded" },
  );
  return entries.filter((entry) => entry !== null);
});

export const overview = Effect.fn("ChiefService.overview")(function* (
  chief: ChiefService["Service"],
  threadId: ThreadId,
) {
  const snapshot = yield* Stream.runHead(chief.snapshot);
  if (Option.isNone(snapshot)) return yield* notAvailable();
  const coordinator = yield* Effect.serviceOption(Coordinator.CoordinatorService);
  const current = Option.isSome(coordinator)
    ? yield* coordinator.value.subscribe({ kind: "thread", threadId }).pipe(
        Stream.runHead,
        Effect.tapError((error) =>
          Effect.logWarning("Coordinator overview unavailable", { error }),
        ),
        Effect.mapError(
          () =>
            new ChiefError({
              reason: "not-available",
              detail: "Coordinator overview unavailable.",
            }),
        ),
      )
    : Option.none();
  const linked = yield* linkedSnapshots;
  return {
    snapshot: snapshot.value,
    coordinators:
      Option.isSome(current) && current.value.coordinatorThreadId !== null
        ? [current.value, ...linked]
        : linked,
  };
});

export const layer = Layer.succeed(ChiefService, unavailable);
