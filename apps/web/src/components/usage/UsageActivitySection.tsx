import type { AccountKey } from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageAccountReading, UsageActivityResult } from "@t3tools/contracts/usageLedger";
import { formatPercent, formatUsd } from "@t3tools/shared/usageFormat";
import { T, part, plural, useGT, useLocale } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, MessageSquareIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { refreshUsageRead, useUsageWindows, type UsageFleetView } from "../../state/usageInsights";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { activityRows, activityWindowQueries, type ActivityRowView } from "./usageAccounts.logic";
import { neutralInk } from "./usageSpend.logic";
import { useReadTimedOut } from "./UsageSpendView";
import { ConsumerIcon, ConsumerName } from "./UsageWindowContributors";

export interface ActivityAccountLook {
  readonly name: string;
  readonly color: string;
}

function ActivityRow({
  row,
  lookOf,
  pauseCandidates,
  neutralBars,
}: {
  readonly neutralBars: boolean;
  readonly row: ActivityRowView;
  readonly lookOf: (accountKey: AccountKey) => ActivityAccountLook;
  readonly pauseCandidates: ReadonlySet<string>;
}) {
  const gt = useGT();
  const locale = useLocale();
  const percent = (points: number) => formatPercent(points / 100, 0, locale);
  const unknown = row.consumer?.kind === "unknown";
  const single = row.shares.length === 1;
  const total = row.points ?? 0;
  return (
    <li
      data-activity-row={row.key}
      className="grid min-h-10 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 border-b border-border/50 px-2 py-1 md:grid-cols-[minmax(0,1fr)_minmax(3rem,6rem)_minmax(0,14rem)_4.5rem]"
    >
      <span className="flex min-w-0 items-center gap-2 text-sm max-md:flex-wrap max-md:[&_.truncate]:whitespace-normal max-md:[&_.truncate]:wrap-anywhere">
        {row.consumer === null ? (
          <>
            <MessageSquareIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate text-foreground">
              {gt`${plural(
                { count: row.foldedThreads },
                {
                  one: part`${{ count: row.foldedThreads }} thread outside initiatives`,
                  other: part`${{ count: row.foldedThreads }} threads outside initiatives`,
                },
              )}`}
            </span>
          </>
        ) : (
          <>
            <ConsumerIcon kind={row.consumer.kind} />
            <ConsumerName consumer={row.consumer} />
            {row.consumer.kind === "initiative" && pauseCandidates.has(row.consumer.key) ? (
              <Badge variant="outline" className="shrink-0">
                {gt`Pause candidate`}
              </Badge>
            ) : null}
          </>
        )}
      </span>
      <span
        aria-hidden
        className="flex h-0.5 overflow-hidden rounded-full bg-muted max-md:col-span-2 max-md:row-start-3"
      >
        {row.shares.map((share) => (
          <span
            key={share.accountKey}
            className={
              neutralBars
                ? "block h-0.5 border-r border-background bg-foreground/75 last:border-0"
                : "block h-0.5"
            }
            style={{
              // A row on several accounts splits one bar by its points on each.
              width: `${((share.points ?? 0) / Math.max(total, 100)) * 100}%`,
              backgroundColor: neutralBars
                ? undefined
                : unknown
                  ? neutralInk(34)
                  : lookOf(share.accountKey).color,
            }}
          />
        ))}
      </span>
      <span
        dir="auto"
        className="min-w-0 text-xs text-muted-foreground tabular-nums max-md:col-span-2 max-md:row-start-2 max-md:wrap-anywhere max-md:ps-5.5 md:truncate"
      >
        {row.shares
          .map((share) => {
            const account = lookOf(share.accountKey).name;
            if (share.points === null) return account;
            return single
              ? gt`${{ percent: percent(share.points) }} of ${{ account }}'s 5-hour window`
              : gt`${{ percent: percent(share.points) }} of ${{ account }}`;
          })
          .join(" · ")}
      </span>
      <span className="text-end text-xs text-foreground/80 tabular-nums max-md:col-start-2 max-md:row-start-1">
        {row.costPerHourUsd > 0 ? gt`${{ cost: formatUsd(row.costPerHourUsd, locale) }}/h` : null}
      </span>
    </li>
  );
}

/**
 * The consumers on the accounts now, by the points of each 5-hour window they used.
 * `pauseCandidates` holds initiative slugs; `footer` holds the recent account switches.
 */
export function UsageActivitySection({
  activity,
  readings,
  environmentIds,
  lookOf,
  pauseCandidates,
  neutralBars = false,
  footer = null,
}: {
  readonly activity: UsageFleetView<UsageActivityResult>;
  readonly readings: ReadonlyArray<UsageAccountReading>;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly lookOf: (accountKey: AccountKey) => ActivityAccountLook;
  readonly pauseCandidates: ReadonlySet<string>;
  readonly neutralBars?: boolean;
  readonly footer?: ReactNode;
}) {
  const gt = useGT();
  const [showAll, setShowAll] = useState(false);
  const windows = useUsageWindows(
    environmentIds,
    activity.value === null ? [] : activityWindowQueries(activity.value, readings),
  );
  const loading =
    activity.value === null
      ? activity.pending
      : windows.some((window) => window.value === null && window.pending);
  const timedOut = useReadTimedOut(loading);
  let body: ReactNode;
  if (loading && !timedOut) {
    body = (
      <div className="flex flex-col gap-2 px-2" aria-busy>
        <Skeleton className="h-8" />
        <Skeleton className="h-8" />
      </div>
    );
  } else if (activity.value === null) {
    body = (
      <p
        role="alert"
        className="flex flex-wrap items-center gap-2 px-2 text-xs text-muted-foreground"
      >
        <span>
          {activity.allUnavailable
            ? gt`Usage history is unavailable, so what runs on each account is not known.`
            : gt`What runs on your accounts could not be read.`}
        </span>
        {activity.allUnavailable ? null : (
          <Button
            size="xs"
            variant="outline"
            onClick={() => refreshUsageRead(environmentIds, { _tag: "activity" })}
          >
            <T>Try again</T>
          </Button>
        )}
      </p>
    );
  } else {
    const { top, rest } = activityRows(
      activity.value,
      windows.flatMap((window) => window.value ?? []),
    );
    const count = top.length + rest.length;
    body =
      count === 0 ? (
        <p className="px-2 text-xs text-muted-foreground">
          <T>Nothing has used your accounts in their current 5-hour windows.</T>
        </p>
      ) : (
        <>
          <ul className="flex flex-col">
            {(showAll ? [...top, ...rest] : top).map((row) => (
              <ActivityRow
                key={row.key}
                row={row}
                lookOf={lookOf}
                pauseCandidates={pauseCandidates}
                neutralBars={neutralBars}
              />
            ))}
          </ul>
          {showAll ? (
            <p className="px-2 pt-1 text-xs text-muted-foreground">
              <T>Shares of each account's current 5-hour window, estimated from token records.</T>
            </p>
          ) : null}
          {rest.length === 0 ? null : (
            <Button
              size="xs"
              variant="ghost"
              className="w-fit"
              aria-expanded={showAll}
              onClick={() => setShowAll(!showAll)}
            >
              {showAll ? (
                <>
                  <T>Show fewer</T>
                  <ChevronUpIcon aria-hidden />
                </>
              ) : (
                <>
                  {gt`Show all ${{ count }}`}
                  <ChevronDownIcon aria-hidden />
                </>
              )}
            </Button>
          )}
        </>
      );
  }
  return (
    <section aria-labelledby="usage-activity-heading" className="flex flex-col gap-1">
      <h2
        id="usage-activity-heading"
        className="flex h-8 items-center px-2 text-sm font-medium text-foreground"
      >
        <T>What's using your accounts</T>
      </h2>
      {body}
      {footer}
    </section>
  );
}
