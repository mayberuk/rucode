import { ChevronDownIcon, TrendingUpIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";

/** How far a bar falls short of its mark before it counts as behind, from the approved design. */
const BEHIND_POINTS = 10;

/** A bar filled to what is left, with a mark for how much of the time or work is left. */
export function LeftBar({
  icon,
  label,
  left,
  mark,
  value,
  note,
  over,
  trouble,
  onPress,
  expanded,
}: {
  icon?: ReactNode;
  label: string;
  left: number | null;
  mark: number | null;
  value: string;
  note?: string;
  /** Past the plan, and by how much; replaces `value`. */
  over?: string;
  /** Overrides the warning otherwise drawn when the bar is well short of its mark. */
  trouble?: boolean;
  onPress?: () => void;
  expanded?: boolean;
}) {
  const warned =
    over !== undefined ||
    (trouble ?? (left !== null && mark !== null && mark - left >= BEHIND_POINTS));
  const content = (
    <>
      {left === null && mark === null && over === undefined ? null : (
        <span
          aria-hidden
          data-slot="left-bar-track"
          className={cn(
            "pointer-events-none absolute inset-0 -z-10 overflow-hidden rounded-[inherit] bg-foreground/[0.035] dark:bg-foreground/[0.055]",
            over !== undefined && "bg-destructive/15 dark:bg-destructive/15",
          )}
        >
          {left === null ? null : (
            <span
              data-slot="left-bar-fill"
              className="absolute inset-y-0 start-0 bg-foreground/10"
              style={{ width: `${Math.max(0, Math.min(100, left))}%` }}
            />
          )}
          {mark === null ? null : (
            <span
              data-slot="left-bar-mark"
              data-mark={mark}
              className="absolute inset-y-0 w-px border-y-5 border-foreground/70"
              style={{ insetInlineStart: `clamp(3px, ${mark}%, calc(100% - 4px))` }}
            />
          )}
        </span>
      )}
      {icon}
      <span className="min-w-0 truncate font-medium">{label}</span>
      <span className="ms-auto flex shrink-0 items-center gap-2 tabular-nums">
        <span
          className={cn(
            "inline-flex items-center gap-0.5 font-medium",
            over === undefined ? "text-foreground" : "text-destructive-foreground",
          )}
        >
          {warned ? <TrendingUpIcon aria-hidden className="size-3" /> : null}
          {over ?? value}
        </span>
        {note === undefined ? null : <span className="text-muted-foreground">{note}</span>}
      </span>
      {onPress ? (
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "-me-0.5 size-3.5 shrink-0 text-muted-foreground",
            !expanded && "-rotate-90",
          )}
        />
      ) : null}
    </>
  );
  const className = "relative isolate flex w-full min-w-0 items-center gap-2 text-left text-xs";
  return onPress ? (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onPress}
      className={cn(
        className,
        "h-8 cursor-pointer rounded-lg px-2.5 text-foreground/90 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:h-11 dark:hover:bg-white/[0.08]",
      )}
    >
      {content}
    </button>
  ) : (
    <div className={cn(className, "min-h-7 rounded-md px-2 text-foreground/80")}>{content}</div>
  );
}
