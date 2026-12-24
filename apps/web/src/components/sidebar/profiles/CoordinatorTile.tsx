import type { EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import type { WorkspaceArrangement } from "@t3tools/client-runtime/state/sidebar-profiles/arrange";
import type { ThreadAsk } from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import type { LivePill } from "@t3tools/client-runtime/state/sidebar-profiles/live-facts";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import type { EnvironmentId } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { part, plural, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  MonitorIcon,
  OrbitIcon,
  ShieldQuestionIcon,
  UnlinkIcon,
} from "lucide-react";
import { useId, type ReactNode } from "react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import type { CoordinatorFeed } from "../../coordinator/coordinatorView.logic";
import { Button, InlineButton } from "../../ui/button";
import { LivePillBadge } from "./LivePillBadge";

export interface CoordinatorTileProps {
  /** Machine and login, as in "devbox · biruk". */
  readonly login: string;
  /** The workspace's coordinator login; null when it has none chosen. */
  readonly environmentId: EnvironmentId | null;
  /** The coordinator profile's name. */
  readonly name: string | null;
  readonly feed: CoordinatorFeed & { readonly lostSince?: Date };
  readonly connection: Pick<
    EnvironmentConnectionPresentation,
    "phase" | "error" | "awaitingApproval"
  > | null;
  readonly arrangement: Pick<WorkspaceArrangement, "coordinator" | "drivers" | "waiting">;
  /** The one pill the fold shows for itself. */
  readonly pill: LivePill | null;
  readonly nowMs: number;
  readonly compact: boolean;
  readonly expanded: boolean;
  /** The id of the `DriverFoldList` the fold button controls. */
  readonly driverListId: string;
  readonly onToggleDrivers: () => void;
  readonly onOpenWorkspaceSettings: () => void;
}

type TileState = "none" | "loading" | "waiting" | "live" | "lost";

function tileState({ environmentId, feed, connection }: CoordinatorTileProps): TileState {
  if (environmentId === null) return "none";
  switch (feed.kind) {
    case "live":
    case "lost":
      return feed.snapshot.coordinatorThreadId === null ? "none" : feed.kind;
    case "unavailable":
      return feed.reason === "no-permission" ? "waiting" : "none";
    case "failed":
      return "waiting";
    case "loading":
      return connection?.phase === "connected" || connection?.phase === "connecting"
        ? "loading"
        : "waiting";
  }
}

// A first retry is not a failure yet, and waiting for approval never is.
const hasFailed = (connection: CoordinatorTileProps["connection"]) =>
  connection !== null &&
  !connection.awaitingApproval &&
  (connection.phase === "error" ||
    connection.phase === "offline" ||
    (connection.phase === "reconnecting" && connection.error !== null));

function Line({ className, children }: { className?: string; children: ReactNode }) {
  return <span className={cn("flex min-w-0 items-center gap-1.5", className)}>{children}</span>;
}

function useAskWords(ask: ThreadAsk): string {
  const gt = useGT();
  if (ask.text !== null) return ask.text;
  switch (ask.kind) {
    case "question":
    case "possible-question":
      return gt`Waiting for your answer`;
    case "approval":
      return gt`Waiting for approval`;
    case "action":
      return gt`Waiting for your action`;
    case "request":
      return gt`Waiting on a request`;
    case "decision":
      return gt`Waiting for your decision`;
    case "failed":
      return gt`Run failed`;
  }
}

function Question({ ask, nowMs }: { ask: ThreadAsk; nowMs: number }) {
  const gt = useGT();
  const m = useMessages();
  const words = useAskWords(ask);
  return (
    <>
      <ShieldQuestionIcon aria-hidden className="size-3.5 shrink-0 text-warning-foreground" />
      <span className="min-w-0 truncate text-sidebar-foreground" dir={textDirection(words)}>
        {words}
      </span>
      {ask.more > 0 ? <span className="shrink-0">{gt`+${{ count: ask.more }} more`}</span> : null}
      {ask.askedAt === null ? null : (
        <span className="ms-auto shrink-0 text-sidebar-foreground tabular-nums">
          {formatDuration(nowMs - Date.parse(ask.askedAt), m)}
        </span>
      )}
    </>
  );
}

export function CoordinatorTile(props: CoordinatorTileProps) {
  const { login, environmentId, feed, arrangement, nowMs, compact, expanded } = props;
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const id = useId();
  const state = tileState(props);
  const reported = state === "live" || state === "lost";
  const ask = reported ? (arrangement.coordinator?.ask ?? null) : null;
  const name = props.name ?? gt`Coordinator`;

  const loginLine = (slot: ReactNode) => (
    <Line className="h-5 text-xs text-secondary-label">
      <MonitorIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
      <span className="min-w-0 flex-1 truncate">{login}</span>
      {slot}
    </Line>
  );
  const nameLine = (words: string, end: ReactNode) => (
    <Line className="mt-1 h-5">
      <OrbitIcon aria-hidden className="size-4 shrink-0 text-icon-muted" />
      <span id={`${id}-name`} className="min-w-0 flex-1 truncate text-sm font-medium">
        {words}
      </span>
      {end}
    </Line>
  );
  const shellClassName =
    "relative flex w-full min-w-0 flex-col rounded-md px-(--sidebar-row-content-inset) py-2 text-sidebar-foreground select-none";

  if (state === "none") {
    return (
      <div data-coordinator-pinned="" data-coordinator-row={state}>
        <div className={cn(shellClassName, "h-19.5")}>
          {loginLine(null)}
          {nameLine(gt`No coordinator`, null)}
          <Line className="mt-0.5 h-4 text-xs">
            <InlineButton onClick={props.onOpenWorkspaceSettings}>
              {gt`Open workspace settings`}
            </InlineButton>
          </Line>
        </div>
      </div>
    );
  }

  const lostSince =
    state === "lost" && (feed.kind === "live" || feed.kind === "lost")
      ? (feed.lostSince ?? feed.receivedAt)
      : null;
  const offline = lostSince !== null && hasFailed(props.connection);
  const activityAt =
    state === "live" && arrangement.coordinator !== null
      ? resolveThreadActivityTimestamp(arrangement.coordinator.thread)
      : null;

  let slot: ReactNode = null;
  if (lostSince !== null) {
    const time = formatDayAwareTimestamp(
      lostSince.toISOString(),
      timestampFormat,
      nowMs,
      undefined,
      m,
    );
    slot = <span className="shrink-0 tabular-nums">{gt`as of ${{ time }}`}</span>;
  } else if (state === "live" && props.pill !== null) {
    slot = <LivePillBadge pill={props.pill} nowMs={nowMs} compact={compact} />;
  } else if (activityAt !== null) {
    slot = (
      <span className="shrink-0 tabular-nums">
        {formatDuration(nowMs - Date.parse(activityAt), m)}
      </span>
    );
  }

  const offlineWords =
    lostSince !== null && offline
      ? gt`Offline · ${{ duration: formatDuration(nowMs - lostSince.getTime(), m) }}`
      : null;
  let third: ReactNode = null;
  if (state === "waiting") {
    third = <span className="min-w-0 truncate">{gt`Waiting for first report`}</span>;
  } else if (ask !== null) {
    third = (
      <>
        <Question ask={ask} nowMs={nowMs} />
        {offlineWords === null ? null : (
          <span className={cn("shrink-0", ask.askedAt === null && "ms-auto")}>{offlineWords}</span>
        )}
      </>
    );
  } else if (offlineWords !== null) {
    third = (
      <>
        <UnlinkIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
        <span className="min-w-0 truncate">{offlineWords}</span>
      </>
    );
  }

  const count = reported ? arrangement.drivers.length : 0;
  const coordinator = arrangement.coordinator?.thread;
  const driverAsking = arrangement.waiting.some(
    ({ thread }) =>
      thread.environmentId === coordinator?.environmentId &&
      thread.source.overseenByThreadId === coordinator.id,
  );
  const foldLabel =
    driverAsking && !compact
      ? gt`${plural({ count }, { one: part`${{ count }} more driver`, other: part`${{ count }} more drivers` })}`
      : gt`${plural({ count }, { one: part`${{ count }} driver`, other: part`${{ count }} drivers` })}`;
  const height = third === null ? "h-15" : "h-19.5";

  return (
    <div data-coordinator-pinned="" data-coordinator-row={state} className="relative">
      {/* The link lies under the tile's content, so the fold button beside it is never nested. */}
      <Link
        to="/coordinator/$environmentId"
        params={{ environmentId: environmentId! }}
        data-sidebar-row="coordinator"
        draggable={false}
        aria-labelledby={`${id}-name`}
        aria-describedby={`${id}-login ${id}-third`}
        className="absolute inset-0 rounded-md outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[status=active]:bg-sidebar-row-active"
      />
      <div className={cn(shellClassName, "pointer-events-none", height)}>
        <span id={`${id}-login`}>{loginLine(slot)}</span>
        {nameLine(
          name,
          count === 0 ? null : (
            <Button
              variant="ghost-muted"
              size="micro"
              className="pointer-events-auto"
              aria-expanded={expanded}
              aria-controls={props.driverListId}
              onClick={props.onToggleDrivers}
            >
              {foldLabel}
              <ChevronDownIcon aria-hidden className={cn(!expanded && "-rotate-90")} />
            </Button>
          ),
        )}
        {third === null ? null : (
          <span id={`${id}-third`}>
            <Line className="mt-0.5 h-4 text-xs text-secondary-label">{third}</Line>
          </span>
        )}
      </div>
    </div>
  );
}
