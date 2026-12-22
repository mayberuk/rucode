import type {
  AccountKey,
  AccountRegistrySnapshot,
  EnvironmentId,
  ProviderInstanceId,
  ServerProvider,
  ServerProviderUsageWindow,
  UsageAccountReading,
  UsageActivityResult,
  UsageConsumer,
  UsageWindowForecast,
  UsageWindowResult,
} from "@t3tools/contracts";
import {
  collectAccountAttention,
  type AccountFleet,
  type AccountFleetAccount,
  type AccountFleetPool,
} from "@t3tools/shared/accountRegistry";
import {
  apportionWindowPoints,
  forecastWindow,
  limitedUntilFor,
  tighterWindow,
  type PoolCoverage,
} from "@t3tools/shared/usageInsights";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import * as DateTime from "effect/DateTime";
import { msg, part, plural } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";
import type { FleetLoad, PoolGroup } from "../settings/accountsSettings.logic";

const millis = (at: DateTime.Utc) => DateTime.toEpochMillis(at);

export interface ClockContext {
  readonly timeZone: string;
  readonly hour12: boolean;
  readonly locale?: string | undefined;
}

export function clockText(at: DateTime.Utc, context: ClockContext): string {
  return new Intl.DateTimeFormat(context.locale, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: context.hour12,
    timeZone: context.timeZone,
  }).format(millis(at));
}

function dayOf(at: number, context: ClockContext): string {
  return new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    timeZone: context.timeZone,
  }).format(at);
}

/** The time alone when it falls today, else the weekday and time, such as "Fri 09:00". */
export function dayClockText(at: DateTime.Utc, now: DateTime.Utc, context: ClockContext): string {
  if (dayOf(millis(at), context) === dayOf(millis(now), context)) return clockText(at, context);
  return new Intl.DateTimeFormat(context.locale, {
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: context.hour12,
    timeZone: context.timeZone,
  }).format(millis(at));
}

function whenText(
  at: DateTime.Utc,
  now: DateTime.Utc,
  context: ClockContext,
  resolve: MessageResolver,
): string {
  const day = dayOf(millis(at), context);
  if (day === dayOf(millis(now), context)) return clockText(at, context);
  if (day === dayOf(millis(now) - 86_400_000, context)) return resolve(msg("yesterday"));
  return new Intl.DateTimeFormat(context.locale, {
    weekday: "short",
    timeZone: context.timeZone,
  }).format(millis(at));
}

export type AccountsPageState = "loading" | "failed" | "empty" | "ready";

/** An account on any machine settles the page; empty waits until every machine has answered. */
export function accountsPageState(
  load: FleetLoad,
  accounts: ReadonlyArray<AccountFleetAccount>,
): AccountsPageState {
  if (accounts.length > 0) return "ready";
  if (load.loading.length > 0) return "loading";
  if (load.failed.length > 0 && load.snapshots.length === 0) return "failed";
  return "empty";
}

/** The fleet as the selected machines register it; every connected machine when none is chosen. */
export function selectedSnapshots(
  snapshots: ReadonlyArray<AccountRegistrySnapshot>,
  selected: ReadonlySet<EnvironmentId> | null,
): ReadonlyArray<AccountRegistrySnapshot> {
  return selected === null
    ? snapshots
    : snapshots.filter((snapshot) => selected.has(snapshot.environmentId));
}

/** The helpers read only the pool's key, so a pool no machine names yet still forecasts. */
export function fleetPool(group: PoolGroup, fleet: AccountFleet): AccountFleetPool {
  return (
    fleet.pools.find((pool) => pool.key === group.key) ?? {
      key: group.key,
      provider: group.provider,
      scope: group.scope,
      organizationId: null,
      name: null,
      nameUpdatedAt: null,
      accountKeys: [],
    }
  );
}

export function readingOf(
  readings: ReadonlyArray<UsageAccountReading>,
  accountKey: AccountKey,
): UsageAccountReading | null {
  return readings.find((reading) => reading.accountKey === accountKey) ?? null;
}

export type RowForecast =
  | { readonly kind: "runsOut"; readonly at: DateTime.Utc }
  | { readonly kind: "unused"; readonly percent: number }
  | { readonly kind: "lastsPastReset" };

export type AccountRowState =
  | {
      readonly kind: "signInAgain";
      readonly environmentId: EnvironmentId;
      readonly instanceId: ProviderInstanceId;
    }
  | { readonly kind: "signInProblem" }
  | { readonly kind: "noReading" }
  | { readonly kind: "stale"; readonly window: UsageWindowForecast }
  | {
      readonly kind: "live";
      readonly window: UsageWindowForecast;
      readonly activeSessions: number;
      readonly forecast: RowForecast | null;
    };

const LOST_SIGN_IN = new Set(["expired", "signedOut"]);
const UNCLEAR_SIGN_IN = new Set(["mismatch", "unknown"]);

function rowForecast(window: UsageWindowForecast, activeSessions: number): RowForecast | null {
  if (window.runsOutAt !== null) return { kind: "runsOut", at: window.runsOutAt };
  if (window.pointsPerHour === null) return null;
  // Idle, the useful fact is the allowance that goes to waste; in use, that the work lasts.
  if (activeSessions === 0) {
    return window.unusedAtResetPercent === null
      ? null
      : { kind: "unused", percent: window.unusedAtResetPercent };
  }
  return { kind: "lastsPastReset" };
}

/** What an account row says after its meter. Sign-in trouble wins over any reading. */
export function accountRowState(
  account: AccountFleetAccount,
  reading: UsageAccountReading | null,
  fleet: AccountFleet,
  now: DateTime.Utc,
): AccountRowState {
  const { signIns } = account;
  if (signIns.length > 0 && signIns.every((signIn) => LOST_SIGN_IN.has(signIn.status))) {
    const first = collectAccountAttention(fleet, now).find(
      (item) => item.accountKey === account.key,
    );
    const target = first ?? signIns[0]!;
    return {
      kind: "signInAgain",
      environmentId: target.environmentId,
      instanceId: target.instanceId,
    };
  }
  if (signIns.length === 0 || signIns.some((signIn) => UNCLEAR_SIGN_IN.has(signIn.status))) {
    return { kind: "signInProblem" };
  }
  const window = reading === null ? null : tighterWindow(reading.windows);
  if (reading === null || window === null) return { kind: "noReading" };
  if (window.stale) return { kind: "stale", window };
  return {
    kind: "live",
    window,
    activeSessions: reading.activeSessions,
    forecast: rowForecast(window, reading.activeSessions),
  };
}

const roundPercent = (value: number) => Math.round(Math.max(0, Math.min(100, value)));

/** The row's short status for a reading; sign-in states carry their own copy and action. */
export function readingStatusText(
  state: Extract<AccountRowState, { kind: "stale" | "live" }>,
  now: DateTime.Utc,
  context: ClockContext,
  showUsed: boolean,
  resolve: MessageResolver = m,
): string {
  if (state.kind === "stale") {
    const when = whenText(state.window.observedAt, now, context, resolve);
    return showUsed
      ? resolve(msg`Last ${{ percent: roundPercent(state.window.usedPercent) }}% used, ${{ when }}`)
      : resolve(
          msg`Last ${{ percent: roundPercent(100 - state.window.usedPercent) }}% left, ${{ when }}`,
        );
  }
  const parts: string[] = [];
  if (state.activeSessions > 0) {
    parts.push(resolve(msg`In use · ${{ count: state.activeSessions }}`));
  }
  const forecast = state.forecast;
  if (forecast?.kind === "runsOut") {
    parts.push(resolve(msg`Runs out ~${{ time: clockText(forecast.at, context) }}`));
  } else if (forecast?.kind === "unused") {
    parts.push(resolve(msg`≈${{ percent: roundPercent(forecast.percent) }}% unused at reset`));
  } else if (forecast?.kind === "lastsPastReset") {
    parts.push(resolve(msg("Lasts past reset")));
  }
  return parts.join(" · ");
}

export interface PoolSentence {
  readonly tone: "covered" | "gap";
  readonly text: string;
}

export function poolSentence(
  coverage: PoolCoverage,
  now: DateTime.Utc,
  context: ClockContext,
  resolve: MessageResolver = m,
): PoolSentence | null {
  if (coverage.gap !== null) {
    const { start, end } = coverage.gap;
    return {
      tone: "gap",
      text: resolve(
        msg`Gap ${{ start: clockText(start, context) }}–${{ end: clockText(end, context) }} · ${{
          duration: formatDuration(millis(end) - millis(start), resolve),
        }}`,
      ),
    };
  }
  if (coverage.coveredUntil === null) return null;
  return {
    tone: "covered",
    text: resolve(
      msg`Covered until the weekly reset · ${{ when: dayClockText(coverage.coveredUntil, now, context) }}`,
    ),
  };
}

/** Who waits through a pool's gap: "7 agents on Work wait until 16:20". */
export function gapWaitText(
  coverage: PoolCoverage,
  readings: ReadonlyArray<UsageAccountReading>,
  labelOf: (accountKey: AccountKey) => string,
  context: ClockContext,
  resolve: MessageResolver = m,
): string | null {
  if (coverage.gap === null || coverage.waiting.length === 0) return null;
  const count = coverage.waiting.reduce(
    (sum, key) => sum + (readingOf(readings, key)?.activeSessions ?? 0),
    0,
  );
  const accounts = new Intl.ListFormat(context.locale, { type: "conjunction" }).format(
    coverage.waiting.map(labelOf),
  );
  const time = clockText(coverage.gap.end, context);
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} agent on ${{ accounts }} waits until ${{ time }}`,
        other: part`${{ count }} agents on ${{ accounts }} wait until ${{ time }}`,
      },
    )}`,
  );
}

/** The window a 5-hour share is measured against: the account's session window. */
const sessionWindow = (reading: UsageAccountReading | null) =>
  reading?.windows.find((window) => window.kind === "session") ?? null;

export interface ActivityShare {
  readonly accountKey: AccountKey;
  /** This consumer's part of the account's cost since its 5-hour window began, 0..100. */
  readonly sharePercent: number;
}

export interface ActivityRowView {
  readonly key: string;
  /** Null for the one row that folds every thread outside an initiative. */
  readonly consumer: UsageConsumer | null;
  readonly foldedThreads: number;
  readonly shares: ReadonlyArray<ActivityShare>;
  /** Estimated percentage points of 5-hour windows, summed over the accounts it ran on. */
  readonly points: number;
  readonly costPerHourUsd: number;
  readonly activeSessions: number;
}

const ACTIVITY_TOP_ROWS = 4;
const FOLDED_THREADS_KEY = "threadsOutsideInitiatives";

const isLooseThread = (consumer: UsageConsumer) =>
  consumer.kind === "thread" && consumer.initiative === null;

/**
 * What's using the accounts, ranked by estimated window points. Threads outside initiatives fold
 * into one row that always sits among the rest, so the top rows name things one can pause.
 */
export function activityRows(
  activity: UsageActivityResult,
  readings: ReadonlyArray<UsageAccountReading>,
): { readonly top: ReadonlyArray<ActivityRowView>; readonly rest: ReadonlyArray<ActivityRowView> } {
  const windowCost = new Map<AccountKey, number>();
  for (const row of activity.rows) {
    for (const account of row.accounts) {
      windowCost.set(
        account.accountKey,
        (windowCost.get(account.accountKey) ?? 0) + account.windowCostUsd,
      );
    }
  }
  const view = (
    key: string,
    consumer: UsageConsumer | null,
    foldedThreads: number,
    rows: ActivityRowViewSource,
  ): ActivityRowView => {
    const costs = new Map<AccountKey, { window: number; perHour: number }>();
    for (const account of rows.accounts) {
      const seen = costs.get(account.accountKey) ?? { window: 0, perHour: 0 };
      costs.set(account.accountKey, {
        window: seen.window + account.windowCostUsd,
        perHour: seen.perHour + account.costPerHourUsd,
      });
    }
    const shares = [...costs].map(([accountKey, cost]) => {
      const total = windowCost.get(accountKey) ?? 0;
      return { accountKey, sharePercent: total === 0 ? 0 : (cost.window / total) * 100 };
    });
    const points = shares.reduce(
      (sum, share) =>
        sum +
        (share.sharePercent / 100) *
          (sessionWindow(readingOf(readings, share.accountKey))?.usedPercent ?? 0),
      0,
    );
    return {
      key,
      consumer,
      foldedThreads,
      shares: shares.toSorted((left, right) => right.sharePercent - left.sharePercent),
      points,
      costPerHourUsd: [...costs.values()].reduce((sum, cost) => sum + cost.perHour, 0),
      activeSessions: rows.activeSessions,
    };
  };
  const byRank = (left: ActivityRowView, right: ActivityRowView) =>
    right.points - left.points || right.costPerHourUsd - left.costPerHourUsd;
  const ranked = activity.rows
    .filter((row) => !isLooseThread(row.consumer))
    .map((row) => view(JSON.stringify([row.consumer.kind, row.consumer.key]), row.consumer, 0, row))
    .toSorted(byRank);
  const loose = activity.rows.filter((row) => isLooseThread(row.consumer));
  const folded =
    loose.length === 0
      ? []
      : [
          view(FOLDED_THREADS_KEY, null, loose.length, {
            accounts: loose.flatMap((row) => row.accounts),
            activeSessions: loose.reduce((sum, row) => sum + row.activeSessions, 0),
          }),
        ];
  return {
    top: ranked.slice(0, ACTIVITY_TOP_ROWS),
    rest: [...ranked.slice(ACTIVITY_TOP_ROWS), ...folded].toSorted(byRank),
  };
}

type ActivityRowViewSource = Pick<
  UsageActivityResult["rows"][number],
  "accounts" | "activeSessions"
>;

export interface ContributorRow {
  readonly consumer: UsageConsumer;
  readonly points: number | null;
  /** This contributor's part of the window's cost, 0..1, which is also its part of the points. */
  readonly share: number;
}

/** Contributors by estimated points, highest first; unattributed use is always the last row. */
export function contributorRows(window: UsageWindowResult): ReadonlyArray<ContributorRow> {
  const total = window.contributors.reduce((sum, contributor) => sum + contributor.costUsd, 0);
  return apportionWindowPoints(window)
    .map(({ consumer, points, costUsd }) => ({
      consumer,
      points,
      share: total === 0 ? 0 : costUsd / total,
    }))
    .toSorted(
      (left, right) =>
        Number(left.consumer.kind === "unknown") - Number(right.consumer.kind === "unknown") ||
        right.share - left.share,
    );
}

/** "58% → 19% left since 10:10", or in used terms when the owner reads limits that way. */
export function windowMovementText(
  window: UsageWindowResult,
  context: ClockContext,
  showUsed: boolean,
  resolve: MessageResolver = m,
): string | null {
  const { startUsedPercent: start, currentUsedPercent: current } = window;
  if (start === null || current === null) return null;
  const since = clockText(window.since, context);
  return showUsed
    ? resolve(
        msg`${{ from: roundPercent(start) }}% → ${{ to: roundPercent(current) }}% used since ${{ since }}`,
      )
    : resolve(
        msg`${{ from: roundPercent(100 - start) }}% → ${{ to: roundPercent(100 - current) }}% left since ${{ since }}`,
      );
}

export type ConsumerTarget =
  | { readonly kind: "initiative"; readonly slug: string }
  | { readonly kind: "thread"; readonly threadId: NonNullable<UsageConsumer["threadId"]> }
  | null;

export function consumerTarget(consumer: UsageConsumer): ConsumerTarget {
  if (consumer.kind === "initiative") return { kind: "initiative", slug: consumer.key };
  if ((consumer.kind === "thread" || consumer.kind === "coordinator") && consumer.threadId) {
    return { kind: "thread", threadId: consumer.threadId };
  }
  return null;
}

export function consumerName(consumer: UsageConsumer, resolve: MessageResolver = m): string {
  switch (consumer.kind) {
    case "initiative":
      return consumer.key;
    case "coordinator":
      return consumer.label ?? resolve(msg("Coordinator"));
    case "thread":
      return consumer.label ?? resolve(msg("Untitled thread"));
    case "terminal":
      return consumer.label ?? consumer.key;
    case "textGeneration":
      return resolve(msg("Titles and commits"));
    case "unknown":
      return resolve(msg("Not attributed"));
  }
}

export function toServerWindow(window: UsageWindowForecast): ServerProviderUsageWindow {
  return {
    id: window.windowId,
    kind: window.kind,
    label: window.label,
    usedPercent: window.usedPercent,
    ...(window.resetsAt === null ? {} : { resetsAt: DateTime.formatIso(window.resetsAt) }),
    ...(window.windowDurationMins === null
      ? {}
      : { windowDurationMins: window.windowDurationMins }),
  };
}

export interface MachineProviders {
  readonly environmentId: EnvironmentId;
  readonly providers: ReadonlyArray<Pick<ServerProvider, "instanceId" | "usageLimits">>;
}

/** Each sign-in's provider instance, by machine, so its own limits can be read and left out. */
export function boundInstances(
  fleet: AccountFleet,
): ReadonlyMap<EnvironmentId, ReadonlySet<string>> {
  const bound = new Map<EnvironmentId, Set<string>>();
  for (const account of fleet.accounts) {
    for (const signIn of account.signIns) {
      const set = bound.get(signIn.environmentId) ?? new Set<string>();
      set.add(signIn.instanceId);
      bound.set(signIn.environmentId, set);
    }
  }
  return bound;
}

/**
 * Readings from the machines' live provider limits, for when no machine's ledger can forecast:
 * per window the newest check wins, and with no history there is no pace or forecast.
 */
export function liveReadings(
  fleet: AccountFleet,
  machines: ReadonlyArray<MachineProviders>,
  now: DateTime.Utc,
): ReadonlyArray<UsageAccountReading> {
  return fleet.accounts.flatMap((account) => {
    const newest = new Map<string, UsageWindowForecast>();
    const instanceIds = new Set<ProviderInstanceId>();
    for (const signIn of account.signIns) {
      const provider = machines
        .find((machine) => machine.environmentId === signIn.environmentId)
        ?.providers.find((candidate) => candidate.instanceId === signIn.instanceId);
      const limits = provider?.usageLimits;
      if (!provider || !limits) continue;
      instanceIds.add(provider.instanceId);
      const checkedAt = DateTime.makeUnsafe(limits.checkedAt);
      for (const window of limits.windows) {
        const seen = newest.get(window.id);
        if (seen && millis(seen.observedAt) >= millis(checkedAt)) continue;
        newest.set(window.id, forecastWindow([], window, checkedAt, now));
      }
    }
    if (newest.size === 0) return [];
    const windows = [...newest.values()];
    const observed = Math.max(...windows.map((window) => millis(window.observedAt)));
    return [
      {
        accountKey: account.key,
        providerInstanceIds: [...instanceIds],
        windows,
        limitedUntil: limitedUntilFor(
          {
            checkedAt: DateTime.formatIso(now),
            windows: windows.map(toServerWindow),
          },
          now,
        ),
        activeSessions: 0,
        lastReadingAt: DateTime.makeUnsafe(observed),
      },
    ];
  });
}
