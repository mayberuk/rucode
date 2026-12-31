import type { MachineAccountScope } from "@t3tools/contracts/accounts";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

export function machineScopeText(scope: MachineAccountScope, resolve: MessageResolver = mSource) {
  switch (scope) {
    case "personal":
      return resolve(msg("Personal accounts only"));
    case "work":
      return resolve(msg("Work accounts only"));
    case "any":
      return resolve(msg("Any account"));
  }
}
