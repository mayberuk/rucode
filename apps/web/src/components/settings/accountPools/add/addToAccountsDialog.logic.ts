import type { PoolBookPool } from "@t3tools/contracts/accountPools";
import type { AccountIdentity } from "@t3tools/contracts/accounts";
import { msg } from "gt-react";

import type { MessageResolver } from "../../../../i18n/messages";
import { accountPoolCopy } from "../../../../state/accountPoolCopy";

export const signInOwner = (identity: AccountIdentity) =>
  identity.planKind === "individual" ? "personal" : `org:${identity.organizationId ?? "none"}`;

export function poolDisplayName(pool: PoolBookPool, resolve: MessageResolver): string {
  if (pool.settings.name) return pool.settings.name;
  if (pool.settings.owner === null) return resolve(accountPoolCopy.poolDetails.pool);
  if (pool.settings.owner === "personal") {
    return resolve(
      pool.provider === "claudeAgent" ? msg("Personal Claude") : msg("Personal Codex"),
    );
  }
  return resolve(pool.provider === "claudeAgent" ? msg("Work Claude") : msg("Work Codex"));
}

export function poolWarning(
  owner: string,
  pool: PoolBookPool | null,
  account: string,
  resolve: MessageResolver,
) {
  if (pool?.settings.owner == null || pool.settings.owner === owner) return null;
  if (owner === "personal") return accountPoolCopy.dialogs.personalToCompany;
  return accountPoolCopy.dialogs.companyToPersonal(account, poolDisplayName(pool, resolve));
}
