import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  LAUNCH_FACT_KEY,
  listLaunches,
  readLaunch,
  recordLaunch,
  recordRepeatedLaunch,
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

it.effect.each<{ name: string; fields: Partial<LaunchRecord> }>([
  { name: "an expected time", fields: { doneBy: "2026-12-22T12:00:00.000Z" } },
  { name: "no expected time", fields: { doneBy: null } },
  {
    name: "a finish time and spending limit",
    fields: { doneBy: "2026-12-22T12:00:00.000Z", budgetUsd: 12.5 },
  },
  {
    name: "a time and no initiative",
    fields: { initiativeId: null, doneBy: "2026-12-22T12:00:00.000Z" },
  },
])("reads back a launch stored with $name", ({ fields }) =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore.CoordinatorStore;
    yield* recordLaunch(store, driver, launch(fields));

    assert.deepStrictEqual(yield* readLaunch(store, driver), { ...launch(), ...fields });
    assert.deepStrictEqual(yield* listLaunches(store), [
      { threadId: driver, record: { ...launch(), ...fields } },
    ]);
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

it.effect("a repeated launch keeps the first record, and is recorded when there is none", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore.CoordinatorStore;
    const first = launch();
    const repeat = launch({
      initiativeId: "other-initiative",
      launcherThreadId: otherPlanner,
      recordedAt: "2026-12-22T09:05:00.000Z",
    });
    yield* recordLaunch(store, driver, first);

    assert.deepStrictEqual(yield* recordRepeatedLaunch(store, driver, repeat), first);
    assert.deepStrictEqual(yield* readLaunch(store, driver), first);
    assert.deepStrictEqual(yield* recordRepeatedLaunch(store, secondDriver, repeat), repeat);
    assert.deepStrictEqual(yield* readLaunch(store, secondDriver), repeat);
  }).pipe(Effect.provide(storeLayer)),
);

it.effect("lists every launch with its record, leaving out other facts", () =>
  Effect.gen(function* () {
    const store = yield* CoordinatorStore.CoordinatorStore;
    const first = launch();
    const second = launch({ initiativeId: "other-initiative", providerInstance: null });
    const elsewhere = launch({ launcherThreadId: otherPlanner, orchestratorSession: null });
    const orphan = launch({ launcherThreadId: null });
    yield* recordLaunch(store, driver, first);
    yield* recordLaunch(store, secondDriver, second);
    yield* recordLaunch(store, orphanDriver, orphan);
    yield* recordLaunch(store, brokenDriver, elsewhere);
    yield* store.putFact({
      threadId: driver,
      factKey: "provider",
      value: launch({ initiativeId: "not-a-launch" }),
      source: "rucode-events",
      observedAt: "2026-12-22T09:00:00.000Z",
      budgetSeconds: null,
    });

    assert.sameDeepMembers(
      [...(yield* listLaunches(store))],
      [
        { threadId: driver, record: first },
        { threadId: secondDriver, record: second },
        { threadId: orphanDriver, record: orphan },
        { threadId: brokenDriver, record: elsewhere },
      ],
    );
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

    assert.deepStrictEqual(yield* listLaunches(store), [{ threadId: driver, record: good }]);
  }).pipe(Effect.provide(storeLayer)),
);
