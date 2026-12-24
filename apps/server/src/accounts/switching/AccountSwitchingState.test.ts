import { afterEach, assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  AccountKey,
  AccountPoolKey,
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  type AccountRegistrySnapshot,
  type AccountSwitchingSettings,
  type ServerProvider,
  type ServerSettings,
  type UsageAccountReading,
  type UsageMachineAnswer,
} from "@t3tools/contracts";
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

const makeHarness = Effect.gen(function* () {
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
