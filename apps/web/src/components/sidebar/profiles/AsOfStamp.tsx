import { useGT, useMessages } from "gt-react";
import { ClockIcon } from "lucide-react";

import { useNowMinute } from "~/hooks/useNowMinute";
import { usePrimarySettings } from "~/hooks/useSettings";
import { formatDayAwareTimestamp } from "~/timestampFormat";

/** Stands where a row's age or status does while its login is out of contact. */
export function AsOfStamp({ since }: { since: Date }) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const nowMs = Date.parse(`${useNowMinute()}:00Z`);
  const time = formatDayAwareTimestamp(since.toISOString(), timestampFormat, nowMs, undefined, m);
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-secondary-label text-xs tabular-nums">
      <ClockIcon aria-hidden className="size-3" />
      <span className="sr-only">{gt`as of ${{ time }}`}</span>
      <span aria-hidden>{time}</span>
    </span>
  );
}
