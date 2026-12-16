// @effect-diagnostics globalDate:off globalTimers:off - Board reads are throttled on the browser's own clock.
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import type {
  BoardSegment,
  CoordinatorBoard as CoordinatorBoardData,
  CoordinatorThreadGroup,
  EnvironmentId,
  Spend,
  ThreadId,
} from "@t3tools/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { useGT, useLocale, useMessages } from "gt-react";
import { ArrowLeftIcon, FlagIcon, ListTreeIcon, SignalZeroIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { useStableCallback } from "~/hooks/useStableCallback";
import { usePrimarySettings } from "~/hooks/useSettings";
import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { getCoordinatorBoard } from "~/rpc/coordinator";
import { useProject } from "~/state/entities";
import { useConnectedEnvironmentIds } from "~/state/environments";
import { formatEnvironmentQueryError } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatDayAwareTimestamp, resolveHour12 } from "~/timestampFormat";

import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import { Skeleton } from "../ui/skeleton";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { CoordinatorHostLine } from "./CoordinatorHostLine";
import {
  axisPercent,
  boardAxis,
  boardRefreshDelay,
  boardRowMark,
  boardSince,
  BOARD_REQUEST_UNCONFIRMED_AFTER_MS,
  chooseBoardEnvironment,
  dueMark,
  groupBoardEntries,
  joinBoardRows,
  labelFits,
  segmentGeometry,
  stageShade,
  type BoardAxis,
  type BoardEntry,
} from "./coordinatorBoard.logic";
import {
  GROUP_LABELS,
  showFact,
  SOURCE_LABELS,
  spendTone,
  STAGE_LABELS,
  type SettledFeed,
  type ShownFact,
} from "./coordinatorView.logic";
import { UnknownSince } from "./UnknownSince";
import { useCoordinatorFeed, useCoordinatorHome, useCoordinatorNow } from "./useCoordinator";

// oxlint-disable-next-line t3code/no-em-dash-copy -- A row with no ceiling reads as a dash, not as a word.
const NO_CEILING = "—";

const SKELETON_ROWS = [62, 48, 70, 55, 40, 58, 66, 44] as const;
/** The widest hour label ("10 AM") is 39px at text-xs; 52px keeps a gap between neighbours. */
const TICK_SLOT_PX = 52;

const GRID =
  "grid grid-cols-[220px_minmax(0,1fr)_128px] items-center gap-x-4 max-[1100px]:grid-cols-[160px_minmax(0,1fr)_112px] max-[960px]:grid-cols-[140px_minmax(0,1fr)]";

const STAGE_FILL = [
  "bg-foreground/9",
  "bg-foreground/15",
  "bg-foreground/22",
  "bg-foreground/30",
  "bg-foreground/38",
  "bg-foreground/46",
] as const;

const WAITING_HATCH =
  "bg-[repeating-linear-gradient(135deg,color-mix(in_srgb,var(--warning)_22%,transparent)_0_4px,color-mix(in_srgb,var(--warning)_10%,transparent)_4px_8px)] text-warning-foreground";

const SEGMENT_STYLE = {
  expected: "border border-dashed border-foreground/30 text-muted-foreground",
  "waiting-person": WAITING_HATCH,
  "no-signal": "border border-dashed border-warning/70 text-warning-foreground",
  paused: "border border-dashed border-muted-foreground/60 text-muted-foreground",
} as const;

/** Right-aligned due labels would run off the lane, so past this point they sit left of the diamond. */
const DUE_LABEL_FLIP_PERCENT = 88;

function useBoardClock(now: Date) {
  const m = useMessages();
  const locale = useLocale();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const hour12 = resolveHour12(timestampFormat);
  const hourFormat = new Intl.DateTimeFormat(locale, {
    hour: hour12 ? "numeric" : "2-digit",
    ...(hour12 ? { hour12: true } : { hourCycle: "h23" }),
  });
  return {
    time: (ms: number) =>
      formatDayAwareTimestamp(new Date(ms).toISOString(), timestampFormat, ms, undefined, m),
    since: (iso: string) =>
      formatDayAwareTimestamp(iso, timestampFormat, now.getTime(), undefined, m),
    hour: (ms: number) => hourFormat.format(ms),
  };
}

type BoardClock = ReturnType<typeof useBoardClock>;

interface BoardState {
  readonly board: CoordinatorBoardData | null;
  readonly status: "pending" | "settled" | "failed" | "unconfirmed";
  readonly detail: string;
}

function useBoardRequest(environmentId: EnvironmentId, feed: SettledFeed, now: Date) {
  const load = useAtomCommand(getCoordinatorBoard, { reportFailure: false });
  const [state, setState] = useState<BoardState>({ board: null, status: "pending", detail: "" });
  const latest = useRef(0);
  const lastStartedAt = useRef<number | null>(null);
  const live = feed.kind === "live";
  const generatedAt = feed.snapshot.generatedAt;

  const start = useStableCallback(() => {
    latest.current += 1;
    const attempt = latest.current;
    lastStartedAt.current = Date.now();
    setState((previous) =>
      previous.status === "pending" ? previous : { ...previous, status: "pending" },
    );
    const timer = setTimeout(() => {
      if (latest.current !== attempt) return;
      setState((previous) =>
        previous.status === "pending" ? { ...previous, status: "unconfirmed" } : previous,
      );
    }, BOARD_REQUEST_UNCONFIRMED_AFTER_MS);
    void load({ environmentId, input: { since: boardSince(now) } }).then((result) => {
      clearTimeout(timer);
      if (latest.current !== attempt || isAtomCommandInterrupted(result)) return;
      setState((previous) =>
        result._tag === "Success"
          ? { board: result.value, status: "settled", detail: "" }
          : {
              ...previous,
              status: "failed",
              detail: formatEnvironmentQueryError(result.cause),
            },
      );
    });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the board from the server whenever the snapshot changes
  useEffect(() => {
    if (!live) return;
    const delay = boardRefreshDelay(lastStartedAt.current, Date.now());
    if (delay === 0) {
      start();
      return;
    }
    const timer = setTimeout(start, delay);
    return () => clearTimeout(timer);
  }, [
    live,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A new snapshot is the cue to read the board again.
    generatedAt,
    environmentId,
    start,
  ]);

  return { ...state, retry: start };
}

function BoardFrame({
  environmentId,
  coordinatorThreadId,
  sinceChip,
  children,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly coordinatorThreadId: ThreadId | null;
  readonly sinceChip: { readonly time: string; readonly tooltip: string } | null;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const openCoordinator = () => {
    if (environmentId === null || coordinatorThreadId === null) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, coordinatorThreadId)),
    });
  };
  return (
    <SidebarInset
      data-coordinator-board=""
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="relative bg-background">
          {coordinatorThreadId === null ? null : (
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Back to the coordinator`}
              onClick={openCoordinator}
            >
              <ArrowLeftIcon />
            </Button>
          )}
          <WorkspaceBreadcrumb ariaLabel={gt`Coordinator board breadcrumb`}>
            <WorkspaceBreadcrumbItem>{gt`Coordinator`}</WorkspaceBreadcrumbItem>
            <WorkspaceBreadcrumbSeparator />
            <WorkspaceBreadcrumbItem current>
              <h1 className="truncate">{gt({
                context: "the coordinator board page title",
              })`Board`}</h1>
            </WorkspaceBreadcrumbItem>
            {sinceChip === null ? null : (
              <li className="flex shrink-0 items-center">
                <Tooltip>
                  <TooltipTrigger
                    delay={200}
                    render={
                      <span
                        data-board-since=""
                        tabIndex={0}
                        className="inline-flex items-center gap-1 text-xs font-normal text-muted-foreground"
                      />
                    }
                  >
                    <SignalZeroIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
                    <span className="tabular-nums">{gt`since ${{ time: sinceChip.time }}`}</span>
                  </TooltipTrigger>
                  <TooltipPopup>{sinceChip.tooltip}</TooltipPopup>
                </Tooltip>
              </li>
            )}
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-[1120px] px-5 pt-2 pb-6">{children}</div>
        </div>
      </div>
    </SidebarInset>
  );
}

function BoardSkeleton() {
  const gt = useGT();
  return (
    <div aria-busy="true" aria-label={gt`Loading the board`} className="flex flex-col">
      {SKELETON_ROWS.map((width) => (
        <div key={width} data-skeleton-row="" className={cn(GRID, "px-2.5 py-2")}>
          <div className="flex flex-col gap-1.5">
            <Skeleton className="h-3" style={{ width: `${width}%` }} />
            <Skeleton className="h-2" style={{ width: `${Math.round(width * 0.6)}%` }} />
          </div>
          <Skeleton className="h-4.5" style={{ width: `${width}%` }} />
          <Skeleton className="h-3 w-16 justify-self-end max-[960px]:hidden" />
        </div>
      ))}
    </div>
  );
}

function BoardEmpty() {
  const gt = useGT();
  return (
    <div className="flex flex-col items-center px-6 pt-12 pb-6 text-center">
      <ListTreeIcon aria-hidden className="size-4 text-icon-muted" />
      <p className="mt-2 text-sm font-medium text-foreground/80">{gt`Nothing to oversee yet`}</p>
      <p className="mt-1 text-xs text-muted-foreground">
        {gt`A thread joins when the coordinator starts it, dispatch runs it, or you coordinate it from its menu.`}
      </p>
    </div>
  );
}

function BoardError({ detail, retry }: { readonly detail: string; readonly retry: () => void }) {
  const gt = useGT();
  return (
    <div
      role="alert"
      data-board-error=""
      className="flex items-center gap-3 px-2.5 py-3 text-sm text-error-foreground"
    >
      <span className="min-w-0 flex-1 wrap-anywhere">
        {gt`Couldn't load the board: ${{ detail }}`}
      </span>
      <Button size="sm" variant="outline" onClick={retry}>
        {gt`Retry`}
      </Button>
    </div>
  );
}

function NoCoordinator({ environmentId }: { readonly environmentId?: EnvironmentId }) {
  const gt = useGT();
  return (
    <Empty size="compact">
      <EmptyHeader>
        <EmptyTitle>{gt`No coordinator on this machine`}</EmptyTitle>
        <EmptyDescription>
          {gt`Create a coordinator in Settings › Coordinators, then the board lists everything it oversees.`}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button
          size="sm"
          render={
            <Link
              to="/settings/coordinators"
              search={environmentId === undefined ? {} : { environment: environmentId }}
            />
          }
        >
          {gt`Settings › Coordinators`}
        </Button>
      </EmptyContent>
    </Empty>
  );
}

function BoardFlag({
  kind,
  entry,
  feed,
  now,
  clock,
}: {
  readonly kind: "needs-you" | "stale";
  readonly entry: BoardEntry;
  readonly feed: SettledFeed;
  readonly now: Date;
  readonly clock: BoardClock;
}) {
  const gt = useGT();
  const m = useMessages();
  const record = entry.record;
  if (record === null) return null;

  let text: string;
  if (kind === "needs-you") {
    const waitingOn = showFact(record.waitingOn, feed, now);
    text =
      waitingOn.kind === "known" && waitingOn.value?.kind === "person"
        ? waitingOn.value.label
        : gt`Needs you`;
  } else {
    const heard = clock.since(record.lastHeardAt ?? record.status.observedAt);
    text = gt`Last heard ${{ time: heard }} · ${{
      source: m(SOURCE_LABELS[record.status.source]),
    }} not answering`;
  }
  const Icon = kind === "needs-you" ? FlagIcon : SignalZeroIcon;
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          <span
            data-board-flag={kind}
            role="img"
            aria-label={text}
            tabIndex={0}
            className="inline-flex shrink-0 text-warning-foreground"
          />
        }
      >
        <Icon aria-hidden className="size-3" />
      </TooltipTrigger>
      <TooltipPopup>{text}</TooltipPopup>
    </Tooltip>
  );
}

function SegmentView({
  segment,
  axis,
  laneWidthPx,
  clock,
}: {
  readonly segment: BoardSegment;
  readonly axis: BoardAxis;
  readonly laneWidthPx: number;
  readonly clock: BoardClock;
}) {
  const gt = useGT();
  const m = useMessages();
  const geometry = segmentGeometry(segment, axis);
  if (geometry === null) return null;

  let name: string;
  switch (segment.kind) {
    case "stage":
      name = segment.stage === null ? gt`Stage` : m(STAGE_LABELS[segment.stage]);
      break;
    case "expected":
      name = gt({ context: "board lane, the time a thread is expected to need" })`Expected`;
      break;
    case "waiting-person":
      name = gt({ context: "board lane, a thread waiting on the person" })`Waiting on you`;
      break;
    case "no-signal":
      name = gt({ context: "board lane, a thread nothing has been heard from" })`No signal`;
      break;
    case "paused":
      name = gt({ context: "board lane, a thread on hold" })`Paused`;
      break;
  }
  const times = `${clock.time(geometry.fromMs)}–${clock.time(geometry.toMs)}`;
  const description = gt`${{ name }} · ${{ times }}`;
  const showLabel = labelFits(name, (geometry.widthPercent / 100) * laneWidthPx);
  const shade = segment.kind === "stage" ? stageShade(segment.stage) : undefined;

  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          <span
            data-board-segment={segment.kind}
            data-stage-shade={shade}
            role="img"
            tabIndex={0}
            aria-label={description}
            className={cn(
              "absolute top-0.5 flex h-4.5 min-w-0.5 items-center overflow-hidden rounded-sm px-1.5 text-xs leading-4 whitespace-nowrap ring-1 ring-background",
              segment.kind === "stage"
                ? cn(STAGE_FILL[stageShade(segment.stage)], "text-foreground/80")
                : SEGMENT_STYLE[segment.kind],
            )}
            style={{ left: `${geometry.leftPercent}%`, width: `${geometry.widthPercent}%` }}
          />
        }
      >
        {showLabel ? <span>{name}</span> : null}
      </TooltipTrigger>
      <TooltipPopup>{description}</TooltipPopup>
    </Tooltip>
  );
}

function DueMark({
  due,
  axis,
  clock,
}: {
  readonly due: NonNullable<BoardEntry["row"]["due"]>;
  readonly axis: BoardAxis;
  readonly clock: BoardClock;
}) {
  const mark = dueMark(due, axis);
  if (mark === null) return null;
  const time = clock.time(mark.atMs);
  const flip = mark.leftPercent > DUE_LABEL_FLIP_PERCENT;
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          delay={200}
          render={
            <span
              data-board-due={time}
              role="img"
              tabIndex={0}
              aria-label={due.label}
              className="absolute top-[7px] -ms-1 size-2 rotate-45 rounded-xs bg-foreground"
              style={{ left: `${mark.leftPercent}%` }}
            />
          }
        />
        <TooltipPopup>{due.label}</TooltipPopup>
      </Tooltip>
      <span
        data-board-due-time=""
        className={cn(
          "absolute top-[3px] text-xs leading-4 whitespace-nowrap text-muted-foreground tabular-nums",
          flip ? "-translate-x-full -ms-2" : "ms-2",
        )}
        style={{ left: `${mark.leftPercent}%` }}
      >
        {time}
      </span>
    </>
  );
}

function SpendCell({ spend }: { readonly spend: ShownFact<Spend> }) {
  const gt = useGT();
  const locale = useLocale();
  if (spend.kind === "unknown") return <UnknownSince since={spend.since} source={spend.source} />;
  const { usd, ceilingUsd } = spend.value;
  if (ceilingUsd === null || ceilingUsd <= 0) {
    return (
      <span data-board-spend="none" className="text-xs text-muted-foreground">
        {NO_CEILING}
      </span>
    );
  }
  const dollars = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  });
  const tone = spendTone(spend.value);
  const percent = Math.round((usd / ceilingUsd) * 100);
  const ceiling = dollars.format(ceilingUsd);
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          <span
            data-board-spend="known"
            data-tone={tone}
            tabIndex={0}
            className="inline-flex items-center gap-2 text-xs whitespace-nowrap tabular-nums"
          />
        }
      >
        <span
          aria-hidden
          className="relative h-1 w-10 shrink-0 overflow-hidden rounded-full bg-muted-foreground/25"
        >
          <span
            data-spend-fill=""
            className={cn(
              "absolute inset-y-0 start-0 rounded-full",
              tone === "warning" ? "bg-warning" : "bg-muted-foreground",
            )}
            style={{ width: `${Math.min(100, Math.max(0, percent))}%` }}
          />
        </span>
        <span className={tone === "warning" ? "text-warning-foreground" : "text-foreground/80"}>
          {`${dollars.format(usd)} / ${ceiling}`}
        </span>
      </TooltipTrigger>
      <TooltipPopup>{gt`Spend ${{ percent }}% of the ${{ ceiling }} ceiling`}</TooltipPopup>
    </Tooltip>
  );
}

function BoardRowView({
  entry,
  environmentId,
  feed,
  now,
  axis,
  laneWidthPx,
  clock,
}: {
  readonly entry: BoardEntry;
  readonly environmentId: EnvironmentId;
  readonly feed: SettledFeed;
  readonly now: Date;
  readonly axis: BoardAxis;
  readonly laneWidthPx: number;
  readonly clock: BoardClock;
}) {
  const { row } = entry;
  const project = useProject(scopeProjectRef(environmentId, row.projectId));
  const mark = boardRowMark(entry, feed, now);
  const dim = mark === "stale";
  const spend = showFact(row.spend, feed, now);

  return (
    <div
      data-board-row={row.threadId}
      data-stale={dim ? "" : undefined}
      className={cn(GRID, "border-b border-border/60 px-2.5 py-2 hover:bg-foreground/5")}
    >
      <span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
        <span className={cn("truncate text-sm", dim ? "text-foreground/60" : "text-foreground/90")}>
          {row.title}
        </span>
        {mark === null ? null : (
          <BoardFlag kind={mark} entry={entry} feed={feed} now={now} clock={clock} />
        )}
        {project === null ? null : (
          <span className="basis-full truncate text-xs leading-4 text-muted-foreground">
            {project.title}
          </span>
        )}
      </span>
      <div data-board-lane="" className="relative h-5.5">
        {row.segments.map((segment) => (
          <SegmentView
            key={`${segment.kind}:${segment.from}`}
            segment={segment}
            axis={axis}
            laneWidthPx={laneWidthPx}
            clock={clock}
          />
        ))}
        <span
          aria-hidden
          data-board-now=""
          className="absolute -top-2 -bottom-2 w-px bg-foreground/70"
          style={{ left: `${axisPercent(axis, axis.nowMs)}%` }}
        />
        {row.due === null ? null : <DueMark due={row.due} axis={axis} clock={clock} />}
      </div>
      <span className="justify-self-end max-[960px]:hidden">
        <SpendCell spend={spend} />
      </span>
    </div>
  );
}

function GroupHeading({
  group,
  count,
}: {
  readonly group: CoordinatorThreadGroup;
  readonly count: number;
}) {
  const m = useMessages();
  return (
    <h3 className="flex h-8 items-center gap-2 px-2.5 pt-4 text-xs font-medium text-muted-foreground">
      {group === "needs-you" ? (
        <span aria-hidden data-attention-dot="" className="size-1.5 rounded-full bg-warning" />
      ) : null}
      <span>{m(GROUP_LABELS[group])}</span>
      <span className="font-normal tabular-nums">{count}</span>
    </h3>
  );
}

function SettledBoard({
  environmentId,
  feed,
  now,
}: {
  readonly environmentId: EnvironmentId;
  readonly feed: SettledFeed;
  readonly now: Date;
}) {
  const gt = useGT();
  const m = useMessages();
  const clock = useBoardClock(now);
  const request = useBoardRequest(environmentId, feed, now);
  const [laneWidthPx, setLaneWidthPx] = useState(0);
  const { board } = request;

  const measureLane = (element: HTMLElement | null) => {
    if (element === null) return;
    return observeResize(element, ([entry]) => {
      if (entry !== undefined) setLaneWidthPx(entry.contentRect.width);
    });
  };

  const entries = board === null ? [] : joinBoardRows(board.rows, feed.snapshot.threads);
  const axis = boardAxis({
    sinceMs: Date.parse(boardSince(now)),
    nowMs: now.getTime(),
    dueMs: entries.map(({ row }) => (row.due === null ? Number.NaN : Date.parse(row.due.at))),
  });
  const tickStep =
    laneWidthPx > 0 ? Math.max(1, Math.ceil((axis.ticks.length * TICK_SLOT_PX) / laneWidthPx)) : 1;

  let sinceChip: { time: string; tooltip: string } | null = null;
  if (feed.kind === "lost") {
    const time = clock.since(feed.receivedAt.toISOString());
    sinceChip = {
      time,
      tooltip: gt`The connection to the coordinator was lost at ${{ time }}; the board shows what it last knew`,
    };
  } else if (board !== null && (request.status === "unconfirmed" || request.status === "failed")) {
    const time = clock.since(board.now);
    sinceChip = { time, tooltip: gt`The board hasn't been updated since ${{ time }}` };
  }

  let body: ReactNode;
  if (board === null) {
    let detail: string | null = null;
    if (request.status === "failed") detail = request.detail;
    else if (request.status === "unconfirmed" || feed.kind === "lost") {
      detail = gt({ context: "a board request that got no reply" })`No answer from the server`;
    }
    body =
      detail === null ? <BoardSkeleton /> : <BoardError detail={detail} retry={request.retry} />;
  } else {
    body = (
      <>
        {request.status === "failed" ? (
          <BoardError detail={request.detail} retry={request.retry} />
        ) : null}
        {entries.length === 0 ? (
          <BoardEmpty />
        ) : (
          <>
            <div
              className={cn(
                GRID,
                "h-10 border-b border-border px-2.5 text-xs font-medium text-muted-foreground",
              )}
            >
              <span>{gt`Thread`}</span>
              <div ref={measureLane} data-board-axis="" className="relative h-4">
                {axis.ticks
                  .filter((_, index) => index % tickStep === 0)
                  .map((tick) => (
                    <span
                      key={tick}
                      data-board-tick=""
                      className="absolute -translate-x-1/2 font-normal whitespace-nowrap tabular-nums"
                      style={{ left: `${axisPercent(axis, tick)}%` }}
                    >
                      {clock.hour(tick)}
                    </span>
                  ))}
                <span
                  data-board-now-tag=""
                  className="absolute top-3.5 -translate-x-1/2 font-medium whitespace-nowrap text-foreground tabular-nums"
                  style={{ left: `${axisPercent(axis, axis.nowMs)}%` }}
                >
                  {clock.time(axis.nowMs)}
                </span>
              </div>
              <span className="justify-self-end max-[960px]:hidden">{gt`Spend`}</span>
            </div>
            {groupBoardEntries(entries).map(({ group, entries: section }) => (
              <section key={group} data-board-group={group} aria-label={m(GROUP_LABELS[group])}>
                <GroupHeading group={group} count={section.length} />
                {section.map((entry) => (
                  <BoardRowView
                    key={entry.row.threadId}
                    entry={entry}
                    environmentId={environmentId}
                    feed={feed}
                    now={now}
                    axis={axis}
                    laneWidthPx={laneWidthPx}
                    clock={clock}
                  />
                ))}
              </section>
            ))}
          </>
        )}
        <div className="mt-7">
          <CoordinatorHostLine feed={feed} now={now} />
        </div>
      </>
    );
  }

  return (
    <BoardFrame
      environmentId={environmentId}
      coordinatorThreadId={feed.snapshot.coordinatorThreadId}
      sinceChip={sinceChip}
    >
      {body}
    </BoardFrame>
  );
}

function EnvironmentBoard({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const feed = useCoordinatorFeed(environmentId);
  const now = useCoordinatorNow(environmentId);

  if (feed.kind === "loading") {
    return (
      <BoardFrame environmentId={environmentId} coordinatorThreadId={null} sinceChip={null}>
        <BoardSkeleton />
      </BoardFrame>
    );
  }
  if (feed.kind === "failed") {
    return (
      <BoardFrame environmentId={environmentId} coordinatorThreadId={null} sinceChip={null}>
        <BoardError detail={feed.detail} retry={feed.retry} />
      </BoardFrame>
    );
  }
  if (feed.kind === "unavailable" || feed.snapshot.coordinatorThreadId === null) {
    return (
      <BoardFrame environmentId={environmentId} coordinatorThreadId={null} sinceChip={null}>
        <NoCoordinator environmentId={environmentId} />
      </BoardFrame>
    );
  }
  return <SettledBoard environmentId={environmentId} feed={feed} now={now} />;
}

/** Every coordinated thread on one timeline, with where its time went and where it is expected to go. */
export function CoordinatorBoard({
  searchEnvironment,
}: {
  readonly searchEnvironment: string | undefined;
}) {
  const connected = useConnectedEnvironmentIds();
  const home = useCoordinatorHome();
  const environmentId = chooseBoardEnvironment(searchEnvironment, connected, home);

  if (environmentId === null) {
    return (
      <BoardFrame environmentId={null} coordinatorThreadId={null} sinceChip={null}>
        {connected.length === 0 ? <BoardSkeleton /> : <NoCoordinator />}
      </BoardFrame>
    );
  }
  return <EnvironmentBoard key={environmentId} environmentId={environmentId} />;
}
