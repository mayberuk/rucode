import { useAtomValue } from "@effect/atom-react";
import { environmentConnectionAtom } from "@t3tools/client-runtime/state/runtime";
import { isAuthorizationFailure } from "@t3tools/client-runtime/rpc";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { getMessages, mSource } from "gt-react";
import { useEffect, useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { coordinatorSnapshotAtomFamily } from "../../rpc/coordinator";
import { environmentSummaries } from "../../state/presentation";
import { formatEnvironmentQueryError } from "../../state/query";
import { coordinatorHomes } from "../sidebar/coordinatorHomes.logic";
import {
  chooseCoordinatorHome,
  classifyCoordinatorFailure,
  serverNow,
  type CoordinatorFeed,
  type CoordinatorHome,
} from "./coordinatorView.logic";

export type { CoordinatorFeed, CoordinatorHome } from "./coordinatorView.logic";

const NOW_TICK_MS = 30_000;

type FeedWithLossTime = CoordinatorFeed & { readonly lostSince?: Date };
type SidebarHome = ReturnType<typeof coordinatorHomes>[number] & {
  readonly feed: FeedWithLossTime;
};

const messagesAtom = Atom.make(Effect.promise(() => getMessages()));

const idleFeedAtom = Atom.make<FeedWithLossTime>({ kind: "loading" });

const feedAtomFamily = Atom.family((environmentId: EnvironmentId) => {
  const snapshotAtom = coordinatorSnapshotAtomFamily({ environmentId, input: {} });
  const connectionAtom = environmentConnectionAtom(connectionAtomRuntime, environmentId);
  const retry = () => appAtomRegistry.refresh(snapshotAtom);

  return Atom.make((get): FeedWithLossTime => {
    const result = get(snapshotAtom);
    const connection = get(connectionAtom);
    const connected = connection._tag === "Success" && connection.value?.[0].phase === "connected";

    if (result._tag === "Success") {
      return {
        kind: connected ? "live" : "lost",
        snapshot: result.value,
        receivedAt: new Date(result.timestamp),
        ...(connected
          ? {}
          : {
              lostSince:
                Option.getOrNull(get.self<FeedWithLossTime>())?.lostSince ??
                new Date(connection._tag === "Success" ? connection.timestamp : result.timestamp),
            }),
      };
    }
    if (result._tag === "Failure") {
      if (isAuthorizationFailure(result.cause)) {
        return { kind: "unavailable", reason: "no-permission", retry };
      }
      const classified = classifyCoordinatorFailure(result.cause);
      if (classified !== "failed") return { kind: "unavailable", reason: classified, retry };
      const m = AsyncResult.getOrElse(get(messagesAtom), () => mSource);
      return { kind: "failed", detail: formatEnvironmentQueryError(result.cause, m), retry };
    }
    return { kind: "loading" };
  });
});

/** Asks the server for the snapshot again, for a command whose reply was lost. */
export function refreshCoordinatorFeed(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(coordinatorSnapshotAtomFamily({ environmentId, input: {} }));
}

export const readCoordinatorFeed = (environmentId: EnvironmentId): CoordinatorFeed =>
  appAtomRegistry.get(feedAtomFamily(environmentId));

export function useCoordinatorFeed(environmentId: EnvironmentId | null): FeedWithLossTime {
  return useAtomValue(environmentId === null ? idleFeedAtom : feedAtomFamily(environmentId));
}

interface HomeState {
  readonly defaultHome: CoordinatorHome | null;
  readonly homes: ReadonlyArray<SidebarHome>;
  readonly threadIds: ReadonlyMap<EnvironmentId, ThreadId>;
  readonly remembered: ReadonlyMap<EnvironmentId, Pick<SidebarHome, "threadId" | "profile">>;
}

// Remembered identities keep the backing threads hidden while their feeds reconnect or fail.
const homeAtom = Atom.make((get): HomeState => {
  const previous = Option.getOrNull(get.self<HomeState>());
  const connected = new Set(get(environmentSummaries.connectedEnvironmentIdsAtom));
  const feeds = get(environmentSummaries.environmentIdsAtom)
    .filter(
      (environmentId) => connected.has(environmentId) || previous?.remembered.has(environmentId),
    )
    .map((environmentId) => ({
      environmentId,
      feed: get(feedAtomFamily(environmentId)),
      remembered: previous?.remembered.get(environmentId),
    }));
  const feedById = new Map(feeds.map(({ environmentId, feed }) => [environmentId, feed]));
  const priorHomes = new Map(previous?.homes.map((home) => [home.environmentId, home]));
  const homes = coordinatorHomes(feeds).map((home) => {
    const feed = feedById.get(home.environmentId)!;
    const prior = priorHomes.get(home.environmentId);
    return prior?.feed === feed &&
      prior.threadId === home.threadId &&
      prior.profile === home.profile
      ? prior
      : { ...home, feed };
  });
  const remembered = new Map(
    homes.map(({ environmentId, threadId, profile }) => [environmentId, { threadId, profile }]),
  );
  for (const entry of feeds) {
    if (
      entry.remembered !== undefined &&
      (entry.feed.kind === "failed" ||
        (entry.feed.kind === "unavailable" && entry.feed.reason === "no-permission"))
    ) {
      remembered.set(entry.environmentId, entry.remembered);
    }
  }
  const priorIds = previous?.threadIds;
  const threadIds =
    priorIds !== undefined &&
    priorIds.size === remembered.size &&
    [...remembered].every(([id, home]) => priorIds.get(id) === home.threadId)
      ? priorIds
      : new Map([...remembered].map(([id, home]) => [id, home.threadId]));
  const { home: defaultHome } = chooseCoordinatorHome(feeds, previous?.threadIds ?? new Map());
  return { defaultHome, homes, threadIds, remembered };
}).pipe(Atom.keepAlive, Atom.withLabel("coordinator:homes"));

export const coordinatorHomesAtom = Atom.make((get) => get(homeAtom).homes);
export const coordinatorThreadIdsAtom = Atom.make((get) => get(homeAtom).threadIds);

export function useCoordinatorHomes(): ReadonlyArray<SidebarHome> {
  return useAtomValue(homeAtom, (state) => state.homes);
}

export function useCoordinatorThreadIds(): ReadonlyMap<EnvironmentId, ThreadId> {
  return useAtomValue(homeAtom, (state) => state.threadIds);
}

export function useCoordinatorHome(environmentId?: EnvironmentId): CoordinatorHome | null {
  const home = useAtomValue(homeAtom, ({ defaultHome, homes }) =>
    environmentId === undefined
      ? defaultHome
      : (homes.find((entry) => entry.environmentId === environmentId) ?? null),
  );
  return home === null || "coordinatorThreadId" in home
    ? home
    : { environmentId: home.environmentId, coordinatorThreadId: home.threadId, feed: home.feed };
}

export function useCoordinatorNow(environmentId: EnvironmentId): Date {
  const [clientMs, setClientMs] = useState(() => Date.now());
  // The server offset is applied at render so a new environment never reads the previous one's clock.
  const now = serverNow(environmentId, clientMs);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a wall-clock interval that pauses while the document is hidden
  useEffect(() => {
    const tick = () => setClientMs(Date.now());
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = () => {
      if (timer !== undefined) return;
      tick();
      timer = setInterval(tick, NOW_TICK_MS);
    };
    const stop = () => {
      if (timer === undefined) return;
      clearInterval(timer);
      timer = undefined;
    };
    const onVisibilityChange = () => (document.hidden ? stop() : start());

    if (!document.hidden) timer = setInterval(tick, NOW_TICK_MS);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      stop();
    };
  }, []);

  return now;
}
