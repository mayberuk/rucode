import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type {
  WaitingThread,
  WorkspaceArrangement,
} from "@t3tools/client-runtime/state/sidebar-profiles/arrange";
import {
  type LivePill,
  resolveDriverFact,
  resolveDriverSpend,
  resolveFoldPill,
  resolveLivePill,
  type SettledGroup,
  settledGroupOf,
} from "@t3tools/client-runtime/state/sidebar-profiles/live-facts";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type SidebarProfile,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { type ReactNode, useId, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";

import { useNowMinute } from "~/hooks/useNowMinute";
import { observeResize } from "~/lib/observeResize";
import { useBoardEnvironments } from "~/pluginCards/live/liveAtoms";
import { initiativeForThread } from "~/pluginCards/live/liveStateIndex";
import { useEnvironmentConnection } from "~/state/presentation";
import { useEnvironmentsWithScope } from "~/state/session";
import { textDirection } from "~/textDirection";

import { serverNow } from "../../coordinator/coordinatorView.logic";
import { useCoordinatorFeed } from "../../coordinator/useCoordinator";
import type { SidebarSection } from "../../Sidebar.logic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { splitTitleStatus, watcherLabel } from "../rowLabels.logic";
import { AskLine } from "./AskLine";
import { CoordinatorTile } from "./CoordinatorTile";
import { DockedShelves, type DockedShelvesProps } from "./DockedShelves";
import { DriverFoldList } from "./DriverRow";
import { LivePillBadge } from "./LivePillBadge";
import type { WorkspaceArrangementState } from "./useWorkspaceArrangement";

/** Below this the tiles leave out costs and pill durations: a 248 px sidebar, but not a 300 px one. */
const COMPACT_BELOW_REM = 17;

type ThreadShells = ReadonlyArray<EnvironmentThreadShell>;

const keyOf = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

export interface WorkspaceRowDetails {
  readonly askLine: ReactNode;
  readonly statusPill: ReactNode;
}

interface WorkspaceListProps {
  readonly profile: SidebarProfile;
  readonly arrangement: WorkspaceArrangement;
  readonly workspace: Pick<
    WorkspaceArrangementState,
    "recordOf" | "isLost" | "loginLabel" | "dismissQuestion" | "driversOpen" | "toggleDrivers"
  >;
  readonly waiting: ReadonlyArray<WaitingThread>;
  /** Unsent drafts, then the quiet threads with their group or project headings. */
  readonly quietRows: ReadonlyArray<ReactNode>;
  /** Each shelf's count, and its threads while it is open. */
  readonly inProgress: ShelfRows;
  readonly snoozed: ShelfRows;
  readonly settled: ShelfRows &
    Pick<DockedShelvesProps["settled"], "hiddenCount" | "loading" | "failed" | "onShowMore">;
  readonly renderThreadRow: (
    thread: EnvironmentThreadShell,
    section: SidebarSection,
    folderRow?: string,
    details?: WorkspaceRowDetails,
  ) => ReactNode;
  /** Holds the list and the dock. */
  readonly frame: HTMLElement | null;
  readonly dock: HTMLElement | null;
}

interface ShelfRows {
  readonly count: number;
  readonly threads: ThreadShells;
}

/** The open workspace's rows, as the children of the sidebar's list, and its shelves in the dock. */
export function WorkspaceList({
  profile,
  arrangement,
  workspace,
  waiting,
  quietRows,
  inProgress,
  snoozed,
  settled,
  renderThreadRow,
  frame,
  dock,
}: WorkspaceListProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const driverListId = useId();
  const compact = useIsCompact(frame);
  const [shelvesInline, setShelvesInline] = useState(false);
  const environmentId = profile.coordinatorEnvironmentId;
  const feed = useCoordinatorFeed(environmentId);
  const { connection } = useEnvironmentConnection(environmentId);
  const plugins = useBoardEnvironments(environmentId === null ? [] : [environmentId]);
  const canDismissIn = useEnvironmentsWithScope(
    waiting.map(({ thread }) => thread),
    AuthOrchestrationOperateScope,
  );
  const login = environmentId ?? profile.environmentIds[0];
  const { driversOpen, isLost, recordOf } = workspace;
  const { coordinator, drivers } = arrangement;

  const nowIn = (id: EnvironmentId) => serverNow(id, nowMs);
  const pillOf = (thread: EnvironmentThreadShell): LivePill | null => {
    if (isLost(thread.environmentId)) return null;
    return resolveLivePill({
      threadKey: keyOf(thread),
      record: thread.environmentId === environmentId ? recordOf(thread) : null,
      feed: {
        lost: feed.kind !== "live",
        sources: feed.kind === "live" ? feed.snapshot.sources : [],
      },
      watcher: watcherLabel(thread),
      now: nowIn(thread.environmentId),
    });
  };
  const driverItems = drivers.map((thread) => {
    const input = {
      record: recordOf(thread),
      initiative: initiativeForThread(plugins[0]?.state ?? null, thread.id),
      idleSinceMs: idleSinceMs(thread),
    };
    return {
      thread,
      pill: pillOf(thread),
      fact: resolveDriverFact(input),
      spend: resolveDriverSpend(input),
    };
  });
  const coordinatorPill = coordinator === null ? null : pillOf(coordinator.thread);
  const tilePill = driversOpen
    ? coordinatorPill
    : resolveFoldPill(
        coordinatorPill,
        driverItems.map(({ pill }) => pill),
      );
  const pillSource = drivers.find((thread) => keyOf(thread) === tilePill?.sourceThreadKey);
  const pillTitle = splitTitleStatus((pillSource ?? coordinator?.thread)?.title ?? "").title;
  const tileNowMs = environmentId === null ? nowMs : nowIn(environmentId).getTime();

  const midnightMs = new Date(nowMs).setHours(0, 0, 0, 0);
  const settledIn = (group: SettledGroup) =>
    settled.threads
      .filter((thread) => settledGroup(thread, recordOf(thread), midnightMs) === group)
      .map((thread) => renderThreadRow(thread, "settled"));
  const shelves = (
    <DockedShelves
      container={frame}
      onInlineChange={setShelvesInline}
      inProgress={{
        count: inProgress.count,
        children: inProgress.threads.map((thread) => renderThreadRow(thread, "working")),
      }}
      snoozed={{
        count: snoozed.count,
        children: snoozed.threads.flatMap((thread) => {
          const row = renderThreadRow(thread, "snoozed");
          const blocker = recordOf(thread)?.waitingOn.value?.label;
          return blocker === undefined
            ? [row]
            : [row, <SnoozeBlocker key={`${keyOf(thread)}:blocker`} label={blocker} />];
        }),
      }}
      settled={{
        ...settled,
        today: settledIn("today"),
        putAwayToday: settledIn("put-away-today"),
        earlier: settledIn("earlier"),
      }}
    />
  );

  // One flat list: a row keeps its element, and with it the focus and the row motion, only while it
  // moves among siblings of the same array.
  const rows = [
    // `contents` keeps the tile's stuck position out of the offsets the row motion compares.
    <li key="workspace-coordinator" className="contents">
      <Tooltip disabled={tilePill === null}>
        <TooltipTrigger
          delay={200}
          render={<div className="sticky top-0 z-[2] mb-px bg-sidebar surface-grain" />}
        >
          <CoordinatorTile
            login={login === undefined ? profile.name : workspace.loginLabel(login)}
            environmentId={environmentId}
            name={
              feed.kind === "live" || feed.kind === "lost"
                ? (feed.snapshot.profile?.name ?? null)
                : null
            }
            feed={feed}
            connection={connection}
            arrangement={arrangement}
            pill={tilePill}
            nowMs={tileNowMs}
            compact={compact}
            expanded={driversOpen}
            driverListId={driverListId}
            onToggleDrivers={workspace.toggleDrivers}
            onOpenWorkspaceSettings={() =>
              void navigate({ to: "/settings/general", hash: "workspaces" })
            }
          />
        </TooltipTrigger>
        <TooltipPopup side="right">
          {tilePill?.kind === "gate"
            ? gt`Gate running on ${{ title: pillTitle }}`
            : gt`CI running on ${{ title: pillTitle }}`}
        </TooltipPopup>
      </Tooltip>
    </li>,
    ...waiting.map(({ thread, ask }) => {
      const pill = pillOf(thread);
      const rowNowMs = nowIn(thread.environmentId).getTime();
      return renderThreadRow(thread, "active", undefined, {
        askLine: (
          <AskLine
            ask={ask}
            nowMs={rowNowMs}
            compact={compact}
            {...(canDismissIn.has(thread.environmentId)
              ? {
                  onDismiss: () => void workspace.dismissQuestion(thread),
                }
              : {})}
          />
        ),
        statusPill:
          pill === null ? (
            // Drawn empty, because the ask line already says what the row's own status would.
            <></>
          ) : (
            <LivePillBadge pill={pill} nowMs={rowNowMs} compact={compact} />
          ),
      });
    }),
    coordinator === null || environmentId === null || drivers.length === 0 ? null : (
      <li key="workspace-drivers" className="list-none">
        <DriverFoldList
          id={driverListId}
          open={driversOpen}
          drivers={driverItems}
          environmentId={environmentId}
          coordinatorThreadId={coordinator.thread.id}
          nowMs={tileNowMs}
          compact={compact}
          stale={isLost(environmentId)}
        />
      </li>
    ),
    ...quietRows,
    shelvesInline ? (
      <li key="workspace-shelves" className="mt-auto list-none">
        {shelves}
      </li>
    ) : null,
  ];
  return (
    <>
      {rows}
      {shelvesInline || dock === null ? null : createPortal(shelves, dock)}
    </>
  );
}

function SnoozeBlocker({ label }: { label: string }) {
  return (
    // Starts under the title, past the slim row's padding, project icon and gap.
    <li
      data-snooze-blocker=""
      dir={textDirection(label)}
      className="-mt-1 list-none ps-9 pe-2.5 pb-1 text-xs text-secondary-label"
    >
      {label}
    </li>
  );
}

function idleSinceMs(thread: EnvironmentThreadShell): number | null {
  if (isThreadWorking(thread)) return null;
  const endedMs = Date.parse(thread.latestRun?.completedAt ?? "");
  return Number.isNaN(endedMs) ? null : endedMs;
}

function settledGroup(
  thread: EnvironmentThreadShell,
  record: ReturnType<WorkspaceArrangementState["recordOf"]>,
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

function useIsCompact(frame: HTMLElement | null): boolean {
  const [compact, setCompact] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the sidebar's width is only known to the browser
  useLayoutEffect(() => {
    if (frame === null) return;
    return observeResize(frame, (entries) => {
      const width = entries.at(-1)?.contentRect.width;
      // A collapsed sidebar measures zero, which says nothing about its open width.
      if (!width) return;
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      setCompact(width < COMPACT_BELOW_REM * rem);
    });
  }, [frame]);
  return compact;
}
