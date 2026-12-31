import type { AccountSwitchingSettings } from "@t3tools/contracts/accountSwitching";
import type { AccountColor } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  USAGE_GROUP_NONE,
  USAGE_GROUP_OTHER,
  UsageRecordSource,
  type UsageLedgerFilter,
  type UsageLedgerGroup,
  type UsageLedgerQuery,
  type UsageLedgerResult,
  type UsageAccountReading,
  type UsageActivityResult,
  type UsageLedgerStatus,
  type UsageMachine,
  type UsageTokenSplit,
  type UsageTotals,
} from "@t3tools/contracts/usageLedger";
import {
  effectivePoolKey,
  poolScopeOf,
  type AccountFleet,
  type AccountFleetAccount,
  type AccountFleetPool,
} from "@t3tools/shared/accountRegistry";
import { forecastSwitchingCoverage } from "@t3tools/shared/accountSwitching";
import { formatDayShort } from "@t3tools/shared/usageFormat";
import {
  forecastPoolCoverage,
  pickPauseCandidate,
  stackTopGroups,
  type PoolCoverage,
} from "@t3tools/shared/usageInsights";
import * as DateTime from "effect/DateTime";
import { mSource, msg, type Msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import type { UsageFleetView } from "../../state/usageInsights";
import { accountDisplayLabel, fleetAccount } from "../settings/addAccountDialog.logic";
import { fleetPool } from "./usageAccounts.logic";
import type { UsageGroupByOption, UsageItemRef } from "./usageSearch";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const GROUP_BY_LABELS: Record<UsageGroupByOption, string | Msg> = {
  account: msg({ context: "usage group by option" })`Account`,
  model: msg({ context: "usage group by option" })`Model`,
  machine: msg({ context: "usage group by option" })`Machine`,
  project: msg({ context: "usage group by option" })`Project`,
  thread: msg({ context: "usage group by option" })`Thread`,
  initiative: msg({ context: "usage group by option" })`Initiative`,
  source: msg({ context: "usage group by option" })`Source`,
  day: msg({ context: "usage group by option" })`Day`,
};

const SOURCE_LABELS: Record<UsageRecordSource, string | Msg> = {
  thread: msg("RuCode thread"),
  coordinator: msg("Coordinator"),
  subagent: msg("Subagent"),
  dispatch: msg("Dispatch run"),
  terminal: msg({ context: "usage source" })`Terminal`,
  textGeneration: msg("Titles and commits"),
  unknown: msg({ context: "usage source" })`Unknown`,
};

export interface LedgerWindow {
  readonly start: DateTime.Utc;
  readonly end: DateTime.Utc;
  readonly bucket: UsageLedgerQuery["bucket"];
  /** How many days it looks back from now, or "day" for one calendar day. */
  readonly span: number | "day";
}

/**
 * The past 24 hours by hour, or whole days by day. Days start at UTC midnight because the
 * ledger buckets days in UTC. Each call ends at a new `now`, so a refresh is a new read.
 */
export function ledgerWindow(days: number, end: number): LedgerWindow {
  if (days <= 1) {
    return {
      start: DateTime.makeUnsafe(Math.floor((end - DAY_MS) / HOUR_MS) * HOUR_MS),
      end: DateTime.makeUnsafe(end),
      bucket: "hour",
      span: 1,
    };
  }
  return {
    start: DateTime.makeUnsafe(Math.floor(end / DAY_MS) * DAY_MS - (days - 1) * DAY_MS),
    end: DateTime.makeUnsafe(end),
    bucket: "day",
    span: days,
  };
}

const isSource = (key: string): key is UsageRecordSource =>
  (UsageRecordSource.literals as ReadonlyArray<string>).includes(key);

const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The ledger filter that selects one grouped item, and for a day the day itself as the window.
 * Null when the item is not something a read can select, such as "Other".
 */
export function itemSelection(
  ref: UsageItemRef,
): { readonly filter: UsageLedgerFilter; readonly window?: LedgerWindow } | null {
  const { groupBy, key } = ref;
  if (key === USAGE_GROUP_OTHER) return null;
  // Only the account filter documents USAGE_GROUP_NONE as a value it matches.
  if (key === USAGE_GROUP_NONE && groupBy !== "account") return null;
  switch (groupBy) {
    case "account":
      return { filter: { accountKeys: [key] } };
    case "model":
      return { filter: { models: [key] } };
    case "machine":
      return { filter: { environmentIds: [EnvironmentId.make(key)] } };
    case "project":
      return { filter: { projectIds: [key] } };
    case "thread":
      return { filter: { threadIds: [key] } };
    case "initiative":
      return { filter: { initiatives: [key] } };
    case "source":
      return isSource(key) ? { filter: { sources: [key] } } : null;
    case "day": {
      if (!DAY_KEY.test(key)) return null;
      const start = Date.parse(`${key}T00:00:00Z`);
      return {
        filter: {},
        window: {
          start: DateTime.makeUnsafe(start),
          end: DateTime.makeUnsafe(start + DAY_MS),
          bucket: "hour",
          span: "day",
        },
      };
    }
  }
}

export function ledgerQuery(
  window: LedgerWindow,
  groupBy: UsageLedgerQuery["groupBy"],
  filter: UsageLedgerFilter,
): UsageLedgerQuery {
  return {
    start: window.start,
    end: window.end,
    bucket: window.bucket,
    groupBy,
    filter,
    compareWithPrevious: true,
  };
}

/**
 * The reads on screen whose window is a chosen day. Moving the page's period leaves their
 * queries unchanged, so a refresh has to ask for them by name.
 */
export function fixedWindowQueries({
  detail,
  filter,
  group,
}: {
  readonly detail: UsageItemRef | null;
  readonly filter: UsageItemRef | null;
  readonly group: UsageGroupByOption;
}): ReadonlyArray<UsageLedgerQuery> {
  const ref = detail ?? filter;
  const selection = ref === null ? null : itemSelection(ref);
  if (selection?.window === undefined) return [];
  const { window, filter: ledgerFilter } = selection;
  const groupings =
    detail === null
      ? [group]
      : ([detail.groupBy, "model", detailSections(detail.groupBy).topListGroupBy] as const);
  return groupings.map((groupBy) => ledgerQuery(window, groupBy, ledgerFilter));
}

export interface SelectedEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** Only a readable environment is asked for usage. `settling` is still connecting. */
  readonly state: "readable" | "settling" | "unreadable" | "off";
  /** Why it is not readable, in the page's language; null when it is. */
  readonly problem: string | null;
}

export type MissingMachine = {
  readonly environmentId: EnvironmentId;
  readonly label: string;
} & (
  | { readonly cause: "silent"; readonly lastSeenAt: UsageMachine["lastSeenAt"] }
  | { readonly cause: "noLedger"; readonly reason: UsageLedgerStatus["reason"] }
  | { readonly cause: "failed" }
  | { readonly cause: "waiting" }
  | {
      readonly cause: "unreadable";
      readonly state: SelectedEnvironment["state"];
      readonly problem: string;
    }
);

export interface MachineCoverage {
  readonly reporting: number;
  readonly total: number;
  readonly missing: ReadonlyArray<MissingMachine>;
}

/**
 * Which machines the figures count. A selected environment that was not read itself still counts
 * as reporting when a linked machine passed its answer on.
 */
export function machineCoverage(
  read: Pick<
    UsageFleetView<unknown>,
    "machines" | "missingMachines" | "unavailable" | "failedEnvironments"
  >,
  selected: ReadonlyArray<SelectedEnvironment>,
): MachineCoverage {
  const known = new Set(read.machines.map((machine) => machine.environmentId));
  const unread = selected.filter((environment) => !known.has(environment.environmentId));
  const missing: ReadonlyArray<MissingMachine> = [
    ...read.missingMachines.map(({ environmentId, label, lastSeenAt }) => ({
      environmentId,
      label,
      cause: "silent" as const,
      lastSeenAt,
    })),
    ...read.unavailable.map((machine) => ({ ...machine, cause: "noLedger" as const })),
    ...unread.map(({ environmentId, label, state, problem }): MissingMachine => {
      if (problem !== null) return { environmentId, label, cause: "unreadable", state, problem };
      return read.failedEnvironments.includes(environmentId)
        ? { environmentId, label, cause: "failed" }
        : { environmentId, label, cause: "waiting" };
    }),
  ];
  const total = read.machines.length + unread.length;
  return { reporting: total - missing.length, total, missing };
}

export function processedTokens(tokens: UsageTokenSplit): number {
  return (
    tokens.input + tokens.cacheWrite5m + tokens.cacheWrite1h + tokens.cacheRead + tokens.output
  );
}

export type SpendMetric = "cost" | "tokens";

export const metricValue = (totals: UsageTotals, metric: SpendMetric) =>
  metric === "cost" ? totals.costUsd : processedTokens(totals.tokens);

/** Change against the period just before, as a fraction; null when there is nothing to compare. */
export function previousChange(
  current: UsageTotals,
  previous: UsageTotals | null,
  metric: SpendMetric,
): number | null {
  if (previous === null) return null;
  const before = metricValue(previous, metric);
  return before === 0 ? null : (metricValue(current, metric) - before) / before;
}

/** Ranked by the view's metric, days newest first; "Other" always last because it is not one item. */
export function rankGroups(
  groups: ReadonlyArray<UsageLedgerGroup>,
  metric: SpendMetric,
  groupBy?: UsageGroupByOption,
): ReadonlyArray<UsageLedgerGroup> {
  return groups.toSorted(
    (left, right) =>
      Number(left.key === USAGE_GROUP_OTHER) - Number(right.key === USAGE_GROUP_OTHER) ||
      (groupBy === "day"
        ? right.key.localeCompare(left.key)
        : metricValue(right.totals, metric) - metricValue(left.totals, metric)),
  );
}

export interface TopRows {
  readonly rows: ReadonlyArray<UsageLedgerGroup>;
  /** What the rows beyond the limit add up to; null when every row is shown. */
  readonly rest: {
    readonly count: number;
    readonly costUsd: number;
    readonly tokens: number;
  } | null;
}

export function topRows(groups: ReadonlyArray<UsageLedgerGroup>, limit: number): TopRows {
  const rows = groups.slice(0, limit);
  const hidden = groups.slice(limit);
  if (hidden.length === 0) return { rows, rest: null };
  return {
    rows,
    rest: {
      count: hidden.length,
      costUsd: hidden.reduce((sum, group) => sum + group.totals.costUsd, 0),
      tokens: hidden.reduce((sum, group) => sum + processedTokens(group.totals.tokens), 0),
    },
  };
}

/** The part of a total that its listed rows leave out, such as "All other threads". */
export function remainder(
  total: UsageTotals,
  rows: ReadonlyArray<UsageLedgerGroup>,
): { readonly costUsd: number; readonly tokens: number } | null {
  const costUsd = total.costUsd - rows.reduce((sum, row) => sum + row.totals.costUsd, 0);
  const tokens =
    processedTokens(total.tokens) -
    rows.reduce((sum, row) => sum + processedTokens(row.totals.tokens), 0);
  // Sums of floats leave fractions of a cent behind; those are not a row.
  return costUsd < 0.005 && tokens <= 0 ? null : { costUsd: Math.max(0, costUsd), tokens };
}

export interface FleetRegistryLoad {
  readonly loading: boolean;
  readonly failed: boolean;
}

/** Ordinals for account keys that no machine's registry holds any more, in key order. */
export function removedAccountOrdinals(
  keys: ReadonlyArray<string>,
  fleet: AccountFleet,
): ReadonlyMap<string, number> {
  const removed = [...new Set(keys)]
    .filter(
      (key) =>
        key !== USAGE_GROUP_NONE &&
        key !== USAGE_GROUP_OTHER &&
        !fleet.accounts.some((account) => account.key === key),
    )
    .toSorted();
  return new Map(removed.map((key, index) => [key, index + 1]));
}

export interface LabelContext {
  readonly fleet: AccountFleet;
  readonly registry: FleetRegistryLoad;
  readonly removedOrdinals: ReadonlyMap<string, number>;
  readonly locale?: string;
  readonly resolve?: MessageResolver;
}

export interface GroupPresentation {
  readonly name: string;
  /** Muted for names the page could not resolve to a real item. */
  readonly muted: boolean;
  readonly account: AccountFleetAccount | null;
}

function accountPresentation(key: string, context: LabelContext): GroupPresentation {
  const resolve = context.resolve ?? mSource;
  const known = fleetAccount(context.fleet, key as AccountFleetAccount["key"]);
  if (known !== null) {
    return {
      name: accountDisplayLabel(known, context.fleet, resolve),
      muted: false,
      account: known,
    };
  }
  // A registry still loading or failed may hold the account, so it is not called removed yet.
  if (context.registry.loading) {
    return { name: resolve(msg("Loading account…")), muted: true, account: null };
  }
  if (context.registry.failed) {
    return { name: resolve(msg("Unknown account")), muted: true, account: null };
  }
  const ordinal = context.removedOrdinals.get(key) ?? 1;
  return {
    name:
      ordinal <= 1 ? resolve(msg("Removed account")) : resolve(msg`Removed account ${{ ordinal }}`),
    muted: true,
    account: null,
  };
}

export function groupPresentation(
  groupBy: UsageGroupByOption | "session",
  group: Pick<UsageLedgerGroup, "key" | "label">,
  context: LabelContext,
): GroupPresentation {
  const resolve = context.resolve ?? mSource;
  const plain = (name: string, muted = false) => ({ name, muted, account: null });
  if (group.key === USAGE_GROUP_OTHER) return plain(resolve(msg("Other")), true);
  if (group.key === USAGE_GROUP_NONE) {
    switch (groupBy) {
      case "account":
        return plain(resolve(msg("No account")), true);
      case "project":
        return plain(resolve(msg("No project")), true);
      case "thread":
        return plain(resolve(msg("Not in a thread")), true);
      case "initiative":
        return plain(resolve(msg("Not in an initiative")), true);
      default:
        return plain(resolve(msg({ context: "usage group with no value" })`None`), true);
    }
  }
  switch (groupBy) {
    case "account":
      return accountPresentation(group.key, context);
    case "model":
    case "initiative":
      return plain(group.key);
    case "source":
      return isSource(group.key)
        ? plain(resolve(SOURCE_LABELS[group.key]))
        : plain(resolve(SOURCE_LABELS.unknown), true);
    case "day":
      return plain(formatDayShort(group.key, context.locale));
    case "machine":
      return group.label === null
        ? plain(resolve(msg("Unknown machine")), true)
        : plain(group.label);
    case "project":
      return group.label === null
        ? plain(resolve(msg("Unknown project")), true)
        : plain(group.label);
    case "thread":
      return group.label === null
        ? plain(resolve(msg("Untitled thread")), true)
        : plain(group.label);
    case "session":
      return group.label === null
        ? plain(resolve(msg({ context: "an agent session" })`Session`), true)
        : plain(group.label);
  }
}

/** The accessible name of a grouped row's link, which opens that item's insights. */
export function rowLinkName(
  groupBy: UsageGroupByOption,
  name: string,
  resolve: MessageResolver = mSource,
): string {
  return groupBy === "account"
    ? resolve(msg`Open ${{ name }}'s insights`)
    : resolve(msg`Open insights for ${{ name }}`);
}

/** Neutral steps from full ink down, for bands that carry no colour of their own. */
const NEUTRAL_STEPS = [100, 80, 62, 50, 40];
const OTHER_STEP = 30;

export const neutralInk = (percent: number) =>
  `color-mix(in oklab, var(--foreground) ${percent}%, var(--background))`;

export function bandColor(
  groupBy: UsageGroupByOption,
  key: string,
  index: number,
  fleet: AccountFleet,
): AccountColor | string {
  if (key === USAGE_GROUP_OTHER) return neutralInk(OTHER_STEP);
  if (groupBy === "account") {
    const account = fleetAccount(fleet, key as AccountFleetAccount["key"]);
    if (account !== null) return account.color;
  }
  return neutralInk(NEUTRAL_STEPS[Math.min(index, NEUTRAL_STEPS.length - 1)]!);
}

export interface StackedSeries {
  readonly buckets: ReadonlyArray<DateTime.Utc>;
  readonly bands: ReadonlyArray<{ readonly key: string; readonly values: ReadonlyArray<number> }>;
}

/** Every bucket of the window, so a day or hour with no requests reads as zero, not as missing. */
function windowBuckets(window: LedgerWindow): ReadonlyArray<DateTime.Utc> {
  const step = window.bucket === "hour" ? HOUR_MS : DAY_MS;
  const first = Math.floor(DateTime.toEpochMillis(window.start) / step) * step;
  const end = DateTime.toEpochMillis(window.end);
  const buckets: DateTime.Utc[] = [];
  for (let at = first; at < end; at += step) buckets.push(DateTime.makeUnsafe(at));
  return buckets;
}

/** The top five groups plus Other, one value per bucket of the window. */
export function stackedSeries(
  result: UsageLedgerResult,
  metric: SpendMetric,
  window: LedgerWindow,
): StackedSeries {
  const { keys, series } = stackTopGroups(result, metric);
  const buckets = windowBuckets(window);
  const byBucket = new Map(
    series.map((point) => [DateTime.toEpochMillis(point.bucketStart), point.values]),
  );
  return {
    buckets,
    bands: keys.map((key) => ({
      key,
      values: buckets.map((bucket) => {
        const value = byBucket
          .get(DateTime.toEpochMillis(bucket))
          ?.find((entry) => entry.key === key);
        return value === undefined ? 0 : metric === "cost" ? value.costUsd : value.tokens;
      }),
    })),
  };
}

/** One band: every group of the result summed per bucket, for a detail view's single chart. */
export function totalSeries(
  result: UsageLedgerResult,
  metric: SpendMetric,
  window: LedgerWindow,
  key: string,
): StackedSeries {
  const buckets = windowBuckets(window);
  const byBucket = new Map(
    result.series.map((point) => [
      DateTime.toEpochMillis(point.bucketStart),
      point.values.reduce(
        (sum, value) => sum + (metric === "cost" ? value.costUsd : value.tokens),
        0,
      ),
    ]),
  );
  return {
    buckets,
    bands: [
      { key, values: buckets.map((bucket) => byBucket.get(DateTime.toEpochMillis(bucket)) ?? 0) },
    ],
  };
}

export type DetailTopList = "threads" | "agents" | "sessions";

export interface DetailSections {
  readonly topList: DetailTopList;
  readonly topListGroupBy: "thread" | "session";
  /** An account's top threads count only the cost that ran on that account. */
  readonly costOnAccount: boolean;
  readonly agentHours: boolean;
}

export function detailSections(groupBy: UsageGroupByOption): DetailSections {
  switch (groupBy) {
    case "initiative":
      return {
        topList: "agents",
        topListGroupBy: "session",
        costOnAccount: false,
        agentHours: true,
      };
    // A thread's own top threads would be itself, so its detail lists the sessions it ran.
    case "thread":
      return {
        topList: "sessions",
        topListGroupBy: "session",
        costOnAccount: false,
        agentHours: false,
      };
    case "account":
      return {
        topList: "threads",
        topListGroupBy: "thread",
        costOnAccount: true,
        agentHours: false,
      };
    default:
      return {
        topList: "threads",
        topListGroupBy: "thread",
        costOnAccount: false,
        agentHours: false,
      };
  }
}

/** Cost per hour of agent activity; null when no session ran long enough to measure. */
export function costPerAgentHour(totals: UsageTotals): number | null {
  return totals.activeHours > 0 ? totals.costUsd / totals.activeHours : null;
}

export interface TokenTypeRow {
  readonly type: "input" | "output" | "cacheRead" | "cacheWrite";
  readonly tokens: number;
  readonly share: number;
}

export function tokenTypeRows(tokens: UsageTokenSplit): ReadonlyArray<TokenTypeRow> {
  const total = processedTokens(tokens);
  const share = (value: number) => (total === 0 ? 0 : value / total);
  return [
    { type: "input", tokens: tokens.input, share: share(tokens.input) },
    { type: "output", tokens: tokens.output, share: share(tokens.output) },
    { type: "cacheRead", tokens: tokens.cacheRead, share: share(tokens.cacheRead) },
    {
      type: "cacheWrite",
      tokens: tokens.cacheWrite5m + tokens.cacheWrite1h,
      share: share(tokens.cacheWrite5m + tokens.cacheWrite1h),
    },
  ];
}

/**
 * The pool whose forecast gap the shared helper would close by pausing this initiative. Pools and
 * gaps are the Accounts view's: every account's pool, and with the switching rules known, the gap
 * left after planned moves.
 */
export function pauseCandidateFor(
  slug: string,
  fleet: AccountFleet,
  readings: ReadonlyArray<UsageAccountReading>,
  activity: UsageActivityResult,
  now: DateTime.Utc,
  rules: AccountSwitchingSettings | null,
): { readonly pool: AccountFleetPool; readonly gap: NonNullable<PoolCoverage["gap"]> } | null {
  const pools = new Map(
    fleet.accounts.map((account) => {
      const key = effectivePoolKey(account);
      return [key, fleetPool({ key, provider: account.provider, scope: poolScopeOf(key) }, fleet)];
    }),
  );
  for (const pool of pools.values()) {
    const coverage =
      rules === null
        ? forecastPoolCoverage(pool, fleet, readings, now)
        : forecastSwitchingCoverage(pool, fleet, readings, rules, now);
    const candidate = pickPauseCandidate(coverage, activity);
    if (coverage.gap !== null && candidate?.kind === "initiative" && candidate.key === slug) {
      return { pool, gap: coverage.gap };
    }
  }
  return null;
}
