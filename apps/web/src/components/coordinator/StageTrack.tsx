import type { StageValue } from "@t3tools/contracts/coordinator";
import { stageTrackPosition } from "@t3tools/shared/coordinator";
import { useGT, useMessages, type Msg } from "gt-react";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { usePrimarySettings } from "~/hooks/useSettings";
import { cn } from "~/lib/utils";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import {
  STAGE_LABELS,
  stageTrackModel,
  type ShownFact,
  type TrackFill,
} from "./coordinatorView.logic";

const SEGMENT_FILL: Record<TrackFill, string> = {
  past: "bg-foreground/35",
  current: "bg-foreground",
  future: "bg-foreground/12",
  hollow: "bg-transparent ring-1 ring-inset ring-foreground/70",
};

const TRACK_GAP = { row: "gap-0.5", card: "gap-1" } as const;

export function StageTrack({
  stage,
  stageLabel,
  size,
  showStepOnHover = false,
}: {
  readonly stage: ShownFact<StageValue>;
  readonly stageLabel?: string | Msg | undefined;
  readonly size: "row" | "card";
  readonly showStepOnHover?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const model = stageTrackModel(stage);
  const warnsCurrent = model.overlay === "blocked" || model.overlay === "fixing";

  let label: string;
  let description: string;
  if (model.stage === null) {
    const time = formatDayAwareTimestamp(
      model.unknownSince ?? "",
      timestampFormat,
      undefined,
      undefined,
      m,
    );
    label = gt`Stage unknown since ${{ time }}`;
    description = gt`unknown since ${{ time }}`;
  } else {
    const stageName = m(stageLabel ?? STAGE_LABELS[model.stage]);
    const { index, of } = stageTrackPosition(model.stage);
    const position = index + 1;
    label =
      model.step === null
        ? gt`${{ stage: stageName }}, stage ${{ position }} of ${{ of }}`
        : gt`${{ stage: stageName }}, ${{ step: model.step }}, stage ${{ position }} of ${{ of }}`;
    description = model.step === null ? stageName : `${stageName} · ${model.step}`;
  }

  return (
    <span className="group inline-flex items-center gap-2">
      <Tooltip>
        <TooltipTrigger
          render={<span />}
          role="img"
          tabIndex={0}
          aria-label={label}
          data-stage-track={model.stage === null ? "unknown" : "known"}
          className={cn(
            "inline-flex shrink-0 cursor-default items-center rounded-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
            TRACK_GAP[size],
          )}
        >
          {model.segments.map((fill, index) => {
            const warning = warnsCurrent && fill === "current";
            return (
              <span
                // oxlint-disable-next-line react/no-array-index-key -- six fixed positions on a track
                key={index}
                aria-hidden
                data-fill={fill}
                data-tone={warning ? "warning" : "normal"}
                className={cn("h-1 w-2.5 rounded-xs", warning ? "bg-warning" : SEGMENT_FILL[fill])}
              />
            );
          })}
        </TooltipTrigger>
        <TooltipPopup role="tooltip">{description}</TooltipPopup>
      </Tooltip>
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
