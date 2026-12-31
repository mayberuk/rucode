import type { AccountPoolBook } from "@t3tools/contracts/accountPools";
import type { AccountSwitchingSettings } from "@t3tools/contracts/accountSwitching";
import type { AccountKey, AccountProvider } from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, type ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { SidebarProfile, TimestampFormat } from "@t3tools/contracts/settings";
import type { UsageAccountReading, UsageWindowForecast } from "@t3tools/contracts/usageLedger";
import { forecastPoolRuns } from "@t3tools/shared/accountPools";
import {
  effectivePoolKey,
  type AccountFleet,
  type AccountFleetAccount,
} from "@t3tools/shared/accountRegistry";
import {
  expectedPoolMoves,
  forecastSwitchingCoverage,
  isServerManagedPool,
  newThreadAccount,
  poolSwitchingState,
} from "@t3tools/shared/accountSwitching";
import {
  blockingWindows,
  forecastPoolCoverage,
  USAGE_STALE_AFTER_MINUTES,
} from "@t3tools/shared/usageInsights";
import {
  collectLimitPools,
  type LimitAccount,
  paceRemainingPercent,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";

import { formatShortTimestamp } from "../../timestampFormat";
import { nextPoolReset } from "../chat/ThreadDetailsUsage.logic";

const STALE_AFTER_MS = USAGE_STALE_AFTER_MINUTES * 60_000;
const DAY_MS = 24 * 60 * 60_000;

export interface UsageWindowLine {
  readonly id: string;
  readonly kind: UsageWindowForecast["kind"];
  readonly label: string;
  readonly left: number;
  readonly mark: number | null;
  readonly resetsAt: number | null;
  readonly runsOutAt: number | null;
  /** Set when the reading is older than its budget: when it was taken. */
  readonly staleAt: number | null;
}

export interface UsagePlanAccount {
  readonly key: AccountKey;
  readonly label: string | null;
  readonly turn: "inUse" | "next" | null;
  readonly windows: ReadonlyArray<UsageWindowLine>;
}

export interface UsagePlan {
  readonly key: string;
  readonly provider: AccountProvider;
  readonly name: string;
  readonly off: boolean;
  /** All accounts together; null when none has a reading. */
  readonly left: number | null;
  readonly mark: number | null;
  readonly resetsAt: number | null;
  /** Set only when the last account runs out before the plan resets. */
  readonly runsOutAt: number | null;
  readonly staleAt: number | null;
  readonly accounts: ReadonlyArray<UsagePlanAccount>;
}

export const signInKey = (environmentId: EnvironmentId, instanceId: ProviderInstanceId) =>
  `${environmentId}\n${instanceId}`;

const millis = (at: DateTime.Utc) => DateTime.toEpochMillis(at);

function groupBy<T, K>(values: ReadonlyArray<T>, keyOf: (value: T) => K) {
  const groups = new Map<K, T[]>();
  for (const value of values) {
    const key = keyOf(value);
    const group = groups.get(key);
    if (group) group.push(value);
    else groups.set(key, [value]);
  }
  return groups;
}

export const hasLogin = ({ status }: AccountFleetAccount["signIns"][number]) =>
  status === "signedIn" || status === "expiring" || status === "unknown";

const providerWindow = (window: UsageWindowForecast) => ({
  id: window.windowId,
  kind: window.kind,
  label: window.label,
  usedPercent: window.usedPercent,
  ...(window.resetsAt === null ? {} : { resetsAt: DateTime.formatIso(window.resetsAt) }),
  ...(window.windowDurationMins === null ? {} : { windowDurationMins: window.windowDurationMins }),
});

function staleSince(
  windows: ReadonlyArray<UsageWindowForecast>,
  now: number,
  failed: boolean,
): number | null {
  const old = windows.filter(
    (window) => failed || window.stale || now - millis(window.observedAt) > STALE_AFTER_MS,
  );
  return old.length === 0 ? null : Math.min(...old.map((window) => millis(window.observedAt)));
}

function accountWindows(
  reading: UsageAccountReading | undefined,
  now: number,
  failed: boolean,
): ReadonlyArray<UsageWindowLine> {
  const blocking = blockingWindows(reading?.windows ?? []);
  const rolling = (["session", "weekly"] as const).flatMap(
    (kind) => blocking.find((window) => window.kind === kind) ?? [],
  );
  return (rolling.length > 0 ? rolling : blocking).map((window) => {
    const shaped = providerWindow(window);
    const reset = window.resetsAt === null ? null : millis(window.resetsAt);
    const resetsAt = reset !== null && reset > now ? reset : null;
    const runsOutAt = window.runsOutAt === null ? null : millis(window.runsOutAt);
    return {
      id: window.windowId,
      kind: window.kind,
      label: window.label,
      left: remainingPercent(shaped),
      mark: paceRemainingPercent(shaped, now),
      resetsAt,
      runsOutAt:
        runsOutAt !== null && runsOutAt > now && resetsAt !== null && runsOutAt < resetsAt
          ? runsOutAt
          : null,
      staleAt: staleSince([window], now, failed),
    };
  });
}

/** The tightest of the session and weekly windows, each taken across all of the plan's accounts. */
function combined(
  provider: AccountProvider,
  members: ReadonlyArray<{
    readonly account: AccountFleetAccount;
    readonly reading: UsageAccountReading;
  }>,
  now: number,
) {
  const accounts: ReadonlyArray<LimitAccount> = members.map(({ account, reading }) => ({
    key: account.key,
    driver: ProviderDriverKind.make(provider),
    displayName: account.label,
    email: undefined,
    plan: account.plan ?? undefined,
    accentColor: undefined,
    environments: [],
    sourceLabel: null,
    redeem: null,
    limits: {
      checkedAt: DateTime.formatIso(reading.lastReadingAt ?? DateTime.makeUnsafe(now)),
      windows: blockingWindows(reading.windows).map(providerWindow),
    },
  }));
  const windows = (collectLimitPools(accounts, now)[0]?.windows ?? []).filter(
    (window) => window.members.length === members.length,
  );
  const rolling = windows.filter(({ kind }) => kind === "session" || kind === "weekly");
  const [first, ...rest] = rolling.length > 0 ? rolling : windows;
  if (first === undefined) return null;
  return rest.reduce(
    (tightest, window) => (window.remainingPercent < tightest.remainingPercent ? window : tightest),
    first,
  );
}

export function usagePlans(input: {
  readonly fleet: AccountFleet;
  readonly readings: ReadonlyArray<UsageAccountReading>;
  readonly settings: AccountSwitchingSettings;
  readonly book?: AccountPoolBook | null;
  readonly workspaces: ReadonlyArray<Pick<SidebarProfile, "id" | "name" | "environmentIds">>;
  /** `signInKey` of every provider instance that is switched off. */
  readonly disabled: ReadonlySet<string>;
  /** Machines whose last reading failed. */
  readonly failed: ReadonlySet<EnvironmentId>;
  readonly now: number;
}): ReadonlyArray<UsagePlan> {
  const { fleet, readings, settings, workspaces, now } = input;
  const at = DateTime.makeUnsafe(now);
  const readingOf = new Map(readings.map((reading) => [reading.accountKey, reading]));
  const signedIn = fleet.accounts.flatMap((account) => {
    const signIns = account.signIns.filter(hasLogin);
    return signIns.length === 0 ? [] : [{ ...account, signIns }];
  });
  const claude = signedIn.filter(({ provider }) => provider === "claudeAgent");
  const assigned = groupBy(
    claude,
    ({ signIns }) =>
      workspaces.find(({ environmentIds }) =>
        signIns.some(({ environmentId }) => environmentIds.includes(environmentId)),
      )?.id,
  );
  const groups = [
    ...workspaces.map(({ id, name }) => ({
      key: `workspace:${id}`,
      name,
      provider: "claudeAgent" as const,
      accounts: assigned.get(id) ?? [],
    })),
    {
      key: "claude",
      name: "Claude",
      provider: "claudeAgent" as const,
      accounts: assigned.get(undefined) ?? [],
    },
    {
      key: "codex",
      name: "Codex",
      provider: "codex" as const,
      accounts: signedIn.filter(({ provider }) => provider === "codex"),
    },
  ];

  const signInEnabled = ({ environmentId, instanceId }: AccountFleetAccount["signIns"][number]) =>
    !input.disabled.has(signInKey(environmentId, instanceId));
  const readingFailed = ({ signIns }: AccountFleetAccount) =>
    signIns.every(({ environmentId }) => input.failed.has(environmentId));

  return groups.flatMap(({ accounts, key, name, provider }): UsagePlan[] => {
    if (accounts.length === 0) return [];
    const enabled = accounts.flatMap((account) => {
      const signIns = account.signIns.filter(signInEnabled);
      return signIns.length === 0 ? [] : [{ ...account, signIns }];
    });
    const enabledKeys = new Set(enabled.map((account) => account.key));
    const members = enabled.flatMap((account) => {
      const reading = readingOf.get(account.key);
      return reading ? [{ account, reading }] : [];
    });
    const window = combined(provider, members, now);
    const resetsAt = window
      ? ((nextPoolReset(window, now) ?? window.resets.find(({ at }) => at > now))?.at ?? null)
      : null;
    // Workspace totals can span pools, but switching still follows each pool's login boundaries.
    const pools = [...groupBy(enabled, effectivePoolKey)].map(([poolKey, members]) => {
      const known = fleet.pools.find(({ key }) => key === poolKey);
      const pool = {
        key: poolKey,
        provider,
        scope: members[0]!.scope,
        organizationId: members[0]!.organizationId,
        name: null,
        nameUpdatedAt: null,
        ...known,
        accountKeys: members.map(({ key }) => key),
      };
      const scopedFleet = { ...fleet, accounts: members, pools: [pool] };
      const serverManaged = isServerManagedPool(pool, scopedFleet);
      const automatic =
        known && !serverManaged && poolSwitchingState(pool, scopedFleet, settings) === "automatic";
      const gaps = automatic
        ? [forecastSwitchingCoverage(pool, scopedFleet, readings, settings, at).gap]
        : members.map((account) => {
            const reading = readingOf.get(account.key);
            const usedUp =
              reading &&
              blockingWindows(reading.windows).some(({ usedPercent }) => usedPercent >= 100);
            return forecastPoolCoverage(
              pool,
              { ...scopedFleet, accounts: [account] },
              // The forecast skips idle accounts, which would read a used-up one as having room.
              usedUp ? [{ ...reading, activeSessions: 1 }] : readings,
              at,
            ).gap;
          });
      const routes =
        input.book && serverManaged
          ? forecastPoolRuns({
              book: input.book,
              poolId: pool.key,
              signIns: members.flatMap(({ signIns }) => signIns),
              readings,
              model: null,
              turnedOff: new Set(),
              withoutModel: new Set(),
              withoutMemory: new Set(),
              now: at,
            })
          : [];
      const next = serverManaged
        ? routes.find(({ accountKey }) => (readingOf.get(accountKey)?.activeSessions ?? 0) === 0)
            ?.accountKey
        : automatic
          ? (expectedPoolMoves(pool, scopedFleet, readings, settings, at)[0]?.toAccountKey ??
            newThreadAccount(pool, scopedFleet, readings, settings, null, at))
          : null;
      return { gaps, next };
    });
    const gaps = pools.flatMap(({ gaps }) => gaps);
    const gapStarts = gaps.flatMap((gap) => (gap ? [millis(gap.start)] : []));
    const gapStart =
      gapStarts.length > 0 && gapStarts.length === gaps.length ? Math.max(...gapStarts) : null;
    const runsOutAt =
      gapStart !== null &&
      gapStart > now &&
      resetsAt !== null &&
      gapStart < resetsAt &&
      gaps.every((gap) => gap !== null && gapStart < millis(gap.end))
        ? gapStart
        : null;
    const windowsByAccount = accounts.map((account) => ({
      account,
      windows: accountWindows(readingOf.get(account.key), now, readingFailed(account)),
    }));
    const staleTimes = windowsByAccount.flatMap(({ account, windows }) =>
      windows.flatMap((line) =>
        enabledKeys.has(account.key) && line.kind === window?.kind && line.staleAt !== null
          ? [line.staleAt]
          : [],
      ),
    );
    return [
      {
        key,
        provider,
        name,
        off: enabled.length === 0,
        left: window?.remainingPercent ?? null,
        mark: window?.paceRemainingPercent ?? null,
        resetsAt,
        runsOutAt,
        staleAt: staleTimes.length > 0 ? Math.min(...staleTimes) : null,
        accounts: windowsByAccount.map(({ account, windows }) => ({
          key: account.key,
          label: account.label,
          turn:
            (readingOf.get(account.key)?.activeSessions ?? 0) > 0
              ? "inUse"
              : pools.some(({ next }) => next === account.key)
                ? "next"
                : null,
          windows,
        })),
      },
    ];
  });
}

const startOfDay = (at: number) => new Date(at).setHours(0, 0, 0, 0);
const calendarDay = (at: number, locale: string | undefined, weekday: boolean) =>
  new Intl.DateTimeFormat(locale, {
    ...(weekday ? { weekday: "short" } : {}),
    month: "short",
    day: "numeric",
  }).format(at);
const clock = (at: number, format: TimestampFormat) =>
  formatShortTimestamp(new Date(at).toISOString(), format);

/** The time when it is today, else the date. */
export function timeOrDay(
  at: number,
  now: number,
  format: TimestampFormat,
  locale: string | undefined,
): string {
  return startOfDay(at) === startOfDay(now) ? clock(at, format) : calendarDay(at, locale, false);
}

/** As `timeOrDay`, naming the weekday for the six days ahead; `detailed` adds the time of day. */
export function usageWhen(
  at: number,
  now: number,
  format: TimestampFormat,
  locale: string | undefined,
  detailed: boolean,
): string {
  const days = Math.round((startOfDay(at) - startOfDay(now)) / DAY_MS);
  if (days === 0) return clock(at, format);
  if (days < 0 || days > 6) return calendarDay(at, locale, detailed);
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short" }).format(at);
  return detailed ? `${weekday} ${clock(at, format)}` : weekday;
}
