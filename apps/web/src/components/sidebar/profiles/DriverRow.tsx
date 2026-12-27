import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import type {
  DriverFact,
  DriverSpend,
  LivePill,
} from "@t3tools/client-runtime/state/sidebar-profiles/live-facts";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { formatUsd } from "@t3tools/shared/usageFormat";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { useGT, useLocale, useMessages, part, plural } from "gt-react";
import { useState, type ReactNode } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { useProject } from "~/state/entities";
import { useProjectIconFallbacks } from "~/state/projects";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";

import { ProjectFavicon } from "../../ProjectFavicon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { splitTitleStatus } from "../rowLabels.logic";
import { LivePillBadge } from "./LivePillBadge";

const SHOWN_DRIVERS = 5;

export interface DriverRowItem {
  readonly thread: EnvironmentThreadShell;
  readonly pill: LivePill | null;
  readonly fact: DriverFact | null;
  readonly spend: DriverSpend | null;
}

export interface DriverFoldListProps {
  /** The fold button's `aria-controls`. */
  readonly id: string;
  readonly open: boolean;
  readonly drivers: ReadonlyArray<DriverRowItem>;
  readonly environmentId: EnvironmentId;
  readonly coordinatorThreadId: ThreadId;
  readonly nowMs: number;
  readonly compact: boolean;
}

const rowClassName =
  "block min-w-0 rounded-md px-(--sidebar-row-content-inset) outline-none select-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[status=active]:bg-sidebar-row-active";

const keyOf = ({ thread }: DriverRowItem) =>
  scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

function RailItem({ last, children }: { last: boolean; children: ReactNode }) {
  return (
    <li className="relative list-none py-px ps-5">
      {/* One opacity group: two translucent lines would add up where the rail and elbow meet. */}
      <span
        aria-hidden
        className="pointer-events-none absolute start-3 -top-px bottom-0 w-2 text-sidebar-foreground opacity-20"
      >
        {last ? null : <span className="absolute inset-y-0 start-0 border-s border-current" />}
        <span className="absolute start-0 top-0 h-[calc(--spacing(4.5)+1px)] w-full rounded-es border-s border-b border-current" />
      </span>
      {children}
    </li>
  );
}

function DriverRow({
  item: { thread, pill, fact, spend },
  nowMs,
  compact,
}: {
  item: DriverRowItem;
  nowMs: number;
  compact: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const { title } = splitTitleStatus(thread.title);
  const project = useProject(scopeProjectRef(thread.environmentId, thread.projectId));
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const iconFallbacks = useProjectIconFallbacks(project, groupingSettings);
  let words: string | null = null;
  switch (fact?.kind) {
    case "idle":
      words = gt`Draft · idle ${{ duration: formatDuration(nowMs - fact.sinceMs, m) }}`;
      break;
    case "parts":
      words = gt`${{ merged: fact.merged }} of ${plural({ total: fact.total }, { one: part`${{ total: fact.total }} branch`, other: part`${{ total: fact.total }} branches` })} merged`;
      break;
    case "blocker":
      words = fact.waitingOn.label;
      break;
    case "step":
      words = fact.text;
      break;
  }
  const cost =
    compact || spend === null
      ? null
      : `${spend.estimated ? "~" : ""}${formatUsd(spend.usd, locale)}`;
  const row = (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id))}
      data-sidebar-row={scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))}
      draggable={false}
      className={`${rowClassName} py-1.5`}
    >
      <span className="flex h-5 min-w-0 items-center gap-1.5">
        {project === null ? null : (
          <ProjectFavicon
            project={project}
            fallbackProjects={iconFallbacks}
            className="size-3.5 shrink-0"
          />
        )}
        <span
          className="min-w-0 flex-1 truncate text-sm text-sidebar-foreground"
          dir={textDirection(title)}
        >
          {title}
        </span>
        {pill === null ? null : <LivePillBadge pill={pill} nowMs={nowMs} compact={compact} />}
      </span>
      {words === null && cost === null ? null : (
        <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-secondary-label">
          <span className="min-w-0 truncate">{words}</span>
          {cost === null ? null : <span className="ms-auto shrink-0 tabular-nums">{cost}</span>}
        </span>
      )}
    </Link>
  );
  // The fact is cut to one line, and a blocker can run long.
  return words === null ? (
    row
  ) : (
    <Tooltip>
      <TooltipTrigger render={row} />
      <TooltipPopup side="right">{words}</TooltipPopup>
    </Tooltip>
  );
}

// Mounted only while the fold is open, so the held order starts over on every opening.
function OpenDrivers({
  drivers,
  environmentId,
  coordinatorThreadId,
  nowMs,
  compact,
}: Omit<DriverFoldListProps, "id" | "open">) {
  const gt = useGT();
  const [held, setHeld] = useState<ReadonlyArray<string>>([]);
  const byKey = new Map(drivers.map((item) => [keyOf(item), item]));
  const kept = held.filter((key) => byKey.has(key));
  const order = [...kept, ...[...byKey.keys()].filter((key) => !kept.includes(key))];
  if (order.length !== held.length || order.some((key, index) => key !== held[index])) {
    setHeld(order);
  }
  const shown = order.slice(0, SHOWN_DRIVERS);
  const hidden = order.length - shown.length;
  return (
    <>
      {shown.map((key, index) => {
        const item = byKey.get(key)!;
        return (
          <RailItem key={key} last={hidden === 0 && index === shown.length - 1}>
            <DriverRow item={item} nowMs={nowMs} compact={compact} />
          </RailItem>
        );
      })}
      {hidden === 0 ? null : (
        <RailItem last>
          <Link
            to="/coordinator/$environmentId"
            params={{ environmentId }}
            data-sidebar-row="coordinator-drivers-more"
            draggable={false}
            className={`${rowClassName} flex h-9 items-center text-sm text-sidebar-muted-foreground`}
            // The details card moves an open popover into its inline panel, so this opens either one.
            onClick={() =>
              useRightPanelStore
                .getState()
                .setThreadPanelOpen(
                  scopeThreadRef(environmentId, coordinatorThreadId),
                  "popover",
                  true,
                )
            }
          >
            {gt`+${{ count: hidden }} more`}
          </Link>
        </RailItem>
      )}
    </>
  );
}

export function DriverFoldList({ id, open, ...props }: DriverFoldListProps) {
  if (props.drivers.length === 0) return null;
  return (
    <ul id={id} hidden={!open} className="list-none">
      {open ? <OpenDrivers {...props} /> : null}
    </ul>
  );
}
