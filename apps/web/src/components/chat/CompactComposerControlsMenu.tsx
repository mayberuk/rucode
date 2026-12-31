import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { accountPoolCopy } from "../../state/accountPoolCopy";
import { T, useGT, useMessages } from "gt-react";
import { memo, useRef } from "react";
import { EllipsisIcon } from "lucide-react";
import {
  Menu,
  MenuItem,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ComposerAccountMenu, type ComposerAccount } from "./ComposerAccountMenu";
import {
  ComposerAccountMenuItems,
  type ComposerAccount as LegacyAccount,
} from "./ComposerAccountChip";
import { ComposerControl, ComposerControlIcon } from "./ComposerControl";
import { focusRequestedPermission, useComposerMenuProps } from "./composerEventScope";
import { useComposerMenuState } from "./useComposerMenuState";
import { ComposerPermissionsSection, type RuntimeModeOption } from "./ComposerFooterControls";

export const CompactComposerControlsMenu = memo(function CompactComposerControlsMenu(props: {
  runtimeMode: RuntimeMode;
  runtimeModeOptions: ReadonlyArray<RuntimeModeOption>;
  showPermissions: boolean;
  /** Set while the account chip is in the overflow. */
  account?: ComposerAccount | LegacyAccount | null;
  size?: "sm" | "xs";
  /** Close the portaled popup when its trigger hides. */
  hidden?: boolean;
  onRuntimeModeChange: (mode: RuntimeMode) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const composerFloatingLayerProps = useComposerMenuProps();
  const size = props.size ?? "sm";
  const [open, setOpen] = useComposerMenuState(props.hidden);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const account = props.account ?? null;
  const [accountOpen, setAccountOpen] = useComposerMenuState(props.hidden || !account);
  const pooled = account && "menu" in account ? account : null;

  return (
    <>
      <Menu
        open={open}
        onOpenChange={setOpen}
        onOpenChangeComplete={(isOpen) => focusRequestedPermission(isOpen, triggerRef.current)}
      >
        <MenuTrigger
          render={
            <ComposerControl
              ref={triggerRef}
              size={size}
              className="shrink-0"
              aria-label={gt`More composer controls`}
              data-composer-shortcut={props.showPermissions ? "composer.mode" : undefined}
            />
          }
        >
          <ComposerControlIcon icon={EllipsisIcon} size={size} />
        </MenuTrigger>
        <MenuPopup align="start" {...composerFloatingLayerProps}>
          {account === null ? null : (
            <MenuGroup>
              <MenuGroupLabel>
                <T context="the composer's account chip, moved into the overflow menu">Account</T>
              </MenuGroupLabel>
              {"menu" in account ? (
                <MenuItem onClick={() => setAccountOpen(true)}>
                  <span dir="auto">
                    {account.input.book.accounts.find(
                      (row) =>
                        row.key ===
                        (account.menu._tag === "ready"
                          ? account.menu.details.account
                          : account.input.currentAccountKey),
                    )?.settings.name ??
                      account.currentName ??
                      m(accountPoolCopy.page.account)}
                  </span>
                </MenuItem>
              ) : (
                <ComposerAccountMenuItems account={account} />
              )}
            </MenuGroup>
          )}
          {account !== null && props.showPermissions ? <MenuSeparator /> : null}
          {props.showPermissions ? (
            <ComposerPermissionsSection
              runtimeMode={props.runtimeMode}
              runtimeModeOptions={props.runtimeModeOptions}
              onRuntimeModeChange={props.onRuntimeModeChange}
            />
          ) : null}
        </MenuPopup>
      </Menu>
      {pooled ? (
        <ComposerAccountMenu
          account={pooled}
          overflow={{ anchor: triggerRef, open: accountOpen, setOpen: setAccountOpen }}
        />
      ) : null}
    </>
  );
});
