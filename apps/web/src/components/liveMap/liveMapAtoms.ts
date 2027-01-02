import { deadlineStore, toServerClock } from "@t3tools/client-runtime/clock";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  besideKey,
  buildMap,
  type LiveMap,
  type MapColumn,
  reuseMap,
  visibleMap,
} from "@t3tools/client-runtime/state/live-map";
import {
  HELPER_STATES,
  helperState,
  type HelperState,
  unnamedHelpersId,
} from "@t3tools/client-runtime/state/live-map/helper";
import { countMap, MAP_SOURCES } from "@t3tools/client-runtime/state/live-map/kinds";
import {
  DRIVER_SILENT_AFTER_MS,
  driverHeardAt,
} from "@t3tools/client-runtime/state/live-map/silence";
import { isUnfinishedChat, waitsOnChats } from "@t3tools/client-runtime/state/live-map/waiting";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { shallow } from "zustand/shallow";

import {
  dispatchDecisionThreadKeysAtom,
  environmentIdsKey,
} from "../../pluginCards/live/liveAtoms";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { environmentThreadShells } from "../../state/threads";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import {
  askKindsAtom,
  lastVisitsAtom,
  liveMapStateAtom,
  type MapFooterServer,
  mapFooterAtom,
  recordsAtom,
} from "./liveMapState";
import { mapView } from "./mapView";

const steadyList = <A>(atom: Atom.Atom<ReadonlyArray<A>>) =>
  Atom.withEquality(atom, (left: ReadonlyArray<A>, right: ReadonlyArray<A>) =>
    shallow(left, right),
  );

const liveMapAtom = Atom.make((get) =>
  reuseMap(Option.getOrNull(get.self<LiveMap>()), buildMap(get(liveMapStateAtom), MAP_SOURCES)),
).pipe(Atom.withLabel("web-live-map"));

const mapCountsAtom = Atom.make((get) => countMap(get(liveMapAtom))).pipe(
  Atom.withEquality(Equal.equals),
);

export const mapTotalsAtom = Atom.make((get) => {
  const { chats, helpers, done } = get(mapCountsAtom);
  return { chats, helpers, done };
}).pipe(Atom.withEquality(shallow));

export interface MapMachine {
  readonly id: string;
  readonly label: string;
  readonly machine: EnvironmentMachineKind;
  readonly chats: number;
  readonly helpers: number;
  /** This client has no connection to it: a coordinator reports its chats. */
  readonly reported: boolean;
  readonly notes: ReadonlyArray<MapFooterServer>;
}

/** This machine first, then the connected ones, then those a coordinator reports from. */
export const mapMachinesAtom = Atom.make((get): ReadonlyArray<MapMachine> => {
  const { servers, coordinators } = get(liveMapStateAtom);
  const { machines: counts } = get(mapCountsAtom);
  const notes = get(mapFooterAtom).servers;
  const here = get(primaryEnvironmentIdAtom);
  const countsOf = (id: string) => counts.get(id) ?? { chats: 0, helpers: 0 };
  const connected = servers.map(({ environmentId, label, machine }): MapMachine => ({
    id: environmentId,
    label,
    machine,
    ...countsOf(environmentId),
    reported: false,
    notes: notes.filter((note) => note.environmentId === environmentId),
  }));
  const known = new Set<string>(servers.map(({ environmentId }) => environmentId));
  const reported = new Map<string, MapMachine>();
  for (const { environmentId, environmentLabel } of coordinators.flatMap(
    ({ remoteThreads }) => remoteThreads,
  )) {
    if (known.has(environmentId) || !counts.has(environmentId)) continue;
    reported.set(environmentId, {
      id: environmentId,
      label: environmentLabel,
      machine: "server",
      ...countsOf(environmentId),
      reported: true,
      notes: [],
    });
  }
  return [
    ...connected.filter(({ id }) => id === here),
    ...connected.filter(({ id }) => id !== here),
    ...reported.values(),
  ];
}).pipe(Atom.withEquality(Equal.equals));

export const mapMachineAtom = Atom.family((id: string) =>
  Atom.make((get) => get(mapMachinesAtom).find((machine) => machine.id === id) ?? null),
);

export const severalMachinesAtom = Atom.make((get) => get(mapMachinesAtom).length > 1);

export const pressedMachineAtom = Atom.make<string | null>(null);
export const pointedMachineAtom = Atom.make<string | null>(null);

const pickedMachineAtom = Atom.make((get) => {
  const picked = get(pointedMachineAtom) ?? get(pressedMachineAtom);
  return get(mapMachinesAtom).some(({ id }) => id === picked) ? picked : null;
});

/** Whether another machine is picked, so that what runs on this one steps back. */
export const mapAwayAtom = Atom.family((machine: string) =>
  Atom.make((get) => {
    const picked = get(pickedMachineAtom);
    return picked !== null && picked !== machine;
  }),
);

export const mapFilterAtom = Atom.make({
  needsYou: false,
  query: "",
  /** A phone has no lines to fade, so it lists only what runs on the picked machine. */
  phone: false,
});

const visibleMapAtom = Atom.make((get) => {
  const { phone, ...filter } = get(mapFilterAtom);
  return reuseMap(
    Option.getOrNull(get.self<LiveMap>()),
    visibleMap(get(liveMapAtom), { ...filter, machine: phone ? get(pickedMachineAtom) : null }),
  );
}).pipe(Atom.withLabel("web-live-map-visible"));

const unfoldAllAtom = Atom.make((get) => {
  const { needsYou, query } = get(mapFilterAtom);
  return needsYou || query.trim() !== "";
});

export const liveMapView = mapView(visibleMapAtom, unfoldAllAtom, pickedMachineAtom);

const FOLD_HELPERS_OVER = 20;
const HELPERS_SHOWN = 4;

const helpersCrowdedAtom = Atom.make((get) => get(mapTotalsAtom).helpers > FOLD_HELPERS_OVER);

export interface MapHelperGroup {
  readonly shown: ReadonlyArray<string>;
  /** Those not shown, by what their row says of them. */
  readonly more: number;
  readonly done: number;
  /** One row stands for every helper of the chat. */
  readonly folded: null | {
    readonly count: number;
    readonly failed: number;
    readonly stopped: number;
    readonly helpers: ReadonlyArray<string>;
  };
  /** Opened by hand, so it can be closed again. */
  readonly opened: boolean;
}

/** What stands beside a chat or a coordinator, keyed by its node id. */
export const mapHelperGroupAtom = Atom.family((ownerId: string) =>
  Atom.make((get): MapHelperGroup => {
    const key = besideKey(ownerId);
    const map = get(visibleMapAtom);
    const all = (map.children.get(key) ?? []).map((id) => {
      const ref = parseScopedThreadKey(id.slice("helper:".length));
      const shell =
        id === unnamedHelpersId(ownerId) || ref === null
          ? null
          : get(environmentThreadShells.quietThreadShellAtom(ref));
      const state: HelperState = shell === null ? "queued" : helperState(shell.source);
      return { id, state, count: map.nodes.get(id)?.count ?? 1 };
    });
    all.sort(
      (left, right) => HELPER_STATES.indexOf(left.state) - HELPER_STATES.indexOf(right.state),
    );
    const going = all.filter(({ state }) => state !== "done");
    const sum = (rows: typeof all) => rows.reduce((total, { count }) => total + count, 0);
    const ids = (rows: typeof all) => rows.map(({ id }) => id);
    const count = sum(going);
    const searching = get(unfoldAllAtom);
    const done = all.length - going.length;
    const crowded = get(helpersCrowdedAtom) && going.length > 1;
    const long = going.length > HELPERS_SHOWN + 1;
    if (searching || (get(liveMapView.opened(key)) && (crowded || long || done > 0))) {
      return { shown: ids(all), more: 0, done: 0, folded: null, opened: !searching };
    }
    if (crowded) {
      const inState = (state: HelperState) => sum(going.filter((row) => row.state === state));
      return {
        shown: [],
        more: 0,
        done: 0,
        folded: {
          count,
          failed: inState("failed"),
          stopped: inState("stopped"),
          helpers: ids(going),
        },
        opened: false,
      };
    }
    const shown = long ? going.slice(0, HELPERS_SHOWN) : going;
    return { shown: ids(shown), more: count - sum(shown), done, folded: null, opened: false };
  }).pipe(Atom.withEquality(Equal.equals)),
);

/** The drawn rows of a column that have helpers, from the top down. */
export const mapHelperOwnersAtom = Atom.family((column: MapColumn) =>
  steadyList(
    Atom.make((get) => {
      const { children } = get(visibleMapAtom);
      const under = (key: string): ReadonlyArray<string> =>
        get(liveMapView.shown(key)).shown.flatMap((id) => [
          ...(children.has(besideKey(id)) ? [id] : []),
          ...under(id),
        ]);
      return under(column);
    }),
  ),
);

/** The helpers not done yet of a chat, by its `scopedThreadKey`. */
export const mapHelperCountAtom = Atom.family((threadKey: string) =>
  Atom.make((get) => {
    const helpers = get(liveMapStateAtom).helpers.get(threadKey);
    return helpers === undefined
      ? 0
      : helpers.unnamed + helpers.named.filter(({ done }) => !done).length;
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

/** The dotted lines drawn from a card, so that its count and the lines cannot differ. */
export const mapFollowsAtom = Atom.family((id: string) =>
  steadyList(
    Atom.make((get) =>
      get(visibleMapAtom).links.filter((link) => link.from === id && link.to.startsWith("chat:")),
    ),
  ),
);

export const mapLinksToAtom = Atom.family((id: string) =>
  steadyList(Atom.make((get) => get(visibleMapAtom).links.filter((link) => link.to === id))),
);

export const mapNodeWordsAtom = Atom.family((id: string) =>
  Atom.make((get) => get(liveMapAtom).nodes.get(id)?.words ?? ""),
);

/** A server's time as this device's clock reads it, for a timer to count from. */
export const onClientClock = (environmentId: EnvironmentId, at: string) =>
  Date.parse(at) - toServerClock(environmentId, 0);
