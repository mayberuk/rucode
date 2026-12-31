import { modelPickRow } from "@t3tools/client-runtime/state/accountMenu";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useMessages } from "gt-react";
import { useRef } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";

import { accountPoolCopy as copy } from "../../state/accountPoolCopy";
import { accountPoolLabel } from "../settings/ProjectDefaultsSettings.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerAccount } from "./ComposerAccountMenu";

const confirmLabel = copy.dialogs.useAccount;

/** A person's model pick on another account ends the chat's pin, as the account menu would. */
export function useReplaceAccountWithModelPick(account: ComposerAccount | null) {
  const m = useMessages();
  const asked = useRef<ReturnType<typeof toastManager.add> | null>(null);
  const latest = useStableCallback(() => account);
  return (instanceId: ProviderInstanceId, threadRef: ScopedThreadRef) => {
    if (asked.current !== null) toastManager.close(asked.current);
    if (!account || account.disabled) return;
    const row = modelPickRow(account.menu, account.input, instanceId);
    if (!row) return;
    const { choice, crossing } = row;
    if (!crossing) return account.onChange({ choice });
    const openedOn = JSON.stringify(account.menu._tag === "ready" && account.menu.choice);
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
        data: { threadRef },
        actionProps: {
          children: m(confirmLabel(name)),
          onClick: () => {
            toastManager.close(id);
            const now = latest();
            // A choice made since this card opened wins over it.
            if (now?.menu._tag !== "ready" || JSON.stringify(now.menu.choice) !== openedOn) return;
            now.onChange({ choice, crossings: [crossing.answer] });
          },
        },
      }),
    );
    asked.current = id;
  };
}
