import type { AccountIconName, AccountKey } from "@t3tools/contracts/accounts";
import { USAGE_LANES_HOURS, type PoolLane } from "@t3tools/shared/usageInsights";
import * as DateTime from "effect/DateTime";
import { T, useGT, useLocale } from "gt-react";
import { ChevronRightIcon, GaugeIcon } from "lucide-react";
import { useEffect, useId, useRef } from "react";

import { AccountSwatch } from "../settings/AccountAppearancePicker";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { clockText, type ClockContext } from "./usageAccounts.logic";

const HOUR_MS = 3_600_000;

// Hatching marks waiting time without a second colour; it stays static, so it never repaints.
const GAP_STYLE = {
  backgroundImage:
    "repeating-linear-gradient(135deg, color-mix(in oklab, var(--warning) 45%, transparent) 0 3px, transparent 3px 6px)",
};

export interface PoolLaneRow {
  readonly accountKey: AccountKey;
  readonly name: string;
  readonly icon: AccountIconName;
  readonly color: string;
  readonly lane: PoolLane;
  /** Shown instead of the lane when the account cannot run, such as "Signed out". */
  readonly note: string | null;
}

export function UsagePoolLanes({
  rows,
  now,
  clock,
  initiallyOpen = false,
}: {
  readonly rows: ReadonlyArray<PoolLaneRow>;
  readonly now: DateTime.Utc;
  readonly clock: ClockContext;
  /** Opens and scrolls into view, for a link to this pool's forecast. */
  readonly initiallyOpen?: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const panelId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the page to the forecast a link opened, once, after it mounts
  useEffect(() => {
    if (initiallyOpen) triggerRef.current?.scrollIntoView({ block: "start" });
  }, [initiallyOpen]);
  const context = { ...clock, locale };
  const start = DateTime.toEpochMillis(now);
  const span = USAGE_LANES_HOURS * HOUR_MS;
  const at = (time: DateTime.Utc) => `${((DateTime.toEpochMillis(time) - start) / span) * 100}%`;
  const firstHour = Math.ceil(start / HOUR_MS) * HOUR_MS;
  const ticks = Array.from({ length: USAGE_LANES_HOURS }, (_, index) =>
    DateTime.makeUnsafe(firstHour + index * HOUR_MS),
  ).filter((tick) => DateTime.toEpochMillis(tick) <= start + span);
  const gaps = rows.flatMap((row) =>
    row.note === null
      ? row.lane.segments
          .filter((segment) => segment.kind === "gap")
          .map((segment) => ({ row, segment }))
      : [],
  );
  return (
    <Collapsible defaultOpen={initiallyOpen}>
      <CollapsibleTrigger
        ref={triggerRef}
        aria-controls={panelId}
        className="group/lanes mt-1 inline-flex scroll-mt-4 h-7 w-fit items-center gap-2 rounded-md px-2 text-xs text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 transition-transform duration-150 ease-out group-data-panel-open/lanes:rotate-90 motion-reduce:transition-none"
        />
        <T>Next 6 hours</T>
      </CollapsibleTrigger>
      <CollapsiblePanel id={panelId} animate={false}>
        <div className="grid grid-cols-[5rem_minmax(0,1fr)] items-center gap-x-3 gap-y-1 px-2 pt-1 pb-2 text-xs">
          <span />
          <div aria-hidden className="relative h-4 text-muted-foreground tabular-nums">
            {ticks.map((tick) => (
              <span
                key={DateTime.toEpochMillis(tick)}
                data-lane-tick
                className="absolute top-0 -translate-x-1/2 whitespace-nowrap"
                style={{ left: at(tick) }}
              >
                {clockText(tick, context)}
              </span>
            ))}
          </div>
          {rows.map((row) => (
            <LaneRow key={row.accountKey} row={row} at={at} context={context} />
          ))}
          {gaps.length === 0 ? null : (
            <>
              <span />
              <p className="flex flex-col gap-0.5">
                {gaps.map(({ row, segment }) => (
                  <span
                    key={`${row.accountKey}:${DateTime.toEpochMillis(segment.start)}`}
                    className="inline-flex items-center gap-1.5 font-medium text-warning-foreground"
                  >
                    <GaugeIcon aria-hidden className="size-3.5 shrink-0" />
                    {gt`${{ account: row.name }} waits ${{ start: clockText(segment.start, context) }}–${{ end: clockText(segment.end, context) }}`}
                  </span>
                ))}
              </p>
            </>
          )}
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
}

function LaneRow({
  row,
  at,
  context,
}: {
  readonly row: PoolLaneRow;
  readonly at: (time: DateTime.Utc) => string;
  readonly context: ClockContext;
}) {
  const gt = useGT();
  const summary = [
    ...row.lane.segments.map((segment) =>
      segment.kind === "run"
        ? gt`runs ${{ start: clockText(segment.start, context) }}–${{ end: clockText(segment.end, context) }}`
        : gt`waits ${{ start: clockText(segment.start, context) }}–${{ end: clockText(segment.end, context) }}`,
    ),
    ...row.lane.resets.map((reset) => gt`resets ${{ time: clockText(reset, context) }}`),
  ].join(", ");
  return (
    <>
      <span className="inline-flex min-w-0 items-center gap-1.5 text-foreground/80">
        <AccountSwatch icon={row.icon} color={row.color} />
        <span className="truncate">{row.name}</span>
      </span>
      {row.note !== null ? (
        <span className="text-muted-foreground">{row.note}</span>
      ) : (
        <div
          role="img"
          aria-label={gt`${{ account: row.name }}: ${{ summary }}`}
          data-lane={row.accountKey}
          className="relative h-5"
        >
          {row.lane.segments.map((segment) => (
            <span
              key={`${segment.kind}:${DateTime.toEpochMillis(segment.start)}`}
              data-segment={segment.kind}
              className={
                segment.kind === "run"
                  ? "absolute top-[7px] h-1.5 rounded-full"
                  : "absolute inset-y-[3px] rounded-sm"
              }
              style={{
                left: at(segment.start),
                width: `calc(${at(segment.end)} - ${at(segment.start)})`,
                ...(segment.kind === "run" ? { backgroundColor: row.color } : GAP_STYLE),
              }}
            />
          ))}
          {row.lane.resets.map((reset) => (
            <span
              key={DateTime.toEpochMillis(reset)}
              data-reset
              className="absolute inset-y-[3px] w-0.5 -translate-x-1/2 rounded-full bg-foreground"
              style={{ left: at(reset) }}
            />
          ))}
        </div>
      )}
    </>
  );
}
