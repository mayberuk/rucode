import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { CoordinatorStage, CoordinatorThreadRecord } from "@t3tools/contracts/coordinator";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { plural, part, useGT, useMessages } from "gt-react";
import {
  AlarmClockIcon,
  BotIcon,
  ClockIcon,
  InboxIcon,
  PauseIcon,
  SignalZeroIcon,
} from "lucide-react";
import type { ReactNode } from "react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { useProject } from "~/state/entities";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import {
  helpersText,
  runStageLabel,
  showFact,
  STAGE_LABELS,
  type CoordinatorFeed,
  type CoordinatorRun,
  type SettledFeed,
} from "../coordinator/coordinatorView.logic";
import { HelperActivity } from "../coordinator/CoordinatorHelperRow";
import { StageTrack } from "../coordinator/StageTrack";
import { UnknownSince } from "../coordinator/UnknownSince";
import { ProjectFavicon } from "../ProjectFavicon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ScrollArea } from "../ui/scroll-area";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  callsBadgeTooltip,
  callsNeedingYou,
  coordinatorCardDatum,
  coordinatorCardRows,
  overseenCount,
  type CardDatum,
} from "./coordinatorSidebar.logic";

const TRACK_STAGES = [
  "planning",
  "building",
  "testing",
  "in-review",
  "ready-to-merge",
  "shipping",
] as const satisfies ReadonlyArray<CoordinatorStage>;
const PIPS_MAX = 8;

function useCardFormat(now: Date) {
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  return {
    time: (iso: string) =>
      formatDayAwareTimestamp(iso, timestampFormat, now.getTime(), undefined, m),
    elapsed: (iso: string) => formatDuration(now.getTime() - Date.parse(iso), m),
  };
}

function CoordinatorCallsBadge({ count }: { readonly count: number }) {
  const m = useMessages();
  if (count <= 0) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={<Badge size="sm" variant="warning" data-calls-badge="" className="shrink-0" />}
      >
        <InboxIcon aria-hidden />
        {count > 99 ? "99+" : String(count)}
      </TooltipTrigger>
      <TooltipPopup>{callsBadgeTooltip(count, m)}</TooltipPopup>
    </Tooltip>
  );
}

function StageKey() {
  const gt = useGT();
  const m = useMessages();
  const names = TRACK_STAGES.map((stage) => m(STAGE_LABELS[stage])).join(", ");
  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          <span
            data-stage-key=""
            className="flex w-fit items-center gap-2 px-3 pb-2 text-2xs text-muted-foreground"
          />
        }
      >
        <span>{gt({ context: "first stage on the coordinator's stage key" })`Plan`}</span>
        <span aria-hidden className="inline-flex items-center gap-0.5">
          {TRACK_STAGES.map((stage) => (
            <span key={stage} className="h-1 w-2 rounded-xs bg-foreground/12" />
          ))}
        </span>
        <span>{gt({ context: "last stage on the coordinator's stage key" })`Ship`}</span>
      </TooltipTrigger>
      <TooltipPopup>{gt`Stages: ${{ names }}`}</TooltipPopup>
    </Tooltip>
  );
}

function Datum({ datum, now }: { readonly datum: CardDatum; readonly now: Date }) {
  const gt = useGT();
  const format = useCardFormat(now);
  const shared = "flex h-4 min-w-0 items-center gap-1.5 text-xs tabular-nums";
  switch (datum.kind) {
    case "waiting":
      return (
        <span data-datum="waiting" className={cn(shared, "text-warning-foreground")}>
          <ClockIcon aria-hidden className="size-3 shrink-0" />
          <span className="truncate">{datum.label ?? gt`Needs you`}</span>
          <span className="shrink-0">{format.elapsed(datum.since)}</span>
        </span>
      );
    case "no-word":
      return (
        <Tooltip>
          <TooltipTrigger
            delay={200}
            render={<span data-datum="no-word" className={cn(shared, "text-warning-foreground")} />}
          >
            <SignalZeroIcon aria-hidden className="size-3 shrink-0" />
            {format.elapsed(datum.since)}
          </TooltipTrigger>
          <TooltipPopup>{gt`No word since ${{ time: format.time(datum.since) }}`}</TooltipPopup>
        </Tooltip>
      );
    case "progress": {
      const { done, total } = datum;
      return (
        <span data-datum="progress" className={cn(shared, "text-muted-foreground")}>
          {total <= PIPS_MAX ? (
            <span aria-hidden className="inline-flex items-center gap-0.75">
              {Array.from({ length: total }, (_, index) => (
                <span
                  key={index}
                  data-pip={index < done ? "on" : "off"}
                  className={cn(
                    "size-1.5 rounded-full",
                    index < done ? "bg-foreground/70" : "bg-muted-foreground/25",
                  )}
                />
              ))}
            </span>
          ) : null}
          <span>{`${done}/${total}`}</span>
        </span>
      );
    }
    case "hold":
      return (
        <span data-datum="hold" className={cn(shared, "text-muted-foreground")}>
          <PauseIcon aria-hidden className="size-3 shrink-0 text-icon-muted" />
          {format.time(datum.until)}
        </span>
      );
    case "due": {
      const time = format.time(datum.at);
      return (
        <span data-datum="due" className={cn(shared, "text-muted-foreground")}>
          <AlarmClockIcon aria-hidden className="size-3 shrink-0 text-icon-muted" />
          {datum.estimate ? gt({ context: "an estimated time, about 14:45" })`~${{ time }}` : time}
        </span>
      );
    }
    case "unknown":
      return (
        <span data-datum="unknown" className={shared}>
          <UnknownSince since={datum.since} source={datum.source} />
        </span>
      );
    case "none":
      return null;
  }
}

function CardRow({
  run,
  feed,
  now,
  environmentId,
  onOpen,
}: {
  readonly run: CoordinatorRun;
  readonly feed: SettledFeed;
  readonly now: Date;
  readonly environmentId: EnvironmentId;
  readonly onOpen: (record: CoordinatorThreadRecord) => void;
}) {
  const m = useMessages();
  const { record, helpers } = run;
  const project = useProject(scopeProjectRef(environmentId, record.projectId));
  const stage = showFact(record.stage, feed, now);
  return (
    <div
      data-card-row={record.threadId}
      className="relative rounded-lg px-3 py-2 hover:bg-foreground/6"
    >
      <div className="flex h-4.5 min-w-0 items-center gap-2 text-sm text-foreground/85">
        <span className="flex size-4 shrink-0 items-center">
          {project === null ? null : <ProjectFavicon project={project} className="size-4" />}
        </span>
        <button
          type="button"
          onClick={() => onOpen(record)}
          className="min-w-0 flex-1 truncate text-start outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
        >
          {record.title}
        </button>
        {record.helper != null && feed.kind === "live" ? (
          <span className="ms-auto flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
            <HelperActivity record={record} now={now} />
          </span>
        ) : (
          // The step text sits under the track, over the datum line, so the title keeps its width.
          <span className="relative z-[1] ms-auto shrink-0 [&_[data-stage-description]]:absolute [&_[data-stage-description]]:end-0 [&_[data-stage-description]]:top-full [&_[data-stage-description]]:mt-1 [&_[data-stage-description]]:max-w-46">
            <StageTrack
              stage={stage}
              stageLabel={
                stage.kind === "known" ? runStageLabel(record, stage.value.stage) : undefined
              }
              size="card"
              showStepOnHover
            />
          </span>
        )}
      </div>
      <div className="mt-0.75 flex min-h-4 min-w-0 items-center gap-3 ps-6">
        <Datum datum={coordinatorCardDatum(run, feed, now)} now={now} />
        {helpers.length > 0 ? (
          <span
            data-card-helpers={helpers.length}
            className="flex h-4 shrink-0 items-center gap-1.5 text-xs text-muted-foreground tabular-nums"
          >
            <BotIcon aria-hidden className="size-3 shrink-0 text-icon-muted" />
            {helpersText(helpers.length, m)}
          </span>
        ) : null}
      </div>
    </div>
  );
}

export function SidebarCoordinatorCard({
  name,
  feed,
  now,
  environmentId,
  model,
  onOpenThread,
  onReview,
}: {
  readonly feed: CoordinatorFeed;
  readonly now: Date;
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly model: string | null;
  readonly onOpenThread: (record: CoordinatorThreadRecord) => void;
  readonly onReview: () => void;
}) {
  const gt = useGT();
  const settled = feed.kind === "live" || feed.kind === "lost" ? feed : null;
  const runs = settled === null ? 0 : overseenCount(settled);
  const runCount = gt`${plural({ count: runs }, { one: part`${{ count: runs }} run`, other: part`${{ count: runs }} runs` })}`;
  const vouched = feed.kind === "live";
  const counted = vouched ? runCount : null;
  const meta =
    settled === null
      ? null
      : model === null
        ? counted
        : counted === null
          ? model
          : `${model} · ${counted}`;

  let list: ReactNode = null;
  if (settled !== null && runs === 0) {
    list = (
      <p data-card-empty="" className="px-3 pb-1 text-xs text-muted-foreground">
        {gt`Nothing to oversee yet. Threads you hand to the coordinator are listed here.`}
      </p>
    );
  } else if (settled !== null) {
    const { attention, rest } = coordinatorCardRows(settled, now);
    const row = (run: CoordinatorRun) => (
      <CardRow
        key={run.record.threadId}
        run={run}
        feed={settled}
        now={now}
        environmentId={environmentId}
        onOpen={onOpenThread}
      />
    );
    list = (
      <>
        {attention.length + rest.length > 0 ? <StageKey /> : null}
        {/* About ten rows, fewer in a short window, so Review stays on screen. */}
        <ScrollArea scrollFade className="h-auto max-h-[min(35rem,60dvh)]">
          <div className="flex flex-col gap-0.5">
            {attention.map(row)}
            {attention.length > 0 && rest.length > 0 ? (
              <div role="separator" className="mx-3 my-1 h-px bg-foreground/8" />
            ) : null}
            {rest.map(row)}
          </div>
        </ScrollArea>
      </>
    );
  }
  const openCalls =
    settled === null
      ? 0
      : settled.snapshot.calls.counts.waitsForYou + settled.snapshot.calls.counts.toReview;

  return (
    <div data-coordinator-card="" className="flex w-80 flex-col px-2 py-2.5">
      <div className="flex items-baseline gap-2 px-3 pt-1 pb-3">
        <span className="min-w-0 truncate text-sm font-medium text-foreground">{name}</span>
        {meta === null ? null : (
          <span className="ms-auto truncate text-xs text-muted-foreground tabular-nums">
            {meta}
          </span>
        )}
      </div>
      {list}
      {settled !== null && (runs > 0 || openCalls > 0) ? (
        <>
          <div className="mx-2 mt-1 h-px bg-foreground/8" />
          <div className="flex items-center gap-2 px-3 pt-2">
            {vouched ? <CoordinatorCallsBadge count={callsNeedingYou(settled)} /> : null}
            <Button size="xs" variant="ghost" className="ms-auto" onClick={onReview}>
              {gt({ context: "open the coordinator's calls to review" })`Review`}
            </Button>
          </div>
        </>
      ) : null}
    </div>
  );
}
