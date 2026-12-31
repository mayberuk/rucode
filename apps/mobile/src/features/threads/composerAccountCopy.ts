import { accountSwitchView } from "@t3tools/client-runtime/state/account-glance";
import type { AccountSwitchRecord, ThreadAccountMode } from "@t3tools/contracts/accountSwitching";
import { AccountPoolKey, type AccountKey } from "@t3tools/contracts/accounts";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AccountFleet } from "@t3tools/shared/accountRegistry";
import type { ThreadAccountChipData } from "@t3tools/shared/accountSwitching";
import * as DateTime from "effect/DateTime";
import { msg, mSource } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import { accountLabel } from "../usage/accountGlanceCopy";

export type FormatAccountTime = (at: DateTime.Utc) => string;
export type AccountNameOf = (accountKey: AccountKey) => string;

// Only the accounts of a switch record feed its default names; the rest is never read.
const nameProbe = (accountKey: AccountKey): AccountSwitchRecord => ({
  switchId: "account-chip",
  threadId: ThreadId.make("account-chip"),
  environmentId: EnvironmentId.make("account-chip"),
  runId: null,
  threadTitle: null,
  provider: "codex",
  poolKey: AccountPoolKey.make("account-chip"),
  fromAccountKey: accountKey,
  toAccountKey: accountKey,
  fromInstanceId: ProviderInstanceId.make("account-chip"),
  toInstanceId: ProviderInstanceId.make("account-chip"),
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

/** An account's own label, or its numbered default name ("Personal 2"). */
export function chipAccountNames(
  fleet: AccountFleet,
  resolve: MessageResolver = mSource,
): AccountNameOf {
  return (accountKey) => {
    // The switch view is what numbers default account names, so ask it about this account.
    const record = nameProbe(accountKey);
    const { from } = accountSwitchView({
      record,
      fleet,
      mode: undefined,
      currentAccountKey: null,
      now: record.at,
    });
    if (from.defaultLabel !== null) {
      return accountLabel({ label: from.label, defaultLabel: from.defaultLabel }, resolve);
    }
    return resolve(msg({ context: "an account whose name has not loaded" })`Account`);
  };
}

export function accountChipName(
  chip: ThreadAccountChipData,
  nameOf: AccountNameOf,
  resolve: MessageResolver = mSource,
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
  readonly automaticSubtitle: string;
  /** Present, and checked, only while the thread returns to an account at its reset. */
  readonly returnTitle: string | null;
  /** Empty when the pool holds no other account. */
  readonly pins: ReadonlyArray<AccountMenuPin>;
}

function automaticSubtitle(
  chip: ThreadAccountChipData,
  nameOf: AccountNameOf,
  formatAt: FormatAccountTime,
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
  formatAt: FormatAccountTime,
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
  formatAt: FormatAccountTime,
  resolve: MessageResolver = mSource,
): AccountMenu {
  const { mode } = chip;
  return {
    checked:
      mode._tag === "automatic"
        ? AUTOMATIC_ITEM
        : mode._tag === "pinned"
          ? pinItem(mode.accountKey)
          : RETURN_ITEM,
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
  resolve: MessageResolver = mSource,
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
