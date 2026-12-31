import { accountPoolPageModel } from "@t3tools/client-runtime/state/accountPoolPage";
import type { AccountPoolBook } from "@t3tools/contracts/accountPools";
import { AccountSwitchingSettings } from "@t3tools/contracts/accountSwitching";
import { AccountPoolKey, type AccountKey } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  ServerProviderResetCredits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import { ServerProvider } from "@t3tools/contracts/server";
import {
  UsageAccountReading,
  UsageActivityResult,
  UsageConsumer,
  UsageWindowForecast,
  UsageWindowQuery,
  UsageWindowResult,
} from "@t3tools/contracts/usageLedger";
import {
  collectAccountAttention,
  effectivePoolKey,
  poolScopeOf,
  type AccountFleet,
  type AccountFleetAccount,
  type AccountFleetPool,
} from "@t3tools/shared/accountRegistry";
import {
  expectedPoolMoves,
  forecastSwitchingCoverage,
  newThreadAccount,
  poolSwitchingState,
  type ExpectedPoolMove,
  type PoolSwitchingState,
} from "@t3tools/shared/accountSwitching";
import {
  apportionWindowPoints,
  forecastPoolCoverage,
  forecastWindow,
  limitedUntilFor,
  tighterWindow,
  type PoolCoverage,
  type PoolLane,
} from "@t3tools/shared/usageInsights";
import type { LimitPresentations } from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import * as DateTime from "effect/DateTime";
import { mSource, msg, part, plural } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { accountPoolCopy } from "../../state/accountPoolCopy";
import { planDisplayName } from "../settings/addAccountDialog.logic";
import { accountPoolLabel } from "../settings/ProjectDefaultsSettings.logic";
import type { FleetLoad, PoolGroup } from "../settings/accountsSettings.logic";

const DAY_MS = 86_400_000;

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

/** How to name another day: its weekday, or its date once a weekday could mean two days. */
function dayOptions(
  at: DateTime.Utc,
  now: DateTime.Utc,
  context: ClockContext,
): Intl.DateTimeFormatOptions {
  const days =
    (Date.parse(dayOf(millis(at), context)) - Date.parse(dayOf(millis(now), context))) / DAY_MS;
  return Math.abs(days) < 7 ? { weekday: "short" } : { month: "short", day: "numeric" };
}

export function usagePlanName(account: Pick<AccountFleetAccount, "provider" | "plan">) {
  return planDisplayName(account.provider, account.plan);
}

/** The time alone when it falls today, else with its day, such as "Fri 09:00". */
export function dayClockText(at: DateTime.Utc, now: DateTime.Utc, context: ClockContext): string {
  if (dayOf(millis(at), context) === dayOf(millis(now), context)) return clockText(at, context);
  return new Intl.DateTimeFormat(context.locale, {
    ...dayOptions(at, now, context),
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
  if (day === dayOf(millis(now) - DAY_MS, context)) return resolve(msg("yesterday"));
  return new Intl.DateTimeFormat(context.locale, {
    ...dayOptions(at, now, context),
    timeZone: context.timeZone,
  }).format(millis(at));
}

export type AccountsPageState = "loading" | "failed" | "empty" | "hidden" | "ready";

/**
 * An account on any machine settles the page; empty waits until every machine has answered. `load`
 * and `registered` must cover the same machines; `visible` is what the provider filter leaves.
 */
export function accountsPageState(
  load: FleetLoad,
  registered: ReadonlyArray<AccountFleetAccount>,
  visible: ReadonlyArray<AccountFleetAccount>,
): AccountsPageState {
  if (visible.length > 0) return "ready";
  if (load.loading.length > 0) return "loading";
  if (registered.length > 0) return "hidden";
  return load.failed.length > 0 ? "failed" : "empty";
}

/** The registry reads of the selected machines; every connected machine when none is chosen. */
export function selectedLoad(
  load: FleetLoad,
  selected: ReadonlySet<EnvironmentId> | null,
): FleetLoad {
  if (selected === null) return load;
  return {
    snapshots: load.snapshots.filter((snapshot) => selected.has(snapshot.environmentId)),
    loading: load.loading.filter((environmentId) => selected.has(environmentId)),
    failed: load.failed.filter((environmentId) => selected.has(environmentId)),
  };
}

/** The helpers read only the pool's key, so a pool no machine names yet still forecasts. */
export function fleetPool(
  group: Pick<PoolGroup, "key" | "provider" | "scope">,
  fleet: AccountFleet,
): AccountFleetPool {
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
  | {
      readonly kind: "signInProblem";
      /** Read through the account's other sign-ins; null when none has a reading. */
      readonly window: UsageWindowForecast | null;
    }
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

/** When any of the account's windows leaves it with nothing, as its pool's gap reads it. */
function runsOutAtOf(
  account: AccountFleetAccount,
  reading: UsageAccountReading,
  now: DateTime.Utc,
): DateTime.Utc | null {
  const key = effectivePoolKey(account);
  const pool: AccountFleetPool = {
    key,
    provider: account.provider,
    scope: poolScopeOf(key),
    organizationId: account.organizationId,
    name: null,
    nameUpdatedAt: null,
    accountKeys: [account.key],
  };
  // The coverage forecast looks only at accounts in use, and an idle one runs out too.
  const { gap } = forecastPoolCoverage(
    pool,
    { machines: [], accounts: [account], pools: [pool] },
    [{ ...reading, activeSessions: 1 }],
    now,
  );
  return gap === null ? null : gap.start;
}

function rowForecast(
  window: UsageWindowForecast,
  activeSessions: number,
  runsOutAt: DateTime.Utc | null,
): RowForecast | null {
  const at = runsOutAt ?? window.runsOutAt;
  if (at !== null) return { kind: "runsOut", at };
  if (window.pointsPerHour === null) return null;
  // Idle, the useful fact is the allowance that goes to waste; in use, that the work lasts.
  if (activeSessions === 0) {
    return window.unusedAtResetPercent === null
      ? null
      : { kind: "unused", percent: window.unusedAtResetPercent };
  }
  return { kind: "lastsPastReset" };
}

/** What an account row says after its meter. Sign-in trouble wins over any forecast. */
export function accountRowState(
  account: AccountFleetAccount,
  reading: UsageAccountReading | null,
  now: DateTime.Utc,
): AccountRowState {
  const { signIns } = account;
  if (signIns.length > 0 && signIns.every((signIn) => LOST_SIGN_IN.has(signIn.status))) {
    const [first] = collectAccountAttention({ machines: [], accounts: [account], pools: [] }, now);
    const target = first ?? signIns[0]!;
    return {
      kind: "signInAgain",
      environmentId: target.environmentId,
      instanceId: target.instanceId,
    };
  }
  const window = reading === null ? null : tighterWindow(reading.windows);
  if (signIns.length === 0 || signIns.some((signIn) => UNCLEAR_SIGN_IN.has(signIn.status))) {
    return { kind: "signInProblem", window };
  }
  if (reading === null || window === null) return { kind: "noReading" };
  if (window.stale) return { kind: "stale", window };
  return {
    kind: "live",
    window,
    activeSessions: reading.activeSessions,
    forecast: rowForecast(window, reading.activeSessions, runsOutAtOf(account, reading, now)),
  };
}

const roundPercent = (value: number) => Math.round(Math.max(0, Math.min(100, value)));

/** The row's short status for a reading; sign-in states carry their own copy and action. */
export function readingStatusText(
  state: Extract<AccountRowState, { kind: "stale" | "live" }>,
  now: DateTime.Utc,
  context: ClockContext,
  showUsed: boolean,
  resolve: MessageResolver = mSource,
  /** The account its pool starts new threads on, which says more than its idle forecast. */
  next = false,
  showSessionUnit = false,
): string {
  const nextText = resolve(msg({ context: "the account new threads start on" })`Next`);
  if (state.kind === "stale") {
    if (showSessionUnit) return next ? nextText : "";
    const when = whenText(state.window.observedAt, now, context, resolve);
    const stale = showUsed
      ? resolve(msg`Last ${{ percent: roundPercent(state.window.usedPercent) }}% used, ${{ when }}`)
      : resolve(
          msg`Last ${{ percent: roundPercent(100 - state.window.usedPercent) }}% left, ${{ when }}`,
        );
    return next ? `${stale} · ${nextText}` : stale;
  }
  const parts: string[] = [];
  const count = state.activeSessions;
  if (count > 0) {
    parts.push(
      resolve(
        showSessionUnit
          ? msg`${plural({ count }, { one: part`${{ count }} session`, other: part`${{ count }} sessions` })}`
          : msg`In use · ${{ count: state.activeSessions }}`,
      ),
    );
  }
  if (next) return [...parts, nextText].join(" · ");
  if (showSessionUnit) return parts.join(" · ");
  const forecast = state.forecast;
  if (forecast?.kind === "runsOut") {
    parts.push(resolve(msg`Runs out ~${{ time: dayClockText(forecast.at, now, context) }}`));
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
  resolve: MessageResolver = mSource,
): PoolSentence | null {
  if (coverage.gap !== null) {
    const { start, end } = coverage.gap;
    return {
      tone: "gap",
      text: resolve(
        msg`Gap ${{ start: dayClockText(start, now, context) }}–${{ end: dayClockText(end, now, context) }} · ${{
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

export interface PoolSwitching {
  /** Null until a machine has sent its switching rules. */
  readonly state: PoolSwitchingState | null;
  readonly coverage: PoolCoverage;
  /** The account new threads start on; null unless the pool switches automatically. */
  readonly next: AccountKey | null;
  readonly moves: ReadonlyArray<ExpectedPoolMove>;
}

/** A pool's coverage, with its planned moves when its threads switch accounts automatically. */
export function poolSwitching(
  pool: AccountFleetPool,
  fleet: AccountFleet,
  readings: ReadonlyArray<UsageAccountReading>,
  rules: AccountSwitchingSettings | null,
  now: DateTime.Utc,
): PoolSwitching {
  if (rules === null) {
    return {
      state: null,
      coverage: forecastPoolCoverage(pool, fleet, readings, now),
      next: null,
      moves: [],
    };
  }
  return {
    state: poolSwitchingState(pool, fleet, rules),
    coverage: forecastSwitchingCoverage(pool, fleet, readings, rules, now),
    next: newThreadAccount(pool, fleet, readings, rules, null, now),
    moves: expectedPoolMoves(pool, fleet, readings, rules, now),
  };
}

/** "Hands off to Spare at 5% left, about 14:45"; thresholds always read in % left. */
export function handOffText(
  move: ExpectedPoolMove,
  toName: string,
  now: DateTime.Utc,
  context: ClockContext,
  resolve: MessageResolver = mSource,
): string {
  return move.at === null
    ? resolve(
        msg`Hands off to ${{ account: toName }} at ${{ percent: move.moveAtLeftPercent }}% left`,
      )
    : resolve(
        msg`Hands off to ${{ account: toName }} at ${{ percent: move.moveAtLeftPercent }}% left, about ${{
          time: dayClockText(move.at, now, context),
        }}`,
      );
}

/** Who waits through a pool's gap: "7 agents on Work wait until 16:20". */
export function gapWaitText(
  coverage: PoolCoverage,
  readings: ReadonlyArray<UsageAccountReading>,
  labelOf: (accountKey: AccountKey) => string,
  now: DateTime.Utc,
  context: ClockContext,
  resolve: MessageResolver = mSource,
): string | null {
  if (coverage.gap === null || coverage.waiting.length === 0) return null;
  const count = coverage.waiting.reduce(
    (sum, key) => sum + (readingOf(readings, key)?.activeSessions ?? 0),
    0,
  );
  const accounts = new Intl.ListFormat(context.locale, { type: "conjunction" }).format(
    coverage.waiting.map(labelOf),
  );
  const time = dayClockText(coverage.gap.end, now, context);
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

/** The 5-hour window of each account something runs on, to read what moved it. */
export function activityWindowQueries(
  activity: UsageActivityResult,
  readings: ReadonlyArray<UsageAccountReading>,
): ReadonlyArray<UsageWindowQuery> {
  const used = new Set(
    activity.rows.flatMap((row) => row.accounts.map((account) => account.accountKey)),
  );
  return [...used].toSorted().flatMap((accountKey) => {
    const session = readingOf(readings, accountKey)?.windows.find(
      (window) => window.kind === "session",
    );
    return session === undefined ? [] : [{ accountKey, windowId: session.windowId }];
  });
}

export interface ActivityShare {
  readonly accountKey: AccountKey;
  /** Estimated percentage points of the account's 5-hour window; null when that is not known. */
  readonly points: number | null;
}

export interface ActivityRowView {
  readonly key: string;
  /** Null for the one row that folds every thread outside an initiative. */
  readonly consumer: UsageConsumer | null;
  readonly foldedThreads: number;
  readonly shares: ReadonlyArray<ActivityShare>;
  /** The known points, summed over the accounts it ran on; null when none is known. */
  readonly points: number | null;
  readonly costPerHourUsd: number;
  readonly activeSessions: number;
}

const ACTIVITY_TOP_ROWS = 4;
const FOLDED_THREADS_KEY = "threadsOutsideInitiatives";

const consumerId = (consumer: UsageConsumer) => JSON.stringify([consumer.kind, consumer.key]);

const knownSum = (values: ReadonlyArray<number | null>) =>
  values.reduce((sum, value) => (value === null ? sum : (sum ?? 0) + value), null);

const isLooseThread = (consumer: UsageConsumer) =>
  consumer.kind === "thread" && consumer.initiative === null;

/**
 * What's using the accounts, ranked by estimated window points. The points come from `windows`, the
 * same reads "What used this window" opens, so both state one number for a consumer. Threads outside
 * initiatives fold into one row that sits among the rest unless nothing else ran, so the top rows
 * name things one can pause.
 */
export function activityRows(
  activity: UsageActivityResult,
  windows: ReadonlyArray<UsageWindowResult>,
): { readonly top: ReadonlyArray<ActivityRowView>; readonly rest: ReadonlyArray<ActivityRowView> } {
  const windowPoints = new Map(
    windows.map((window) => [
      window.accountKey,
      {
        measured: window.startUsedPercent !== null && window.currentUsedPercent !== null,
        byConsumer: new Map(
          apportionWindowPoints(window).map(({ consumer, points }) => [
            consumerId(consumer),
            points,
          ]),
        ),
      },
    ]),
  );
  const pointsOn = (accountKey: AccountKey, consumer: UsageConsumer) => {
    const window = windowPoints.get(accountKey);
    if (window === undefined || !window.measured) return null;
    // A consumer the window does not list ran only before it began, so it moved none of it.
    const points = window.byConsumer.get(consumerId(consumer));
    return points === undefined ? 0 : points;
  };
  const view = (
    key: string,
    consumer: UsageConsumer | null,
    rows: ReadonlyArray<UsageActivityResult["rows"][number]>,
  ): ActivityRowView => {
    const entries = rows.flatMap((row) =>
      row.accounts.map(({ accountKey }) => ({
        accountKey,
        points: pointsOn(accountKey, row.consumer),
      })),
    );
    const accountKeys = new Set(entries.map((entry) => entry.accountKey));
    const shares = [...accountKeys].map((accountKey): ActivityShare => ({
      accountKey,
      points: knownSum(
        entries.flatMap((entry) => (entry.accountKey === accountKey ? [entry.points] : [])),
      ),
    }));
    return {
      key,
      consumer,
      foldedThreads: consumer === null ? rows.length : 0,
      shares: shares.toSorted((left, right) => (right.points ?? -1) - (left.points ?? -1)),
      points: knownSum(shares.map((share) => share.points)),
      costPerHourUsd: rows
        .flatMap((row) => row.accounts)
        .reduce((sum, account) => sum + account.costPerHourUsd, 0),
      activeSessions: rows.reduce((sum, row) => sum + row.activeSessions, 0),
    };
  };
  const byRank = (left: ActivityRowView, right: ActivityRowView) =>
    (right.points ?? -1) - (left.points ?? -1) || right.costPerHourUsd - left.costPerHourUsd;
  const ranked = activity.rows
    .filter((row) => !isLooseThread(row.consumer))
    .map((row) => view(consumerId(row.consumer), row.consumer, [row]))
    .toSorted(byRank);
  const loose = activity.rows.filter((row) => isLooseThread(row.consumer));
  const folded = loose.length === 0 ? [] : [view(FOLDED_THREADS_KEY, null, loose)];
  if (ranked.length === 0) return { top: folded, rest: [] };
  return {
    top: ranked.slice(0, ACTIVITY_TOP_ROWS),
    rest: [...ranked.slice(ACTIVITY_TOP_ROWS), ...folded].toSorted(byRank),
  };
}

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
  now: DateTime.Utc,
  context: ClockContext,
  showUsed: boolean,
  resolve: MessageResolver = mSource,
): string | null {
  const { startUsedPercent: start, currentUsedPercent: current } = window;
  if (start === null || current === null) return null;
  const since = dayClockText(window.since, now, context);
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

export function consumerName(consumer: UsageConsumer, resolve: MessageResolver = mSource): string {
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

/** A mismatched sign-in's provider reports another account's limits and spends its credits. */
const ownSignIns = (account: AccountFleetAccount) =>
  account.signIns.filter((signIn) => signIn.status !== "mismatch");

function ownLimits(account: AccountFleetAccount, machines: ReadonlyArray<MachineProviders>) {
  return ownSignIns(account).flatMap(({ environmentId, instanceId }) => {
    const limits = machines
      .find((machine) => machine.environmentId === environmentId)
      ?.providers.find((provider) => provider.instanceId === instanceId)?.usageLimits;
    return limits === undefined ? [] : [{ environmentId, instanceId, limits }];
  });
}

/** The account's provider instances alone, for the notices and links their limits carry. */
export function accountLimitPresentations(
  account: AccountFleetAccount,
  presentations: LimitPresentations,
): LimitPresentations {
  const signIns = ownSignIns(account);
  return new Map(
    [...presentations].flatMap(([environmentId, { entry, serverConfig }]) => {
      const providers = (serverConfig?.providers ?? []).filter((provider) =>
        signIns.some(
          (signIn) =>
            signIn.environmentId === environmentId && signIn.instanceId === provider.instanceId,
        ),
      );
      return providers.length === 0
        ? []
        : [[environmentId, { entry, serverConfig: { providers } }] as const];
    }),
  );
}

export interface AccountResetCredits {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly credits: ServerProviderResetCredits;
}

/** Credits belong to the account, so its sign-ins repeat them; the newest check has the count. */
export function accountResetCredits(
  account: AccountFleetAccount,
  machines: ReadonlyArray<MachineProviders>,
): AccountResetCredits | null {
  const [newest] = ownLimits(account, machines)
    .flatMap(({ limits, ...signIn }) =>
      limits.resetCredits === undefined
        ? []
        : [{ ...signIn, credits: limits.resetCredits, at: Date.parse(limits.checkedAt) }],
    )
    .toSorted((left, right) => right.at - left.at);
  if (newest === undefined) return null;
  const { at: _at, ...credits } = newest;
  return credits;
}

/** Ledger readings, with live windows for the accounts whose ledger reading has none. */
export function withLiveReadings(
  readings: ReadonlyArray<UsageAccountReading>,
  live: ReadonlyArray<UsageAccountReading>,
): ReadonlyArray<UsageAccountReading> {
  const read = readings.filter((reading) => reading.windows.length > 0);
  const filled = live
    .filter(({ accountKey }) => readingOf(read, accountKey) === null)
    .map((reading) => ({
      ...reading,
      activeSessions: readingOf(readings, reading.accountKey)?.activeSessions ?? 0,
    }));
  return [
    ...readings.map((reading) => readingOf(filled, reading.accountKey) ?? reading),
    ...filled.filter(({ accountKey }) => readingOf(readings, accountKey) === null),
  ];
}

/**
 * Readings from the machines' live provider limits, for accounts no machine's ledger can forecast:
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
    for (const { instanceId, limits } of ownLimits(account, machines)) {
      // Windows beside a failed probe are the last good ones, not what `checkedAt` read.
      if (limits.unavailable !== undefined) continue;
      instanceIds.add(instanceId);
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

/** A run is a forecast: an account whose ledger has no reading promises none, so only its wait stays. */
export function forecastLanes(
  lanes: ReadonlyArray<PoolLane>,
  readings: ReadonlyArray<UsageAccountReading>,
): ReadonlyArray<PoolLane> {
  return lanes.map((lane) =>
    (readingOf(readings, lane.accountKey)?.windows.length ?? 0) > 0
      ? lane
      : { ...lane, segments: lane.segments.filter((segment) => segment.kind === "gap") },
  );
}

const EMAIL_ADDRESS = /[^\s@·:,;()<>"']+@[^\s·:,;()<>"']+/g;

/** The tab names accounts by label, never by address; a hub names its accounts by email or file. */
export function redactAddresses(text: string, resolve: MessageResolver = mSource): string {
  return text.replace(EMAIL_ADDRESS, resolve(msg("Unknown account")));
}

export function usageAccountPools(
  book: AccountPoolBook,
  fleet: AccountFleet,
  readings: readonly UsageAccountReading[],
  now: DateTime.Utc,
  resolve: MessageResolver = mSource,
) {
  const roster = accountPoolPageModel({
    sync: { state: "ready", book, knownBook: book, machines: [], targets: [], notUpdated: [] },
    signIns: fleet.accounts.flatMap(({ signIns }) => signIns),
    readings: { _tag: "ready", values: readings },
    now,
  });
  const registered = new Map(fleet.accounts.map((account) => [account.key, account]));
  const accounts: AccountFleetAccount[] = roster.accounts.map(
    ({ key, provider, owner, existence, settings }) => {
      const entry = registered.get(key);
      const createdAt = DateTime.makeUnsafe(existence.stamp.at);
      return {
        key,
        provider,
        organizationId: owner === "personal" ? null : owner.slice("org:".length),
        planKind: owner === "personal" ? "individual" : "organization",
        scope: owner === "personal" ? "personal" : "work",
        plan: entry?.plan ?? null,
        label: settings.name,
        icon: settings.icon,
        color: settings.color,
        poolOverride: null,
        createdAt: entry?.createdAt ?? createdAt,
        updatedAt: entry?.updatedAt ?? createdAt,
        signIns: entry?.signIns ?? [],
      };
    },
  );
  const byKey = new Map(accounts.map((account) => [account.key, account]));
  const groups: PoolGroup[] = roster.pools.map(({ id, provider, settings, rows }) => ({
    key: id,
    provider,
    scope: settings.owner?.startsWith("org:") ? "work" : "personal",
    name: accountPoolLabel(book, id, provider),
    named: settings.name !== null,
    accounts: rows.flatMap(({ accountKey }) => {
      const account = byKey.get(accountKey);
      return account === undefined ? [] : [account];
    }),
  }));
  const pooled = new Set(groups.flatMap((group) => group.accounts.map(({ key }) => key)));
  for (const provider of ["claudeAgent", "codex"] as const) {
    const left = accounts.filter((row) => row.provider === provider && !pooled.has(row.key));
    if (left.length === 0) continue;
    groups.push({
      key: AccountPoolKey.make(`no-pool:${provider}`),
      provider,
      scope: left[0]!.scope,
      name: resolve(accountPoolCopy.usage.noPool(provider === "claudeAgent" ? "Claude" : "Codex")),
      named: false,
      accounts: left,
    });
  }
  const limits = new Map(
    roster.pools.map(({ id, rows }) => [id, new Map(rows.map((row) => [row.accountKey, row]))]),
  );
  return { accounts, groups, limits };
}
