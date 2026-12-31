import type { CoordinatorSource } from "@t3tools/contracts/coordinator";
import { useGT, useMessages } from "gt-react";
import { SignalZeroIcon } from "lucide-react";

import { usePrimarySettings } from "~/hooks/useSettings";
import { formatDayAwareTimestamp } from "~/timestampFormat";

import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SOURCE_LABELS } from "./coordinatorView.logic";

export function UnknownSince({
  since,
  source,
}: {
  readonly since: string;
  readonly source: CoordinatorSource;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const time = formatDayAwareTimestamp(since, timestampFormat, undefined, undefined, m);
  const sourceName = m(SOURCE_LABELS[source]);

  return (
    <Tooltip>
      <TooltipTrigger
        delay={200}
        render={
          <span
            data-unknown-since=""
            tabIndex={0}
            className="inline-flex items-center gap-1 text-xs whitespace-nowrap text-muted-foreground"
          />
        }
      >
        <SignalZeroIcon aria-hidden className="size-3.5 shrink-0 text-icon-muted" />
        <span className="tabular-nums">{gt`since ${{ time }}`}</span>
      </TooltipTrigger>
      <TooltipPopup>{gt`No word from ${{ source: sourceName }} since ${{ time }}`}</TooltipPopup>
    </Tooltip>
  );
}
