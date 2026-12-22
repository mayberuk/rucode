import type { ThreadAccountMode } from "@t3tools/contracts";
import type { ThreadAccountChipData } from "@t3tools/shared/accountSwitching";
import { useNavigate } from "@tanstack/react-router";
import * as DateTime from "effect/DateTime";
import { T, useMessages } from "gt-react";
import { ChartColumnIcon, ChevronsUpDownIcon, PinIcon } from "lucide-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { usePrimarySettings } from "../../hooks/useSettings";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { AccountSwatch } from "../settings/AccountAppearancePicker";
import {
  Menu,
  MenuItem,
  MenuItemDetail,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuRadioItemIndicator,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import {
  accountChipName,
  accountMenu,
  accountModeForValue,
  type AccountMenuValue,
} from "./composerAccountChip.logic";
import { ComposerControl, type ComposerControlSize } from "./ComposerControl";
import { useComposerMenuProps } from "./composerEventScope";
import { useComposerMenuState } from "./useComposerMenuState";

export interface ComposerAccount {
  readonly chip: ThreadAccountChipData;
  /** A new-thread draft, which starts on the account the pool picks. */
  readonly isDraft: boolean;
  readonly onModeChange: (mode: ThreadAccountMode) => void;
}

// The Usage route's typed search has no `lanes` until it parses it, so this navigates by href.
const poolStatusHref = (poolKey: string) =>
  `/usage?${new URLSearchParams({ view: "accounts", lanes: poolKey })}`;

/** The account menu's items, in the chip's own menu or the composer's overflow menu. */
export function ComposerAccountMenuItems({ account }: { readonly account: ComposerAccount }) {
  const { chip, isDraft, onModeChange } = account;
  const messages = useMessages();
  const navigate = useNavigate();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const nowMs = Date.parse(`${useNowMinute()}:00.000Z`);
  const menu = accountMenu(
    chip,
    isDraft,
    (at) =>
      formatUpcomingTimestamp(DateTime.formatIso(at), timestampFormat, nowMs, undefined, messages),
    messages,
  );
  const choose = (value: AccountMenuValue) => {
    if (value === menu.checked) return;
    const mode = accountModeForValue(chip, value);
    if (mode !== null) onModeChange(mode);
  };
  return (
    <>
      <MenuRadioGroup
        value={menu.checked}
        onValueChange={(value) => choose(value as AccountMenuValue)}
      >
        <MenuRadioItem value="automatic" className="w-72 max-w-full items-start">
          <span className="flex min-w-0 items-start gap-2">
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="font-medium">
                <T context="account mode that lets the pool move the thread">Automatic</T>
              </span>
              <span className="text-muted-foreground text-xs">{menu.automaticDescription}</span>
            </span>
            <MenuRadioItemIndicator className="mt-0.5" />
          </span>
        </MenuRadioItem>
        {menu.returnLabel === null ? null : (
          <MenuRadioItem value="return">
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-medium">{menu.returnLabel}</span>
              <MenuRadioItemIndicator />
            </span>
          </MenuRadioItem>
        )}
        {menu.pins.map((pin) => (
          <MenuRadioItem key={pin.value} value={pin.value} disabled={pin.disabled}>
            <span className="flex min-w-0 items-center gap-2">
              <AccountSwatch icon={pin.icon} color={pin.color} />
              <span className="min-w-0 truncate font-medium">{pin.label}</span>
              {pin.detail === null ? null : <MenuItemDetail>{pin.detail}</MenuItemDetail>}
              <MenuRadioItemIndicator className={pin.detail === null ? "ms-auto" : undefined} />
            </span>
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
      <MenuSeparator />
      <MenuItem onClick={() => void navigate({ href: poolStatusHref(chip.poolKey) })}>
        <ChartColumnIcon />
        <T context="opens the usage page's view of the thread's account pool">Pool status</T>
      </MenuItem>
    </>
  );
}

/** The thread's account beside the model picker; it opens Automatic, the pins and Pool status. */
export function ComposerAccountChip({
  account,
  size = "sm",
  hidden = false,
}: {
  readonly account: ComposerAccount;
  readonly size?: ComposerControlSize;
  /** Close the portaled popup when the chip hides. */
  readonly hidden?: boolean;
}) {
  const messages = useMessages();
  const composerFloatingLayerProps = useComposerMenuProps();
  const [open, setOpen] = useComposerMenuState(hidden);
  const { chip } = account;
  return (
    <Menu open={open} onOpenChange={setOpen}>
      <MenuTrigger
        render={
          <ComposerControl
            size={size}
            data-composer-account-chip=""
            aria-label={accountChipName(chip, messages)}
            // The swatch carries the account's colour; the control would otherwise mute its icon.
            className="ps-1.5 [&_[data-composer-account-swatch]_svg]:text-current!"
          />
        }
      >
        <span data-composer-account-swatch="" className="contents">
          <AccountSwatch icon={chip.icon} color={chip.color} />
        </span>
        <span data-composer-control-label className="max-w-28 truncate">
          {chip.label}
        </span>
        {chip.mode._tag === "pinned" ? <PinIcon aria-hidden className="size-3" /> : null}
        <ChevronsUpDownIcon aria-hidden data-composer-control-chevron className="size-3.5" />
      </MenuTrigger>
      <MenuPopup align="start" {...composerFloatingLayerProps}>
        <ComposerAccountMenuItems account={account} />
      </MenuPopup>
    </Menu>
  );
}
