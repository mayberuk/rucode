import type { PluginInitiativePart } from "@t3tools/contracts";
import { useGT, plural, part as gtPart } from "gt-react";
import { useState } from "react";

import { Badge } from "~/components/ui/badge";
import { cn } from "~/lib/utils";
import { formatElapsedDurationLabel } from "~/timestampFormat";

import {
  branchStopped,
  failedCheckCount,
  failedPhase,
  formatCost,
  mergeRequestLabel,
  phaseSummary,
  stepSummary,
} from "./board.logic";
import { PART_STATUS_LOOK, PHASE_SEGMENT_CLASS, PHASE_STATE_LOOK } from "./boardLook";

export function usePartStatusText(): (part: PluginInitiativePart) => string {
  const gt = useGT();
  return (part) => {
    if (branchStopped(part))
      return gt({ context: "a branch that started and stopped" })`Not running`;
    switch (part.status) {
      case "planned":
        return gt`Planned`;
      case "briefed":
        return gt`Briefed`;
      case "specced":
        return part.phases.length === 0
          ? gt`Plan written`
          : gt`Plan written · ${plural({ count: part.phases.length }, { one: gtPart`${{ count: part.phases.length }} task`, other: gtPart`${{ count: part.phases.length }} tasks` })}`;
      case "queued":
        return gt`Up next`;
      case "running": {
        const step = stepSummary(part.phases);
        const current = part.phases.findIndex(({ state }) => state === "running");
        const unfinished = part.phases.findIndex(({ state }) => state !== "done");
        const total = part.phases.length;
        const index = current >= 0 ? current + 1 : unfinished >= 0 ? unfinished + 1 : total;
        const failed = failedPhase(part.phases);
        if (step !== null) {
          return failed === null
            ? gt`Running · step ${{ current: step.current }} of ${{ total: step.total }}`
            : gt`Running · step ${{ current: step.current }} of ${{ total: step.total }} · task ${{ failed: failed.index }} failed`;
        }
        if (index === 0) return gt`Running`;
        if (failed === null) return gt`Running · task ${{ index }} of ${{ total }}`;
        return failed.index === index
          ? gt`Running · task ${{ index }} of ${{ total }} failed`
          : gt`Running · task ${{ index }} of ${{ total }} · task ${{ failed: failed.index }} failed`;
      }
      case "gating":
        return gt`Running the gate`;
      case "gate-fail": {
        const count = failedCheckCount(part.gate);
        const attempt = phaseSummary(part.phases).attempt;
        const failure =
          count === 0
            ? gt`Gate failed`
            : gt`${plural({ count }, { "=1": "One gate check failing", other: gtPart`${{ count }} gate checks failing` })}`;
        return attempt !== null && attempt >= 2
          ? gt`${{ failure }} · attempt ${{ attempt }}`
          : failure;
      }
      case "gate-pass":
        return gt`Gate passed`;
      case "mr-open":
        return gt`MR open`;
      case "merged":
        return gt`Merged`;
    }
  };
}

function PartMergeRequest({ part }: { readonly part: PluginInitiativePart }) {
  const gt = useGT();
  const { mergeRequest, status } = part;
  if (mergeRequest !== null) {
    const label = mergeRequestLabel(mergeRequest);
    return mergeRequest.url ? (
      <a
        href={mergeRequest.url}
        target="_blank"
        rel="noreferrer"
        className="relative truncate text-xs text-info-foreground hover:underline"
      >
        {label}
      </a>
    ) : (
      <span className="truncate text-xs text-muted-foreground group-hover/part-row:text-foreground/80">
        {label}
      </span>
    );
  }
  return (
    <span className="truncate text-xs text-muted-foreground group-hover/part-row:text-foreground/80">
      {status === "running" || status === "gating" || status === "gate-fail"
        ? gt`MR after gate`
        : null}
    </span>
  );
}

export function PartRow({
  part,
  now,
  onOpen,
}: {
  readonly part: PluginInitiativePart;
  readonly now: string;
  readonly onOpen: (partId: string) => void;
}) {
  const gt = useGT();
  const status = usePartStatusText()(part);
  const [mountedStatus] = useState(part.status);
  const [statusChanged, setStatusChanged] = useState(false);
  const animate = statusChanged || part.status !== mountedStatus;
  if (animate && !statusChanged) setStatusChanged(true);

  const title = part.title || part.id;
  const { done, total } = phaseSummary(part.phases);
  const phaseFailed = failedPhase(part.phases) !== null;
  const failing = part.status === "gate-fail" || phaseFailed;
  const { icon: StatusIcon, className: iconColor } =
    part.status === "running" && phaseFailed
      ? PHASE_STATE_LOOK.failed
      : PART_STATUS_LOOK[part.status];
  const cost = formatCost(part.cost);
  const age =
    part.lastEventAt === null ? "" : formatElapsedDurationLabel(part.lastEventAt, Date.parse(now));
  const ageText = age === "just now" ? gt`just now` : age;

  return (
    <div
      role="group"
      aria-label={gt`${{ part: title }}, ${{ status }}`}
      className="group/part-row relative isolate grid h-9 grid-cols-[16px_minmax(0,1fr)_minmax(0,1.15fr)_64px_84px_88px] items-center gap-x-2.5 rounded-md px-2.5 hover:bg-accent max-sm:grid-cols-[16px_minmax(0,1fr)_64px_72px]"
    >
      <StatusIcon
        key={part.status}
        aria-hidden
        className={cn(
          "size-4",
          iconColor,
          animate &&
            "transition-[opacity,scale] duration-150 ease-out motion-safe:starting:opacity-0 motion-safe:starting:scale-50 motion-reduce:transition-none",
        )}
      />
      <button
        type="button"
        aria-label={gt`${{ title }}, ${{ status }}. Open details`}
        className="flex min-w-0 items-center gap-1.5 text-start text-sm text-foreground/90 outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
        onClick={(event) => {
          // Safari does not focus buttons on click, so the sheet needs an explicit return target.
          event.currentTarget.focus({ preventScroll: true });
          onOpen(part.id);
        }}
      >
        <span className="truncate">{title}</span>
        {failing ? (
          <span className="shrink-0 text-xs text-destructive-foreground sm:hidden">
            {gt`Failed`}
          </span>
        ) : null}
      </button>
      {failing ? (
        <Badge
          variant="error"
          className="pointer-events-none max-w-full justify-self-start max-sm:hidden"
        >
          <span className="truncate">{status}</span>
        </Badge>
      ) : (
        <span className="truncate text-xs text-muted-foreground group-hover/part-row:text-foreground/80 max-sm:hidden">
          {status}
        </span>
      )}
      {total === 0 ? (
        <span aria-hidden />
      ) : (
        <div
          role="img"
          aria-label={gt`${{ done }} of ${{ total }} tasks done`}
          className="flex items-center gap-1.5"
        >
          <div className="flex w-16 min-w-0 gap-0.5">
            {part.phases.map(({ id, state }) => (
              <span
                key={id}
                className={cn(
                  "h-1 max-w-[9px] min-w-0 flex-1 rounded-full transition-colors duration-300 ease-out motion-reduce:transition-none",
                  PHASE_SEGMENT_CLASS[state],
                )}
              />
            ))}
          </div>
          <span className="shrink-0 text-2xs tabular-nums text-muted-foreground group-hover/part-row:text-foreground/80">
            {gt`${{ done }}/${{ total }}`}
          </span>
        </div>
      )}
      <PartMergeRequest part={part} />
      <span className="truncate text-end text-xs tabular-nums text-muted-foreground group-hover/part-row:text-foreground/80 max-sm:hidden">
        {cost && ageText ? gt`${{ cost }} · ${{ age: ageText }}` : cost || ageText}
      </span>
      {animate ? (
        <span
          key={`tint-${part.status}`}
          aria-hidden
          className="pointer-events-none absolute inset-0 -z-10 rounded-md bg-accent opacity-0 transition-opacity duration-1000 ease-out starting:opacity-100 motion-reduce:hidden"
        />
      ) : null}
    </div>
  );
}
