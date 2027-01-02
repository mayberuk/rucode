import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/thread-status";
import { coordinatorNodeId } from "@t3tools/client-runtime/state/live-map/coordinator";
import { withoutCallCards } from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CoordinatorThreadRecord } from "@t3tools/contracts/coordinator";
import { formatModelSlugName } from "@t3tools/shared/model";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, OrbitIcon, SignalZeroIcon } from "lucide-react";
import { memo, type KeyboardEvent, type ReactNode } from "react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { useUiStateStore } from "~/uiStateStore";

import type { CoordinatorHome, RunMark } from "../coordinator/coordinatorView.logic";
import {
  useCoordinatorHome,
  useCoordinatorHomes,
  useCoordinatorNow,
} from "../coordinator/useCoordinator";
import {
  resolveSidebarRowStatus,
  resolveSidebarThreadStatus,
  resolveThreadLastVisitedAt,
} from "../Sidebar.logic";
import { mapWaitsAtom, neverWaitsAtom } from "../liveMap/liveMapAtoms";
import { Button } from "../ui/button";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "../ui/preview-card";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  coordinatedMark,
  coordinatedRecord,
  coordinatorRowLabel,
  overseenCount,
  runMarkSummary,
  runMarksTooltip,
  type CoordinatorRowState,
  type RunMarkSummary,
} from "./coordinatorSidebar.logic";
import { SidebarCoordinatorCard } from "./SidebarCoordinatorCard";
import {
  resolveThreadStatusPresentation,
  TopStatusIcon,
  useThreadRunStatus,
} from "./threadRunStatus";

const RUN_MARK_CLASS: Record<RunMark, string> = {
  "needs-you": "bg-warning-foreground",
  stale: "ring-[1.5px] ring-inset ring-warning-foreground",
  paused: "ring-[1.5px] ring-inset ring-sidebar-muted-foreground/45",
  normal: "bg-sidebar-muted-foreground/45",
};

function RunMarks({ summary }: { readonly summary: RunMarkSummary }) {
  const m = useMessages();
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          <span data-run-marks="" className="inline-flex max-w-28 min-w-0 items-center gap-0.75" />
        }
      >
        <span className="flex min-w-0 flex-wrap gap-0.75">
          {summary.marks.map((mark, index) => (
            <span
              // oxlint-disable-next-line react/no-array-index-key -- marks carry no identity of their own
              key={index}
              aria-hidden
              data-run-mark={mark}
              className={cn("h-2.5 w-1.5 shrink-0 rounded-xs", RUN_MARK_CLASS[mark])}
            />
          ))}
        </span>
        {summary.overflow > 0 ? (
          <span
            data-run-overflow=""
            className="ms-0.5 text-xs text-sidebar-muted-foreground tabular-nums"
          >
            +{summary.overflow}
          </span>
        ) : null}
        <span data-run-count="" className="ms-1 text-xs text-secondary-label tabular-nums">
          {summary.runs}
        </span>
      </TooltipTrigger>
      <TooltipPopup>{runMarksTooltip(summary, m)}</TooltipPopup>
    </Tooltip>
  );
}

interface RowThreads {
  readonly count: number;
  readonly expanded: boolean;
  readonly onToggle: () => void;
}

/** The sidebar row that a coordinator's threads name as their parent. */
export const coordinatedThreadsRowId = (environmentId: EnvironmentId) =>
  `coordinated:${environmentId}`;

function ThreadsToggle({
  environmentId,
  name,
  threads,
}: {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly threads: RowThreads;
}) {
  const gt = useGT();
  const label = gt`Threads run by ${{ name }}: ${{ count: threads.count }}`;
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          data-sidebar-row={coordinatedThreadsRowId(environmentId)}
          size="icon-xs"
          variant="ghost-muted"
          aria-expanded={threads.expanded}
          aria-label={label}
          onClick={threads.onToggle}
        />
      }
    >
      <ChevronDownIcon className={cn(!threads.expanded && "-rotate-90")} />
    </SharedTooltipTrigger>
  );
}

function PinnedRow({
  home,
  threads = null,
}: {
  readonly home: ReturnType<typeof useCoordinatorHomes>[number];
  readonly threads?: RowThreads | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { environmentId, threadId, profile, feed } = home;
  const name = profile?.name ?? gt`Coordinator`;
  const active = useLocation({
    select: (location) => location.pathname === `/coordinator/${encodeURIComponent(environmentId)}`,
  });
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const now = useCoordinatorNow(environmentId);
  const shell = useQuietThreadShell(scopeThreadRef(environmentId, threadId));
  const working =
    feed.kind === "live" &&
    shell !== null &&
    resolveSidebarThreadStatus(withoutCallCards(shell) ?? shell) === "working";
  const localLastVisitedAt = useUiStateStore(
    (state) =>
      state.threadLastVisitedAtById[scopedThreadKey(scopeThreadRef(environmentId, threadId))],
  );
  const visited =
    shell === null
      ? null
      : {
          ...shell,
          lastVisitedAt: resolveThreadLastVisitedAt(shell.lastVisitedAt, localLastVisitedAt),
        };
  const runStatus = useThreadRunStatus({
    status: visited === null ? "ready" : resolveSidebarRowStatus(visited),
    isWoke: false,
    isUnread: visited !== null && hasUnseenCompletion(visited),
    goalActive: false,
  });
  const ended = runStatus === null || runStatus.icon === "done";
  const chatsUnfinished = useAtomValue(
    feed.kind === "live" && ended ? mapWaitsAtom(coordinatorNodeId(environmentId)) : neverWaitsAtom,
  );

  const lostAt = feed.kind === "lost" ? (feed.lostSince ?? feed.receivedAt).toISOString() : null;
  let state: CoordinatorRowState;
  if (lostAt !== null) {
    state = {
      kind: "lost",
      since: formatDayAwareTimestamp(lostAt, timestampFormat, now.getTime(), undefined, m),
    };
  } else if (feed.kind !== "live") state = { kind: "loading" };
  else if (overseenCount(feed) === 0) state = { kind: "empty" };
  else {
    state = { kind: "runs", summary: runMarkSummary(feed, now) };
  }

  let flag = feed.kind === "live" ? runStatus : null;
  if (flag?.icon === "working") {
    // The turning glyph already says so.
    flag = null;
  } else if (flag?.icon === "waiting" || chatsUnfinished) {
    // A thread that needs the person outranks Waiting, and only the run marks show it.
    flag =
      state.kind === "runs" && state.summary.needsYou > 0
        ? null
        : resolveThreadStatusPresentation(gt, {
            status: "waiting",
            goal: false,
            woke: false,
            unread: false,
          });
  }

  const openCoordinator = () =>
    void navigate({ to: "/coordinator/$environmentId", params: { environmentId } });
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    openCoordinator();
  };

  return (
    <>
      <PreviewCard>
        <PreviewCardTrigger
          delay={250}
          closeDelay={120}
          render={
            <div
              role="button"
              tabIndex={0}
              data-sidebar-row="coordinator"
              data-coordinator-row={state.kind}
              aria-current={active ? "page" : undefined}
              aria-label={[coordinatorRowLabel(name, state, m), flag?.label]
                .filter(Boolean)
                .join(", ")}
              onClick={openCoordinator}
              onKeyDown={onKeyDown}
              className={cn(
                "flex h-9 w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-md px-(--sidebar-row-content-inset) text-sidebar-muted-foreground outline-none select-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                active && "bg-sidebar-row-active text-sidebar-foreground",
                state.kind === "lost" && "opacity-65",
                threads !== null && "pe-9",
              )}
            />
          }
        >
          <OrbitIcon
            ref={working ? observeVisibleAnimation : undefined}
            aria-hidden
            data-coordinator-glyph={working ? "working" : "still"}
            className={cn(
              "size-4 shrink-0 text-icon-muted",
              working && "motion-safe:animate-coordinator-turn motion-reduce:animate-status-pulse",
            )}
          />
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{name}</span>
          {state.kind !== "lost" ? null : (
            <Tooltip>
              <TooltipTrigger
                delay={200}
                render={
                  <time
                    dateTime={lostAt ?? undefined}
                    data-coordinator-lost=""
                    className="inline-flex shrink-0 items-center gap-1 text-xs tabular-nums"
                  />
                }
              >
                <SignalZeroIcon aria-hidden className="size-3 shrink-0" />
                {gt`since ${{ time: state.since }}`}
              </TooltipTrigger>
              <TooltipPopup>{gt`Unknown since ${{ time: state.since }}`}</TooltipPopup>
            </Tooltip>
          )}
          {flag === null ? null : (
            <span
              data-coordinator-status={flag.icon}
              className={cn(
                "inline-flex shrink-0 items-center gap-1 text-xs font-medium",
                flag.className,
              )}
            >
              <TopStatusIcon icon={flag.icon} className="size-3" />
              {flag.label}
            </span>
          )}
          {state.kind === "runs" && flag === null ? <RunMarks summary={state.summary} /> : null}
        </PreviewCardTrigger>
        <PreviewCardPopup side="right" align="start" sideOffset={12}>
          <SidebarCoordinatorCard
            name={name}
            feed={feed}
            now={now}
            environmentId={environmentId}
            model={shell === null ? null : formatModelSlugName(shell.modelSelection.model)}
            onOpenThread={(record) =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(scopeThreadRef(environmentId, record.threadId)),
              })
            }
            onReview={openCoordinator}
          />
        </PreviewCardPopup>
      </PreviewCard>
      {threads === null ? null : (
        <span className="absolute inset-y-0 end-1.5 flex h-9 items-center">
          <ThreadsToggle environmentId={environmentId} name={name} threads={threads} />
        </span>
      )}
    </>
  );
}

/** Heads the threads of a coordinator whose own state has not arrived or cannot be read. */
function UnreachedRow({
  environmentId,
  threads,
}: {
  readonly environmentId: EnvironmentId;
  readonly threads: RowThreads;
}) {
  const gt = useGT();
  const name = gt`Coordinator`;
  return (
    <div
      data-coordinator-row="unreached"
      className="flex h-9 min-w-0 items-center gap-2.5 px-(--sidebar-row-content-inset) pe-1.5 text-sidebar-muted-foreground"
    >
      <OrbitIcon aria-hidden className="size-4 shrink-0 text-icon-muted" />
      <span className="min-w-0 flex-1 truncate text-sm font-medium">{name}</span>
      <ThreadsToggle environmentId={environmentId} name={name} threads={threads} />
    </div>
  );
}

export const SidebarCoordinatorRow = memo(function SidebarCoordinatorRow() {
  const homes = useCoordinatorHomes();
  if (homes.length === 0) return null;
  return (
    <ul
      data-coordinator-pinned=""
      className="sticky top-0 z-[2] mb-0.5 flex list-none flex-col gap-0.5 bg-sidebar surface-grain"
    >
      {homes.map((home) => (
        <li key={home.environmentId}>
          <PinnedRow home={home} />
        </li>
      ))}
    </ul>
  );
});

/**
 * One coordinator's row as an item of the thread list, with its threads listed after it. Each
 * row sticks below the ones before it, so `index` counts the coordinators above this one.
 */
export function SidebarCoordinatorListItem({
  environmentId,
  index,
  threads,
}: {
  readonly environmentId: EnvironmentId;
  readonly index: number;
  readonly threads: RowThreads;
}) {
  const home = useCoordinatorHomes().find((entry) => entry.environmentId === environmentId);
  return (
    // The list animates and guards items by their offset, which a stuck item changes on scroll.
    <li className="contents">
      <div
        data-coordinator-pinned=""
        className="sticky z-[2] bg-sidebar surface-grain pb-0.5"
        style={{ top: `calc(var(--spacing) * ${index * 9.5})` }}
      >
        {home === undefined ? (
          <UnreachedRow environmentId={environmentId} threads={threads} />
        ) : (
          <PinnedRow home={home} threads={threads.count === 0 ? null : threads} />
        )}
      </div>
    </li>
  );
}

function MarkIcon({
  home,
  threadId,
  warningOnly,
}: {
  readonly home: CoordinatorHome;
  readonly threadId: ThreadId;
  readonly warningOnly: boolean;
}) {
  const gt = useGT();
  const now = useCoordinatorNow(home.environmentId);
  const mark = coordinatedMark(home, home.environmentId, threadId, now);
  if (mark === null || (warningOnly && !mark.warning)) return null;
  const label = mark.warning
    ? gt`Overseen by the coordinator, needs attention`
    : gt`Overseen by the coordinator`;
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <span
          role="img"
          aria-label={label}
          data-coordinated-mark={mark.warning ? "warning" : "normal"}
          className={cn(
            "inline-flex shrink-0 items-center",
            mark.warning ? "text-warning-foreground" : "text-sidebar-muted-foreground/55",
          )}
        />
      }
    >
      <OrbitIcon aria-hidden className="size-3" />
    </SharedTooltipTrigger>
  );
}

/** The orbit after a coordinated thread's title. Only coordinated rows keep a clock. */
export function SidebarCoordinatedMark({
  environmentId,
  threadId,
  warningOnly = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly warningOnly?: boolean | undefined;
}) {
  const home = useCoordinatorHome(environmentId);
  if (home === null || coordinatedRecord(home, environmentId, threadId) === null) return null;
  return <MarkIcon home={home} threadId={threadId} warningOnly={warningOnly} />;
}

function StaleStatus({
  home,
  record,
  fallback,
}: {
  readonly home: CoordinatorHome;
  readonly record: CoordinatorThreadRecord;
  readonly fallback: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const now = useCoordinatorNow(home.environmentId);
  const mark = coordinatedMark(home, home.environmentId, record.threadId, now);
  if (mark?.staleSince == null) return fallback;
  const time = formatDayAwareTimestamp(
    mark.staleSince,
    timestampFormat,
    now.getTime(),
    undefined,
    m,
  );
  return (
    <SharedTooltipTrigger
      label={gt`No word since ${{ time }}`}
      render={
        <span
          data-coordinated-stale=""
          className="inline-flex items-center gap-1 text-xs font-medium text-warning-foreground tabular-nums"
        />
      }
    >
      <SignalZeroIcon aria-hidden className="size-3 shrink-0" />
      {formatDuration(now.getTime() - Date.parse(mark.staleSince), m)}
    </SharedTooltipTrigger>
  );
}

/** A coordinated row that went silent shows how long in place of its time. */
export function SidebarCoordinatedStatus({
  environmentId,
  threadId,
  fallback,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly fallback: ReactNode;
}) {
  const home = useCoordinatorHome(environmentId);
  const found = coordinatedRecord(home, environmentId, threadId);
  if (home === null || found === null) return fallback;
  return <StaleStatus home={home} record={found.record} fallback={fallback} />;
}
