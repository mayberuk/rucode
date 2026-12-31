import { deadlineStore, toServerClock } from "@t3tools/client-runtime/clock";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  buildMap,
  type LiveMap,
  reuseMap,
  visibleMap,
} from "@t3tools/client-runtime/state/live-map";
import { countMapChats, MAP_SOURCES } from "@t3tools/client-runtime/state/live-map/kinds";
import {
  DRIVER_SILENT_AFTER_MS,
  driverHeardAt,
} from "@t3tools/client-runtime/state/live-map/silence";
import { isUnfinishedChat, waitsOnChats } from "@t3tools/client-runtime/state/live-map/waiting";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { shallow } from "zustand/shallow";

import {
  dispatchDecisionThreadKeysAtom,
  environmentIdsKey,
} from "../../pluginCards/live/liveAtoms";
import { environmentThreadShells } from "../../state/threads";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { askKindsAtom, lastVisitsAtom, liveMapStateAtom, recordsAtom } from "./liveMapState";
import { mapView } from "./mapView";

const liveMapAtom = Atom.make((get) =>
  reuseMap(Option.getOrNull(get.self<LiveMap>()), buildMap(get(liveMapStateAtom), MAP_SOURCES)),
).pipe(Atom.withLabel("web-live-map"));

export const mapFilterAtom = Atom.make({ needsYou: false, query: "" });

const visibleMapAtom = Atom.make((get) =>
  reuseMap(Option.getOrNull(get.self<LiveMap>()), visibleMap(get(liveMapAtom), get(mapFilterAtom))),
).pipe(Atom.withLabel("web-live-map-visible"));

export const liveMapView = mapView(
  visibleMapAtom,
  Atom.make((get) => {
    const { needsYou, query } = get(mapFilterAtom);
    return needsYou || query.trim() !== "";
  }),
);

export const needsYouCountAtom = Atom.make((get) => {
  let count = 0;
  for (const node of get(liveMapAtom).nodes.values()) if (node.needsYou) count += 1;
  return count;
});

export const serverMissingAtom = Atom.make((get) =>
  get(liveMapStateAtom).servers.some((server) => server.contact !== "live"),
);

export const mapServerAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(liveMapStateAtom).servers.find((server) => server.environmentId === environmentId) ??
      null,
  ),
);

export const mapAskKindAtom = Atom.family((threadKey: string) =>
  Atom.make((get) => get(askKindsAtom).get(threadKey) ?? null),
);

export const mapDecisionAtom = Atom.family((threadKey: string) =>
  Atom.make((get) => {
    const live = get(liveMapStateAtom)
      .servers.filter((server) => server.contact === "live")
      .map((server) => server.environmentId);
    return get(dispatchDecisionThreadKeysAtom(environmentIdsKey(live))).has(threadKey);
  }),
);

export const mapChiefAtom = Atom.make((get) => get(liveMapStateAtom).chief);

export const mapCoordinatorThreadAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(liveMapStateAtom).coordinators.find((entry) => entry.environmentId === environmentId)
        ?.threadId ?? null,
  ),
);

/**
 * When a driver was last heard from, on this device's clock, once that is long enough ago to say so.
 * A primitive, so a card redraws only when it turns silent or is heard again.
 */
export const mapSilentSinceAtom = Atom.family((threadKey: string) =>
  Atom.make((get): number | null => {
    const record = get(recordsAtom).records.get(threadKey);
    const ref = record === undefined ? null : parseScopedThreadKey(threadKey);
    if (record === undefined || ref === null) return null;
    const shell = get(environmentThreadShells.threadShellAtom(ref));
    const heardAt = driverHeardAt(record.lastHeardAt, shell);
    if (heardAt === null) return null;
    const since = onClientClock(ref.environmentId, heardAt);
    const overdue = deadlineStore(since + DRIVER_SILENT_AFTER_MS);
    if (overdue.getSnapshot()) return since;
    get.addFinalizer(overdue.subscribe(() => get.refreshSelf()));
    return null;
  }),
);

/**
 * Whether an ended turn on Chief's or a coordinator's card reads Waiting. A boolean, so the card
 * redraws only when its own words change.
 */
export const mapWaitsAtom = Atom.family((nodeId: string) =>
  Atom.make((get): boolean => {
    const state = get(liveMapStateAtom);
    const live = state.servers
      .filter((server) => server.contact === "live")
      .map((server) => server.environmentId);
    const decisions = get(dispatchDecisionThreadKeysAtom(environmentIdsKey(live)));
    const visits = get(lastVisitsAtom);
    return waitsOnChats(get(liveMapAtom), state, nodeId, (environmentId, threadId) => {
      const contact =
        state.servers.find((server) => server.environmentId === environmentId)?.contact ?? "live";
      if (threadId === null) return isUnfinishedChat({ chat: null, contact, asks: false });
      const ref = scopeThreadRef(environmentId, threadId);
      const key = scopedThreadKey(ref);
      const shell = get(environmentThreadShells.quietThreadShellAtom(ref));
      return isUnfinishedChat({
        chat: shell && {
          ...shell,
          lastVisitedAt: resolveThreadLastVisitedAt(shell.lastVisitedAt, visits[key]),
        },
        contact,
        asks: state.asks.has(key) || decisions.has(key),
      });
    });
  }),
);

/** Read by a header that shows its own status, so that its chats cannot redraw it. */
export const neverWaitsAtom = Atom.make(false);

/** Drivers the coordinator's feed left out of its list. */
export const mapCutAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const entry = get(liveMapStateAtom).coordinators.find(
      (coordinator) => coordinator.environmentId === environmentId,
    );
    return entry ? Math.max(0, entry.remoteThreadTotal - entry.remoteThreads.length) : 0;
  }),
);

export const mapReportAtom = Atom.family((threadKey: string) =>
  Atom.make((get) => {
    for (const coordinator of get(liveMapStateAtom).coordinators) {
      const found = coordinator.remoteThreads.find(
        (thread) =>
          scopedThreadKey(scopeThreadRef(thread.environmentId, thread.threadId)) === threadKey,
      );
      if (found) return found;
    }
    return null;
  }),
);

const steadyList = <A>(atom: Atom.Atom<ReadonlyArray<A>>) =>
  Atom.withEquality(atom, (left: ReadonlyArray<A>, right: ReadonlyArray<A>) =>
    shallow(left, right),
  );

export const mapLinksFromAtom = Atom.family((id: string) =>
  steadyList(Atom.make((get) => get(visibleMapAtom).links.filter((link) => link.from === id))),
);

export const mapLinksToAtom = Atom.family((id: string) =>
  steadyList(Atom.make((get) => get(visibleMapAtom).links.filter((link) => link.to === id))),
);

export const mapNodeWordsAtom = Atom.family((id: string) =>
  Atom.make((get) => get(liveMapAtom).nodes.get(id)?.words ?? ""),
);

const mapChatCountsAtom = Atom.make((get) => countMapChats(get(liveMapAtom)));

export const mapOpenChatCountAtom = Atom.make((get) => get(mapChatCountsAtom).total);

export const mapChildChatCountAtom = Atom.family((id: string) =>
  Atom.make((get) => get(mapChatCountsAtom).byParent.get(id) ?? 0),
);

/** A server's time as this device's clock reads it, for a timer to count from. */
export const onClientClock = (environmentId: EnvironmentId, at: string) =>
  Date.parse(at) - toServerClock(environmentId, 0);
