import { useAtomValue } from "@effect/atom-react";
import { useGT } from "gt-react";

import { cn } from "~/lib/utils";

import { MAP_ASK_CLASS, MapSince, MapSlot, MapTitle } from "./ChatMapCard";
import { mapReportAtom } from "./liveMapAtoms";
import { MAP_TARGET, type MapCard, type MapCardProps } from "./mapCard";

function ReportCard({ id, node }: MapCardProps) {
  const gt = useGT();
  const report = useAtomValue(mapReportAtom(id.slice("report:".length)));
  return (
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
            <span className="shrink-0 whitespace-nowrap">
              {gt`Reported`} <MapSince atMs={Date.parse(report.reportedAt)} />
            </span>
            <span aria-hidden>·</span>
            <span className="truncate">{report.environmentLabel}</span>
          </span>
        ) : null}
      </span>
    </div>
  );
}

export const reportCard: MapCard = { Card: ReportCard };
