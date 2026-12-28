import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { driverName } from "@t3tools/client-runtime/state/sidebar-profiles/arrange";
import type { ThreadAsk } from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import type {
  DriverFact,
  DriverSpend,
  LivePill,
} from "@t3tools/client-runtime/state/sidebar-profiles/live-facts";
import { formatUsd } from "@t3tools/shared/usageFormat";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { useGT, useLocale, useMessages, part, plural } from "gt-react";
import { MessageCircleQuestionIcon, TriangleAlertIcon } from "lucide-react";
import { type MouseEventHandler, type ReactNode, useState } from "react";

import { useClientSettings } from "~/hooks/useSettings";
import { useProject } from "~/state/entities";
import { useProjectIconFallbacks } from "~/state/projects";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";

import { ProjectFavicon } from "../../ProjectFavicon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { LivePillBadge } from "./LivePillBadge";

export interface DriverRowItem {
  readonly thread: EnvironmentThreadShell;
  readonly ask?: ThreadAsk | null;
  readonly onOpen?: MouseEventHandler<HTMLAnchorElement>;
  readonly troubled?: boolean;
  readonly pill: LivePill | null;
  readonly fact: DriverFact | null;
  readonly spend: DriverSpend | null;
}

export interface DriverFoldListProps {
  /** The fold button's `aria-controls`. */
  readonly id: string;
  readonly open: boolean;
  readonly drivers: ReadonlyArray<DriverRowItem>;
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
        className="pointer-events-none absolute start-4.5 -top-px bottom-0 w-2 text-sidebar-foreground opacity-20"
      >
        {last ? null : <span className="absolute inset-y-0 start-0 border-s border-current" />}
        <span className="absolute start-0 top-0 h-[calc(--spacing(4)+1px)] w-full rounded-es border-s border-b border-current" />
      </span>
      {children}
    </li>
  );
}

function DriverRow({
  item: { thread, pill, fact, spend, ask, troubled, onOpen },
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
  // Agent launches that pass a title set `titleRenamed` too, so the flag alone is not the person's.
  const written = thread.source.titleRenamed === true && thread.source.createdBy === "user";
  const title = driverName({ title: thread.title, label: written ? thread.title : null });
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
  if (ask != null) {
    words = ask.text ?? (ask.kind === "failed" ? gt`Run failed` : gt`Waiting on you`);
  } else if (troubled && fact?.kind !== "blocker") {
    words = gt`Run failed`;
  }
  const cost =
    compact || spend === null || pill !== null || ask != null || troubled
      ? null
      : `${spend.estimated ? "~" : ""}${formatUsd(spend.usd, locale)}`;
  const row = (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id))}
      data-sidebar-row={scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))}
      onClick={onOpen}
      draggable={false}
      className={`${rowClassName} py-1.5 any-pointer-coarse:min-h-11`}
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
      </span>
      {words === null && cost === null && pill === null ? null : (
        <span className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-secondary-label">
          {troubled ? (
            <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0 text-sidebar-foreground" />
          ) : ask != null ? (
            <MessageCircleQuestionIcon
              aria-hidden
              className="size-3.5 shrink-0 text-warning-foreground"
            />
          ) : null}
          <span className="min-w-0 flex-1 truncate">{words}</span>
          {pill === null ? null : <LivePillBadge pill={pill} nowMs={nowMs} compact={compact} />}
          {cost === null ? null : <span className="shrink-0 tabular-nums">{cost}</span>}
        </span>
      )}
    </Link>
  );
  return (
    <Tooltip>
      <TooltipTrigger render={row} />
      <TooltipPopup side="right">
        <span className="block" dir={textDirection(title)}>
          {title}
        </span>
        {words === null ? null : (
          <span className="block" dir={textDirection(words)}>
            {words}
          </span>
        )}
      </TooltipPopup>
    </Tooltip>
  );
}

// Unmounting the fold lets it take the latest priority order the next time it opens.
function OpenDrivers({ drivers, nowMs, compact }: Omit<DriverFoldListProps, "id" | "open">) {
  const [held, setHeld] = useState<ReadonlyArray<string>>([]);
  const byKey = new Map(drivers.map((item) => [keyOf(item), item]));
  const kept = held.filter((key) => byKey.has(key));
  const keptKeys = new Set(kept);
  const order = [...kept, ...[...byKey.keys()].filter((key) => !keptKeys.has(key))];
  if (order.length !== held.length || order.some((key, index) => key !== held[index])) {
    setHeld(order);
  }
  return order.map((key, index) => (
    <RailItem key={key} last={index === order.length - 1}>
      <DriverRow item={byKey.get(key)!} nowMs={nowMs} compact={compact} />
    </RailItem>
  ));
}

export function DriverFoldList({ id, open, ...props }: DriverFoldListProps) {
  if (props.drivers.length === 0) return null;
  return (
    <ul id={id} hidden={!open} className="list-none pb-1">
      {open ? <OpenDrivers {...props} /> : null}
    </ul>
  );
}
