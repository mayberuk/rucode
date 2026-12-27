import type { ReactNode } from "react";
import { cn } from "~/lib/utils";

export function PluginCardShell({
  label,
  title,
  actions,
  children,
  className,
}: {
  label: string;
  title?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  className?: string | undefined;
}) {
  return (
    <section
      aria-label={label}
      className={cn(
        "rounded-lg bg-secondary dark:bg-input/20",
        "dark:[html[data-theme-id=t3-chat]_&]:not-[.border-primary]:plugin-card-edge",
        className,
      )}
    >
      {title != null || actions != null ? (
        <div className="flex items-center justify-between gap-2 rounded-t-lg px-3 py-2">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs font-medium text-foreground">
            {title}
          </div>
          {actions ? <div className="flex shrink-0 items-center gap-1">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}
