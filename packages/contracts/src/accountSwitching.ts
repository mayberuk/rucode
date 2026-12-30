import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { AccountKey, AccountPoolKey, AccountProvider } from "./accounts.ts";
import { EnvironmentId, NonNegativeInt, RunId, ThreadId } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ServerProviderUsageWindow } from "./providerUsageLimits.ts";

/** Whole percent left in a usage window. */
export const SwitchingLeftPercent = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 50 }));

const withDefault = <S extends Schema.Top>(schema: S, value: S["Encoded"]) =>
  schema.pipe(Schema.withDecodingDefault(Effect.succeed(value)));

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

// The measurements behind these defaults are in docs/internals/03_providers.md, switching defaults.
export const AccountSwitchingSettings = Schema.Struct({
  /** The kill switch for automatic moves. */
  automatic: withDefault(Schema.Boolean, true),
  moveAtFiveHourLeftPercent: withDefault(SwitchingLeftPercent, 5),
  moveAtWeeklyLeftPercent: withDefault(SwitchingLeftPercent, 2),
  moveWhenIdleLeftPercent: withDefault(SwitchingLeftPercent, 10),
  idleAfterMinutes: withDefault(intBetween(5, 1440), 60),
  waitIfResetWithinMinutes: withDefault(intBetween(0, 120), 15),
  extraRoomPercent: withDefault(intBetween(0, 100), 15),
  compactOverTokens: withDefault(intBetween(50_000, 1_000_000), 200_000),
  /** Absent means on. */
  moveOnForecast: Schema.optional(Schema.Boolean),
});
export type AccountSwitchingSettings = typeof AccountSwitchingSettings.Type;

export const DEFAULT_ACCOUNT_SWITCHING_SETTINGS: AccountSwitchingSettings = Schema.decodeSync(
  AccountSwitchingSettings,
)({});

/**
 * Which accounts a chat may start on. Set only in the server's settings file: it is left out of
 * `ServerSettingsPatch`, so no client or agent tool can write it.
 */
export const AccountOwnerCheckSettings = Schema.Struct({
  /** `count` logs what `refuse` would stop, and starts it. */
  mode: Schema.Literals(["count", "refuse"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("count" as const)),
  ),
  /** The one Codex account every chat may use. */
  sharedCodexAccount: Schema.NullOr(AccountKey).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /** A chat a person starts on this login is a work chat, whatever account it first runs on. */
  personChatsAreWork: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});
export type AccountOwnerCheckSettings = typeof AccountOwnerCheckSettings.Type;
export const DEFAULT_ACCOUNT_OWNER_CHECK_SETTINGS: AccountOwnerCheckSettings = {
  mode: "count",
  sharedCodexAccount: null,
  personChatsAreWork: false,
};

/** An absent mode means automatic. */
export const ThreadAccountMode = Schema.Union([
  Schema.TaggedStruct("automatic", {}),
  Schema.TaggedStruct("pinned", { accountKey: AccountKey }),
  Schema.TaggedStruct("returnAtReset", { accountKey: AccountKey, at: Schema.DateTimeUtc }),
]);
export type ThreadAccountMode = typeof ThreadAccountMode.Type;

const [automatic, , returnAtReset] = ThreadAccountMode.members;
export const ThreadAccountChoice = Schema.Union([
  automatic,
  Schema.TaggedStruct("picked", {
    accountKey: AccountKey,
    spendKept: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.TaggedStruct("pinned", {
    accountKey: AccountKey,
    inheritedFrom: Schema.optionalKey(ThreadId),
  }),
  returnAtReset,
]);
export type ThreadAccountChoice = typeof ThreadAccountChoice.Type;

export function threadAccountChoice(thread: {
  readonly accountChoice?: ThreadAccountChoice | undefined;
  readonly accountMode?: ThreadAccountMode | undefined;
}): ThreadAccountChoice {
  return thread.accountChoice ?? thread.accountMode ?? { _tag: "automatic" };
}

export const ThreadPoolChoice = Schema.Struct({
  poolId: AccountPoolKey,
  from: Schema.Literals(["thread", "parent", "project", "machine", "account"]),
});
export type ThreadPoolChoice = typeof ThreadPoolChoice.Type;

export const CrossingTarget = Schema.Union([
  Schema.TaggedStruct("account", { accountKey: AccountKey }),
  Schema.TaggedStruct("pool", { poolId: AccountPoolKey }),
]);
export type CrossingTarget = typeof CrossingTarget.Type;

export const CrossingAnswer = Schema.Struct({
  target: CrossingTarget,
  fromOwner: Schema.String,
  toOwner: Schema.String,
});
export type CrossingAnswer = typeof CrossingAnswer.Type;

export const ThreadCrossingAcceptance = Schema.Struct({
  ...CrossingAnswer.fields,
  at: Schema.DateTimeUtc,
});
export type ThreadCrossingAcceptance = typeof ThreadCrossingAcceptance.Type;

export const AccountSwitchCause = Schema.Literals([
  "keepReached",
  "limited",
  "limitedMidTurn",
  "signInLost",
  "removedFromPool",
  "modelMissing",
  "leftBackup",
  "cacheExpired",
  "picked",
  "pinned",
  "poolChanged",
  "returnedAfterReset",
  "notAllowedHere",
  "memoryUnavailable",
]);
export type AccountSwitchCause = typeof AccountSwitchCause.Type;

export const AccountRunWait = Schema.Struct({
  reason: Schema.Literals([
    "limit",
    "pinnedLimit",
    "pinnedSignedOut",
    "signedOut",
    "emptyPool",
    "removedFromPool",
    "otherLogin",
    "checking",
    "notAllowedHere",
    "kindUnsupported",
    "modelMissing",
    "backgroundWork",
    "memoryUnavailable",
    "crossingNeedsYes",
    "spending",
  ]),
  accountKey: Schema.NullOr(AccountKey),
  until: Schema.NullOr(Schema.DateTimeUtc),
  canSpendKept: Schema.Boolean,
});
export type AccountRunWait = typeof AccountRunWait.Type;

export const AccountSwitchReason = Schema.Literals([
  "fiveHourLow",
  "weeklyLow",
  "idleLow",
  "limited",
  "signInLost",
  "pinned",
  "returnAtReset",
  "forecastLow",
]);
export type AccountSwitchReason = typeof AccountSwitchReason.Type;

export const AccountSwitchMethod = Schema.Literals(["nativeResume", "summaryHandoff"]);
export type AccountSwitchMethod = typeof AccountSwitchMethod.Type;

export const AccountSwitchTrigger = Schema.Struct({
  windowKind: ServerProviderUsageWindow.fields.kind,
  /** 0 to 100, on the account moved from, at decision time. */
  leftPercent: Schema.Number,
  resetsAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type AccountSwitchTrigger = typeof AccountSwitchTrigger.Type;

export const AccountSwitchRecord = Schema.Struct({
  switchId: Schema.String,
  threadId: ThreadId,
  /** The machine that moved the thread. */
  environmentId: EnvironmentId,
  /** The first run on the destination. */
  runId: Schema.NullOr(RunId),
  threadTitle: Schema.NullOr(Schema.String),
  provider: AccountProvider,
  poolKey: AccountPoolKey,
  /** Absent when the login moved from was signed out, which leaves no account to name. */
  fromAccountKey: Schema.optional(AccountKey),
  toAccountKey: AccountKey,
  fromInstanceId: ProviderInstanceId,
  toInstanceId: ProviderInstanceId,
  at: Schema.DateTimeUtc,
  reason: AccountSwitchReason,
  cause: Schema.optional(AccountSwitchCause),
  crossedOwner: Schema.optional(Schema.Boolean),
  /** Null for `pinned`, `returnAtReset` and `signInLost`. */
  trigger: Schema.NullOr(AccountSwitchTrigger),
  method: AccountSwitchMethod,
  /** Context moved, after any compaction. */
  contextTokens: Schema.NullOr(NonNegativeInt),
  /** Set only when the thread was compacted on the old account for this move. */
  compactedFromTokens: Schema.NullOr(NonNegativeInt),
  /** Whole minutes from `at` to `trigger.resetsAt`; null without a trigger reset. */
  savedMinutes: Schema.NullOr(NonNegativeInt),
  /** Cache written on the destination during `runId`; null until it settles or when unknown. */
  firstTurnCacheWriteTokens: Schema.NullOr(NonNegativeInt),
  /** When `runId` ended. */
  settledAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type AccountSwitchRecord = typeof AccountSwitchRecord.Type;

export const AccountSwitchListInput = Schema.Struct({
  since: Schema.DateTimeUtc,
  /** Switches from or to any of these. */
  accountKeys: Schema.optional(Schema.Array(AccountKey)),
  threadId: Schema.optional(ThreadId),
  /** 50 when absent. */
  limit: Schema.optional(intBetween(1, 200)),
});
export type AccountSwitchListInput = typeof AccountSwitchListInput.Type;

/** Newest first. */
export const AccountSwitchList = Schema.Struct({ switches: Schema.Array(AccountSwitchRecord) });
export type AccountSwitchList = typeof AccountSwitchList.Type;

export const AccountSwitchingErrorReason = Schema.Literals(["logUnavailable", "invalidRange"]);
export type AccountSwitchingErrorReason = typeof AccountSwitchingErrorReason.Type;

export class AccountSwitchingError extends Schema.TaggedError<AccountSwitchingError>()(
  "AccountSwitchingError",
  {
    reason: AccountSwitchingErrorReason,
    message: Schema.String,
  },
) {}
