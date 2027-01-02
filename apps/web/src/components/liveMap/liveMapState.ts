import { deadlineStore } from "@t3tools/client-runtime/clock";
import { presentConnectionState } from "@t3tools/client-runtime/connection";
import {
  parseScopedThreadKey,
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { isAuthorizationFailure } from "@t3tools/client-runtime/rpc";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { type LiveMapHelpers, liveHelpers } from "@t3tools/client-runtime/state/live-map/helper";
import type {
  LiveMapChief,
  LiveMapCoordinator,
  LiveMapServer,
  LiveMapState,
} from "@t3tools/client-runtime/state/live-map/state";
import { isUnfinishedChat } from "@t3tools/client-runtime/state/live-map/waiting";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { ThreadAsk } from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import { splitThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import { effectiveSnoozed, threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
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
import { environmentThreadShells } from "../../state/threads";
import { useUiStateStore } from "../../uiStateStore";
import { chiefStateAtom } from "../chief/useChief";
import { classifyCoordinatorFailure } from "../coordinator/coordinatorView.logic";
import { coordinatorHomesAtom, coordinatorThreadIdsAtom } from "../coordinator/useCoordinator";
import { resolveThreadLastVisitedAt } from "../Sidebar.logic";
import { watcherLabel } from "../sidebar/rowLabels.logic";
import { resolveAsks } from "../sidebar/profiles/threadAsks.logic";
import {
  coordinatorRows,
  questionsWithChiefAtom,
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
  readonly snoozed: number;
  readonly hiddenByTags: number;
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
      machine: resolveEnvironmentMachineKind(config),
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

const doneAtom = Atom.make((get): ReadonlySet<string> => {
  const live = get(serversAtom)
    .filter((server) => server.contact === "live")
    .map((server) => server.environmentId);
  const liveIds = new Set(live);
  const decisions = get(dispatchDecisionThreadKeysAtom(environmentIdsKey(live)));
  const asks = get(asksAtom);
  const visits = get(lastVisitsAtom);
  const now = new Date().toISOString();
  const next = new Set<string>();
  for (const chat of get(chatsAtom)) {
    if (!liveIds.has(chat.environmentId)) continue;
    // A failure the person has read counts as settled in the sidebar, but it is not done.
    if (chat.latestRun === null || chat.latestRun.status === "failed") continue;
    const key = keyOf(chat);
    const lastVisitedAt = resolveThreadLastVisitedAt(chat.lastVisitedAt, visits[key]);
    const wokeAt = threadWokeAt(chat, { now });
    const woke = wokeAt !== null && !(Date.parse(lastVisitedAt ?? "") >= Date.parse(wokeAt));
    if (
      !woke &&
      watcherLabel(chat) === null &&
      !isUnfinishedChat({
        chat: { ...chat, lastVisitedAt },
        contact: "live",
        asks: asks.has(key) || decisions.has(key),
      })
    ) {
      next.add(key);
    }
  }
  const previous = Option.getOrNull(get.self<ReadonlySet<string>>());
  return previous !== null && sameSet(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-live-map-done"));

const delegatedHelpersAtom = Atom.make((get) => {
  const byOwner = new Map<string, Array<EnvironmentThreadShell>>();
  for (const key of get(environmentThreadShells.delegatedUnderParentAtom)) {
    const ref = parseScopedThreadKey(key);
    const shell = ref === null ? null : get(environmentThreadShells.quietThreadShellAtom(ref));
    if (!shell?.delegatedFrom) continue;
    const { environmentId, threadId } = shell.delegatedFrom;
    const owner = scopedThreadKey(scopeThreadRef(environmentId, threadId));
    byOwner.set(owner, [...(byOwner.get(owner) ?? []), shell]);
  }
  return byOwner;
}).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("web-live-map-delegated-helpers"));

const helpersAtom = Atom.make((get): ReadonlyMap<string, LiveMapHelpers> => {
  const liveIds = new Set(
    get(serversAtom).flatMap((server) => (server.contact === "live" ? [server.environmentId] : [])),
  );
  const delegated = get(delegatedHelpersAtom);
  const next = new Map<string, LiveMapHelpers>();
  for (const chat of get(chatsAtom)) {
    const { environmentId } = chat;
    if (!liveIds.has(environmentId)) continue;
    const own = get(
      environmentThreadShells.descendantSubagentsAtom(scopeThreadRef(environmentId, chat.id)),
    );
    const key = keyOf(chat);
    const helpers = liveHelpers(chat, [
      ...own.map((shell) => ({ environmentId, shell })),
      ...(delegated.get(key) ?? []).flatMap((shell) =>
        liveIds.has(shell.environmentId)
          ? [{ environmentId: shell.environmentId, shell: shell.source }]
          : [],
      ),
    ]);
    if (helpers !== null) next.set(key, helpers);
  }
  return next;
}).pipe(Atom.withEquality(Equal.equals), Atom.withLabel("web-live-map-helpers"));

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
  done: get(doneAtom),
  helpers: get(helpersAtom),
})).pipe(Atom.withEquality(shallow), Atom.withLabel("web-live-map-state"));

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
  return {
    loading:
      !get(environmentCatalog.catalogValueAtom).isReady ||
      (!servers.some((server) => server.hasList) &&
        servers.some((server) => server.contact !== "offline")),
    snoozed: get(snoozedKeysAtom).size,
    hiddenByTags: get(hiddenByTagsAtom),
    servers: get(footerServersAtom),
  };
}).pipe(Atom.withEquality(shallow), Atom.withLabel("web-live-map-footer"));
