import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react";

import { cn } from "~/lib/utils";

import { STAGE_LABELS } from "../coordinator/coordinatorView.logic";

import { MAP_ASK_CLASS, MapSince, MapSlot, MapTitle } from "./ChatMapCard";
import { mapReportAtom } from "./liveMapAtoms";
import { MAP_TARGET, type MapCard, type MapCardProps } from "./mapCard";

function ReportCard({ id, node, children }: MapCardProps) {
  const gt = useGT();
  const m = useMessages();
  const report = useAtomValue(mapReportAtom(id.slice("report:".length)));
  // Why the row is marked, or why it is not moving.
  const held = report?.question
    ? gt`Has a question`
    : report?.stage === "blocked" || report?.stage === "paused"
      ? m(STAGE_LABELS[report.stage])
      : null;
  return (
    <>
      <div
        {...MAP_TARGET}
        className={cn(
          "flex min-w-0 items-center gap-2.5 rounded-lg px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          node.needsYou && MAP_ASK_CLASS,
        )}
      >
        <MapSlot />
        <span className="min-w-0 flex-1">
          <MapTitle text={report?.title} className="block text-foreground leading-5" />
          {report ? (
            <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-xs leading-4.5">
              {held ? (
                <>
                  <span className="shrink-0 text-foreground">{held}</span>
                  <span aria-hidden>·</span>
                </>
              ) : null}
              <span className="shrink-0 whitespace-nowrap">
                {gt`Reported`} <MapSince atMs={Date.parse(report.reportedAt)} />
              </span>
              <span aria-hidden>·</span>
              <span className="truncate">{report.environmentLabel}</span>
            </span>
          ) : null}
        </span>
      </div>
      <div className="ps-7">{children}</div>
    </>
  );
}

export const reportCard: MapCard = { Card: ReportCard };
