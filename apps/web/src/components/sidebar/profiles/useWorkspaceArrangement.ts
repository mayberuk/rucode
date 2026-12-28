import { useAtomValue } from "@effect/atom-react";
import { minuteTick } from "@t3tools/client-runtime/clock";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  arrangeWorkspace,
  type WaitingThread,
  type WorkspaceArrangement,
} from "@t3tools/client-runtime/state/sidebar-profiles/arrange";
import {
  resolveThreadAsk,
  withoutQuestions,
} from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import {
  sameRowFacts,
  type SettledGroup,
  settledGroupOf,
} from "@t3tools/client-runtime/state/sidebar-profiles/live-facts";
import {
  profileForEnvironment,
  profileTag,
} from "@t3tools/client-runtime/state/sidebar-profiles/membership";
import { adjacentGroupMembers } from "@t3tools/client-runtime/state/thread-groups";
import {
  partitionThreadList,
  splitThreadListThreads,
} from "@t3tools/client-runtime/state/thread-list";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import {
  AuthOrchestrationOperateScope,
  type ContextMenuItem,
  type CoordinatorThreadRecord,
  type EnvironmentId,
  type LocalApi,
  type SidebarProfile,
  type ThreadId,
} from "@t3tools/contracts";
import { isQuestionDismissedTag, questionDismissedTag } from "@t3tools/shared/questionDismissal";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { shallow } from "zustand/shallow";

import { environmentCatalog } from "../../../connection/catalog";
import { useLocalStorage } from "../../../hooks/useLocalStorage";
import { useServerConfigEnvironmentIds } from "../../../state/entities";
import { environmentPresentations } from "../../../state/presentation";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "../../../state/session";
import { environmentShell } from "../../../state/shell";
import { environmentThreadShells, threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useOrchestrationCommand } from "../../../state/use-orchestration-command";
import { chiefRoutingAtom } from "../../../threadNotifications";
import { useThreadSelectionStore } from "../../../threadSelectionStore";
import { useUiStateStore } from "../../../uiStateStore";
import { isOpenRecord } from "../../coordinator/coordinatorView.logic";
import { coordinatorHomesAtom } from "../../coordinator/useCoordinator";
import {
  resolveSidebarDecisionRowKeys,
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
  type SidebarSection,
  useSnoozeWakeClock,
} from "../../Sidebar.logic";
import { joinMenuGroups } from "../../threadActionMenu.logic";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import { earlierJarvisThreadKeys } from "../jarvisSidebar.logic";
import { watcherLabel } from "../rowLabels.logic";
import type { SidebarRouteReveal } from "../routeReveal";
import { readActiveProfileState } from "./activeProfile";
import { useOpenShelves } from "./openShelves";
import type { ProfileSwitcherItem } from "./ProfileSwitcher";
import { switchTheme } from "./switchTheme";
import { moveThreadToProfile, sidebarProfilesAtom, useSidebarProfiles } from "./useSidebarProfiles";

type ThreadShells = ReadonlyArray<EnvironmentThreadShell>;

interface WorkspaceArrangementInput {
  /** Every loaded thread, before the machine and project filters. */
  readonly allThreads: ThreadShells;
  readonly coordinatorThreadIds: ReadonlyMap<EnvironmentId, ThreadId>;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly decisionThreadKeys: ReadonlySet<string>;
  readonly excludedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly contentRef: RefObject<HTMLElement | null>;
  readonly routeReveal: SidebarRouteReveal;
  /** Set up, on and reachable: the questions Chief holds are asked there, not on these rows. */
  readonly chiefOn: boolean;
  /** Chief's chat, which no workspace lists because it has its own row. */
  readonly chiefThreadKey: string | undefined;
}

type WorkspaceMoveId = `workspace:${string}`;

export interface WorkspaceArrangementState {
  /** Null only while no workspace is set up; nothing below then applies. */
  readonly active: SidebarProfile | null;
  readonly arrangement: WorkspaceArrangement | null;
  readonly switcherItems: ReadonlyArray<ProfileSwitcherItem>;
  readonly switchTo: (profileId: string) => void;
  /** Divides threads into the open workspace's and the others'. */
  readonly split: (threads: ThreadShells) => {
    readonly here: ThreadShells;
    readonly elsewhere: ThreadShells;
  };
  /** Drops the entries, keyed by `scopedThreadKey`, of threads in workspaces that are not open. */
  readonly withoutElsewhere: <V>(byThread: ReadonlyMap<string, V>) => ReadonlyMap<string, V>;
  /** Whether threads of this login can be in the open workspace. */
  readonly showsLogin: (environmentId: EnvironmentId) => boolean;
  /**
   * Whether the Settled count takes in this login's unloaded threads. The server counts them per
   * project, not per workspace, so a login borrowed through a moved thread adds none.
   */
  readonly countsOlderSettled: (environmentId: EnvironmentId) => boolean;
  /** Whether a list without rows is still loading, could not load, or really is empty. */
  readonly listState: ListState;
  readonly retryLoading: () => void;
  /** Whether this is the row the open workspace's saved scroll position was left with. */
  readonly restoresRoute: (routeKey: string | null) => boolean;
  /** The menu, with "Move to workspace" after whatever items it is asked to show. */
  readonly withMoveItems: (
    menu: LocalApi["contextMenu"],
    thread: Pick<EnvironmentThreadShell, "environmentId" | "id">,
  ) => {
    readonly show: <T extends string>(
      items: ReadonlyArray<ContextMenuItem<T>>,
      ...rest: MenuPlacement
    ) => Promise<T | WorkspaceMoveId | null>;
  };
  readonly moveThread: (
    thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "source">,
    moveId: WorkspaceMoveId,
  ) => Promise<boolean>;
  /** The arrangement's rows that pass the project and machine filters, which no count follows. */
  readonly rowsIn: (scopedProjectKeys: ReadonlySet<string> | null) => WorkspaceRows | null;
  /** What the overseeing coordinator last said about the thread. */
  readonly recordOf: (thread: ThreadRef) => CoordinatorThreadRecord | null;
  /** When contact with the login ended; null while its rows are live. */
  readonly lostSince: (environmentId: EnvironmentId) => Date | null;
  /** Machine and login, as in "devbox · biruk". */
  readonly loginLabel: (environmentId: EnvironmentId) => string;
  /** The same, or null where the open workspace has only one login and naming it says nothing. */
  readonly rowLogin: (environmentId: EnvironmentId) => string | null;
  readonly dismissQuestion: (thread: EnvironmentThreadShell) => Promise<void>;
  readonly driversOpen: boolean;
  readonly toggleDrivers: () => void;
  readonly openShelves: ReadonlyArray<string>;
}

type ThreadRef = Pick<EnvironmentThreadShell, "environmentId" | "id">;

type WorkspaceRows = Pick<
  WorkspaceArrangement,
  "waiting" | "quiet" | "inProgress" | "snoozed" | "settled"
>;

type MenuPlacement =
  Parameters<LocalApi["contextMenu"]["show"]> extends readonly [unknown, ...infer Rest]
    ? Rest
    : never;

type ListState = "loading" | "failed" | "ready";

interface LostLogin {
  /** Its threads as they were when contact ended. */
  readonly threads: ThreadShells;
  readonly since: Date;
  /** Never seen connected here, so read from the cache and re-read until it connects. */
  readonly fromCache: boolean;
}

interface LoginContact {
  readonly threads: ThreadShells;
  readonly live: ReadonlySet<EnvironmentId>;
  readonly lost: ReadonlyMap<EnvironmentId, LostLogin>;
}

const NO_THREADS: ThreadShells = [];
const NO_WAITING: ReadonlyArray<WaitingThread> = [];
const NO_GROUPS: Record<SettledGroup, ThreadShells> = {
  today: [],
  "put-away-today": [],
  earlier: [],
};
const MOVE_PREFIX = "workspace:";
export const OPEN_DRIVER_FOLDS_KEY = "t3code:sidebar:driver-folds-open";
const OpenDriverFolds = Schema.Array(Schema.String);
const NO_OPEN_DRIVER_FOLDS: ReadonlyArray<string> = [];

export const isWorkspaceMoveId = (id: string | null): id is WorkspaceMoveId =>
  id?.startsWith(MOVE_PREFIX) === true;

const keyOf = (thread: Pick<EnvironmentThreadShell, "environmentId" | "id">) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

const isWaitingForContact = (phase: EnvironmentConnectionPhase | undefined) =>
  phase === "available" || phase === "connecting";

// A lost login's rows change status with its connection, so its last count needs its last shells.
const contactAtom = Atom.make((get): LoginContact => {
  const previous = Option.getOrNull(get.self<LoginContact>());
  const threads = get(environmentThreadShells.quietThreadShellsAtom);
  const live = new Set<EnvironmentId>();
  const lost = new Map<EnvironmentId, LostLogin>();
  for (const environmentId of enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))) {
    const phase = get(environmentPresentations.connectionPhaseAtom(environmentId));
    if (phase === "connected") {
      live.add(environmentId);
      continue;
    }
    const held = previous?.lost.get(environmentId);
    if (held !== undefined && !held.fromCache) lost.set(environmentId, held);
    else if (previous?.live.has(environmentId)) {
      const connection = get(environmentCatalog.stateAtom(environmentId));
      lost.set(environmentId, {
        threads: previous.threads.filter((thread) => thread.environmentId === environmentId),
        since: AsyncResult.isSuccess(connection) ? new Date(connection.timestamp) : new Date(),
        fromCache: false,
      });
    } else if (held !== undefined || !isWaitingForContact(phase)) {
      const cached = threads.filter((thread) => thread.environmentId === environmentId);
      if (cached.length === 0) continue;
      // The newest change in the cache is never later than when contact was really lost.
      const newest = cached.reduce(
        (latest, thread) => Math.max(latest, Date.parse(thread.updatedAt)),
        0,
      );
      lost.set(environmentId, { threads: cached, since: new Date(newest), fromCache: true });
    }
  }
  return { threads, live, lost };
}).pipe(Atom.withLabel("web-sidebar-login-contact"));

// Each atom below stays empty while no workspace is set up, so nothing they watch draws the sidebar.
const NO_LOST_LOGINS: ReadonlyMap<EnvironmentId, LostLogin> = new Map();
const NO_LIST_STATES: ReadonlyMap<EnvironmentId, ListState> = new Map();
const NO_LOGIN_LABELS: ReadonlyMap<EnvironmentId, string> = new Map();
const NO_COORDINATOR_ROWS = {
  records: new Map<string, CoordinatorThreadRecord>(),
  readableLogins: new Set<EnvironmentId>(),
};

const lostLoginsAtom = Atom.make((get) =>
  get(sidebarProfilesAtom).length === 0 ? NO_LOST_LOGINS : get(contactAtom).lost,
).pipe(Atom.withEquality(shallow), Atom.withLabel("web-sidebar-lost-logins"));

const loginListStatesAtom = Atom.make((get) => {
  if (get(sidebarProfilesAtom).length === 0) return NO_LIST_STATES;
  const states = new Map<EnvironmentId, ListState>();
  for (const [environmentId, entry] of get(environmentCatalog.catalogValueAtom).entries) {
    if (!entry.enabled) continue;
    if (get(environmentShell.hasSnapshotAtom(environmentId))) {
      states.set(environmentId, "ready");
    } else {
      const phase = get(environmentPresentations.connectionPhaseAtom(environmentId));
      const isWaiting = isWaitingForContact(phase) || phase === "connected";
      states.set(environmentId, isWaiting ? "loading" : "failed");
    }
  }
  return states;
}).pipe(Atom.withEquality(shallow), Atom.withLabel("web-sidebar-login-list-states"));

/** Each login as "machine · login". */
const loginLabelsAtom = Atom.make((get) => {
  if (get(sidebarProfilesAtom).length === 0) return NO_LOGIN_LABELS;
  return new Map(
    [...get(environmentPresentations.presentationsAtom)].map(
      ([environmentId, { entry, serverConfig }]) => {
        const machine = serverConfig?.environment.host?.machineLabel ?? entry.target.label;
        const login = serverConfig?.host?.login;
        return [environmentId, login ? `${machine} · ${login}` : machine] as const;
      },
    ),
  );
}).pipe(Atom.withEquality(shallow), Atom.withLabel("web-sidebar-login-labels"));

const NO_LOGINS: ReadonlySet<EnvironmentId> = new Set();

/** Connected logins this client may change threads on. */
const writableLoginsAtom = Atom.make((get): ReadonlySet<EnvironmentId> => {
  if (get(sidebarProfilesAtom).length === 0) return NO_LOGINS;
  return new Set(
    [...enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))].filter(
      (environmentId) =>
        get(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected" &&
        sessionHasScope(
          get(environmentSession.sessionStateAtom(environmentId)),
          AuthOrchestrationOperateScope,
        ),
    ),
  );
}).pipe(Atom.withEquality(shallow), Atom.withLabel("web-sidebar-writable-logins"));

export const coordinatorRowsAtom = Atom.make((get): typeof NO_COORDINATOR_ROWS => {
  if (get(sidebarProfilesAtom).length === 0) return NO_COORDINATOR_ROWS;
  const homes = get(coordinatorHomesAtom);
  const previous = Option.getOrNull(get.self<typeof NO_COORDINATOR_ROWS>());
  const records = new Map<string, CoordinatorThreadRecord>();
  const loading = new Set<EnvironmentId>();
  for (const { environmentId, feed } of homes) {
    if (feed.kind === "loading") loading.add(environmentId);
    if (feed.kind !== "live" && feed.kind !== "lost") continue;
    for (const record of feed.snapshot.threads) {
      records.set(keyOf({ environmentId, id: record.threadId }), record);
    }
  }
  if (previous !== null && loading.size > 0) {
    for (const environmentId of loading) {
      for (const [key, record] of previous.records) {
        if (key === keyOf({ environmentId, id: record.threadId })) records.set(key, record);
      }
    }
  }
  return {
    records,
    readableLogins: new Set(homes.map(({ environmentId }) => environmentId)),
  };
}).pipe(
  Atom.withEquality(
    (left: typeof NO_COORDINATOR_ROWS, right: typeof NO_COORDINATOR_ROWS) =>
      left.readableLogins.size === right.readableLogins.size &&
      [...left.readableLogins].every((id) => right.readableLogins.has(id)) &&
      left.records.size === right.records.size &&
      [...left.records].every(([key, record]) => {
        const other = right.records.get(key);
        return other !== undefined && other.health === record.health && sameRowFacts(record, other);
      }),
  ),
  Atom.withLabel("web-sidebar-coordinator-rows"),
);

/** Apart from the routing, so that only a change to these questions arranges the rows again. */
const questionsWithChiefAtom = Atom.make(
  (get): ReadonlySet<string> =>
    new Set(
      get(chiefRoutingAtom).questions.map(({ environmentId, threadId, key }) =>
        JSON.stringify([environmentId, threadId, key]),
      ),
    ),
).pipe(Atom.withEquality(shallow), Atom.withLabel("web-sidebar-questions-with-chief"));

export function useWorkspaceArrangement(
  input: WorkspaceArrangementInput,
): WorkspaceArrangementState {
  const { allThreads, contentRef, excludedEnvironmentIds, routeReveal } = input;
  const gt = useGT();
  const messages = useMessages();
  const { profiles, active, threadProfiles, continuations, ...sidebar } = useSidebarProfiles();
  const lostLogins = useAtomValue(lostLoginsAtom);
  const listStates = useAtomValue(loginListStatesAtom);
  const serverConfigs = useServerConfigEnvironmentIds();
  const { records, readableLogins } = useAtomValue(coordinatorRowsAtom);
  const questionsWithChief = useAtomValue(questionsWithChiefAtom);
  const lastVisitedAtById = useUiStateStore((store) => store.threadLastVisitedAtById);
  const snoozeClock = useSnoozeWakeClock(profiles.length === 0 ? NO_THREADS : allThreads);
  const loginLabels = useAtomValue(loginLabelsAtom);
  const setTag = useOrchestrationCommand(threadEnvironment.setTag, { reportFailure: false });
  const [openShelves] = useOpenShelves();
  const [unfoldedIds, setUnfoldedIds] = useLocalStorage(
    OPEN_DRIVER_FOLDS_KEY,
    NO_OPEN_DRIVER_FOLDS,
    OpenDriverFolds,
  );
  const retryNow = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const [returning, setReturning] = useState<{
    readonly from: string | null;
    readonly to: string | null;
  } | null>(null);

  const activeId = active?.id ?? null;
  const activeTheme = active?.theme ?? null;
  const { rememberScroll, restoreScroll } = sidebar;
  const shownIdRef = useRef(activeId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the DOM once the opened workspace's rows are laid out; a link or another tab can open it too
  useLayoutEffect(() => {
    const switched = shownIdRef.current !== activeId;
    const hadWorkspace = shownIdRef.current !== null;
    shownIdRef.current = activeId;
    if (!switched) return;
    useThreadSelectionStore.getState().clearSelection();
    // Removing or reordering workspaces opens another one without anyone switching.
    if (hadWorkspace) switchTheme(activeTheme);
    const viewport = viewportOf(contentRef.current);
    if (hadWorkspace && viewport !== null) restoreScroll(viewport);
  }, [activeId, activeTheme, contentRef, restoreScroll]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the scroll viewport belongs to the sidebar's scroll area, which has no scroll prop
  useEffect(() => {
    const viewport = viewportOf(contentRef.current);
    if (activeId === null || viewport === null) return;
    const remember = () => rememberScroll(viewport);
    viewport.addEventListener("scroll", remember, { passive: true });
    return () => viewport.removeEventListener("scroll", remember);
  }, [activeId, contentRef, rememberScroll]);

  const writableLogins = useAtomValue(writableLoginsAtom);
  const fileTag = useOrchestrationCommand(threadEnvironment.setTag);
  // One try until the login drops out: retrying as a refused tag is rolled back would loop.
  const filedRef = useRef(new Map<string, EnvironmentId>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes an inherited workspace to the server while the thread it came from is still listed
  useEffect(() => {
    for (const [key, environmentId] of filedRef.current) {
      if (!writableLogins.has(environmentId)) filedRef.current.delete(key);
    }
    for (const { environmentId, threadId, profileId } of continuations) {
      const key = keyOf({ environmentId, id: threadId });
      if (filedRef.current.has(key) || !writableLogins.has(environmentId)) continue;
      filedRef.current.set(key, environmentId);
      const tag = profileTag(profileId);
      void fileTag({ environmentId, input: { threadId, tag, tagged: true } });
    }
  }, [continuations, writableLogins, fileTag]);

  const workspaces = arrangeWorkspaces({
    ...input,
    profiles,
    threadProfiles,
    lostLogins,
    listStates,
    serverConfigs,
    records,
    readableLogins,
    questionsWithChief,
    lastVisitedAtById,
    clockKey: snoozeClock,
  });
  const shown = workspaces.find(({ item }) => item.profile.id === activeId);
  const homeStates = [...listStates].flatMap(([environmentId, state]) =>
    active !== null &&
    !excludedEnvironmentIds.has(environmentId) &&
    profileForEnvironment(environmentId, profiles).id === activeId
      ? [{ environmentId, state }]
      : [],
  );

  const showsLogin = (environmentId: EnvironmentId) =>
    active === null ||
    profileForEnvironment(environmentId, profiles).id === activeId ||
    allThreads.some(
      (thread) =>
        thread.environmentId === environmentId && threadProfiles.get(keyOf(thread)) === activeId,
    );
  const namesLogins = [...listStates.keys()].filter(showsLogin).length > 1;
  const loginLabel = (environmentId: EnvironmentId) =>
    loginLabels.get(environmentId) ?? gt`Unknown machine`;

  const isElsewhere = (threadKey: string) => {
    const profileId = threadProfiles.get(threadKey);
    return profileId !== undefined && profileId !== activeId;
  };
  const moveMenuItems = (
    thread: Pick<EnvironmentThreadShell, "environmentId" | "id">,
  ): ReadonlyArray<ContextMenuItem<WorkspaceMoveId>> => {
    const current = threadProfiles.get(keyOf(thread));
    // A chosen coordinator stays where it was chosen, so a move would do nothing.
    const isChosenCoordinator =
      input.coordinatorThreadIds.get(thread.environmentId) === thread.id &&
      profiles.some((profile) => profile.coordinatorEnvironmentId === thread.environmentId);
    const others = isChosenCoordinator ? [] : profiles.filter(({ id }) => id !== current);
    if (others.length === 0) return [];
    return [
      {
        id: MOVE_PREFIX,
        label: gt`Move to workspace`,
        disabled: !readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope),
        children: others.map(({ id, name }) => ({
          id: `${MOVE_PREFIX}${id}` as const,
          label: name,
        })),
      },
    ];
  };

  return {
    active,
    arrangement: shown?.arrangement ?? null,
    switcherItems: workspaces.map(({ item }) => item),
    switchTo: (profileId) => {
      const route = readActiveProfileState().places[profileId]?.route;
      setReturning({ from: routeReveal.observedKey, to: route?.threadKey ?? null });
      sidebar.switchTo(profileId);
    },
    split: (threads) =>
      active === null
        ? { here: threads, elsewhere: NO_THREADS }
        : {
            here: threads.filter((thread) => !isElsewhere(keyOf(thread))),
            elsewhere: threads.filter((thread) => isElsewhere(keyOf(thread))),
          },
    withoutElsewhere: (byThread) =>
      active === null ? byThread : new Map([...byThread].filter(([key]) => !isElsewhere(key))),
    showsLogin,
    countsOlderSettled: (environmentId) =>
      active === null || profileForEnvironment(environmentId, profiles).id === activeId,
    listState: homeStates.some(({ state }) => state === "loading")
      ? "loading"
      : homeStates.some(({ state }) => state === "failed")
        ? "failed"
        : "ready",
    retryLoading: () => {
      for (const { environmentId, state } of homeStates) {
        if (state === "failed") void retryNow(environmentId);
      }
    },
    restoresRoute: (routeKey) =>
      returning !== null &&
      returning.to !== null &&
      returning.to === routeKey &&
      returning.from === routeReveal.observedKey,
    withMoveItems: (menu, thread) => ({
      show: <T extends string>(items: ReadonlyArray<ContextMenuItem<T>>, ...rest: MenuPlacement) =>
        menu.show(joinMenuGroups<T | WorkspaceMoveId>([items, moveMenuItems(thread)]), ...rest),
    }),
    moveThread: (thread, moveId) =>
      moveThreadToProfile({ thread, profileId: moveId.slice(MOVE_PREFIX.length), setTag }),
    rowsIn: (scopedProjectKeys) => {
      if (shown === undefined) return null;
      const { waiting, quiet, inProgress, snoozed, settled } = shown.arrangement;
      const isListed = ({ environmentId, projectId }: EnvironmentThreadShell) =>
        !excludedEnvironmentIds.has(environmentId) &&
        (scopedProjectKeys === null || scopedProjectKeys.has(`${environmentId}:${projectId}`));
      return {
        waiting: waiting.filter(({ thread }) => isListed(thread)),
        quiet: quiet.filter(isListed),
        inProgress: inProgress.filter(isListed),
        snoozed: snoozed.filter(isListed),
        settled: settled.filter(isListed),
      };
    },
    recordOf: (thread) => records.get(keyOf(thread)) ?? null,
    lostSince: (environmentId) => lostLogins.get(environmentId)?.since ?? null,
    loginLabel,
    rowLogin: (environmentId) => (namesLogins ? loginLabel(environmentId) : null),
    dismissQuestion: async ({ environmentId, id: threadId, source }) => {
      if (source.latestRunCompletedAt == null) return;
      const tag = questionDismissedTag(source.latestRunCompletedAt);
      const saved = await setTag({ environmentId, input: { threadId, tag, tagged: true } });
      if (saved._tag === "Failure") {
        if (isAtomCommandInterrupted(saved)) return;
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Failed to dismiss question`,
            description:
              thrownErrorMessage(squashAtomCommandFailure(saved), messages) ??
              gt`An error occurred.`,
          }),
        );
        return;
      }
      for (const older of source.tags ?? []) {
        if (older === tag || !isQuestionDismissedTag(older)) continue;
        await setTag({ environmentId, input: { threadId, tag: older, tagged: false } });
      }
    },
    driversOpen: activeId !== null && unfoldedIds.includes(activeId),
    toggleDrivers: () => {
      if (activeId === null) return;
      setUnfoldedIds((ids) =>
        ids.includes(activeId) ? ids.filter((id) => id !== activeId) : [...ids, activeId],
      );
    },
    openShelves,
  };
}

interface SidebarSections {
  readonly pinnedThreads: ThreadShells;
  readonly activeThreads: ThreadShells;
  readonly workingThreads: ThreadShells;
  readonly snoozedThreads: ThreadShells;
  readonly settledThreads: ThreadShells;
  readonly visibleWorkingThreads: ThreadShells;
  readonly visibleSnoozedThreads: ThreadShells;
  readonly renderedSettledThreads: ThreadShells;
  readonly settledCount: number;
  readonly hiddenSettledCount: number;
  readonly settledVisibleCount: number;
  readonly olderSettledShelf: {
    readonly isListed: (thread: EnvironmentThreadShell) => boolean;
  };
  readonly projectFolders: ReadonlyArray<{ readonly threads: ThreadShells }> | null;
  readonly sectionByThreadKey: ReadonlyMap<string, SidebarSection>;
}

const todayStartMs = () =>
  new Date(Date.parse(`${minuteTick.getSnapshot()}:00Z`)).setHours(0, 0, 0, 0);

/** Local midnight, which re-renders the caller when the day changes and not every minute. */
const useTodayStartMs = () =>
  useSyncExternalStore(minuteTick.subscribe, todayStartMs, todayStartMs);

function settledGroup(
  thread: EnvironmentThreadShell,
  record: CoordinatorThreadRecord | null,
  midnightMs: number,
): SettledGroup {
  const settledAtMs = Date.parse(thread.settledAt ?? "");
  return settledGroupOf({
    settledAtMs: Number.isNaN(settledAtMs) ? null : settledAtMs,
    midnightMs,
    record,
    pullRequests: thread.pullRequests,
    hasOpenQuestion:
      (thread.source.openQuestions?.length ?? 0) > 0 ||
      thread.hasPendingUserInput ||
      thread.hasPendingApprovals,
    hasLiveWatch: watcherLabel(thread) !== null,
    hasRunningDelegatedWork:
      thread.remoteWorking === true ||
      (thread.runningSubagentCount ?? 0) > 0 ||
      thread.pendingBackgroundTasks.some(({ kind }) => kind === "subagent"),
  });
}

/**
 * The sidebar's sections, filled from the open workspace's rows, so selection, jumps, dragging and
 * row motion follow what is drawn. Without a workspace the sections come back as they are.
 */
export function useWorkspaceSections<T extends SidebarSections>(
  base: T,
  rows: WorkspaceRows | null,
  recordOf: WorkspaceArrangementState["recordOf"],
) {
  const [openShelves] = useOpenShelves();
  const midnightMs = useTodayStartMs();
  if (rows === null) return { ...base, waitingRows: NO_WAITING, settledGroups: NO_GROUPS };
  const isPinned = (thread: EnvironmentThreadShell) =>
    thread.pinnedAt !== null || base.sectionByThreadKey.get(keyOf(thread)) === "pinned";
  const waitingThreads = rows.waiting.map(({ thread }) => thread);
  const pinnedThreads = adjacentGroupMembers(rows.quiet.filter(isPinned));
  const activeThreads = adjacentGroupMembers(rows.quiet.filter((thread) => !isPinned(thread)));
  const shownIn = (shelf: string, threads: ThreadShells) =>
    openShelves.includes(shelf) ? threads : NO_THREADS;
  const settledPage = rows.settled
    .filter(base.olderSettledShelf.isListed)
    .slice(0, base.settledVisibleCount);
  const settledCount = rows.settled.length + base.settledCount - base.settledThreads.length;
  const visibleWorkingThreads = shownIn("working", rows.inProgress);
  const visibleSnoozedThreads = shownIn("snoozed", rows.snoozed);
  const settledGroups: Record<SettledGroup, EnvironmentThreadShell[]> = {
    today: [],
    "put-away-today": [],
    earlier: [],
  };
  for (const thread of shownIn("settled", settledPage)) {
    settledGroups[settledGroup(thread, recordOf(thread), midnightMs)].push(thread);
  }
  // The order the shelf draws its groups in, which selection and jumps must follow.
  const renderedSettledThreads = [
    ...settledGroups.today,
    ...settledGroups["put-away-today"],
    ...settledGroups.earlier,
  ];
  const orderedThreads = [
    ...waitingThreads,
    ...pinnedThreads,
    ...(base.projectFolders?.flatMap((folder) => folder.threads) ?? activeThreads),
    ...visibleWorkingThreads,
    ...visibleSnoozedThreads,
    ...renderedSettledThreads,
  ];
  const sections: ReadonlyArray<readonly [SidebarSection, ThreadShells]> = [
    ["active", waitingThreads],
    ["pinned", pinnedThreads],
    ["active", activeThreads],
    ["working", rows.inProgress],
    ["snoozed", rows.snoozed],
    ["settled", rows.settled],
  ];
  return {
    ...base,
    waitingRows: rows.waiting,
    pinnedThreads,
    activeThreads,
    workingThreads: rows.inProgress,
    snoozedThreads: rows.snoozed,
    settledThreads: rows.settled,
    visibleWorkingThreads,
    visibleSnoozedThreads,
    renderedSettledThreads,
    settledGroups,
    settledCount,
    hiddenSettledCount: Math.max(0, settledCount - settledPage.length),
    // The docked shelves draw their own headings and list a group's threads one by one.
    workingShelfExpanded: false,
    snoozedShelfExpanded: false,
    settledShelfExpanded: false,
    orderedThreadKeys: orderedThreads.map(keyOf),
    threadByKey: new Map(orderedThreads.map((thread) => [keyOf(thread), thread])),
    settledThreadKeys: new Set(rows.settled.map(keyOf)),
    snoozedThreadKeys: new Set(rows.snoozed.map(keyOf)),
    sectionByThreadKey: new Map(
      sections.flatMap(([section, threads]) =>
        threads.map((thread) => [keyOf(thread), section] as const),
      ),
    ),
    pinnedKeys: pinnedThreads.map(keyOf),
    activeKeys: activeThreads.map(keyOf),
  };
}

const ROW = "[data-sidebar-row]";

/**
 * Lets the arrow keys, Home and End cross between the list and the dock below it. Each has its own
 * `installSidebarTree`, because one over the whole frame would also take the header's focus as its own.
 */
export function joinSidebarDock(frame: HTMLElement): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    const row = event.target;
    if (
      event.defaultPrevented ||
      event.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      !(row instanceof HTMLElement) ||
      !row.matches(ROW)
    ) {
      return;
    }
    const rows = [...frame.querySelectorAll<HTMLElement>(ROW)].filter(
      (candidate) => candidate.closest('[hidden], [inert], [aria-hidden="true"]') === null,
    );
    const index = rows.indexOf(row);
    if (index === -1) return;
    let target: HTMLElement | undefined;
    if (event.key === "ArrowDown") target = rows[index + 1];
    else if (event.key === "ArrowUp") target = rows[index - 1];
    else if (event.key === "Home") target = rows[0];
    else if (event.key === "End") target = rows.at(-1);
    const dockOf = (element: HTMLElement) => element.closest("[data-sidebar-dock]");
    if (target === undefined || dockOf(target) === dockOf(row)) return;
    event.preventDefault();
    event.stopPropagation();
    target.scrollIntoView({ block: "nearest" });
    target.focus({ preventScroll: true });
  };
  frame.addEventListener("keydown", onKeyDown, true);
  return () => frame.removeEventListener("keydown", onKeyDown, true);
}

const viewportOf = (content: HTMLElement | null) =>
  content?.closest('[data-slot="scroll-area-viewport"]') ?? null;

interface ArrangeWorkspacesInput extends WorkspaceArrangementInput {
  readonly profiles: ReadonlyArray<SidebarProfile>;
  readonly threadProfiles: ReadonlyMap<string, string>;
  readonly lostLogins: ReadonlyMap<EnvironmentId, LostLogin>;
  readonly listStates: ReadonlyMap<EnvironmentId, ListState>;
  readonly serverConfigs: ReadonlySet<EnvironmentId>;
  readonly records: ReadonlyMap<string, CoordinatorThreadRecord>;
  readonly readableLogins: ReadonlySet<EnvironmentId>;
  readonly questionsWithChief: ReadonlySet<string>;
  readonly lastVisitedAtById: Readonly<Record<string, string>>;
  /** Changes when a snooze ends, which is when the time read below must be read again. */
  readonly clockKey: number;
}

function arrangeWorkspaces(input: ArrangeWorkspacesInput): ReadonlyArray<{
  readonly item: ProfileSwitcherItem;
  readonly arrangement: WorkspaceArrangement;
}> {
  const { profiles, lostLogins, listStates, records } = input;
  if (profiles.length === 0) return [];
  const now = new Date().toISOString();
  const all = [
    ...input.allThreads.filter((thread) => !lostLogins.has(thread.environmentId)),
    ...[...lostLogins.values()].flatMap(({ threads }) => threads),
  ];
  const profileOf = (thread: EnvironmentThreadShell) =>
    input.threadProfiles.get(keyOf(thread)) ??
    profileForEnvironment(thread.environmentId, profiles).id;
  const isCoordinator = (thread: EnvironmentThreadShell) =>
    input.coordinatorThreadIds.get(thread.environmentId) === thread.id;
  const coordinators = all.filter(isCoordinator);
  const threads = all.filter((thread) => !isCoordinator(thread));

  // A lost login's count is as of its loss, so a snooze that ends meanwhile adds nothing to it.
  const heldSnoozed = (thread: EnvironmentThreadShell) => {
    const lost = lostLogins.get(thread.environmentId);
    return lost !== undefined && effectiveSnoozed(thread, { now: lost.since.toISOString() });
  };
  const earlierJarvis = new Set(
    profiles.flatMap(({ id }) => [
      ...earlierJarvisThreadKeys(threads.filter((thread) => profileOf(thread) === id)),
    ]),
  );
  const split = splitThreadListThreads(threads, {
    delegatedUnderParent: input.delegatedUnderParent,
  });
  const partition = partitionThreadList({
    threads: split.visibleThreads,
    now,
    delegatedUnderParent: input.delegatedUnderParent,
    workingShelfEnabled: true,
    overrideThread: (thread, threadKey) => {
      if (heldSnoozed(thread)) return { section: "snoozed", thread };
      return earlierJarvis.has(threadKey) &&
        input.serverConfigs.has(thread.environmentId) &&
        !effectiveSnoozed(thread, { now })
        ? { section: "settled", thread }
        : null;
    },
  });

  const rowKeys = new Set(
    [...partition.visibleThreads, ...split.coordinatedThreads, ...coordinators].map(keyOf),
  );
  const decisionRowKeys = resolveSidebarDecisionRowKeys({
    threads: all.map((thread) => ({
      key: keyOf(thread),
      parentKey:
        thread.lineage.parentThreadId === null
          ? null
          : scopedThreadKey(scopeThreadRef(thread.environmentId, thread.lineage.parentThreadId)),
    })),
    decisionThreadKeys: input.decisionThreadKeys,
    isListed: (key) => rowKeys.has(key),
  });
  const askOf = (shell: EnvironmentThreadShell) => {
    const key = keyOf(shell);
    // A question from one of the person's own chats stays on that chat too.
    const thread =
      input.chiefOn && (isCoordinator(shell) || shell.source.overseenByThreadId != null)
        ? withoutQuestions(shell, (question) =>
            input.questionsWithChief.has(JSON.stringify([shell.environmentId, shell.id, question])),
          )
        : shell;
    const record = records.get(key);
    return resolveThreadAsk({
      thread,
      status: resolveSidebarRowStatus({
        ...thread,
        lastVisitedAt: resolveThreadLastVisitedAt(
          thread.lastVisitedAt,
          input.lastVisitedAtById[key],
        ),
        hasDispatchDecision: decisionRowKeys.has(key),
      }),
      record: record !== undefined && isOpenRecord(record) ? record : null,
    });
  };

  return profiles.map((profile) => {
    const own = (list: ThreadShells) =>
      list.filter((t) => profileOf(t) === profile.id && keyOf(t) !== input.chiefThreadKey);
    const coordinator =
      own(coordinators).find(
        ({ environmentId }) => environmentId === profile.coordinatorEnvironmentId,
      ) ?? null;
    // A coordinator that was not chosen has no tile, so while it asks it is listed like any thread.
    const coordinated = [
      ...own(split.coordinatedThreads),
      ...own(coordinators).filter((thread) => thread !== coordinator && askOf(thread) !== null),
    ];
    // Without its feed the tile has no fold and shows no question, so drivers must be listed and an
    // asking coordinator gets a waiting row.
    const unread = coordinator !== null && !input.readableLogins.has(coordinator.environmentId);
    const activeThreads = own(partition.activeThreads);
    const arranged = arrangeWorkspace({
      pinnedThreads: own(partition.pinnedThreads),
      activeThreads:
        unread && askOf(coordinator) !== null ? [...activeThreads, coordinator] : activeThreads,
      workingThreads: own(partition.workingThreads),
      snoozedThreads: [...own(partition.snoozedThreads), ...coordinated.filter(heldSnoozed)],
      settledThreads: own(partition.settledThreads),
      coordinatedThreads: coordinated.filter((thread) => !heldSnoozed(thread)),
      coordinator: unread ? null : coordinator,
      askOf,
      recordOf: (thread) => records.get(keyOf(thread)) ?? null,
      projectKeyOf: ({ environmentId, projectId }) => `${environmentId}:${projectId}`,
      now,
    });
    const arrangement = unread
      ? { ...arranged, coordinator: { thread: coordinator, ask: null } }
      : arranged;
    const logins = [...listStates.keys()].filter(
      (environmentId) =>
        environmentId === profile.coordinatorEnvironmentId ||
        profileForEnvironment(environmentId, profiles).id === profile.id,
    );
    const isLoaded =
      logins.length === 0 ||
      logins.some((environmentId) => listStates.get(environmentId) === "ready") ||
      own(all).length > 0;
    const lostTimes = [
      ...logins,
      ...arrangement.waiting.map(({ thread }) => thread.environmentId),
    ].flatMap((environmentId) => lostLogins.get(environmentId)?.since.getTime() ?? []);
    return {
      arrangement,
      item: {
        profile,
        waitingCount: isLoaded ? arrangement.waitingCount : null,
        lostSince: lostTimes.length === 0 ? null : new Date(Math.min(...lostTimes)),
      },
    };
  });
}
