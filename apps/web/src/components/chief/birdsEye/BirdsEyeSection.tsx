import { ChevronRightIcon, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "../../../lib/utils";
import { ThreadDetailsControl } from "../../chat/ThreadDetailsControl";
import { Skeleton } from "../../ui/skeleton";

/**
 * A titled group of lines. Without `onToggle` it is always open; `lead` puts the chevron first,
 * as the large size's folded groups do.
 */
export function BirdsEyeSection({
  icon: Icon,
  iconClassName = "text-icon-muted",
  title,
  count,
  summary,
  open = true,
  onToggle,
  lead = false,
  action,
  loading = false,
  empty = false,
  indent = false,
  children,
}: {
  icon?: LucideIcon;
  iconClassName?: string;
  title: string;
  count?: number | string | undefined;
  summary?: ReactNode;
  open?: boolean;
  onToggle?: (() => void) | undefined;
  lead?: boolean;
  action?: ReactNode;
  loading?: boolean;
  empty?: boolean;
  /** Lines up lines that have no icon with the title. */
  indent?: boolean;
  children: ReactNode;
}) {
  const heading = (
    <>
      {lead ? (
        <ChevronRightIcon
          aria-hidden
          className={cn("size-4 shrink-0 text-icon-muted", open && "rotate-90")}
        />
      ) : Icon ? (
        <Icon aria-hidden className={cn("size-4 shrink-0", iconClassName)} />
      ) : null}
      <span className="max-w-full shrink-0 truncate">{title}</span>
      {loading || count === undefined ? null : (
        <span className="text-xs font-normal text-muted-foreground tabular-nums">{count}</span>
      )}
      <span className="ms-auto min-w-0 truncate ps-2 text-xs font-normal text-muted-foreground tabular-nums">
        {open ? null : summary}
      </span>
      {onToggle && !lead ? (
        <ChevronRightIcon
          aria-hidden
          className={cn("size-3.5 shrink-0 text-muted-foreground", open && "rotate-90")}
        />
      ) : null}
    </>
  );
  return (
    <section
      aria-label={title}
      className={cn(
        "flex flex-col rounded-xl",
        open && onToggle && !lead && "bg-foreground/[0.035]",
      )}
    >
      <div className="flex items-center gap-1">
        {onToggle ? (
          <ThreadDetailsControl
            variant="ghost"
            aria-expanded={open}
            onClick={onToggle}
            className="min-w-0 flex-1 pointer-coarse:h-11"
          >
            {heading}
          </ThreadDetailsControl>
        ) : (
          <h2 className="flex h-8 min-w-0 flex-1 items-center gap-2.5 px-2.5 text-sm font-medium text-foreground/90">
            {heading}
          </h2>
        )}
        {action}
      </div>
      {open ? (
        <div className={cn("flex flex-col pb-1.5", indent && "ps-6.5")}>
          {loading && empty ? (
            <div role="status" className="flex flex-col gap-2 px-2.5 py-2">
              <Skeleton className="h-4 w-3/4" />
              <Skeleton className="h-4 w-1/2" />
            </div>
          ) : null}
          {children}
        </div>
      ) : null}
    </section>
  );
}
