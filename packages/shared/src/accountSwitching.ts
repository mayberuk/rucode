import type {
  AccountSwitchReason,
  AccountSwitchRecord,
  AccountSwitchTrigger,
  AccountSwitchingSettings,
  ThreadAccountMode,
} from "@t3tools/contracts/accountSwitching";
import type {
  AccountColor,
  AccountIconName,
  AccountKey,
  AccountLabel,
  AccountPoolKey,
  AccountProvider,
  AccountSignInStatus,
} from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { UsageAccountReading, UsageWindowForecast } from "@t3tools/contracts/usageLedger";
import * as DateTime from "effect/DateTime";

import {
  effectivePoolKey,
  poolScopeOf,
  type AccountFleet,
  type AccountFleetAccount,
  type AccountFleetPool,
} from "./accountRegistry.ts";
import {
  blockingWindows,
  forecastPoolCoverage,
  poolAccounts,
  tighterWindow,
  type PoolCoverage,
} from "./usageInsights.ts";

/**
 * Anthropic's terms do not say whether software may choose among one person's subscriptions. The
 * owner accepted that on 2026-12-24; remove "claudeAgent" to go back to pins only.
 * @public
 */
export const AUTOMATIC_SWITCHING_PROVIDERS: ReadonlyArray<AccountProvider> = [
  "codex",
  "claudeAgent",
];
/**
 * While false, Codex moves hand the conversation over as a summary. Set it back to true once the
 * codex-cross-home-resume probe passes.
 * @public
 */
export const CODEX_ACCOUNT_SWITCH_NATIVE: boolean = false;
/**
 * Claude moves resume the whole conversation where the two homes share their transcripts. While
 * false, every Claude move is a summary, and homes already linked stay linked.
 * @public
 */
export const CLAUDE_ACCOUNT_SWITCH_NATIVE: boolean = true;
/** @public */
export const SWITCH_ANNOUNCE_MARGIN_PERCENT = 3;
/** @public */
export const SWITCH_LOG_RETENTION_DAYS = 35;
/** @public */
export const FORECAST_TURN_SAMPLE = 5;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const FORECAST_HORIZON = 7 * 24 * HOUR;
const FORECAST_MAX_STEPS = 10_000;
// Percent points; absorbs the rounding of event times to whole milliseconds in the forecast walk.
const EPSILON = 1e-3;

type WindowKind = ServerProviderUsageWindow["kind"];

const millis = (at: DateTime.Utc) => DateTime.toEpochMillis(at);
const utc = (ms: number): DateTime.Utc => DateTime.makeUnsafe(ms);
const compareKeys = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
export const isSwitchingProvider = (provider: AccountProvider) =>
  AUTOMATIC_SWITCHING_PROVIDERS.includes(provider);

/** The median of the newest `FORECAST_TURN_SAMPLE` usable durations, given oldest first. */
export function expectedTurnMinutes(completedTurnMinutes: ReadonlyArray<number>): number | null {
  const sample = completedTurnMinutes
    .filter((minutes) => Number.isFinite(minutes) && minutes >= 0)
    .slice(-FORECAST_TURN_SAMPLE)
    .sort((left, right) => left - right);
  if (sample.length === 0) return null;
  const upper = Math.floor(sample.length / 2);
  return (sample[sample.length - 1 - upper]! + sample[upper]!) / 2;
}

function forecastMovesEnabled(settings: AccountSwitchingSettings): boolean {
  return settings.moveOnForecast !== false;
}

export type PoolSwitchingState = "automatic" | "oneAccount" | "off" | "providerNotSwitchable";

export function isServerManagedPool(pool: AccountFleetPool, fleet: AccountFleet): boolean {
  const machines = fleet.machines.filter((machine) => machine.hasPools === true);
  if (machines.length === 0) return false;
  return poolAccounts(pool, fleet).some((account) =>
    account.signIns.some(
      (signIn) =>
        (signIn.status === "signedIn" ||
          signIn.status === "expiring" ||
          signIn.status === "unknown") &&
        machines.some((machine) => machine.environmentId === signIn.environmentId),
    ),
  );
}

export function poolSwitchingState(
  pool: AccountFleetPool,
  fleet: AccountFleet,
  settings: AccountSwitchingSettings,
): PoolSwitchingState {
  if (!isSwitchingProvider(pool.provider)) return "providerNotSwitchable";
  if (poolAccounts(pool, fleet).length < 2) return "oneAccount";
  return settings.automatic ? "automatic" : "off";
}

export interface PoolCandidate {
  readonly accountKey: AccountKey;
  /** An eligible bound instance on the deciding machine; null when none. */
  readonly instanceId: ProviderInstanceId | null;
  /** On the deciding machine; null when not signed in there. */
  readonly signInStatus: AccountSignInStatus | null;
  readonly reading: UsageAccountReading | null;
}

/** With `environmentId` null, any machine counts and `instanceId` names the first eligible one. */
export function poolCandidates(
  pool: AccountFleetPool,
  fleet: AccountFleet,
  readings: ReadonlyArray<UsageAccountReading>,
  environmentId: EnvironmentId | null,
): ReadonlyArray<PoolCandidate> {
  return poolAccounts(pool, fleet).map((account) => {
    const signIns = account.signIns.filter(
      (signIn) => environmentId === null || signIn.environmentId === environmentId,
    );
    const eligible = signIns.find((signIn) => signIn.eligibleForAutomatic);
    return {
      accountKey: account.key,
      instanceId: eligible?.instanceId ?? null,
      signInStatus: (eligible ?? signIns[0])?.status ?? null,
      reading: readings.find((reading) => reading.accountKey === account.key) ?? null,
    };
  });
}

// A reading taken before a reset still reports the old period; that window is full again now.
function currentWindows(
  reading: UsageAccountReading | null,
  now: number,
): ReadonlyArray<UsageWindowForecast> {
  if (reading === null) return [];
  return blockingWindows(reading.windows).map((window) =>
    window.resetsAt !== null && millis(window.resetsAt) <= now
      ? { ...window, usedPercent: 0, runsOutAt: null, unusedAtResetPercent: null }
      : window,
  );
}

const leftOf = (window: UsageWindowForecast) =>
  Math.max(0, Math.min(100, 100 - window.usedPercent));

const windowOfKind = (windows: ReadonlyArray<UsageWindowForecast>, kind: WindowKind) =>
  windows.find((window) => window.kind === kind) ?? null;

function limitedUntilOf(reading: UsageAccountReading | null, now: number): DateTime.Utc | null {
  const until = reading?.limitedUntil ?? null;
  return until !== null && millis(until) > now ? until : null;
}

function movePointFor(kind: WindowKind, settings: AccountSwitchingSettings): number | null {
  if (kind === "session") return settings.moveAtFiveHourLeftPercent;
  if (kind === "weekly") return settings.moveAtWeeklyLeftPercent;
  return null;
}

function aboveMovePoints(
  windows: ReadonlyArray<UsageWindowForecast>,
  settings: AccountSwitchingSettings,
): boolean {
  const session = windowOfKind(windows, "session");
  const weekly = windowOfKind(windows, "weekly");
  return (
    (session === null || leftOf(session) > settings.moveAtFiveHourLeftPercent) &&
    (weekly === null || leftOf(weekly) > settings.moveAtWeeklyLeftPercent)
  );
}

function unusedWeeklyPercent(candidate: PoolCandidate, now: number): number | null {
  const weekly = windowOfKind(currentWindows(candidate.reading, now), "weekly");
  if (weekly === null) return null;
  if (weekly.unusedAtResetPercent !== null) return weekly.unusedAtResetPercent;
  return weekly.runsOutAt !== null ? 0 : leftOf(weekly);
}

const fewerSessionsThenKey = (left: PoolCandidate, right: PoolCandidate) =>
  (left.reading?.activeSessions ?? 0) - (right.reading?.activeSessions ?? 0) ||
  compareKeys(left.accountKey, right.accountKey);

function mostUnused(candidates: ReadonlyArray<PoolCandidate>, now: number): PoolCandidate {
  const scored = candidates.map((candidate) => ({
    candidate,
    unused: unusedWeeklyPercent(candidate, now),
  }));
  const ranked = scored.filter((entry) => entry.unused !== null);
  const top = Math.max(...ranked.map((entry) => entry.unused!));
  const contenders =
    ranked.length === 0 ? scored : ranked.filter((entry) => entry.unused! >= top - 1);
  return contenders.map((entry) => entry.candidate).sort(fewerSessionsThenKey)[0]!;
}

function mostFiveHourLeft(
  candidates: ReadonlyArray<PoolCandidate>,
  now: number,
): PoolCandidate | null {
  const fiveHourLeft = (candidate: PoolCandidate) => {
    const session = windowOfKind(currentWindows(candidate.reading, now), "session");
    return session === null ? -1 : leftOf(session);
  };
  return (
    [...candidates].sort(
      (left, right) =>
        fiveHourLeft(right) - fiveHourLeft(left) || compareKeys(left.accountKey, right.accountKey),
    )[0] ?? null
  );
}

export function pickPoolAccount(
  candidates: ReadonlyArray<PoolCandidate>,
  settings: AccountSwitchingSettings,
  now: DateTime.Utc,
): PoolCandidate | null {
  const nowMs = millis(now);
  const usable = candidates.filter(
    (candidate) =>
      candidate.instanceId !== null && limitedUntilOf(candidate.reading, nowMs) === null,
  );
  const qualifying = usable.filter((candidate) =>
    aboveMovePoints(currentWindows(candidate.reading, nowMs), settings),
  );
  return qualifying.length > 0 ? mostUnused(qualifying, nowMs) : mostFiveHourLeft(usable, nowMs);
}

export type TurnAccountPlan =
  | { readonly _tag: "stay" }
  | {
      readonly _tag: "move";
      readonly to: PoolCandidate;
      readonly reason: AccountSwitchReason;
      readonly trigger: AccountSwitchTrigger | null;
      readonly clearsMode: boolean;
    }
  | {
      readonly _tag: "wait";
      readonly until: DateTime.Utc | null;
      readonly reason: AccountSwitchReason;
    }
  | { readonly _tag: "refuse"; readonly reason: "signInMismatch" };

export interface TurnAccountInput {
  readonly provider: AccountProvider;
  readonly currentAccountKey: AccountKey;
  readonly mode: ThreadAccountMode | undefined;
  readonly lastRunEndedAt: DateTime.Utc | null;
  /** The run continues one that hit a usage limit and was not itself a cross-account retry. */
  readonly midTurnLimit: boolean;
  /** The current account's pool on the deciding machine, current account included. */
  readonly candidates: ReadonlyArray<PoolCandidate>;
  readonly settings: AccountSwitchingSettings;
  readonly now: DateTime.Utc;
  /** The thread's typical turn length; without it no forecast move is planned. */
  readonly expectedTurnMinutes?: number | null;
}

const STAY: TurnAccountPlan = { _tag: "stay" };

const move = (
  to: PoolCandidate,
  reason: AccountSwitchReason,
  trigger: AccountSwitchTrigger | null,
  clearsMode = false,
): TurnAccountPlan => ({ _tag: "move", to, reason, trigger, clearsMode });

const triggerOf = (window: UsageWindowForecast): AccountSwitchTrigger => ({
  windowKind: window.kind,
  leftPercent: leftOf(window),
  resetsAt: window.resetsAt,
});

function chosenPlan(
  mode: ThreadAccountMode | undefined,
  current: PoolCandidate,
  others: ReadonlyArray<PoolCandidate>,
  now: number,
): TurnAccountPlan | null {
  if (mode === undefined || mode._tag === "automatic") return null;
  if (mode.accountKey === current.accountKey) return mode._tag === "pinned" ? STAY : null;
  const target = others.find((candidate) => candidate.accountKey === mode.accountKey);
  if (mode._tag === "pinned") return target?.instanceId ? move(target, "pinned", null) : STAY;
  return millis(mode.at) <= now &&
    target?.instanceId &&
    limitedUntilOf(target.reading, now) === null
    ? move(target, "returnAtReset", null, true)
    : null;
}

type RoomWindow = "session" | "weekly" | "tighter";

interface LowTrigger {
  readonly reason: "fiveHourLow" | "weeklyLow" | "idleLow" | "forecastLow";
  readonly window: UsageWindowForecast;
  readonly room: RoomWindow;
}

function outWindow(windows: ReadonlyArray<UsageWindowForecast>): UsageWindowForecast | null {
  const resetMs = (window: UsageWindowForecast) =>
    window.resetsAt === null ? -Infinity : millis(window.resetsAt);
  return (
    windows
      .filter((window) => window.usedPercent >= 100)
      .sort((left, right) => resetMs(right) - resetMs(left))[0] ?? null
  );
}

function runsLowWithin(
  window: UsageWindowForecast,
  minutes: number,
  settings: AccountSwitchingSettings,
  now: number,
): boolean {
  const moveAt = movePointFor(window.kind, settings);
  const { stale, pointsPerHour, resetsAt } = window;
  if (moveAt === null || stale || !pointsPerHour || resetsAt === null) return false;
  // A window that resets during the turn refills before it can run low.
  if (millis(resetsAt) <= now + minutes * MINUTE) return false;
  return leftOf(window) - (pointsPerHour * minutes) / 60 <= moveAt;
}

function lowTriggers(
  input: TurnAccountInput,
  current: PoolCandidate,
  settings: AccountSwitchingSettings,
  now: number,
): ReadonlyArray<LowTrigger> {
  const windows = currentWindows(current.reading, now);
  const triggers: LowTrigger[] = [];
  const session = windowOfKind(windows, "session");
  if (session !== null && leftOf(session) <= settings.moveAtFiveHourLeftPercent) {
    triggers.push({ reason: "fiveHourLow", window: session, room: "session" });
  }
  const weekly = windowOfKind(windows, "weekly");
  if (weekly !== null && leftOf(weekly) <= settings.moveAtWeeklyLeftPercent) {
    triggers.push({ reason: "weeklyLow", window: weekly, room: "weekly" });
  }
  const tighter = tighterWindow(windows);
  const idle =
    input.lastRunEndedAt !== null &&
    now - millis(input.lastRunEndedAt) >= settings.idleAfterMinutes * MINUTE;
  if (idle && tighter !== null && leftOf(tighter) <= settings.moveWhenIdleLeftPercent) {
    triggers.push({ reason: "idleLow", window: tighter, room: "tighter" });
  }
  const turnMinutes = input.expectedTurnMinutes ?? 0;
  if (forecastMovesEnabled(settings) && turnMinutes > 0) {
    for (const [window, room] of [
      [session, "session"],
      [weekly, "weekly"],
    ] as const) {
      if (window !== null && runsLowWithin(window, turnMinutes, settings, now)) {
        triggers.push({ reason: "forecastLow", window, room });
      }
    }
  }
  return triggers;
}

function roomWindow(candidate: PoolCandidate, room: RoomWindow, now: number) {
  const windows = currentWindows(candidate.reading, now);
  return room === "tighter" ? tighterWindow(windows) : windowOfKind(windows, room);
}

function withExtraRoom(
  candidates: ReadonlyArray<PoolCandidate>,
  room: RoomWindow,
  fromLeft: number,
  settings: AccountSwitchingSettings,
  now: number,
): ReadonlyArray<PoolCandidate> {
  return candidates.filter((candidate) => {
    const window = roomWindow(candidate, room, now);
    return window === null || leftOf(window) >= fromLeft + settings.extraRoomPercent;
  });
}

// A low account must never be the destination, nor an equal one when `extraRoomPercent` is 0:
// the next turn would send the thread straight back.
function lowAllowanceDestination(
  others: ReadonlyArray<PoolCandidate>,
  room: RoomWindow,
  fromLeft: number,
  settings: AccountSwitchingSettings,
  now: number,
): PoolCandidate | null {
  const destinations = withExtraRoom(others, room, fromLeft, settings, now).filter((candidate) => {
    const window = roomWindow(candidate, room, now);
    return (
      (window === null || leftOf(window) > fromLeft) &&
      aboveMovePoints(currentWindows(candidate.reading, now), settings)
    );
  });
  return pickPoolAccount(destinations, settings, utc(now));
}

function resetsWithinWait(
  resetsAt: DateTime.Utc | null,
  now: number,
  settings: AccountSwitchingSettings,
): boolean {
  if (resetsAt === null) return false;
  const remaining = millis(resetsAt) - now;
  return remaining > 0 && remaining <= settings.waitIfResetWithinMinutes * MINUTE;
}

function limitedPlan(
  current: PoolCandidate,
  others: ReadonlyArray<PoolCandidate>,
  settings: AccountSwitchingSettings,
  now: number,
): TurnAccountPlan {
  const windows = currentWindows(current.reading, now);
  const out = outWindow(windows);
  // A model-scoped limit or a lagging reading shows no window out. The tighter window then only
  // describes the switch: its room and reset say nothing about when the limit lifts.
  const described = out ?? tighterWindow(windows);
  const until = limitedUntilOf(current.reading, now) ?? out?.resetsAt ?? null;
  const wait: TurnAccountPlan = { _tag: "wait", until, reason: "limited" };
  if (resetsWithinWait(until, now, settings)) return wait;
  const to = pickPoolAccount(
    withExtraRoom(others, "tighter", 0, settings, now),
    settings,
    utc(now),
  );
  return to === null ? wait : move(to, "limited", described && triggerOf(described));
}

function automaticPlan(
  input: TurnAccountInput,
  current: PoolCandidate,
  others: ReadonlyArray<PoolCandidate>,
  settings: AccountSwitchingSettings,
  triggerSettings: AccountSwitchingSettings,
  now: number,
): TurnAccountPlan {
  // A failed or pending check is not a lost sign-in; every sign-in is unchecked after a restart.
  if (current.instanceId === null && current.signInStatus !== "unknown") {
    const to = pickPoolAccount(others, settings, input.now);
    return to === null ? STAY : move(to, "signInLost", null);
  }
  if (limitedUntilOf(current.reading, now) !== null || input.midTurnLimit) {
    return limitedPlan(current, others, settings, now);
  }
  for (const { reason, window, room } of lowTriggers(input, current, triggerSettings, now)) {
    if (resetsWithinWait(window.resetsAt, now, settings)) continue;
    const to = lowAllowanceDestination(others, room, leftOf(window), settings, now);
    if (to !== null) return move(to, reason, triggerOf(window));
  }
  return STAY;
}

// A return is over once the thread is on its account, or leaves it after the due time; a mode
// left behind would later pull the thread back to an account it has just moved off.
function endingReturn(plan: TurnAccountPlan, input: TurnAccountInput): TurnAccountPlan {
  const { mode } = input;
  if (plan._tag !== "move" || mode?._tag !== "returnAtReset") return plan;
  const arrives = plan.to.accountKey === mode.accountKey;
  const leavesAfterDue =
    input.currentAccountKey === mode.accountKey && millis(mode.at) <= millis(input.now);
  return arrives || leavesAfterDue ? { ...plan, clearsMode: true } : plan;
}

// `triggerSettings` decides when the current account is low; `settings` still decides which
// accounts have room, so an early look never rules out a destination the real move would take.
function planWith(
  input: TurnAccountInput,
  settings: AccountSwitchingSettings,
  triggerSettings: AccountSwitchingSettings = settings,
): TurnAccountPlan {
  const automatic = settings.automatic && isSwitchingProvider(input.provider);
  const now = millis(input.now);
  const current = input.candidates.find(
    (candidate) => candidate.accountKey === input.currentAccountKey,
  ) ?? { accountKey: input.currentAccountKey, instanceId: null, signInStatus: null, reading: null };
  const others = input.candidates.filter(
    (candidate) => candidate.accountKey !== input.currentAccountKey,
  );
  const chosen = chosenPlan(input.mode, current, others, now);
  if (current.signInStatus === "mismatch") {
    // Leaving for an account the owner chose never starts a turn on the wrong login.
    if (chosen?._tag === "move") return chosen;
    if (input.mode?._tag !== "pinned" && automatic) {
      const to = pickPoolAccount(others, settings, input.now);
      if (to !== null) return endingReturn(move(to, "signInLost", null), input);
    }
    return { _tag: "refuse", reason: "signInMismatch" };
  }
  if (chosen !== null) return chosen;
  if (!automatic) return STAY;
  return endingReturn(automaticPlan(input, current, others, settings, triggerSettings, now), input);
}

export function planTurnAccount(input: TurnAccountInput): TurnAccountPlan {
  return planWith(input, input.settings);
}

export interface SwitchAnnouncement {
  /** True when the next turn would move now. */
  readonly imminent: boolean;
  readonly fromAccountKey: AccountKey;
  readonly toAccountKey: AccountKey;
  readonly fromLeftPercent: number;
  readonly toLeftPercent: number | null;
  /** The threshold that fires. */
  readonly moveAtLeftPercent: number;
  readonly windowKind: WindowKind;
  readonly reason?: AccountSwitchReason;
}

function thresholdFor(
  reason: AccountSwitchReason,
  windowKind: WindowKind,
  settings: AccountSwitchingSettings,
): { readonly room: RoomWindow; readonly moveAt: number } | null {
  if (reason === "idleLow") return { room: "tighter", moveAt: settings.moveWhenIdleLeftPercent };
  if (reason !== "fiveHourLow" && reason !== "weeklyLow" && reason !== "forecastLow") return null;
  const moveAt = movePointFor(windowKind, settings);
  return moveAt === null ? null : { room: windowKind === "session" ? "session" : "weekly", moveAt };
}

export function announceSwitch(input: TurnAccountInput): SwitchAnnouncement | null {
  const { settings } = input;
  if (input.mode?._tag === "pinned" || !settings.automatic) return null;
  if (!isSwitchingProvider(input.provider)) return null;
  const now = millis(input.now);
  const announce = (plan: TurnAccountPlan, imminent: boolean): SwitchAnnouncement | null => {
    if (plan._tag !== "move" || plan.trigger === null) return null;
    const threshold = thresholdFor(plan.reason, plan.trigger.windowKind, settings);
    if (threshold === null) return null;
    const destination = roomWindow(plan.to, threshold.room, now);
    return {
      imminent,
      fromAccountKey: input.currentAccountKey,
      toAccountKey: plan.to.accountKey,
      fromLeftPercent: plan.trigger.leftPercent,
      toLeftPercent: destination === null ? null : leftOf(destination),
      moveAtLeftPercent: threshold.moveAt,
      windowKind: plan.trigger.windowKind,
      reason: plan.reason,
    };
  };
  return (
    announce(planWith(input, settings), true) ??
    announce(
      planWith(input, settings, {
        ...settings,
        moveAtFiveHourLeftPercent:
          settings.moveAtFiveHourLeftPercent + SWITCH_ANNOUNCE_MARGIN_PERCENT,
        moveAtWeeklyLeftPercent: settings.moveAtWeeklyLeftPercent + SWITCH_ANNOUNCE_MARGIN_PERCENT,
        moveWhenIdleLeftPercent: settings.moveWhenIdleLeftPercent + SWITCH_ANNOUNCE_MARGIN_PERCENT,
      }),
      false,
    )
  );
}

export interface ExpectedPoolMove {
  readonly fromAccountKey: AccountKey;
  readonly toAccountKey: AccountKey;
  readonly moveAtLeftPercent: number;
  readonly at: DateTime.Utc | null;
}

export function expectedPoolMoves(
  pool: AccountFleetPool,
  fleet: AccountFleet,
  readings: ReadonlyArray<UsageAccountReading>,
  settings: AccountSwitchingSettings,
  now: DateTime.Utc,
): ReadonlyArray<ExpectedPoolMove> {
  if (isServerManagedPool(pool, fleet)) return [];
  if (poolSwitchingState(pool, fleet, settings) !== "automatic") return [];
  const nowMs = millis(now);
  const candidates = poolCandidates(pool, fleet, readings, null);
  return candidates.flatMap((candidate): ExpectedPoolMove[] => {
    if (!candidate.reading || candidate.reading.activeSessions === 0) return [];
    const window = tighterWindow(
      currentWindows(candidate.reading, nowMs).filter(
        (entry) => movePointFor(entry.kind, settings) !== null,
      ),
    );
    if (window === null) return [];
    const moveAt = movePointFor(window.kind, settings)!;
    const pace = window.pointsPerHour;
    const left = leftOf(window);
    let atMs: number | null = null;
    if (left <= moveAt) atMs = nowMs;
    else if (pace !== null && pace > 0) atMs = Math.round(nowMs + ((left - moveAt) / pace) * HOUR);
    // The window resets before its pace reaches the move point, so this period brings no move.
    if (atMs !== null && window.resetsAt !== null && atMs >= millis(window.resetsAt)) return [];
    const decidedAt = atMs ?? nowMs;
    if (resetsWithinWait(window.resetsAt, decidedAt, settings)) return [];
    const to = lowAllowanceDestination(
      candidates.filter((other) => other.accountKey !== candidate.accountKey),
      window.kind === "session" ? "session" : "weekly",
      Math.min(left, moveAt),
      settings,
      decidedAt,
    );
    if (to === null) return [];
    return [
      {
        fromAccountKey: candidate.accountKey,
        toAccountKey: to.accountKey,
        moveAtLeftPercent: moveAt,
        at: atMs === null ? null : utc(atMs),
      },
    ];
  });
}

export function newThreadAccount(
  pool: AccountFleetPool,
  fleet: AccountFleet,
  readings: ReadonlyArray<UsageAccountReading>,
  settings: AccountSwitchingSettings,
  environmentId: EnvironmentId | null,
  now: DateTime.Utc,
): AccountKey | null {
  if (isServerManagedPool(pool, fleet)) return null;
  if (poolSwitchingState(pool, fleet, settings) !== "automatic") return null;
  return (
    pickPoolAccount(poolCandidates(pool, fleet, readings, environmentId), settings, now)
      ?.accountKey ?? null
  );
}

interface SimWindow {
  readonly source: UsageWindowForecast;
  readonly movePoint: number;
  readonly durationMs: number | null;
  left: number;
  resetsAt: number;
}

interface SimAccount {
  readonly candidate: PoolCandidate;
  readonly reading: UsageAccountReading;
  readonly windows: ReadonlyArray<SimWindow>;
}

interface SimLoad {
  readonly origin: AccountKey;
  readonly pointsPerHour: ReadonlyMap<WindowKind, number>;
  on: SimAccount | null;
}

function simWindows(
  reading: UsageAccountReading,
  settings: AccountSwitchingSettings,
  now: number,
): ReadonlyArray<SimWindow> {
  return blockingWindows(reading.windows).flatMap((source) => {
    const durationMs = source.windowDurationMins ? source.windowDurationMins * MINUTE : null;
    let resetsAt = source.resetsAt === null ? Infinity : millis(source.resetsAt);
    let left = leftOf(source);
    if (resetsAt <= now) {
      if (durationMs === null) return [];
      while (resetsAt <= now) resetsAt += durationMs;
      left = 100;
    }
    return [
      { source, movePoint: movePointFor(source.kind, settings) ?? 0, durationMs, left, resetsAt },
    ];
  });
}

export function forecastSwitchingCoverage(
  pool: AccountFleetPool,
  fleet: AccountFleet,
  readings: ReadonlyArray<UsageAccountReading>,
  settings: AccountSwitchingSettings,
  now: DateTime.Utc,
): PoolCoverage {
  if (
    isServerManagedPool(pool, fleet) ||
    poolSwitchingState(pool, fleet, settings) !== "automatic"
  ) {
    return forecastPoolCoverage(pool, fleet, readings, now);
  }
  const nowMs = millis(now);
  const accounts: ReadonlyArray<SimAccount> = poolCandidates(pool, fleet, readings, null).flatMap(
    (candidate) =>
      candidate.reading === null
        ? []
        : [
            {
              candidate,
              reading: candidate.reading,
              windows: simWindows(candidate.reading, settings, nowMs),
            },
          ],
  );
  const loads: SimLoad[] = accounts
    .filter((account) => account.reading.activeSessions > 0)
    .map((account) => ({
      origin: account.candidate.accountKey,
      pointsPerHour: new Map(
        account.windows.map((window) => [window.source.kind, window.source.pointsPerHour ?? 0]),
      ),
      on: account,
    }));
  const weeklyResets = accounts.flatMap((account) =>
    account.windows
      .filter((window) => window.source.kind === "weekly" && Number.isFinite(window.resetsAt))
      .map((w) => w.resetsAt),
  );
  const coveredUntil = weeklyResets.length === 0 ? null : Math.min(...weeklyResets);
  const cap = nowMs + FORECAST_HORIZON;
  const horizon = Math.min(coveredUntil ?? Infinity, cap);

  const hasRoom = (account: SimAccount) =>
    account.candidate.instanceId !== null &&
    account.windows.every((window) => window.left > window.movePoint + EPSILON);
  const atMovePoint = (account: SimAccount) =>
    account.windows.some((window) => window.left <= window.movePoint + EPSILON);
  const runOut = (account: SimAccount) => account.windows.some((window) => window.left <= EPSILON);
  const burn = (account: SimAccount, kind: WindowKind) =>
    loads.reduce(
      (total, load) => (load.on === account ? total + (load.pointsPerHour.get(kind) ?? 0) : total),
      0,
    );
  const destination = (leaving: SimAccount | null, at: number) => {
    const roomy = accounts.filter((account) => account !== leaving && hasRoom(account));
    const picked = pickPoolAccount(
      roomy.map((account) => ({
        ...account.candidate,
        reading: {
          ...account.reading,
          limitedUntil: null,
          windows: account.windows.map((window) => ({
            ...window.source,
            usedPercent: 100 - window.left,
            resetsAt: Number.isFinite(window.resetsAt) ? utc(window.resetsAt) : null,
          })),
        },
      })),
      settings,
      utc(at),
    );
    return roomy.find((account) => account.candidate.accountKey === picked?.accountKey) ?? null;
  };

  let gapStart: number | null = null;
  const waiting = new Set<AccountKey>();
  const settle = (at: number) => {
    for (const load of loads) {
      const on = load.on;
      if (on === null || !atMovePoint(on)) continue;
      const next = destination(on, at);
      if (next !== null) load.on = next;
      else if (runOut(on)) {
        load.on = null;
        waiting.add(load.origin);
        gapStart ??= at;
      }
    }
    for (const load of loads) {
      if (load.on === null) load.on = destination(null, at);
    }
  };
  const nextEvent = (at: number) => {
    let next = Infinity;
    for (const account of accounts) {
      for (const window of account.windows) {
        next = Math.min(next, window.resetsAt);
        const rate = burn(account, window.source.kind);
        if (rate <= 0) continue;
        const target =
          window.left > window.movePoint + EPSILON
            ? window.movePoint
            : window.left > EPSILON
              ? 0
              : null;
        if (target !== null) next = Math.min(next, at + ((window.left - target) / rate) * HOUR);
      }
    }
    return Math.round(next);
  };
  const advance = (from: number, to: number) => {
    const rates = accounts.map((account) =>
      account.windows.map((window) => burn(account, window.source.kind)),
    );
    accounts.forEach((account, index) =>
      account.windows.forEach((window, windowIndex) => {
        window.left = Math.max(0, window.left - (rates[index]![windowIndex]! * (to - from)) / HOUR);
        if (window.resetsAt <= to) {
          window.left = 100;
          if (window.durationMs === null) window.resetsAt = Infinity;
          else while (window.resetsAt <= to) window.resetsAt += window.durationMs;
        }
      }),
    );
  };

  let at = nowMs;
  settle(at);
  for (let step = 0; step < FORECAST_MAX_STEPS; step++) {
    if (gapStart !== null && loads.every((load) => load.on !== null)) {
      return gapCoverage(gapStart, at, accounts, waiting);
    }
    if (gapStart === null && at >= horizon) break;
    if (gapStart !== null && at >= cap) return gapCoverage(gapStart, at, accounts, waiting);
    const next = Math.min(nextEvent(at), gapStart === null ? horizon : cap);
    if (!Number.isFinite(next)) break;
    advance(at, next);
    at = next;
    settle(at);
  }
  if (gapStart !== null) return gapCoverage(gapStart, at, accounts, waiting);
  return {
    coveredUntil: coveredUntil === null ? null : utc(coveredUntil),
    gap: null,
    waiting: [],
  };
}

function gapCoverage(
  start: number,
  end: number,
  accounts: ReadonlyArray<SimAccount>,
  waiting: ReadonlySet<AccountKey>,
): PoolCoverage {
  return {
    coveredUntil: null,
    gap: { start: utc(start), end: utc(end) },
    waiting: accounts
      .map((account) => account.candidate.accountKey)
      .filter((key) => waiting.has(key)),
  };
}

export interface ThreadAccountChipOption {
  readonly accountKey: AccountKey;
  readonly label: AccountLabel | null;
  readonly icon: AccountIconName;
  readonly color: AccountColor;
  /** The tighter window's. */
  readonly leftPercent: number | null;
  readonly resetsAt: DateTime.Utc | null;
  readonly limitedUntil: DateTime.Utc | null;
  readonly current: boolean;
  /** An eligible sign-in on the thread's machine. */
  readonly signedInHere: boolean;
}

export interface ThreadAccountChipData {
  readonly accountKey: AccountKey;
  readonly label: AccountLabel | null;
  readonly icon: AccountIconName;
  readonly color: AccountColor;
  readonly poolKey: AccountPoolKey;
  readonly poolName: AccountLabel | null;
  readonly poolState: PoolSwitchingState;
  /** An absent mode reads as automatic. */
  readonly mode: ThreadAccountMode;
  readonly announcement: SwitchAnnouncement | null;
  /** Every account in the pool, ordered by label then key. */
  readonly options: ReadonlyArray<ThreadAccountChipOption>;
}

const AUTOMATIC_MODE: ThreadAccountMode = { _tag: "automatic" };

function poolOf(fleet: AccountFleet, account: AccountFleetAccount): AccountFleetPool {
  const key = effectivePoolKey(account);
  return (
    fleet.pools.find((pool) => pool.key === key) ?? {
      key,
      provider: account.provider,
      scope: poolScopeOf(key),
      organizationId: account.organizationId,
      name: null,
      nameUpdatedAt: null,
      accountKeys: [account.key],
    }
  );
}

const byLabelThenKey = (left: AccountFleetAccount, right: AccountFleetAccount) =>
  Number(left.label === null) - Number(right.label === null) ||
  (left.label ?? "").localeCompare(right.label ?? "") ||
  compareKeys(left.key, right.key);

/** Null when the instance is not bound to a registered Claude or Codex account. */
export function threadAccountChipData(input: {
  readonly environmentId: EnvironmentId;
  /** The thread's instance, or the draft's selected instance. */
  readonly instanceId: ProviderInstanceId | null;
  /** An automatic draft on an older machine shows that machine's starting account. */
  readonly isDraft: boolean;
  readonly mode: ThreadAccountMode | undefined;
  readonly lastRunEndedAt: DateTime.Utc | null;
  readonly expectedTurnMinutes?: number | null;
  readonly fleet: AccountFleet;
  readonly readings: ReadonlyArray<UsageAccountReading>;
  readonly settings: AccountSwitchingSettings;
  readonly now: DateTime.Utc;
}): ThreadAccountChipData | null {
  const { environmentId, fleet, readings, settings, now } = input;
  if (input.instanceId === null) return null;
  const bound = fleet.accounts.find((account) =>
    account.signIns.some(
      (signIn) => signIn.environmentId === environmentId && signIn.instanceId === input.instanceId,
    ),
  );
  if (bound === undefined) return null;
  const pool = poolOf(fleet, bound);
  const members = poolAccounts(pool, fleet);
  const mode = input.mode ?? AUTOMATIC_MODE;
  const hasPools = fleet.machines.some(
    (machine) => machine.environmentId === environmentId && machine.hasPools === true,
  );
  const poolState = poolSwitchingState(pool, fleet, settings);
  let draftKey: AccountKey | null = null;
  if (input.isDraft && mode._tag === "pinned") draftKey = mode.accountKey;
  if (input.isDraft && mode._tag === "automatic" && !hasPools && poolState === "automatic") {
    draftKey =
      pickPoolAccount(poolCandidates(pool, fleet, readings, environmentId), settings, now)
        ?.accountKey ?? null;
  }
  const current = members.find((account) => account.key === draftKey) ?? bound;
  const nowMs = millis(now);
  return {
    accountKey: current.key,
    label: current.label,
    icon: current.icon,
    color: current.color,
    poolKey: pool.key,
    poolName: pool.name,
    poolState,
    mode,
    announcement:
      input.isDraft || hasPools
        ? null
        : announceSwitch({
            provider: bound.provider,
            currentAccountKey: bound.key,
            mode: input.mode,
            lastRunEndedAt: input.lastRunEndedAt,
            midTurnLimit: false,
            candidates: poolCandidates(pool, fleet, readings, environmentId),
            settings,
            now,
            expectedTurnMinutes: input.expectedTurnMinutes ?? null,
          }),
    options: [...members].sort(byLabelThenKey).map((account) => {
      const reading = readings.find((entry) => entry.accountKey === account.key) ?? null;
      const tighter = tighterWindow(currentWindows(reading, nowMs));
      return {
        accountKey: account.key,
        label: account.label,
        icon: account.icon,
        color: account.color,
        leftPercent: tighter === null ? null : leftOf(tighter),
        resetsAt: tighter?.resetsAt ?? null,
        limitedUntil: limitedUntilOf(reading, nowMs),
        current: account.key === current.key,
        signedInHere: account.signIns.some(
          (signIn) => signIn.environmentId === environmentId && signIn.eligibleForAutomatic,
        ),
      };
    }),
  };
}

export function canThreadSwitch(input: { readonly chip: ThreadAccountChipData }): boolean {
  const { chip } = input;
  return (
    chip.mode._tag === "automatic" &&
    chip.poolState === "automatic" &&
    chip.options.some(
      (option) => !option.current && option.signedInHere && option.limitedUntil === null,
    )
  );
}

/** One record per `switchId`, a settled copy beating an unsettled one, newest first. */
export function mergeSwitchLists(
  lists: ReadonlyArray<ReadonlyArray<AccountSwitchRecord>>,
): ReadonlyArray<AccountSwitchRecord> {
  const bySwitch = new Map<string, AccountSwitchRecord>();
  for (const record of lists.flat()) {
    const seen = bySwitch.get(record.switchId);
    if (seen === undefined || (seen.settledAt === null && record.settledAt !== null)) {
      bySwitch.set(record.switchId, record);
    }
  }
  return [...bySwitch.values()].sort(
    (left, right) =>
      millis(right.at) - millis(left.at) || compareKeys(left.switchId, right.switchId),
  );
}
