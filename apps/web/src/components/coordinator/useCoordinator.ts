// @effect-diagnostics globalDate:off globalTimers:off - A wall-clock tick for relative times in the panel.
import { useAtom, useAtomValue } from "@effect/atom-react";
import { environmentConnectionAtom } from "@t3tools/client-runtime/state/runtime";
import { isAuthorizationFailure } from "@t3tools/client-runtime/rpc";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect, useMemo, useState } from "react";

import { connectionAtomRuntime } from "../../connection/runtime";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { coordinatorSnapshotAtomFamily } from "../../rpc/coordinator";
import { environmentSummaries } from "../../state/presentation";
import { formatEnvironmentQueryError } from "../../state/query";
import {
  chooseCoordinatorHome,
  classifyCoordinatorFailure,
  serverNow,
  type CoordinatorFeed,
  type CoordinatorHome,
} from "./coordinatorView.logic";

export type { CoordinatorFeed, CoordinatorHome } from "./coordinatorView.logic";

export type CoordinatorTab = "threads" | "calls" | "rules" | "grant";

const NOW_TICK_MS = 30_000;

const idleFeedAtom = Atom.make<CoordinatorFeed>({ kind: "loading" });

const feedAtomFamily = Atom.family((environmentId: EnvironmentId) => {
  const snapshotAtom = coordinatorSnapshotAtomFamily({ environmentId, input: {} });
  const connectionAtom = environmentConnectionAtom(connectionAtomRuntime, environmentId);
  const retry = () => appAtomRegistry.refresh(snapshotAtom);

  return Atom.make((get): CoordinatorFeed => {
    const result = get(snapshotAtom);
    const connection = AsyncResult.getOrElse(get(connectionAtom), () => null);
    const connected = connection !== null && connection[0].phase === "connected";

    if (result._tag === "Success") {
      return {
        kind: connected ? "live" : "lost",
        snapshot: result.value,
        receivedAt: new Date(result.timestamp),
      };
    }
    if (result._tag === "Failure") {
      if (isAuthorizationFailure(result.cause)) {
        return { kind: "unavailable", reason: "no-permission" };
      }
      const classified = classifyCoordinatorFailure(result.cause);
      if (classified !== "failed") return { kind: "unavailable", reason: classified };
      const previous = Option.getOrNull(result.previousSuccess);
      if (previous !== null) {
        return {
          kind: "lost",
          snapshot: previous.value,
          receivedAt: new Date(previous.timestamp),
        };
      }
      return { kind: "failed", detail: formatEnvironmentQueryError(result.cause), retry };
    }
    return { kind: "loading" };
  });
});

export function useCoordinatorFeed(environmentId: EnvironmentId | null): CoordinatorFeed {
  return useAtomValue(environmentId === null ? idleFeedAtom : feedAtomFamily(environmentId));
}

/**
 * Lives for the session so the remembered coordinator thread outlives a feed that is loading again.
 * A remembered environment stays in the list after its socket drops, so its feed can show as lost.
 */
const homeAtom = Atom.make((get) => {
  const previous = Option.getOrNull(get.self<ReturnType<typeof chooseCoordinatorHome>>());
  const remembered = previous?.remembered ?? new Map();
  const connected = new Set(get(environmentSummaries.connectedEnvironmentIdsAtom));
  const feeds = get(environmentSummaries.environmentIdsAtom)
    .filter((environmentId) => connected.has(environmentId) || remembered.has(environmentId))
    .map((environmentId) => ({ environmentId, feed: get(feedAtomFamily(environmentId)) }));
  return chooseCoordinatorHome(feeds, remembered);
}).pipe(Atom.keepAlive, Atom.withLabel("coordinator:home"));

export function useCoordinatorHome(): CoordinatorHome | null {
  return useAtomValue(homeAtom, (chosen) => chosen.home);
}

export function useCoordinatorNow(environmentId: EnvironmentId): Date {
  const [clientMs, setClientMs] = useState(() => Date.now());
  // The server offset is applied at render so a new environment never reads the previous one's clock.
  const now = useMemo(() => serverNow(environmentId, clientMs), [environmentId, clientMs]);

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
  }, [environmentId]);

  return now;
}

const panelTabAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make<CoordinatorTab>("threads").pipe(
    Atom.keepAlive,
    Atom.withLabel(`coordinator:panel-tab:${environmentId}`),
  ),
);

export function useCoordinatorPanelTab(
  environmentId: EnvironmentId,
): readonly [CoordinatorTab, (tab: CoordinatorTab) => void] {
  const [tab, setTab] = useAtom(panelTabAtomFamily(environmentId));
  return [tab, setTab];
}
