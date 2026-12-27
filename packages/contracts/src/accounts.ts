import * as Schema from "effect/Schema";

import { EnvironmentId } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const AccountProvider = Schema.Literals(["claudeAgent", "codex"]);
export type AccountProvider = typeof AccountProvider.Type;

export const AccountKey = Schema.String.pipe(Schema.brand("AccountKey"));
export type AccountKey = typeof AccountKey.Type;

export const AccountPoolKey = Schema.String.pipe(Schema.brand("AccountPoolKey"));
export type AccountPoolKey = typeof AccountPoolKey.Type;

export const AccountScope = Schema.Literals(["personal", "work"]);
export type AccountScope = typeof AccountScope.Type;

export const MachineAccountScope = Schema.Literals(["any", "personal", "work"]);
export type MachineAccountScope = typeof MachineAccountScope.Type;

export const AccountPlanKind = Schema.Literals(["individual", "organization"]);
export type AccountPlanKind = typeof AccountPlanKind.Type;

export const AccountColor = Schema.String.check(Schema.isPattern(/^#[0-9a-f]{6}$/));
export type AccountColor = typeof AccountColor.Type;

/** @public */
export const ACCOUNT_ICON_NAMES = [
  "house",
  "leaf",
  "briefcase",
  "zap",
  "feather",
  "star",
  "flame",
  "sun",
  "moon",
  "cloud",
  "mountain",
  "anchor",
  "rocket",
  "gem",
  "heart",
  "shield",
] as const;
export const AccountIconName = Schema.Literals(ACCOUNT_ICON_NAMES);
export type AccountIconName = typeof AccountIconName.Type;

export const AccountLabel = Schema.String.check(
  Schema.isTrimmed(),
  Schema.isMinLength(1),
  Schema.isMaxLength(40),
);
export type AccountLabel = typeof AccountLabel.Type;

export const AccountIdentity = Schema.Struct({
  provider: AccountProvider,
  accountKey: AccountKey,
  organizationId: Schema.NullOr(Schema.String),
  planKind: AccountPlanKind,
  plan: Schema.NullOr(Schema.String),
  loginExpiresAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type AccountIdentity = typeof AccountIdentity.Type;

export const AccountRegistryEntry = Schema.Struct({
  key: AccountKey,
  provider: AccountProvider,
  organizationId: Schema.NullOr(Schema.String),
  planKind: AccountPlanKind,
  plan: Schema.NullOr(Schema.String),
  scope: AccountScope,
  label: Schema.NullOr(AccountLabel),
  icon: AccountIconName,
  color: AccountColor,
  poolOverride: Schema.NullOr(AccountPoolKey),
  createdAt: Schema.DateTimeUtc,
  updatedAt: Schema.DateTimeUtc,
});
export type AccountRegistryEntry = typeof AccountRegistryEntry.Type;

export const AccountSignInStatus = Schema.Literals([
  "signedIn",
  "expiring",
  "expired",
  "signedOut",
  "mismatch",
  "unknown",
]);
export type AccountSignInStatus = typeof AccountSignInStatus.Type;

export const AccountMismatchKind = Schema.Literals(["otherAccount", "otherOrganization"]);
export type AccountMismatchKind = typeof AccountMismatchKind.Type;

export const AccountSignInOrigin = Schema.Literals(["addAccount", "adopted"]);
export type AccountSignInOrigin = typeof AccountSignInOrigin.Type;

export const AccountSignIn = Schema.Struct({
  instanceId: ProviderInstanceId,
  accountKey: AccountKey,
  origin: AccountSignInOrigin,
  status: AccountSignInStatus,
  mismatchKind: Schema.NullOr(AccountMismatchKind),
  observedAccountKey: Schema.NullOr(AccountKey),
  loginExpiresAt: Schema.NullOr(Schema.DateTimeUtc),
  boundaryOverride: Schema.Boolean,
  eligibleForAutomatic: Schema.Boolean,
  checkedAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type AccountSignIn = typeof AccountSignIn.Type;

export const AccountPool = Schema.Struct({
  key: AccountPoolKey,
  provider: AccountProvider,
  scope: AccountScope,
  organizationId: Schema.NullOr(Schema.String),
  name: Schema.NullOr(AccountLabel),
  nameUpdatedAt: Schema.NullOr(Schema.DateTimeUtc),
  accountKeys: Schema.Array(AccountKey),
});
export type AccountPool = typeof AccountPool.Type;

export const AccountRegistrySnapshot = Schema.Struct({
  hasPools: Schema.optionalKey(Schema.Boolean),
  environmentId: EnvironmentId,
  machineScope: MachineAccountScope,
  accounts: Schema.Array(AccountRegistryEntry),
  pools: Schema.Array(AccountPool),
  signIns: Schema.Array(AccountSignIn),
});
export type AccountRegistrySnapshot = typeof AccountRegistrySnapshot.Type;

export const AccountReadBack = Schema.Struct({
  instanceId: ProviderInstanceId,
  identity: AccountIdentity,
  registered: Schema.NullOr(AccountRegistryEntry),
  derivedPoolKey: AccountPoolKey,
  machineVerdict: Schema.Literals(["allowed", "outsideBoundary"]),
});
export type AccountReadBack = typeof AccountReadBack.Type;

export const AccountRegistryErrorReason = Schema.Literals([
  "notSignedIn",
  "unsupportedLogin",
  "probeFailed",
  "identityChanged",
  "outsideMachineBoundary",
  "outsidePoolBoundary",
  "notPending",
  "unknownInstance",
  "unknownAccount",
  "unknownPool",
]);
export type AccountRegistryErrorReason = typeof AccountRegistryErrorReason.Type;

export class AccountRegistryError extends Schema.TaggedError<AccountRegistryError>()(
  "AccountRegistryError",
  {
    reason: AccountRegistryErrorReason,
    message: Schema.String,
  },
) {}
