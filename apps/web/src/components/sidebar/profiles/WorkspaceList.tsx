import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isDriverTroubled,
  type WaitingThread,
  type WorkspaceArrangement,
} from "@t3tools/client-runtime/state/sidebar-profiles/arrange";
import {
  type LivePill,
  resolveDriverFact,
  resolveDriverSpend,
  resolveLivePill,
  type SettledGroup,
} from "@t3tools/client-runtime/state/sidebar-profiles/live-facts";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SidebarProfile } from "@t3tools/contracts/settings";
import { useMessages } from "gt-react";
import { type MouseEvent, type ReactNode, useId, useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";

import { useNowMinute } from "~/hooks/useNowMinute";
import { observeResize } from "~/lib/observeResize";
import { useBoardEnvironments } from "~/pluginCards/live/liveAtoms";
import { initiativeForThread } from "~/pluginCards/live/liveStateIndex";
import { useEnvironmentConnection } from "~/state/presentation";
import { textDirection } from "~/textDirection";
import { formatElapsedDurationLabel } from "~/timestampFormat";

import { serverNow } from "../../coordinator/coordinatorView.logic";
import { useCoordinatorFeed, useCoordinatorNow } from "../../coordinator/useCoordinator";
import type { SidebarSection } from "../../Sidebar.logic";
import { useSidebarMobile } from "../../ui/sidebar";
import { useCoordinatorStatus } from "../coordinatorStatus";
import { watcherLabel } from "../rowLabels.logic";
import { AskMark } from "./AskMark";
import { CoordinatorTile, type CoordinatorTileProps } from "./CoordinatorTile";
import { DockedShelves, type DockedShelvesProps } from "./DockedShelves";
import { DriverFoldList } from "./DriverRow";
import { LivePillBadge } from "./LivePillBadge";
import { useOpenAsk } from "./useOpenAsk";
import type { WorkspaceArrangementState } from "./useWorkspaceArrangement";

/** Below this the tiles leave out costs and pill durations: a 248 px sidebar, but not a 300 px one. */
const COMPACT_BELOW_REM = 17;

type ThreadShells = ReadonlyArray<EnvironmentThreadShell>;

const keyOf = (thread: EnvironmentThreadShell) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

export interface WorkspaceRowDetails {
  readonly askMark: ReactNode;
  readonly onOpenQuestion: (() => void) | undefined;
  readonly statusPill: ReactNode;
}

interface WorkspaceListProps {
  readonly profile: SidebarProfile;
  readonly arrangement: WorkspaceArrangement;
  readonly workspace: Pick<
    WorkspaceArrangementState,
    "recordOf" | "lostSince" | "driversOpen" | "toggleDrivers"
  >;
  readonly waiting: ReadonlyArray<WaitingThread>;
  /** Unsent drafts, then the quiet threads with their group or project headings. */
  readonly quietRows: ReadonlyArray<ReactNode>;
  /** Each shelf's count, and its threads while it is open. */
  readonly inProgress: ShelfRows;
  readonly snoozed: ShelfRows;
  readonly settled: Pick<
    DockedShelvesProps["settled"],
    "count" | "hiddenCount" | "loading" | "failed" | "onShowMore"
  > & { readonly groups: Readonly<Record<SettledGroup, ThreadShells>> };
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
  const openAsk = useOpenAsk();
  const messages = useMessages();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const driverListId = useId();
  const compact = useIsCompact(frame);
  const [shelvesInline, setShelvesInline] = useState(false);
  const environmentId = profile.coordinatorEnvironmentId;
  const feed = useCoordinatorFeed(environmentId);
  const { connection } = useEnvironmentConnection(environmentId);
  const plugins = useBoardEnvironments(environmentId === null ? [] : [environmentId]);
  const { driversOpen, lostSince, recordOf } = workspace;
  const { coordinator, drivers, driverAsks } = arrangement;
  const coordinatorAsk = coordinator?.ask ?? null;

  const nowIn = (id: EnvironmentId) => serverNow(id, nowMs);
  const pillOf = (thread: EnvironmentThreadShell): LivePill | null => {
    if (lostSince(thread.environmentId) !== null) return null;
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
  const openRow = (event: MouseEvent<HTMLAnchorElement>, openQuestion?: () => void) => {
    if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      return;
    }
    if (openQuestion !== undefined) {
      event.preventDefault();
      openQuestion();
    } else if (isMobile) {
      setOpenMobile(false);
    }
  };
  const driverItems = drivers.map((thread) => {
    const lastAsk = driverAsks.get(thread) ?? null;
    const ask = feed.kind === "live" ? lastAsk : null;
    const openQuestion = ask === null ? undefined : openAsk(thread, ask);
    const input = {
      record: recordOf(thread),
      initiative: initiativeForThread(plugins[0]?.state ?? null, thread.id),
      idleSinceMs: idleSinceMs(thread),
    };
    return {
      thread,
      pill: feed.kind === "live" ? pillOf(thread) : null,
      ask,
      onOpen: (event: MouseEvent<HTMLAnchorElement>) => openRow(event, openQuestion),
      troubled: feed.kind === "live" && isDriverTroubled(thread, lastAsk, input.record),
      fact: resolveDriverFact(input),
      spend: resolveDriverSpend(input),
    };
  });

  // An approval leads, so a folded one is not shown as a question.
  const waitingDriverAsks = driverItems.flatMap((item) => (item.ask === null ? [] : [item.ask]));
  const driverAsk =
    waitingDriverAsks.find((ask) => ask.kind === "approval") ?? waitingDriverAsks[0] ?? null;
  const openCoordinatorQuestion =
    feed.kind !== "live" || coordinator === null || coordinatorAsk === null
      ? undefined
      : openAsk(coordinator.thread, coordinatorAsk, true);

  const tileNowMs = environmentId === null ? nowMs : nowIn(environmentId).getTime();

  const settledIn = (group: SettledGroup) =>
    settled.groups[group].map((thread) => renderThreadRow(thread, "settled"));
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

  // Keep the chat rows siblings so moving between sections preserves row identity and focus.
  const rows = [
    <li key="workspace-coordinator" className="contents">
      <div className="sticky top-0 z-[2] bg-sidebar surface-grain empty:hidden">
        <WorkspaceCoordinator
          environmentId={environmentId}
          name={
            feed.kind === "live" || feed.kind === "lost"
              ? (feed.snapshot.profile?.name ?? null)
              : null
          }
          feed={feed}
          connection={connection}
          ask={coordinatorAsk}
          driverCount={drivers.length}
          driverAsk={driverAsk}
          nowMs={tileNowMs}
          expanded={driversOpen}
          driverListId={driverListId}
          onToggleDrivers={workspace.toggleDrivers}
          onOpen={(event) => openRow(event, openCoordinatorQuestion)}
        />
      </div>
    </li>,
    drivers.length === 0 ? null : (
      <li key="workspace-drivers" className="list-none">
        <DriverFoldList
          id={driverListId}
          open={driversOpen}
          drivers={driverItems}
          nowMs={tileNowMs}
          compact={compact}
        />
      </li>
    ),
    ...waiting.map(({ thread, ask }) => {
      const pill = pillOf(thread);
      const rowNowMs = nowIn(thread.environmentId).getTime();
      const age =
        ask.askedAt === null ? null : formatElapsedDurationLabel(ask.askedAt, rowNowMs, messages);
      return renderThreadRow(thread, "active", undefined, {
        askMark: <AskMark ask={ask} />,
        // A lost machine may not hold the message, and its chat still opens.
        onOpenQuestion: lostSince(thread.environmentId) === null ? openAsk(thread, ask) : undefined,
        // Also with nothing in it: the icon already says what the row's own status would.
        statusPill: (
          <span className="flex items-center gap-1.5">
            {pill === null ? null : (
              <LivePillBadge pill={pill} nowMs={rowNowMs} compact={compact} />
            )}
            {age}
          </span>
        ),
      });
    }),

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

function WorkspaceCoordinator(props: CoordinatorTileProps) {
  const { environmentId } = props;
  return environmentId === null ? null : (
    <ReportedCoordinator {...props} environmentId={environmentId} />
  );
}

/** Apart from the list, so the coordinator's clock and status redraw only its own row. */
function ReportedCoordinator(
  props: CoordinatorTileProps & { readonly environmentId: EnvironmentId },
) {
  const { environmentId, feed } = props;
  const now = useCoordinatorNow(environmentId);
  const threadId = feed.kind === "live" ? feed.snapshot.coordinatorThreadId : null;
  const status = useCoordinatorStatus({ environmentId, threadId, feed, now });
  return <CoordinatorTile {...props} status={status} />;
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
