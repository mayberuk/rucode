import type { LivePill } from "@t3tools/client-runtime/state/sidebar-profiles/live-facts";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react";

import { Badge } from "../../ui/badge";
import { Spinner } from "../../ui/spinner";

export function LivePillBadge({
  pill,
  nowMs,
  compact,
}: {
  pill: LivePill;
  nowMs: number;
  compact: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const label = pill.kind === "gate" ? gt`Gate` : gt`CI`;
  const duration =
    compact || pill.startedAtMs === null ? null : formatDuration(nowMs - pill.startedAtMs, m);
  return (
    <Badge variant="outline" data-live-pill={pill.kind}>
      <Spinner size="xs" role="presentation" aria-label={undefined} aria-hidden />
      <span className="tabular-nums">{duration === null ? label : `${label} · ${duration}`}</span>
    </Badge>
  );
}
