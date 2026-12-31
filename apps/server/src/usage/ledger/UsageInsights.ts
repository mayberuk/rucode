import type { AccountKey } from "@t3tools/contracts/accounts";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import {
  USAGE_GROUP_NONE,
  USAGE_GROUP_OTHER,
  UsageRecordSource,
  type UsageAccountReading,
  type UsageActivityResult,
  type UsageActivityRow,
  type UsageConsumer,
  type UsageConsumerKind,
  type UsageGroupBy,
  type UsageLedgerFilter,
  type UsageLedgerGroup,
  type UsageLedgerQuery,
  type UsageLedgerResult,
  type UsageMachineAnswer,
  type UsageReadBody,
  type UsageReadRequest,
  type UsageTotals,
  type UsageWindowQuery,
  type UsageWindowResult,
} from "@t3tools/contracts/usageLedger";
import {
  forecastWindow,
  limitedUntilFor,
  USAGE_PACE_LOOKBACK_MINUTES,
} from "@t3tools/shared/usageInsights";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as AccountRegistry from "../../accounts/AccountRegistry.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ConfirmedLimits from "./ConfirmedLimits.ts";
import * as UsageLedgerStore from "./UsageLedgerStore.ts";

const MINUTE_MS = 60_000;
const ACTIVE_SESSION_MINUTES = 10;
const COST_RATE_MINUTES = 60;

export class UsageInsights extends Context.Service<
  UsageInsights,
  {
    /** Answers for this machine alone; it never ingests, so the answer is as fresh as the ledger. */
    readonly read: (
      request: UsageReadRequest,
    ) => Effect.Effect<UsageMachineAnswer, UsageLedgerStore.UsageLedgerStoreError>;
  }
>()("t3/usage/ledger/UsageInsights") {}

interface CurrentWindow {
  readonly window: ServerProviderUsageWindow;
  readonly limits: ServerProviderUsageLimits;
  readonly observedAt: DateTime.Utc;
}

interface BoundAccount {
  readonly accountKey: AccountKey;
  readonly instanceIds: ReadonlyArray<ProviderInstanceId>;
  readonly windows: ReadonlyMap<string, CurrentWindow>;
}

interface ConsumerTotals {
  readonly consumer: UsageConsumer;
  readonly totals: UsageTotals;
}

const parseUtc = (iso: string) => Option.getOrNull(Option.map(DateTime.make(iso), DateTime.toUtc));

const minutesBefore = (now: DateTime.Utc, minutes: number) =>
  DateTime.makeUnsafe(DateTime.toEpochMillis(now) - minutes * MINUTE_MS);

const tokenCount = ({ tokens }: UsageTotals) =>
  tokens.input + tokens.cacheWrite5m + tokens.cacheWrite1h + tokens.cacheRead + tokens.output;

const consumer = (
  kind: UsageConsumerKind,
  key: string,
  fields: Partial<Pick<UsageConsumer, "label" | "threadId" | "initiative">> = {},
): UsageConsumer => ({ kind, key, label: null, threadId: null, initiative: null, ...fields });

const consumerId = ({ kind, key }: UsageConsumer) => `${kind}\0${key}`;

const sourcesExcept = (...excluded: ReadonlyArray<UsageRecordSource>) =>
  UsageRecordSource.literals.filter((source) => !excluded.includes(source));

/**
 * Attribution rule 7 as six disjoint ledger queries whose union is every record: the store groups
 * by one column, and a consumer depends on initiative, source, thread and folder together.
 */
const CONSUMER_PARTITIONS: ReadonlyArray<{
  readonly groupBy: UsageGroupBy;
  readonly filter: UsageLedgerFilter;
  readonly consumer: (group: UsageLedgerGroup) => UsageConsumer | null;
}> = [
  {
    groupBy: "initiative",
    filter: {},
    consumer: ({ key }) =>
      key === USAGE_GROUP_NONE ? null : consumer("initiative", key, { initiative: key }),
  },
  {
    groupBy: "thread",
    filter: { initiatives: [USAGE_GROUP_NONE], sources: ["coordinator"] },
    consumer: ({ key }) =>
      key === USAGE_GROUP_NONE
        ? consumer("coordinator", "coordinator")
        : consumer("coordinator", key, { threadId: ThreadId.make(key) }),
  },
  {
    groupBy: "thread",
    filter: { initiatives: [USAGE_GROUP_NONE], sources: sourcesExcept("coordinator") },
    consumer: ({ key }) =>
      key === USAGE_GROUP_NONE ? null : consumer("thread", key, { threadId: ThreadId.make(key) }),
  },
  {
    groupBy: "source",
    filter: {
      initiatives: [USAGE_GROUP_NONE],
      threadIds: [USAGE_GROUP_NONE],
      sources: ["textGeneration"],
    },
    consumer: () => consumer("textGeneration", "textGeneration"),
  },
  {
    // Keys are project ids, or folders, which the store labels with themselves.
    groupBy: "project",
    filter: {
      initiatives: [USAGE_GROUP_NONE],
      threadIds: [USAGE_GROUP_NONE],
      sources: ["terminal"],
    },
    consumer: ({ key, label }) =>
      key === USAGE_GROUP_NONE
        ? consumer("terminal", "terminal")
        : consumer("terminal", key, { label }),
  },
  {
    groupBy: "source",
    filter: {
      initiatives: [USAGE_GROUP_NONE],
      threadIds: [USAGE_GROUP_NONE],
      sources: sourcesExcept("coordinator", "textGeneration", "terminal"),
    },
    consumer: () => consumer("unknown", "unknown"),
  },
];

const ZERO_TOTALS: UsageTotals = {
  tokens: { input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0, reasoning: 0 },
  costUsd: 0,
  requests: 0,
  unpricedRequests: 0,
  sessions: 0,
  activeHours: 0,
};

const emptyWindow = (query: UsageWindowQuery, now: DateTime.Utc): UsageWindowResult => ({
  accountKey: query.accountKey,
  windowId: query.windowId,
  since: now,
  until: null,
  startUsedPercent: null,
  currentUsedPercent: null,
  observedAt: null,
  contributors: [],
});

const emptyBody = (request: UsageReadRequest, now: DateTime.Utc): UsageReadBody => {
  switch (request._tag) {
    case "ledger":
      return {
        _tag: "ledger",
        result: {
          totals: ZERO_TOTALS,
          previousTotals: request.query.compareWithPrevious ? ZERO_TOTALS : null,
          groups: [],
          series: [],
          oldestRecordAt: null,
        },
      };
    case "accounts":
      return { _tag: "accounts", result: [] };
    case "activity":
      return { _tag: "activity", result: { windows: [], rows: [] } };
    case "window":
      return { _tag: "window", result: emptyWindow(request.query, now) };
  }
};

/** The current period of a window, when its reading says when it began and it has not reset yet. */
const currentPeriod = (window: ServerProviderUsageWindow, now: DateTime.Utc) => {
  const end = window.resetsAt === undefined ? null : parseUtc(window.resetsAt);
  if (end === null || !window.windowDurationMins || !DateTime.isGreaterThan(end, now)) return null;
  return { start: minutesBefore(end, window.windowDurationMins), end };
};

const folderName = (folder: string) =>
  folder.split(/[\\/]/).findLast((part) => part !== "") ?? null;

const make = Effect.gen(function* () {
  const store = yield* UsageLedgerStore.UsageLedgerStore;
  const confirmations = yield* ConfirmedLimits.ConfirmedLimits;
  const accountRegistry = yield* AccountRegistry.AccountRegistry;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const environment = yield* ServerEnvironment.ServerEnvironment;

  const withoutLabels = (lookup: string) => (cause: unknown) =>
    Effect.logWarning("Could not read usage labels", { lookup, cause }).pipe(
      Effect.as(new Map<string, string>()),
    );

  const threadTitles = Effect.fn("UsageInsights.threadTitles")(
    function* (threadIds: ReadonlyArray<string>) {
      if (threadIds.length === 0) return new Map<string, string>();
      const titles = yield* projections.getThreadTitles(
        [...new Set(threadIds)].map((id) => ThreadId.make(id)),
      );
      return new Map<string, string>(Object.entries(titles));
    },
    (effect) => Effect.catch(effect, withoutLabels("thread")),
  );

  const projectTitles = Effect.fn("UsageInsights.projectTitles")(
    function* (projectIds: ReadonlyArray<string>) {
      if (projectIds.length === 0) return new Map<string, string>();
      const rows = yield* projects.list({
        projectIds: [...new Set(projectIds)].map((id) => ProjectId.make(id)),
        includeDeleted: true,
      });
      return new Map<string, string>(rows.map((row) => [row.projectId, row.title]));
    },
    (effect) => Effect.catch(effect, withoutLabels("project")),
  );

  const machineLabels = Effect.fn("UsageInsights.machineLabels")(function* (
    environmentIds: ReadonlyArray<string>,
  ) {
    const descriptor = yield* environment.getDescriptor;
    return new Map<string, string>(
      environmentIds.includes(descriptor.environmentId)
        ? [[descriptor.environmentId, descriptor.label]]
        : [],
    );
  });

  const sessionLabels = Effect.fn("UsageInsights.sessionLabels")(
    function* (since: DateTime.Utc, sessionIds: ReadonlyArray<string>) {
      const wanted = new Set(sessionIds);
      const sessions = (yield* store.sessionsActiveSince(since)).filter((session) =>
        wanted.has(session.sessionId),
      );
      const titles = yield* threadTitles(sessions.flatMap((session) => session.threadId ?? []));
      const labels = new Map<string, string>();
      for (const session of sessions) {
        const label =
          (session.threadId === null ? undefined : titles.get(session.threadId)) ??
          (session.folder === null ? null : folderName(session.folder));
        if (label !== null && !labels.has(session.sessionId)) labels.set(session.sessionId, label);
      }
      return labels;
    },
    (effect) => Effect.catch(effect, withoutLabels("session")),
  );

  const ledgerLabels =
    (query: UsageLedgerQuery): UsageLedgerStore.UsageLedgerLabelResolver =>
    (groupBy, keys) => {
      switch (groupBy) {
        case "thread":
          return threadTitles(keys);
        case "project":
          return projectTitles(keys);
        case "machine":
          return machineLabels(keys);
        case "session":
          return sessionLabels(query.start, keys);
      }
    };

  const labelConsumers = Effect.fn("UsageInsights.labelConsumers")(function* (
    consumers: ReadonlyArray<UsageConsumer>,
  ) {
    const unlabelledProject = (entry: UsageConsumer) =>
      entry.kind === "terminal" && entry.label === null;
    const [threads, projectNames] = yield* Effect.all([
      threadTitles(consumers.flatMap((entry) => entry.threadId ?? [])),
      projectTitles(consumers.filter(unlabelledProject).map((entry) => entry.key)),
    ]);
    return consumers.map((entry): UsageConsumer => {
      if (entry.threadId !== null) return { ...entry, label: threads.get(entry.threadId) ?? null };
      if (unlabelledProject(entry)) return { ...entry, label: projectNames.get(entry.key) ?? null };
      return entry;
    });
  });

  const consumerTotals = Effect.fn("UsageInsights.consumerTotals")(function* (
    accountKey: AccountKey,
    start: DateTime.Utc,
    end: DateTime.Utc,
  ) {
    const results = yield* Effect.forEach(CONSUMER_PARTITIONS, (partition) =>
      store.query({
        start,
        end,
        bucket: "hour",
        groupBy: partition.groupBy,
        filter: { ...partition.filter, accountKeys: [accountKey] },
        compareWithPrevious: false,
      }),
    );
    return CONSUMER_PARTITIONS.flatMap((partition, index) =>
      results[index]!.groups.flatMap((group): ReadonlyArray<ConsumerTotals> => {
        // Past the store's group limit the rest has no single consumer to name.
        if (group.key === USAGE_GROUP_OTHER) return [];
        const entry = partition.consumer(group);
        return entry === null ? [] : [{ consumer: entry, totals: group.totals }];
      }),
    );
  });

  // The watcher's binding history, not the sign-in's own key: a mismatched sign-in has closed it.
  const boundAccounts = Effect.fn("UsageInsights.boundAccounts")(function* (now: DateTime.Utc) {
    const snapshot = yield* Stream.runHead(accountRegistry.subscribe());
    const signIns = Option.match(snapshot, {
      onNone: () => [],
      onSome: (current) => current.signIns,
    });
    const providers = new Map(
      (yield* providerRegistry.getProviders).map((provider) => [provider.instanceId, provider]),
    );
    type Entry = { instanceIds: Array<ProviderInstanceId>; windows: Map<string, CurrentWindow> };
    const bound = new Map<AccountKey, Entry>();
    for (const { instanceId } of signIns) {
      const accountKey = yield* store.bindingAt(instanceId, now);
      if (accountKey === null) continue;
      const account: Entry = bound.get(accountKey) ?? { instanceIds: [], windows: new Map() };
      bound.set(accountKey, account);
      account.instanceIds.push(instanceId);
      const limits = providers.get(instanceId)?.usageLimits;
      if (limits === undefined || limits.unavailable !== undefined) continue;
      const observedAt = parseUtc(limits.checkedAt);
      if (observedAt === null) continue;
      for (const window of limits.windows) {
        const seen = account.windows.get(window.id);
        if (seen === undefined || DateTime.isGreaterThan(observedAt, seen.observedAt)) {
          account.windows.set(window.id, { window, limits, observedAt });
        }
      }
    }
    return [...bound].map(([accountKey, account]): BoundAccount => ({ accountKey, ...account }));
  });

  const ledger = Effect.fn("UsageInsights.ledger")(function* (query: UsageLedgerQuery) {
    const result: UsageLedgerResult = yield* store.query(query, ledgerLabels(query));
    return result;
  });

  const accounts = Effect.fn("UsageInsights.accounts")(function* (now: DateTime.Utc) {
    const bound = yield* boundAccounts(now);
    const active = yield* store.sessionsActiveSince(minutesBefore(now, ACTIVE_SESSION_MINUTES));
    const live = yield* confirmations.list(now);
    const sampledSince = minutesBefore(now, USAGE_PACE_LOOKBACK_MINUTES);
    return yield* Effect.forEach(bound, ({ accountKey, instanceIds, windows: current }) =>
      Effect.map(store.limitSamples({ accountKey, since: sampledSince }), (samples) => {
        const confirmedLimits = live.filter((limit) => limit.accountKey === accountKey);
        const readings = [...current.values()];
        const newest = readings.reduce<CurrentWindow | null>(
          (latest, reading) =>
            latest === null || DateTime.isGreaterThan(reading.observedAt, latest.observedAt)
              ? reading
              : latest,
          null,
        );
        return {
          accountKey,
          providerInstanceIds: instanceIds,
          windows: readings.map(({ window, observedAt }) => {
            const points = samples.flatMap((sample) =>
              sample.windowId === window.id
                ? [
                    {
                      at: sample.observedAt,
                      usedPercent: sample.usedPercent,
                      resetsAt: sample.resetsAt,
                    },
                  ]
                : [],
            );
            // The sampler drops unchanged readings, so a flat stretch leaves no stored points.
            if (
              !points.some((point) => point.at.epochMilliseconds === observedAt.epochMilliseconds)
            ) {
              points.push({
                at: observedAt,
                usedPercent: window.usedPercent,
                resetsAt: window.resetsAt === undefined ? null : parseUtc(window.resetsAt),
              });
            }
            return forecastWindow(points, window, observedAt, now);
          }),
          ...(confirmedLimits.length > 0 ? { confirmedLimits } : {}),
          limitedUntil: limitedUntilFor(
            newest === null
              ? undefined
              : { ...newest.limits, windows: readings.map(({ window }) => window) },
            now,
            confirmedLimits,
          ),
          activeSessions: active.filter((session) => session.accountKey === accountKey).length,
          lastReadingAt: newest?.observedAt ?? null,
        } satisfies UsageAccountReading;
      }),
    );
  });

  const activity = Effect.fn("UsageInsights.activity")(function* (now: DateTime.Utc) {
    const bound = yield* boundAccounts(now);
    const active = yield* store.sessionsActiveSince(minutesBefore(now, ACTIVE_SESSION_MINUTES));
    const windows: Array<UsageActivityResult["windows"][number]> = [];
    const rows = new Map<
      string,
      {
        consumer: UsageConsumer;
        accounts: Map<AccountKey, { windowCostUsd: number; costPerHourUsd: number }>;
        activeSessions: number;
      }
    >();
    const rowFor = (accountKey: AccountKey, entry: UsageConsumer) => {
      const id = consumerId(entry);
      const row = rows.get(id) ?? { consumer: entry, accounts: new Map(), activeSessions: 0 };
      rows.set(id, row);
      const costs = row.accounts.get(accountKey) ?? { windowCostUsd: 0, costPerHourUsd: 0 };
      row.accounts.set(accountKey, costs);
      return { row, costs };
    };
    for (const account of bound) {
      const sessionWindow = [...account.windows.values()].find(
        ({ window }) => window.kind === "session",
      );
      const period = sessionWindow === undefined ? null : currentPeriod(sessionWindow.window, now);
      if (period === null) continue;
      const { accountKey } = account;
      windows.push({ accountKey, windowStart: period.start, windowEnd: period.end });
      const [inWindow, lastHour, recent] = yield* Effect.all([
        consumerTotals(accountKey, period.start, now),
        consumerTotals(accountKey, minutesBefore(now, COST_RATE_MINUTES), now),
        active.some((session) => session.accountKey === accountKey)
          ? consumerTotals(accountKey, minutesBefore(now, ACTIVE_SESSION_MINUTES), now)
          : Effect.succeed([]),
      ]);
      for (const { consumer: entry, totals } of inWindow) {
        rowFor(accountKey, entry).costs.windowCostUsd += totals.costUsd;
      }
      for (const { consumer: entry, totals } of lastHour) {
        rowFor(accountKey, entry).costs.costPerHourUsd += totals.costUsd;
      }
      for (const { consumer: entry, totals } of recent) {
        rowFor(accountKey, entry).row.activeSessions += totals.sessions;
      }
    }
    const ranked = [...rows.values()]
      .map((row): UsageActivityRow => ({
        consumer: row.consumer,
        accounts: [...row.accounts].map(([accountKey, costs]) => ({ accountKey, ...costs })),
        activeSessions: row.activeSessions,
      }))
      .map((row) => ({
        row,
        windowCost: row.accounts.reduce((total, entry) => total + entry.windowCostUsd, 0),
        hourCost: row.accounts.reduce((total, entry) => total + entry.costPerHourUsd, 0),
      }))
      .sort((a, b) => b.windowCost - a.windowCost || b.hourCost - a.hourCost)
      .map(({ row }) => row);
    const labels = yield* labelConsumers(ranked.map((row) => row.consumer));
    return {
      windows,
      rows: ranked.map((row, index) => ({ ...row, consumer: labels[index]! })),
    } satisfies UsageActivityResult;
  });

  const window = Effect.fn("UsageInsights.window")(function* (
    query: UsageWindowQuery,
    now: DateTime.Utc,
  ) {
    const account = (yield* boundAccounts(now)).find(
      ({ accountKey }) => accountKey === query.accountKey,
    );
    const current = account?.windows.get(query.windowId);
    const period = current === undefined ? null : currentPeriod(current.window, now);
    if (period === null) return emptyWindow(query, now);
    const samples = yield* store.limitSamples({
      accountKey: query.accountKey,
      windowId: query.windowId,
      since: period.start,
    });
    const contributors = (yield* consumerTotals(query.accountKey, period.start, now)).toSorted(
      (a, b) => b.totals.costUsd - a.totals.costUsd,
    );
    const labels = yield* labelConsumers(contributors.map((entry) => entry.consumer));
    const first = samples.at(0);
    const newest = samples.at(-1);
    return {
      accountKey: query.accountKey,
      windowId: query.windowId,
      since: period.start,
      until: period.end,
      startUsedPercent: first?.usedPercent ?? null,
      currentUsedPercent: newest?.usedPercent ?? null,
      observedAt: newest?.observedAt ?? null,
      contributors: contributors.map(({ totals }, index) => ({
        consumer: labels[index]!,
        costUsd: totals.costUsd,
        tokens: tokenCount(totals),
      })),
    } satisfies UsageWindowResult;
  });

  const bodyFor = Effect.fnUntraced(function* (
    request: UsageReadRequest,
    now: DateTime.Utc,
  ): Effect.fn.Return<
    UsageReadBody,
    UsageLedgerStore.UsageLedgerUnavailableError | UsageLedgerStore.UsageLedgerStoreError
  > {
    switch (request._tag) {
      case "ledger":
        return { _tag: "ledger", result: yield* ledger(request.query) };
      case "accounts":
        return { _tag: "accounts", result: yield* accounts(now) };
      case "activity":
        return { _tag: "activity", result: yield* activity(now) };
      case "window":
        return { _tag: "window", result: yield* window(request.query, now) };
    }
  });

  const read = Effect.fn("UsageInsights.read")(function* (request: UsageReadRequest) {
    const now = yield* DateTime.now;
    const environmentId = yield* environment.getEnvironmentId;
    const availability = yield* store.status();
    const body: UsageReadBody =
      availability.state === "unavailable"
        ? emptyBody(request, now)
        : yield* bodyFor(request, now).pipe(
            Effect.catchTags({
              UsageLedgerUnavailableError: () => Effect.succeed(emptyBody(request, now)),
            }),
          );
    const expiredAllowance =
      request._tag === "accounts" && availability.state === "ready"
        ? yield* store
            .expiredAllowance(now)
            .pipe(Effect.catchTags({ UsageLedgerUnavailableError: () => Effect.succeed([]) }))
        : [];
    return {
      environmentId,
      ...(expiredAllowance.length > 0 ? { expiredAllowance } : {}),
      asOf: now,
      status: { ...availability, lastIngestAt: null, otelReceiver: "off" },
      body,
    } satisfies UsageMachineAnswer;
  });

  return UsageInsights.of({ read });
});

export const layer = Layer.effect(UsageInsights, make);
