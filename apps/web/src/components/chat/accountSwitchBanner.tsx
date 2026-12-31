import type { ThreadAccountMode } from "@t3tools/contracts/accountSwitching";
import { mSource, msg } from "gt-react";
import { GaugeIcon, TriangleAlertIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import type { DraftAccountMode } from "../../composerDraftStore";
import {
  accountPinUnavailableNotice,
  accountPinUnverifiedNotice,
  accountSwitchNotice,
  type AccountChip,
} from "./composerAccountChip.logic";

/** The pool's next move for this thread, or a pin its machine cannot honour; null when neither applies or it was dismissed. */
export function accountSwitchBannerItem(
  {
    chip,
    isDraft = false,
    unverifiedPin,
    dismissedKey,
    onPin,
    onDismiss,
  }: {
    readonly chip: AccountChip | null;
    readonly isDraft?: boolean;
    /** A draft's stored pin that goes unchecked because its machine's accounts could not be read. */
    readonly unverifiedPin?: DraftAccountMode | undefined;
    /** The `dismissKey` of the notice last dismissed on this thread. */
    readonly dismissedKey: string | null;
    readonly onPin: (mode: ThreadAccountMode) => void;
    readonly onDismiss: (dismissKey: string) => void;
  },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem | null {
  const unverified = accountPinUnverifiedNotice(unverifiedPin, resolve);
  const notice =
    unverified ??
    (chip === null
      ? null
      : (accountPinUnavailableNotice(chip, isDraft, resolve) ??
        accountSwitchNotice(chip, resolve)));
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
