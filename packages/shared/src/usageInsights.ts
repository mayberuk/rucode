import type { AccountKey } from "@t3tools/contracts/accounts";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import {
  USAGE_GROUP_OTHER,
  USAGE_LEDGER_GROUP_LIMIT,
  USAGE_LEDGER_SERIES_LIMIT,
  type ConfirmedLimit,
  type UsageAccountReading,
  type UsageActivityResult,
  type UsageActivityRow,
  type UsageConsumer,
  type UsageCostByType,
  type UsageFleetRead,
  type UsageLedgerGroup,
  type UsageLedgerResult,
  type UsageMachine,
  type UsageMachineAnswer,
  type UsageMachineState,
  type UsageReadBody,
  type UsageSeriesPoint,
  type UsageTokenSplit,
  type UsageTotals,
  type UsageWindowForecast,
  type UsageWindowResult,
} from "@t3tools/contracts/usageLedger";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { effectivePoolKey, type AccountFleet, type AccountFleetPool } from "./accountRegistry.ts";
import { paceOf, remainingPercent } from "./usageLimits.ts";

/** @public */
export const USAGE_STALE_AFTER_MINUTES = 15;
/** @public */
export const USAGE_PACE_LOOKBACK_MINUTES = 60;
/** @public */
export const USAGE_LANES_HOURS = 6;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const millis = (at: DateTime.Utc) => DateTime.toEpochMillis(at);
const utc = (ms: number): DateTime.Utc => DateTime.makeUnsafe(ms);
const millisOrNull = (at: DateTime.Utc | null) => (at === null ? null : millis(at));
const newestFirst = <T extends { readonly asOf: DateTime.Utc }>(items: ReadonlyArray<T>) =>
  [...items].sort((left, right) => millis(right.asOf) - millis(left.asOf));

function sum<T>(items: ReadonlyArray<T>, value: (item: T) => number): number {
  return items.reduce((total, item) => total + value(item), 0);
}

function groupBy<T>(items: Iterable<T>, key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const existing = groups.get(key(item));
    if (existing) existing.push(item);
    else groups.set(key(item), [item]);
  }
  return groups;
}

const SCOPED_WINDOW_PREFIX = "seven_day_";

// Codex `individual` and Claude `monthly_spend` are spent only past the plan windows, so they
// block an account only when it has no plan window (mirrors exhaustedUsageWindow in usageLimits.ts).
const PAST_PLAN_WINDOW_IDS: ReadonlySet<string> = new Set(["individual", "monthly_spend"]);

// Mirrors windowLimitsModel in the server's claudeUsageLimits.ts: an account-wide view has no
// model, so a model-scoped weekly window blocks nothing here.
export function blockingWindows<T extends { readonly windowId: string }>(
  windows: ReadonlyArray<T>,
): ReadonlyArray<T> {
  const accountWide = windows.filter(({ windowId }) => !windowId.startsWith(SCOPED_WINDOW_PREFIX));
  return accountWide.some(({ windowId }) => !PAST_PLAN_WINDOW_IDS.has(windowId))
    ? accountWide.filter(({ windowId }) => !PAST_PLAN_WINDOW_IDS.has(windowId))
    : accountWide;
}

// Probes and stream events can report one reset with different sub-second precision; no two
// resets fall within a minute of each other, so the minute names the reset period.
export const resetPeriod = (resetsAt: DateTime.Utc | null) =>
  resetsAt === null ? null : Math.round(millis(resetsAt) / MINUTE);

function latestExhaustedReset(
  windows: ReadonlyArray<{
    readonly windowId: string;
    readonly usedPercent: number;
    readonly resetsAt: DateTime.Utc | null;
  }>,
  now: DateTime.Utc,
  confirmedLimits: ReadonlyArray<ConfirmedLimit>,
): DateTime.Utc | null {
  const resets = blockingWindows(windows).flatMap(({ usedPercent, resetsAt }) =>
    usedPercent >= 100 && resetsAt !== null && millis(resetsAt) > millis(now)
      ? [millis(resetsAt)]
      : [],
  );
  for (const limit of confirmedLimits) {
    if (limit.modelIds === null && millis(limit.until) > millis(now))
      resets.push(millis(limit.until));
  }
  return resets.length === 0 ? null : utc(Math.max(...resets));
}

function parseReset(window: ServerProviderUsageWindow): DateTime.Utc | null {
  if (window.resetsAt === undefined) return null;
  return Option.getOrNull(Option.map(DateTime.make(window.resetsAt), DateTime.toUtc));
}

export function limitedUntilFor(
  limits: ServerProviderUsageLimits | undefined,
  now: DateTime.Utc,
  confirmedLimits: ReadonlyArray<ConfirmedLimit> = [],
): DateTime.Utc | null {
  return latestExhaustedReset(
    (limits?.windows ?? []).map((window) => ({
      windowId: window.id,
      usedPercent: window.usedPercent,
      resetsAt: parseReset(window),
    })),
    now,
    confirmedLimits,
  );
}

function leastSquaresSlope(points: ReadonlyArray<readonly [number, number]>): number | null {
  if (points.length < 2) return null;
  const meanX = sum(points, ([x]) => x) / points.length;
  const meanY = sum(points, ([, y]) => y) / points.length;
  const spread = sum(points, ([x]) => (x - meanX) ** 2);
  if (spread === 0) return null;
  return sum(points, ([x, y]) => (x - meanX) * (y - meanY)) / spread;
}

export function forecastWindow(
  samples: ReadonlyArray<{
    at: DateTime.Utc;
    usedPercent: number;
    resetsAt: DateTime.Utc | null;
  }>,
  current: ServerProviderUsageWindow,
  observedAt: DateTime.Utc,
  now: DateTime.Utc,
): UsageWindowForecast {
  const nowMs = millis(now);
  const resetsAt = parseReset(current);
  const resetMs = millisOrNull(resetsAt);
  const period = resetPeriod(resetsAt);
  const since = nowMs - USAGE_PACE_LOOKBACK_MINUTES * MINUTE;
  const slope = leastSquaresSlope(
    samples
      .filter((sample) => millis(sample.at) >= since && resetPeriod(sample.resetsAt) === period)
      .map((sample) => [(millis(sample.at) - since) / HOUR, sample.usedPercent] as const),
  );
  const pointsPerHour = slope === null ? null : Math.max(0, slope);
  const left = Math.max(0, 100 - current.usedPercent);
  let runsOutAt: DateTime.Utc | null = null;
  let unusedAtResetPercent: number | null = null;
  if (pointsPerHour !== null && resetMs !== null && resetMs > nowMs) {
    // A full window that has stopped moving would otherwise divide zero by zero.
    const runsOutMs = left === 0 ? nowMs : Math.round(nowMs + (left / pointsPerHour) * HOUR);
    if (runsOutMs < resetMs) runsOutAt = utc(runsOutMs);
    const unused = left - (pointsPerHour * (resetMs - nowMs)) / HOUR;
    if (unused > 0) unusedAtResetPercent = unused;
  }
  return {
    windowId: current.id,
    kind: current.kind,
    label: current.label,
    usedPercent: current.usedPercent,
    resetsAt,
    windowDurationMins: current.windowDurationMins ?? null,
    observedAt,
    stale: nowMs - millis(observedAt) > USAGE_STALE_AFTER_MINUTES * MINUTE,
    pointsPerHour,
    pace: paceOf(current, nowMs),
    runsOutAt,
    unusedAtResetPercent,
  };
}

const percentLeft = (window: UsageWindowForecast) =>
  remainingPercent({
    id: window.windowId,
    kind: window.kind,
    label: window.label,
    usedPercent: window.usedPercent,
  });

export function tighterWindow(
  windows: ReadonlyArray<UsageWindowForecast>,
): UsageWindowForecast | null {
  const duration = (window: UsageWindowForecast) => window.windowDurationMins ?? Infinity;
  return windows.reduce<UsageWindowForecast | null>((tightest, window) => {
    if (tightest === null) return window;
    const difference = percentLeft(window) - percentLeft(tightest);
    return difference < 0 || (difference === 0 && duration(window) < duration(tightest))
      ? window
      : tightest;
  }, null);
}

const MACHINE_STATE_RANK: Record<UsageMachineState, number> = {
  answered: 3,
  failed: 2,
  offline: 1,
  unsupported: 0,
};

export function mergeUsageFleetReads(reads: ReadonlyArray<UsageFleetRead>): UsageFleetRead {
  const newest = newestFirst(reads);
  const machines = new Map<string, UsageMachine>();
  // Seeded in the caller's order so the machine list does not reshuffle as reads refresh.
  const order = new Set(reads.flatMap((read) => read.machines.map((m) => m.environmentId)));
  for (const read of newest) {
    for (const machine of read.machines) {
      const seen = machines.get(machine.environmentId);
      if (!seen || MACHINE_STATE_RANK[machine.state] > MACHINE_STATE_RANK[seen.state]) {
        machines.set(machine.environmentId, machine);
      }
    }
  }
  const answers = new Map<string, UsageMachineAnswer>();
  for (const answer of newestFirst(reads.flatMap((read) => read.answers))) {
    if (!answers.has(answer.environmentId)) answers.set(answer.environmentId, answer);
  }
  const merged = [...order].map((environmentId) => machines.get(environmentId)!);
  return {
    asOf: newest[0]?.asOf ?? utc(0),
    partial: merged.some((machine) => machine.state !== "answered"),
    machines: merged,
    answers: [...order].flatMap((environmentId) => answers.get(environmentId) ?? []),
  };
}

type ResultOf<Tag extends UsageReadBody["_tag"]> = Extract<
  UsageReadBody,
  { readonly _tag: Tag }
>["result"];

function resultsOf<Tag extends UsageReadBody["_tag"]>(
  answers: ReadonlyArray<UsageMachineAnswer>,
  tag: Tag,
): ReadonlyArray<ResultOf<Tag>> {
  return newestFirst(answers).flatMap(({ body }) =>
    body._tag === tag ? [body.result as ResultOf<Tag>] : [],
  );
}

function sumTotals(items: ReadonlyArray<UsageTotals>): UsageTotals {
  const tokens = (key: keyof UsageTokenSplit) => sum(items, (item) => item.tokens[key]);
  const byType = (key: keyof UsageCostByType) =>
    sum(items, (item) => {
      if (item.costByType !== undefined) return item.costByType[key];
      return key === "other" ? item.costUsd : 0;
    });
  return {
    tokens: {
      input: tokens("input"),
      cacheWrite5m: tokens("cacheWrite5m"),
      cacheWrite1h: tokens("cacheWrite1h"),
      cacheRead: tokens("cacheRead"),
      output: tokens("output"),
      reasoning: tokens("reasoning"),
    },
    costUsd: sum(items, (item) => item.costUsd),
    costByType: {
      input: byType("input"),
      cacheRead: byType("cacheRead"),
      cacheWrite: byType("cacheWrite"),
      output: byType("output"),
      other: byType("other"),
    },
    requests: sum(items, (item) => item.requests),
    unpricedRequests: sum(items, (item) => item.unpricedRequests),
    sessions: sum(items, (item) => item.sessions),
    activeHours: sum(items, (item) => item.activeHours),
  };
}

/** `groups` must be ordered newest machine first: labels and context sizes take the first seen. */
function sumGroups(key: string, groups: ReadonlyArray<UsageLedgerGroup>): UsageLedgerGroup {
  const compactions = groups.flatMap((group) => group.compactions ?? []);
  return {
    key,
    label: groups.find((group) => group.label !== null)?.label ?? null,
    totals: sumTotals(groups.map((group) => group.totals)),
    latestContextTokens:
      groups.find((group) => group.latestContextTokens !== null)?.latestContextTokens ?? null,
    compactions: compactions.length === 0 ? null : sum(compactions, (count) => count),
  };
}

function foldSeries(
  points: ReadonlyArray<UsageSeriesPoint>,
  keys: ReadonlyArray<string>,
): ReadonlyArray<UsageSeriesPoint> {
  const kept = new Set(keys);
  const buckets = groupBy(points, (point) => String(millis(point.bucketStart)));
  return [...buckets.values()]
    .map((bucket) => {
      const values = groupBy(
        bucket.flatMap((point) => point.values),
        (value) => (kept.has(value.key) ? value.key : USAGE_GROUP_OTHER),
      );
      return {
        bucketStart: bucket[0]!.bucketStart,
        values: [...keys, USAGE_GROUP_OTHER].flatMap((key) => {
          const entries = values.get(key);
          return entries
            ? [
                {
                  key,
                  costUsd: sum(entries, (entry) => entry.costUsd),
                  tokens: sum(entries, (entry) => entry.tokens),
                },
              ]
            : [];
        }),
      };
    })
    .sort((left, right) => millis(left.bucketStart) - millis(right.bucketStart));
}

export function mergeLedgerAnswers(answers: ReadonlyArray<UsageMachineAnswer>): UsageLedgerResult {
  const results = resultsOf(answers, "ledger");
  const byKey = groupBy(
    results.flatMap((result) => result.groups),
    (group) => group.key,
  );
  const ranked = [...byKey]
    .filter(([key]) => key !== USAGE_GROUP_OTHER)
    .map(([key, groups]) => sumGroups(key, groups))
    .sort((left, right) => right.totals.costUsd - left.totals.costUsd);
  const overflow = [
    ...ranked.slice(USAGE_LEDGER_GROUP_LIMIT),
    ...(byKey.get(USAGE_GROUP_OTHER) ?? []),
  ];
  const groups = ranked.slice(0, USAGE_LEDGER_GROUP_LIMIT);
  if (overflow.length > 0) {
    groups.push({
      ...sumGroups(USAGE_GROUP_OTHER, overflow),
      label: null,
      latestContextTokens: null,
      compactions: null,
    });
  }
  const previous = results.flatMap((result) => result.previousTotals ?? []);
  const oldest = results.flatMap((result) => millisOrNull(result.oldestRecordAt) ?? []);
  return {
    totals: sumTotals(results.map((result) => result.totals)),
    previousTotals: previous.length === 0 ? null : sumTotals(previous),
    groups,
    series: foldSeries(
      results.flatMap((result) => result.series),
      ranked.slice(0, USAGE_LEDGER_SERIES_LIMIT).map((group) => group.key),
    ),
    oldestRecordAt: oldest.length === 0 ? null : utc(Math.min(...oldest)),
  };
}

export function mergeAccountReadings(
  answers: ReadonlyArray<UsageMachineAnswer>,
): ReadonlyArray<UsageAccountReading> {
  const asOf = newestFirst(answers)[0]?.asOf ?? utc(0);
  const byAccount = groupBy(resultsOf(answers, "accounts").flat(), (reading) => reading.accountKey);
  return [...byAccount.values()].map((readings) => {
    const windows = [
      ...groupBy(
        readings.flatMap((reading) => reading.windows),
        (window) => window.windowId,
      ).values(),
    ].map((seen) =>
      seen.reduce((newest, window) =>
        millis(window.observedAt) > millis(newest.observedAt) ? window : newest,
      ),
    );
    const confirmedLimits = readings
      .flatMap((reading) => reading.confirmedLimits ?? [])
      .filter((limit) => millis(limit.until) > millis(asOf));
    const lastReadings = readings.flatMap((reading) => millisOrNull(reading.lastReadingAt) ?? []);
    return {
      accountKey: readings[0]!.accountKey,
      providerInstanceIds: [...new Set(readings.flatMap((reading) => reading.providerInstanceIds))],
      windows,
      ...(confirmedLimits.length > 0 ? { confirmedLimits } : {}),
      limitedUntil: latestExhaustedReset(windows, asOf, confirmedLimits),
      activeSessions: sum(readings, (reading) => reading.activeSessions),
      lastReadingAt: lastReadings.length === 0 ? null : utc(Math.max(...lastReadings)),
    };
  });
}

const consumerKey = (consumer: UsageConsumer) => JSON.stringify([consumer.kind, consumer.key]);

function mergeConsumers(consumers: ReadonlyArray<UsageConsumer>): UsageConsumer {
  const first = consumers[0]!;
  return {
    ...first,
    label: consumers.find((consumer) => consumer.label !== null)?.label ?? null,
    threadId: consumers.find((consumer) => consumer.threadId !== null)?.threadId ?? null,
    initiative: consumers.find((consumer) => consumer.initiative !== null)?.initiative ?? null,
  };
}

function mergeActivityRows(rows: ReadonlyArray<UsageActivityRow>): UsageActivityRow {
  const accounts = groupBy(
    rows.flatMap((row) => row.accounts),
    (account) => account.accountKey,
  );
  return {
    consumer: mergeConsumers(rows.map((row) => row.consumer)),
    accounts: [...accounts.values()].map((entries) => ({
      accountKey: entries[0]!.accountKey,
      windowCostUsd: sum(entries, (entry) => entry.windowCostUsd),
      costPerHourUsd: sum(entries, (entry) => entry.costPerHourUsd),
    })),
    activeSessions: sum(rows, (row) => row.activeSessions),
  };
}

export function mergeActivity(answers: ReadonlyArray<UsageMachineAnswer>): UsageActivityResult {
  const results = resultsOf(answers, "activity");
  const windows = groupBy(
    results.flatMap((result) => result.windows),
    (window) => window.accountKey,
  );
  const rows = groupBy(
    results.flatMap((result) => result.rows),
    (row) => consumerKey(row.consumer),
  );
  return {
    windows: [...windows.values()].map((seen) =>
      seen.reduce((latest, window) =>
        millis(window.windowEnd) > millis(latest.windowEnd) ? window : latest,
      ),
    ),
    rows: [...rows.values()].map(mergeActivityRows),
  };
}

export function mergeWindow(answers: ReadonlyArray<UsageMachineAnswer>): UsageWindowResult | null {
  const results = resultsOf(answers, "window");
  if (results.length === 0) return null;
  const observed = (result: UsageWindowResult) => millisOrNull(result.observedAt) ?? -Infinity;
  const newest = results.reduce((best, result) =>
    observed(result) > observed(best) ? result : best,
  );
  const contributors = groupBy(
    results.flatMap((result) => result.contributors),
    (contributor) => consumerKey(contributor.consumer),
  );
  return {
    ...newest,
    contributors: [...contributors.values()]
      .map((entries) => ({
        consumer: mergeConsumers(entries.map((entry) => entry.consumer)),
        costUsd: sum(entries, (entry) => entry.costUsd),
        tokens: sum(entries, (entry) => entry.tokens),
      }))
      .sort((left, right) => right.costUsd - left.costUsd),
  };
}

export function apportionWindowPoints(
  window: UsageWindowResult,
): ReadonlyArray<{ consumer: UsageConsumer; points: number | null; costUsd: number }> {
  const { startUsedPercent: start, currentUsedPercent: current } = window;
  const totalCost = sum(window.contributors, (contributor) => contributor.costUsd);
  const moved = start === null || current === null ? null : Math.max(0, current - start);
  return window.contributors.map(({ consumer, costUsd }) => ({
    consumer,
    points: moved === null || totalCost === 0 ? null : (moved * costUsd) / totalCost,
    costUsd,
  }));
}

export function poolAccounts(pool: AccountFleetPool, fleet: AccountFleet) {
  return fleet.accounts.filter((account) => effectivePoolKey(account) === pool.key);
}

interface Interval {
  readonly start: number;
  readonly end: number;
  readonly accountKeys: ReadonlyArray<AccountKey>;
}

function mergeIntervals(intervals: ReadonlyArray<Interval>): ReadonlyArray<Interval> {
  const merged: Interval[] = [];
  for (const next of [...intervals].sort((left, right) => left.start - right.start)) {
    const last = merged.at(-1);
    if (!last || next.start > last.end) merged.push(next);
    else {
      merged[merged.length - 1] = {
        start: last.start,
        end: Math.max(last.end, next.end),
        accountKeys: [...last.accountKeys, ...next.accountKeys],
      };
    }
  }
  return merged;
}

function exhaustedSpans(reading: UsageAccountReading, now: number): ReadonlyArray<Interval> {
  return blockingWindows(reading.windows).flatMap((window) => {
    const end = millisOrNull(window.resetsAt);
    // A full window needs no pace to be known as run out.
    const runsOut = window.usedPercent >= 100 ? now : millisOrNull(window.runsOutAt);
    if (end === null || runsOut === null) return [];
    const start = Math.max(now, runsOut);
    return start < end ? [{ start, end, accountKeys: [reading.accountKey] }] : [];
  });
}

export interface PoolCoverage {
  readonly coveredUntil: DateTime.Utc | null;
  readonly gap: { readonly start: DateTime.Utc; readonly end: DateTime.Utc } | null;
  readonly waiting: ReadonlyArray<AccountKey>;
}

export function forecastPoolCoverage(
  pool: AccountFleetPool,
  fleet: AccountFleet,
  readings: ReadonlyArray<UsageAccountReading>,
  now: DateTime.Utc,
): PoolCoverage {
  const nowMs = millis(now);
  const members = poolAccounts(pool, fleet).flatMap(
    (account) => readings.find((reading) => reading.accountKey === account.key) ?? [],
  );
  const [gap] = mergeIntervals(
    members
      .filter((reading) => reading.activeSessions > 0)
      .flatMap((r) => exhaustedSpans(r, nowMs)),
  );
  if (gap) {
    const waiting = new Set(gap.accountKeys);
    return {
      coveredUntil: null,
      gap: { start: utc(gap.start), end: utc(gap.end) },
      waiting: members.map((r) => r.accountKey).filter((key) => waiting.has(key)),
    };
  }
  const weeklyResets = members.flatMap((reading) =>
    reading.windows.flatMap((window) => {
      const at = millisOrNull(window.resetsAt);
      return window.kind === "weekly" && at !== null && at > nowMs ? [at] : [];
    }),
  );
  return {
    coveredUntil: weeklyResets.length === 0 ? null : utc(Math.min(...weeklyResets)),
    gap: null,
    waiting: [],
  };
}

export interface PoolLane {
  readonly accountKey: AccountKey;
  readonly segments: ReadonlyArray<{
    readonly kind: "run" | "gap";
    readonly start: DateTime.Utc;
    readonly end: DateTime.Utc;
  }>;
  readonly resets: ReadonlyArray<DateTime.Utc>;
}

export function poolLanes(
  pool: AccountFleetPool,
  fleet: AccountFleet,
  readings: ReadonlyArray<UsageAccountReading>,
  now: DateTime.Utc,
  hours: number = USAGE_LANES_HOURS,
): ReadonlyArray<PoolLane> {
  const nowMs = millis(now);
  const endMs = nowMs + hours * HOUR;
  return poolAccounts(pool, fleet).map((account) => {
    const reading = readings.find((entry) => entry.accountKey === account.key);
    const segments: Array<PoolLane["segments"][number]> = [];
    const push = (kind: "run" | "gap", start: number, end: number) => {
      if (start < end) segments.push({ kind, start: utc(start), end: utc(end) });
    };
    let cursor = nowMs;
    for (const gap of mergeIntervals(reading ? exhaustedSpans(reading, nowMs) : [])) {
      if (gap.start >= endMs) break;
      push("run", cursor, gap.start);
      cursor = Math.min(gap.end, endMs);
      push("gap", gap.start, cursor);
    }
    push("run", cursor, endMs);
    const resets = (reading?.windows ?? []).flatMap((window) => {
      const at = millisOrNull(window.resetsAt);
      return at !== null && at > nowMs && at <= endMs ? [at] : [];
    });
    return {
      accountKey: account.key,
      segments,
      resets: [...new Set(resets)].sort((left, right) => left - right).map(utc),
    };
  });
}

export function pickPauseCandidate(
  coverage: PoolCoverage,
  activity: UsageActivityResult,
): UsageConsumer | null {
  const waiting = new Set(coverage.waiting);
  let candidate: UsageConsumer | null = null;
  let highest = 0;
  for (const { consumer, accounts } of activity.rows) {
    if (consumer.kind !== "initiative") continue;
    const costPerHour = sum(accounts, (account) =>
      waiting.has(account.accountKey) ? account.costPerHourUsd : 0,
    );
    if (costPerHour > highest) {
      candidate = consumer;
      highest = costPerHour;
    }
  }
  return candidate;
}

export function headroomAt(
  pool: AccountFleetPool,
  fleet: AccountFleet,
  readings: ReadonlyArray<UsageAccountReading>,
  percent: number,
  now: DateTime.Utc,
): DateTime.Utc | null {
  const nowMs = millis(now);
  const times = poolAccounts(pool, fleet).flatMap((account) => {
    if (!account.signIns.some((signIn) => signIn.eligibleForAutomatic)) return [];
    const reading = readings.find((entry) => entry.accountKey === account.key);
    const windows = blockingWindows(reading?.windows ?? []);
    if (windows.length === 0) return [];
    const readyAt = Math.max(
      ...windows.map((window) => {
        if (percentLeft(window) >= percent) return nowMs;
        const reset = millisOrNull(window.resetsAt);
        return reset === null ? Infinity : Math.max(nowMs, reset);
      }),
    );
    return Number.isFinite(readyAt) ? [readyAt] : [];
  });
  return times.length === 0 ? null : utc(Math.min(...times));
}

export function stackTopGroups(
  result: UsageLedgerResult,
  metric: "cost" | "tokens",
  top = 5,
): { readonly keys: ReadonlyArray<string>; readonly series: ReadonlyArray<UsageSeriesPoint> } {
  const byKey = groupBy(
    result.series.flatMap((point) => point.values),
    (value) => value.key,
  );
  const ranked = [...byKey]
    .filter(([key]) => key !== USAGE_GROUP_OTHER)
    .map(([key, values]) => ({
      key,
      total: sum(values, (value) => (metric === "cost" ? value.costUsd : value.tokens)),
    }))
    .sort((left, right) => right.total - left.total)
    .map((entry) => entry.key);
  const kept = ranked.slice(0, top);
  const folded = ranked.length > top || byKey.has(USAGE_GROUP_OTHER);
  return {
    keys: folded ? [...kept, USAGE_GROUP_OTHER] : kept,
    series: foldSeries(result.series, kept),
  };
}

export function cacheHitRate(tokens: UsageTokenSplit): number | null {
  const input = tokens.input + tokens.cacheWrite5m + tokens.cacheWrite1h + tokens.cacheRead;
  return input === 0 ? null : tokens.cacheRead / input;
}
