import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { useNavigation } from "@react-navigation/native";
import * as DateTime from "effect/DateTime";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { ComposerInlineControl } from "../../components/ComposerToolbar";
import { Menu } from "../../components/ui/Menu";
import { useAccountFleet, useSetThreadAccountMode } from "../../state/accounts";
import { openSettings } from "../settings/settings-navigation";
import { AccountSwatch } from "../usage/AccountGlanceRow";
import {
  AUTOMATIC_ITEM,
  POOL_STATUS_ITEM,
  RETURN_ITEM,
  accountChipMenu,
  accountChipName,
  accountModeForItem,
  chipAccountNames,
} from "./composerAccountCopy";
import { useComposerAccountChip, type ComposerAccountThread } from "./composerAccountState";
import { useMessageTimeFormatter } from "./useMessageTimeFormatter";

// The expanded label yields before the model label does; the icon-only control must not shrink,
// which would clip its icon.
const EXPANDED_FIT = { flexShrink: 4, minWidth: 0 } as const;
const ICON_ONLY_FIT = { flexShrink: 0 } as const;

/** The thread's account beside the model control; it opens Automatic, the pins and Pool status. */
export function ComposerAccountChip(props: {
  readonly thread: ComposerAccountThread & { readonly id: ThreadId };
  readonly size: "regular" | "large";
  readonly iconOnly: boolean;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const navigation = useNavigation();
  const formatTime = useMessageTimeFormatter();
  const setAccountMode = useSetThreadAccountMode();
  const { fleet } = useAccountFleet();
  const chip = useComposerAccountChip(props.thread);
  if (chip === null) return null;
  const nameOf = chipAccountNames(fleet, resolve);
  const menu = accountChipMenu(chip, nameOf, (at) => formatTime(DateTime.formatIso(at)), resolve);
  const choose = (item: string) => {
    if (item === POOL_STATUS_ITEM) {
      openSettings(navigation, "SettingsUsage");
      return;
    }
    const mode = accountModeForItem(chip, menu, item);
    if (mode !== null) {
      setAccountMode(scopeThreadRef(props.thread.environmentId, props.thread.id), mode);
    }
  };
  const state = (id: string) => (id === menu.checked ? ("on" as const) : ("off" as const));
  const name = accountChipName(chip, nameOf, resolve);
  const control = (
    <ComposerInlineControl
      size={props.size}
      accessibilityLabel={name}
      disabled={props.disabled}
      emphasized
      renderIcon={() => <AccountSwatch icon={chip.icon} color={chip.color} />}
      label={nameOf(chip.accountKey)}
      iconOnly={props.iconOnly}
      maxWidth={props.iconOnly ? undefined : 140}
    />
  );
  const fit = props.iconOnly ? ICON_ONLY_FIT : EXPANDED_FIT;
  if (props.disabled) return <View style={fit}>{control}</View>;
  return (
    <Menu
      style={fit}
      accessibilityLabel={name}
      actions={[
        {
          id: AUTOMATIC_ITEM,
          title: gt({ context: "account mode that lets the pool move the thread" })`Automatic`,
          subtitle: menu.automaticSubtitle,
          state: state(AUTOMATIC_ITEM),
        },
        ...(menu.returnTitle === null
          ? []
          : [{ id: RETURN_ITEM, title: menu.returnTitle, state: state(RETURN_ITEM) }]),
        ...menu.pins.map((pin) => ({
          id: pin.id,
          title: pin.title,
          subtitle: pin.subtitle ?? undefined,
          state: state(pin.id),
          attributes: pin.disabled ? { disabled: true } : undefined,
        })),
        {
          id: POOL_STATUS_ITEM,
          title: gt({
            context: "opens the usage page's view of the thread's account pool",
          })`Pool status`,
          image: "chart.bar",
        },
      ]}
      onPressAction={({ nativeEvent }) => choose(nativeEvent.event)}
    >
      {control}
    </Menu>
  );
}
