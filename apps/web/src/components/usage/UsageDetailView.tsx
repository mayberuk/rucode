import { Link } from "@tanstack/react-router";
import type {
  UsageActivityResult,
  UsageLedgerGroup,
  UsageLedgerResult,
  UsageTotals,
} from "@t3tools/contracts/usageLedger";
import type { AccountFleet } from "@t3tools/shared/accountRegistry";
import { cacheHitRate } from "@t3tools/shared/usageInsights";
import { formatCount, formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import * as DateTime from "effect/DateTime";
import { T, Var, part, plural, useGT, useLocale, useMessages } from "gt-react";
import { ArrowLeftIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import {
  refreshUsageRead,
  useUsageAccounts,
  useUsageActivity,
  useUsageLedger,
  type UsageFleetView,
} from "../../state/usageInsights";
import { poolDisplayName } from "../settings/addAccountDialog.logic";
import { useSwitchingRulesSource } from "../settings/accountsSettingsView";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { formatClock, TOKEN_TYPE_LABELS, tokenTypeColor } from "./usageBreakdown";
import type { UsageItemRef } from "./usageSearch";
import { METRIC_OPTIONS } from "./usageShortcuts";
import {
  costPerAgentHour,
  detailSections,
  groupPresentation,
  itemSelection,
  ledgerQuery,
  machineCoverage,
  metricValue,
  neutralInk,
  pauseCandidateFor,
  processedTokens,
  rankGroups,
  remainder,
  tokenTypeRows,
  totalSeries,
  type DetailTopList,
  type LabelContext,
  type LedgerWindow,
} from "./usageSpend.logic";
import {
  chartCaption,
  EmptyPeriod,
  GroupName,
  Headline,
  ItemRowLink,
  linkRowClass,
  MachinesReporting,
  plainRowClass,
  RowBar,
  RowChevron,
  SpendReadGate,
  TotalsSection,
  UsageSkeleton,
  useReadTimedOut,
  useShownLedger,
  useUsageItem,
  useUsageSearch,
  type SpendFrame,
} from "./UsageSpendView";
import { UsageStackedChart } from "./UsageStackedChart";

const TOP_ROWS = 5;
const NEUTRAL_ROW_STEPS = [100, 72, 50, 34, 22];

/** The header breadcrumb of a detail view: Back, then Usage / Cost / the item's name. */
export function UsageDetailBreadcrumb({
  frame,
  itemRef,
}: {
  readonly frame: SpendFrame;
  readonly itemRef: UsageItemRef;
}) {
  const gt = useGT();
  const m = useMessages();
  const search = useUsageSearch();
  const { presentation } = useUsageItem(frame, itemRef);
  const list = { ...search, detail: undefined };
  const viewLabel = METRIC_OPTIONS.find((option) => option.value === frame.view)?.label;
  return (
    <div className="flex min-w-0 items-center gap-3">
      <Button size="xs" variant="ghost" render={<Link to="/usage" search={list} />}>
        <ArrowLeftIcon aria-hidden />
        {gt({ context: "return to the previous view" })`Back`}
      </Button>
      <WorkspaceBreadcrumb ariaLabel={gt`Usage breadcrumb`} className="min-w-0">
        <WorkspaceBreadcrumbItem>
          <h1>
            <T>Usage</T>
          </h1>
        </WorkspaceBreadcrumbItem>
        <WorkspaceBreadcrumbSeparator />
        <WorkspaceBreadcrumbItem>
          <InlineButton render={<Link to="/usage" search={list} />}>
            {viewLabel === undefined ? null : m(viewLabel)}
          </InlineButton>
        </WorkspaceBreadcrumbItem>
        <WorkspaceBreadcrumbSeparator />
        <WorkspaceBreadcrumbItem current className="min-w-10">
          <WorkspaceBreadcrumbText>{presentation.name}</WorkspaceBreadcrumbText>
        </WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>
    </div>
  );
}

function SubRead({
  read,
  onRetry,
  children,
}: {
  readonly read: UsageFleetView<UsageLedgerResult>;
  readonly onRetry: () => void;
  readonly children: (value: UsageLedgerResult) => ReactNode;
}) {
  if (read.value !== null) return children(read.value);
  if (read.pending) return <Skeleton className="h-24" />;
  return (
    <p className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
      <T>This list could not be read.</T>
      <Button size="xs" variant="outline" onClick={onRetry}>
        <T>Try again</T>
      </Button>
    </p>
  );
}

function SectionHeading({ title, aside }: { readonly title: string; readonly aside?: ReactNode }) {
  return (
    <div className="flex h-6 items-center justify-between gap-3">
      <h2 className="text-sm font-medium text-foreground">{title}</h2>
      {aside}
    </div>
  );
}

function ByModel({
  result,
  labels,
}: {
  readonly result: UsageLedgerResult;
  readonly labels: LabelContext;
}) {
  const gt = useGT();
  const locale = useLocale();
  const search = useUsageSearch();
  const rows = rankGroups(result.groups, "cost");
  const peak = Math.max(0, ...rows.map((row) => row.totals.costUsd));
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="border-b border-border text-right text-xs whitespace-nowrap text-muted-foreground">
          <th className="w-full py-2 pl-2 text-left font-normal">{gt`Model`}</th>
          <th className="py-2 pl-6 font-normal">
            <T>Cost</T>
          </th>
          <th className="py-2 pl-6 font-normal">
            <T context="column heading, percentage share">Share</T>
          </th>
          <th className="py-2 pl-6 font-normal">
            <T>Tokens</T>
          </th>
          <th className="w-8 py-2 font-normal">
            <span className="sr-only">{gt`Open insights`}</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => {
          const presentation = groupPresentation("model", row, labels);
          const itemRef = { groupBy: "model" as const, key: row.key };
          const linkable = itemSelection(itemRef) !== null;
          return (
            <tr key={row.key} className={linkable ? linkRowClass : plainRowClass}>
              <td className="py-2.5 pl-2 text-left whitespace-normal">
                {linkable ? (
                  <ItemRowLink search={search} itemRef={itemRef} presentation={presentation} />
                ) : (
                  <span className="flex items-center gap-2">
                    <GroupName presentation={presentation} />
                  </span>
                )}
                <RowBar
                  share={peak === 0 ? 0 : row.totals.costUsd / peak}
                  color={neutralInk(NEUTRAL_ROW_STEPS[Math.min(index, 4)]!)}
                />
              </td>
              <td className="py-2.5 pl-6 text-foreground">
                {formatUsd(row.totals.costUsd, locale)}
              </td>
              <td className="py-2.5 pl-6">
                {result.totals.costUsd === 0
                  ? ""
                  : formatPercent(row.totals.costUsd / result.totals.costUsd, undefined, locale)}
              </td>
              <td className="py-2.5 pl-6">
                {formatTokens(processedTokens(row.totals.tokens), locale)}
              </td>
              <td className="py-2.5 pr-3 pl-1">{linkable ? <RowChevron /> : null}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function ByTokenType({ totals }: { readonly totals: UsageTotals }) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const rows = tokenTypeRows(totals.tokens);
  const peak = Math.max(0, ...rows.map((row) => row.tokens));
  const hitRate = cacheHitRate(totals.tokens);
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <SectionHeading
        title={gt`By token type`}
        aside={
          hitRate === null ? null : (
            <p className="text-xs text-muted-foreground tabular-nums">
              <T>
                <span className="text-base font-medium text-foreground">
                  <Var>{formatPercent(hitRate, undefined, locale)}</Var>
                </span>{" "}
                cache hit
              </T>
            </p>
          )
        }
      />
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-right text-xs whitespace-nowrap text-muted-foreground">
            <th className="w-full py-2 pl-2 text-left font-normal">
              {gt({ context: "token type column heading" })`Type`}
            </th>
            <th className="py-2 pl-6 font-normal">
              <T>Tokens</T>
            </th>
            <th className="py-2 pl-6 pr-2 font-normal">
              <T context="column heading, percentage share">Share</T>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.type} className={plainRowClass}>
              <td className="py-2.5 pl-2 text-left whitespace-normal">
                <span className="text-foreground">{m(TOKEN_TYPE_LABELS[row.type])}</span>
                <RowBar
                  share={peak === 0 ? 0 : row.tokens / peak}
                  color={tokenTypeColor(row.type)}
                />
              </td>
              <td className="py-2.5 pl-6 text-foreground">{formatTokens(row.tokens, locale)}</td>
              <td className="py-2.5 pl-6 pr-2">{formatPercent(row.share, undefined, locale)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function TopList({
  kind,
  result,
  itemTotals,
  costHeading,
  labels,
}: {
  readonly kind: DetailTopList;
  readonly result: UsageLedgerResult;
  readonly itemTotals: UsageTotals;
  readonly costHeading: string;
  readonly labels: LabelContext;
}) {
  const gt = useGT();
  const locale = useLocale();
  const rows = rankGroups(result.groups, "cost").slice(0, TOP_ROWS);
  const rest = remainder(itemTotals, rows);
  const perHour = kind !== "threads";
  const share = (cost: number) =>
    itemTotals.costUsd === 0 ? "" : formatPercent(cost / itemTotals.costUsd, undefined, locale);
  const name = (row: UsageLedgerGroup) =>
    groupPresentation(kind === "threads" ? "thread" : "session", row, labels);
  return (
    <table className="w-full text-sm">
      <thead>
        <tr className="border-b border-border text-right text-xs whitespace-nowrap text-muted-foreground">
          <th className="w-full py-2 pl-2 text-left font-normal">
            {kind === "threads"
              ? gt({ context: "usage group by option" })`Thread`
              : kind === "agents"
                ? gt`Agent`
                : gt({ context: "an agent session" })`Session`}
          </th>
          <th className="py-2 pl-6 font-normal">{costHeading}</th>
          <th className={perHour ? "py-2 pl-6 font-normal" : "py-2 pl-6 pr-2 font-normal"}>
            <T context="column heading, percentage share">Share</T>
          </th>
          {perHour ? <th className="py-2 pl-6 pr-2 font-normal">{gt`Cost / hour`}</th> : null}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => {
          const rate = costPerAgentHour(row.totals);
          return (
            <tr key={row.key} className={plainRowClass}>
              <td className="py-2.5 pl-2 text-left whitespace-normal">
                <span className="flex items-center gap-2 text-foreground">
                  <GroupName presentation={name(row)} />
                </span>
              </td>
              <td className="py-2.5 pl-6 text-foreground">
                {formatUsd(row.totals.costUsd, locale)}
              </td>
              <td className={perHour ? "py-2.5 pl-6" : "py-2.5 pl-6 pr-2"}>
                {share(row.totals.costUsd)}
              </td>
              {perHour ? (
                <td className="py-2.5 pl-6 pr-2">{rate === null ? "" : formatUsd(rate, locale)}</td>
              ) : null}
            </tr>
          );
        })}
        {rest === null ? null : (
          <tr className={plainRowClass}>
            <td className="py-2.5 pl-2 text-left whitespace-normal">
              <span className="text-foreground/80">
                {kind === "threads"
                  ? gt`All other threads, terminals and agents`
                  : kind === "agents"
                    ? gt`All other agents`
                    : gt`All other sessions`}
              </span>
            </td>
            <td className="py-2.5 pl-6">{formatUsd(rest.costUsd, locale)}</td>
            <td className={perHour ? "py-2.5 pl-6" : "py-2.5 pl-6 pr-2"}>{share(rest.costUsd)}</td>
            {perHour ? <td /> : null}
          </tr>
        )}
      </tbody>
    </table>
  );
}

function RightNow({
  frame,
  activity,
  running,
  perHour,
}: {
  readonly frame: SpendFrame;
  readonly activity: UsageFleetView<UsageActivityResult>;
  readonly running: number;
  readonly perHour: number;
}) {
  const gt = useGT();
  const locale = useLocale();
  const loading = activity.value === null && activity.pending;
  const timedOut = useReadTimedOut(loading);
  if (activity.value === null) {
    return (
      <dd>
        {loading && !timedOut ? (
          <Skeleton className="h-6 w-16" />
        ) : (
          <span className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>
              <T>Running agents could not be read.</T>
            </span>
            <Button
              size="xs"
              variant="outline"
              onClick={() => refreshUsageRead(frame.environmentIds, { _tag: "activity" })}
            >
              <T>Try again</T>
            </Button>
          </span>
        )}
      </dd>
    );
  }
  return (
    <>
      <dd className="text-base font-medium text-foreground tabular-nums">
        {running === 0 ? gt`No agents running` : formatUsd(perHour / running, locale)}
      </dd>
      <dd className="text-xs text-muted-foreground tabular-nums">
        {gt`${{ cost: formatUsd(perHour, locale) }} per hour in all`}
      </dd>
    </>
  );
}

function InitiativeNow({
  frame,
  slug,
  totals,
  ledger,
  fleet,
}: {
  readonly frame: SpendFrame;
  readonly slug: string;
  readonly totals: UsageTotals;
  readonly ledger: UsageFleetView<UsageLedgerResult>;
  readonly fleet: AccountFleet;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const activity = useUsageActivity(frame.environmentIds);
  const accounts = useUsageAccounts(frame.environmentIds);
  const rules = useSwitchingRulesSource().settings;
  const now = DateTime.makeUnsafe(`${useNowMinute()}:00Z`);
  const row = activity.value?.rows.find(
    (entry) => entry.consumer.kind === "initiative" && entry.consumer.key === slug,
  );
  const perHour = row?.accounts.reduce((sum, account) => sum + account.costPerHourUsd, 0) ?? 0;
  const running = row?.activeSessions ?? 0;
  const thisPeriod = costPerAgentHour(totals);
  const namedAbove = new Set(
    machineCoverage(ledger, frame.selected).missing.map((machine) => machine.environmentId),
  );
  const missingHereOnly =
    activity.value !== null &&
    machineCoverage(activity, frame.selected).missing.some(
      (machine) => !namedAbove.has(machine.environmentId),
    );
  const pause =
    activity.value === null || accounts.value === null
      ? null
      : pauseCandidateFor(slug, fleet, accounts.value, activity.value, now, rules);
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <SectionHeading
        title={gt`Cost per agent-hour`}
        aside={
          running === 0 ? null : (
            <p className="text-xs text-muted-foreground tabular-nums">
              {gt`${plural(
                { count: running },
                {
                  one: part`${{ count: running }} agent running`,
                  other: part`${{ count: running }} agents running`,
                },
              )}`}
            </p>
          )
        }
      />
      <dl className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 md:grid-cols-4">
        <div className="flex min-w-0 flex-col gap-0.5">
          <dt className="text-xs text-muted-foreground">{gt`This period`}</dt>
          <dd className="text-base font-medium text-foreground tabular-nums">
            {thisPeriod === null ? gt`Not measured` : formatUsd(thisPeriod, locale)}
          </dd>
          <dd className="text-xs text-muted-foreground tabular-nums">
            {gt`over ${{ hours: formatCount(totals.activeHours, locale) }} agent-hours`}
          </dd>
        </div>
        <div className="flex min-w-0 flex-col gap-0.5">
          <dt className="text-xs text-muted-foreground">{gt`Right now`}</dt>
          <RightNow frame={frame} activity={activity} running={running} perHour={perHour} />
        </div>
      </dl>
      {missingHereOnly ? (
        <MachinesReporting
          read={activity}
          frame={frame}
          onRetry={() => refreshUsageRead(frame.environmentIds, { _tag: "activity" })}
        />
      ) : null}
      {pause === null ? null : (
        <p className="inline-flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <Badge variant="outline">{gt`Pause candidate`}</Badge>
          <span>
            {gt`${{ pool: poolDisplayName(pause.pool.key, pause.pool.provider, fleet, m) }} runs out at ${{
              time: formatClock(pause.gap.start, { ...frame, locale }),
            }}`}
          </span>
        </p>
      )}
    </section>
  );
}

/**
 * One grouped item: its total, one chart, by model, by token type and its top threads or agents.
 * `afterSections` follows them, and the empty period too, since it is not read from the ledger.
 */
export function UsageDetailView({
  frame,
  itemRef,
  afterSections,
}: {
  readonly frame: SpendFrame;
  readonly itemRef: UsageItemRef;
  readonly afterSections?: ReactNode;
}) {
  const gt = useGT();
  const locale = useLocale();
  const search = useUsageSearch();
  const selection = itemSelection(itemRef);
  const currentWindow = selection?.window ?? frame.window;
  const filter = selection?.filter ?? {};
  const sections = detailSections(itemRef.groupBy);
  const itemQuery = ledgerQuery(currentWindow, itemRef.groupBy, filter);
  const modelQueryFor = (of: LedgerWindow) => ledgerQuery(of, "model", filter);
  const topQueryFor = (of: LedgerWindow) => ledgerQuery(of, sections.topListGroupBy, filter);
  const allQueryFor = (of: LedgerWindow) => ledgerQuery(of, search.group ?? "account", {});
  const { item, labels, presentation } = useUsageItem(frame, itemRef);
  const { shown, kept, window } = useShownLedger(item, JSON.stringify(itemRef), currentWindow);
  const pageWindow = selection?.window === undefined ? window : frame.window;
  // The lists belong to the total above them, so they stay on its window while it is kept. The
  // new period's lists are read alongside, so they are ready when its total is.
  useUsageLedger(frame.environmentIds, modelQueryFor(currentWindow));
  useUsageLedger(frame.environmentIds, topQueryFor(currentWindow));
  useUsageLedger(frame.environmentIds, allQueryFor(frame.window));
  const models = useUsageLedger(frame.environmentIds, modelQueryFor(window));
  const top = useUsageLedger(frame.environmentIds, topQueryFor(window));
  const all = useUsageLedger(frame.environmentIds, allQueryFor(pageWindow));
  const metric = frame.view;
  const color = presentation.account?.color ?? neutralInk(100);
  const refresh = (query: typeof itemQuery) =>
    refreshUsageRead(frame.environmentIds, { _tag: "ledger", query });
  const allTotal = all.value === null ? null : metricValue(all.value.totals, metric);

  return (
    <div
      data-usage-view={metric}
      data-usage-detail={itemRef.groupBy}
      className="flex flex-col gap-6"
    >
      <SpendReadGate
        read={shown}
        kept={kept}
        window={window}
        frame={frame}
        onRetry={() => {
          refresh(itemQuery);
          refresh(modelQueryFor(currentWindow));
          refresh(topQueryFor(currentWindow));
        }}
        skeleton={<UsageSkeleton />}
      >
        {(result) =>
          result.totals.requests === 0 ? (
            <>
              {shown.backfilling ? null : <EmptyPeriod window={window} />}
              {afterSections}
            </>
          ) : (
            <>
              <section className="grid gap-6 lg:grid-cols-[minmax(0,18rem)_minmax(0,1fr)]">
                <div className="flex min-w-0 flex-col gap-1">
                  {presentation.account === null ? null : (
                    <div className="flex min-w-0 items-center gap-2 pb-1 text-sm text-foreground">
                      <GroupName presentation={presentation} />
                    </div>
                  )}
                  <Headline
                    totals={result.totals}
                    previous={result.previousTotals}
                    metric={metric}
                    window={window}
                  >
                    {allTotal === null || allTotal === 0 ? null : (
                      <p className="text-xs text-muted-foreground tabular-nums">
                        {metric === "cost"
                          ? gt`${{ share: formatPercent(result.totals.costUsd / allTotal, undefined, locale) }} of all cost · ${{ tokens: formatTokens(processedTokens(result.totals.tokens), locale) }} tokens`
                          : gt`${{ share: formatPercent(processedTokens(result.totals.tokens) / allTotal, undefined, locale) }} of all tokens · ${{ cost: formatUsd(result.totals.costUsd, locale) }}`}
                      </p>
                    )}
                  </Headline>
                </div>
                <div className="flex min-w-0 flex-col gap-3">
                  <h2 className="text-sm font-medium text-foreground">
                    {chartCaption(metric, window, gt)}
                  </h2>
                  <UsageStackedChart
                    series={totalSeries(result, metric, window, itemRef.key)}
                    colorOf={() => color}
                    labelOf={() => presentation.name}
                    metric={metric}
                    window={window}
                    timeZone={frame.timeZone}
                    hour12={frame.hour12}
                    caption={chartCaption(metric, window, gt)}
                    showBandNames={false}
                  />
                </div>
              </section>
              <TotalsSection totals={result.totals} />
              <section className="grid gap-x-12 gap-y-8 lg:grid-cols-2">
                <section className="flex min-w-0 flex-col gap-2">
                  <SectionHeading title={gt`By model`} />
                  <SubRead read={models} onRetry={() => refresh(modelQueryFor(window))}>
                    {(value) => <ByModel result={value} labels={labels} />}
                  </SubRead>
                </section>
                <ByTokenType totals={result.totals} />
              </section>
              <section className="flex min-w-0 flex-col gap-2">
                <SectionHeading
                  title={
                    sections.topList === "agents"
                      ? gt`Top agents`
                      : sections.topList === "sessions"
                        ? gt`Sessions`
                        : gt`Top threads`
                  }
                />
                <SubRead read={top} onRetry={() => refresh(topQueryFor(window))}>
                  {(value) => (
                    <TopList
                      kind={sections.topList}
                      result={value}
                      itemTotals={result.totals}
                      costHeading={
                        sections.costOnAccount
                          ? gt`Cost on ${{ account: presentation.name }}`
                          : gt`Cost`
                      }
                      labels={labels}
                    />
                  )}
                </SubRead>
              </section>
              {sections.agentHours ? (
                <InitiativeNow
                  frame={frame}
                  slug={itemRef.key}
                  totals={result.totals}
                  ledger={shown}
                  fleet={labels.fleet}
                />
              ) : null}
              {afterSections}
            </>
          )
        }
      </SpendReadGate>
    </div>
  );
}
