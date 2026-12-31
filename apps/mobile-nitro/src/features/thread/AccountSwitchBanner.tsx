import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useAccountFleet, useSetThreadAccountMode } from "../../state/accounts.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { accountSwitchBanner, chipAccountNames } from "./accountSwitchCopy.ts";
import { useComposerAccountChip } from "./ComposerAccountChip.tsx";
import { bannerDismissKey } from "./composerAccountState.ts";

/** Says the thread's account is near a move point and where the next turn goes. */
export function AccountSwitchBanner(props: {
  readonly threadRef: ScopedThreadRef;
  readonly canOperate: boolean;
}) {
  const theme = useTheme();
  const resolve = useMessages();
  const setAccountMode = useSetThreadAccountMode();
  const { fleet } = useAccountFleet();
  const chip = useComposerAccountChip(props.threadRef);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const announcement = chip?.announcement ?? null;
  if (chip === null || announcement === null) return null;
  const key = bannerDismissKey(announcement);
  if (key === dismissedKey) return null;
  const banner = accountSwitchBanner(chip, chipAccountNames(fleet, resolve), resolve);
  if (banner === null) return null;
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 8,
        paddingLeft: 16,
        paddingRight: 4,
      }}
    >
      <Icon name="arrow.left.arrow.right" size={12} color={theme.muted} />
      <Text
        fontSize={12}
        color={theme.muted}
        numberOfLines={2}
        layout={{ flex: 1, paddingTop: 4, paddingBottom: 4 }}
      >
        {`${banner.title} · ${banner.text}`}
      </Text>
      {props.canOperate ? (
        <Pressable
          onPress={() => setAccountMode(props.threadRef, banner.actionMode)}
          layout={{ height: 32, justifyContent: "center", paddingLeft: 6, paddingRight: 6 }}
        >
          <Text
            fontSize={13}
            fontWeight="medium"
            color={theme.primaryText}
            numberOfLines={1}
            iosRenderer="core-text"
          >
            {banner.actionLabel}
          </Text>
        </Pressable>
      ) : null}
      <Pressable
        onPress={() => setDismissedKey(key)}
        layout={{ width: 32, height: 32, justifyContent: "center", alignItems: "center" }}
      >
        <Icon name="xmark" size={11} color={theme.secondary} />
      </Pressable>
    </View>
  );
}
