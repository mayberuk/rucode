import type { ChiefFinished } from "@t3tools/contracts/chief";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { part, plural, useGT, useLocale, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "~/lib/utils";
import { formatDayAwareTimestamp, formatShortTimestamp } from "~/timestampFormat";

export function FinishedFold({
  since,
  days,
  timestampFormat = "locale",
}: {
  since: string;
  days: ReadonlyArray<{ day: string; items: ReadonlyArray<ChiefFinished> }>;
  timestampFormat?: TimestampFormat;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const count = days.reduce((sum, group) => sum + group.items.length, 0);
  if (count === 0) return null;
  const time = formatDayAwareTimestamp(since, timestampFormat, undefined, undefined, m);

  return (
    <div className="pb-4">
      <div className="border-border/60 border-b pt-1 pb-2">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className="flex min-w-0 cursor-pointer select-none items-center gap-1 rounded-md px-1 text-muted-foreground text-sm tabular-nums leading-relaxed hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70 pointer-coarse:min-h-11"
        >
          <span>
            {gt`${plural(
              { count },
              {
                one: part`${{ count }} thing finished since ${{ time }}`,
                other: part`${{ count }} things finished since ${{ time }}`,
              },
            )}`}
          </span>
          <ChevronRightIcon aria-hidden className={cn("size-3.5 shrink-0", open && "rotate-90")} />
        </button>
        {open
          ? days.map((group) => {
              const first = group.items[0];
              return (
                <div key={group.day} className="px-1 pt-1.5 text-muted-foreground text-sm">
                  {days.length > 1 && first ? (
                    <p className="text-xs">
                      {new Date(first.at).toLocaleDateString(locale, {
                        weekday: "short",
                        month: "short",
                        day: "numeric",
                      })}
                    </p>
                  ) : null}
                  <ul className="flex flex-col gap-1">
                    {group.items.map((item) => (
                      <li key={item.id} className="flex min-w-0 gap-3">
                        <span className="w-16 shrink-0 text-xs tabular-nums leading-5">
                          {formatShortTimestamp(item.at, timestampFormat)}
                        </span>
                        <span className="min-w-0 leading-5">{item.title}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })
          : null}
      </div>
    </div>
  );
}
