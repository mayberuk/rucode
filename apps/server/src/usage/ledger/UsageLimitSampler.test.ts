import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AccountKey } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { codexRateLimitsToLimits } from "../../provider/codexUsageLimits.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../../provider/testUtils/providerRegistryMock.ts";
import * as UsageLedgerStore from "./UsageLedgerStore.ts";
import * as UsageLimitSampler from "./UsageLimitSampler.ts";

const NOW = Date.parse("2026-12-11T12:00:00.000Z");
const RESET = "2026-12-11T15:00:00.000Z";
const LATER_RESET = "2026-12-11T20:00:00.000Z";
const main = AccountKey.make("acct-main");
const work = AccountKey.make("acct-work");
const claude = ProviderInstanceId.make("claude-main");
const claudeTwin = ProviderInstanceId.make("claude-twin");
const codex = ProviderInstanceId.make("codex-work");
const cursor = ProviderInstanceId.make("cursor");

const testEnv = ServerConfig.layerTest(process.cwd(), { prefix: "t3-usage-sampler-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const window = (
  id: string,
  kind: ServerProviderUsageWindow["kind"],
  usedPercent: number,
  resetsAt?: string,
): ServerProviderUsageWindow => ({
  id,
  kind,
  label: id,
  usedPercent,
  ...(resetsAt === undefined ? {} : { resetsAt }),
});
const session = (usedPercent: number, resetsAt = RESET) =>
  window("five_hour", "session", usedPercent, resetsAt);

/** A provider whose limits were read at the current test time. */
const reading = Effect.fn("reading")(function* (
  instanceId: ProviderInstanceId,
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  options: { readonly driver?: string; readonly unavailable?: true } = {},
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  return {
    instanceId,
    driver: ProviderDriverKind.make(options.driver ?? "claudeAgent"),
    enabled: true,
    installed: true,
    version: "test",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows,
      ...(options.unavailable ? { unavailable: { reason: "probeFailed" as const } } : {}),
    },
  } satisfies ServerProvider;
});

const openStore = Effect.gen(function* () {
  const store = Context.get(
    yield* Layer.build(UsageLedgerStore.layer),
    UsageLedgerStore.UsageLedgerStore,
  );
  for (const [providerInstanceId, accountKey] of [
    [claude, main],
    [claudeTwin, main],
    [codex, work],
    [cursor, work],
  ] as const) {
    yield* store.recordBinding({
      providerInstanceId,
      accountKey,
      at: DateTime.makeUnsafe(NOW - 3_600_000),
    });
  }
  return store;
});

const start = Effect.fn("start")(function* (store: UsageLedgerStore.UsageLedgerStore["Service"]) {
  const changes = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
  const consumed = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
  const registry = Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.gen(function* () {
      const base = yield* ProviderRegistry.ProviderRegistry;
      return {
        ...base,
        streamChanges: Stream.fromQueue(changes).pipe(
          Stream.tap((batch) => Queue.offer(consumed, batch)),
        ),
      } satisfies ProviderRegistry.ProviderRegistry["Service"];
    }),
  ).pipe(Layer.provide(ProviderRegistryMock.layer()));
  yield* Layer.build(
    UsageLimitSampler.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          registry,
          Layer.succeed(UsageLedgerStore.UsageLedgerStore, store),
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make("env-devbox")),
          }),
        ),
      ),
    ),
  );
  /** Publishes one registry change and returns once the sampler has handled it. */
  return Effect.fn("publish")(function* (batch: ReadonlyArray<ServerProvider>) {
    yield* Queue.offer(changes, batch);
    yield* Queue.take(consumed);
    // The sampler pulls the next change only after it finished the previous one.
    yield* Queue.offer(changes, []);
    yield* Queue.take(consumed);
  });
});

const samples = (store: UsageLedgerStore.UsageLedgerStore["Service"], accountKey = main) =>
  store
    .limitSamples({ accountKey, since: DateTime.makeUnsafe(0) })
    .pipe(
      Effect.map((all) =>
        all.map((sample) => [
          sample.windowId,
          DateTime.toEpochMillis(sample.observedAt) - NOW,
          sample.usedPercent,
          sample.resetsAt === null ? null : DateTime.formatIso(sample.resetsAt),
        ]),
      ),
    );

const setup = Effect.gen(function* () {
  yield* TestClock.setTime(NOW);
  const store = yield* openStore;
  const publish = yield* start(store);
  return { store, publish };
});

it.effect("stores every window kind of a bound Claude or Codex account under its account key", () =>
  Effect.gen(function* () {
    const { store, publish } = yield* setup;
    yield* publish([
      yield* reading(claude, [
        session(12.5),
        window("seven_day_sonnet", "weekly", 40, LATER_RESET),
        window("monthly_spend", "monthly", 3),
      ]),
      yield* reading(codex, [window("primary", "session", 70, RESET)], { driver: "codex" }),
    ]);
    assert.deepStrictEqual(yield* samples(store), [
      ["five_hour", 0, 12.5, RESET],
      ["monthly_spend", 0, 3, null],
      ["seven_day_sonnet", 0, 40, LATER_RESET],
    ]);
    assert.deepStrictEqual(yield* samples(store, work), [["primary", 0, 70, RESET]]);
    const [first] = yield* store.limitSamples({
      accountKey: work,
      since: DateTime.makeUnsafe(0),
    });
    assert.strictEqual(first?.environmentId, "env-devbox");
  }).pipe(Effect.scoped, Effect.provide(testEnv)),
);

it.effect("stores a change at most once a minute and nothing for an unchanged reading", () =>
  Effect.gen(function* () {
    const { store, publish } = yield* setup;
    const at = (usedPercent: number, resetsAt?: string) =>
      Effect.flatMap(reading(claude, [session(usedPercent, resetsAt)]), (p) => publish([p]));
    yield* at(10);
    yield* TestClock.adjust("2 minutes");
    yield* at(10);
    assert.deepStrictEqual(yield* samples(store), [["five_hour", 0, 10, RESET]]);

    yield* at(11);
    yield* TestClock.adjust("59999 millis");
    yield* at(12);
    assert.lengthOf(yield* samples(store), 2);

    yield* TestClock.adjust("1 millis");
    yield* at(12);
    yield* TestClock.adjust("1 minute");
    yield* at(12, LATER_RESET);
    assert.deepStrictEqual(yield* samples(store), [
      ["five_hour", 0, 10, RESET],
      ["five_hour", 120_000, 11, RESET],
      ["five_hour", 180_000, 12, RESET],
      ["five_hour", 240_000, 12, LATER_RESET],
    ]);
  }).pipe(Effect.scoped, Effect.provide(testEnv)),
);

it.effect("counts two instances of one account as one window", () =>
  Effect.gen(function* () {
    const { store, publish } = yield* setup;
    yield* publish([
      yield* reading(claude, [session(10)]),
      yield* reading(claudeTwin, [session(10)]),
    ]);
    yield* TestClock.adjust("30 seconds");
    yield* publish([yield* reading(claudeTwin, [session(11)])]);
    assert.deepStrictEqual(yield* samples(store), [["five_hour", 0, 10, RESET]]);
  }).pipe(Effect.scoped, Effect.provide(testEnv)),
);

it.effect("does not repeat an unchanged window after a restart", () =>
  Effect.gen(function* () {
    const { store, publish } = yield* setup;
    yield* publish([yield* reading(claude, [session(10)])]);
    yield* TestClock.adjust("2 minutes");
    const restarted = yield* start(store);
    yield* restarted([yield* reading(claude, [session(10)])]);
    assert.deepStrictEqual(yield* samples(store), [["five_hour", 0, 10, RESET]]);
  }).pipe(Effect.scoped, Effect.provide(testEnv)),
);

it.effect("reads a stored sample once for an unchanged window after a restart", () =>
  Effect.gen(function* () {
    const { store, publish } = yield* setup;
    yield* publish([yield* reading(claude, [session(10)])]);
    yield* TestClock.adjust("2 minutes");
    let reads = 0;
    const restarted = yield* start({
      ...store,
      limitSamples: (query) => {
        reads++;
        return store.limitSamples(query);
      },
    });
    yield* restarted([yield* reading(claude, [session(10)])]);
    yield* TestClock.adjust("2 minutes");
    yield* restarted([yield* reading(claude, [session(10)])]);
    assert.strictEqual(reads, 1);
  }).pipe(Effect.scoped, Effect.provide(testEnv)),
);

it.effect("stores nothing for an unbound instance, another provider or an unreadable reading", () =>
  Effect.gen(function* () {
    const { store, publish } = yield* setup;
    yield* publish([
      yield* reading(ProviderInstanceId.make("claude-unbound"), [session(10)]),
      yield* reading(cursor, [session(20)], { driver: "cursor" }),
      yield* reading(claude, [session(30)], { unavailable: true }),
    ]);
    assert.deepStrictEqual(yield* samples(store), []);
    assert.deepStrictEqual(yield* samples(store, work), []);
  }).pipe(Effect.scoped, Effect.provide(testEnv)),
);

it.effect("keys a reading by the account the instance is bound to now", () =>
  Effect.gen(function* () {
    const { store, publish } = yield* setup;
    yield* store.recordBinding({
      providerInstanceId: claude,
      accountKey: work,
      at: DateTime.makeUnsafe(NOW),
    });
    yield* publish([yield* reading(claude, [session(10)])]);
    assert.deepStrictEqual(yield* samples(store), []);
    assert.deepStrictEqual(yield* samples(store, work), [["five_hour", 0, 10, RESET]]);
  }).pipe(Effect.scoped, Effect.provide(testEnv)),
);

it.effect("retries a reading whose write failed and keeps following changes", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW);
    const store = yield* openStore;
    let failures = 1;
    const publish = yield* start({
      ...store,
      insertLimitSamples: (batch) =>
        failures-- > 0
          ? Effect.fail(
              new UsageLedgerStore.UsageLedgerStoreError({
                operation: "insertLimitSamples",
                cause: "disk full",
              }),
            )
          : store.insertLimitSamples(batch),
    });
    yield* publish([yield* reading(claude, [session(10)])]);
    assert.deepStrictEqual(yield* samples(store), []);
    yield* publish([yield* reading(claude, [session(10)])]);
    assert.deepStrictEqual(yield* samples(store), [["five_hour", 0, 10, RESET]]);
  }).pipe(Effect.scoped, Effect.provide(testEnv)),
);

it.effect("samples a weekly Codex primary and distinguishes a five-hour primary", () =>
  Effect.gen(function* () {
    const { store, publish } = yield* setup;
    const primary = (windowDurationMins: number) =>
      codexRateLimitsToLimits({
        snapshot: {
          primary: { usedPercent: 85, windowDurationMins, resetsAt: Date.parse(RESET) / 1000 },
        },
        checkedAt: DateTime.formatIso(DateTime.makeUnsafe(NOW)),
      }).windows;
    yield* publish([
      yield* reading(codex, primary(10_080), { driver: "codex" }),
      yield* reading(claudeTwin, primary(300), { driver: "codex" }),
      yield* reading(claude, [
        window("seven_day_sonnet", "weekly", 97, RESET),
        { ...window("model", "weekly", 97, RESET), modelIds: ["opus"] },
      ]),
    ]);
    const expected = [
      {
        accountKey: work,
        resetsAt: DateTime.makeUnsafe(RESET),
        leftPercent: 15,
        sampleAgeMs: Date.parse(RESET) - NOW,
      },
    ];
    const before = yield* store.expiredAllowance(DateTime.makeUnsafe(RESET));
    const pruned = yield* store.prune({
      recordsBefore: null,
      samplesBefore: DateTime.makeUnsafe(NOW + 86_400_000),
    });
    const after = yield* store.expiredAllowance(DateTime.makeUnsafe(NOW + 36 * 86_400_000));
    assert.deepStrictEqual([before, pruned.samples, after], [expected, 3, expected]);
  }).pipe(Effect.scoped, Effect.provide(testEnv)),
);
