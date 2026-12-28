import * as Schema from "effect/Schema";

import {
  AccountKey,
  AccountLabel,
  AccountPoolKey,
  AccountProvider,
  AccountScope,
} from "./accounts.ts";
import { EnvironmentId, NonNegativeInt, ProjectId, ThreadId } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { ServerProviderUsageWindow } from "./providerUsageLimits.ts";
import { UsageCostSource, UsageProviderKind } from "./usage.ts";

export const UsageRecordOrigin = Schema.Literals(["transcript", "sdkResult", "otel"]);
export type UsageRecordOrigin = typeof UsageRecordOrigin.Type;

export const UsageRecordSource = Schema.Literals([
  "thread",
  "coordinator",
  "subagent",
  "dispatch",
  "terminal",
  "textGeneration",
  "unknown",
]);
export type UsageRecordSource = typeof UsageRecordSource.Type;

export const UsageTokenSplit = Schema.Struct({
  /** Fresh, uncached input only. */
  input: NonNegativeInt,
  cacheWrite5m: NonNegativeInt,
  cacheWrite1h: NonNegativeInt,
  cacheRead: NonNegativeInt,
  /** Includes reasoning. */
  output: NonNegativeInt,
  /** Subset of `output`; never add it again. */
  reasoning: NonNegativeInt,
});
export type UsageTokenSplit = typeof UsageTokenSplit.Type;

export const UsageRecord = Schema.Struct({
  provider: UsageProviderKind,
  /** `(provider, requestId)` is unique per ledger. */
  requestId: Schema.String,
  at: Schema.DateTimeUtc,
  model: Schema.String,
  /** The provider's own session id. */
  sessionId: Schema.NullOr(Schema.String),
  /** Claude and Codex only; null when no alias or binding applies. */
  accountKey: Schema.NullOr(AccountKey),
  /**
   * First 16 hex of SHA-256 over `<account id>:<organization id or none>`, because an
   * `AccountKey` is one login in one organization.
   */
  providerAccountHash: Schema.NullOr(Schema.String),
  providerInstanceId: Schema.NullOr(ProviderInstanceId),
  /** The machine that recorded the request. */
  environmentId: EnvironmentId,
  origin: UsageRecordOrigin,
  source: UsageRecordSource,
  projectId: Schema.NullOr(ProjectId),
  threadId: Schema.NullOr(ThreadId),
  /** Initiative slug. */
  initiative: Schema.NullOr(Schema.String),
  /** Working folder with the home directory written `~`; set only when `projectId` is null. */
  folder: Schema.NullOr(Schema.String),
  tokens: UsageTokenSplit,
  costUsd: Schema.Number,
  costSource: UsageCostSource,
});
export type UsageRecord = typeof UsageRecord.Type;

/** @public Group key for a null value, such as no account or no initiative. */
export const USAGE_GROUP_NONE = "none";
/** @public Group key for the sum of the groups beyond a limit. */
export const USAGE_GROUP_OTHER = "other";
/** @public */
export const USAGE_LEDGER_GROUP_LIMIT = 200;
/** @public */
export const USAGE_LEDGER_SERIES_LIMIT = 20;

/** `session` serves detail views only; the Group by control offers the others. */
export const UsageGroupBy = Schema.Literals([
  "account",
  "model",
  "machine",
  "project",
  "thread",
  "initiative",
  "source",
  "day",
  "session",
]);
export type UsageGroupBy = typeof UsageGroupBy.Type;

export const UsageLedgerFilter = Schema.Struct({
  /** `AccountKey` values or `USAGE_GROUP_NONE`. */
  accountKeys: Schema.optional(Schema.Array(Schema.String)),
  models: Schema.optional(Schema.Array(Schema.String)),
  environmentIds: Schema.optional(Schema.Array(EnvironmentId)),
  projectIds: Schema.optional(Schema.Array(Schema.String)),
  threadIds: Schema.optional(Schema.Array(Schema.String)),
  initiatives: Schema.optional(Schema.Array(Schema.String)),
  sources: Schema.optional(Schema.Array(UsageRecordSource)),
  sessionIds: Schema.optional(Schema.Array(Schema.String)),
});
export type UsageLedgerFilter = typeof UsageLedgerFilter.Type;

export const UsageLedgerQuery = Schema.Struct({
  start: Schema.DateTimeUtc,
  end: Schema.DateTimeUtc,
  bucket: Schema.Literals(["hour", "day"]),
  groupBy: UsageGroupBy,
  filter: UsageLedgerFilter,
  /** Also total the equally long period just before `start`. */
  compareWithPrevious: Schema.Boolean,
});
export type UsageLedgerQuery = typeof UsageLedgerQuery.Type;

const NonNegativeUsd = Schema.Number.check(Schema.isGreaterThanOrEqualTo(0));

/** The five sum to `UsageTotals.costUsd`; `other` is the part with no per-category split. */
export const UsageCostByType = Schema.Struct({
  input: NonNegativeUsd,
  cacheRead: NonNegativeUsd,
  cacheWrite: NonNegativeUsd,
  output: NonNegativeUsd,
  other: NonNegativeUsd,
});
export type UsageCostByType = typeof UsageCostByType.Type;

export const UsageTotals = Schema.Struct({
  tokens: UsageTokenSplit,
  costUsd: Schema.Number,
  /** Absent from a peer that predates the split. */
  costByType: Schema.optional(UsageCostByType),
  requests: NonNegativeInt,
  unpricedRequests: NonNegativeInt,
  sessions: NonNegativeInt,
  /** Sum over sessions of last request time minus first request time. */
  activeHours: Schema.Number,
});
export type UsageTotals = typeof UsageTotals.Type;

export const UsageLedgerGroup = Schema.Struct({
  /**
   * The grouped value (account key, model, environment, project, thread, initiative slug, source,
   * ISO day or session id), `USAGE_GROUP_NONE` or `USAGE_GROUP_OTHER`.
   */
  key: Schema.String,
  /** Set for thread, project, machine, session and folder groups; clients label the rest. */
  label: Schema.NullOr(Schema.String),
  totals: UsageTotals,
  /** Thread and session groups only, as is `compactions`. */
  latestContextTokens: Schema.NullOr(NonNegativeInt),
  compactions: Schema.NullOr(NonNegativeInt),
});
export type UsageLedgerGroup = typeof UsageLedgerGroup.Type;

export const UsageSeriesPoint = Schema.Struct({
  bucketStart: Schema.DateTimeUtc,
  values: Schema.Array(
    Schema.Struct({ key: Schema.String, costUsd: Schema.Number, tokens: NonNegativeInt }),
  ),
});
export type UsageSeriesPoint = typeof UsageSeriesPoint.Type;

export const UsageLedgerResult = Schema.Struct({
  totals: UsageTotals,
  previousTotals: Schema.NullOr(UsageTotals),
  /** At most `USAGE_LEDGER_GROUP_LIMIT` plus `other`, ordered by cost. */
  groups: Schema.Array(UsageLedgerGroup),
  /**
   * Every group when there are at most `USAGE_LEDGER_SERIES_LIMIT`, else the top ones by cost
   * plus `other`.
   */
  series: Schema.Array(UsageSeriesPoint),
  oldestRecordAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type UsageLedgerResult = typeof UsageLedgerResult.Type;

export const UsageLedgerStatus = Schema.Struct({
  state: Schema.Literals(["ready", "backfilling", "unavailable"]),
  reason: Schema.NullOr(Schema.Literals(["newerFormat", "openFailed"])),
  lastIngestAt: Schema.NullOr(Schema.DateTimeUtc),
  otelReceiver: Schema.Literals(["listening", "off", "failed"]),
});
export type UsageLedgerStatus = typeof UsageLedgerStatus.Type;

/** Same words as `LimitPace` in `@t3tools/shared/usageLimits`. */
export const UsagePace = Schema.Literals(["ahead", "on", "under"]);
export type UsagePace = typeof UsagePace.Type;

export const UsageWindowForecast = Schema.Struct({
  /** `ServerProviderUsageWindow.id`. */
  windowId: Schema.String,
  kind: ServerProviderUsageWindow.fields.kind,
  label: Schema.String,
  /** 0 to 100. */
  usedPercent: Schema.Number,
  resetsAt: Schema.NullOr(Schema.DateTimeUtc),
  windowDurationMins: Schema.NullOr(NonNegativeInt),
  observedAt: Schema.DateTimeUtc,
  /** `observedAt` is older than 15 minutes. */
  stale: Schema.Boolean,
  /** Used-percent points per hour over the last 60 minutes of samples in this window period. */
  pointsPerHour: Schema.NullOr(Schema.Number),
  pace: Schema.NullOr(UsagePace),
  /** Set only when before `resetsAt`. */
  runsOutAt: Schema.NullOr(Schema.DateTimeUtc),
  /** Set only when the window does not run out before `resetsAt`. */
  unusedAtResetPercent: Schema.NullOr(Schema.Number),
});
export type UsageWindowForecast = typeof UsageWindowForecast.Type;

export const ConfirmedLimit = Schema.Struct({
  accountKey: AccountKey,
  windowId: Schema.NullOr(Schema.String),
  modelIds: Schema.NullOr(Schema.Array(Schema.String)),
  until: Schema.DateTimeUtc,
  confirmedAt: Schema.DateTimeUtc,
});
export type ConfirmedLimit = typeof ConfirmedLimit.Type;

export const ExpiredAllowance = Schema.Struct({
  accountKey: AccountKey,
  resetsAt: Schema.DateTimeUtc,
  leftPercent: ServerProviderUsageWindow.fields.usedPercent,
  sampleAgeMs: NonNegativeInt,
});
export type ExpiredAllowance = typeof ExpiredAllowance.Type;

export const UsageAccountReading = Schema.Struct({
  accountKey: AccountKey,
  providerInstanceIds: Schema.Array(ProviderInstanceId),
  windows: Schema.Array(UsageWindowForecast),
  confirmedLimits: Schema.optionalKey(Schema.Array(ConfirmedLimit)),
  limitedUntil: Schema.NullOr(Schema.DateTimeUtc),
  /** Sessions with a request in the last 10 minutes. */
  activeSessions: NonNegativeInt,
  lastReadingAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type UsageAccountReading = typeof UsageAccountReading.Type;

export const UsageConsumerKind = Schema.Literals([
  "initiative",
  "coordinator",
  "thread",
  "terminal",
  "textGeneration",
  "unknown",
]);
export type UsageConsumerKind = typeof UsageConsumerKind.Type;

export const UsageConsumer = Schema.Struct({
  kind: UsageConsumerKind,
  /** Initiative slug, thread id or folder; the kind itself for `textGeneration` and `unknown`. */
  key: Schema.String,
  label: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(ThreadId),
  initiative: Schema.NullOr(Schema.String),
});
export type UsageConsumer = typeof UsageConsumer.Type;

export const UsageActivityRow = Schema.Struct({
  consumer: UsageConsumer,
  accounts: Schema.Array(
    Schema.Struct({
      accountKey: AccountKey,
      /** Cost on this account since its current 5-hour window began. */
      windowCostUsd: Schema.Number,
      /** Cost on this account over the last 60 minutes. */
      costPerHourUsd: Schema.Number,
    }),
  ),
  activeSessions: NonNegativeInt,
});
export type UsageActivityRow = typeof UsageActivityRow.Type;

export const UsageActivityResult = Schema.Struct({
  windows: Schema.Array(
    Schema.Struct({
      accountKey: AccountKey,
      windowStart: Schema.DateTimeUtc,
      windowEnd: Schema.DateTimeUtc,
    }),
  ),
  rows: Schema.Array(UsageActivityRow),
});
export type UsageActivityResult = typeof UsageActivityResult.Type;

export const UsageWindowQuery = Schema.Struct({ accountKey: AccountKey, windowId: Schema.String });
export type UsageWindowQuery = typeof UsageWindowQuery.Type;

export const UsageWindowResult = Schema.Struct({
  accountKey: AccountKey,
  windowId: Schema.String,
  /** `resetsAt` minus `windowDurationMins` of the current period. */
  since: Schema.DateTimeUtc,
  until: Schema.NullOr(Schema.DateTimeUtc),
  /** First sample in the period. */
  startUsedPercent: Schema.NullOr(Schema.Number),
  /** Newest sample. */
  currentUsedPercent: Schema.NullOr(Schema.Number),
  observedAt: Schema.NullOr(Schema.DateTimeUtc),
  contributors: Schema.Array(
    Schema.Struct({ consumer: UsageConsumer, costUsd: Schema.Number, tokens: NonNegativeInt }),
  ),
});
export type UsageWindowResult = typeof UsageWindowResult.Type;

export const UsageReadRequest = Schema.Union([
  Schema.TaggedStruct("ledger", { query: UsageLedgerQuery }),
  Schema.TaggedStruct("accounts", {
    /** Readings are only kept current while a client is watching; agents ask for a re-read. */
    refreshStale: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct("activity", {}),
  Schema.TaggedStruct("window", { query: UsageWindowQuery }),
]);
export type UsageReadRequest = typeof UsageReadRequest.Type;

export const UsageReadBody = Schema.Union([
  Schema.TaggedStruct("ledger", { result: UsageLedgerResult }),
  Schema.TaggedStruct("accounts", { result: Schema.Array(UsageAccountReading) }),
  Schema.TaggedStruct("activity", { result: UsageActivityResult }),
  Schema.TaggedStruct("window", { result: UsageWindowResult }),
]);
export type UsageReadBody = typeof UsageReadBody.Type;

export const UsageMachineAnswer = Schema.Struct({
  expiredAllowance: Schema.optionalKey(Schema.Array(ExpiredAllowance)),
  environmentId: EnvironmentId,
  asOf: Schema.DateTimeUtc,
  status: UsageLedgerStatus,
  /** Carries the same tag as the request. */
  body: UsageReadBody,
});
export type UsageMachineAnswer = typeof UsageMachineAnswer.Type;

export const UsageReach = Schema.Literals(["machine", "fleet"]);
export type UsageReach = typeof UsageReach.Type;

/** `unsupported` is a peer without the `linkUsageRead` capability. */
export const UsageMachineState = Schema.Literals(["answered", "offline", "failed", "unsupported"]);
export type UsageMachineState = typeof UsageMachineState.Type;

export const UsageMachine = Schema.Struct({
  environmentId: EnvironmentId,
  /** Environment or peer link display name. */
  label: Schema.String,
  state: UsageMachineState,
  /** `asOf` when answered, else the link's `lastReachedAt`. */
  lastSeenAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type UsageMachine = typeof UsageMachine.Type;

export const UsageFleetRead = Schema.Struct({
  asOf: Schema.DateTimeUtc,
  /** True when any machine has not answered. */
  partial: Schema.Boolean,
  machines: Schema.Array(UsageMachine),
  answers: Schema.Array(UsageMachineAnswer),
});
export type UsageFleetRead = typeof UsageFleetRead.Type;

/** @public */
export const USAGE_TOOL_NAME = "usage_read";

export const UsageToolRange = Schema.Literals(["5h", "24h", "7d", "30d"]);
export type UsageToolRange = typeof UsageToolRange.Type;

export const UsageToolInput = Schema.Struct({
  /** Omit for every pool. */
  pool: Schema.optional(AccountPoolKey),
  /** 1 to 100; fills `headroomAt`. */
  headroomPercent: Schema.optional(Schema.Number),
  /** Fills `thread`. */
  threadId: Schema.optional(ThreadId),
  /** Fills `burning`. */
  burning: Schema.optional(Schema.Boolean),
  spend: Schema.optional(
    Schema.Struct({
      groupBy: Schema.Literals([
        "account",
        "model",
        "machine",
        "project",
        "thread",
        "initiative",
        "source",
        "day",
      ]),
      range: UsageToolRange,
      initiative: Schema.optional(Schema.String),
      threadId: Schema.optional(ThreadId),
    }),
  ),
});
export type UsageToolInput = typeof UsageToolInput.Type;

export const UsageToolWindow = Schema.Struct({
  kind: ServerProviderUsageWindow.fields.kind,
  label: Schema.String,
  usedPercent: Schema.Number,
  resetsAt: Schema.NullOr(Schema.DateTimeUtc),
  observedAt: Schema.DateTimeUtc,
  stale: Schema.Boolean,
  pace: Schema.NullOr(UsagePace),
  pointsPerHour: Schema.NullOr(Schema.Number),
  runsOutAt: Schema.NullOr(Schema.DateTimeUtc),
});
export type UsageToolWindow = typeof UsageToolWindow.Type;

export const UsageToolAccount = Schema.Struct({
  accountKey: AccountKey,
  label: Schema.NullOr(AccountLabel),
  state: Schema.Literals(["available", "limited", "signInNeeded", "unknown"]),
  limitedUntil: Schema.NullOr(Schema.DateTimeUtc),
  windows: Schema.Array(UsageToolWindow),
  activeSessions: NonNegativeInt,
});
export type UsageToolAccount = typeof UsageToolAccount.Type;

export const UsageToolPool = Schema.Struct({
  poolKey: AccountPoolKey,
  name: Schema.NullOr(AccountLabel),
  provider: AccountProvider,
  scope: AccountScope,
  coveredUntil: Schema.NullOr(Schema.DateTimeUtc),
  gap: Schema.NullOr(Schema.Struct({ start: Schema.DateTimeUtc, end: Schema.DateTimeUtc })),
  headroomAt: Schema.NullOr(Schema.DateTimeUtc),
  accounts: Schema.Array(UsageToolAccount),
});
export type UsageToolPool = typeof UsageToolPool.Type;

export const UsageToolBurning = Schema.Struct({
  consumer: UsageConsumer,
  poolKey: AccountPoolKey,
  windowSharePercent: Schema.Number,
  estimated: Schema.Literal(true),
  costPerHourUsd: Schema.Number,
  activeSessions: NonNegativeInt,
  pauseCandidate: Schema.Boolean,
  pauseCommand: Schema.NullOr(Schema.String),
});
export type UsageToolBurning = typeof UsageToolBurning.Type;

export const UsageToolThread = Schema.Struct({
  threadId: ThreadId,
  accountKey: Schema.NullOr(AccountKey),
  limitedUntil: Schema.NullOr(Schema.DateTimeUtc),
  /** Always false until threads can move between accounts. */
  canSwitch: Schema.Boolean,
  recoveryState: Schema.Literals(["none", "waitingForReset", "resumeScheduled"]),
});
export type UsageToolThread = typeof UsageToolThread.Type;

export const UsageToolSpendGroup = Schema.Struct({
  key: Schema.String,
  label: Schema.NullOr(Schema.String),
  totals: UsageTotals,
  costSource: Schema.Literals(["providerReported", "modelPriced", "unpriced", "mixed"]),
  /** Thread groups: delegated threads' requests, beside `totals`. Zero if none, null if unknown. */
  children: Schema.NullOr(UsageTotals),
});
export type UsageToolSpendGroup = typeof UsageToolSpendGroup.Type;

export const UsageToolAnswer = Schema.Struct({
  expiredAllowance: Schema.optionalKey(Schema.Array(ExpiredAllowance)),
  asOf: Schema.DateTimeUtc,
  partial: Schema.Boolean,
  missingMachines: Schema.Array(
    Schema.Struct({ label: Schema.String, lastSeenAt: Schema.NullOr(Schema.DateTimeUtc) }),
  ),
  /** Null when only spend was asked; `hint` then says how to get them. */
  pools: Schema.NullOr(Schema.Array(UsageToolPool)),
  hint: Schema.optionalKey(Schema.String),
  burning: Schema.NullOr(Schema.Array(UsageToolBurning)),
  thread: Schema.NullOr(UsageToolThread),
  spend: Schema.NullOr(
    Schema.Struct({
      range: UsageToolRange,
      groupBy: Schema.String,
      totals: UsageTotals,
      groups: Schema.Array(UsageToolSpendGroup),
    }),
  ),
});
export type UsageToolAnswer = typeof UsageToolAnswer.Type;
