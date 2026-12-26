import * as Schema from "effect/Schema";

import {
  AccountColor,
  AccountIconName,
  AccountKey,
  AccountLabel,
  AccountPoolKey,
  AccountProvider,
} from "./accounts.ts";
import { EnvironmentId, NonNegativeInt } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { keepUnknownOverrideKeys } from "./settings.ts";

const record = <const Fields extends Schema.Struct.Fields>(fields: Fields) =>
  keepUnknownOverrideKeys(Schema.Struct(fields));

export const PoolBookStamp = record({ at: NonNegativeInt, by: EnvironmentId });
export type PoolBookStamp = typeof PoolBookStamp.Type;

export const AccountKeepAmount = Schema.Union([
  record({
    _tag: Schema.Literal("percent"),
    left: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 95 })),
  }),
  record({
    _tag: Schema.Literal("dollarsPerDay"),
    dollars: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
]);
export type AccountKeepAmount = typeof AccountKeepAmount.Type;

export const DEFAULT_KEEP: AccountKeepAmount = { _tag: "percent", left: 2 };
export const COMPANY_BACKUP_KEEP: AccountKeepAmount = { _tag: "percent", left: 30 };

const owner = Schema.String.check(Schema.isPattern(/^(personal|org:.+)$/));
const existence = { removed: Schema.Boolean, stamp: PoolBookStamp };
const accountDetails = {
  name: Schema.NullOr(AccountLabel),
  icon: AccountIconName,
  color: AccountColor,
};

export const PoolBookAccount = record({
  key: AccountKey,
  provider: AccountProvider,
  kind: Schema.Literals(["plan", "apiCredit"]),
  owner,
  existence: record(existence),
  settings: record({ ...accountDetails, stamp: PoolBookStamp }),
});
export type PoolBookAccount = typeof PoolBookAccount.Type;

export const PoolBookPool = record({
  id: AccountPoolKey,
  provider: AccountProvider,
  existence: record({ ...existence, replacedBy: Schema.NullOr(AccountPoolKey) }),
  settings: record({
    name: Schema.NullOr(AccountLabel),
    owner: Schema.NullOr(owner),
    switchAutomatically: Schema.Boolean,
    keep: AccountKeepAmount,
    stamp: PoolBookStamp,
  }),
});
export type PoolBookPool = typeof PoolBookPool.Type;

const member = { poolId: AccountPoolKey, accountKey: AccountKey };
export const PoolBookMembership = record({
  ...member,
  existence: record({ ...existence, crossingAcceptedAt: Schema.NullOr(NonNegativeInt) }),
  settings: record({
    backup: Schema.Boolean,
    order: NonNegativeInt,
    keep: Schema.NullOr(AccountKeepAmount),
    stamp: PoolBookStamp,
  }),
});
export type PoolBookMembership = typeof PoolBookMembership.Type;

const machineDefault = {
  environmentId: EnvironmentId,
  provider: AccountProvider,
  poolId: AccountPoolKey,
};
export const PoolBookMachineDefault = record({ ...machineDefault, stamp: PoolBookStamp });
export type PoolBookMachineDefault = typeof PoolBookMachineDefault.Type;

export const PoolBookInstance = record({
  environmentId: EnvironmentId,
  instanceId: ProviderInstanceId,
  accountKey: Schema.NullOr(AccountKey),
  poolId: Schema.NullOr(AccountPoolKey),
  sharesLoginOf: Schema.NullOr(ProviderInstanceId),
  stamp: PoolBookStamp,
});
export type PoolBookInstance = typeof PoolBookInstance.Type;

export const AccountPoolBook = record({
  version: Schema.Literal(1),
  accounts: Schema.Array(PoolBookAccount),
  pools: Schema.Array(PoolBookPool),
  memberships: Schema.Array(PoolBookMembership),
  machineDefaults: Schema.Array(PoolBookMachineDefault),
  instances: Schema.Array(PoolBookInstance),
});
export type AccountPoolBook = typeof AccountPoolBook.Type;

export const AccountPoolEdit = Schema.Union([
  Schema.TaggedStruct("createPool", {
    poolId: AccountPoolKey,
    provider: AccountProvider,
    name: AccountLabel,
  }),
  Schema.TaggedStruct("renamePool", { poolId: AccountPoolKey, name: Schema.NullOr(AccountLabel) }),
  Schema.TaggedStruct("setPoolSwitch", {
    poolId: AccountPoolKey,
    switchAutomatically: Schema.Boolean,
  }),
  Schema.TaggedStruct("setPoolKeep", { poolId: AccountPoolKey, keep: AccountKeepAmount }),
  Schema.TaggedStruct("deletePool", {
    poolId: AccountPoolKey,
    replacementPoolId: Schema.optionalKey(Schema.NullOr(AccountPoolKey)),
    crossingAccepted: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct("addMember", {
    ...member,
    backup: Schema.optionalKey(Schema.Boolean),
    keep: Schema.optionalKey(Schema.NullOr(AccountKeepAmount)),
    crossingAccepted: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct("removeMember", member),
  Schema.TaggedStruct("setMemberBackup", { ...member, backup: Schema.Boolean }),
  Schema.TaggedStruct("reorderBackup", {
    poolId: AccountPoolKey,
    accountKeys: Schema.Array(AccountKey),
  }),
  Schema.TaggedStruct("setMemberKeep", { ...member, keep: Schema.NullOr(AccountKeepAmount) }),
  Schema.TaggedStruct("setMachineDefault", machineDefault),
  Schema.TaggedStruct("updateAccount", { accountKey: AccountKey, ...accountDetails }),
  Schema.TaggedStruct("removeAccount", { accountKey: AccountKey }),
]);
export type AccountPoolEdit = typeof AccountPoolEdit.Type;

export const PoolConversionNotice = record({
  at: NonNegativeInt,
  notes: Schema.Array(Schema.String),
  canUndo: Schema.Boolean,
  dismissed: Schema.Boolean,
  setupHomes: Schema.Array(ProviderInstanceId),
});
export type PoolConversionNotice = typeof PoolConversionNotice.Type;

export const AccountPoolSnapshot = record({
  book: AccountPoolBook,
  state: Schema.Literals(["ready", "readOnly", "converting", "notConverted", "undone"]),
  conversion: Schema.NullOr(PoolConversionNotice),
});
export type AccountPoolSnapshot = typeof AccountPoolSnapshot.Type;

export class AccountPoolError extends Schema.TaggedError<AccountPoolError>()("AccountPoolError", {
  reason: Schema.Literals([
    "crossingNotAccepted",
    "poolNotFound",
    "accountNotFound",
    "replacementRequired",
    "providerMismatch",
    "personRequired",
    "stillSignedIn",
    "bookReadOnly",
    "nothingToUndo",
  ]),
  message: Schema.String,
}) {}
