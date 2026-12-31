import type {
  AccountKey,
  AccountProvider,
  AccountReadBack,
  AccountRegistryEntry,
  AccountRegistryErrorReason,
} from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { AccountFleet } from "@t3tools/shared/accountRegistry";
import { parseUrl } from "@t3tools/shared/url";

import { accountConfirmDefaults } from "./accountGlance.ts";

export type AccountSignInMode =
  | {
      readonly _tag: "add";
      readonly provider: AccountProvider;
      readonly environmentId: EnvironmentId;
    }
  | {
      readonly _tag: "again";
      readonly environmentId: EnvironmentId;
      readonly instanceId: ProviderInstanceId;
      readonly accountKey: AccountKey;
    };

type FailureReason = AccountRegistryErrorReason | "authFailed";

export type AccountSignInStep =
  | { readonly _tag: "preparing" }
  | { readonly _tag: "signingIn"; readonly instanceId: ProviderInstanceId }
  | { readonly _tag: "readingBack"; readonly instanceId: ProviderInstanceId }
  | {
      readonly _tag: "confirm";
      readonly instanceId: ProviderInstanceId;
      readonly readBack: AccountReadBack;
      readonly defaults: ReturnType<typeof accountConfirmDefaults>;
      readonly boundaryOverride: boolean;
      readonly showOverride: boolean;
    }
  | { readonly _tag: "confirming"; readonly instanceId: ProviderInstanceId }
  | { readonly _tag: "done"; readonly entry: AccountRegistryEntry | null }
  | {
      readonly _tag: "mismatch";
      readonly instanceId: ProviderInstanceId;
      readonly observedAccountKey: AccountKey;
    }
  | {
      readonly _tag: "failed";
      readonly reason: FailureReason;
      readonly retryable: boolean;
      /** Null when no instance was prepared. */
      readonly instanceId: ProviderInstanceId | null;
    };

export type AccountSignInEvent =
  | { readonly _tag: "prepared"; readonly instanceId: ProviderInstanceId }
  | { readonly _tag: "authSettled" }
  | { readonly _tag: "authFailed" }
  | { readonly _tag: "readBack"; readonly readBack: AccountReadBack }
  | { readonly _tag: "revealOverride" }
  | { readonly _tag: "setBoundaryOverride"; readonly boundaryOverride: boolean }
  /** The registry answered `confirm` or `resolveMismatch`. */
  | { readonly _tag: "confirmed"; readonly entry: AccountRegistryEntry }
  | { readonly _tag: "registryFailed"; readonly reason: AccountRegistryErrorReason }
  | { readonly _tag: "retry" };

const retryableReasons: ReadonlySet<FailureReason> = new Set([
  "authFailed",
  "notSignedIn",
  "probeFailed",
  "identityChanged",
]);

export function initialAccountSignInStep(mode: AccountSignInMode): AccountSignInStep {
  return mode._tag === "add"
    ? { _tag: "preparing" }
    : { _tag: "signingIn", instanceId: mode.instanceId };
}

const failed = (step: AccountSignInStep, reason: FailureReason): AccountSignInStep => ({
  _tag: "failed",
  reason,
  retryable: retryableReasons.has(reason),
  instanceId: "instanceId" in step ? step.instanceId : null,
});

export function reduceAccountSignIn(
  mode: AccountSignInMode,
  step: AccountSignInStep,
  event: AccountSignInEvent,
  fleet: AccountFleet,
): AccountSignInStep {
  if (step._tag === "done") return step;
  switch (event._tag) {
    case "prepared":
      return step._tag === "preparing" ? { _tag: "signingIn", instanceId: event.instanceId } : step;
    case "authSettled":
      return step._tag === "signingIn"
        ? { _tag: "readingBack", instanceId: step.instanceId }
        : step;
    case "authFailed":
      return step._tag === "signingIn" ? failed(step, "authFailed") : step;
    case "readBack": {
      if (step._tag !== "readingBack") return step;
      const { instanceId } = step;
      const { accountKey } = event.readBack.identity;
      if (mode._tag === "again") {
        return accountKey === mode.accountKey
          ? { _tag: "done", entry: event.readBack.registered }
          : { _tag: "mismatch", instanceId, observedAccountKey: accountKey };
      }
      return {
        _tag: "confirm",
        instanceId,
        readBack: event.readBack,
        defaults: accountConfirmDefaults(event.readBack, fleet),
        boundaryOverride: false,
        showOverride: false,
      };
    }
    case "revealOverride":
      return step._tag === "confirm" && step.readBack.machineVerdict === "outsideBoundary"
        ? { ...step, showOverride: true }
        : step;
    case "setBoundaryOverride":
      return step._tag === "confirm" && step.showOverride
        ? { ...step, boundaryOverride: event.boundaryOverride }
        : step;
    case "confirmed": {
      const confirmable =
        step._tag === "confirming" ||
        step._tag === "mismatch" ||
        (step._tag === "confirm" &&
          (step.readBack.machineVerdict === "allowed" || step.boundaryOverride));
      return confirmable ? { _tag: "done", entry: event.entry } : step;
    }
    case "registryFailed":
      return failed(step, event.reason);
    case "retry":
      if (step._tag === "mismatch") return { _tag: "signingIn", instanceId: step.instanceId };
      if (step._tag !== "failed" || !step.retryable) return step;
      if (step.instanceId === null) return { _tag: "preparing" };
      return step.reason === "authFailed" || step.reason === "notSignedIn"
        ? { _tag: "signingIn", instanceId: step.instanceId }
        : { _tag: "readingBack", instanceId: step.instanceId };
  }
}

/** The pending instance to discard. A `prepareSignIn` that resolves after closing is the caller's. */
export function discardOnClose(
  mode: AccountSignInMode,
  step: AccountSignInStep,
): ProviderInstanceId | null {
  return mode._tag === "add" && "instanceId" in step ? step.instanceId : null;
}

/** A hint for the sheet's copy only; the server decides what a pasted value matches. */
export function classifyPastedSignIn(
  text: string,
):
  | { readonly _tag: "empty" }
  | { readonly _tag: "callback"; readonly host: string }
  | { readonly _tag: "code" } {
  const value = text.trim();
  if (value === "") return { _tag: "empty" };
  const url = parseUrl(value);
  return url?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    ? { _tag: "callback", host: url.host }
    : { _tag: "code" };
}
