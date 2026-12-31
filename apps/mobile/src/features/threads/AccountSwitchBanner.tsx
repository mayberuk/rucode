import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { Notice } from "../../components/ui/Notice";
import { useAccountFleet, useSetThreadAccountMode } from "../../state/accounts";
import { accountSwitchBanner, chipAccountNames } from "./composerAccountCopy";
import {
  bannerDismissKey,
  useComposerAccountChip,
  type ComposerAccountThread,
} from "./composerAccountState";

/** Says the thread's account is near a move point and where the next turn goes. */
export function AccountSwitchBanner(props: {
  readonly thread: ComposerAccountThread & { readonly id: ThreadId };
  readonly canOperateThread: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const setAccountMode = useSetThreadAccountMode();
  const { fleet } = useAccountFleet();
  const chip = useComposerAccountChip(props.thread);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const announcement = chip?.announcement ?? null;
  if (chip === null || announcement === null) return null;
  const key = bannerDismissKey(announcement);
  if (key === dismissedKey) return null;
  const banner = accountSwitchBanner(chip, chipAccountNames(fleet, resolve), resolve);
  if (banner === null) return null;
  return (
    <View className="px-4 pb-3">
      <Notice
        message={`${banner.title} · ${banner.text}`}
        icon="arrow.left.arrow.right"
        floating
        action={
          props.canOperateThread
            ? {
                label: banner.actionLabel,
                onPress: () =>
                  setAccountMode(
                    scopeThreadRef(props.thread.environmentId, props.thread.id),
                    banner.actionMode,
                  ),
              }
            : undefined
        }
        onDismiss={() => setDismissedKey(key)}
        dismissLabel={gt`Dismiss account switch notice`}
      />
    </View>
  );
}
