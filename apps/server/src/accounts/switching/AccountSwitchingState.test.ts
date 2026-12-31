import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import type { AccountPoolSnapshot } from "@t3tools/contracts/accountPools";
import {
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  type AccountSwitchingSettings,
} from "@t3tools/contracts/accountSwitching";
import {
  AccountKey,
  AccountPoolKey,
  type AccountRegistrySnapshot,
} from "@t3tools/contracts/accounts";
import { RunId, ThreadId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type { UsageAccountReading, UsageMachineAnswer } from "@t3tools/contracts/usageLedger";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ServerConfig from "../../config.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ConfirmedLimits from "../../usage/ledger/ConfirmedLimits.ts";
import * as AccountPoolStore from "../pools/AccountPoolStore.ts";
import * as ClaudePoolMemory from "../pools/ClaudePoolMemory.ts";
import * as AccountTurnPlanner from "./AccountTurnPlanner.ts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import { ProviderInstanceRegistryMutator } from "../../provider/ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { ServerActivation } from "../../serverActivation.ts";
import * as Settings from "../../serverSettings.ts";
import * as UsageInsights from "../../usage/ledger/UsageInsights.ts";
import * as UsageLedgerStore from "../../usage/ledger/UsageLedgerStore.ts";
import * as AccountRegistry from "../AccountRegistry.ts";
import * as AccountSwitchingState from "./AccountSwitchingState.ts";
import * as ClaudeTranscriptOverlay from "./ClaudeTranscriptOverlay.ts";

const claudeSwitch = vi.hoisted(() => ({ native: true }));

vi.mock("@t3tools/shared/accountSwitching", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/shared/accountSwitching")>()),
  get CLAUDE_ACCOUNT_SWITCH_NATIVE() {
    return claudeSwitch.native;
  },
}));

afterEach(() => {
  claudeSwitch.native = true;
});

const environmentId = EnvironmentId.make("environment:devbox");
const mainKey = AccountKey.make("claude:main");
const spareKey = AccountKey.make("claude:spare");
const mainInstance = ProviderInstanceId.make("claudeAgent");
const spareInstance = ProviderInstanceId.make("claudeAgent_account_1");
const workInstance = ProviderInstanceId.make("claudeAgent_account_2");
const start = DateTime.makeUnsafe("2026-12-22T10:00:00.000Z");

const snapshotWith = (accountKeys: ReadonlyArray<AccountKey>): AccountRegistrySnapshot => ({
  environmentId,
  machineScope: "any",
  accounts: [],
  pools: [],
  signIns: accountKeys.map((accountKey, index) => ({
    instanceId: ProviderInstanceId.make(`claudeAgent_account_${index}`),
    accountKey,
    origin: "addAccount",
    status: "signedIn",
    mismatchKind: null,
    observedAccountKey: null,
    loginExpiresAt: null,
    boundaryOverride: false,
    eligibleForAutomatic: true,
    checkedAt: null,
  })),
});

const reading = (accountKey: AccountKey, usedPercent: number): UsageAccountReading => ({
  accountKey,
  providerInstanceIds: [],
  windows: [
    {
      windowId: "session",
      kind: "session",
      label: "5-hour",
      usedPercent,
      resetsAt: null,
      windowDurationMins: 300,
      observedAt: start,
      stale: false,
      pointsPerHour: null,
      pace: null,
      runsOutAt: null,
      unusedAtResetPercent: null,
    },
  ],
  limitedUntil: null,
  activeSessions: 0,
  lastReadingAt: start,
});

const answer = (readings: ReadonlyArray<UsageAccountReading>): UsageMachineAnswer => ({
  environmentId,
  asOf: start,
  status: { state: "ready", reason: null, lastIngestAt: null, otelReceiver: "off" },
  body: { _tag: "accounts", result: readings },
});

const provider = (instanceId: ProviderInstanceId, usedPercent: number) =>
  ({
    instanceId,
    usageLimits: { checkedAt: "2026-12-22T10:00:00.000Z", windows: [{ id: "s", usedPercent }] },
  }) as unknown as ServerProvider;

type ReadResult = "fail" | ReadonlyArray<UsageAccountReading>;

const poolId = AccountPoolKey.make("pool");
const stamp = { by: environmentId, at: 0 };
const existence = { removed: false, stamp };
const poolSnapshot: AccountPoolSnapshot = {
  state: "ready",
  conversion: null,
  book: {
    version: 1,
    accounts: [mainKey, spareKey].map((key) => ({
      key,
      provider: "claudeAgent",
      kind: "plan",
      owner: "personal",
      existence,
      settings: { name: null, icon: "house", color: "#123456", stamp },
    })),
    pools: [
      {
        id: poolId,
        provider: "claudeAgent",
        existence: { ...existence, replacedBy: null },
        settings: {
          owner: "personal",
          name: null,
          stamp,
          keep: { _tag: "percent", left: 2 },
          switchAutomatically: true,
        },
      },
    ],
    memberships: [mainKey, spareKey].map((accountKey) => ({
      poolId,
      accountKey,
      existence: { ...existence, crossingAcceptedAt: null },
      settings: { keep: null, order: 0, backup: false, stamp },
    })),
    instances: [],
    machineDefaults: [],
  },
};
const makeHarness = Effect.gen(function* () {
  const pools = yield* SubscriptionRef.make(poolSnapshot);
  const registry = yield* SubscriptionRef.make(snapshotWith([mainKey]));
  const readResults = yield* Ref.make<ReadonlyArray<ReadResult>>([]);
  const reads = yield* Queue.unbounded<"read">();
  const ensures = yield* Queue.unbounded<"startup" | "running">();
  const rebuilds = yield* Queue.unbounded<ReadonlyArray<ProviderInstanceId>>();
  const overlays = yield* Ref.make<
    ReadonlyArray<ReadonlyArray<ClaudeTranscriptOverlay.ClaudeTranscriptPoolOverlay>>
  >([]);
  const settings = yield* Ref.make<AccountSwitchingSettings>(DEFAULT_ACCOUNT_SWITCHING_SETTINGS);
  const settingsChanges = yield* PubSub.unbounded<ServerSettings>();
  const providers = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
  const settingsOf = (accountSwitching: AccountSwitchingSettings) =>
    ({ accountSwitching }) as ServerSettings;

  const layer = AccountSwitchingState.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(AccountPoolStore.AccountPoolStore)({
          read: SubscriptionRef.get(pools),
          subscribe: () => SubscriptionRef.changes(pools),
        }),
        Layer.mock(AccountRegistry.AccountRegistry)({
          subscribe: () => SubscriptionRef.changes(registry),
        }),
        Layer.mock(UsageInsights.UsageInsights)({
          read: (request) =>
            Effect.gen(function* () {
              assert.deepEqual(request, { _tag: "accounts" });
              const [next = [], ...rest] = yield* Ref.get(readResults);
              yield* Ref.set(readResults, rest);
              yield* Queue.offer(reads, "read");
              if (next === "fail") {
                return yield* new UsageLedgerStore.UsageLedgerStoreError({
                  operation: "query",
                  cause: new Error("database is locked"),
                });
              }
              return answer(next);
            }),
        }),
        Layer.mock(Settings.ServerSettingsService)({
          getSettings: Ref.get(settings).pipe(Effect.map(settingsOf)),
          streamChanges: Stream.fromPubSub(settingsChanges),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([provider(mainInstance, 10)]),
          streamChanges: Stream.fromPubSub(providers),
        }),
        Layer.mock(ClaudeTranscriptOverlay.ClaudeTranscriptOverlay)({
          ensure: (when) =>
            Effect.gen(function* () {
              const [next = [], ...rest] = yield* Ref.get(overlays);
              yield* Ref.set(overlays, rest);
              yield* Queue.offer(ensures, when);
              return next;
            }),
        }),
        Layer.mock(ProviderInstanceRegistryMutator)({
          rebuild: (instanceIds) => Queue.offer(rebuilds, instanceIds).pipe(Effect.asVoid),
        }),
      ),
    ),
  );
  return {
    layer,
    pools,
    registry,
    readResults,
    reads,
    ensures,
    rebuilds,
    overlays,
    settings,
    settingsChanges,
    providers,
    settingsOf,
  };
});

type Harness = Effect.Success<typeof makeHarness>;

const run = <A, E>(
  setup: (harness: Harness) => Effect.Effect<void>,
  body: (
    harness: Harness,
    state: AccountSwitchingState.AccountSwitchingState["Service"],
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(DateTime.toEpochMillis(start));
    const harness = yield* makeHarness;
    yield* setup(harness);
    return yield* Effect.gen(function* () {
      const state = yield* AccountSwitchingState.AccountSwitchingState;
      return yield* body(harness, state);
    }).pipe(Effect.provide(harness.layer));
  });

// The start refresh reads in the background, after the homes are linked.
const awaitStart = (harness: Harness) =>
  Queue.take(harness.ensures).pipe(Effect.andThen(Queue.take(harness.reads)));

const pendingReads = (harness: Harness) => Queue.size(harness.reads);

it.effect("reads at start and again when the registry or the switching rules change", () =>
  run(
    (harness) => Ref.set(harness.readResults, [[reading(mainKey, 20)], [reading(mainKey, 30)]]),
    (harness, state) =>
      Effect.gen(function* () {
        assert.strictEqual(yield* Queue.take(harness.ensures), "startup");
        yield* Queue.take(harness.reads);
        assert.deepEqual((yield* state.snapshot).readings, [reading(mainKey, 20)]);

        const next = snapshotWith([mainKey, spareKey]);
        yield* SubscriptionRef.set(harness.registry, next);
        assert.strictEqual(yield* Queue.take(harness.ensures), "running");
        yield* Queue.take(harness.reads);
        const afterRegistry = yield* state.snapshot;
        assert.strictEqual(afterRegistry.registry, next);
        assert.deepEqual(afterRegistry.readings, [reading(mainKey, 30)]);

        const off = { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, automatic: false };
        yield* Ref.set(harness.settings, off);
        yield* PubSub.publish(harness.settingsChanges, harness.settingsOf(off));
        yield* Queue.take(harness.reads);
        assert.deepEqual((yield* state.snapshot).settings, off);
      }),
  ),
);

it.effect("ignores a settings change that leaves the switching rules alone", () =>
  run(
    () => Effect.void,
    (harness, state) =>
      Effect.gen(function* () {
        yield* awaitStart(harness);
        yield* PubSub.publish(
          harness.settingsChanges,
          harness.settingsOf(DEFAULT_ACCOUNT_SWITCHING_SETTINGS),
        );
        // A real change published after it is the next read, so the first caused none.
        const changed = { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, extraRoomPercent: 20 };
        yield* Ref.set(harness.settings, changed);
        yield* PubSub.publish(harness.settingsChanges, harness.settingsOf(changed));
        yield* Queue.take(harness.reads);
        assert.strictEqual(yield* pendingReads(harness), 0);
        assert.deepEqual((yield* state.snapshot).settings, changed);
      }),
  ),
);

it.effect("refreshes on usage limit changes at most once every 30 seconds", () =>
  run(
    () => Effect.void,
    (harness) =>
      Effect.gen(function* () {
        yield* awaitStart(harness);
        // Ten seconds after the start read: the refresh waits for the 30-second mark.
        yield* TestClock.adjust("10 seconds");
        yield* PubSub.publish(harness.providers, [provider(mainInstance, 20)]);
        yield* PubSub.publish(harness.providers, [provider(mainInstance, 30)]);
        yield* TestClock.adjust("19 seconds");
        assert.strictEqual(yield* pendingReads(harness), 0);
        yield* TestClock.adjust("1 second");
        yield* Queue.take(harness.reads);
        yield* TestClock.adjust("1 minute");
        assert.strictEqual(yield* pendingReads(harness), 0);
      }),
  ),
);

it.effect("does not refresh when providers change without new usage limits", () =>
  run(
    () => Effect.void,
    (harness) =>
      Effect.gen(function* () {
        yield* awaitStart(harness);
        yield* PubSub.publish(harness.providers, [provider(mainInstance, 10)]);
        yield* TestClock.adjust("1 minute");
        assert.strictEqual(yield* pendingReads(harness), 0);
      }),
  ),
);

it.effect("reads again before a decision once its readings are over a minute old", () =>
  run(
    (harness) => Ref.set(harness.readResults, [[reading(mainKey, 20)], [reading(mainKey, 40)]]),
    (harness, state) =>
      Effect.gen(function* () {
        yield* awaitStart(harness);
        yield* TestClock.adjust("60 seconds");
        assert.deepEqual((yield* state.snapshot).readings, [reading(mainKey, 20)]);
        assert.strictEqual(yield* pendingReads(harness), 0);

        yield* TestClock.adjust("1 second");
        const fresh = yield* state.snapshot;
        assert.strictEqual(yield* pendingReads(harness), 1);
        assert.deepEqual(fresh.readings, [reading(mainKey, 40)]);
        assert.deepEqual(fresh.readAt, DateTime.makeUnsafe("2026-12-22T10:01:01.000Z"));
      }),
  ),
);

it.effect("keeps deciding with the last readings when a read fails or comes back empty", () =>
  run(
    (harness) => Ref.set(harness.readResults, [[reading(mainKey, 20)], "fail", []]),
    (harness, state) =>
      Effect.gen(function* () {
        yield* awaitStart(harness);
        yield* TestClock.adjust("61 seconds");
        const afterFailure = yield* state.snapshot;
        assert.deepEqual(afterFailure.readings, [reading(mainKey, 20)]);
        assert.deepEqual(afterFailure.readAt, DateTime.makeUnsafe("2026-12-22T10:01:01.000Z"));

        yield* TestClock.adjust("61 seconds");
        assert.deepEqual((yield* state.snapshot).readings, [reading(mainKey, 20)]);
      }),
  ),
);

it.effect("decides with no readings when the ledger has never answered", () =>
  run(
    (harness) => Ref.set(harness.readResults, ["fail"]),
    (harness, state) =>
      Effect.gen(function* () {
        yield* awaitStart(harness);
        const current = yield* state.snapshot;
        assert.deepEqual(current.readings, []);
        assert.deepEqual(current.registry, snapshotWith([mainKey]));
        assert.deepEqual(current.settings, DEFAULT_ACCOUNT_SWITCHING_SETTINGS);
      }),
  ),
);

const pool = AccountPoolKey.make("claudeAgent:personal");

it.effect("rebuilds exactly the instances whose transcripts were just linked", () =>
  run(
    (harness) =>
      Ref.set(harness.overlays, [
        [
          {
            poolKey: pool,
            anchorInstanceId: mainInstance,
            linkedInstanceIds: [spareInstance, workInstance],
            changedInstanceIds: [workInstance],
            unlinkedInstanceIds: [],
          },
          {
            poolKey: AccountPoolKey.make("claudeAgent:org:1"),
            anchorInstanceId: ProviderInstanceId.make("claudeAgent_account_3"),
            linkedInstanceIds: [ProviderInstanceId.make("claudeAgent_account_4")],
            changedInstanceIds: [ProviderInstanceId.make("claudeAgent_account_4")],
            unlinkedInstanceIds: [ProviderInstanceId.make("claudeAgent_account_5")],
          },
        ],
        [
          {
            poolKey: pool,
            anchorInstanceId: mainInstance,
            linkedInstanceIds: [spareInstance, workInstance],
            changedInstanceIds: [],
            unlinkedInstanceIds: [],
          },
        ],
      ]),
    (harness) =>
      Effect.gen(function* () {
        yield* awaitStart(harness);
        assert.deepEqual(yield* Queue.take(harness.rebuilds), [
          workInstance,
          ProviderInstanceId.make("claudeAgent_account_4"),
        ]);

        yield* SubscriptionRef.set(harness.registry, snapshotWith([mainKey, spareKey]));
        yield* Queue.take(harness.ensures);
        yield* Queue.take(harness.reads);
        assert.strictEqual(yield* Queue.size(harness.rebuilds), 0);
      }),
  ),
);

it.effect("rebuilds the homes the first conversion changes, without a restart", () =>
  run(
    (h) =>
      Effect.gen(function* () {
        yield* SubscriptionRef.set(h.pools, { ...poolSnapshot, state: "notConverted" as const });
        const result = {
          poolKey: pool,
          anchorInstanceId: null,
          linkedInstanceIds: [],
          changedInstanceIds: [],
          unlinkedInstanceIds: [],
        };
        yield* Ref.set(h.overlays, [[result], [{ ...result, changedInstanceIds: [workInstance] }]]);
      }),
    (h) =>
      Effect.gen(function* () {
        yield* awaitStart(h);
        yield* SubscriptionRef.set(h.pools, { ...poolSnapshot, state: "converting" as const });
        yield* SubscriptionRef.set(h.pools, poolSnapshot);
        assert.strictEqual(yield* Queue.take(h.ensures), "running");
        assert.deepEqual(yield* Queue.take(h.rebuilds), [workInstance]);

        // Later edits keep the state, and a registry change runs its own pass.
        yield* SubscriptionRef.set(h.pools, {
          ...poolSnapshot,
          book: { ...poolSnapshot.book, memberships: [] },
        });
        yield* SubscriptionRef.set(h.registry, snapshotWith([mainKey, spareKey]));
        yield* Queue.take(h.ensures);
        yield* Queue.take(h.reads);
        assert.strictEqual(yield* Queue.size(h.ensures), 0);
        assert.strictEqual(yield* Queue.size(h.rebuilds), 0);
      }),
  ),
);

it.effect("settles account homes before the server activates and its sessions start", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    yield* Effect.gen(function* () {
      yield* AccountSwitchingState.AccountSwitchingState;
      assert.strictEqual(yield* Queue.size(harness.ensures), 1);
      assert.strictEqual(yield* pendingReads(harness), 0);
    }).pipe(Effect.provide(harness.layer), Effect.provideService(ServerActivation, Effect.never));
  }),
);

it.effect("creates no transcript link while Claude moves hand over by summary", () =>
  run(
    (harness) =>
      Effect.gen(function* () {
        claudeSwitch.native = false;
        yield* Ref.set(harness.readResults, [[reading(mainKey, 20)], [reading(mainKey, 30)]]);
        yield* Ref.set(harness.overlays, [
          [
            {
              poolKey: pool,
              anchorInstanceId: mainInstance,
              linkedInstanceIds: [spareInstance],
              changedInstanceIds: [spareInstance],
              unlinkedInstanceIds: [],
            },
          ],
        ]);
      }),
    (harness) =>
      Effect.gen(function* () {
        yield* Queue.take(harness.reads);
        yield* SubscriptionRef.set(harness.registry, snapshotWith([mainKey, spareKey]));
        yield* Queue.take(harness.reads);
        assert.strictEqual(yield* Queue.size(harness.ensures), 0);
        assert.strictEqual(yield* Queue.size(harness.rebuilds), 0);
      }),
  ),
);

it.effect("the next snapshot follows a pool edit without a registry change", () =>
  run(
    () => Effect.void,
    (h, state) =>
      Effect.gen(function* () {
        yield* awaitStart(h);
        const book = { ...poolSnapshot.book, memberships: [] };
        yield* SubscriptionRef.set(h.pools, { ...poolSnapshot, book });
        assert.deepEqual((yield* state.snapshot).book, book);
      }),
  ),
);

const testEnv = ServerConfig.layerTest(process.cwd(), { prefix: "t3-planner-limits-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const failedId = RunId.make("failure");
const reset = DateTime.add(start, { hours: 2 });
const early = DateTime.add(start, { hours: 1 });
const turn = (model: string, failed = false, second = false): AccountTurnPlanner.TurnStartInput => {
  const id = ThreadId.make(failed ? "original" : "other");
  const modelSelection = { instanceId: ProviderInstanceId.make("claudeAgent_account_0"), model };
  return {
    thread: {
      thread: {
        id,
        worktreePath: "/project",
        providerInstanceId: modelSelection.instanceId,
        accountPool: { poolId, from: "thread" },
      },
      runs: failed
        ? [
            {
              id: failedId,
              modelSelection,
              providerInstanceId: modelSelection.instanceId,
              status: "failed",
              completedAt: start,
            },
          ]
        : [],
      turnItems: failed
        ? [
            {
              type: "error",
              runId: failedId,
              failure: { class: "usage_limit", resetAt: DateTime.formatIso(reset) },
            },
            ...(second
              ? [{ type: "account_switch", switch: { runId: failedId, reason: "limited" } }]
              : []),
          ]
        : [],
      providerThreads: [],
      providerTurns: [],
      messages: [],
    } as unknown as AccountTurnPlanner.TurnStartInput["thread"],
    run: {
      id: RunId.make("next"),
      modelSelection,
      message: { text: "continue" },
      ...(failed ? { usageLimitContinuationOfRunId: failedId } : {}),
    },
    isInstanceDisabled: () => false,
  };
};
const withServer = <A, E>(
  body: (
    planner: AccountTurnPlanner.AccountTurnPlanner["Service"],
    store: UsageLedgerStore.UsageLedgerStore["Service"],
    h: Harness,
    state: AccountSwitchingState.AccountSwitchingState["Service"],
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const h = yield* makeHarness;
    yield* SubscriptionRef.set(h.registry, snapshotWith([mainKey, spareKey]));
    const services = AccountTurnPlanner.layerWithServices.pipe(
      Layer.provideMerge(h.layer),
      Layer.provide(
        Layer.mergeAll(
          SecureRandom.layerWebCrypto,
          Settings.layerTest({}),
          Layer.mock(ProjectStore.ProjectStoreV2)({}),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
          Layer.mock(ClaudePoolMemory.ClaudePoolMemory)({
            prepare: ({ cwd, poolId: id, instanceId }) => {
              assert.equal(cwd, "/project");
              assert.equal(id, poolId);
              assert.include(["claudeAgent_account_0", "claudeAgent_account_1"], instanceId);
              return Effect.succeed(null);
            },
          }),
        ),
      ),
      Layer.provideMerge(ConfirmedLimits.layer),
      Layer.provideMerge(UsageLedgerStore.layer),
    );
    return yield* Effect.gen(function* () {
      yield* awaitStart(h);
      return yield* body(
        yield* AccountTurnPlanner.AccountTurnPlanner,
        yield* UsageLedgerStore.UsageLedgerStore,
        h,
        yield* AccountSwitchingState.AccountSwitchingState,
      );
    }).pipe(
      Effect.provide(services),
      Effect.provideService(AccountTurnPlanner.AccountTurnPlannerSlot, { current: null }),
      Effect.provideService(ConfirmedLimits.ConfirmedLimitsSlot, { current: null }),
    );
  });

it.effect.each(["whole", "model", "missing"] as const)(
  "a %s Claude confirmation survives the stored failure, healthy readings and restart",
  (kind) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start.epochMilliseconds);
      const limit = {
        accountKey: mainKey,
        modelIds: kind === "whole" ? null : ["opus"],
        windowId: kind === "missing" ? null : "seven_day",
        confirmedAt: start,
        until: reset,
      };
      for (const restart of [false, true]) {
        yield* withServer((planner, store, h, state) =>
          Effect.gen(function* () {
            if (!restart) {
              if (kind !== "missing") yield* store.recordConfirmedLimit(limit);
              const decision = yield* planner.planTurnStart(turn("opus", true));
              assert.equal(decision._tag === "move" && decision.record.toAccountKey, spareKey);
            }
            yield* Ref.set(h.readResults, [[reading(mainKey, 0)]]);
            yield* state.refresh("usageLimits");
            assert.deepEqual(yield* store.confirmedLimits(start), [limit]);
            for (const model of ["opus", "sonnet"]) {
              const next = yield* planner.planTurnStart(turn(model));
              assert.equal(
                next._tag === "move" ? next.record.toAccountKey : next._tag,
                model === "opus" || kind === "whole" ? spareKey : "stay",
              );
            }
            if (restart) {
              yield* TestClock.setTime(reset.epochMilliseconds);
              assert.deepEqual(yield* planner.planTurnStart(turn("opus")), { _tag: "stay" });
            }
          }),
        );
      }
    }).pipe(Effect.provide(testEnv)),
);

it.effect(
  "a second mid-turn limit remembers the blocked accounts and original end across restarts",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start.epochMilliseconds);
      const retry = turn("opus", true, true);
      yield* withServer((planner, store) =>
        Effect.gen(function* () {
          yield* store.recordConfirmedLimit({
            accountKey: spareKey,
            modelIds: null,
            windowId: "weekly",
            confirmedAt: start,
            until: early,
          });
          assert.deepEqual(yield* planner.planTurnStart(retry), {
            _tag: "wait",
            wait: { reason: "limit", accountKey: spareKey, until: early, canSpendKept: false },
          });
        }),
      );
      yield* withServer((planner, store) =>
        Effect.gen(function* () {
          assert.deepEqual(yield* store.midTurnWait(failedId), {
            until: early,
            blockedAccountKeys: [mainKey, spareKey],
          });
          yield* store.clearConfirmedLimits(spareKey, { windowIds: ["weekly"], unnamed: false });
          const result = yield* planner.planTurnStart(retry);
          assert.equal(result._tag === "move" && result.record.toAccountKey, spareKey);
        }),
      );
    }).pipe(Effect.provide(testEnv)),
);

it.effect(
  "a redeemed credit ends a queued continuation's limit even when its failure is replayed",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start.epochMilliseconds);
      const retry = turn("opus", true, true);
      const other = {
        accountKey: mainKey,
        windowId: "seven_day_sonnet",
        modelIds: ["sonnet"],
        confirmedAt: start,
        until: reset,
      };
      yield* withServer((planner, store) =>
        Effect.gen(function* () {
          yield* store.recordConfirmedLimit(other);
          yield* store.recordConfirmedLimit({
            accountKey: mainKey,
            windowId: "seven_day_opus",
            modelIds: ["opus"],
            confirmedAt: start,
            until: reset,
          });
          assert.deepEqual(yield* planner.planTurnStart(retry), {
            _tag: "wait",
            wait: { reason: "limit", accountKey: mainKey, until: reset, canSpendKept: false },
          });
          yield* store.clearConfirmedLimits(mainKey, {
            windowIds: ["seven_day_opus"],
            unnamed: false,
          });
        }),
      );
      yield* withServer((planner, store) =>
        Effect.gen(function* () {
          assert.deepEqual(yield* planner.planTurnStart(retry), { _tag: "stay" });
          assert.deepEqual(yield* store.confirmedLimits(start), [other]);
        }),
      );
    }).pipe(Effect.provide(testEnv)),
);
