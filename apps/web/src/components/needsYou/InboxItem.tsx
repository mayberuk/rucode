import { CheckIcon, ChevronRightIcon, MinusIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "~/components/ui/collapsible";
import { Spinner } from "~/components/ui/spinner";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";

export const ROW_CLASS =
  "-mx-3 flex w-[calc(100%+--spacing(6))] min-w-0 items-start gap-3 rounded-lg px-3 py-2 text-start text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:py-3";

/** Where it belongs or how long is left, at the end of a row. Ages would read as deadlines. */
export function RowMeta({ urgent = false, children }: { urgent?: boolean; children: ReactNode }) {
  return (
    <span
      className={cn(
        "flex h-5 max-w-2/5 shrink-0 items-center gap-1.5 text-xs tabular-nums",
        urgent ? "text-warning-foreground" : "text-muted-foreground",
      )}
    >
      {children}
    </span>
  );
}

/** What the person just did with an item, in the place where it stood. */
export function Receipt(props: {
  title: string;
  /** Under the title. */
  note?: ReactNode;
  saving?: boolean;
  /** Put away without an answer. */
  dropped?: boolean;
  problem?: string | null;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className={cn(ROW_CLASS, "items-center")}>
      <span
        className={cn(
          "flex size-4 shrink-0",
          props.dropped ? "text-muted-foreground" : "text-success",
        )}
      >
        {props.saving ? (
          <Spinner className="size-4" />
        ) : props.dropped ? (
          <MinusIcon aria-hidden className="size-4" />
        ) : (
          <CheckIcon aria-hidden className="size-4" />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span
          dir={textDirection(props.title)}
          className="line-clamp-2 text-muted-foreground wrap-anywhere"
        >
          {props.title}
        </span>
        {props.note}
        <span role="status" className="block wrap-anywhere">
          {props.children}
        </span>
        {props.problem ? (
          <span role="alert" className="block text-destructive-foreground wrap-anywhere">
            {props.problem}
          </span>
        ) : null}
      </span>
      {props.action}
    </div>
  );
}

/** One line that opens to what it is about. The page keeps at most one of these open. */
export function InboxItem(props: {
  title: string;
  /** Under the title, while the row is closed or open. */
  note?: ReactNode;
  meta: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "-mx-3",
        props.open && "my-2 overflow-hidden rounded-xl border border-border/60 bg-card",
      )}
    >
      <Collapsible open={props.open} onOpenChange={props.onOpenChange}>
        <CollapsibleTrigger
          className={cn(ROW_CLASS, "group mx-0 w-full", props.open ? "pt-3" : "hover:bg-accent/50")}
        >
          <span className="min-w-0 flex-1">
            <span
              dir={textDirection(props.title)}
              className={cn("block wrap-anywhere", props.open ? "font-medium" : "line-clamp-2")}
            >
              {props.title}
            </span>
            {props.note}
          </span>
          {props.meta}
          <ChevronRightIcon
            aria-hidden
            className="mt-0.5 size-4 shrink-0 text-muted-foreground group-data-panel-open:rotate-90 rtl:not-group-data-panel-open:rotate-180"
          />
        </CollapsibleTrigger>
        <CollapsiblePanel>{props.children}</CollapsiblePanel>
      </Collapsible>
    </div>
  );
}
