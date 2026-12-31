import { modelPickRow } from "@t3tools/client-runtime/state/accountMenu";
import { threadAccountChoice } from "@t3tools/contracts/accountSwitching";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useMessages } from "gt-react";
import { useEffect, useRef } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";

import { accountPoolCopy as copy } from "../../state/accountPoolCopy";
import { accountPoolLabel } from "../settings/ProjectDefaultsSettings.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerAccount } from "./ComposerAccountMenu";

const confirmLabel = copy.dialogs.useAccount;

/** A person's model pick on another account ends the chat's pin, as the account menu would. */
export function useReplaceAccountWithModelPick(
  account: ComposerAccount | null,
  threadId: ThreadId | undefined,
) {
  const m = useMessages();
  const asked = useRef<{
    readonly card: ReturnType<typeof toastManager.add>;
    readonly threadId: ThreadId | undefined;
  } | null>(null);
  const latest = useStableCallback(() => account);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The card is an imperative toast that answers for this view's chat, so it closes when the view changes chat or unmounts; a thread ref on it would hide it in a side pane.
  useEffect(
    () => () => {
      const open = asked.current;
      if (open && open.threadId === threadId) toastManager.close(open.card);
    },
    [threadId],
  );
  return (instanceId: ProviderInstanceId) => {
    if (asked.current) toastManager.close(asked.current.card);
    if (!account || account.disabled) return;
    const row = modelPickRow(account.menu, account.input, instanceId);
    if (!row) return;
    const { choice, crossing } = row;
    if (!crossing) return account.onChange({ choice });
    const openedOn = JSON.stringify(threadAccountChoice(account.input.thread));
    const name = row.name ?? m(copy.page.account);
    const id = toastManager.add(
      stackedThreadToast({
        type: "warning",
        title: m(copy.banners.chooseAccount),
        description: m(
          crossing.warning === "personalToCompany"
            ? copy.dialogs.personalToCompany
            : copy.dialogs.companyInThread(
                name,
                accountPoolLabel(account.input.book, crossing.poolId, account.input.provider),
              ),
        ),
        timeout: 0,
        actionProps: {
          children: m(confirmLabel(name)),
          onClick: () => {
            toastManager.close(id);
            const now = latest();
            // A choice made since this card opened wins over it.
            if (!now || JSON.stringify(threadAccountChoice(now.input.thread)) !== openedOn) return;
            now.onChange({ choice, crossings: [crossing.answer] });
          },
        },
      }),
    );
    asked.current = { card: id, threadId };
  };
}
