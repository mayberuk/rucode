import type {
  AccountSwitchingSettings,
  AccountSwitchMethod,
  AccountSwitchReason,
  AccountSwitchRecord,
  AccountSwitchTrigger,
  ThreadAccountMode,
} from "@t3tools/contracts/accountSwitching";
import {
  ACCOUNT_ICON_NAMES,
  type AccountColor,
  type AccountIconName,
  type AccountKey,
  type AccountLabel,
  type AccountPoolKey,
  type AccountProvider,
  type AccountReadBack,
  type AccountRegistryError,
  type AccountRegistrySnapshot,
  type AccountScope,
} from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type {
  UsageAccountReading,
  UsageFleetRead,
  UsagePace,
  UsageWindowForecast,
} from "@t3tools/contracts/usageLedger";
import {
  collectAccountAttention,
  mergeAccountFleet,
  pickUnusedAccountColor,
  poolScopeOf,
  suggestAccountLabelOrdinal,
  type AccountAttentionItem,
  type AccountFleet,
  type AccountFleetAccount,
  type AccountFleetPool,
} from "@t3tools/shared/accountRegistry";
import {
  expectedPoolMoves,
  forecastSwitchingCoverage,
  isServerManagedPool,
  newThreadAccount,
  poolSwitchingState,
  type ExpectedPoolMove,
  type PoolSwitchingState,
} from "@t3tools/shared/accountSwitching";
import {
  blockingWindows,
  mergeAccountReadings,
  poolAccounts,
  tighterWindow,
  type PoolCoverage,
} from "@t3tools/shared/usageInsights";
import { remainingPercent } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";

export function combineAccountSnapshots(
  entries: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly result: AsyncResult.AsyncResult<AccountRegistrySnapshot, AccountRegistryError>;
  }>,
): {
  readonly fleet: AccountFleet;
  readonly pending: boolean;
  readonly failedEnvironments: ReadonlyArray<EnvironmentId>;
} {
  return {
    fleet: mergeAccountFleet(
      entries.flatMap(({ result }) => (AsyncResult.isSuccess(result) ? [result.value] : [])),
    ),
    pending: entries.some(({ result }) => AsyncResult.isInitial(result) || result.waiting),
    failedEnvironments: entries.flatMap(({ environmentId, result }) =>
      AsyncResult.isFailure(result) ? [environmentId] : [],
    ),
  };
}

export function accountReadingsOf(read: UsageFleetRead | null): ReadonlyArray<UsageAccountReading> {
  return read === null ? [] : mergeAccountReadings(read.answers);
}

/** Null when the machines disagree. */
export function uniformAutomaticSwitching(
  values: ReadonlyArray<AccountSwitchingSettings>,
): boolean | null {
  const first = values[0]?.automatic ?? true;
  return values.every((value) => value.automatic === first) ? first : null;
}

export interface GlanceWindow {
  readonly windowId: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly leftPercent: number;
  readonly resetsAt: DateTime.Utc | null;
  readonly pace: UsagePace | null;
  readonly stale: boolean;
}

export type GlanceAccountState =
  | { readonly _tag: "attention"; readonly item: AccountAttentionItem }
  | { readonly _tag: "limited"; readonly until: DateTime.Utc }
  | { readonly _tag: "inUse"; readonly agents: number }
  | { readonly _tag: "next" }
  | { readonly _tag: "idle" };

export type GlanceForecast =
  | {
      readonly _tag: "handsOff";
      readonly toAccountKey: AccountKey;
      readonly at: DateTime.Utc | null;
      readonly refillsAt: DateTime.Utc | null;
    }
  | {
      readonly _tag: "runsOut";
      readonly at: DateTime.Utc;
      readonly gapUntil: DateTime.Utc | null;
    }
  | { readonly _tag: "lastsPastReset" }
  | { readonly _tag: "unusedAtReset"; readonly percent: number }
  | { readonly _tag: "lastReading"; readonly leftPercent: number; readonly at: DateTime.Utc }
  | { readonly _tag: "none" };

/** The number in a default name such as "Personal 2". */
interface DefaultLabel {
  readonly scope: AccountScope;
  readonly ordinal: number;
}

export interface GlanceAccountRow {
  readonly accountKey: AccountKey;
  readonly label: AccountLabel | null;
  readonly defaultLabel: DefaultLabel;
  readonly icon: AccountIconName;
  readonly color: AccountColor;
  readonly plan: string | null;
  readonly fiveHour: GlanceWindow | null;
  readonly weekly: GlanceWindow | null;
  readonly state: GlanceAccountState;
  readonly forecast: GlanceForecast;
  readonly signInTarget: {
    readonly environmentId: EnvironmentId;
    readonly instanceId: ProviderInstanceId;
    readonly accountKey: AccountKey;
  } | null;
}

export interface GlancePool {
  readonly key: AccountPoolKey;
  readonly provider: AccountProvider;
  readonly scope: AccountScope;
  readonly name: AccountLabel | null;
  readonly defaultName: {
    readonly scope: AccountScope;
    readonly provider: AccountProvider;
    readonly ordinal: number;
  };
  readonly switching: PoolSwitchingState;
  readonly coverage: PoolCoverage | null;
  readonly rows: ReadonlyArray<GlanceAccountRow>;
}

const millis = (at: DateTime.Utc) => DateTime.toEpochMillis(at);
const compareKeys = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

const byLabelThenKey = (left: AccountFleetAccount, right: AccountFleetAccount) =>
  Number(left.label === null) - Number(right.label === null) ||
  (left.label ?? "").localeCompare(right.label ?? "") ||
  compareKeys(left.key, right.key);

function defaultLabels(fleet: AccountFleet): ReadonlyMap<AccountKey, DefaultLabel> {
  const counts = new Map<string, number>();
  const oldestFirst = [...fleet.accounts].sort(
    (left, right) =>
      millis(left.createdAt) - millis(right.createdAt) || compareKeys(left.key, right.key),
  );
  return new Map(
    oldestFirst.map(({ key, scope, provider }) => {
      const group = `${scope}:${provider}`;
      const ordinal = (counts.get(group) ?? 0) + 1;
      counts.set(group, ordinal);
      return [key, { scope, ordinal }];
    }),
  );
}

const createdAtOf = (pool: AccountFleetPool, fleet: AccountFleet) =>
  Math.min(...poolAccounts(pool, fleet).map((account) => millis(account.createdAt)));

const glanceWindow = (window: UsageWindowForecast): GlanceWindow => ({
  windowId: window.windowId,
  kind: window.kind,
  leftPercent: remainingPercent({
    id: window.windowId,
    kind: window.kind,
    label: window.label,
    usedPercent: window.usedPercent,
  }),
  resetsAt: window.resetsAt,
  pace: window.pace,
  stale: window.stale,
});

function rowState(
  attention: ReadonlyArray<AccountAttentionItem>,
  reading: UsageAccountReading | null,
  isNext: boolean,
  now: DateTime.Utc,
): GlanceAccountState {
  const urgent = attention.find((item) => item.kind !== "expiring");
  if (urgent) return { _tag: "attention", item: urgent };
  const until = reading?.limitedUntil ?? null;
  if (until !== null && millis(until) > millis(now)) return { _tag: "limited", until };
  if (reading !== null && reading.activeSessions > 0) {
    return { _tag: "inUse", agents: reading.activeSessions };
  }
  if (isNext) return { _tag: "next" };
  return attention[0] ? { _tag: "attention", item: attention[0] } : { _tag: "idle" };
}

function rowForecast(input: {
  readonly lapsed: boolean;
  readonly reading: UsageAccountReading | null;
  readonly move: ExpectedPoolMove | undefined;
  readonly poolSize: number;
  readonly serverManaged: boolean;
  readonly now: DateTime.Utc;
}): GlanceForecast {
  const { reading, move } = input;
  const windows = blockingWindows(reading?.windows ?? []);
  if (input.lapsed) {
    const last = tighterWindow(windows);
    if (last !== null) {
      return {
        _tag: "lastReading",
        leftPercent: glanceWindow(last).leftPercent,
        at: last.observedAt,
      };
    }
  }
  if (input.serverManaged) return { _tag: "none" };
  // A window that has reset since it was read says nothing about what comes next.
  const current = windows.filter(
    (window) => window.resetsAt === null || millis(window.resetsAt) > millis(input.now),
  );
  if (move !== undefined) {
    // Moves are decided on the 5-hour and weekly windows only.
    const moving = tighterWindow(
      current.filter((window) => window.kind === "session" || window.kind === "weekly"),
    );
    return {
      _tag: "handsOff",
      toAccountKey: move.toAccountKey,
      at: move.at,
      refillsAt: moving?.resetsAt ?? null,
    };
  }
  const tighter = tighterWindow(current);
  if (tighter === null) return { _tag: "none" };
  if (tighter.runsOutAt !== null) {
    return {
      _tag: "runsOut",
      at: tighter.runsOutAt,
      // A one-account pool states this gap in its own coverage sentence.
      gapUntil: input.poolSize > 1 ? tighter.resetsAt : null,
    };
  }
  if ((reading?.activeSessions ?? 0) > 0) return { _tag: "lastsPastReset" };
  const unused = current.find((window) => window.kind === "weekly")?.unusedAtResetPercent ?? 0;
  return unused >= 1 ? { _tag: "unusedAtReset", percent: Math.round(unused) } : { _tag: "none" };
}

export function accountGlance(input: {
  readonly fleet: AccountFleet;
  readonly readings: ReadonlyArray<UsageAccountReading>;
  readonly settings: AccountSwitchingSettings;
  readonly now: DateTime.Utc;
}): ReadonlyArray<GlancePool> {
  const { fleet, readings, settings, now } = input;
  const labels = defaultLabels(fleet);
  const attention = collectAccountAttention(fleet, now);
  const pools = [...fleet.pools].sort(
    (left, right) =>
      Number(left.scope === "work") - Number(right.scope === "work") ||
      Number(left.provider === "codex") - Number(right.provider === "codex") ||
      createdAtOf(left, fleet) - createdAtOf(right, fleet) ||
      compareKeys(left.key, right.key),
  );

  return pools.map((pool) => {
    const members = [...poolAccounts(pool, fleet)].sort(byLabelThenKey);
    const serverManaged = isServerManagedPool(pool, fleet);
    const moves = expectedPoolMoves(pool, fleet, readings, settings, now);
    const next =
      moves[0]?.toAccountKey ?? newThreadAccount(pool, fleet, readings, settings, null, now);
    const hasReading = members.some((account) =>
      readings.some((reading) => reading.accountKey === account.key && reading.windows.length > 0),
    );
    return {
      key: pool.key,
      provider: pool.provider,
      scope: pool.scope,
      name: pool.name,
      defaultName: {
        scope: pool.scope,
        provider: pool.provider,
        ordinal:
          pools
            .filter((other) => other.scope === pool.scope && other.provider === pool.provider)
            .indexOf(pool) + 1,
      },
      switching: poolSwitchingState(pool, fleet, settings),
      coverage:
        !serverManaged && hasReading
          ? forecastSwitchingCoverage(pool, fleet, readings, settings, now)
          : null,
      rows: members.map((account) => {
        const reading = readings.find((entry) => entry.accountKey === account.key) ?? null;
        const windows = blockingWindows(reading?.windows ?? []);
        const fiveHour = windows.find((window) => window.kind === "session");
        const weekly = windows.find((window) => window.kind === "weekly");
        const items = attention.filter((item) => item.accountKey === account.key);
        const state = rowState(items, reading, next === account.key, now);
        // A mismatch on another machine leads the row but must not hide a sign-in that has lapsed.
        const lapsed = items.find((item) => item.kind === "expired" || item.kind === "signedOut");
        const signIn =
          lapsed ??
          (state._tag === "attention" && state.item.kind === "expiring" ? state.item : undefined);
        return {
          accountKey: account.key,
          label: account.label,
          defaultLabel: labels.get(account.key)!,
          icon: account.icon,
          color: account.color,
          plan: account.plan,
          fiveHour: fiveHour ? glanceWindow(fiveHour) : null,
          weekly: weekly ? glanceWindow(weekly) : null,
          state,
          forecast: rowForecast({
            lapsed: lapsed !== undefined,
            reading,
            move: moves.find((move) => move.fromAccountKey === account.key),
            poolSize: members.length,
            serverManaged,
            now,
          }),
          signInTarget: signIn
            ? {
                environmentId: signIn.environmentId,
                instanceId: signIn.instanceId,
                accountKey: signIn.accountKey,
              }
            : null,
        };
      }),
    };
  });
}

interface SwitchParty {
  readonly accountKey: AccountKey | undefined;
  readonly label: AccountLabel | null;
  /** Null once the account is no longer registered. */
  readonly defaultLabel: DefaultLabel | null;
}

export interface AccountSwitchView {
  readonly switchId: string;
  readonly reason: AccountSwitchReason;
  readonly method: AccountSwitchMethod;
  readonly from: SwitchParty;
  readonly to: SwitchParty;
  readonly trigger: AccountSwitchTrigger | null;
  readonly at: DateTime.Utc;
  readonly contextTokens: number | null;
  readonly compactedFromTokens: number | null;
  readonly savedMinutes: number | null;
  readonly firstTurnCacheWriteTokens: number | null;
  readonly settled: boolean;
  readonly returnAction: { readonly accountKey: AccountKey; readonly at: DateTime.Utc } | null;
  readonly pinAction: { readonly accountKey: AccountKey } | null;
}

export function accountSwitchView(input: {
  readonly record: AccountSwitchRecord;
  readonly fleet: AccountFleet;
  readonly mode: ThreadAccountMode | undefined;
  readonly currentAccountKey: AccountKey | null;
  readonly now: DateTime.Utc;
}): AccountSwitchView {
  const { record, fleet, mode } = input;
  const labels = defaultLabels(fleet);
  const party = (accountKey: AccountKey | undefined): SwitchParty => ({
    accountKey,
    label: fleet.accounts.find((account) => account.key === accountKey)?.label ?? null,
    defaultLabel: (accountKey && labels.get(accountKey)) ?? null,
  });
  const resetsAt = record.trigger?.resetsAt ?? null;
  const canReturn =
    resetsAt !== null &&
    millis(resetsAt) > millis(input.now) &&
    (mode === undefined || mode._tag === "automatic") &&
    input.currentAccountKey === record.toAccountKey;
  const pinned = mode?._tag === "pinned" && mode.accountKey === record.toAccountKey;
  return {
    switchId: record.switchId,
    reason: record.reason,
    method: record.method,
    from: party(record.fromAccountKey),
    to: party(record.toAccountKey),
    trigger: record.trigger,
    at: record.at,
    contextTokens: record.contextTokens,
    compactedFromTokens: record.compactedFromTokens,
    savedMinutes: record.savedMinutes,
    firstTurnCacheWriteTokens: record.firstTurnCacheWriteTokens,
    settled: record.settledAt !== null,
    returnAction:
      canReturn && record.fromAccountKey
        ? { accountKey: record.fromAccountKey, at: resetsAt }
        : null,
    pinAction: pinned ? null : { accountKey: record.toAccountKey },
  };
}

/** What the confirm step of a sign-in starts from. */
export function accountConfirmDefaults(
  readBack: AccountReadBack,
  fleet: AccountFleet,
): {
  readonly scope: AccountScope;
  readonly label: AccountLabel | null;
  readonly labelOrdinal: number;
  readonly icon: AccountIconName;
  readonly color: AccountColor;
  readonly poolKey: AccountPoolKey;
} {
  const { accountKey, provider } = readBack.identity;
  const scope = poolScopeOf(readBack.derivedPoolKey);
  const known = fleet.accounts.find((account) => account.key === accountKey) ?? readBack.registered;
  const usedIcons = new Set(fleet.accounts.map((account) => account.icon));
  return {
    scope,
    label: known?.label ?? null,
    labelOrdinal:
      defaultLabels(fleet).get(accountKey)?.ordinal ??
      suggestAccountLabelOrdinal(fleet, scope, provider),
    icon:
      known?.icon ??
      ACCOUNT_ICON_NAMES.find((icon) => !usedIcons.has(icon)) ??
      ACCOUNT_ICON_NAMES[0],
    color: known?.color ?? pickUnusedAccountColor(fleet.accounts.map((account) => account.color)),
    poolKey: readBack.derivedPoolKey,
  };
}
