import type { AccountSwitchRecord, ThreadAccountMode } from "@t3tools/contracts/accountSwitching";
import type { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { poolScopeOf, type AccountFleet } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";
import { mSource, msg, select } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { accountDisplayLabel } from "../settings/addAccountDialog.logic";
import type { AccountChip } from "./composerAccountChip.logic";

export type FormatSwitchTime = (at: DateTime.Utc) => string;
export type FormatSwitchTokens = (tokens: number) => string;
export type AccountLabelOf = (accountKey: AccountKey | undefined) => string;

/**
 * "yesterday at" and "tomorrow at" cannot follow the "at" these phrases already carry, so a time
 * on another day than `now` is written with its date.
 */
export function switchTimeFormatter(input: {
  readonly now: DateTime.Utc;
  readonly clock: FormatSwitchTime;
  readonly dated: FormatSwitchTime;
}): FormatSwitchTime {
  const today = new Date(DateTime.toEpochMillis(input.now)).toDateString();
  return (at) =>
    new Date(DateTime.toEpochMillis(at)).toDateString() === today
      ? input.clock(at)
      : input.dated(at);
}

/**
 * Display labels from the merged fleet. An account no longer registered gets the default label of
 * its pool's scope, which never carries an email address or an organization name. `keys` are the
 * accounts one switch names: those without an entry get distinct defaults, because a viewer that
 * cannot read the fleet would otherwise see both ends of the move under one name.
 */
export function accountSwitchLabeler(
  fleet: AccountFleet,
  poolKey: AccountPoolKey,
  resolve: MessageResolver = mSource,
  keys: ReadonlyArray<AccountKey | undefined> = [],
): AccountLabelOf {
  const registered = (accountKey: AccountKey | undefined) =>
    fleet.accounts.find((entry) => entry.key === accountKey);
  const work = poolScopeOf(poolKey) === "work";
  const defaultLabel = (ordinal: number) =>
    work
      ? ordinal <= 1
        ? resolve(msg("Work"))
        : resolve(msg`Work ${{ ordinal }}`)
      : ordinal <= 1
        ? resolve(msg("Personal"))
        : resolve(msg`Personal ${{ ordinal }}`);
  const taken = new Set(
    keys.flatMap((key) => {
      const account = registered(key);
      return account === undefined ? [] : [accountDisplayLabel(account, fleet, resolve)];
    }),
  );
  const fallbacks = new Map<AccountKey | undefined, string>();
  let ordinal = 1;
  for (const key of keys) {
    if (registered(key) !== undefined || fallbacks.has(key)) continue;
    while (taken.has(defaultLabel(ordinal))) ordinal += 1;
    fallbacks.set(key, defaultLabel(ordinal));
    ordinal += 1;
  }
  return (accountKey) => {
    const account = registered(accountKey);
    if (account !== undefined) return accountDisplayLabel(account, fleet, resolve);
    return fallbacks.get(accountKey) ?? defaultLabel(1);
  };
}

export interface AccountSwitchPill {
  readonly label: string;
  /** Null when the record carries nothing short to say why. */
  readonly detail: string | null;
  /** The popover's heading: the label with the time of the move. */
  readonly title: string;
  readonly accessibleName: string;
}

const percent = (value: number) => Math.round(value);

function pillDetail(
  record: AccountSwitchRecord,
  labelOf: AccountLabelOf,
  resolve: MessageResolver,
): string | null {
  const from = labelOf(record.fromAccountKey);
  switch (record.reason) {
    case "fiveHourLow":
    case "weeklyLow":
    case "idleLow":
      return record.trigger === null
        ? null
        : resolve(
            msg`${{ account: from }} had ${{ percent: percent(record.trigger.leftPercent) }}% left`,
          );
    case "forecastLow":
      return resolve(msg`${{ account: from }} would have run out mid-turn`);
    case "limited":
      return resolve(msg`${{ account: from }} ran out mid-turn`);
    case "signInLost":
      return resolve(msg`${{ account: from }}'s sign-in ended`);
    case "pinned":
      return resolve(msg({ context: "why a thread moved to another account" })`pinned`);
    case "returnAtReset":
      return resolve(msg`${{ account: labelOf(record.toAccountKey) }} reset`);
  }
}

export function accountSwitchPill(
  record: AccountSwitchRecord,
  labelOf: AccountLabelOf,
  formatAt: FormatSwitchTime,
  resolve: MessageResolver = mSource,
): AccountSwitchPill {
  const from = labelOf(record.fromAccountKey);
  const to = labelOf(record.toAccountKey);
  const time = formatAt(record.at);
  const detail = pillDetail(record, labelOf, resolve);
  if (record.reason === "returnAtReset") {
    return {
      label: resolve(msg`Back on ${{ account: to }}`),
      detail,
      title: resolve(msg`Back on ${{ account: to }} at ${{ time }}`),
      accessibleName: resolve(
        msg`Back on ${{ account: to }} at ${{ time }}. Why this thread moved`,
      ),
    };
  }
  return {
    label: resolve(msg`Moved from ${{ from }} to ${{ to }}`),
    detail,
    title: resolve(msg`Moved from ${{ from }} to ${{ to }} at ${{ time }}`),
    accessibleName: resolve(
      msg`Moved from ${{ from }} to ${{ to }} at ${{ time }}. Why this thread moved`,
    ),
  };
}

/** What the thread is doing now, read from its account chip. */
export interface AccountSwitchThreadState {
  readonly accountKey: AccountKey;
  readonly mode: ThreadAccountMode;
  /** The account the switch moved to has an eligible sign-in on the thread's machine. */
  readonly destinationSignedInHere: boolean;
  /** The account the switch left is in the thread's pool and signed in on its machine. */
  readonly sourceSignedInHere: boolean;
}

const signedInHere = (chip: AccountChip, accountKey: AccountKey | undefined) =>
  chip.options.find((option) => option.accountKey === accountKey)?.signedInHere ?? false;

export function accountSwitchThreadState(
  chip: AccountChip | null,
  record: AccountSwitchRecord,
): AccountSwitchThreadState | null {
  if (chip === null) return null;
  return {
    accountKey: chip.accountKey,
    mode: chip.mode,
    destinationSignedInHere: signedInHere(chip, record.toAccountKey),
    sourceSignedInHere: signedInHere(chip, record.fromAccountKey),
  };
}

export type AccountSwitchRowKey = "why" | "context" | "firstTurn" | "saved" | "next";

export interface AccountSwitchRow {
  readonly key: AccountSwitchRowKey;
  readonly label: string;
  readonly value: string;
}

function whyValue(
  record: AccountSwitchRecord,
  labelOf: AccountLabelOf,
  formatReset: FormatSwitchTime,
  resolve: MessageResolver,
): string {
  const account = labelOf(record.fromAccountKey);
  const trigger = record.trigger;
  const resetsAt = trigger?.resetsAt ?? null;
  const time = resetsAt === null ? null : formatReset(resetsAt);
  switch (record.reason) {
    case "fiveHourLow":
    case "weeklyLow": {
      if (trigger === null) return resolve(msg`${{ account }} was running low.`);
      const left = percent(trigger.leftPercent);
      return time === null
        ? resolve(
            msg`${{ account }}'s ${select(
              { window: trigger.windowKind },
              { session: "5-hour", weekly: "weekly", monthly: "monthly", other: "usage" },
            )} window had ${{ percent: left }}% left.`,
          )
        : resolve(
            msg`${{ account }}'s ${select(
              { window: trigger.windowKind },
              { session: "5-hour", weekly: "weekly", monthly: "monthly", other: "usage" },
            )} window had ${{ percent: left }}% left. It resets at ${{ time }}.`,
          );
    }
    case "idleLow": {
      if (trigger === null) return resolve(msg`The thread was idle and ${{ account }} was low.`);
      const left = percent(trigger.leftPercent);
      return time === null
        ? resolve(
            msg`The thread was idle and ${{ account }}'s ${select(
              { window: trigger.windowKind },
              { session: "5-hour", weekly: "weekly", monthly: "monthly", other: "usage" },
            )} window had ${{ percent: left }}% left.`,
          )
        : resolve(
            msg`The thread was idle and ${{ account }}'s ${select(
              { window: trigger.windowKind },
              { session: "5-hour", weekly: "weekly", monthly: "monthly", other: "usage" },
            )} window had ${{ percent: left }}% left. It resets at ${{ time }}.`,
          );
    }
    case "forecastLow": {
      if (trigger === null) return resolve(msg`${{ account }} was on pace to run out.`);
      const left = percent(trigger.leftPercent);
      return time === null
        ? resolve(
            msg`${{ account }}'s ${select(
              { window: trigger.windowKind },
              { session: "5-hour", weekly: "weekly", monthly: "monthly", other: "usage" },
            )} window had ${{ percent: left }}% left and was running out faster than this thread's turns take.`,
          )
        : resolve(
            msg`${{ account }}'s ${select(
              { window: trigger.windowKind },
              { session: "5-hour", weekly: "weekly", monthly: "monthly", other: "usage" },
            )} window had ${{ percent: left }}% left and was running out faster than this thread's turns take. It resets at ${{ time }}.`,
          );
    }
    case "limited":
      return time === null
        ? resolve(msg`${{ account }} ran out mid-turn.`)
        : resolve(msg`${{ account }} ran out mid-turn. It resets at ${{ time }}.`);
    case "signInLost":
      return resolve(msg`${{ account }}'s sign-in ended.`);
    case "pinned":
      return resolve(msg`You pinned this thread to ${{ account: labelOf(record.toAccountKey) }}.`);
    case "returnAtReset":
      return resolve(
        msg`You chose to return to ${{ account: labelOf(record.toAccountKey) }} once it reset.`,
      );
  }
}

function contextValue(
  record: AccountSwitchRecord,
  formatTokens: FormatSwitchTokens,
  resolve: MessageResolver,
): string {
  const summary = record.method === "summaryHandoff";
  const tokens = record.contextTokens;
  if (record.compactedFromTokens !== null) {
    const from = formatTokens(record.compactedFromTokens);
    if (tokens === null) {
      return summary
        ? resolve(
            msg`Compacted first, from ${{ from }}, then moved as a summary because a native resume was not possible.`,
          )
        : resolve(msg`Compacted first, from ${{ from }}.`);
    }
    const to = formatTokens(tokens);
    return summary
      ? resolve(
          msg`Compacted first, ${{ from }} → ${{ to }}, then moved as a summary because a native resume was not possible.`,
        )
      : resolve(msg`Compacted first, ${{ from }} → ${{ to }}.`);
  }
  if (summary) {
    return tokens === null
      ? resolve(msg`Moved as a summary because a native resume was not possible.`)
      : resolve(
          msg`Moved as a summary, ${{ tokens: formatTokens(tokens) }} tokens, because a native resume was not possible.`,
        );
  }
  if (tokens === null) return resolve(msg`Moved as is.`);
  return resolve(msg`Moved as is, ${{ tokens: formatTokens(tokens) }} tokens.`);
}

function firstTurnValue(
  record: AccountSwitchRecord,
  labelOf: AccountLabelOf,
  formatTokens: FormatSwitchTokens,
  resolve: MessageResolver,
): string {
  if (record.firstTurnCacheWriteTokens !== null) {
    return resolve(
      msg`${{ tokens: formatTokens(record.firstTurnCacheWriteTokens) }} written to ${{ account: labelOf(record.toAccountKey) }}'s cache`,
    );
  }
  return record.settledAt === null
    ? resolve(msg("Not known yet"))
    : resolve(msg({ context: "a cache cost that was never reported" })`Not known`);
}

function savedValue(minutes: number, account: string, resolve: MessageResolver): string {
  if (minutes < 60) return resolve(msg`${{ minutes }} min of waiting for ${{ account }}`);
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0
    ? resolve(msg`${{ hours }} h of waiting for ${{ account }}`)
    : resolve(msg`${{ hours }} h ${{ minutes: rest }} min of waiting for ${{ account }}`);
}

function nextValue(
  record: AccountSwitchRecord,
  thread: AccountSwitchThreadState | null,
  labelOf: AccountLabelOf,
  formatReset: FormatSwitchTime,
  resolve: MessageResolver,
): string {
  const stays = resolve(
    msg`Stays on ${{ account: labelOf(record.toAccountKey) }} unless you choose.`,
  );
  if (thread === null) return stays;
  const { mode } = thread;
  if (mode._tag === "pinned") {
    return resolve(msg`Stays on ${{ account: labelOf(mode.accountKey) }} while pinned.`);
  }
  if (mode._tag === "returnAtReset") {
    return resolve(
      msg`Returns to ${{ account: labelOf(mode.accountKey) }} at ${{ time: formatReset(mode.at) }}.`,
    );
  }
  return thread.accountKey === record.toAccountKey
    ? stays
    : resolve(msg`Now on ${{ account: labelOf(thread.accountKey) }}.`);
}

export function accountSwitchRows(
  input: {
    readonly record: AccountSwitchRecord;
    readonly thread: AccountSwitchThreadState | null;
    /** A fork's inherited switch happened on another thread, so it has no next step here. */
    readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
    readonly labelOf: AccountLabelOf;
    readonly formatReset: FormatSwitchTime;
    readonly formatTokens: FormatSwitchTokens;
  },
  resolve: MessageResolver = mSource,
): ReadonlyArray<AccountSwitchRow> {
  const { record, labelOf, formatReset, formatTokens } = input;
  const rows: AccountSwitchRow[] = [
    {
      key: "why",
      label: resolve(msg({ context: "a row in the popover that explains an account switch" })`Why`),
      value: whyValue(record, labelOf, formatReset, resolve),
    },
    {
      key: "context",
      label: resolve(
        msg({ context: "a row in the popover that explains an account switch" })`Context`,
      ),
      value: contextValue(record, formatTokens, resolve),
    },
    {
      key: "firstTurn",
      label: resolve(
        msg({ context: "a row in the popover that explains an account switch" })`First turn`,
      ),
      value: firstTurnValue(record, labelOf, formatTokens, resolve),
    },
  ];
  if (record.savedMinutes !== null) {
    rows.push({
      key: "saved",
      label: resolve(
        msg({ context: "a row in the popover that explains an account switch" })`Saved`,
      ),
      value: savedValue(record.savedMinutes, labelOf(record.fromAccountKey), resolve),
    });
  }
  if (input.visibility === "local") {
    rows.push({
      key: "next",
      label: resolve(
        msg({ context: "a row in the popover that explains an account switch" })`Next`,
      ),
      value: nextValue(record, input.thread, labelOf, formatReset, resolve),
    });
  }
  return rows;
}

export interface AccountSwitchAction {
  readonly kind: "returnAtReset" | "pin";
  readonly label: string;
  readonly mode: ThreadAccountMode;
}

/**
 * Return waits for the reset that triggered the move, so it is offered only while that reset is
 * ahead, the thread still sits automatically on the account it moved to, and the account it left
 * can take the thread back: the server refuses a return to an account outside the pool.
 */
export function accountSwitchActions(
  input: {
    readonly record: AccountSwitchRecord;
    readonly thread: AccountSwitchThreadState | null;
    readonly now: DateTime.Utc;
    readonly labelOf: AccountLabelOf;
    readonly formatReset: FormatSwitchTime;
  },
  resolve: MessageResolver = mSource,
): ReadonlyArray<AccountSwitchAction> {
  const { record, thread, labelOf } = input;
  if (thread === null) return [];
  const actions: AccountSwitchAction[] = [];
  const resetsAt = record.trigger?.resetsAt ?? null;
  if (
    resetsAt !== null &&
    record.fromAccountKey &&
    DateTime.isGreaterThan(resetsAt, input.now) &&
    thread.mode._tag === "automatic" &&
    thread.accountKey === record.toAccountKey &&
    thread.sourceSignedInHere
  ) {
    actions.push({
      kind: "returnAtReset",
      label: resolve(
        msg`Return to ${{ account: labelOf(record.fromAccountKey) }} at ${{ time: input.formatReset(resetsAt) }}`,
      ),
      mode: { _tag: "returnAtReset", accountKey: record.fromAccountKey, at: resetsAt },
    });
  }
  const pinnedThere =
    thread.mode._tag === "pinned" && thread.mode.accountKey === record.toAccountKey;
  if (!pinnedThere && thread.destinationSignedInHere) {
    actions.push({
      kind: "pin",
      label: resolve(msg`Pin to ${{ account: labelOf(record.toAccountKey) }}`),
      mode: { _tag: "pinned", accountKey: record.toAccountKey },
    });
  }
  return actions;
}
