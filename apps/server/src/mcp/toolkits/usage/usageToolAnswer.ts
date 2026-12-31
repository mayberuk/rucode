import type { AccountPoolBook } from "@t3tools/contracts/accountPools";
import type { AccountSwitchingSettings } from "@t3tools/contracts/accountSwitching";
import type { AccountKey, AccountPoolKey, AccountSignIn } from "@t3tools/contracts/accounts";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  USAGE_GROUP_NONE,
  USAGE_GROUP_OTHER,
  USAGE_LEDGER_GROUP_LIMIT,
  type ExpiredAllowance,
  type UsageAccountReading,
  type UsageLedgerGroup,
  type UsageLedgerQuery,
  type UsageReadRequest,
  type UsageToolAccount,
  type UsageToolBurning,
  type UsageToolInput,
  type UsageToolRange,
  type UsageToolSpendGroup,
  type UsageToolThread,
  type UsageTotals,
} from "@t3tools/contracts/usageLedger";
import {
  effectivePoolKey,
  mergeAccountFleet,
  type AccountFleet,
  type AccountFleetAccount,
  type AccountFleetPool,
} from "@t3tools/shared/accountRegistry";
import { canThreadSwitch, threadAccountChipData } from "@t3tools/shared/accountSwitching";
import {
  forecastPoolCoverage,
  headroomAt,
  limitedUntilFor,
  mergeAccountReadings,
  mergeActivity,
  mergeLedgerAnswers,
  pickPauseCandidate,
  resetPeriod,
} from "@t3tools/shared/usageInsights";
import { poolResolver } from "@t3tools/shared/accountPoolBook";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { AccountPoolStore } from "../../../accounts/pools/AccountPoolStore.ts";
import * as AccountRegistry from "../../../accounts/AccountRegistry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PluginCards from "../../../pluginCards/core/PluginCards.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as UsageFederation from "../../../usage/ledger/UsageFederation.ts";

const SPEND_GROUP_LIMIT = 20;
const RANGE_HOURS: Record<UsageToolRange, number> = {
  "5h": 5,
  "24h": 24,
  "7d": 7 * 24,
  "30d": 30 * 24,
};

const failure = (code: OrchestratorMcpFailure["code"], message: string) =>
  new OrchestratorMcpFailure({ code, message });

const read = (request: UsageReadRequest) =>
  UsageFederation.UsageFederation.pipe(
    Effect.flatMap((federation) => federation.read({ request, reach: "fleet" })),
  );

function accountState(
  account: AccountFleetAccount,
  reading: UsageAccountReading | undefined,
): UsageToolAccount["state"] {
  const statuses = account.signIns.map((signIn) => signIn.status);
  const dead = (status: (typeof statuses)[number]) =>
    status === "expired" || status === "signedOut" || status === "mismatch";
  if (statuses.length > 0 && statuses.every(dead)) return "signInNeeded";
  if (reading?.limitedUntil) return "limited";
  const unverified =
    statuses.includes("unknown") &&
    !statuses.some((status) => status === "signedIn" || status === "expiring");
  return unverified || !reading || reading.windows.length === 0 ? "unknown" : "available";
}

const toolAccount = (
  account: AccountFleetAccount,
  reading: UsageAccountReading | undefined,
): UsageToolAccount => ({
  accountKey: account.key,
  label: account.label,
  state: accountState(account, reading),
  limitedUntil: reading?.limitedUntil ?? null,
  windows: (reading?.windows ?? []).map((window) => ({
    kind: window.kind,
    label: window.label,
    usedPercent: window.usedPercent,
    resetsAt: window.resetsAt,
    observedAt: window.observedAt,
    stale: window.stale,
    pace: window.pace,
    pointsPerHour: window.pointsPerHour,
    runsOutAt: window.runsOutAt,
  })),
  activeSessions: reading?.activeSessions ?? 0,
});

function withPoolBook(fleet: AccountFleet, book: AccountPoolBook): AccountFleet {
  const resolve = poolResolver(book);
  const members = new Map<AccountPoolKey, Set<AccountKey>>();
  for (const row of book.memberships) {
    const pool = resolve(row.poolId);
    if (row.existence.removed || pool === undefined) continue;
    const keys = members.get(pool.id) ?? new Set<AccountKey>();
    keys.add(row.accountKey);
    members.set(pool.id, keys);
  }
  const local = new Map(fleet.accounts.map((account) => [account.key, account]));
  return {
    ...fleet,
    accounts: book.accounts
      .filter((account) => !account.existence.removed)
      .map(({ key, provider, owner, settings, existence }) => {
        const entry = local.get(key);
        const organizationId = owner === "personal" ? null : owner.slice(4);
        return {
          ...entry,
          key,
          provider,
          organizationId,
          scope: organizationId === null ? "personal" : "work",
          planKind: organizationId === null ? "individual" : "organization",
          plan: entry?.plan ?? null,
          label: settings.name,
          icon: settings.icon,
          color: settings.color,
          createdAt: entry?.createdAt ?? DateTime.makeUnsafe(existence.stamp.at),
          updatedAt: DateTime.makeUnsafe(settings.stamp.at),
          poolOverride: entry?.poolOverride ?? null,
          signIns: entry?.signIns ?? [],
        };
      }),
    pools: book.pools
      .filter((pool) => !pool.existence.removed)
      .map(({ id, provider, settings }) => {
        const organizationId = settings.owner?.startsWith("org:") ? settings.owner.slice(4) : null;
        return {
          key: id,
          provider,
          scope: organizationId === null ? "personal" : "work",
          organizationId,
          name: settings.name,
          nameUpdatedAt: DateTime.makeUnsafe(settings.stamp.at),
          accountKeys: [...(members.get(id) ?? [])],
        };
      }),
  };
}

const membersOf = (pool: AccountFleetPool, fleet: AccountFleet) => {
  const members = new Set(pool.accountKeys);
  return fleet.accounts.filter((account) => members.has(account.key));
};

const poolFleet = (pool: AccountFleetPool, fleet: AccountFleet): AccountFleet => ({
  ...fleet,
  accounts: membersOf(pool, fleet).map((account) => ({ ...account, poolOverride: pool.key })),
});

/** The pause command the dispatch plugin's live summary on this machine offers per initiative. */
const pauseCommands = Effect.gen(function* () {
  const cards = yield* PluginCards.PluginCards;
  const live = yield* cards.subscribeLive.pipe(
    Stream.runHead,
    // The stream holds back until the first live state exists.
    Effect.timeoutOption("2 seconds"),
    Effect.map(Option.flatten),
    Effect.orElseSucceed(() => Option.none()),
  );
  const candidates = Option.getOrUndefined(live)?.summary?.pauseCandidates ?? [];
  return new Map(
    candidates.flatMap((row) =>
      row.command === null ? [] : [[row.initiative, row.command] as const],
    ),
  );
});

const burningOn = Effect.fn("usageToolAnswer.burning")(function* (
  pools: ReadonlyArray<AccountFleetPool>,
  fleet: AccountFleet,
  readings: ReadonlyArray<UsageAccountReading>,
  now: DateTime.Utc,
) {
  const fleetRead = yield* read({ _tag: "activity" });
  const activity = mergeActivity(fleetRead.answers);
  const commands = yield* pauseCommands;
  const burning = pools.flatMap((pool): Array<UsageToolBurning> => {
    const keys = new Set(membersOf(pool, fleet).map((account) => account.key));
    const candidate = pickPauseCandidate(
      forecastPoolCoverage(pool, poolFleet(pool, fleet), readings, now),
      activity,
    );
    const rows = activity.rows.flatMap((row) => {
      const onPool = row.accounts.filter((account) => keys.has(account.accountKey));
      return onPool.length === 0
        ? []
        : [
            {
              row,
              windowCostUsd: onPool.reduce((sum, account) => sum + account.windowCostUsd, 0),
              costPerHourUsd: onPool.reduce((sum, account) => sum + account.costPerHourUsd, 0),
            },
          ];
    });
    const poolCost = rows.reduce((sum, entry) => sum + entry.windowCostUsd, 0);
    return rows
      .toSorted(
        (left, right) =>
          right.windowCostUsd - left.windowCostUsd || right.costPerHourUsd - left.costPerHourUsd,
      )
      .map(({ row: { consumer, activeSessions }, windowCostUsd, costPerHourUsd }) => ({
        consumer,
        poolKey: pool.key,
        windowSharePercent: poolCost === 0 ? 0 : (windowCostUsd / poolCost) * 100,
        estimated: true,
        costPerHourUsd,
        activeSessions,
        pauseCandidate: candidate?.kind === consumer.kind && candidate.key === consumer.key,
        pauseCommand: consumer.kind === "initiative" ? (commands.get(consumer.key) ?? null) : null,
      }));
  });
  return { fleetRead, burning };
});

const threadUsage = Effect.fn("usageToolAnswer.thread")(function* (
  threadId: ThreadId,
  signIns: ReadonlyArray<AccountSignIn>,
  switching: {
    /** This machine's; undefined before the registry has published. */
    readonly environmentId: EnvironmentId | undefined;
    readonly fleet: AccountFleet;
    readonly readings: ReadonlyArray<UsageAccountReading>;
    readonly settings: AccountSwitchingSettings;
    readonly now: DateTime.Utc;
  },
): Effect.fn.Return<
  UsageToolThread,
  OrchestratorMcpFailure,
  ThreadManagementService.ThreadManagementService | ProviderRegistry.ProviderRegistry
> {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const shell = yield* threads
    .getThreadShell(threadId)
    .pipe(Effect.mapError(() => failure("orchestration_error", "Unable to read the thread.")));
  if (shell === null) return yield* failure("thread_not_found", `No thread ${threadId}.`);
  const signIn = signIns.find((entry) => entry.instanceId === shell.providerInstanceId);
  const provider = (yield* providers.getProviders).find(
    (entry) => entry.instanceId === shell.providerInstanceId,
  );
  const recovery = shell.limitRecovery;
  const limitFailed = shell.lastErrorClass === "usage_limit";
  const resumes =
    recovery?.autoResume === true &&
    recovery.runId === shell.latestRunId &&
    recovery.resetAt === shell.usageLimitResetAt;
  const { environmentId, now } = switching;
  const chip =
    environmentId === undefined
      ? null
      : threadAccountChipData({
          ...switching,
          environmentId,
          instanceId: shell.providerInstanceId,
          isDraft: false,
          mode: shell.accountMode,
          lastRunEndedAt: shell.latestRunCompletedAt ?? null,
        });
  const accountKey = signIn?.observedAccountKey ?? signIn?.accountKey ?? null;
  const reading = switching.readings.find((entry) => entry.accountKey === accountKey);
  return {
    threadId,
    accountKey,
    limitedUntil: limitedUntilFor(provider?.usageLimits, now, reading?.confirmedLimits),
    canSwitch: chip !== null && canThreadSwitch({ chip }),
    recoveryState: !limitFailed ? "none" : resumes ? "resumeScheduled" : "waitingForReset",
  };
});

const addTotals = (left: UsageTotals, right: UsageTotals): UsageTotals => ({
  tokens: {
    input: left.tokens.input + right.tokens.input,
    cacheWrite5m: left.tokens.cacheWrite5m + right.tokens.cacheWrite5m,
    cacheWrite1h: left.tokens.cacheWrite1h + right.tokens.cacheWrite1h,
    cacheRead: left.tokens.cacheRead + right.tokens.cacheRead,
    output: left.tokens.output + right.tokens.output,
    reasoning: left.tokens.reasoning + right.tokens.reasoning,
  },
  costUsd: left.costUsd + right.costUsd,
  requests: left.requests + right.requests,
  unpricedRequests: left.unpricedRequests + right.unpricedRequests,
  sessions: left.sessions + right.sessions,
  activeHours: left.activeHours + right.activeHours,
});

const NO_TOTALS: UsageTotals = {
  tokens: {
    input: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    cacheRead: 0,
    output: 0,
    reasoning: 0,
  },
  costUsd: 0,
  requests: 0,
  unpricedRequests: 0,
  sessions: 0,
  activeHours: 0,
};

// The ledger result does not say who priced a request, so a fully priced group reads as an estimate.
const costSource = ({
  requests,
  unpricedRequests,
}: UsageTotals): UsageToolSpendGroup["costSource"] =>
  unpricedRequests === 0 ? "modelPriced" : unpricedRequests < requests ? "mixed" : "unpriced";

/** `groups` arrive ordered by cost with `other` last; the cap folds the rest so sums still hold. */
function capGroups(groups: ReadonlyArray<UsageLedgerGroup>): ReadonlyArray<UsageLedgerGroup> {
  if (groups.length <= SPEND_GROUP_LIMIT) return groups;
  const rest = groups.slice(SPEND_GROUP_LIMIT - 1);
  return [
    ...groups.slice(0, SPEND_GROUP_LIMIT - 1),
    {
      key: USAGE_GROUP_OTHER,
      label: null,
      totals: rest.reduce((sum, group) => addTotals(sum, group.totals), NO_TOTALS),
      latestContextTokens: null,
      compactions: null,
    },
  ];
}

// A task sent to a linked machine has no local child thread, only its thread id there.
const delegatedToLinkedMachines = (
  threads: ThreadManagementService.ThreadManagementService["Service"],
  threadId: ThreadId,
) =>
  threads
    .getThreadRecords(threadId, ["subagents"])
    .pipe(
      Effect.map(({ subagents }) =>
        subagents.flatMap((task) =>
          task.origin === "app_owned" && task.remoteChild !== undefined
            ? [task.remoteChild.threadId]
            : [],
        ),
      ),
    );

const spendFor = Effect.fn("usageToolAnswer.spend")(function* (
  spend: NonNullable<UsageToolInput["spend"]>,
  now: DateTime.Utc,
) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const query: UsageLedgerQuery = {
    start: DateTime.subtract(now, { hours: RANGE_HOURS[spend.range] }),
    end: now,
    bucket: RANGE_HOURS[spend.range] <= 24 ? "hour" : "day",
    groupBy: spend.groupBy,
    filter: {
      ...(spend.initiative === undefined ? {} : { initiatives: [spend.initiative] }),
      ...(spend.threadId === undefined ? {} : { threadIds: [spend.threadId] }),
    },
    compareWithPrevious: false,
  };
  const fleetRead = yield* read({ _tag: "ledger", query });
  const result = mergeLedgerAnswers(fleetRead.answers);
  const groups = capGroups(result.groups);

  // A thread this server cannot read, such as one that ran on a peer, has no known delegates.
  const delegates = new Map<string, ReadonlyArray<ThreadId>>();
  if (spend.groupBy === "thread") {
    yield* Effect.forEach(
      groups.filter(({ key }) => key !== USAGE_GROUP_NONE && key !== USAGE_GROUP_OTHER),
      ({ key }) =>
        Effect.all([
          threads.listAppOwnedChildThreadIds(ThreadId.make(key)),
          delegatedToLinkedMachines(threads, ThreadId.make(key)),
        ]).pipe(
          Effect.map(([local, linked]) => delegates.set(key, [...local, ...linked])),
          Effect.ignore({ log: "Debug" }),
        ),
      { concurrency: 4, discard: true },
    );
  }
  // Chunked to the ledger's group limit, so no delegated thread folds into `other`.
  const childReads = yield* Effect.forEach(
    Arr.chunksOf([...new Set([...delegates.values()].flat())], USAGE_LEDGER_GROUP_LIMIT),
    (threadIds) =>
      read({
        _tag: "ledger",
        query: { ...query, filter: { ...query.filter, threadIds } },
      }),
  );
  const childTotals = new Map(
    childReads
      .flatMap((childRead) => mergeLedgerAnswers(childRead.answers).groups)
      .map((group) => [group.key, group.totals]),
  );

  return {
    fleetReads: [fleetRead, ...childReads],
    spend: {
      range: spend.range,
      groupBy: spend.groupBy,
      totals: result.totals,
      groups: groups.map((group): UsageToolSpendGroup => {
        const children = delegates.get(group.key);
        return {
          key: group.key,
          label: group.label,
          totals: group.totals,
          costSource: costSource(group.totals),
          children:
            children === undefined
              ? null
              : children.reduce(
                  (sum, id) => addTotals(sum, childTotals.get(id) ?? NO_TOTALS),
                  NO_TOTALS,
                ),
        };
      }),
    },
  };
});

export const usageToolAnswer = Effect.fn("usageToolAnswer")(function* (input: UsageToolInput) {
  const percent = input.headroomPercent;
  if (percent !== undefined && !(percent >= 1 && percent <= 100)) {
    return yield* failure("invalid_request", "headroomPercent takes 1 to 100.");
  }
  const registry = yield* AccountRegistry.AccountRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const { accountSwitching: settings } = yield* serverSettings.getSettings.pipe(
    Effect.mapError(() => failure("orchestration_error", "Unable to read the switching rules.")),
  );
  const snapshot = yield* registry.subscribe().pipe(Stream.runHead);
  const legacyFleet = mergeAccountFleet(Option.toArray(snapshot));
  const poolStore = yield* Effect.serviceOption(AccountPoolStore);
  const poolSnapshot = Option.isSome(poolStore) ? yield* poolStore.value.read : undefined;
  const fleet =
    poolSnapshot?.state === "ready" || poolSnapshot?.state === "readOnly"
      ? withPoolBook(legacyFleet, poolSnapshot.book)
      : {
          ...legacyFleet,
          pools: legacyFleet.pools.map((pool) => ({
            ...pool,
            accountKeys: legacyFleet.accounts
              .filter((account) => effectivePoolKey(account) === pool.key)
              .map((account) => account.key),
          })),
        };
  const pools =
    input.pool === undefined ? fleet.pools : fleet.pools.filter((pool) => pool.key === input.pool);
  if (input.pool !== undefined && pools.length === 0) {
    return yield* failure(
      "invalid_request",
      `No pool ${input.pool}. Pools: ${fleet.pools.map((pool) => pool.key).join(", ") || "none"}.`,
    );
  }
  const now = yield* DateTime.now;

  // Limit windows are long and a spend question does not need them.
  const spendOnly =
    input.spend !== undefined &&
    input.pool === undefined &&
    percent === undefined &&
    !input.burning &&
    input.threadId === undefined;
  const hints = [
    ...(spendOnly
      ? [
          "No limit windows on a spend-only call. Omit `spend` for every pool, or pass `pool` beside it for one.",
        ]
      : []),
    ...(input.spend?.groupBy === "thread"
      ? [
          "Group `none` is spend with no thread, such as dispatch's workers and reviews; group by `initiative` to see whose it is.",
        ]
      : []),
  ];
  const accountsRead = yield* read({ _tag: "accounts", refreshStale: !spendOnly });
  const readings = mergeAccountReadings(accountsRead.answers);
  const burning = input.burning ? yield* burningOn(pools, fleet, readings, now) : null;
  const spend = input.spend ? yield* spendFor(input.spend, now) : null;
  const machineRegistry = Option.getOrUndefined(snapshot);
  const thread = input.threadId
    ? yield* threadUsage(input.threadId, machineRegistry?.signIns ?? [], {
        environmentId: machineRegistry?.environmentId,
        fleet,
        readings,
        settings,
        now,
      })
    : null;

  const reads = [
    accountsRead,
    ...(burning ? [burning.fleetRead] : []),
    ...(spend?.fleetReads ?? []),
  ];
  // A machine that missed any one of the views is missing from part of this answer.
  const missing = new Map(
    reads
      .flatMap((fleetRead) => fleetRead.machines)
      .filter((machine) => machine.state !== "answered")
      .map((machine) => [
        machine.environmentId,
        { label: machine.label, lastSeenAt: machine.lastSeenAt },
      ]),
  );

  const expired = new Map<string, ExpiredAllowance>();
  const observedAt = (week: ExpiredAllowance) => week.resetsAt.epochMilliseconds - week.sampleAgeMs;
  const selected =
    input.pool === undefined
      ? null
      : new Set(membersOf(pools[0]!, fleet).map((account) => account.key));
  for (const answer of spendOnly ? [] : accountsRead.answers) {
    for (const week of answer.expiredAllowance ?? []) {
      if (selected && !selected.has(week.accountKey)) continue;
      const key = `${week.accountKey}:${resetPeriod(week.resetsAt)}`;
      const previous = expired.get(key);
      if (!previous || observedAt(week) > observedAt(previous)) expired.set(key, week);
    }
  }

  return {
    asOf: now,
    ...(expired.size > 0 ? { expiredAllowance: [...expired.values()] } : {}),
    partial: missing.size > 0 || reads.some((fleetRead) => fleetRead.partial),
    missingMachines: [...missing.values()],
    pools: spendOnly
      ? null
      : pools.map((pool) => {
          const scoped = poolFleet(pool, fleet);
          const coverage = forecastPoolCoverage(pool, scoped, readings, now);
          return {
            poolKey: pool.key,
            name: pool.name,
            provider: pool.provider,
            scope: pool.scope,
            coveredUntil: coverage.coveredUntil,
            gap: coverage.gap,
            headroomAt:
              percent === undefined ? null : headroomAt(pool, scoped, readings, percent, now),
            accounts: scoped.accounts.map((account) =>
              toolAccount(
                account,
                readings.find((reading) => reading.accountKey === account.key),
              ),
            ),
          };
        }),
    ...(hints.length > 0 ? { hint: hints.join(" ") } : {}),
    burning: burning?.burning ?? null,
    thread,
    spend: spend?.spend ?? null,
  };
});
