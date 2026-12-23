import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { Popover, PopoverPopup, PopoverTrigger } from "~/components/ui/popover";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";
import { WorkLogButton, WorkLogRow } from "./WorkLog";

export function TimelineSystemDivider(props: {
  readonly label: string;
  readonly detail?: ReactNode | null;
  readonly centerDetail?: boolean;
  readonly tone?: "neutral" | "danger";
  readonly icon?: LucideIcon;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
  /** Opens `content` from the pill; takes precedence over `onAction`. */
  readonly popover?: { readonly accessibleName: string; readonly content: ReactNode };
}) {
  const Icon = props.icon;
  const danger = props.tone === "danger";
  // The slot stays without an icon so the text lines up with the work rows.
  const icon = (
    <span
      className={cn(
        "flex size-4 items-center justify-center",
        danger ? "text-destructive" : "text-icon-muted",
      )}
    >
      {Icon ? <Icon aria-hidden className="block size-4 shrink-0 stroke-2" /> : null}
    </span>
  );
  const inlineDetail = props.detail != null && typeof props.detail !== "string";
  const label = (
    <span
      className={cn(
        "flex min-w-0 flex-wrap gap-1.5",
        props.centerDetail ? "items-center" : "items-baseline",
        danger && "text-destructive",
        props.onAction && !danger && "group-hover/timeline-row:text-foreground",
      )}
    >
      <span className="max-w-full shrink-0">{props.label}</span>
      {props.detail ? (
        <span
          className={cn(
            "min-w-0 opacity-70",
            inlineDetail ? "inline-flex items-center" : "truncate",
          )}
        >
          {props.detail}
        </span>
      ) : null}
    </span>
  );
  const pillButtonClassName = cn(
    "min-w-0 cursor-pointer rounded-full border border-border/70 bg-background px-2.5 py-1 transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
    props.wrapDetail ? "text-center" : "flex items-center gap-1.5",
  );

  return (
<<<<<<< HEAD
    <div
      className={cn(
        "flex min-w-0 items-center gap-2 py-2 text-2xs text-muted-foreground",
        props.tone === "danger" && "text-destructive",
      )}
    >
      <span aria-hidden="true" className="h-px flex-1 bg-border/70" />
      {props.popover ? (
        <Popover>
          <PopoverTrigger
            render={
              <button
                type="button"
                aria-label={props.popover.accessibleName}
                className={cn(pillButtonClassName, "data-popup-open:bg-accent")}
              />
            }
          >
            {content}
          </PopoverTrigger>
          <PopoverPopup width="lg" padding="compact">
            {props.popover.content}
          </PopoverPopup>
        </Popover>
      ) : props.onAction ? (
=======
    <div className="py-1">
      {props.onAction ? (
>>>>>>> refs/upstream-sync/pin
        <SharedTooltipTrigger
          render={
            <WorkLogButton
              aria-label={props.actionLabel}
              onClick={props.onAction}
<<<<<<< HEAD
              className={pillButtonClassName}
=======
              icon={icon}
              label={label}
              wrapLabel
>>>>>>> refs/upstream-sync/pin
            />
          }
          label={props.actionLabel}
        />
      ) : (
        <WorkLogRow icon={icon} label={label} wrapLabel />
      )}
    </div>
  );
}
