import {
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  type AccountSwitchingSettings,
} from "@t3tools/contracts";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

export type RuleField =
  | "moveAtFiveHourLeftPercent"
  | "moveAtWeeklyLeftPercent"
  | "moveWhenIdleLeftPercent"
  | "waitIfResetWithinMinutes"
  | "extraRoomPercent"
  | "compactOverTokens";

// The ranges of `AccountSwitchingSettings`; `scale` is stored units per shown unit.
const RULE_RANGES: Record<RuleField, { min: number; max: number; scale: number }> = {
  moveAtFiveHourLeftPercent: { min: 0, max: 50, scale: 1 },
  moveAtWeeklyLeftPercent: { min: 0, max: 50, scale: 1 },
  moveWhenIdleLeftPercent: { min: 0, max: 50, scale: 1 },
  waitIfResetWithinMinutes: { min: 0, max: 120, scale: 1 },
  extraRoomPercent: { min: 0, max: 100, scale: 1 },
  compactOverTokens: { min: 50_000, max: 1_000_000, scale: 1000 },
};

export const shownRuleValue = (field: RuleField, stored: number) =>
  stored / RULE_RANGES[field].scale;

/** The value to store for what the owner typed, or null when it is empty or out of range. */
export function parseRuleValue(field: RuleField, shown: number | null): number | null {
  if (shown === null) return null;
  const { min, max, scale } = RULE_RANGES[field];
  const scaled = shown * scale;
  const stored = Math.round(scaled);
  if (Math.abs(scaled - stored) > 1e-6) return null;
  return stored >= min && stored <= max ? stored : null;
}

export function ruleRangeError(field: RuleField, resolve: MessageResolver = mSource): string {
  const { min, max, scale } = RULE_RANGES[field];
  const range = { min: min / scale, max: max / scale };
  return scale === 1
    ? resolve(msg`Enter a whole number from ${{ min: range.min }} to ${{ max: range.max }}`)
    : resolve(msg`Enter a number from ${{ min: range.min }} to ${{ max: range.max }}`);
}

export function idleRuleLabel(minutes: number, resolve: MessageResolver = mSource): string {
  return minutes % 60 === 0
    ? resolve(msg`Idle over ${{ hours: minutes / 60 }} h`)
    : resolve(msg`Idle over ${{ minutes }} min`);
}

export const moveEarlyLabel = (resolve: MessageResolver = mSource) =>
  resolve(msg("Move early when a turn would run out"));

export const moveEarlyHint = (resolve: MessageResolver = mSource) =>
  resolve(
    msg(
      "Moves before a turn starts if this account, at its current pace, would reach its move point during that turn",
    ),
  );

/** Absent means on. */
export const movesEarly = (rules: AccountSwitchingSettings) => rules.moveOnForecast !== false;

/** Edits sent to the server that it has not reported back yet. */
export type PendingRules = Partial<AccountSwitchingSettings>;

export function unconfirmedRules(
  stored: AccountSwitchingSettings,
  pending: PendingRules,
): PendingRules {
  return Object.fromEntries(
    Object.entries(pending).filter(
      ([key, value]) => stored[key as keyof AccountSwitchingSettings] !== value,
    ),
  );
}

/**
 * The struct to save for an edit, or null when it changes nothing. It carries the earlier pending
 * edits, which a whole-struct save would otherwise revert.
 */
export function editRules(
  stored: AccountSwitchingSettings,
  pending: PendingRules,
  edit: PendingRules,
): { readonly send: AccountSwitchingSettings | null; readonly pending: PendingRules } {
  const current = { ...stored, ...pending };
  const changed = Object.entries(edit).some(
    ([key, value]) => current[key as keyof AccountSwitchingSettings] !== value,
  );
  if (!changed) return { send: null, pending };
  return {
    send: { ...current, ...edit },
    pending: unconfirmedRules(stored, { ...pending, ...edit }),
  };
}

/**
 * The struct to send again for an edit that some machine refused: the edit over the current
 * rules, sent even when the shown machine already holds it, since another machine may not.
 */
export function resendRules(
  stored: AccountSwitchingSettings,
  pending: PendingRules,
  edit: PendingRules,
): { readonly send: AccountSwitchingSettings; readonly pending: PendingRules } {
  return {
    send: { ...stored, ...pending, ...edit },
    pending: unconfirmedRules(stored, { ...pending, ...edit }),
  };
}

// Sent even when this machine already holds the defaults: another machine's copy may differ.
export function resetRules(stored: AccountSwitchingSettings) {
  // The server merges a save into its stored rules, so a key left out keeps its stored value.
  const send = { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, moveOnForecast: true };
  return { send, pending: unconfirmedRules(stored, send) };
}
