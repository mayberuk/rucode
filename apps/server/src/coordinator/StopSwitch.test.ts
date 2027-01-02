import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ThreadId, RunId } from "@t3tools/contracts/baseSchemas";
import type { Hold } from "@t3tools/contracts/coordinator";
import type { DispatchInstructionEntry } from "@t3tools/contracts/dispatchInstruction";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { StopSwitch } from "../chief/services.ts";
import { DispatchInstructions } from "../dispatchInstruction/DispatchInstructions.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as Stream from "effect/Stream";
import { usageTestLayer } from "./CoordinatorUsage.testkit.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CoordinatorRegistry, layer as registryLayer } from "./CoordinatorRegistry.ts";
import { StopControl, SwitchSlot, controlLayer, layer, unavailable } from "./StopSwitch.ts";
import {
  WakeScheduler,
  layer as schedulerLayer,
  CacheWindowSource,
  WakeDelivery,
} from "./WakeScheduler.ts";

const coordinator = ThreadId.make("owner");
const plain = ThreadId.make("plain");
const dispatch = ThreadId.make("dispatch");
const personal = ThreadId.make("personal");
const stopped = ThreadId.make("stopped");
const snoozed = ThreadId.make("snoozed");
const at = "2026-12-12T12:00:00.000Z";
const personHold: Hold = {
  setBy: "person",
  until: "2027-01-01T12:00:00.000Z",
  reason: "Review first",
};
const profile = {
  name: "Work",
  scope: { patterns: [], unmatched: true },
  providerInstanceId: "work",
  model: "model-a",
  dailyBudgetUsd: 10,
  createdAt: at,
};
const infra = registryLayer.pipe(
  Layer.provideMerge(Layer.mergeAll(EventSink.layer, CoordinatorStore.layer, usageTestLayer)),
  Layer.provideMerge(Layer.mergeAll(EventStore.layer, ProjectionStore.layer)),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(Layer.merge(NodeCrypto.layerDigest, NodeCrypto.layer)),
);
const fixture = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse(at));
  const store = yield* CoordinatorStore.CoordinatorStore;
  const registry = yield* CoordinatorRegistry;
  const sink = yield* EventSink.EventSinkV2;
  const timestamp = DateTime.makeUnsafe(at);
  yield* store.putSetting("coordinatorProfile", profile, at);
  yield* registry.setCoordinatorThread(coordinator);
  const add = Effect.fn("test.add")(function* (
    id: ThreadId,
    status: "running" | "interrupted" | "completed",
  ) {
    const thread = makeThread(id, timestamp, {
      createdBy: "agent",
      worktreePath: "/work/" + id,
      ...(id === snoozed ? { snoozedUntil: DateTime.makeUnsafe(personHold.until) } : {}),
    });
    yield* sink.write({
      events: [
        threadCreatedEvent("create:" + id, thread),
        runEvent(
          "start:" + id,
          "run.created",
          makeRun(id, RunId.make("run:" + id), timestamp, { status }),
        ),
      ],
    });
    if (id === coordinator) return;
    yield* registry.oversee({
      threadId: id,
      reason: id === dispatch ? "dispatch-driver" : "launched-by-coordinator",
      createdBy: "coordinator",
    });
  });
  const finish = (id: ThreadId) =>
    sink.write({
      events: [
        runEvent("end:" + id, "run.updated", makeRun(id, RunId.make("run:" + id), timestamp)),
      ],
    });
  const held = (id: ThreadId) =>
    registry.hygieneFor(id).pipe(Effect.map((facts) => facts?.hold ?? null));
  const entries: DispatchInstructionEntry[] = [];
  const delivered: string[] = [];
  const live = controlLayer.pipe(
    Layer.provideMerge(schedulerLayer),
    Layer.provideMerge(layer),
    Layer.provide(
      Layer.mergeAll(
        Layer.sync(SwitchSlot, () => ({ current: unavailable })),
        Layer.succeed(CacheWindowSource, {
          read: () =>
            Effect.succeed({ value: null, observedAt: at, source: "assumed", budgetSeconds: null }),
        }),
        Layer.succeed(WakeDelivery, {
          deliver: () => Effect.die("unexpected wake"),
          queued: () => Effect.succeed(new Map()),
          withdraw: () => Effect.void,
        }),
        Layer.succeed(DispatchInstructions, {
          lists: () => Stream.empty,
          list: () => Effect.succeed(entries),
          preview: () =>
            Effect.succeed({ confirm: "confirm", digest: "digest", account: "account" }),
          record: (input) =>
            Effect.sync(() => {
              const instruction = {
                ...input,
                id: input.requestId,
                run: input.slug,
                account: "account",
                machine: "machine",
                operator: "operator",
                digest: "digest",
                givenAt: at,
              };
              entries.push({
                instruction,
                verified: true,
                state: "accepted",
                ack: null,
                problem: "",
              });
              return { instruction, duplicate: false };
            }),
          deliver: ({ kind, threadId }) =>
            Effect.sync(() => {
              assert.strictEqual(threadId, dispatch);
              delivered.push(kind);
              return { delivery: "steered" as const, message: null };
            }),
        }),
      ),
    ),
  );
  const observe = Effect.fn("test.observe")(function* (usd: number) {
    const control = yield* StopControl;
    const local = yield* DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);
    yield* control.observe(coordinator, {
      usd,
      day: DateTime.formatIsoDate(local),
      calls: 2,
      unpricedTurns: 0,
      dailyBudgetUsd: 10,
    });
  });
  return { live, store, held, add, finish, registry, delivered, observe };
});

it.effect("returns to stopping if a held driver starts another turn", () =>
  Effect.gen(function* () {
    const { live, add, held, observe } = yield* fixture;
    yield* add(plain, "completed");
    yield* Effect.gen(function* () {
      const control = yield* StopSwitch;
      yield* control.set(false);
      assert.strictEqual(yield* control.state, "off");
      const sink = yield* EventSink.EventSinkV2;
      const run = makeRun(plain, RunId.make("manual"), yield* DateTime.now, {
        ordinal: 2,
        status: "running",
      });
      yield* sink.write({ events: [runEvent("manual-start", "run.created", run)] });
      yield* observe(0);
      assert.strictEqual(yield* control.state, "stopping");
      yield* sink.write({
        events: [
          runEvent("manual-end", "run.updated", {
            ...run,
            status: "completed",
            completedAt: yield* DateTime.now,
          }),
        ],
      });
      yield* TestClock.adjust("15 seconds");
      assert.strictEqual(yield* control.state, "off");
      assert.isNotNull(yield* held(plain));
    }).pipe(Effect.provide(live));
  }).pipe(Effect.provide(infra)),
);

it.effect("finishes the same steps across a restart and resumes only its own holds", () =>
  Effect.gen(function* () {
    const { live, held, add, finish, registry, delivered, store } = yield* fixture;
    yield* add(coordinator, "running");
    yield* add(snoozed, "completed");
    yield* add(plain, "running");
    yield* add(dispatch, "running");
    yield* add(personal, "completed");
    yield* add(stopped, "interrupted");
    yield* registry.setHold(personal, personHold);
    yield* store.putDispatchRun({
      pid: 1,
      openedAt: at,
      view: {
        run: "wave-one",
        part: "build",
        initiative: "delivery",
        wave: 1,
        dir: "/work/other-checkout",
        role: "wave-run",
        state: "open",
        phases: { total: 3, passed: 1, failed: 0 },
        lastRowAt: at,
        everySeconds: 60,
        outcome: null,
        gate: null,
        openDecisions: [],
        resolvedDecisions: [],
        silenceConfirmed: null,
        threadId: dispatch,
      },
    });
    yield* Effect.gen(function* () {
      const control = yield* StopSwitch;
      yield* control.set(false);
      assert.strictEqual(yield* control.state, "stopping");
      assert.deepStrictEqual(yield* control.mayStart, {
        allowed: false,
        reason: "This coordinator is switched off.",
      });
      assert.deepStrictEqual(delivered, ["hold"]);
      assert.isNull(yield* held(plain));
      assert.isNull(yield* held(dispatch));
    }).pipe(Effect.provide(live));
    const late = ThreadId.make("added-after-stop");
    yield* add(late, "completed");
    yield* finish(dispatch);
    yield* Effect.gen(function* () {
      const control = yield* StopSwitch;
      assert.strictEqual(yield* control.state, "stopping");
      assert.strictEqual((yield* held(dispatch))?.setBy, "coordinator");
      assert.isNull(yield* held(plain));
      yield* finish(plain);
      yield* TestClock.adjust("15 seconds");
      assert.strictEqual((yield* held(plain))?.setBy, "coordinator");
      assert.strictEqual(yield* control.state, "stopping");
      yield* finish(coordinator);
      yield* TestClock.adjust("15 seconds");
      assert.strictEqual(yield* control.state, "off");
      assert.isNull(yield* held(snoozed));
      assert.isNull(yield* held(late));
      assert.isNull(yield* held(stopped));
      yield* registry.setHold(plain, personHold);
      yield* registry.setHold(dispatch, null);
      yield* control.set(true);
      assert.strictEqual(yield* control.state, "on");
      assert.deepStrictEqual(delivered, ["hold", "resume"]);
      assert.deepStrictEqual(yield* held(personal), personHold);
      assert.deepStrictEqual(yield* held(plain), personHold);
      assert.isNull(yield* held(dispatch));
    }).pipe(Effect.provide(live));
  }).pipe(Effect.provide(infra)),
);

it.effect(
  "leaves legacy limits informational, warns once, and releases at a higher limit or local midnight",
  () =>
    Effect.gen(function* () {
      const { live, store, held, add, observe } = yield* fixture;
      yield* add(plain, "completed");
      yield* Effect.gen(function* () {
        const control = yield* StopSwitch;
        const warnings = (yield* WakeScheduler).pending;
        yield* observe(12);
        assert.strictEqual(yield* control.state, "on");
        assert.isEmpty(yield* warnings);
        yield* store.putSetting("coordinatorProfile", { ...profile, limitStops: true }, at);
        yield* observe(7.99);
        assert.isEmpty(yield* warnings);
        yield* observe(8);
        yield* observe(9);
        assert.deepStrictEqual(
          (yield* warnings).map((item) => item.count),
          [1],
        );
        yield* observe(10);
        assert.strictEqual(yield* control.state, "limit");
        assert.deepStrictEqual(yield* control.mayStart, {
          allowed: false,
          reason: "This coordinator reached today's limit.",
        });
        assert.isNotNull(yield* held(plain));
        yield* observe(7);
        assert.strictEqual(yield* control.state, "limit");
        yield* store.putSetting(
          "coordinatorProfile",
          { ...profile, limitStops: true, dailyBudgetUsd: 12 },
          at,
        );
        yield* observe(10);
        assert.isNull(yield* held(plain));
        assert.strictEqual(yield* control.state, "on");
        yield* observe(12);
        assert.strictEqual(yield* control.state, "limit");
        const local = yield* DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone);
        const midnight = DateTime.toEpochMillis(
          DateTime.startOf(DateTime.add(local, { days: 1 }), "day"),
        );
        yield* TestClock.setTime(midnight);
        yield* observe(0);
        assert.strictEqual(yield* control.state, "on");
        assert.isNull(yield* held(plain));
        assert.deepStrictEqual(
          (yield* warnings).map((item) => item.count),
          [1],
        );
      }).pipe(Effect.provide(live));
    }).pipe(Effect.provide(infra)),
);
