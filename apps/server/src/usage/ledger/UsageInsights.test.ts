import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AccountKey, type AccountRegistrySnapshot } from "@t3tools/contracts/accounts";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  USAGE_GROUP_NONE,
  UsageMachineAnswer,
  type UsageLedgerQuery,
  type UsageReadRequest,
  type UsageTokenSplit,
  type UsageTotals,
} from "@t3tools/contracts/usageLedger";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as AccountRegistry from "../../accounts/AccountRegistry.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ConfirmedLimits from "./ConfirmedLimits.ts";
import * as UsageInsights from "./UsageInsights.ts";
import * as UsageLedgerStore from "./UsageLedgerStore.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const at = (offsetMs: number) => DateTime.makeUnsafe(NOW + offsetMs);
const iso = (offsetMs: number) => DateTime.formatIso(at(offsetMs));

const env = EnvironmentId.make("env-devbox");
const main = AccountKey.make("claudeAgent:acct-main");
const spare = AccountKey.make("claudeAgent:acct-spare");
const work = AccountKey.make("claudeAgent:acct-work");
const instance = ProviderInstanceId.make;

const SLUG = "account-fleet-insights";
const T_LONE = ThreadId.make("thread-lone");
const T_COORD = ThreadId.make("thread-coord");
const T_CHILD = ThreadId.make("thread-child");
const RUCODE = ProjectId.make("project-rucode");
const THREAD_TITLES: Record<string, string> = {
  [T_LONE]: "Fix the usage page",
  [T_COORD]: "Coordinator seat",
  [T_CHILD]: "Dispatch phase",
};
const PROJECT_TITLES: Record<string, string> = { [RUCODE]: "rucode" };

const testEnv = ServerConfig.layerTest(process.cwd(), { prefix: "t3-usage-insights-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const insightsTest = <E>(
  name: string,
  body: () => Effect.Effect<
    void,
    E,
    ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path | Scope.Scope
  >,
) =>
  it.effect(name, () =>
    TestClock.setTime(NOW).pipe(Effect.andThen(body()), Effect.scoped, Effect.provide(testEnv)),
  );

const openStore = Effect.map(Layer.build(UsageLedgerStore.layer), (context) =>
  Context.get(context, UsageLedgerStore.UsageLedgerStore),
);

const tokens = (split: Partial<UsageTokenSplit> = {}): UsageTokenSplit => ({
  input: 0,
  cacheWrite5m: 0,
  cacheWrite1h: 0,
  cacheRead: 0,
  output: 0,
  reasoning: 0,
  ...split,
});

const zeroTotals: UsageTotals = {
  tokens: tokens(),
  costUsd: 0,
  requests: 0,
  unpricedRequests: 0,
  sessions: 0,
  activeHours: 0,
};

const record = (
  requestId: string,
  fields: Partial<UsageLedgerStore.LedgerRecord> = {},
): UsageLedgerStore.LedgerRecord => ({
  provider: "claude",
  requestId,
  at: at(-HOUR),
  model: "claude-sonnet-4-5",
  sessionId: null,
  accountKey: main,
  providerAccountHash: null,
  providerInstanceId: null,
  environmentId: env,
  origin: "transcript",
  source: "thread",
  projectId: null,
  threadId: null,
  initiative: null,
  folder: null,
  tokens: tokens(),
  costUsd: 0,
  costSource: "providerReported",
  rateModel: null,
  speed: "standard",
  ...fields,
});

const fiveHour = (fields: Partial<ServerProviderUsageWindow> = {}): ServerProviderUsageWindow => ({
  id: "five_hour",
  kind: "session",
  label: "5-hour",
  usedPercent: 0,
  resetsAt: iso(3 * HOUR),
  windowDurationMins: 300,
  ...fields,
});

const sevenDay = (fields: Partial<ServerProviderUsageWindow> = {}): ServerProviderUsageWindow => ({
  id: "seven_day",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 0,
  resetsAt: iso(3 * DAY),
  windowDurationMins: 10_080,
  ...fields,
});

const provider = (id: string, usageLimits?: ServerProvider["usageLimits"]): ServerProvider => ({
  instanceId: instance(id),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: iso(0),
  models: [],
  slashCommands: [],
  skills: [],
  ...(usageLimits === undefined ? {} : { usageLimits }),
});

const snapshot = (
  signIns: ReadonlyArray<{ readonly id: string; readonly accountKey: AccountKey }>,
): AccountRegistrySnapshot => ({
  environmentId: env,
  machineScope: "any",
  accounts: [],
  pools: [],
  signIns: signIns.map(({ id, accountKey }) => ({
    instanceId: instance(id),
    accountKey,
    origin: "adopted",
    status: "signedIn",
    mismatchKind: null,
    observedAccountKey: null,
    loginExpiresAt: null,
    boundaryOverride: false,
    eligibleForAutomatic: true,
    checkedAt: null,
  })),
});

interface Fixture {
  readonly signIns?: ReadonlyArray<{ readonly id: string; readonly accountKey: AccountKey }>;
  readonly providers?: ReadonlyArray<ServerProvider>;
}

// Like the real stores, an id with no row is left out; an empty lookup is a wasted query.
const known = (names: Record<string, string>, ids: ReadonlyArray<string>) =>
  ids.length === 0
    ? Effect.die("empty label lookup")
    : Effect.succeed(
        Object.fromEntries(
          ids.flatMap((id) => (Object.hasOwn(names, id) ? [[id, names[id]!]] : [])),
        ),
      );

const collaborators = (fixture: Fixture) =>
  Layer.mergeAll(
    Layer.mock(AccountRegistry.AccountRegistry)({
      subscribe: () => Stream.make(snapshot(fixture.signIns ?? [])),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(fixture.providers ?? []),
    }),
    Layer.mock(ProjectionStore.ProjectionStoreV2)({
      getThreadTitles: (threadIds) =>
        Effect.map(known(THREAD_TITLES, threadIds), (titles) => titles as never),
    }),
    Layer.mock(ProjectStore.ProjectStoreV2)({
      list: (options) =>
        options?.includeDeleted === true && options.projectIds !== undefined
          ? Effect.map(known(PROJECT_TITLES, options.projectIds), (titles) =>
              Object.entries(titles).map(([projectId, title]) => ({ projectId, title }) as never),
            )
          : Effect.die(`unexpected project list: ${JSON.stringify(options)}`),
    }),
    Layer.mock(ServerEnvironment.ServerEnvironment)({
      getEnvironmentId: Effect.succeed(env),
      getDescriptor: Effect.succeed({ environmentId: env, label: "devbox · biruk" } as never),
    }),
  );

// Every collaborator dies when called: an unavailable ledger answers without them.
const untouchedCollaborators = Layer.mergeAll(
  Layer.mock(AccountRegistry.AccountRegistry)({}),
  Layer.mock(ProviderRegistry.ProviderRegistry)({}),
  Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
  Layer.mock(ProjectStore.ProjectStoreV2)({}),
  Layer.mock(ServerEnvironment.ServerEnvironment)({ getEnvironmentId: Effect.succeed(env) }),
);

const openInsights = (
  store: UsageLedgerStore.UsageLedgerStore["Service"],
  others: Layer.Layer<
    | AccountRegistry.AccountRegistry
    | ProviderRegistry.ProviderRegistry
    | ProjectionStore.ProjectionStoreV2
    | ProjectStore.ProjectStoreV2
    | ServerEnvironment.ServerEnvironment
  >,
) =>
  Effect.map(
    Layer.build(
      UsageInsights.layer.pipe(
        Layer.provide(ConfirmedLimits.layer),
        Layer.provide(Layer.succeed(UsageLedgerStore.UsageLedgerStore, store)),
        Layer.provide(others),
      ),
    ),
    (context) => Context.get(context, UsageInsights.UsageInsights),
  );

const encodeAnswer = Schema.encodeUnknownSync(UsageMachineAnswer);

const readWith = (insights: UsageInsights.UsageInsights["Service"], request: UsageReadRequest) =>
  Effect.map(insights.read(request), (answer) => {
    encodeAnswer(answer);
    assert.strictEqual(answer.environmentId, env);
    assert.deepStrictEqual(answer.asOf, at(0));
    assert.strictEqual(answer.body._tag, request._tag);
    return answer;
  });

const READY = { state: "ready", reason: null, lastIngestAt: null, otelReceiver: "off" } as const;

const ledgerQuery = (fields: Partial<UsageLedgerQuery> = {}): UsageLedgerQuery => ({
  start: at(-DAY),
  end: at(HOUR),
  bucket: "hour",
  groupBy: "account",
  filter: {},
  compareWithPrevious: false,
  ...fields,
});

const ledgerBody = (answer: UsageMachineAnswer) => {
  assert(answer.body._tag === "ledger");
  return answer.body.result;
};

insightsTest("ledger view answers a query grouped by account from this machine's ledger", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    yield* store.insertRecords([
      record("r-main-1", { at: at(-2 * HOUR), costUsd: 2 }),
      record("r-main-2", { at: at(-HOUR), costUsd: 1 }),
      record("r-spare", { accountKey: spare, at: at(-30 * MINUTE), costUsd: 4 }),
      record("r-none", { accountKey: null, at: at(-10 * MINUTE), costUsd: 0.5 }),
      record("r-outside", { at: at(-2 * DAY), costUsd: 100 }),
    ]);
    const insights = yield* openInsights(store, collaborators({}));

    const all = yield* readWith(insights, { _tag: "ledger", query: ledgerQuery() });
    assert.deepStrictEqual(all.status, READY);
    const result = ledgerBody(all);
    assert.strictEqual(result.totals.costUsd, 7.5);
    assert.deepStrictEqual(
      result.groups.map((group) => [
        group.key,
        group.label,
        group.totals.costUsd,
        group.totals.requests,
      ]),
      [
        [spare, null, 4, 1],
        [main, null, 3, 2],
        [USAGE_GROUP_NONE, null, 0.5, 1],
      ],
    );

    const onlyMain = ledgerBody(
      yield* readWith(insights, {
        _tag: "ledger",
        query: ledgerQuery({ groupBy: "day", filter: { accountKeys: [main] } }),
      }),
    );
    assert.deepStrictEqual(
      onlyMain.groups.map((group) => [group.key, group.totals.costUsd]),
      [["2026-12-01", 3]],
    );
  }),
);

insightsTest("ledger view labels threads, projects, this machine and sessions", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    yield* store.insertRecords([
      record("r-thread", {
        threadId: T_LONE,
        projectId: RUCODE,
        sessionId: "s-lone",
        costUsd: 3,
      }),
      record("r-terminal", {
        source: "terminal",
        folder: "~/dev/homebase",
        sessionId: "s-term",
        costUsd: 2,
      }),
      record("r-bare", { source: "unknown", sessionId: "s-bare", costUsd: 0.5 }),
    ]);
    const insights = yield* openInsights(store, collaborators({}));
    const labels = (groupBy: UsageLedgerQuery["groupBy"]) =>
      Effect.map(
        readWith(insights, { _tag: "ledger", query: ledgerQuery({ groupBy }) }),
        (answer) => ledgerBody(answer).groups.map((group) => [group.key, group.label]),
      );

    assert.deepStrictEqual(yield* labels("thread"), [
      [T_LONE, "Fix the usage page"],
      [USAGE_GROUP_NONE, null],
    ]);
    assert.deepStrictEqual(yield* labels("project"), [
      [RUCODE, "rucode"],
      ["~/dev/homebase", "~/dev/homebase"],
      [USAGE_GROUP_NONE, null],
    ]);
    assert.deepStrictEqual(yield* labels("machine"), [[env, "devbox · biruk"]]);
    assert.deepStrictEqual(yield* labels("session"), [
      ["s-lone", "Fix the usage page"],
      ["s-term", "homebase"],
      ["s-bare", null],
    ]);
  }),
);

insightsTest(
  "accounts view gives each bound account its windows' pace, run-out time, limit and active sessions",
  () =>
    Effect.gen(function* () {
      const store = yield* openStore;
      yield* store.recordBinding({
        providerInstanceId: instance("claude-a"),
        accountKey: main,
        at: at(-DAY),
      });
      yield* store.recordBinding({
        providerInstanceId: instance("claude-b"),
        accountKey: main,
        at: at(-DAY),
      });
      yield* store.recordBinding({
        providerInstanceId: instance("claude-s"),
        accountKey: spare,
        at: at(-DAY),
      });
      yield* store.insertLimitSamples([
        // Older than the 60-minute pace lookback; it would bend the slope if read.
        {
          accountKey: main,
          windowId: "five_hour",
          observedAt: at(-90 * MINUTE),
          usedPercent: 10,
          resetsAt: at(3 * HOUR),
          environmentId: env,
        },
        {
          accountKey: main,
          windowId: "five_hour",
          observedAt: at(-45 * MINUTE),
          usedPercent: 38,
          resetsAt: at(3 * HOUR),
          environmentId: env,
        },
        {
          accountKey: main,
          windowId: "five_hour",
          observedAt: at(-15 * MINUTE),
          usedPercent: 53,
          resetsAt: at(3 * HOUR),
          environmentId: env,
        },
      ]);
      yield* store.insertRecords([
        record("r-active", { sessionId: "s-a1", at: at(-5 * MINUTE) }),
        record("r-idle", { sessionId: "s-a2", at: at(-30 * MINUTE) }),
        record("r-spare", { accountKey: spare, sessionId: "s-sp", at: at(-2 * MINUTE) }),
      ]);
      const insights = yield* openInsights(
        store,
        collaborators({
          signIns: [
            { id: "claude-a", accountKey: main },
            { id: "claude-b", accountKey: main },
            { id: "claude-s", accountKey: spare },
          ],
          providers: [
            provider("claude-a", {
              checkedAt: iso(-MINUTE),
              windows: [fiveHour({ usedPercent: 60 }), sevenDay({ usedPercent: 20 })],
            }),
            // Older reading of the same account: the newer one wins.
            provider("claude-b", {
              checkedAt: iso(-20 * MINUTE),
              windows: [fiveHour({ usedPercent: 50 })],
            }),
            provider("claude-s", {
              checkedAt: iso(-20 * MINUTE),
              windows: [fiveHour({ usedPercent: 100, resetsAt: iso(2 * HOUR) })],
            }),
          ],
        }),
      );

      const answer = yield* readWith(insights, { _tag: "accounts" });
      assert.deepStrictEqual(answer.status, READY);
      assert(answer.body._tag === "accounts");
      assert.deepStrictEqual(answer.body.result, [
        {
          accountKey: main,
          providerInstanceIds: [instance("claude-a"), instance("claude-b")],
          windows: [
            {
              windowId: "five_hour",
              kind: "session",
              label: "5-hour",
              usedPercent: 60,
              resetsAt: at(3 * HOUR),
              windowDurationMins: 300,
              observedAt: at(-MINUTE),
              stale: false,
              // 38% to 53% over 30 minutes, and 60% at the current reading 14 minutes on.
              pointsPerHour: 30,
              // 60% used with 2 of 5 hours gone is more than 5 points ahead of even pace.
              pace: "ahead",
              // 40 points left at 30 per hour.
              runsOutAt: at(80 * MINUTE),
              unusedAtResetPercent: null,
            },
            {
              windowId: "seven_day",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 20,
              resetsAt: at(3 * DAY),
              windowDurationMins: 10_080,
              observedAt: at(-MINUTE),
              stale: false,
              pointsPerHour: null,
              // 4 of 7 days gone with 20% used.
              pace: "under",
              runsOutAt: null,
              unusedAtResetPercent: null,
            },
          ],
          limitedUntil: null,
          activeSessions: 1,
          lastReadingAt: at(-MINUTE),
        },
        {
          accountKey: spare,
          providerInstanceIds: [instance("claude-s")],
          windows: [
            {
              windowId: "five_hour",
              kind: "session",
              label: "5-hour",
              usedPercent: 100,
              resetsAt: at(2 * HOUR),
              windowDurationMins: 300,
              observedAt: at(-20 * MINUTE),
              stale: true,
              pointsPerHour: null,
              pace: "ahead",
              runsOutAt: null,
              unusedAtResetPercent: null,
            },
          ],
          limitedUntil: at(2 * HOUR),
          activeSessions: 1,
          lastReadingAt: at(-20 * MINUTE),
        },
      ]);
    }),
);

insightsTest(
  "after restart healthy readings preserve live limits at their original scope until reset",
  () =>
    Effect.gen(function* () {
      const weekly = {
        accountKey: main,
        windowId: "seven_day",
        modelIds: null,
        confirmedAt: at(-HOUR),
        until: at(DAY),
      };
      const session = { ...weekly, windowId: "five_hour", until: at(HOUR) };
      const model = {
        ...weekly,
        accountKey: spare,
        windowId: "seven_day_fable",
        modelIds: ["fable", "fable-fast"],
      };
      const signIns = [
        { id: "a", accountKey: main },
        { id: "b", accountKey: spare },
      ];
      yield* Effect.scoped(
        Effect.gen(function* () {
          const store = yield* openStore;
          for (const { id, accountKey } of signIns) {
            yield* store.recordBinding({
              providerInstanceId: instance(id),
              accountKey,
              at: at(-DAY),
            });
          }
          const limits = Context.get(
            yield* Layer.build(
              ConfirmedLimits.layer.pipe(
                Layer.provide(Layer.succeed(UsageLedgerStore.UsageLedgerStore, store)),
              ),
            ),
            ConfirmedLimits.ConfirmedLimits,
          );
          yield* limits.record(weekly);
          yield* limits.record(session);
          yield* limits.record(model);
          yield* store.insertLimitSamples([
            {
              accountKey: main,
              windowId: "seven_day",
              observedAt: at(-2 * DAY - MINUTE),
              usedPercent: 61,
              resetsAt: at(-2 * DAY),
              environmentId: env,
            },
          ]);
        }),
      );
      const insights = yield* openInsights(
        yield* openStore,
        collaborators({
          signIns,
          providers: [provider("a", { checkedAt: iso(0), windows: [fiveHour(), sevenDay()] })],
        }),
      );
      const answer = yield* readWith(insights, { _tag: "accounts" });
      assert.deepStrictEqual(answer.expiredAllowance, [
        { accountKey: main, resetsAt: at(-2 * DAY), leftPercent: 39, sampleAgeMs: MINUTE },
      ]);
      assert(answer.body._tag === "accounts");
      assert.deepStrictEqual(
        answer.body.result.map(({ accountKey, limitedUntil, confirmedLimits }) => ({
          accountKey,
          limitedUntil,
          confirmedLimits,
        })),
        [
          { accountKey: main, limitedUntil: at(DAY), confirmedLimits: [session, weekly] },
          { accountKey: spare, limitedUntil: null, confirmedLimits: [model] },
        ],
      );
      yield* TestClock.adjust("1 hour");
      const partial = yield* insights.read({ _tag: "accounts" });
      assert(partial.body._tag === "accounts");
      assert.deepStrictEqual(
        partial.body.result.map((entry) => entry.confirmedLimits),
        [[weekly], [model]],
      );
      yield* TestClock.adjust("23 hours");
      const { body } = yield* insights.read({ _tag: "accounts" });
      assert(body._tag === "accounts");
      assert.deepStrictEqual(
        body.result.map(({ limitedUntil, confirmedLimits }) => [
          limitedUntil,
          confirmedLimits ?? [],
        ]),
        [
          [null, []],
          [null, []],
        ],
      );
    }),
);

insightsTest("accounts view counts the current reading as the newest pace sample", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    yield* store.recordBinding({
      providerInstanceId: instance("claude-a"),
      accountKey: main,
      at: at(-DAY),
    });
    // A burst, then idle: the sampler stores nothing while the reading stays at 40%.
    yield* store.insertLimitSamples(
      [
        [-60 * MINUTE, 10],
        [-30 * MINUTE, 40],
      ].map(([offset, usedPercent]) => ({
        accountKey: main,
        windowId: "five_hour",
        observedAt: at(offset!),
        usedPercent: usedPercent!,
        resetsAt: at(3 * HOUR),
        environmentId: env,
      })),
    );
    const insights = yield* openInsights(
      store,
      collaborators({
        signIns: [{ id: "claude-a", accountKey: main }],
        providers: [
          provider("claude-a", {
            checkedAt: iso(0),
            windows: [fiveHour({ usedPercent: 40 })],
          }),
        ],
      }),
    );

    const answer = yield* readWith(insights, { _tag: "accounts" });
    assert(answer.body._tag === "accounts");
    const [forecast] = answer.body.result[0]?.windows ?? [];
    // 10% at minute 0, 40% at 30 and 40% at 60 of the lookback fit 30 points per hour.
    assert.strictEqual(forecast?.pointsPerHour, 30);
    // 60 points left at 30 per hour.
    assert.deepStrictEqual(forecast?.runsOutAt, at(2 * HOUR));
  }),
);

insightsTest(
  "accounts view takes each instance's account from the ledger binding and leaves unbound instances out",
  () =>
    Effect.gen(function* () {
      const store = yield* openStore;
      yield* store.recordBinding({
        providerInstanceId: instance("claude-a"),
        accountKey: main,
        at: at(-DAY),
      });
      yield* store.recordBinding({
        providerInstanceId: instance("claude-y"),
        accountKey: work,
        at: at(-DAY),
      });
      yield* store.recordBinding({
        providerInstanceId: instance("claude-z"),
        accountKey: work,
        at: at(-DAY),
      });
      yield* store.recordBinding({
        providerInstanceId: instance("claude-z"),
        accountKey: null,
        at: at(-5 * MINUTE),
      });
      const reading = { checkedAt: iso(-MINUTE), windows: [fiveHour({ usedPercent: 10 })] };
      const insights = yield* openInsights(
        store,
        collaborators({
          signIns: [
            // The snapshot names spare, but the watcher recorded main.
            { id: "claude-a", accountKey: spare },
            { id: "claude-x", accountKey: work },
            { id: "claude-z", accountKey: work },
          ],
          providers: [
            provider("claude-a", reading),
            provider("claude-x", reading),
            provider("claude-y", reading),
            provider("claude-z", reading),
          ],
        }),
      );

      const answer = yield* readWith(insights, { _tag: "accounts" });
      assert(answer.body._tag === "accounts");
      assert.deepStrictEqual(
        answer.body.result.map((entry) => ({
          accountKey: entry.accountKey,
          providerInstanceIds: entry.providerInstanceIds,
          windows: entry.windows.map((window) => [window.windowId, window.usedPercent]),
        })),
        [
          {
            accountKey: main,
            providerInstanceIds: [instance("claude-a")],
            windows: [["five_hour", 10]],
          },
        ],
      );
    }),
);

const activityRecords = [
  record("d1", {
    initiative: SLUG,
    source: "dispatch",
    sessionId: "s-d1",
    at: at(-90 * MINUTE),
    costUsd: 2,
  }),
  record("d2", {
    initiative: SLUG,
    source: "subagent",
    threadId: T_CHILD,
    sessionId: "s-d2",
    at: at(-30 * MINUTE),
    costUsd: 1,
  }),
  record("c1", {
    source: "coordinator",
    threadId: T_COORD,
    sessionId: "s-c1",
    at: at(-15 * MINUTE),
    costUsd: 1.5,
  }),
  record("t1", { threadId: T_LONE, sessionId: "s-lone", at: at(-20 * MINUTE), costUsd: 3 }),
  record("t2", {
    source: "subagent",
    threadId: T_LONE,
    sessionId: "s-lone",
    at: at(-5 * MINUTE),
    costUsd: 0.5,
  }),
  record("g1", {
    source: "textGeneration",
    origin: "sdkResult",
    at: at(-50 * MINUTE),
    costUsd: 0.25,
  }),
  record("g2", {
    source: "textGeneration",
    origin: "sdkResult",
    threadId: T_LONE,
    at: at(-40 * MINUTE),
    costUsd: 0.125,
  }),
  record("k1", {
    source: "terminal",
    folder: "~/dev/homebase",
    sessionId: "s-k1",
    at: at(-70 * MINUTE),
    costUsd: 0.75,
  }),
  record("k2", {
    source: "terminal",
    projectId: RUCODE,
    sessionId: "s-k2",
    at: at(-8 * MINUTE),
    costUsd: 0.375,
  }),
  record("u1", { source: "unknown", origin: "otel", at: at(-100 * MINUTE), costUsd: 0.1 }),
  record("before-window", { threadId: T_LONE, sessionId: "s-old", at: at(-3 * HOUR), costUsd: 10 }),
  record("sp1", {
    accountKey: spare,
    initiative: SLUG,
    source: "dispatch",
    sessionId: "s-sp1",
    at: at(-30 * MINUTE),
    costUsd: 0.6,
  }),
  record("w1", {
    accountKey: work,
    threadId: T_LONE,
    sessionId: "s-w1",
    at: at(-10 * MINUTE),
    costUsd: 7,
  }),
  record("n1", {
    accountKey: null,
    threadId: T_LONE,
    sessionId: "s-n1",
    at: at(-10 * MINUTE),
    costUsd: 9,
  }),
];

const activityFixture: Fixture = {
  signIns: [
    { id: "claude-a", accountKey: main },
    { id: "claude-s", accountKey: spare },
    { id: "claude-w", accountKey: work },
  ],
  providers: [
    provider("claude-a", { checkedAt: iso(-MINUTE), windows: [fiveHour({ usedPercent: 40 })] }),
    provider("claude-s", {
      checkedAt: iso(-MINUTE),
      windows: [fiveHour({ usedPercent: 5, resetsAt: iso(4 * HOUR) })],
    }),
    // No 5-hour window, so this account has nothing to group.
    provider("claude-w", { checkedAt: iso(-MINUTE), windows: [sevenDay({ usedPercent: 5 })] }),
  ],
};

const bindActivityAccounts = (store: UsageLedgerStore.UsageLedgerStore["Service"]) =>
  Effect.forEach(
    [
      ["claude-a", main],
      ["claude-s", spare],
      ["claude-w", work],
    ] as const,
    ([id, accountKey]) =>
      store.recordBinding({ providerInstanceId: instance(id), accountKey, at: at(-DAY) }),
  );

insightsTest(
  "activity view groups each account's window by initiative, coordinator, thread, terminal, titles and unknown",
  () =>
    Effect.gen(function* () {
      const store = yield* openStore;
      yield* bindActivityAccounts(store);
      yield* store.insertRecords(activityRecords);
      const insights = yield* openInsights(store, collaborators(activityFixture));

      const answer = yield* readWith(insights, { _tag: "activity" });
      assert.deepStrictEqual(answer.status, READY);
      assert(answer.body._tag === "activity");
      assert.deepStrictEqual(answer.body.result, {
        windows: [
          { accountKey: main, windowStart: at(-2 * HOUR), windowEnd: at(3 * HOUR) },
          { accountKey: spare, windowStart: at(-HOUR), windowEnd: at(4 * HOUR) },
        ],
        rows: [
          {
            // The subagent and the thread's title generation count toward the thread.
            consumer: {
              kind: "thread",
              key: T_LONE,
              label: "Fix the usage page",
              threadId: T_LONE,
              initiative: null,
            },
            accounts: [{ accountKey: main, windowCostUsd: 3.625, costPerHourUsd: 3.625 }],
            activeSessions: 1,
          },
          {
            // Its dispatch run and its subagent thread both count toward the initiative.
            consumer: {
              kind: "initiative",
              key: SLUG,
              label: null,
              threadId: null,
              initiative: SLUG,
            },
            accounts: [
              { accountKey: main, windowCostUsd: 3, costPerHourUsd: 1 },
              { accountKey: spare, windowCostUsd: 0.6, costPerHourUsd: 0.6 },
            ],
            activeSessions: 0,
          },
          {
            consumer: {
              kind: "coordinator",
              key: T_COORD,
              label: "Coordinator seat",
              threadId: T_COORD,
              initiative: null,
            },
            accounts: [{ accountKey: main, windowCostUsd: 1.5, costPerHourUsd: 1.5 }],
            activeSessions: 0,
          },
          {
            consumer: {
              kind: "terminal",
              key: "~/dev/homebase",
              label: "~/dev/homebase",
              threadId: null,
              initiative: null,
            },
            accounts: [{ accountKey: main, windowCostUsd: 0.75, costPerHourUsd: 0 }],
            activeSessions: 0,
          },
          {
            consumer: {
              kind: "terminal",
              key: RUCODE,
              label: "rucode",
              threadId: null,
              initiative: null,
            },
            accounts: [{ accountKey: main, windowCostUsd: 0.375, costPerHourUsd: 0.375 }],
            activeSessions: 1,
          },
          {
            consumer: {
              kind: "textGeneration",
              key: "textGeneration",
              label: null,
              threadId: null,
              initiative: null,
            },
            accounts: [{ accountKey: main, windowCostUsd: 0.25, costPerHourUsd: 0.25 }],
            activeSessions: 0,
          },
          {
            consumer: {
              kind: "unknown",
              key: "unknown",
              label: null,
              threadId: null,
              initiative: null,
            },
            accounts: [{ accountKey: main, windowCostUsd: 0.1, costPerHourUsd: 0 }],
            activeSessions: 0,
          },
        ],
      });
    }),
);

insightsTest(
  "activity view tells terminal from unknown by source, as the ledger's attribution does",
  () =>
    Effect.gen(function* () {
      const store = yield* openStore;
      yield* bindActivityAccounts(store);
      yield* store.insertRecords([
        record("bare-terminal", { source: "terminal", at: at(-30 * MINUTE), costUsd: 1 }),
        record("foldered-subagent", {
          source: "subagent",
          folder: "~/dev/homebase",
          at: at(-20 * MINUTE),
          costUsd: 2,
        }),
        record("projected-unknown", {
          source: "unknown",
          projectId: RUCODE,
          at: at(-10 * MINUTE),
          costUsd: 4,
        }),
      ]);
      const insights = yield* openInsights(store, collaborators(activityFixture));

      const answer = yield* readWith(insights, { _tag: "activity" });
      assert(answer.body._tag === "activity");
      assert.deepStrictEqual(
        answer.body.result.rows
          .map(({ consumer, accounts }) => [
            consumer.kind,
            consumer.key,
            accounts[0]?.windowCostUsd,
          ])
          .toSorted(),
        [
          ["terminal", "terminal", 1],
          ["unknown", "unknown", 6],
        ],
      );
    }),
);

insightsTest(
  "window view gives the period's first and newest used percent and each contributor's cost",
  () =>
    Effect.gen(function* () {
      const store = yield* openStore;
      yield* bindActivityAccounts(store);
      yield* store.insertLimitSamples([
        // Previous period, before the window began.
        {
          accountKey: main,
          windowId: "five_hour",
          observedAt: at(-150 * MINUTE),
          usedPercent: 90,
          resetsAt: at(-HOUR),
          environmentId: env,
        },
        {
          accountKey: main,
          windowId: "five_hour",
          observedAt: at(-110 * MINUTE),
          usedPercent: 10,
          resetsAt: at(3 * HOUR),
          environmentId: env,
        },
        {
          accountKey: main,
          windowId: "five_hour",
          observedAt: at(-60 * MINUTE),
          usedPercent: 30,
          resetsAt: at(3 * HOUR),
          environmentId: env,
        },
        {
          accountKey: main,
          windowId: "five_hour",
          observedAt: at(-10 * MINUTE),
          usedPercent: 55,
          resetsAt: at(3 * HOUR),
          environmentId: env,
        },
        {
          accountKey: main,
          windowId: "seven_day",
          observedAt: at(-5 * MINUTE),
          usedPercent: 70,
          resetsAt: at(3 * DAY),
          environmentId: env,
        },
        {
          accountKey: spare,
          windowId: "five_hour",
          observedAt: at(-5 * MINUTE),
          usedPercent: 80,
          resetsAt: at(4 * HOUR),
          environmentId: env,
        },
      ]);
      yield* store.insertRecords([
        record("t1", {
          threadId: T_LONE,
          at: at(-20 * MINUTE),
          costUsd: 3,
          tokens: tokens({ input: 100, output: 50 }),
        }),
        record("d1", {
          initiative: SLUG,
          source: "dispatch",
          at: at(-90 * MINUTE),
          costUsd: 2,
          // Reasoning is part of output and is not counted again.
          tokens: tokens({ input: 40, cacheRead: 60, output: 20, reasoning: 10 }),
        }),
        record("before-window", {
          threadId: T_LONE,
          at: at(-3 * HOUR),
          costUsd: 10,
          tokens: tokens({ input: 999 }),
        }),
        record("sp1", {
          accountKey: spare,
          threadId: T_LONE,
          at: at(-10 * MINUTE),
          costUsd: 8,
          tokens: tokens({ input: 5 }),
        }),
      ]);
      const insights = yield* openInsights(store, collaborators(activityFixture));

      const answer = yield* readWith(insights, {
        _tag: "window",
        query: { accountKey: main, windowId: "five_hour" },
      });
      assert.deepStrictEqual(answer.status, READY);
      assert(answer.body._tag === "window");
      assert.deepStrictEqual(answer.body.result, {
        accountKey: main,
        windowId: "five_hour",
        since: at(-2 * HOUR),
        until: at(3 * HOUR),
        startUsedPercent: 10,
        currentUsedPercent: 55,
        observedAt: at(-10 * MINUTE),
        contributors: [
          {
            consumer: {
              kind: "thread",
              key: T_LONE,
              label: "Fix the usage page",
              threadId: T_LONE,
              initiative: null,
            },
            costUsd: 3,
            tokens: 150,
          },
          {
            consumer: {
              kind: "initiative",
              key: SLUG,
              label: null,
              threadId: null,
              initiative: SLUG,
            },
            costUsd: 2,
            tokens: 120,
          },
        ],
      });
    }),
);

insightsTest("window view answers an unreported window or an unbound account with no period", () =>
  Effect.gen(function* () {
    const store = yield* openStore;
    yield* bindActivityAccounts(store);
    yield* store.insertRecords([
      record("t1", { threadId: T_LONE, at: at(-20 * MINUTE), costUsd: 3 }),
    ]);
    const insights = yield* openInsights(store, collaborators(activityFixture));
    const empty = (accountKey: AccountKey, windowId: string) => ({
      accountKey,
      windowId,
      since: at(0),
      until: null,
      startUsedPercent: null,
      currentUsedPercent: null,
      observedAt: null,
      contributors: [],
    });

    for (const [accountKey, windowId] of [
      [main, "seven_day_opus"],
      [AccountKey.make("claudeAgent:acct-elsewhere"), "five_hour"],
    ] as const) {
      const answer = yield* readWith(insights, { _tag: "window", query: { accountKey, windowId } });
      assert(answer.body._tag === "window");
      assert.deepStrictEqual(answer.body.result, empty(accountKey, windowId));
    }
  }),
);

insightsTest("an unavailable ledger answers every view with an empty body and says why", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    yield* fs.makeDirectory(path.join(stateDir, "usage"), { recursive: true });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;
      yield* sql`INSERT INTO meta VALUES ('format_version', '2')`;
    }).pipe(
      Effect.provide(
        NodeSqliteClient.layer({ filename: path.join(stateDir, "usage", "ledger.sqlite") }),
      ),
    );
    const store = yield* openStore;
    const insights = yield* openInsights(store, untouchedCollaborators);
    const status = {
      state: "unavailable",
      reason: "newerFormat",
      lastIngestAt: null,
      otelReceiver: "off",
    } as const;

    const cases: ReadonlyArray<readonly [UsageReadRequest, UsageMachineAnswer["body"]]> = [
      [
        { _tag: "ledger", query: ledgerQuery({ compareWithPrevious: true }) },
        {
          _tag: "ledger",
          result: {
            totals: zeroTotals,
            previousTotals: zeroTotals,
            groups: [],
            series: [],
            oldestRecordAt: null,
          },
        },
      ],
      [
        { _tag: "ledger", query: ledgerQuery() },
        {
          _tag: "ledger",
          result: {
            totals: zeroTotals,
            previousTotals: null,
            groups: [],
            series: [],
            oldestRecordAt: null,
          },
        },
      ],
      [{ _tag: "accounts" }, { _tag: "accounts", result: [] }],
      [{ _tag: "activity" }, { _tag: "activity", result: { windows: [], rows: [] } }],
      [
        { _tag: "window", query: { accountKey: main, windowId: "five_hour" } },
        {
          _tag: "window",
          result: {
            accountKey: main,
            windowId: "five_hour",
            since: at(0),
            until: null,
            startUsedPercent: null,
            currentUsedPercent: null,
            observedAt: null,
            contributors: [],
          },
        },
      ],
    ];
    for (const [request, body] of cases) {
      const answer = yield* readWith(insights, request);
      assert.deepStrictEqual(answer, { environmentId: env, asOf: at(0), status, body });
    }
  }),
);
