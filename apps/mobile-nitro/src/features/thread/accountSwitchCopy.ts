import { accountSwitchView } from "@t3tools/client-runtime/state/account-glance";
import type { AccountSwitchRecord, ThreadAccountMode } from "@t3tools/contracts/accountSwitching";
import { AccountPoolKey, type AccountKey } from "@t3tools/contracts/accounts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AccountFleet } from "@t3tools/shared/accountRegistry";
import type { ThreadAccountChipData } from "@t3tools/shared/accountSwitching";
import { formatTokens } from "@t3tools/shared/usageFormat";
import * as DateTime from "effect/DateTime";
import { msg, select } from "gt-i18n";

import { m, type MessageResolver } from "../../i18n/messages.ts";
import { accountLabel } from "../usage/accountGlanceCopy.ts";

export type FormatSwitchTime = (at: DateTime.Utc) => string;
export type AccountNameOf = (accountKey: AccountKey | undefined) => string;

// Only the accounts of a switch record feed its default names; the rest is never read.
const nameProbe = (accountKey: AccountKey): AccountSwitchRecord => ({
  switchId: "account-name",
  threadId: ThreadId.make("account-name"),
  environmentId: EnvironmentId.make("account-name"),
  runId: null,
  threadTitle: null,
  provider: "codex",
  poolKey: AccountPoolKey.make("account-name"),
  fromAccountKey: accountKey,
  toAccountKey: accountKey,
  fromInstanceId: ProviderInstanceId.make("account-name"),
  toInstanceId: ProviderInstanceId.make("account-name"),
  at: DateTime.makeUnsafe(0),
  reason: "pinned",
  trigger: null,
  method: "nativeResume",
  contextTokens: null,
  compactedFromTokens: null,
  savedMinutes: null,
  firstTurnCacheWriteTokens: null,
  settledAt: null,
});

function registeredName(
  fleet: AccountFleet,
  accountKey: AccountKey | undefined,
  resolve: MessageResolver,
): string | null {
  if (!accountKey) return null;
  // The switch view is what numbers default account names, so ask it about this account.
  const record = nameProbe(accountKey);
  const { from } = accountSwitchView({
    record,
    fleet,
    mode: undefined,
    currentAccountKey: null,
    now: record.at,
  });
  return from.defaultLabel === null
    ? null
    : accountLabel({ label: from.label, defaultLabel: from.defaultLabel }, resolve);
}

const unloadedName = (resolve: MessageResolver) =>
  resolve(msg({ context: "an account whose name has not loaded" })`Account`);

/** Names in a switch record; an account gone from a fleet that has reported reads as removed. */
export function accountSwitchNames(
  fleet: AccountFleet,
  /** False while the thread's machine has yet to report, so a missing account may still exist. */
  fleetReported: boolean,
  resolve: MessageResolver = m,
): AccountNameOf {
  return (accountKey) =>
    registeredName(fleet, accountKey, resolve) ??
    (fleetReported ? resolve(msg`Removed account`) : unloadedName(resolve));
}

/** An account's own label, or its numbered default name ("Personal 2"). */
export function chipAccountNames(fleet: AccountFleet, resolve: MessageResolver = m): AccountNameOf {
  return (accountKey) => registeredName(fleet, accountKey, resolve) ?? unloadedName(resolve);
}

function reasonDetail(
  record: AccountSwitchRecord,
  nameOf: AccountNameOf,
  resolve: MessageResolver,
): string | null {
  const from = nameOf(record.fromAccountKey);
  switch (record.reason) {
    case "fiveHourLow":
    case "weeklyLow":
    case "idleLow":
    case "forecastLow":
      return record.trigger === null
        ? null
        : resolve(
            msg`${{ account: from }} had ${{ percent: Math.round(record.trigger.leftPercent) }}% left`,
          );
    case "limited":
      return resolve(msg`${{ account: from }} ran out mid-turn`);
    case "signInLost":
      return resolve(msg`${{ account: from }}'s sign-in ended`);
    case "pinned":
      return resolve(msg({ context: "why a thread moved to another account" })`pinned`);
    case "returnAtReset":
      return resolve(msg`${{ account: nameOf(record.toAccountKey) }} reset`);
  }
}

export function accountSwitchDivider(
  record: AccountSwitchRecord,
  nameOf: AccountNameOf,
  formatAt: FormatSwitchTime,
  resolve: MessageResolver = m,
): { readonly label: string; readonly accessibilityLabel: string } {
  const from = nameOf(record.fromAccountKey);
  const to = nameOf(record.toAccountKey);
  const time = formatAt(record.at);
  const returned = record.reason === "returnAtReset";
  const move = returned
    ? resolve(msg`Back on ${{ account: to }}`)
    : resolve(msg`Moved from ${{ from }} to ${{ to }}`);
  const detail = reasonDetail(record, nameOf, resolve);
  return {
    label: detail === null ? move : `${move} · ${detail}`,
    accessibilityLabel: returned
      ? resolve(msg`Back on ${{ account: to }} at ${{ time }}. Why this thread moved`)
      : resolve(msg`Moved from ${{ from }} to ${{ to }} at ${{ time }}. Why this thread moved`),
  };
}

function whyValue(
  record: AccountSwitchRecord,
  nameOf: AccountNameOf,
  formatAt: FormatSwitchTime,
  resolve: MessageResolver,
): string {
  const account = nameOf(record.fromAccountKey);
  const trigger = record.trigger;
  const resetsAt = trigger?.resetsAt ?? null;
  const time = resetsAt === null ? null : formatAt(resetsAt);
  switch (record.reason) {
    case "fiveHourLow":
    case "weeklyLow": {
      if (trigger === null) return resolve(msg`${{ account }} was running low.`);
      const left = Math.round(trigger.leftPercent);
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
      const left = Math.round(trigger.leftPercent);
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
    case "forecastLow":
      return time === null
        ? resolve(msg`${{ account }} was on pace to run out.`)
        : resolve(msg`${{ account }} was on pace to run out before its reset at ${{ time }}.`);
    case "limited":
      return time === null
        ? resolve(msg`${{ account }} ran out mid-turn.`)
        : resolve(msg`${{ account }} ran out mid-turn. It resets at ${{ time }}.`);
    case "signInLost":
      return resolve(msg`${{ account }}'s sign-in ended.`);
    case "pinned":
      return resolve(msg`You pinned this thread to ${{ account: nameOf(record.toAccountKey) }}.`);
    case "returnAtReset":
      return resolve(
        msg`You chose to return to ${{ account: nameOf(record.toAccountKey) }} once it reset.`,
      );
  }
}

function contextValue(
  record: AccountSwitchRecord,
  tokenText: (tokens: number) => string,
  resolve: MessageResolver,
): string {
  const summary = record.method === "summaryHandoff";
  const tokens = record.contextTokens;
  if (record.compactedFromTokens !== null) {
    const from = tokenText(record.compactedFromTokens);
    if (tokens === null) {
      return summary
        ? resolve(
            msg`Compacted first, from ${{ from }}, then moved as a summary because a native resume was not possible.`,
          )
        : resolve(msg`Compacted first, from ${{ from }}.`);
    }
    const to = tokenText(tokens);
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
          msg`Moved as a summary, ${{ tokens: tokenText(tokens) }} tokens, because a native resume was not possible.`,
        );
  }
  return tokens === null
    ? resolve(msg`Moved as is.`)
    : resolve(msg`Moved as is, ${{ tokens: tokenText(tokens) }} tokens.`);
}

function firstTurnValue(
  record: AccountSwitchRecord,
  nameOf: AccountNameOf,
  tokenText: (tokens: number) => string,
  resolve: MessageResolver,
): string {
  if (record.firstTurnCacheWriteTokens !== null) {
    return resolve(
      msg`${{ tokens: tokenText(record.firstTurnCacheWriteTokens) }} written to ${{ account: nameOf(record.toAccountKey) }}'s cache`,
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

/** The thread on screen, when it is the one that moved. */
export interface AccountSwitchThread {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly accountMode: ThreadAccountMode | undefined;
}

function nextValue(
  record: AccountSwitchRecord,
  mode: ThreadAccountMode | undefined,
  currentAccountKey: AccountKey | null,
  nameOf: AccountNameOf,
  formatAt: FormatSwitchTime,
  resolve: MessageResolver,
): string {
  if (mode?._tag === "pinned") {
    return resolve(msg`Stays on ${{ account: nameOf(mode.accountKey) }} while pinned.`);
  }
  if (mode?._tag === "returnAtReset") {
    return resolve(
      msg`Returns to ${{ account: nameOf(mode.accountKey) }} at ${{ time: formatAt(mode.at) }}.`,
    );
  }
  return currentAccountKey === null || currentAccountKey === record.toAccountKey
    ? resolve(msg`Stays on ${{ account: nameOf(record.toAccountKey) }} unless you choose.`)
    : resolve(msg`Now on ${{ account: nameOf(currentAccountKey) }}.`);
}

export interface AccountSwitchRow {
  readonly key: "why" | "context" | "firstTurn" | "saved" | "next";
  readonly label: string;
  readonly value: string;
}

export interface AccountSwitchAction {
  readonly kind: "returnAtReset" | "pin";
  readonly label: string;
  readonly mode: ThreadAccountMode;
}

export function accountSwitchDetails(
  input: {
    readonly record: AccountSwitchRecord;
    readonly fleet: AccountFleet;
    readonly fleetReported: boolean;
    /** Null for a switch inherited from another thread: history, with no next step. */
    readonly thread: AccountSwitchThread | null;
    readonly now: DateTime.Utc;
    readonly formatAt: FormatSwitchTime;
    readonly locale: string | undefined;
  },
  resolve: MessageResolver = m,
): {
  readonly rows: ReadonlyArray<AccountSwitchRow>;
  readonly actions: ReadonlyArray<AccountSwitchAction>;
} {
  const { record, fleet, thread, formatAt } = input;
  const nameOf = accountSwitchNames(fleet, input.fleetReported, resolve);
  const tokenText = (tokens: number) => formatTokens(tokens, input.locale).replace("K", "k");
  const rows: AccountSwitchRow[] = [
    {
      key: "why",
      label: resolve(msg({ context: "a row in the popover that explains an account switch" })`Why`),
      value: whyValue(record, nameOf, formatAt, resolve),
    },
    {
      key: "context",
      label: resolve(
        msg({ context: "a row in the popover that explains an account switch" })`Context`,
      ),
      value: contextValue(record, tokenText, resolve),
    },
    {
      key: "firstTurn",
      label: resolve(
        msg({ context: "a row in the popover that explains an account switch" })`First turn`,
      ),
      value: firstTurnValue(record, nameOf, tokenText, resolve),
    },
  ];
  if (record.savedMinutes !== null) {
    rows.push({
      key: "saved",
      label: resolve(
        msg({ context: "a row in the popover that explains an account switch" })`Saved`,
      ),
      value: savedValue(record.savedMinutes, nameOf(record.fromAccountKey), resolve),
    });
  }
  if (thread === null) return { rows, actions: [] };

  const signedInHere = (accountKey: AccountKey) =>
    fleet.accounts
      .find((account) => account.key === accountKey)
      ?.signIns.filter((signIn) => signIn.environmentId === thread.environmentId) ?? [];
  const currentAccountKey =
    fleet.accounts.find((account) =>
      signedInHere(account.key).some((signIn) => signIn.instanceId === thread.instanceId),
    )?.key ?? null;
  rows.push({
    key: "next",
    label: resolve(msg({ context: "a row in the popover that explains an account switch" })`Next`),
    value: nextValue(record, thread.accountMode, currentAccountKey, nameOf, formatAt, resolve),
  });

  const view = accountSwitchView({
    record,
    fleet,
    mode: thread.accountMode,
    currentAccountKey,
    now: input.now,
  });
  // The server refuses a move to an account this machine cannot run.
  const canRun = (accountKey: AccountKey) =>
    signedInHere(accountKey).some((signIn) => signIn.eligibleForAutomatic);
  const actions: AccountSwitchAction[] = [];
  const back = view.returnAction;
  if (back !== null && canRun(back.accountKey)) {
    actions.push({
      kind: "returnAtReset",
      label: resolve(
        msg`Return to ${{ account: nameOf(back.accountKey) }} at ${{ time: formatAt(back.at) }}`,
      ),
      mode: { _tag: "returnAtReset", accountKey: back.accountKey, at: back.at },
    });
  }
  const pin = view.pinAction;
  if (pin !== null && canRun(pin.accountKey)) {
    actions.push({
      kind: "pin",
      label: resolve(msg`Pin to ${{ account: nameOf(pin.accountKey) }}`),
      mode: { _tag: "pinned", accountKey: pin.accountKey },
    });
  }
  return { rows, actions };
}

export function accountChipName(
  chip: ThreadAccountChipData,
  nameOf: AccountNameOf,
  resolve: MessageResolver = m,
): string {
  const account = nameOf(chip.accountKey);
  if (chip.mode._tag !== "pinned") return resolve(msg`Account: ${{ account }}`);
  if (chip.mode.accountKey === chip.accountKey) {
    return resolve(msg`Account: ${{ account }}, pinned`);
  }
  // A pin to another account takes effect on the next turn; until then the chip shows the current one.
  return resolve(
    msg`Account: ${{ account }}, pinned to ${{ pinned: nameOf(chip.mode.accountKey) }}`,
  );
}

export const AUTOMATIC_ITEM = "automatic";
export const RETURN_ITEM = "return";
export const POOL_STATUS_ITEM = "pool-status";
const PIN_PREFIX = "pin:";

export interface AccountMenuPin {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string | null;
  readonly disabled: boolean;
}

export interface AccountMenu {
  /** The item standing for the mode the server last confirmed. */
  readonly checked: string;
  readonly automaticTitle: string;
  readonly automaticSubtitle: string;
  /** Present, and checked, only while the thread returns to an account at its reset. */
  readonly returnTitle: string | null;
  /** Empty when the pool holds no other account. */
  readonly pins: ReadonlyArray<AccountMenuPin>;
  readonly poolStatusTitle: string;
}

function automaticSubtitle(
  chip: ThreadAccountChipData,
  nameOf: AccountNameOf,
  formatAt: FormatSwitchTime,
  resolve: MessageResolver,
): string {
  if (chip.poolState === "providerNotSwitchable") {
    return resolve(msg("Automatic switching is not available for Claude accounts yet"));
  }
  if (chip.poolState === "oneAccount") return resolve(msg("No other account in this pool"));
  if (chip.poolState === "off") return resolve(msg("Switching is off"));
  const current = nameOf(chip.accountKey);
  const limitedUntil = chip.options.find((option) => option.current)?.limitedUntil ?? null;
  const usable = chip.options.filter(
    (option) => !option.current && option.signedInHere && option.limitedUntil === null,
  );
  if (usable.length === 0) {
    return resolve(msg`On ${{ account: current }} now; stays there unless you choose`);
  }
  if (limitedUntil !== null) {
    return resolve(
      msg`${{ account: current }} is out until ${{ time: formatAt(limitedUntil) }}; moves this thread to another account`,
    );
  }
  const destination =
    chip.announcement?.toAccountKey ?? (usable.length === 1 ? usable[0]!.accountKey : null);
  return destination === null
    ? resolve(msg`Moves this thread to another account near ${{ account: current }}'s limit`)
    : resolve(
        msg`Moves this thread to ${{ destination: nameOf(destination) }} near ${{ account: current }}'s limit`,
      );
}

function pinSubtitle(
  chip: ThreadAccountChipData,
  option: ThreadAccountChipData["options"][number],
  formatAt: FormatSwitchTime,
  resolve: MessageResolver,
): string | null {
  if (!option.signedInHere) return resolve(msg("Not signed in on this machine"));
  if (option.limitedUntil !== null) {
    return resolve(msg`Waits for ${{ time: formatAt(option.limitedUntil) }}`);
  }
  if (chip.announcement?.fromAccountKey === option.accountKey && option.resetsAt !== null) {
    return resolve(msg`Waits for ${{ time: formatAt(option.resetsAt) }} when out`);
  }
  if (option.leftPercent === null) return null;
  return resolve(msg`${{ percent: Math.round(option.leftPercent) }}% left`);
}

const pinItem = (accountKey: AccountKey) => `${PIN_PREFIX}${accountKey}`;

export function accountChipMenu(
  chip: ThreadAccountChipData,
  nameOf: AccountNameOf,
  formatAt: FormatSwitchTime,
  resolve: MessageResolver = m,
): AccountMenu {
  const { mode } = chip;
  return {
    checked:
      mode._tag === "automatic"
        ? AUTOMATIC_ITEM
        : mode._tag === "pinned"
          ? pinItem(mode.accountKey)
          : RETURN_ITEM,
    automaticTitle: resolve(
      msg({ context: "account mode that lets the pool move the thread" })`Automatic`,
    ),
    automaticSubtitle: automaticSubtitle(chip, nameOf, formatAt, resolve),
    returnTitle:
      mode._tag === "returnAtReset"
        ? resolve(
            msg`Returns to ${{ account: nameOf(mode.accountKey) }} at ${{ time: formatAt(mode.at) }}`,
          )
        : null,
    pins:
      chip.options.length < 2
        ? []
        : chip.options.map((option) => ({
            id: pinItem(option.accountKey),
            title: resolve(msg`Pin to ${{ account: nameOf(option.accountKey) }}`),
            subtitle: pinSubtitle(chip, option, formatAt, resolve),
            disabled: !option.signedInHere,
          })),
    poolStatusTitle: resolve(
      msg({ context: "opens the usage page's view of the thread's account pool" })`Pool status`,
    ),
  };
}

/** The mode a menu item sets; null for the item already checked or one that sets no mode. */
export function accountModeForItem(
  chip: ThreadAccountChipData,
  menu: AccountMenu,
  item: string,
): ThreadAccountMode | null {
  if (item === menu.checked) return null;
  if (item === AUTOMATIC_ITEM) return { _tag: "automatic" };
  if (!item.startsWith(PIN_PREFIX)) return null;
  const option = chip.options.find((entry) => pinItem(entry.accountKey) === item);
  return option === undefined || !option.signedInHere
    ? null
    : { _tag: "pinned", accountKey: option.accountKey };
}

export interface AccountSwitchBannerCopy {
  readonly title: string;
  readonly text: string;
  readonly actionLabel: string;
  readonly actionMode: ThreadAccountMode;
}

export function accountSwitchBanner(
  chip: ThreadAccountChipData,
  nameOf: AccountNameOf,
  resolve: MessageResolver = m,
): AccountSwitchBannerCopy | null {
  const { announcement } = chip;
  if (announcement === null) return null;
  const from = nameOf(announcement.fromAccountKey);
  const destination = nameOf(announcement.toAccountKey);
  const destinationLeft = announcement.toLeftPercent;
  return {
    title: resolve(
      msg`${{ account: from }} · ${{ percent: Math.round(announcement.fromLeftPercent) }}% left`,
    ),
    text: !announcement.imminent
      ? resolve(
          msg`Moves to ${{ destination }} at ${{ percent: Math.round(announcement.moveAtLeftPercent) }}% left`,
        )
      : destinationLeft === null
        ? resolve(msg`Next turn moves to ${{ destination }}`)
        : resolve(
            msg`Next turn moves to ${{ destination }}, which has ${{ percent: Math.round(destinationLeft) }}% left`,
          ),
    actionLabel: resolve(msg`Pin to ${{ account: from }}`),
    actionMode: { _tag: "pinned", accountKey: announcement.fromAccountKey },
  };
}
