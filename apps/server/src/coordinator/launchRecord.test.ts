import { ThreadId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  initiativeGroupId,
  LAUNCH_FACT_KEY,
  listLaunchesByLauncher,
  readLaunch,
  recordLaunch,
  type LaunchRecord,
} from "./launchRecord.ts";

const storeLayer = CoordinatorStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const planner = ThreadId.make("thread:planner");
const otherPlanner = ThreadId.make("thread:other-planner");
const driver = ThreadId.make("thread:driver");
const secondDriver = ThreadId.make("thread:second-driver");
const orphanDriver = ThreadId.make("thread:orphan-driver");
const brokenDriver = ThreadId.make("thread:broken-driver");

const launch = (overrides: Partial<LaunchRecord> = {}): LaunchRecord => ({
  initiativeId: "rucode-small-fixes",
  launcherThreadId: planner,
  orchestratorSession: "dp-session-1",
  providerInstance: "codex",
  recordedAt: "2026-12-22T09:00:00.000Z",
  ...overrides,
});

it("names an initiative's group init- and the slug", () => {
  assert.strictEqual(initiativeGroupId("rucode-small-fixes"), "init-rucode-small-fixes");
});

it.effect("stores one launch fact per driver and reads it back", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore.CoordinatorStore;
    const record = launch();
    yield* recordLaunch(store, driver, record);

    assert.deepStrictEqual(yield* readLaunch(store, driver), record);
    assert.deepStrictEqual(yield* store.getFacts(driver), [
      {
        threadId: driver,
        factKey: "launch",
        value: record,
        source: "rucode-events",
        observedAt: "2026-12-22T09:00:00.000Z",
        budgetSeconds: null,
      },
    ]);
    assert.strictEqual(yield* readLaunch(store, secondDriver), null);
  }).pipe(Effect.provide(storeLayer)),
);

it.effect("a second record for the same driver replaces the first", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore.CoordinatorStore;
    yield* recordLaunch(store, driver, launch());
    const retried = launch({
      orchestratorSession: "dp-session-2",
      launcherThreadId: null,
      recordedAt: "2026-12-22T09:05:00.000Z",
    });
    yield* recordLaunch(store, driver, retried);

    assert.deepStrictEqual(yield* readLaunch(store, driver), retried);
    assert.strictEqual((yield* store.getFacts(driver)).length, 1);
  }).pipe(Effect.provide(storeLayer)),
);

it.effect("groups drivers by launcher, leaving out launches with no launcher and other facts", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore.CoordinatorStore;
    const first = launch();
    const second = launch({ initiativeId: "other-initiative", providerInstance: null });
    const elsewhere = launch({ launcherThreadId: otherPlanner, orchestratorSession: null });
    yield* recordLaunch(store, driver, first);
    yield* recordLaunch(store, secondDriver, second);
    yield* recordLaunch(store, orphanDriver, launch({ launcherThreadId: null }));
    yield* recordLaunch(store, brokenDriver, elsewhere);
    yield* store.putFact({
      threadId: driver,
      factKey: "provider",
      value: launch({ initiativeId: "not-a-launch" }),
      source: "rucode-events",
      observedAt: "2026-12-22T09:00:00.000Z",
      budgetSeconds: null,
    });

    const byLauncher = yield* listLaunchesByLauncher(store);
    assert.deepStrictEqual([...byLauncher.keys()].toSorted(), [otherPlanner, planner].toSorted());
    assert.sameDeepMembers(
      [...(byLauncher.get(planner) ?? [])],
      [
        { threadId: driver, record: first },
        { threadId: secondDriver, record: second },
      ],
    );
    assert.deepStrictEqual(byLauncher.get(otherPlanner), [
      { threadId: brokenDriver, record: elsewhere },
    ]);
  }).pipe(Effect.provide(storeLayer)),
);

it.effect("skips a launch fact that does not decode", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore.CoordinatorStore;
    const good = launch();
    yield* recordLaunch(store, driver, good);
    const malformed = [
      { initiativeId: "Not A Slug", launcherThreadId: planner },
      "launched",
      { ...good, recordedAt: undefined },
    ];
    for (const [index, value] of malformed.entries()) {
      const threadId = ThreadId.make(`thread:malformed-${index}`);
      yield* store.putFact({
        threadId,
        factKey: LAUNCH_FACT_KEY,
        value,
        source: "rucode-events",
        observedAt: "2026-12-22T09:00:00.000Z",
        budgetSeconds: null,
      });
      assert.strictEqual(yield* readLaunch(store, threadId), null);
    }

    const byLauncher = yield* listLaunchesByLauncher(store);
    assert.deepStrictEqual(
      [...byLauncher.entries()],
      [[planner, [{ threadId: driver, record: good }]]],
    );
  }).pipe(Effect.provide(storeLayer)),
);
