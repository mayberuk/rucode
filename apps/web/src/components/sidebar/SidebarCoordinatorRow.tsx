import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { CoordinatorThreadRecord, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { CircleAlertIcon, OrbitIcon, PinIcon, SignalZeroIcon } from "lucide-react";
import { memo, type KeyboardEvent, type ReactNode } from "react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import { cn } from "~/lib/utils";
import { useQuietThreadShell } from "~/state/entities";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import type { CoordinatorHome, RunMark } from "../coordinator/coordinatorView.logic";
import {
  useCoordinatorHome,
  useCoordinatorNow,
  useCoordinatorPanelTab,
} from "../coordinator/useCoordinator";
import { resolveSidebarThreadStatus } from "../Sidebar.logic";
import { PreviewCard, PreviewCardPopup, PreviewCardTrigger } from "../ui/preview-card";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  callsToReview,
  coordinatedMark,
  coordinatedRecord,
  coordinatorRowLabel,
  overseenRecords,
  runMarkSummary,
  runMarksTooltip,
  type CoordinatorRowState,
  type RunMarkSummary,
} from "./coordinatorSidebar.logic";
import { CoordinatorCallsBadge, SidebarCoordinatorCard } from "./SidebarCoordinatorCard";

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
        render={<span data-run-marks="" className="inline-flex h-5 items-center gap-0.75" />}
      >
        {summary.marks.map((mark, index) => (
          <span
            // oxlint-disable-next-line react/no-array-index-key -- marks carry no identity of their own
            key={index}
            aria-hidden
            data-run-mark={mark}
            className={cn("h-2.5 w-1.5 shrink-0 rounded-xs", RUN_MARK_CLASS[mark])}
          />
        ))}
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

function PinnedRow({ home }: { readonly home: CoordinatorHome }) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { environmentId, coordinatorThreadId, feed } = home;
  const now = useCoordinatorNow(environmentId);
  const [, setPanelTab] = useCoordinatorPanelTab(environmentId);
  const threadRef = scopeThreadRef(environmentId, coordinatorThreadId);
  const shell = useQuietThreadShell(threadRef);
  const working = shell !== null && resolveSidebarThreadStatus(shell) === "working";
  const settled = feed.kind === "live" || feed.kind === "lost" ? feed : null;

  // A count read from a feed that is gone would claim a number nobody can vouch for.
  const calls = feed.kind === "live" ? callsToReview(feed) : null;

  let state: CoordinatorRowState;
  if (feed.kind === "failed") state = { kind: "failed" };
  else if (settled === null) state = { kind: "loading" };
  else if (overseenRecords(settled).length === 0) state = { kind: "empty" };
  else {
    state = {
      kind: "runs",
      summary: runMarkSummary(settled, now),
      calls: calls?.count ?? null,
    };
  }

  const openThread = (threadId: ThreadId) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    openThread(coordinatorThreadId);
  };

  let detail: ReactNode = null;
  if (state.kind === "runs") detail = <RunMarks summary={state.summary} />;
  else if (state.kind === "empty") {
    detail = (
      <span className="truncate text-sm text-secondary-label/70">{gt`Nothing to oversee`}</span>
    );
  } else if (state.kind === "failed") {
    detail = (
      <span
        data-coordinator-unreachable=""
        className="inline-flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
      >
        <CircleAlertIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
        <span className="truncate">{gt`Coordinator unreachable`}</span>
      </span>
    );
  }

  return (
    <ul data-coordinator-pinned="" className="sticky top-0 z-[2] mb-0.5 list-none bg-sidebar">
      <li className="py-0.5">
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
                aria-label={coordinatorRowLabel(state, m)}
                onClick={() => openThread(coordinatorThreadId)}
                onKeyDown={onKeyDown}
                className="relative flex h-15 w-full cursor-pointer flex-col justify-center rounded-md px-(--sidebar-row-content-inset) py-1.5 text-sidebar-muted-foreground outline-none select-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              />
            }
          >
            <span className="flex h-6 min-w-0 items-center gap-2.5">
              <OrbitIcon
                ref={working ? observeVisibleAnimation : undefined}
                aria-hidden
                data-coordinator-glyph={working ? "working" : "still"}
                className={cn(
                  "size-4 shrink-0 text-icon-muted",
                  working &&
                    "motion-safe:animate-coordinator-turn motion-reduce:animate-status-pulse",
                )}
              />
              <span className="min-w-0 truncate text-xs font-medium text-secondary-label">
                {gt`Coordinator`}
              </span>
              <PinIcon
                role="img"
                aria-label={gt`Pinned`}
                className="size-3 shrink-0 text-sidebar-muted-foreground/65"
              />
              <span className="ms-auto flex shrink-0 items-center">
                {calls === null || state.kind !== "runs" ? null : (
                  <CoordinatorCallsBadge count={calls.count} waitsForYou={calls.waitsForYou} />
                )}
              </span>
            </span>
            <span className="flex h-5 min-w-0 items-center gap-1.5">{detail}</span>
          </PreviewCardTrigger>
          <PreviewCardPopup side="right" align="start" sideOffset={12}>
            <SidebarCoordinatorCard
              feed={feed}
              now={now}
              environmentId={environmentId}
              model={shell === null ? null : formatModelSlugName(shell.modelSelection.model)}
              onOpenThread={(record) => openThread(record.threadId)}
              onReview={() => {
                setPanelTab("calls");
                openThread(coordinatorThreadId);
              }}
            />
          </PreviewCardPopup>
        </PreviewCard>
      </li>
    </ul>
  );
}

/** The coordinator, pinned above the thread list; nothing while no environment names one. */
export const SidebarCoordinatorRow = memo(function SidebarCoordinatorRow() {
  const home = useCoordinatorHome();
  return home === null ? null : <PinnedRow home={home} />;
});

function MarkIcon({
  home,
  threadId,
}: {
  readonly home: CoordinatorHome;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const now = useCoordinatorNow(home.environmentId);
  const mark = coordinatedMark(home, home.environmentId, threadId, now);
  if (mark === null) return null;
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
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const home = useCoordinatorHome();
  if (home === null || coordinatedRecord(home, environmentId, threadId) === null) return null;
  return <MarkIcon home={home} threadId={threadId} />;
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
  const home = useCoordinatorHome();
  const found = coordinatedRecord(home, environmentId, threadId);
  if (home === null || found === null) return fallback;
  return <StaleStatus home={home} record={found.record} fallback={fallback} />;
}
