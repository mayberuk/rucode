import { ChevronDownIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { cn } from "../../lib/utils";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";

/** One closed line with a count that opens its list in place. */
export function ChiefFold({
  title,
  count,
  children,
}: {
  title: string;
  count: number;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section aria-label={title} className="flex flex-col">
      <ThreadDetailsControl
        variant="ghost"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="pointer-coarse:h-11"
      >
        <span className="min-w-0 flex-1 truncate">{title}</span>
        <span className="text-xs font-normal text-muted-foreground tabular-nums">{count}</span>
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3.5 shrink-0 text-muted-foreground", !open && "-rotate-90")}
        />
      </ThreadDetailsControl>
      {open ? <div className="flex flex-col pb-2">{children}</div> : null}
    </section>
  );
}
