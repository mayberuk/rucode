import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { CoordinatorThreadRecord, EnvironmentId } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, ClockIcon, MessageSquareIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { buildThreadRouteParams } from "~/threadRoutes";

import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { runMark, waitDatum, type SettledFeed } from "./coordinatorView.logic";
import { UnknownSince } from "./UnknownSince";

interface HelperStateProps {
  readonly record: CoordinatorThreadRecord;
  readonly now: Date;
  readonly ageClassName?: string;
}

export function HelperActivity({ record, now, ageClassName }: HelperStateProps) {
  const gt = useGT();
  const m = useMessages();
  const running = record.helper?.running === true;
  const since = running ? record.link.createdAt : (record.lastHeardAt ?? record.link.createdAt);
  return (
    <>
      <span data-helper-state={running ? "working" : "idle"} className="truncate">
        {running
          ? gt({ context: "a coordinator helper thread that is running" })`Working`
          : gt({ context: "a coordinator helper thread that is not running" })`Idle`}
      </span>
      <span className={cn("shrink-0 tabular-nums", ageClassName)}>
        {formatDuration(now.getTime() - Date.parse(since), m)}
      </span>
    </>
  );
}

export function HelperRunState({ feed, ...props }: HelperStateProps & { feed: SettledFeed }) {
  const gt = useGT();
  const m = useMessages();
  const { record, now } = props;
  if (runMark(record, feed, now) !== "needs-you") return <HelperActivity {...props} />;
  const wait = waitDatum(record, feed, now);
  if (wait.kind === "unknown") return <UnknownSince since={wait.since} source={wait.source} />;
  return (
    <span
      data-helper-state="waiting"
      className="flex min-w-0 flex-1 items-center gap-1.5 text-warning-foreground"
    >
      <ClockIcon aria-hidden className="size-3 shrink-0" />
      <span className="truncate">{wait.label ?? gt`Needs you`}</span>
      <span className="ms-auto shrink-0 tabular-nums">
        {formatDuration(now.getTime() - Date.parse(wait.since), m)}
      </span>
    </span>
  );
}

export function OpenThreadButton({
  record,
  environmentId,
}: {
  readonly record: CoordinatorThreadRecord;
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Open ${{ title: record.title }}`}
            onClick={() =>
              void navigate({
                to: "/$environmentId/$threadId",
                params: buildThreadRouteParams(scopeThreadRef(environmentId, record.threadId)),
              })
            }
          />
        }
      >
        <ArrowUpRightIcon />
      </TooltipTrigger>
      <TooltipPopup>{gt`Open thread`}</TooltipPopup>
    </Tooltip>
  );
}

export function HelperRow({
  record,
  feed,
  now,
  environmentId,
}: {
  readonly record: CoordinatorThreadRecord;
  readonly feed: SettledFeed;
  readonly now: Date;
  readonly environmentId: EnvironmentId;
}) {
  return (
    <div
      data-helper-row={record.threadId}
      className="group/row relative min-w-0 rounded-lg hover:bg-foreground/5"
    >
      <div className="flex min-h-11 flex-col justify-center gap-1 px-2.5 py-1.5">
        <div className="flex min-w-0 items-center gap-2 group-focus-within/row:pe-7 group-hover/row:pe-7 pointer-coarse:pe-7">
          <MessageSquareIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
          <Tooltip>
            <TooltipTrigger
              render={<span className="truncate text-sm text-foreground/85" tabIndex={0} />}
            >
              {record.title}
            </TooltipTrigger>
            <TooltipPopup>{record.title}</TooltipPopup>
          </Tooltip>
        </div>
        <div className="flex min-w-0 items-center gap-1.5 ps-5 text-xs text-muted-foreground">
          {feed.kind === "lost" ? (
            <UnknownSince
              since={record.lastHeardAt ?? record.status.observedAt}
              source={record.status.source}
            />
          ) : (
            <HelperRunState record={record} feed={feed} now={now} ageClassName="ms-auto" />
          )}
        </div>
      </div>
      <span className="absolute end-1 top-1 z-[2] flex opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 pointer-coarse:opacity-100">
        <OpenThreadButton record={record} environmentId={environmentId} />
      </span>
    </div>
  );
}
