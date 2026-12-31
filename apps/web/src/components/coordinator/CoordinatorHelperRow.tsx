import type { CoordinatorThreadRecord } from "@t3tools/contracts/coordinator";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react";

import { cn } from "~/lib/utils";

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
