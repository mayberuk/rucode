import type { AccountPoolStateText } from "@t3tools/client-runtime/state/accountPoolText";

import { SharedTooltipTrigger } from "./ui/shared-tooltip";

/** The short form on screen, and the long one as its tooltip and for screen readers. */
export function AccountStateText({
  text,
  className,
  id,
}: {
  readonly text: Pick<AccountPoolStateText, "short" | "long">;
  readonly className?: string;
  readonly id?: string;
}) {
  return (
    <SharedTooltipTrigger
      label={text.long}
      render={<span id={id} dir="auto" className={className} />}
    >
      <span aria-hidden>{text.short}</span>
      <span className="sr-only">{text.long}</span>
    </SharedTooltipTrigger>
  );
}
