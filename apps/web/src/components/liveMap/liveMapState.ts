import { deadlineStore } from "@t3tools/client-runtime/clock";
import { presentConnectionState } from "@t3tools/client-runtime/connection";
import {
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { isAuthorizationFailure } from "@t3tools/client-runtime/rpc";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type {
  LiveMapChief,
  LiveMapCoordinator,
  LiveMapServer,
  LiveMapState,
} from "@t3tools/client-runtime/state/live-map/state";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ThreadAsk } from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import { splitThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import { threadOwnership } from "@t3tools/client-runtime/state/threads";
import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { shallow } from "zustand/shallow";

import { environmentCatalog } from "../../connection/catalog";
import {
  dispatchDecisionThreadKeysAtom,
  environmentIdsKey,
} from "../../pluginCards/live/liveAtoms";
import { chiefSnapshotAtomFamily } from "../../rpc/chief";
import { coordinatorSnapshotAtomFamily } from "../../rpc/coordinator";
import { environmentPresentations } from "../../state/presentation";
import { environmentProjects } from "../../state/projects";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells, olderSettledThreads } from "../../state/threads";
import { useUiStateStore } from "../../uiStateStore";
import { chiefStateAtom } from "../chief/useChief";
import { classifyCoordinatorFailure } from "../coordinator/coordinatorView.logic";
import { coordinatorHomesAtom, coordinatorThreadIdsAtom } from "../coordinator/useCoordinator";
import { resolveAsks } from "../sidebar/profiles/threadAsks.logic";
import {
  coordinatorRows,
  questionsWithChiefAtom,
  settledGroup,
} from "../sidebar/profiles/useWorkspaceArrangement";
import { sidebarProfilesAtom } from "../sidebar/profiles/useSidebarProfiles";

type Threads = ReadonlyArray<EnvironmentThreadShell>;

export interface MapFooterServer {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** Epoch milliseconds, only for "offline". */
  readonly since: number | null;
  readonly note:
    | "offline"
    | "reconnecting"
    | "loading"
    | "needs-update"
    | "coordinator-not-loaded"
    | "chief-not-loaded";
}

export interface MapFooter {
  /** No server has sent a list yet and one still may. */
  readonly loading: boolean;
  /** Chat cards: Chief's and coordinators' own chats are not counted. */
  readonly open: number;
  readonly snoozed: number;
  readonly hiddenByTags: number;
  readonly finishedToday: Threads;
  /** A server left out older settled chats, so there may be more from today. */
  readonly finishedTodayMore: boolean;
  /** One entry per thing to say; a server can have several. */
  readonly servers: ReadonlyArray<MapFooterServer>;
}

interface Server extends LiveMapServer {
  readonly hasList: boolean;
  readonly hasConfig: boolean;
}

const OFFLINE_AFTER_MS = 60_000;

const keyOf = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

const isSettled = (thread: EnvironmentThreadShell) => thread.settledOverride === "settled";

const sameSet = (left: ReadonlySet<string>, right: ReadonlySet<string>) =>
  left.size === right.size && [...left].every((member) => right.has(member));

const environmentIdsAtom = Atom.make((get) => [
  ...enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom)),
]).pipe(Atom.withEquality(shallow), Atom.withLabel("web-live-map-environments"));

const CHIEF_UNKNOWN = `Unknown request tag: ${WS_METHODS.chiefSubscribe}`;

// A server that has no such feature has answered: it has none.
const answered = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
  result._tag === "Success" ||
  (result._tag === "Failure" &&
    !isAuthorizationFailure(result.cause) &&
    (classifyCoordinatorFailure(result.cause) !== "failed" ||
      String(Cause.squash(result.cause)).includes(CHIEF_UNKNOWN)));

const serverAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): Server => {
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    const state = Option.getOrNull(
      AsyncResult.value(get(environmentCatalog.stateAtom(environmentId))),
    );
    const phase = state === null ? "connecting" : presentConnectionState(state).phase;
    const status = get(environmentShell.statusAtom(environmentId));
    let contact: Server["contact"] =
      phase === "connected"
        ? status === "live"
          ? "live"
          : "connecting"
        : phase === "available" || phase === "connecting" || phase === "reconnecting"
          ? "connecting"
          : "offline";
    let since: number | null = null;
    const lostAt = state?.lostAt ?? null;
    // Not reached since the page loaded: there is no time to count a minute from.
    if (phase === "reconnecting" && lostAt === null) contact = "offline";
    if (contact !== "live" && lostAt !== null) {
      const overdue = deadlineStore(lostAt + OFFLINE_AFTER_MS);
      // A client that keeps retrying never reports offline, so the minute decides.
      if (overdue.getSnapshot()) {
        contact = "offline";
        since = lostAt;
      } else {
        get.addFinalizer(overdue.subscribe(() => get.refreshSelf()));
      }
    }
    const config = presentation?.serverConfig ?? null;
    const machine =
      config?.environment.host?.machineLabel ?? presentation?.entry.target.label ?? "";
    const login = config?.host?.login;
    return {
      environmentId,
      label: login ? `${machine} · ${login}` : machine,
      contact,
      since,
      sendsFollowers: config?.environment.capabilities.threadFollowers === true,
      chiefAnswered: answered(get(chiefSnapshotAtomFamily({ environmentId, input: {} }))),
      coordinatorsAnswered: answered(
        get(coordinatorSnapshotAtomFamily({ environmentId, input: {} })),
      ),
      hasList: get(environmentShell.hasSnapshotAtom(environmentId)),
      hasConfig: config !== null,
    };
  }).pipe(Atom.withEquality(shallow), Atom.withLabel(`web-live-map-server:${environmentId}`)),
);

const serversAtom = Atom.make((get) =>
  get(environmentIdsAtom).map((environmentId) => get(serverAtom(environmentId))),
).pipe(Atom.withEquality(shallow), Atom.withLabel("web-live-map-servers"));

const listedAtom = Atom.make((get): Threads => {
  const enabled = new Set(get(environmentIdsAtom));
  const { visibleThreads, coordinatedThreads } = splitThreadListThreads(
    get(environmentThreadShells.quietThreadShellsAtom).filter((thread) =>
      enabled.has(thread.environmentId),
    ),
    { delegatedUnderParent: get(environmentThreadShells.delegatedUnderParentAtom) },
  );
  return [...visibleThreads, ...coordinatedThreads];
}).pipe(Atom.withEquality(shallow), Atom.withLabel("web-live-map-listed"));

const snoozedKeysAtom = Atom.make((get): ReadonlySet<string> => {
  const threads = get(listedAtom);
  for (;;) {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const snoozed = new Set<string>();
    let nextWakeAt: number | null = null;
    for (const thread of threads) {
      const wakeAt = Date.parse(thread.snoozedUntil ?? "");
      if (wakeAt > nowMs && (nextWakeAt === null || wakeAt < nextWakeAt)) nextWakeAt = wakeAt;
      if (!isSettled(thread) && effectiveSnoozed(thread, { now })) snoozed.add(keyOf(thread));
    }
    if (nextWakeAt !== null) {
      const deadline = deadlineStore(nextWakeAt);
      // Passed while counting: such a store never notifies, so count again.
      if (deadline.getSnapshot()) continue;
      get.addFinalizer(deadline.subscribe(() => get.refreshSelf()));
    }
    const previous = Option.getOrNull(get.self<ReadonlySet<string>>());
    return previous !== null && sameSet(previous, snoozed) ? previous : snoozed;
  }
}).pipe(Atom.withLabel("web-live-map-snoozed"));

const chatsAtom = Atom.make((get): Threads => {
  const snoozed = get(snoozedKeysAtom);
  return get(listedAtom).filter((thread) => !isSettled(thread) && !snoozed.has(keyOf(thread)));
}).pipe(Atom.withEquality(shallow), Atom.withLabel("web-live-map-chats"));

const chiefAtom = Atom.make((get): LiveMapChief | null => {
  const { chief } = get(chiefStateAtom);
  return chief === null
    ? null
    : {
        environmentId: chief.environmentId,
        threadId: chief.threadId,
        on: chief.profile.on,
      };
}).pipe(Atom.withEquality(shallow), Atom.withLabel("web-live-map-chief"));

const NO_REMOTE_THREADS: LiveMapCoordinator["remoteThreads"] = [];

const sameCoordinators = (
  left: ReadonlyArray<LiveMapCoordinator>,
  right: ReadonlyArray<LiveMapCoordinator>,
) => left.length === right.length && left.every((entry, index) => shallow(entry, right[index]));

const coordinatorsAtom = Atom.make((get): ReadonlyArray<LiveMapCoordinator> => {
  const enabled = new Set(get(environmentIdsAtom));
  return get(coordinatorHomesAtom).flatMap(({ environmentId, threadId, profile, feed }) => {
    if (!enabled.has(environmentId)) return [];
    const snapshot = feed.kind === "live" || feed.kind === "lost" ? feed.snapshot : null;
    const remoteThreads = snapshot?.remoteThreads ?? NO_REMOTE_THREADS;
    return [
      {
        environmentId,
        threadId,
        name: profile?.name ?? "",
        remoteThreads,
        remoteThreadTotal: snapshot?.remoteThreadTotal ?? remoteThreads.length,
        feedReadable: snapshot !== null,
      },
    ];
  });
}).pipe(Atom.withEquality(sameCoordinators), Atom.withLabel("web-live-map-coordinators"));

export const recordsAtom = Atom.make((get) =>
  coordinatorRows(
    get(coordinatorHomesAtom),
    Option.getOrNull(get.self<ReturnType<typeof coordinatorRows>>()),
  ),
);

export const lastVisitsAtom = Atom.make((get) => {
  get.addFinalizer(
    useUiStateStore.subscribe((state) => get.setSelf(state.threadLastVisitedAtById)),
  );
  return useUiStateStore.getState().threadLastVisitedAtById;
});

export const askKindsAtom = Atom.make((get): ReadonlyMap<string, ThreadAsk["kind"]> => {
  const live = get(serversAtom)
    .filter((server) => server.contact === "live")
    .map((server) => server.environmentId);
  const liveIds = new Set(live);
  const listed = get(chatsAtom).filter((thread) => liveIds.has(thread.environmentId));
  const chief = get(chiefStateAtom).chief;
  const askOf = resolveAsks({
    threads: get(environmentThreadShells.quietThreadShellsAtom),
    listed,
    coordinatorThreadIds: get(coordinatorThreadIdsAtom),
    decisionThreadKeys: get(dispatchDecisionThreadKeysAtom(environmentIdsKey(live))),
    records: get(recordsAtom).records,
    chiefOn: chief?.profile.on === true && chief.connected,
    questionsWithChief: get(questionsWithChiefAtom),
    lastVisitedAtById: get(lastVisitsAtom),
  });
  return new Map(
    listed.flatMap((thread) => {
      const ask = askOf(thread);
      return ask === null ? [] : [[keyOf(thread), ask.kind] as const];
    }),
  );
}).pipe(Atom.withLabel("web-live-map-ask-kinds"));

const asksAtom = Atom.make((get): ReadonlySet<string> => {
  const next = new Set(get(askKindsAtom).keys());
  const previous = Option.getOrNull(get.self<ReadonlySet<string>>());
  return previous !== null && sameSet(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-live-map-asks"));

const projectsAtom = Atom.make((get): ReadonlyMap<string, string> => {
  const next = new Map(
    get(environmentProjects.projectsAtom).map((project) => [
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
      project.title,
    ]),
  );
  const previous = Option.getOrNull(get.self<ReadonlyMap<string, string>>());
  return previous !== null &&
    previous.size === next.size &&
    [...next].every(([key, title]) => previous.get(key) === title)
    ? previous
    : next;
}).pipe(Atom.withLabel("web-live-map-projects"));

const workspaceNamesAtom = Atom.make((get): ReadonlyMap<EnvironmentId, string> => {
  const names = new Map<EnvironmentId, string>();
  for (const { coordinatorEnvironmentId: id, name } of get(sidebarProfilesAtom)) {
    // The first workspace of a coordinator names its card.
    if (id != null && !names.has(id)) names.set(id, name);
  }
  return names;
}).pipe(Atom.withLabel("web-live-map-workspace-names"));

export const liveMapStateAtom = Atom.make((get): LiveMapState => ({
  chats: get(chatsAtom),
  coordinators: get(coordinatorsAtom),
  chief: get(chiefAtom),
  servers: get(serversAtom),
  projects: get(projectsAtom),
  workspaceNames: get(workspaceNamesAtom),
  asks: get(asksAtom),
})).pipe(Atom.withEquality(shallow), Atom.withLabel("web-live-map-state"));

const openCountAtom = Atom.make((get) => {
  const chief = get(chiefAtom);
  const chats = get(chatsAtom);
  const notCards = new Set<string>();
  const add = (environmentId: EnvironmentId, threadId: EnvironmentThreadShell["id"]) =>
    notCards.add(scopedThreadKey(scopeThreadRef(environmentId, threadId)));
  if (chief !== null) add(chief.environmentId, chief.threadId);
  for (const { environmentId, threadId } of get(coordinatorsAtom)) add(environmentId, threadId);
  for (const thread of chats) {
    const { runByThreadId } = threadOwnership(thread);
    if (runByThreadId != null) add(thread.environmentId, runByThreadId);
  }
  return chats.filter((thread) => !notCards.has(keyOf(thread))).length;
});

const hiddenByTagsAtom = Atom.make((get) => {
  const hidden = get(environmentThreadShells.hiddenThreadKeysAtom);
  if (hidden.size === 0) return 0;
  const enabled = new Set(get(environmentIdsAtom));
  const { visibleThreads, coordinatedThreads } = splitThreadListThreads(
    get(environmentThreadShells.threadShellsAtom).filter(
      (thread) => enabled.has(thread.environmentId) && hidden.has(keyOf(thread)),
    ),
    { delegatedUnderParent: get(environmentThreadShells.delegatedUnderParentAtom) },
  );
  return [...visibleThreads, ...coordinatedThreads].filter((thread) => !isSettled(thread)).length;
});

const todayStartAtom = Atom.make((get) => {
  const midnightMs = new Date().setHours(0, 0, 0, 0);
  const tomorrow = deadlineStore(new Date(midnightMs).setHours(24));
  get.addFinalizer(tomorrow.subscribe(() => get.refreshSelf()));
  return midnightMs;
}).pipe(Atom.withLabel("web-live-map-today"));

const finishedTodayAtom = Atom.make((get) => {
  const midnightMs = get(todayStartAtom);
  const settled = get(listedAtom).filter(isSettled);
  const threads = settled.filter((thread) => settledGroup(thread, null, midnightMs) !== "earlier");
  const more = get(environmentIdsAtom).some((environmentId) => {
    const before = get(olderSettledThreads.olderSettledAtom(environmentId))?.before ?? null;
    if (before === null) return false;
    const sent = settled.filter((thread) => thread.environmentId === environmentId);
    return sent.length > 0 && sent.every((thread) => threads.includes(thread));
  });
  return { threads, more };
}).pipe(
  Atom.withEquality(
    (left: { threads: Threads; more: boolean }, right: { threads: Threads; more: boolean }) =>
      left.more === right.more && shallow(left.threads, right.threads),
  ),
);

function footerServers(servers: ReadonlyArray<Server>): ReadonlyArray<MapFooterServer> {
  return servers.flatMap((server) => {
    const entry = (note: MapFooterServer["note"]): MapFooterServer => ({
      environmentId: server.environmentId,
      label: server.label,
      since: note === "offline" ? server.since : null,
      note,
    });
    if (server.contact === "offline") return [entry("offline")];
    if (server.contact === "connecting") {
      return [entry(server.hasList ? "reconnecting" : "loading")];
    }
    return [
      ...(server.hasConfig && !server.sendsFollowers ? [entry("needs-update")] : []),
      ...(server.coordinatorsAnswered ? [] : [entry("coordinator-not-loaded")]),
      ...(server.chiefAnswered ? [] : [entry("chief-not-loaded")]),
    ];
  });
}

const footerServersAtom = Atom.make((get) => footerServers(get(serversAtom))).pipe(
  Atom.withEquality(
    (left: ReadonlyArray<MapFooterServer>, right: ReadonlyArray<MapFooterServer>) =>
      left.length === right.length && left.every((entry, index) => shallow(entry, right[index])),
  ),
);

export const mapFooterAtom = Atom.make((get): MapFooter => {
  const servers = get(serversAtom);
  const finished = get(finishedTodayAtom);
  return {
    loading:
      !get(environmentCatalog.catalogValueAtom).isReady ||
      (!servers.some((server) => server.hasList) &&
        servers.some((server) => server.contact !== "offline")),
    open: get(openCountAtom),
    snoozed: get(snoozedKeysAtom).size,
    hiddenByTags: get(hiddenByTagsAtom),
    finishedToday: finished.threads,
    finishedTodayMore: finished.more,
    servers: get(footerServersAtom),
  };
}).pipe(Atom.withEquality(shallow), Atom.withLabel("web-live-map-footer"));
