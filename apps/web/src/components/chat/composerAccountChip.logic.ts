import type {
  AccountColor,
  AccountIconName,
  AccountKey,
  ThreadAccountMode,
} from "@t3tools/contracts";
import type { ThreadAccountChipData } from "@t3tools/shared/accountSwitching";
import type * as DateTime from "effect/DateTime";
import { msg } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";

/** A radio value in the account menu: the mode it stands for. */
export type AccountMenuValue = "automatic" | "return" | `pin:${string}`;

export type FormatAccountTime = (at: DateTime.Utc) => string;

export interface AccountMenuPin {
  readonly value: AccountMenuValue;
  readonly accountKey: AccountKey;
  readonly label: string;
  readonly icon: AccountIconName;
  readonly color: AccountColor;
  /** Left in the tighter window, or when a pin on it would wait. */
  readonly detail: string | null;
  readonly disabled: boolean;
}

export interface AccountMenu {
  readonly checked: AccountMenuValue;
  readonly automaticDescription: string;
  /** Shown, and checked, only while the thread is set to return to an account at its reset. */
  readonly returnLabel: string | null;
  /** Empty when the pool holds no other account. */
  readonly pins: ReadonlyArray<AccountMenuPin>;
}

const percent = (value: number) => Math.round(value);

function labelOf(chip: ThreadAccountChipData, accountKey: AccountKey, resolve: MessageResolver) {
  return (
    chip.options.find((option) => option.accountKey === accountKey)?.label ??
    (chip.accountKey === accountKey ? chip.label : null) ??
    resolve(msg({ context: "an account with no name" })`Account`)
  );
}

const pinValue = (accountKey: AccountKey): AccountMenuValue => `pin:${accountKey}`;

function checkedValue(mode: ThreadAccountMode): AccountMenuValue {
  if (mode._tag === "automatic") return "automatic";
  return mode._tag === "pinned" ? pinValue(mode.accountKey) : "return";
}

function automaticDescription(
  chip: ThreadAccountChipData,
  isDraft: boolean,
  resolve: MessageResolver,
): string {
  if (chip.poolState === "off") return resolve(msg("Switching is off"));
  if (chip.options.length < 2) return resolve(msg("No other account in this pool"));
  const current = labelOf(chip, chip.accountKey, resolve);
  if (isDraft) return resolve(msg`Starts on ${{ account: current }}`);
  const { announcement } = chip;
  if (announcement !== null) {
    return resolve(
      msg`Moves this thread to ${{
        destination: labelOf(chip, announcement.toAccountKey, resolve),
      }} near ${{ account: labelOf(chip, announcement.fromAccountKey, resolve) }}'s limit`,
    );
  }
  return resolve(msg`On ${{ account: current }} now; stays there unless you choose`);
}

function pinDetail(
  chip: ThreadAccountChipData,
  option: ThreadAccountChipData["options"][number],
  formatTime: FormatAccountTime,
  resolve: MessageResolver,
): string | null {
  if (!option.signedInHere) return resolve(msg("Not signed in on this machine"));
  if (option.limitedUntil !== null) {
    return resolve(msg`waits for ${{ time: formatTime(option.limitedUntil) }}`);
  }
  if (chip.announcement?.fromAccountKey === option.accountKey && option.resetsAt !== null) {
    return resolve(msg`waits for ${{ time: formatTime(option.resetsAt) }} when out`);
  }
  if (option.leftPercent === null) return null;
  return resolve(msg`${{ percent: percent(option.leftPercent) }}% left`);
}

export function accountMenu(
  chip: ThreadAccountChipData,
  isDraft: boolean,
  formatTime: FormatAccountTime,
  resolve: MessageResolver = m,
): AccountMenu {
  const { mode } = chip;
  return {
    checked: checkedValue(mode),
    automaticDescription: automaticDescription(chip, isDraft, resolve),
    returnLabel:
      mode._tag === "returnAtReset"
        ? resolve(
            msg`Returns to ${{ account: labelOf(chip, mode.accountKey, resolve) }} at ${{
              time: formatTime(mode.at),
            }}`,
          )
        : null,
    pins:
      chip.options.length < 2
        ? []
        : chip.options.map((option) => ({
            value: pinValue(option.accountKey),
            accountKey: option.accountKey,
            label: resolve(msg`Pin to ${{ account: labelOf(chip, option.accountKey, resolve) }}`),
            icon: option.icon,
            color: option.color,
            detail: pinDetail(chip, option, formatTime, resolve),
            disabled: !option.signedInHere,
          })),
  };
}

/** The mode a menu choice sets, or null for the return already in place. */
export function accountModeForValue(
  chip: ThreadAccountChipData,
  value: AccountMenuValue,
): ThreadAccountMode | null {
  if (value === "automatic") return { _tag: "automatic" };
  if (value === "return") return null;
  const accountKey = value.slice("pin:".length);
  const option = chip.options.find((entry) => entry.accountKey === accountKey);
  return option ? { _tag: "pinned", accountKey: option.accountKey } : null;
}

export function accountChipName(chip: ThreadAccountChipData, resolve: MessageResolver = m): string {
  const account = labelOf(chip, chip.accountKey, resolve);
  if (chip.mode._tag !== "pinned") return resolve(msg`Account: ${{ account }}`);
  if (chip.mode.accountKey === chip.accountKey) {
    return resolve(msg`Account: ${{ account }}, pinned`);
  }
  // A pin to another account takes effect on the next turn; until then the chip shows the current one.
  const pinned = labelOf(chip, chip.mode.accountKey, resolve);
  return resolve(msg`Account: ${{ account }}, pinned to ${{ pinned }}`);
}

export interface AccountSwitchNotice {
  readonly variant: "info" | "warning";
  readonly title: string;
  readonly description: string;
  readonly actionLabel: string;
  readonly actionMode: ThreadAccountMode;
  /** A dismissal holds while this stays the same: the destination and whether the move is next. */
  readonly dismissKey: string;
}

export function accountSwitchNotice(
  chip: ThreadAccountChipData,
  resolve: MessageResolver = m,
): AccountSwitchNotice | null {
  const { announcement } = chip;
  if (announcement === null) return null;
  const from = labelOf(chip, announcement.fromAccountKey, resolve);
  const destination = labelOf(chip, announcement.toAccountKey, resolve);
  const description = !announcement.imminent
    ? resolve(
        msg`Moves to ${{ destination }} at ${{ percent: percent(announcement.moveAtLeftPercent) }}% left`,
      )
    : announcement.toLeftPercent === null
      ? resolve(msg`Next turn moves to ${{ destination }}`)
      : resolve(
          msg`Next turn moves to ${{ destination }}, which has ${{
            percent: percent(announcement.toLeftPercent),
          }}% left`,
        );
  return {
    variant: "info",
    title: resolve(
      msg`${{ account: from }} · ${{ percent: percent(announcement.fromLeftPercent) }}% left`,
    ),
    description,
    actionLabel: resolve(msg`Pin to ${{ account: from }}`),
    actionMode: { _tag: "pinned", accountKey: announcement.fromAccountKey },
    dismissKey: `${announcement.toAccountKey}:${announcement.imminent ? "next" : "near"}`,
  };
}

/** A draft pinned to an account its machine cannot run, which the server would refuse at launch. */
export function accountPinUnavailableNotice(
  chip: ThreadAccountChipData,
  isDraft: boolean,
  resolve: MessageResolver = m,
): AccountSwitchNotice | null {
  if (!isDraft || chip.mode._tag !== "pinned") return null;
  const { accountKey } = chip.mode;
  const pinned = chip.options.find((option) => option.accountKey === accountKey);
  if (pinned === undefined || pinned.signedInHere) return null;
  return {
    variant: "warning",
    title: resolve(
      msg`${{ account: labelOf(chip, accountKey, resolve) }} is not signed in on this machine`,
    ),
    description: resolve(msg("A new thread cannot start pinned to it")),
    actionLabel: resolve(msg({ context: "returns a new thread to automatic account choice" })`Use Automatic`),
    actionMode: { _tag: "automatic" },
    dismissKey: `unavailable:${accountKey}`,
  };
}
