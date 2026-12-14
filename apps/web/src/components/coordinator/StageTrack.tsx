import type { StageValue } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import {
  STAGE_LABELS,
  stageTrackModel,
  type ShownFact,
  type TrackSegment,
} from "./coordinatorView.logic";

const SEGMENT_FILL: Record<TrackSegment["fill"], string> = {
  past: "bg-foreground/35",
  current: "bg-foreground",
  future: "bg-foreground/12",
  hollow: "bg-transparent ring-1 ring-inset ring-foreground/70",
};

const SEGMENT_SIZE = { row: "h-1 w-2", card: "h-1.5 w-4" } as const;
const TRACK_GAP = { row: "gap-0.5", card: "gap-1" } as const;

export function StageTrack({
  stage,
  size,
  showStepOnHover = false,
}: {
  readonly stage: ShownFact<StageValue>;
  readonly size: "row" | "card";
  readonly showStepOnHover?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const model = stageTrackModel(stage);

  const unknownSince =
    model.kind === "unknown"
      ? formatDayAwareTimestamp(model.since, timestampFormat, undefined, undefined, m)
      : null;
  const stageName = model.kind === "known" ? m(STAGE_LABELS[model.stage]) : null;

  let label: string;
  let description: string;
  if (model.kind === "unknown") {
    label = gt`Stage unknown since ${{ time: unknownSince }}`;
    description = gt`unknown since ${{ time: unknownSince }}`;
  } else {
    const position = model.position;
    const of = model.of;
    label =
      model.step === null
        ? gt`${{ stage: stageName }}, stage ${{ position }} of ${{ of }}`
        : gt`${{ stage: stageName }}, ${{ step: model.step }}, stage ${{ position }} of ${{ of }}`;
    description = model.step === null ? (stageName ?? "") : `${stageName} · ${model.step}`;
  }

  return (
    <span className="group inline-flex items-center gap-2">
      <span
        role="img"
        tabIndex={0}
        aria-label={label}
        data-stage-track={model.kind}
        className={cn(
          "inline-flex shrink-0 cursor-default items-center rounded-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70",
          TRACK_GAP[size],
        )}
      >
        {model.segments.map((segment, index) => (
          <span
            // oxlint-disable-next-line react/no-array-index-key -- six fixed positions on a track
            key={index}
            aria-hidden
            data-fill={segment.fill}
            data-tone={segment.tone}
            className={cn(
              "rounded-[1px]",
              SEGMENT_SIZE[size],
              segment.tone === "warning" && segment.fill === "current"
                ? "bg-warning"
                : SEGMENT_FILL[segment.fill],
            )}
          />
        ))}
      </span>
      {showStepOnHover ? (
        <span
          aria-hidden
          data-stage-description=""
          className="truncate text-xs text-muted-foreground opacity-0 transition-opacity duration-150 group-focus-within:opacity-100 group-hover:opacity-100"
        >
          {description}
        </span>
      ) : null}
    </span>
  );
}
