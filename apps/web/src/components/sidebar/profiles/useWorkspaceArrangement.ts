import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  arrangeWorkspace,
  type WorkspaceArrangement,
} from "@t3tools/client-runtime/state/sidebar-profiles/arrange";
import { resolveThreadAsk } from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import { profileForEnvironment } from "@t3tools/client-runtime/state/sidebar-profiles/membership";
import {
  partitionThreadList,
  splitThreadListThreads,
} from "@t3tools/client-runtime/state/thread-list";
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
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { shallow } from "zustand/shallow";

import { environmentCatalog } from "../../../connection/catalog";
import { useServerConfigEnvironmentIds } from "../../../state/entities";
import { environmentPresentations } from "../../../state/presentation";
import { readEnvironmentScope } from "../../../state/session";
import { environmentShell } from "../../../state/shell";
import { environmentThreadShells, threadEnvironment } from "../../../state/threads";
import { useAtomCommand } from "../../../state/use-atom-command";
import { useOrchestrationCommand } from "../../../state/use-orchestration-command";
import { useThreadSelectionStore } from "../../../threadSelectionStore";
import { useUiStateStore } from "../../../uiStateStore";
import type { PairWaitingKind } from "../../chat/pair/pairState";
import { isOpenRecord } from "../../coordinator/coordinatorView.logic";
import { useCoordinatorHomes } from "../../coordinator/useCoordinator";
import {
  resolveSidebarDecisionRowKeys,
  resolveSidebarRowStatus,
  resolveThreadLastVisitedAt,
  useSnoozeWakeClock,
  withoutNestedPairSeats,
} from "../../Sidebar.logic";
import { joinMenuGroups } from "../../threadActionMenu.logic";
import { earlierJarvisThreadKeys } from "../jarvisSidebar.logic";
import type { SidebarRouteReveal } from "../routeReveal";
import { readActiveProfileState } from "./activeProfile";
import type { ProfileSwitcherItem } from "./ProfileSwitcher";
import { switchTheme } from "./switchTheme";
import { moveThreadToProfile, useSidebarProfiles } from "./useSidebarProfiles";

type ThreadShells = ReadonlyArray<EnvironmentThreadShell>;

interface WorkspaceArrangementInput {
  /** Every loaded thread, before the machine and project filters. */
  readonly allThreads: ThreadShells;
  readonly coordinatorThreadIds: ReadonlyMap<EnvironmentId, ThreadId>;
  readonly delegatedUnderParent: ReadonlySet<string>;
  readonly decisionThreadKeys: ReadonlySet<string>;
  readonly pairWaitingKeys: ReadonlyMap<string, PairWaitingKind>;
  readonly pairSeatKeys: ReadonlySet<string>;
  readonly excludedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly contentRef: RefObject<HTMLElement | null>;
  readonly routeReveal: SidebarRouteReveal;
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
}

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
const MOVE_PREFIX = "workspace:";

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

const lostLoginsAtom = Atom.make((get) => get(contactAtom).lost).pipe(
  Atom.withEquality(shallow),
  Atom.withLabel("web-sidebar-lost-logins"),
);

const loginListStatesAtom = Atom.make((get) => {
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

export function useWorkspaceArrangement(
  input: WorkspaceArrangementInput,
): WorkspaceArrangementState {
  const { allThreads, contentRef, excludedEnvironmentIds, routeReveal } = input;
  const gt = useGT();
  const { profiles, active, threadProfiles, ...sidebar } = useSidebarProfiles();
  const lostLogins = useAtomValue(lostLoginsAtom);
  const listStates = useAtomValue(loginListStatesAtom);
  const serverConfigs = useServerConfigEnvironmentIds();
  const homes = useCoordinatorHomes();
  const lastVisitedAtById = useUiStateStore((store) => store.threadLastVisitedAtById);
  const snoozeClock = useSnoozeWakeClock(profiles.length === 0 ? NO_THREADS : allThreads);
  const setTag = useOrchestrationCommand(threadEnvironment.setTag, { reportFailure: false });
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

  const workspaces = arrangeWorkspaces({
    ...input,
    profiles,
    threadProfiles,
    lostLogins,
    listStates,
    serverConfigs,
    homes,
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

  const isElsewhere = (threadKey: string) => {
    const profileId = threadProfiles.get(threadKey);
    return profileId !== undefined && profileId !== activeId;
  };
  const moveMenuItems = (
    thread: Pick<EnvironmentThreadShell, "environmentId" | "id">,
  ): ReadonlyArray<ContextMenuItem<WorkspaceMoveId>> => {
    const current = threadProfiles.get(keyOf(thread));
    const others = profiles.filter(({ id }) => id !== current);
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
    showsLogin: (environmentId) =>
      active === null ||
      profileForEnvironment(environmentId, profiles).id === activeId ||
      allThreads.some(
        (thread) =>
          thread.environmentId === environmentId && threadProfiles.get(keyOf(thread)) === activeId,
      ),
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
  };
}

const viewportOf = (content: HTMLElement | null) =>
  content?.closest('[data-slot="scroll-area-viewport"]') ?? null;

interface ArrangeWorkspacesInput extends WorkspaceArrangementInput {
  readonly profiles: ReadonlyArray<SidebarProfile>;
  readonly threadProfiles: ReadonlyMap<string, string>;
  readonly lostLogins: ReadonlyMap<EnvironmentId, LostLogin>;
  readonly listStates: ReadonlyMap<EnvironmentId, ListState>;
  readonly serverConfigs: ReadonlySet<EnvironmentId>;
  readonly homes: ReturnType<typeof useCoordinatorHomes>;
  readonly lastVisitedAtById: Readonly<Record<string, string>>;
  /** Changes when a snooze ends, which is when the time read below must be read again. */
  readonly clockKey: number;
}

function arrangeWorkspaces(input: ArrangeWorkspacesInput): ReadonlyArray<{
  readonly item: ProfileSwitcherItem;
  readonly arrangement: WorkspaceArrangement;
}> {
  const { profiles, lostLogins, listStates, pairSeatKeys, homes } = input;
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
    threads: withoutNestedPairSeats(split.visibleThreads, pairSeatKeys),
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
  const records = new Map<string, CoordinatorThreadRecord>(
    homes.flatMap(({ environmentId, feed }) =>
      feed.kind === "live" || feed.kind === "lost"
        ? feed.snapshot.threads
            .filter(isOpenRecord)
            .map((record) => [keyOf({ environmentId, id: record.threadId }), record] as const)
        : [],
    ),
  );
  const askOf = (thread: EnvironmentThreadShell) => {
    const key = keyOf(thread);
    return resolveThreadAsk({
      thread,
      status: resolveSidebarRowStatus({
        ...thread,
        lastVisitedAt: resolveThreadLastVisitedAt(
          thread.lastVisitedAt,
          input.lastVisitedAtById[key],
        ),
        hasDispatchDecision: decisionRowKeys.has(key),
        pairWaiting: input.pairWaitingKeys.get(key) ?? null,
      }),
      record: records.get(key),
    });
  };

  return profiles.map((profile) => {
    const own = (list: ThreadShells) => list.filter((thread) => profileOf(thread) === profile.id);
    const coordinated = own(split.coordinatedThreads);
    const arrangement = arrangeWorkspace({
      pinnedThreads: own(partition.pinnedThreads),
      activeThreads: own(partition.activeThreads),
      workingThreads: own(partition.workingThreads),
      snoozedThreads: [...own(partition.snoozedThreads), ...coordinated.filter(heldSnoozed)],
      settledThreads: own(partition.settledThreads),
      coordinatedThreads: coordinated.filter((thread) => !heldSnoozed(thread)),
      coordinator:
        own(coordinators).find(
          ({ environmentId }) => environmentId === profile.coordinatorEnvironmentId,
        ) ?? null,
      askOf,
      projectKeyOf: ({ environmentId, projectId }) => `${environmentId}:${projectId}`,
      now,
    });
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
