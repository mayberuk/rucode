import type { AccountSwitchRecord } from "@t3tools/contracts/accountSwitching";
import type { AccountKey } from "@t3tools/contracts/accounts";
import type { UsageWindowForecast } from "@t3tools/contracts/usageLedger";
import * as DateTime from "effect/DateTime";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

const RECENT_SWITCH_DAYS = 7;
const RECENT_SWITCHES_SHOWN = 2;
/** The server's own cap; a week of switches fits well inside it. */
export const SWITCH_LIST_LIMIT = 200;

const millis = (at: DateTime.Utc) => DateTime.toEpochMillis(at);

export function recentSwitchesSince(nowMs: number): DateTime.Utc {
  return DateTime.makeUnsafe(nowMs - RECENT_SWITCH_DAYS * DAY_MS);
}

/** The newest two switches for the one-line summary, and the rest behind "N more". */
export function splitRecentSwitches(switches: ReadonlyArray<AccountSwitchRecord>): {
  readonly shown: ReadonlyArray<AccountSwitchRecord>;
  readonly rest: ReadonlyArray<AccountSwitchRecord>;
} {
  return {
    shown: switches.slice(0, RECENT_SWITCHES_SHOWN),
    rest: switches.slice(RECENT_SWITCHES_SHOWN),
  };
}

export function switchesOfAccount(
  switches: ReadonlyArray<AccountSwitchRecord>,
  accountKey: AccountKey,
): ReadonlyArray<AccountSwitchRecord> {
  return switches.filter(
    (record) => record.fromAccountKey === accountKey || record.toAccountKey === accountKey,
  );
}

/**
 * The account's switches inside a usage window's current period, which began one window length
 * before its reset. A window without a reset or a length has no known period, so none.
 */
export function switchesInWindow(
  switches: ReadonlyArray<AccountSwitchRecord>,
  accountKey: AccountKey,
  window: Pick<UsageWindowForecast, "resetsAt" | "windowDurationMins">,
  now: DateTime.Utc,
): ReadonlyArray<AccountSwitchRecord> {
  if (window.resetsAt === null || window.windowDurationMins === null) return [];
  const start = millis(window.resetsAt) - window.windowDurationMins * MINUTE_MS;
  return switchesOfAccount(switches, accountKey).filter(
    (record) => millis(record.at) >= start && millis(record.at) <= millis(now),
  );
}

export function switchMoveText(
  record: AccountSwitchRecord,
  nameOf: (accountKey: AccountKey | undefined) => string,
  resolve: MessageResolver = mSource,
): string {
  return resolve(
    msg`${{ from: nameOf(record.fromAccountKey) }} → ${{ to: nameOf(record.toAccountKey) }}`,
  );
}

export function switchThreadName(record: AccountSwitchRecord, resolve: MessageResolver = mSource) {
  return record.threadTitle ?? resolve(msg("Untitled thread"));
}
