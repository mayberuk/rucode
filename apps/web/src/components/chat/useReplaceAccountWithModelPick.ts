import { modelPickRow } from "@t3tools/client-runtime/state/accountMenu";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useMessages } from "gt-react";

import { accountPoolCopy as copy } from "../../state/accountPoolCopy";
import { accountPoolLabel } from "../settings/ProjectDefaultsSettings.logic";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerAccount } from "./ComposerAccountMenu";

/** A person's model pick on another account ends the chat's pin, as the account menu would. */
export function useReplaceAccountWithModelPick(account: ComposerAccount | null) {
  const m = useMessages();
  return (instanceId: ProviderInstanceId) => {
    if (!account || account.disabled) return;
    const row = modelPickRow(account.menu, account.input, instanceId);
    if (!row) return;
    const { choice, crossing } = row;
    if (!crossing) return account.onChange({ choice });
    // The account menu's question, asked before the chat may cross to the other owner.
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
          children: m(copy.dialogs.useAccount(name)),
          onClick: () => {
            toastManager.close(id);
            account.onChange({ choice, crossings: [crossing.answer] });
          },
        },
      }),
    );
  };
}
