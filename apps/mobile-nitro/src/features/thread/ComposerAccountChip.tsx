import { useAtomValue } from "@effect/atom-react";
import type { AccountIconName } from "@t3tools/contracts/accounts";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ThreadAccountChipData } from "@t3tools/shared/accountSwitching";
import { formatMessageTimestamp } from "@t3tools/shared/messageTimestamp";
import * as DateTime from "effect/DateTime";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import {
  useAccountFleet,
  useAccountReadings,
  useSetThreadAccountMode,
} from "../../state/accounts.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import {
  AUTOMATIC_ITEM,
  POOL_STATUS_ITEM,
  RETURN_ITEM,
  accountChipMenu,
  accountChipName,
  accountModeForItem,
  chipAccountNames,
  type FormatSwitchTime,
} from "./accountSwitchCopy.ts";
import { composerAccountChip, switchingSettingsOf } from "./composerAccountState.ts";

// The Usage screen's lucide account icons as SF Symbols; SF has no feather, anchor or rocket.
const ACCOUNT_SYMBOLS: Record<AccountIconName, string> = {
  house: "house",
  leaf: "leaf",
  briefcase: "briefcase",
  zap: "bolt",
  feather: "pencil.tip",
  star: "star",
  flame: "flame",
  sun: "sun.max",
  moon: "moon",
  cloud: "cloud",
  mountain: "mountain.2",
  anchor: "sailboat",
  rocket: "paperplane",
  gem: "diamond",
  heart: "heart",
  shield: "shield",
};

export function AccountSwatch(props: { readonly icon: AccountIconName; readonly color: string }) {
  return (
    <View
      layout={{
        width: 20,
        height: 20,
        justifyContent: "center",
        alignItems: "center",
        overflow: "hidden",
      }}
      style={{ cornerRadius: 6 }}
    >
      <View
        layout={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0 }}
        style={{ background: props.color, opacity: 0.2 }}
      />
      <Icon name={ACCOUNT_SYMBOLS[props.icon]} size={12} color={props.color} />
    </View>
  );
}

export const formatSwitchTime: FormatSwitchTime = (at) =>
  formatMessageTimestamp(DateTime.formatIso(at));

/** The thread's account, its pool and any announced move; null on a thread with no registered account. */
export function useComposerAccountChip(threadRef: ScopedThreadRef): ThreadAccountChipData | null {
  const shell = useAtomValue(environmentThreadShells.threadShellAtom(threadRef));
  const config = useAtomValue(serverEnvironment.configValueAtom(threadRef.environmentId));
  const { fleet } = useAccountFleet();
  const { readings } = useAccountReadings();
  const nowMs = useNowMinuteMs();
  if (shell === null) return null;
  return composerAccountChip({
    thread: shell,
    fleet,
    readings,
    // The thread's own machine decides its moves, so its settings, not a merged view, apply.
    settings: switchingSettingsOf({ serverConfig: config }),
    now: DateTime.makeUnsafe(nowMs),
  });
}

/** The thread's account beside the model control; it opens Automatic, the pins and Pool status. */
export function ComposerAccountChip(props: {
  readonly threadRef: ScopedThreadRef;
  readonly compact: boolean;
  readonly disabled: boolean;
  readonly height: number;
}) {
  const theme = useTheme();
  const resolve = useMessages();
  const setAccountMode = useSetThreadAccountMode();
  const { fleet } = useAccountFleet();
  const chip = useComposerAccountChip(props.threadRef);
  if (chip === null) return null;
  const nameOf = chipAccountNames(fleet, resolve);
  const menu = accountChipMenu(chip, nameOf, formatSwitchTime, resolve);
  const choose = (item: string) => {
    if (item === POOL_STATUS_ITEM) {
      openAppLink({ kind: "usage" });
      return;
    }
    const mode = accountModeForItem(chip, menu, item);
    if (mode !== null) setAccountMode(props.threadRef, mode);
  };
  const on = (id: string) => id === menu.checked;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        height: props.height,
        paddingLeft: 6,
        paddingRight: 6,
        // The spelled-out label yields before the model's does; the icon-only chip must not shrink.
        flexShrink: props.compact ? 0 : 4,
        minWidth: 0,
        ...(props.compact ? {} : { maxWidth: 140 }),
      }}
      style={{ opacity: props.disabled ? 0.45 : 1 }}
    >
      <AccountSwatch icon={chip.icon} color={chip.color} />
      {props.compact ? null : (
        <Text
          fontSize={13}
          color={theme.foreground}
          numberOfLines={1}
          iosRenderer="core-text"
          ellipsizeMode="tail"
          layout={{ flexShrink: 1 }}
        >
          {nameOf(chip.accountKey)}
        </Text>
      )}
      <Icon name="chevron.up.chevron.down" size={10} color={theme.secondary} />
      {props.disabled ? null : (
        <MenuOverlay
          accessibilityTitle={accountChipName(chip, nameOf, resolve)}
          items={[
            {
              id: AUTOMATIC_ITEM,
              title: menu.automaticTitle,
              subtitle: menu.automaticSubtitle,
              on: on(AUTOMATIC_ITEM),
              group: "",
            },
            ...(menu.returnTitle === null
              ? []
              : [{ id: RETURN_ITEM, title: menu.returnTitle, on: on(RETURN_ITEM), group: "" }]),
            ...menu.pins.map((pin) => ({
              id: pin.id,
              title: pin.title,
              ...(pin.subtitle === null ? {} : { subtitle: pin.subtitle }),
              on: on(pin.id),
              disabled: pin.disabled,
              group: "",
            })),
            {
              id: POOL_STATUS_ITEM,
              title: menu.poolStatusTitle,
              systemImage: "chart.bar",
              on: false,
              group: "",
            },
          ]}
          onSelect={choose}
        />
      )}
    </View>
  );
}
