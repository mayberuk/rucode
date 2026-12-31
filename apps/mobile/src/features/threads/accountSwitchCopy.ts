import { accountSwitchView } from "@t3tools/client-runtime/state/account-glance";
import type { AccountSwitchRecord, ThreadAccountMode } from "@t3tools/contracts/accountSwitching";
import type { AccountKey } from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AccountFleet } from "@t3tools/shared/accountRegistry";
import { formatTokens } from "@t3tools/shared/usageFormat";
import type * as DateTime from "effect/DateTime";
import { msg, select, mSource } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import { accountLabel } from "../usage/accountGlanceCopy";

export type FormatSwitchTime = (at: DateTime.Utc) => string;
export type AccountNameOf = (accountKey: AccountKey | undefined) => string;

export function accountSwitchNames(
  record: AccountSwitchRecord,
  fleet: AccountFleet,
  /** False while the thread's machine has yet to report, so a missing account may still exist. */
  fleetReported: boolean,
  resolve: MessageResolver = mSource,
): AccountNameOf {
  return (accountKey) => {
    // The switch view is what numbers default account names, so ask it about this account.
    const { from } = accountSwitchView({
      record: { ...record, fromAccountKey: accountKey },
      fleet,
      mode: undefined,
      currentAccountKey: null,
      now: record.at,
    });
    if (from.defaultLabel !== null) {
      return accountLabel({ label: from.label, defaultLabel: from.defaultLabel }, resolve);
    }
    return fleetReported
      ? resolve(msg`Removed account`)
      : resolve(msg({ context: "an account whose name has not loaded" })`Account`);
  };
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
  resolve: MessageResolver = mSource,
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
  resolve: MessageResolver = mSource,
): {
  readonly rows: ReadonlyArray<AccountSwitchRow>;
  readonly actions: ReadonlyArray<AccountSwitchAction>;
} {
  const { record, fleet, thread, formatAt } = input;
  const nameOf = accountSwitchNames(record, fleet, input.fleetReported, resolve);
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
