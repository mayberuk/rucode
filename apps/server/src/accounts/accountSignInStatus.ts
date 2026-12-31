import { AccountKey, type AccountSignIn } from "@t3tools/contracts/accounts";
import { ACCOUNT_EXPIRING_WITHIN_HOURS } from "@t3tools/shared/accountRegistry";
import * as DateTime from "effect/DateTime";

import type { ProviderLoginProbe } from "./ProviderLoginIdentity.ts";

export function signInStatusFor(
  binding: Pick<AccountSignIn, "accountKey">,
  probe: ProviderLoginProbe,
  now: DateTime.Utc,
): Pick<
  AccountSignIn,
  "status" | "mismatchKind" | "observedAccountKey" | "loginExpiresAt" | "eligibleForAutomatic"
> {
  if (probe._tag !== "signedIn") {
    return {
      status: probe._tag === "signedOut" || probe._tag === "expired" ? probe._tag : "unknown",
      mismatchKind: null,
      observedAccountKey: null,
      loginExpiresAt: null,
      eligibleForAutomatic: false,
    };
  }
  const { loginExpiresAt } = probe;
  const observedAccountKey = AccountKey.make(probe.accountKey);
  const observed = { observedAccountKey, loginExpiresAt, mismatchKind: null };
  if (loginExpiresAt && DateTime.isLessThanOrEqualTo(loginExpiresAt, now)) {
    return { ...observed, status: "expired", eligibleForAutomatic: false };
  }
  if (observedAccountKey !== binding.accountKey) {
    const [provider, hash] = binding.accountKey.split(":");
    return {
      ...observed,
      status: "mismatch",
      eligibleForAutomatic: false,
      mismatchKind: observedAccountKey.startsWith(`${provider}:${hash}:`)
        ? "otherOrganization"
        : "otherAccount",
    };
  }
  const expiring =
    loginExpiresAt &&
    DateTime.isLessThanOrEqualTo(
      loginExpiresAt,
      DateTime.add(now, { hours: ACCOUNT_EXPIRING_WITHIN_HOURS }),
    );
  return { ...observed, status: expiring ? "expiring" : "signedIn", eligibleForAutomatic: true };
}
