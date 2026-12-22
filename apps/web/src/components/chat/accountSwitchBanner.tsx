import type { ThreadAccountMode } from "@t3tools/contracts";
import type { ThreadAccountChipData } from "@t3tools/shared/accountSwitching";
import { msg } from "gt-react";
import { GaugeIcon, TriangleAlertIcon } from "lucide-react";

import { m, type MessageResolver } from "../../i18n/messages";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { accountPinUnavailableNotice, accountSwitchNotice } from "./composerAccountChip.logic";

/** The pool's next move for this thread, or a pin its machine cannot honour; null when neither applies or it was dismissed. */
export function accountSwitchBannerItem(
  {
    chip,
    isDraft = false,
    dismissedKey,
    onPin,
    onDismiss,
  }: {
    readonly chip: ThreadAccountChipData | null;
    readonly isDraft?: boolean;
    /** The `dismissKey` of the notice last dismissed on this thread. */
    readonly dismissedKey: string | null;
    readonly onPin: (mode: ThreadAccountMode) => void;
    readonly onDismiss: (dismissKey: string) => void;
  },
  resolve: MessageResolver = m,
): ComposerBannerStackItem | null {
  const notice =
    chip === null
      ? null
      : (accountPinUnavailableNotice(chip, isDraft, resolve) ?? accountSwitchNotice(chip, resolve));
  if (notice === null || notice.dismissKey === dismissedKey) return null;
  return {
    id: "account-switch",
    variant: notice.variant,
    icon: notice.variant === "warning" ? <TriangleAlertIcon /> : <GaugeIcon />,
    title: notice.title,
    description: notice.description,
    actions: (
      <Button size="xs" variant="ghost" onClick={() => onPin(notice.actionMode)}>
        {notice.actionLabel}
      </Button>
    ),
    dismissLabel: resolve(msg("Dismiss account switch notice")),
    onDismiss: () => onDismiss(notice.dismissKey),
  };
}
