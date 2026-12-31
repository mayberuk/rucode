import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  UsageCostByType,
  UsageLedgerGroup,
  UsageLedgerResult,
  UsageLedgerStatus,
  UsageTotals,
} from "@t3tools/contracts/usageLedger";
import { cacheHitRate } from "@t3tools/shared/usageInsights";
import {
  formatCount,
  formatDateTimeShort,
  formatPercent,
  formatTokens,
  formatUsd,
} from "@t3tools/shared/usageFormat";
import * as DateTime from "effect/DateTime";
import { T, msg, part, plural, useGT, useLocale, useMessages, Var } from "gt-react";
import { ArrowDownIcon, ChevronRightIcon, InfoIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { Fragment, useEffect, useId, useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { refreshUsageRead, useUsageLedger, type UsageFleetView } from "../../state/usageInsights";
import { AccountSwatch } from "../settings/AccountAppearancePicker";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Skeleton } from "../ui/skeleton";
import {
  formatClock,
  formatMetric,
  TOKEN_TYPE_LABELS,
  tokenTypeColor,
  tokenTypeSegments,
  useUsageLabelContext,
} from "./usageBreakdown";
import {
  formatUsageItemRef,
  parseUsageItemRef,
  usageSearchFromUrl,
  USAGE_GROUP_BY_OPTIONS,
  type UsageGroupByOption,
  type UsageItemRef,
  type UsageSearch,
} from "./usageSearch";
import { usagePlanName } from "./usageAccounts.logic";
import { UsageShareBar, type ShareSegment } from "./UsageShareBar";
import {
  bandColor,
  GROUP_BY_LABELS,
  groupPresentation,
  itemSelection,
  ledgerQuery,
  machineCoverage,
  metricValue,
  neutralInk,
  previousChange,
  processedTokens,
  rankGroups,
  rowLinkName,
  stackedSeries,
  topRows,
  type GroupPresentation,
  type LedgerWindow,
  type MissingMachine,
  type SelectedEnvironment,
  type SpendMetric,
} from "./usageSpend.logic";
import { UsageStackedChart } from "./UsageStackedChart";

/** How long a read may neither answer nor fail before the page says so and offers Try again. */
const READ_TIMEOUT_MS = 30_000;
const TABLE_ROWS = 10;

export interface SpendFrame {
  readonly view: SpendMetric;
  readonly window: LedgerWindow;
  /** The selected environments that can be read. */
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly selected: ReadonlyArray<SelectedEnvironment>;
  /** Reconnects, or checks access again on, the selected environments that cannot be read. */
  readonly retryEnvironments: () => void;
  readonly timeZone: string;
  readonly hour12: boolean;
}

export function useUsageSearch(): UsageSearch {
  return usageSearchFromUrl(useSearch({ strict: false }) as Record<string, unknown>);
}

/** True once a read has been pending for longer than the page waits before saying so. */
export function useReadTimedOut(pending: boolean): boolean {
  const [timedOut, setTimedOut] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a timer marks a read that neither answered nor failed within 30 seconds
  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => setTimedOut(true), READ_TIMEOUT_MS);
    return () => {
      clearTimeout(timer);
      setTimedOut(false);
    };
  }, [pending]);
  return pending && timedOut;
}

/**
 * The figures to show: the current read once it has an answer, else the last answer of the same
 * view while a new period or refresh loads, so a refresh never blanks the page. `window` is the
 * one the shown figures were read for, which is the old period while its figures are kept.
 */
export function useShownLedger(
  current: UsageFleetView<UsageLedgerResult>,
  shape: string,
  window: LedgerWindow,
): {
  readonly shown: UsageFleetView<UsageLedgerResult>;
  readonly kept: boolean;
  readonly window: LedgerWindow;
} {
  const [kept, setKept] = useState<{
    readonly shape: string;
    readonly answer: string;
    readonly view: UsageFleetView<UsageLedgerResult>;
    readonly window: LedgerWindow;
  } | null>(null);
  if (current.value !== null && current.asOf !== null) {
    // The view is a new object on every render, and a machine that answers late can leave asOf
    // as it was, so an answer is known by its window and by which machines are in it.
    const answer = JSON.stringify([
      DateTime.toEpochMillis(window.start),
      DateTime.toEpochMillis(window.end),
      DateTime.toEpochMillis(current.asOf),
      current.machines.map((machine) => [machine.environmentId, machine.state]),
      current.unavailable.map((machine) => machine.environmentId),
      current.failedEnvironments,
    ]);
    if (kept === null || kept.shape !== shape || kept.answer !== answer) {
      setKept({ shape, answer, view: current, window });
    }
  }
  return current.value === null && current.pending && kept?.shape === shape
    ? { shown: { ...kept.view, pending: true }, kept: true, window: kept.window }
    : { shown: current, kept: false, window };
}

/**
 * Every account with usage in the page's period. Removed accounts are numbered among these, so
 * one keeps its number in the list, its detail and a filter.
 */
function usePageAccounts(frame: SpendFrame, wanted: boolean) {
  const read = useUsageLedger(
    wanted ? frame.environmentIds : [],
    ledgerQuery(frame.window, "account", {}),
  );
  const { shown } = useShownLedger(read, JSON.stringify(frame.environmentIds), frame.window);
  return {
    keys: shown.value?.groups.map((entry) => entry.key) ?? [],
    loading: shown.value === null && shown.pending,
  };
}

/** The name of one grouped item, from a read of that item alone so its label is the server's. */
export function useUsageItem(frame: SpendFrame, ref: UsageItemRef) {
  const selection = itemSelection(ref);
  const item = useUsageLedger(
    frame.environmentIds,
    ledgerQuery(selection?.window ?? frame.window, ref.groupBy, selection?.filter ?? {}),
  );
  const isAccount = ref.groupBy === "account";
  const pageAccounts = usePageAccounts(frame, isAccount);
  const labels = useUsageLabelContext(
    isAccount ? [...pageAccounts.keys, ref.key] : [],
    pageAccounts.loading,
  );
  const group = item.value?.groups.find((entry) => entry.key === ref.key) ?? {
    key: ref.key,
    label: null,
  };
  return { item, labels, presentation: groupPresentation(ref.groupBy, group, labels) };
}

function figureClass(loading: boolean) {
  return cn("transition-opacity", loading && "opacity-40 delay-150");
}

function noLedgerText(
  machine: { readonly label: string; readonly reason: UsageLedgerStatus["reason"] },
  gt: ReturnType<typeof useGT>,
): string {
  return machine.reason === "newerFormat"
    ? gt`Usage history is unavailable on ${{ machine: machine.label }}. A newer version of RuCode wrote it.`
    : machine.reason === "openFailed"
      ? gt`Usage history is unavailable on ${{ machine: machine.label }}. It could not be opened.`
      : gt`Usage history is unavailable on ${{ machine: machine.label }}.`;
}

function missingMachineText(
  machine: MissingMachine,
  frame: SpendFrame,
  locale: string,
  gt: ReturnType<typeof useGT>,
): string {
  switch (machine.cause) {
    case "silent":
      return machine.lastSeenAt === null
        ? gt`${{ machine: machine.label }} has not reported`
        : gt`${{ machine: machine.label }} last reported ${{
            when: formatDateTimeShort(
              DateTime.formatIso(machine.lastSeenAt),
              frame.timeZone,
              frame.hour12,
              locale,
            ),
          }}`;
    case "noLedger":
      return noLedgerText(machine, gt);
    case "failed":
      return gt`${{ machine: machine.label }} could not report usage`;
    case "waiting":
      return gt`${{ machine: machine.label }} has not answered yet`;
    case "unreadable":
      return gt`${{ environment: machine.label }}: ${{ error: machine.problem }}`;
  }
}

const isLoading = (machine: MissingMachine) =>
  machine.cause === "waiting" || (machine.cause === "unreadable" && machine.state === "settling");

const canRetry = (machine: MissingMachine) =>
  machine.cause === "silent" ||
  machine.cause === "failed" ||
  (machine.cause === "unreadable" && machine.state === "unreadable");

/** Says which machines the figures leave out, and why. `onRetry` is null when a retry is offered nearby. */
export function MachinesReporting({
  read,
  frame,
  onRetry,
}: {
  readonly read: UsageFleetView<unknown>;
  readonly frame: SpendFrame;
  readonly onRetry: (() => void) | null;
}) {
  const gt = useGT();
  const locale = useLocale();
  const { reporting, total, missing } = machineCoverage(read, frame.selected);
  if (missing.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
      {missing.every(isLoading) ? null : (
        <TriangleAlertIcon aria-hidden className="size-3.5 text-warning-foreground" />
      )}
      <span>{gt`${{ answered: reporting }} of ${{ total }} machines reporting`}</span>
      {missing.map((machine) => (
        <Fragment key={machine.environmentId}>
          <span aria-hidden>·</span>
          <span>{missingMachineText(machine, frame, locale, gt)}</span>
        </Fragment>
      ))}
      {onRetry !== null && missing.some(canRetry) ? (
        <Button size="xs" variant="outline" disabled={read.pending} onClick={onRetry}>
          <T>Try again</T>
        </Button>
      ) : null}
    </div>
  );
}

function ReadFailure({
  children,
  onRetry,
}: {
  readonly children: ReactNode;
  readonly onRetry: (() => void) | null;
}) {
  return (
    <div role="alert" className="flex flex-col items-center gap-3 py-12 text-center text-sm">
      <div className="flex flex-col gap-1 text-muted-foreground">{children}</div>
      {onRetry === null ? null : (
        <Button size="sm" variant="outline" onClick={onRetry}>
          <T>Try again</T>
        </Button>
      )}
    </div>
  );
}

/** What the page shows when none of the selected environments can be read. */
export function UnreadableEnvironments({ frame }: { readonly frame: SpendFrame }) {
  const gt = useGT();
  const settling = frame.selected.some((environment) => environment.state === "settling");
  const timedOut = useReadTimedOut(settling);
  if (settling && !timedOut) return <UsageSkeleton />;
  return (
    <ReadFailure
      onRetry={
        frame.selected.every((environment) => environment.state === "off")
          ? null
          : frame.retryEnvironments
      }
    >
      {frame.selected.map((environment) => (
        <p key={environment.environmentId}>
          {frame.selected.length > 1
            ? gt`${{ environment: environment.label }}: ${{ error: environment.problem }}`
            : environment.problem}
        </p>
      ))}
    </ReadFailure>
  );
}

/** "Not refreshed", with the period the figures cover when it is not the one selected. */
function notRefreshedText(
  time: string,
  window: LedgerWindow,
  selected: LedgerWindow,
  gt: ReturnType<typeof useGT>,
): string {
  if (window.span === "day" || window.span === selected.span) {
    return gt`Not refreshed · figures from ${{ time }}`;
  }
  return window.span === 1
    ? gt`Not refreshed · figures from ${{ time }} for the past 24 hours`
    : gt`Not refreshed · figures from ${{ time }} for the past ${{ days: window.span }} days`;
}

/**
 * Settles a fleet read into its figures, the existing skeleton while it loads, or a failure the
 * owner can retry, and says which machines the figures leave out.
 */
export function SpendReadGate({
  read,
  kept,
  window,
  frame,
  onRetry,
  skeleton,
  children,
}: {
  readonly read: UsageFleetView<UsageLedgerResult>;
  readonly kept: boolean;
  /** The window the shown figures were read for. */
  readonly window: LedgerWindow;
  readonly frame: SpendFrame;
  readonly onRetry: () => void;
  readonly skeleton: ReactNode;
  readonly children: (value: UsageLedgerResult) => ReactNode;
}) {
  const gt = useGT();
  const locale = useLocale();
  const timedOut = useReadTimedOut(read.pending);
  const retry = () => {
    onRetry();
    frame.retryEnvironments();
  };
  if (read.value !== null) {
    return (
      <div aria-busy={read.pending} className="flex flex-col gap-6">
        {timedOut && read.asOf !== null ? (
          <p className="inline-flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>
              {notRefreshedText(
                formatClock(read.asOf, { ...frame, locale }),
                window,
                frame.window,
                gt,
              )}
            </span>
            <Button size="xs" variant="outline" onClick={retry}>
              <T>Try again</T>
            </Button>
          </p>
        ) : null}
        {read.backfilling ? (
          <p role="status" className="text-xs text-muted-foreground">
            {gt`Reading your history…`}
          </p>
        ) : null}
        <MachinesReporting read={read} frame={frame} onRetry={timedOut ? null : retry} />
        <div className={cn("flex flex-col gap-6", figureClass(kept))}>{children(read.value)}</div>
      </div>
    );
  }
  if (read.allUnavailable) {
    const { missing } = machineCoverage(read, frame.selected);
    return (
      <div className="flex flex-col items-center gap-3 py-12 text-center text-sm">
        <div className="flex flex-col gap-1 text-muted-foreground">
          {missing.map((machine) => (
            <p key={machine.environmentId}>{missingMachineText(machine, frame, locale, gt)}</p>
          ))}
        </div>
        {missing.some(canRetry) ? (
          <Button size="sm" variant="outline" disabled={read.pending} onClick={retry}>
            <T>Try again</T>
          </Button>
        ) : null}
      </div>
    );
  }
  if (read.pending && !timedOut) return skeleton;
  return (
    <ReadFailure onRetry={retry}>
      {read.pending ? (
        <p>{gt`No machine answered within 30 seconds.`}</p>
      ) : (
        <p>{gt`Usage could not be read.`}</p>
      )}
    </ReadFailure>
  );
}

export function UsageSkeleton() {
  const gt = useGT();
  return (
    <div className="flex flex-col gap-6">
      <section className="grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
        <div className="flex flex-col gap-1">
          <Skeleton className="h-10 w-36" />
          <Skeleton className="h-4 w-32" />
          <Skeleton className="h-4 w-40" />
        </div>
        <div className="flex flex-col gap-3">
          <Skeleton className="h-5 w-24" />
          <div className="flex flex-col gap-1">
            <Skeleton className="ml-16 h-56" />
            <Skeleton className="ml-16 h-4" />
          </div>
        </div>
      </section>
      <section className="flex flex-col gap-2">
        <h2 className="text-sm font-medium text-foreground">
          <T>Totals</T>
        </h2>
        <div className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-5">
          {[
            gt`Processed tokens`,
            gt`Cached input`,
            gt`Uncached input`,
            gt({ context: "output tokens" })`Output`,
            gt`Cache write`,
          ].map((label) => (
            <div key={label} className="flex flex-col gap-0.5">
              <span className="text-xs text-muted-foreground">{label}</span>
              <Skeleton className="h-6 w-16" />
            </div>
          ))}
        </div>
      </section>
      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-medium text-foreground">
          <T>Breakdown</T>
        </h2>
        <Skeleton className="h-44" />
      </section>
    </div>
  );
}

export function Headline({
  totals,
  previous,
  metric,
  window,
  children,
}: {
  readonly totals: UsageTotals;
  readonly previous: UsageTotals | null;
  readonly metric: SpendMetric;
  /** The window the totals were read for; `previous` covers the equally long one before it. */
  readonly window: LedgerWindow;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  const locale = useLocale();
  const change = previousChange(totals, previous, metric);
  const changeText =
    change === null
      ? null
      : new Intl.NumberFormat(locale, {
          style: "percent",
          signDisplay: "exceptZero",
          maximumFractionDigits: 0,
        }).format(change);
  const formatted = formatCount(totals.sessions, locale);
  const unpricedShare = formatPercent(
    totals.unpricedRequests / Math.max(1, totals.requests),
    undefined,
    locale,
  );
  return (
    <div className="flex flex-col gap-1">
      <p className="text-lg font-semibold text-foreground tabular-nums">
        {formatMetric(metric, metricValue(totals, metric), locale)}
      </p>
      {changeText === null ? null : (
        <p className="text-xs text-muted-foreground tabular-nums">
          {window.span === "day"
            ? gt`${{ change: changeText }} vs previous day`
            : window.span === 1
              ? gt`${{ change: changeText }} vs previous 24 hours`
              : gt`${{ change: changeText }} vs previous ${{ days: window.span }} days`}
        </p>
      )}
      {children}
      <p className="inline-flex items-center gap-1 text-xs text-muted-foreground">
        <span>
          {gt`${plural(
            { count: totals.sessions },
            {
              one: part`${{ formatted }} session`,
              other: part`${{ formatted }} sessions`,
            },
          )}`}
          {metric === "cost" && ` · ${gt`API estimate`}`}
        </span>
        {metric === "cost" && totals.unpricedRequests > 0 ? (
          <Popover>
            <PopoverTrigger
              openOnHover
              render={<InlineButton tone="muted" />}
              aria-label={gt`Unpriced usage details`}
            >
              <InfoIcon className="size-3" aria-hidden />
            </PopoverTrigger>
            <PopoverPopup side="top" tooltipStyle>
              <T>
                API estimate excludes <Var>{unpricedShare}</Var> unpriced records.
              </T>
            </PopoverPopup>
          </Popover>
        ) : null}
      </p>
    </div>
  );
}

/** A row's identity: the account's swatch and plan, or the item's name. */
export function GroupName({ presentation }: { readonly presentation: GroupPresentation }) {
  const account = presentation.account;
  const plan = account === null ? null : usagePlanName(account);
  return (
    <>
      {account === null ? null : <AccountSwatch icon={account.icon} color={account.color} />}
      <span className={presentation.muted ? "text-foreground/80" : undefined}>
        {presentation.name}
      </span>
      {plan === null ? null : <span className="text-xs text-muted-foreground">{plan}</span>}
    </>
  );
}

/** The whole row is the link: an overlay over the row carries the click, hover and focus ring. */
export function ItemRowLink({
  search,
  itemRef,
  presentation,
}: {
  readonly search: UsageSearch;
  readonly itemRef: UsageItemRef;
  readonly presentation: GroupPresentation;
}) {
  const m = useMessages();
  return (
    <Link
      to="/usage"
      search={{ ...search, detail: formatUsageItemRef(itemRef) }}
      aria-label={rowLinkName(itemRef.groupBy, presentation.name, m)}
      className="flex items-center gap-2 text-left text-foreground outline-none after:absolute after:inset-0 after:rounded-md focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring"
    >
      <GroupName presentation={presentation} />
    </Link>
  );
}

export const linkRowClass =
  "group relative border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums transition-colors hover:bg-muted/50 has-focus-visible:bg-muted/50";
export const plainRowClass =
  "border-b border-border/50 text-right whitespace-nowrap text-muted-foreground tabular-nums";

export function RowChevron() {
  return (
    <ChevronRightIcon
      aria-hidden
      className="size-4 text-muted-foreground transition-colors group-hover:text-foreground"
    />
  );
}

export function RowBar({ share, color }: { readonly share: number; readonly color: string }) {
  if (!(share > 0)) return null;
  return (
    <div aria-hidden className="mt-1.5 h-0.5 max-w-48">
      <div
        className="h-full rounded-full"
        style={{ width: `max(0.5rem, ${Math.min(1, share) * 100}%)`, backgroundColor: color }}
      />
    </div>
  );
}

function FilterChip({
  frame,
  filterRef,
}: {
  readonly frame: SpendFrame;
  readonly filterRef: UsageItemRef;
}) {
  const gt = useGT();
  const m = useMessages();
  const search = useUsageSearch();
  const { presentation } = useUsageItem(frame, filterRef);
  const text = gt`${{ kind: m(GROUP_BY_LABELS[filterRef.groupBy]) }}: ${{ name: presentation.name }}`;
  return (
    <Badge variant="outline" size="lg" className="self-start">
      {text}
      <Button
        size="icon-micro"
        variant="ghost"
        aria-label={gt`Remove filter ${{ filter: text }}`}
        render={<Link to="/usage" search={{ ...search, filter: undefined }} />}
      >
        <XIcon aria-hidden />
      </Button>
    </Badge>
  );
}

function GroupBySelect({ group }: { readonly group: UsageGroupByOption }) {
  const gt = useGT();
  const m = useMessages();
  const labelId = useId();
  const navigate = useNavigate();
  const search = useUsageSearch();
  return (
    <div className="flex items-center gap-2">
      <span id={labelId} className="text-xs text-muted-foreground">
        {gt`Group by`}
      </span>
      <Select
        value={group}
        onValueChange={(value) => {
          const next = USAGE_GROUP_BY_OPTIONS.find((option) => option === value);
          if (next)
            void navigate({ to: "/usage", search: { ...search, group: next }, replace: true });
        }}
      >
        <SelectTrigger aria-labelledby={labelId} size="compact" className="w-auto min-w-28">
          <SelectValue>{m(GROUP_BY_LABELS[group])}</SelectValue>
        </SelectTrigger>
        <SelectPopup align="end" alignItemWithTrigger={false}>
          {USAGE_GROUP_BY_OPTIONS.map((option) => (
            <Fragment key={option}>
              {option === "day" ? <SelectSeparator /> : null}
              <SelectItem value={option}>{m(GROUP_BY_LABELS[option])}</SelectItem>
            </Fragment>
          ))}
        </SelectPopup>
      </Select>
    </div>
  );
}

function BreakdownTable({
  result,
  group,
  metric,
  colorOf,
  presentationOf,
}: {
  readonly result: UsageLedgerResult;
  readonly group: UsageGroupByOption;
  readonly metric: SpendMetric;
  readonly colorOf: (key: string, index: number) => string;
  readonly presentationOf: (entry: UsageLedgerGroup) => GroupPresentation;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const search = useUsageSearch();
  const ranked = rankGroups(result.groups, metric, group);
  const { rows, rest } = topRows(ranked, TABLE_ROWS);
  const total = metricValue(result.totals, metric);
  const peak = rows.reduce((max, row) => Math.max(max, metricValue(row.totals, metric)), 0);
  const threads = group === "thread";
  const byDay = group === "day";
  const sortedHeader = (label: ReactNode) => (
    <span className="inline-flex items-center gap-1 text-foreground">
      {label}
      <ArrowDownIcon aria-hidden className="size-3" />
    </span>
  );
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-right text-xs whitespace-nowrap text-muted-foreground">
            <th className="py-2 pr-3 pl-2 text-left font-normal">#</th>
            <th
              className="w-full py-2 text-left font-normal"
              aria-sort={byDay ? "descending" : undefined}
            >
              {byDay ? sortedHeader(m(GROUP_BY_LABELS[group])) : m(GROUP_BY_LABELS[group])}
            </th>
            <th
              className="py-2 pl-6 font-normal"
              aria-sort={metric === "cost" && !byDay ? "descending" : undefined}
            >
              {metric === "cost" && !byDay ? sortedHeader(<T>Cost</T>) : <T>Cost</T>}
            </th>
            <th className="hidden py-2 pl-6 font-normal sm:table-cell">
              <T context="column heading, percentage share">Share</T>
            </th>
            <th
              className="py-2 pl-6 font-normal"
              aria-sort={metric === "tokens" && !byDay ? "descending" : undefined}
            >
              {metric === "tokens" && !byDay ? sortedHeader(<T>Tokens</T>) : <T>Tokens</T>}
            </th>
            {threads ? (
              <>
                <th className="py-2 pl-6 font-normal">{gt({
                  context: "context window size",
                })`Context`}</th>
                <th className="py-2 pl-6 font-normal">{gt`Cache hit`}</th>
                <th className="py-2 pl-6 font-normal">{gt`Compactions`}</th>
              </>
            ) : null}
            <th className="w-8 py-2 font-normal">
              <span className="sr-only">{gt`Open insights`}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const presentation = presentationOf(row);
            const itemRef = { groupBy: group, key: row.key };
            const linkable = itemSelection(itemRef) !== null;
            const value = metricValue(row.totals, metric);
            const hitRate = cacheHitRate(row.totals.tokens);
            return (
              <tr key={row.key} className={linkable ? linkRowClass : plainRowClass}>
                <td className="py-2.5 pr-3 pl-2 text-left text-xs">{index + 1}</td>
                <td className="py-2.5 text-left whitespace-normal">
                  {linkable ? (
                    <ItemRowLink search={search} itemRef={itemRef} presentation={presentation} />
                  ) : (
                    <span className="flex items-center gap-2 text-left">
                      <GroupName presentation={presentation} />
                    </span>
                  )}
                  <RowBar share={peak === 0 ? 0 : value / peak} color={colorOf(row.key, index)} />
                </td>
                <td className="py-2.5 pl-6 text-foreground">
                  {formatMetric("cost", row.totals.costUsd, locale)}
                </td>
                <td className="hidden py-2.5 pl-6 sm:table-cell">
                  {total === 0 ? "" : formatPercent(value / total, undefined, locale)}
                </td>
                <td className="py-2.5 pl-6">
                  {formatTokens(processedTokens(row.totals.tokens), locale)}
                </td>
                {threads ? (
                  <>
                    <td className="py-2.5 pl-6">
                      {row.latestContextTokens === null
                        ? ""
                        : formatTokens(row.latestContextTokens, locale)}
                    </td>
                    <td className="py-2.5 pl-6">
                      {hitRate === null ? "" : formatPercent(hitRate, undefined, locale)}
                    </td>
                    <td className="py-2.5 pl-6">
                      {row.compactions === null ? "" : formatCount(row.compactions, locale)}
                    </td>
                  </>
                ) : null}
                <td className="py-2.5 pr-3 pl-1">{linkable ? <RowChevron /> : null}</td>
              </tr>
            );
          })}
          {rest === null ? null : (
            <tr className={plainRowClass}>
              <td className="py-2.5 pr-3 pl-2" />
              <td className="py-2.5 text-left whitespace-normal">
                <span className="text-foreground/80">
                  {gt`${plural(
                    { count: rest.count },
                    {
                      one: part`${{ count: rest.count }} more`,
                      other: part`${{ count: rest.count }} more`,
                    },
                  )}`}
                </span>
              </td>
              <td className="py-2.5 pl-6">{formatMetric("cost", rest.costUsd, locale)}</td>
              <td className="hidden py-2.5 pl-6 sm:table-cell">
                {total === 0
                  ? ""
                  : formatPercent(
                      (metric === "cost" ? rest.costUsd : rest.tokens) / total,
                      undefined,
                      locale,
                    )}
              </td>
              <td className="py-2.5 pl-6">{formatTokens(rest.tokens, locale)}</td>
              {threads ? <td colSpan={3} /> : null}
              <td />
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

export function TotalsSection({ totals }: { readonly totals: UsageTotals }) {
  const gt = useGT();
  const locale = useLocale();
  const { tokens } = totals;
  const figures = [
    { label: gt`Processed tokens`, value: processedTokens(tokens) },
    { label: gt`Cached input`, value: tokens.cacheRead },
    { label: gt`Uncached input`, value: tokens.input },
    { label: gt({ context: "output tokens" })`Output`, value: tokens.output },
    { label: gt`Cache write`, value: tokens.cacheWrite5m + tokens.cacheWrite1h },
  ];
  return (
    <section className="flex flex-col gap-2">
      <h2 className="text-sm font-medium text-foreground">
        <T>Totals</T>
      </h2>
      <dl className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-5">
        {figures.map((figure) => (
          <div key={figure.label} className="flex min-w-0 flex-col gap-0.5">
            <dt className="text-xs text-muted-foreground">{figure.label}</dt>
            <dd className="text-base font-medium text-foreground tabular-nums">
              {formatTokens(figure.value, locale)}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export function chartCaption(
  metric: SpendMetric,
  window: LedgerWindow,
  gt: ReturnType<typeof useGT>,
): string {
  return window.bucket === "hour"
    ? metric === "tokens"
      ? gt`Hourly processed tokens`
      : gt`Hourly cost`
    : metric === "tokens"
      ? gt`Daily processed tokens`
      : gt`Daily cost`;
}

export function EmptyPeriod({ window }: { readonly window: LedgerWindow }) {
  const gt = useGT();
  return (
    <p className="py-12 text-center text-sm text-muted-foreground">
      {window.span === "day"
        ? gt`No usage on this day.`
        : window.span === 1
          ? gt`No usage in the past 24 hours.`
          : gt`No usage in the past ${{ days: window.span }} days.`}
    </p>
  );
}

/** The Cost and Tokens views: totals, a chart and a ranked table, both by the Group by value. */
const COST_OTHER_LABEL = msg("Other");

function costTypeSegments(cost: UsageCostByType): readonly ShareSegment[] {
  const order = ["input", "cacheRead", "cacheWrite", "output"] as const;
  return [
    ...order.map((type) => ({
      label: TOKEN_TYPE_LABELS[type],
      value: cost[type],
      color: tokenTypeColor(type),
    })),
    // Under half a cent is float residue from the split, not a category.
    {
      label: COST_OTHER_LABEL,
      value: cost.other >= 0.005 ? cost.other : 0,
      color: neutralInk(44),
    },
  ];
}

function TypeShares({
  totals,
  metric,
}: {
  readonly totals: UsageTotals;
  readonly metric: SpendMetric;
}) {
  const gt = useGT();
  const locale = useLocale();
  const costByType = metric === "cost" ? totals.costByType : undefined;
  const hasTokens = processedTokens(totals.tokens) > 0;
  if (costByType === undefined && !hasTokens) return null;
  return (
    <section className="grid gap-x-12 gap-y-8 lg:grid-cols-2">
      {costByType === undefined ? null : (
        <UsageShareBar
          label={gt`Cost by type`}
          segments={costTypeSegments(costByType)}
          format={(value) => formatUsd(value, locale)}
        />
      )}
      {hasTokens ? (
        <UsageShareBar
          label={gt`Tokens by type`}
          segments={tokenTypeSegments(totals.tokens)}
          format={(value) => formatTokens(value, locale)}
        />
      ) : null}
    </section>
  );
}

export function UsageSpendView({ frame }: { readonly frame: SpendFrame }) {
  const gt = useGT();
  const search = useUsageSearch();
  const group = search.group ?? "account";
  const filterRef = parseUsageItemRef(search.filter);
  const filterSelection = filterRef === null ? null : itemSelection(filterRef);
  const currentWindow = filterSelection?.window ?? frame.window;
  const query = ledgerQuery(currentWindow, group, filterSelection?.filter ?? {});
  const current = useUsageLedger(frame.environmentIds, query);
  const { shown, kept, window } = useShownLedger(
    current,
    JSON.stringify([group, search.filter ?? null, frame.environmentIds]),
    currentWindow,
  );
  const pageAccounts = usePageAccounts(frame, group === "account");
  const labels = useUsageLabelContext(
    group === "account"
      ? [...pageAccounts.keys, ...(shown.value?.groups.map((entry) => entry.key) ?? [])]
      : [],
    pageAccounts.loading,
  );
  const metric = frame.view;
  const colorOf = (key: string, index: number) => bandColor(group, key, index, labels.fleet);
  const presentationOf = (entry: Pick<UsageLedgerGroup, "key" | "label">) =>
    groupPresentation(group, entry, labels);
  const labelOf = (key: string) =>
    presentationOf(shown.value?.groups.find((entry) => entry.key === key) ?? { key, label: null })
      .name;

  return (
    <div data-usage-view={metric} className="flex flex-col gap-6">
      {filterRef === null ? null : <FilterChip frame={frame} filterRef={filterRef} />}
      <SpendReadGate
        read={shown}
        kept={kept}
        window={window}
        frame={frame}
        onRetry={() => refreshUsageRead(frame.environmentIds, { _tag: "ledger", query })}
        skeleton={<UsageSkeleton />}
      >
        {(result) =>
          result.totals.requests === 0 && result.groups.length === 0 ? (
            shown.backfilling ? null : (
              <EmptyPeriod window={window} />
            )
          ) : (
            <>
              <section className="grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
                <Headline
                  totals={result.totals}
                  previous={result.previousTotals}
                  metric={metric}
                  window={window}
                />
                <div className="flex min-w-0 flex-col gap-3">
                  <h2 className="text-sm font-medium text-foreground">
                    {chartCaption(metric, window, gt)}
                  </h2>
                  <UsageStackedChart
                    series={stackedSeries(result, metric, window)}
                    colorOf={colorOf}
                    labelOf={labelOf}
                    metric={metric}
                    window={window}
                    timeZone={frame.timeZone}
                    hour12={frame.hour12}
                    caption={chartCaption(metric, window, gt)}
                    showBandNames
                  />
                </div>
              </section>
              <TotalsSection totals={result.totals} />
              <TypeShares totals={result.totals} metric={metric} />
              <section className="flex flex-col gap-3">
                <div className="flex items-center justify-between gap-3">
                  <h2 className="text-sm font-medium text-foreground">
                    <T>Breakdown</T>
                  </h2>
                  <GroupBySelect group={group} />
                </div>
                <BreakdownTable
                  result={result}
                  group={group}
                  metric={metric}
                  colorOf={colorOf}
                  presentationOf={presentationOf}
                />
              </section>
            </>
          )
        }
      </SpendReadGate>
    </div>
  );
}
