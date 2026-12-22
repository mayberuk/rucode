import type {
  AccountColor,
  AccountIconName,
  AccountKey,
  ThreadAccountMode,
} from "@t3tools/contracts";
import {
  threadAccountChipData,
  type ThreadAccountChipData,
} from "@t3tools/shared/accountSwitching";
import type * as DateTime from "effect/DateTime";
import { msg } from "gt-react";

import type { DraftAccountMode } from "../../composerDraftStore";
import { m, type MessageResolver } from "../../i18n/messages";

/** The usage window the pin rows and the banner's destination both report, so their figures agree. */
export type AccountLeftWindow = "session" | "weekly";

/** The chip data with every option's `leftPercent` read from one named window. */
export interface AccountChip extends ThreadAccountChipData {
  readonly leftWindow: AccountLeftWindow;
}

/**
 * The window a move is announced on, or the five-hour one while none is. Options are read again
 * from that window alone because the shared chip data reports each account's tighter window, which
 * differs between accounts and from the window that triggers a move.
 */
export function accountChipView(
  input: Parameters<typeof threadAccountChipData>[0],
): AccountChip | null {
  const chip = threadAccountChipData(input);
  if (chip === null) return null;
  const leftWindow: AccountLeftWindow =
    chip.announcement?.windowKind === "weekly" ? "weekly" : "session";
  const inWindow = threadAccountChipData({
    ...input,
    readings: input.readings.map((reading) => ({
      ...reading,
      windows: reading.windows.filter((window) => window.kind === leftWindow),
    })),
  });
  return {
    ...chip,
    leftWindow,
    options: chip.options.map((option) => ({
      ...option,
      leftPercent:
        inWindow?.options.find((entry) => entry.accountKey === option.accountKey)?.leftPercent ??
        null,
    })),
  };
}

/** A radio value in the account menu: the mode it stands for. */
export type AccountMenuValue = "automatic" | "return" | `pin:${string}`;

export type FormatAccountTime = (at: DateTime.Utc) => string;

export interface AccountMenuPin {
  readonly value: AccountMenuValue;
  readonly accountKey: AccountKey;
  readonly label: string;
  readonly icon: AccountIconName;
  readonly color: AccountColor;
  /** Left in the chip's window, or when a pin on it would wait. */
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

function labelOf(chip: AccountChip, accountKey: AccountKey, resolve: MessageResolver) {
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
  chip: AccountChip,
  isDraft: boolean,
  formatTime: FormatAccountTime,
  resolve: MessageResolver,
): string {
  if (chip.poolState === "off") return resolve(msg("Switching is off"));
  if (chip.options.length < 2) return resolve(msg("No other account in this pool"));
  const current = labelOf(chip, chip.accountKey, resolve);
  if (isDraft) return resolve(msg`Starts on ${{ account: current }}`);
  const limitedUntil = chip.options.find((option) => option.current)?.limitedUntil ?? null;
  if (limitedUntil !== null) {
    return resolve(
      msg`${{ account: current }} is out until ${{ time: formatTime(limitedUntil) }}; moves this thread to another account`,
    );
  }
  const others = chip.options.filter((option) => option.accountKey !== chip.accountKey);
  const destination =
    chip.announcement?.toAccountKey ?? (others.length === 1 ? others[0]!.accountKey : null);
  return destination === null
    ? resolve(msg`Moves this thread to another account near ${{ account: current }}'s limit`)
    : resolve(
        msg`Moves this thread to ${{ destination: labelOf(chip, destination, resolve) }} near ${{ account: current }}'s limit`,
      );
}

const leftIn = (chip: AccountChip, value: number, resolve: MessageResolver) =>
  chip.leftWindow === "weekly"
    ? resolve(msg`${{ percent: percent(value) }}% left this week`)
    : resolve(msg`${{ percent: percent(value) }}% left in 5 h`);

function pinDetail(
  chip: AccountChip,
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
  return leftIn(chip, option.leftPercent, resolve);
}

export function accountMenu(
  chip: AccountChip,
  isDraft: boolean,
  formatTime: FormatAccountTime,
  resolve: MessageResolver = m,
): AccountMenu {
  const { mode } = chip;
  return {
    checked: checkedValue(mode),
    automaticDescription: automaticDescription(chip, isDraft, formatTime, resolve),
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
  chip: AccountChip,
  value: AccountMenuValue,
): ThreadAccountMode | null {
  if (value === "automatic") return { _tag: "automatic" };
  if (value === "return") return null;
  const accountKey = value.slice("pin:".length);
  const option = chip.options.find((entry) => entry.accountKey === accountKey);
  return option ? { _tag: "pinned", accountKey: option.accountKey } : null;
}

export function accountChipName(chip: AccountChip, resolve: MessageResolver = m): string {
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
  chip: AccountChip,
  resolve: MessageResolver = m,
): AccountSwitchNotice | null {
  const { announcement } = chip;
  if (announcement === null) return null;
  const from = labelOf(chip, announcement.fromAccountKey, resolve);
  const destination = labelOf(chip, announcement.toAccountKey, resolve);
  const destinationLeft =
    chip.options.find((option) => option.accountKey === announcement.toAccountKey)?.leftPercent ??
    null;
  const description = !announcement.imminent
    ? resolve(
        msg`Moves to ${{ destination }} at ${{ percent: percent(announcement.moveAtLeftPercent) }}% left`,
      )
    : destinationLeft === null
      ? resolve(msg`Next turn moves to ${{ destination }}`)
      : chip.leftWindow === "weekly"
        ? resolve(
            msg`Next turn moves to ${{ destination }}, which has ${{ percent: percent(destinationLeft) }}% left this week`,
          )
        : resolve(
            msg`Next turn moves to ${{ destination }}, which has ${{ percent: percent(destinationLeft) }}% left in 5 h`,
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
  chip: AccountChip,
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
    actionLabel: resolve(
      msg({ context: "returns a new thread to automatic account choice" })`Use Automatic`,
    ),
    actionMode: { _tag: "automatic" },
    dismissKey: `unavailable:${accountKey}`,
  };
}

/** A draft pinned while its machine's accounts could not be read: the pin goes unchecked. */
export function accountPinUnverifiedNotice(
  storedMode: DraftAccountMode | undefined,
  resolve: MessageResolver = m,
): AccountSwitchNotice | null {
  if (storedMode === undefined) return null;
  return {
    variant: "warning",
    title: resolve(msg("This machine's accounts could not be read")),
    description: resolve(msg("A new thread still starts on the account you pinned")),
    actionLabel: resolve(
      msg({ context: "returns a new thread to automatic account choice" })`Use Automatic`,
    ),
    actionMode: { _tag: "automatic" },
    dismissKey: `unverified:${storedMode.accountKey}`,
  };
}
