import { ThreadId, type IsoDateTime } from "@t3tools/contracts/baseSchemas";
import {
  StandingOrderId,
  WatchId,
  type GrantEntry,
  type StandingOrder,
} from "@t3tools/contracts/coordinator";
import { assert, describe, it } from "@effect/vitest";
import { RUCODE_FLAG_INSTRUCTION } from "@t3tools/provider-core/server/runtimeInstructions";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";

import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { GRANT_SEED } from "./grantSeed.ts";
import {
  StandingOrders,
  coordinatorMandate,
  layer as ordersLayer,
  standingOrdersFit,
} from "./StandingOrders.ts";

const START = "2026-12-13T10:30:00.000Z";
const overseer = {
  name: "Personal",
  environmentLabel: "devbox · biruk",
  threadId: ThreadId.make("thread:coordinator"),
  title: "Coordinator",
};
const worker = ThreadId.make("thread:worker");
const otherWorker = ThreadId.make("thread:other");
const person = { kind: "person" } as const;
const asThread = { kind: "thread", threadId: worker } as const;

const testLayer = ordersLayer.pipe(
  Layer.provideMerge(
    CoordinatorStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
  ),
);

const begin = Effect.gen(function* () {
  yield* TestClock.setTime(Date.parse(START));
  return yield* StandingOrders;
});

const byteLength = (text: string) => new TextEncoder().encode(text).length;
const failureOf = <A, E extends { readonly reason: string }>(result: Result.Result<A, E>) =>
  Result.isFailure(result) ? result.failure.reason : "succeeded";

const SEED_1 =
  "Measure before scaling: change workers or shares only with a measured share-versus-use reading.";
const SEED_2 = "Route about half of the work to Codex while its headroom is above 20%.";

describe("the seeded standing orders", () => {
  it.effect(
    "start as the two orders Biruk gave, for every overseen thread, stamped with the start time",
    () =>
      Effect.gen(function* () {
        const orders = yield* begin;
        const listed = yield* orders.list;

        assert.deepStrictEqual(
          listed.toSorted((a, b) => (a.id < b.id ? -1 : 1)),
          [
            {
              id: StandingOrderId.make("order_seed-1"),
              text: SEED_1,
              scope: { kind: "all-overseen" },
              createdAt: listed[0]!.createdAt,
              createdBy: "person",
              retiredAt: null,
            },
            {
              id: StandingOrderId.make("order_seed-2"),
              text: SEED_2,
              scope: { kind: "all-overseen" },
              createdAt: listed[0]!.createdAt,
              createdBy: "person",
              retiredAt: null,
            },
          ],
        );
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("are never put back once the person has retired them all", () =>
    Effect.gen(function* () {
      const orders = yield* begin;
      for (const order of yield* orders.list) yield* orders.retire(order.id);
      assert.deepStrictEqual(yield* orders.list, []);

      const context = yield* Layer.build(Layer.fresh(ordersLayer));
      const restarted = Context.get(context, StandingOrders);
      assert.deepStrictEqual(yield* restarted.list, []);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("are not duplicated by a second start", () =>
    Effect.gen(function* () {
      yield* begin;
      const context = yield* Layer.build(Layer.fresh(ordersLayer));
      const restarted = Context.get(context, StandingOrders);
      assert.strictEqual((yield* restarted.list).length, 2);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("editing standing orders", () => {
  it.effect("adds an order made by the person, newest first", () =>
    Effect.gen(function* () {
      const orders = yield* begin;
      yield* TestClock.adjust("1 minute");
      const added = yield* orders.upsert(person, {
        text: "Never merge on Friday.",
        scope: { kind: "all-overseen" },
      });

      assert.strictEqual(added.createdBy, "person");
      assert.strictEqual(added.createdAt, "2026-12-13T10:31:00.000Z");
      assert.strictEqual(added.retiredAt, null);
      assert.deepStrictEqual(
        (yield* orders.list).map((order) => order.text),
        ["Never merge on Friday.", SEED_2, SEED_1],
      );
      assert.strictEqual((yield* orders.list)[0]!.id, added.id);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("records an order added by a thread as the coordinator's", () =>
    Effect.gen(function* () {
      const orders = yield* begin;
      const added = yield* orders.upsert(asThread, {
        text: "Ask before deleting.",
        scope: { kind: "threads", threadIds: [worker] },
      });
      assert.strictEqual(added.createdBy, "coordinator");
      assert.deepStrictEqual(added.scope, { kind: "threads", threadIds: [worker] });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("edits the text and scope of an order but keeps its creator and date", () =>
    Effect.gen(function* () {
      const orders = yield* begin;
      const original = (yield* orders.list).find((order) => order.id === "order_seed-1")!;
      yield* TestClock.adjust("2 hours");

      const edited = yield* orders.upsert(asThread, {
        id: original.id,
        text: "Measure twice.",
        scope: { kind: "threads", threadIds: [worker] },
      });

      assert.deepStrictEqual(edited, {
        ...original,
        text: "Measure twice.",
        scope: { kind: "threads", threadIds: [worker] },
      });
      assert.strictEqual(edited.createdBy, "person");
      assert.strictEqual((yield* orders.list).length, 2);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("fails not_found when editing or retiring an order that does not exist", () =>
    Effect.gen(function* () {
      const orders = yield* begin;
      const missing = StandingOrderId.make("order_missing");
      const edited = yield* orders
        .upsert(person, { id: missing, text: "x", scope: { kind: "all-overseen" } })
        .pipe(Effect.result);
      const retired = yield* orders.retire(missing).pipe(Effect.result);

      assert.strictEqual(failureOf(edited), "not_found");
      assert.strictEqual(failureOf(retired), "not_found");
      assert.strictEqual((yield* orders.list).length, 2);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("replaces an order in one write, or saves nothing when there is none to replace", () =>
    Effect.gen(function* () {
      const orders = yield* StandingOrders;
      const scope = { kind: "threads", threadIds: [ThreadId.make("thread:a")] } as const;
      const old = yield* orders.upsert(asThread, { text: "Old rule.", scope });
      const next = yield* orders.upsert(asThread, { text: "New rule.", retire: old.id });
      const texts = Effect.map(orders.allActive, (active) =>
        active.filter((order) => order.createdBy === "coordinator").map((order) => order.text),
      );
      assert.deepEqual(next.scope, scope);
      assert.deepEqual(yield* texts, ["New rule."]);

      const missed = yield* orders
        .upsert(asThread, { text: "Third rule.", scope, retire: old.id })
        .pipe(Effect.flip);
      assert.strictEqual(missed.reason, "not_found");
      assert.deepEqual(yield* texts, ["New rule."]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("keeps the old order alone when retiring it fails during a replacement", () =>
    Effect.gen(function* () {
      const orders = yield* begin;
      const store = yield* CoordinatorStore.CoordinatorStore;
      const context = yield* Layer.build(
        Layer.fresh(ordersLayer).pipe(
          Layer.provide(
            Layer.succeed(CoordinatorStore.CoordinatorStore, {
              ...store,
              putRecord: (record) =>
                record.status === "retired"
                  ? Effect.die("retirement failed")
                  : store.putRecord(record),
            }),
          ),
        ),
      );
      const failing = Context.get(context, StandingOrders);
      const before = yield* orders.allActive;

      const exit = yield* Effect.exit(
        failing.upsert(asThread, {
          text: "New rule.",
          retire: StandingOrderId.make("order_seed-1"),
        }),
      );

      assert.strictEqual(exit._tag, "Failure");
      assert.deepStrictEqual(yield* orders.allActive, before);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("retires an order so it leaves the list, and editing it again brings it back", () =>
    Effect.gen(function* () {
      const orders = yield* begin;
      yield* orders.retire(StandingOrderId.make("order_seed-2"));
      yield* orders.retire(StandingOrderId.make("order_seed-2"));
      assert.deepStrictEqual(
        (yield* orders.list).map((order) => order.id),
        ["order_seed-1"],
      );

      const revived = yield* orders.upsert(person, {
        id: StandingOrderId.make("order_seed-2"),
        text: SEED_2,
        scope: { kind: "all-overseen" },
      });
      assert.strictEqual(revived.retiredAt, null);
      assert.strictEqual((yield* orders.list).length, 2);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("watches", () => {
  const due = (value: string) => value as IsoDateTime;

  it.effect("lists active watches soonest due first, without the removed or fired", () =>
    Effect.gen(function* () {
      const orders = yield* begin;
      const late = yield* orders.watch({
        label: "Late",
        condition: "Checks pass",
        dueAt: due("2026-12-15T09:00:00.000Z"),
      });
      const soon = yield* orders.watch({
        label: "Soon",
        condition: "Review done",
        dueAt: due("2026-12-14T09:00:00.000Z"),
        threadId: worker,
      });
      const removed = yield* orders.watch({
        label: "Removed",
        condition: "x",
        dueAt: due("2026-12-13T12:00:00.000Z"),
      });
      const fired = yield* orders.watch({
        label: "Fired",
        condition: "y",
        dueAt: due("2026-12-13T13:00:00.000Z"),
      });

      assert.deepStrictEqual(soon, {
        id: soon.id,
        label: "Soon",
        condition: "Review done",
        dueAt: "2026-12-14T09:00:00.000Z",
        threadId: worker,
        createdAt: START,
        removedAt: null,
        firedAt: null,
      });
      assert.strictEqual(late.threadId, null);

      yield* TestClock.adjust("1 minute");
      yield* orders.removeWatch(removed.id);
      yield* orders.markWatchFired(fired.id);

      assert.deepStrictEqual(
        (yield* orders.watches).map((entry) => entry.label),
        ["Soon", "Late"],
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("fails not_found for a watch that does not exist and leaves a closed watch alone", () =>
    Effect.gen(function* () {
      const orders = yield* begin;
      const missing = WatchId.make("watch_missing");
      assert.strictEqual(
        failureOf(yield* orders.removeWatch(missing).pipe(Effect.result)),
        "not_found",
      );
      assert.strictEqual(
        failureOf(yield* orders.markWatchFired(missing).pipe(Effect.result)),
        "not_found",
      );

      const entry = yield* orders.watch({
        label: "Once",
        condition: "z",
        dueAt: due("2026-12-14T09:00:00.000Z"),
      });
      yield* orders.markWatchFired(entry.id);
      yield* TestClock.adjust("1 hour");
      yield* orders.removeWatch(entry.id);
      assert.deepStrictEqual(yield* orders.watches, []);
    }).pipe(Effect.provide(testLayer)),
  );
});

describe("the coordinator's mandate", () => {
  const grant = GRANT_SEED.map((entry): GrantEntry => ({
    ...entry,
    enabled: entry.action !== "publish",
    updatedAt: START as IsoDateTime,
    retiredAt: null,
    usedToday: 0,
  }));
  const order = (id: string, text: string, overrides: Partial<StandingOrder> = {}) =>
    ({
      id: StandingOrderId.make(id),
      text,
      scope: { kind: "all-overseen" },
      createdAt: START as IsoDateTime,
      createdBy: "person",
      retiredAt: null,
      ...overrides,
    }) satisfies StandingOrder;

  it("names what the coordinator may do, what it may not, and every order in full when they fit", () => {
    const text = coordinatorMandate(
      grant,
      [
        order("order_b", "Ship docs.", { scope: { kind: "threads", threadIds: [worker] } }),
        order("order_a", "Codex first.", { codexShare: 0.6 }),
      ],
      true,
    );
    assert.include(text, "Merge finished, reviewed pull requests (mayberuk/*)");
    assert.notInclude(text, "Publish dispatch");
    assert.match(text, /Only the person may decide: Secrets; .*Spend beyond a quarter/);
    assert.include(
      text,
      "\n- (Codex at least 60%) Codex first.\n- (only 1 named thread(s)) Ship docs.",
    );
    assert.notInclude(text, "codexShare");
  });

  it("keeps every order recognisable under the cap and says when no Codex target is set", () => {
    const orders = Array.from({ length: 12 }, (_, index) =>
      order(`order_${index}`, `Rule ${index}: `.padEnd(480, "x")),
    );
    const text = coordinatorMandate(grant, [...orders, order("order_s", "Short rule.")], false);
    assert.isAtMost(byteLength(text), 3500);
    for (const index of orders.keys()) assert.include(text, `\n- Rule ${index}: xxx`);
    assert.include(text, "\n- Short rule.\n");
    assert.include(text, "No order carries a codexShare");
  });
});

describe("a crowded mandate", () => {
  it("leaves out whole orders and counts them instead of showing unreadable ones", () => {
    const orders = Array.from({ length: 50 }, (_, index) => ({
      id: StandingOrderId.make(`order_${index}`),
      text: `Rule ${index}: `.padEnd(480, "x"),
      scope: { kind: "threads" as const, threadIds: [worker] },
      codexShare: 0.5,
      createdAt: START as IsoDateTime,
      createdBy: "person" as const,
      retiredAt: null,
    }));
    const text = coordinatorMandate([], orders, true);
    const shown = text.match(/^- \(.*\) Rule \d+: xxx/gm)!.length;
    assert.isAbove(shown, 10);
    assert.isAtMost(byteLength(text), 3500);
    assert.isTrue(text.endsWith(`\n- ${50 - shown} more orders are only in the overview.`));
  });
});

describe("the turn context", () => {
  it.effect("is null for a thread nobody oversees", () =>
    Effect.gen(function* () {
      const orders = yield* begin;
      assert.strictEqual(yield* orders.turnContextFor(worker, null), null);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "names the overseer, then the status and question lines, then the orders newest first",
    () =>
      Effect.gen(function* () {
        const orders = yield* begin;
        yield* TestClock.adjust("1 minute");
        const added = yield* orders.upsert(person, {
          text: "Never merge on Friday.",
          scope: { kind: "all-overseen" },
        });

        const listed = yield* orders.list;
        const seedTwo = listed[1]!;
        const seedOne = listed[2]!;
        const context = yield* orders.turnContextFor(worker, overseer);

        assert.deepStrictEqual(context, {
          key: "rucode_coordinator",
          text: [
            "You are overseen by the Personal coordinator on devbox · biruk.",
            "Report your status through coordinator_report_status.",
            "Send questions to the coordinator.",
            "Standing orders:",
            "- Never merge on Friday.",
            `- ${SEED_2}`,
            `- ${SEED_1}`,
          ].join("\n"),
          overseer: { threadId: overseer.threadId, title: "Coordinator" },
          standingOrders: [added, seedTwo, seedOne],
        });
        assert.strictEqual(context!.standingOrders[0]!.id, added.id);
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("leaves out the orders section when nothing applies", () =>
    Effect.gen(function* () {
      const orders = yield* begin;
      for (const order of yield* orders.list) yield* orders.retire(order.id);

      const context = yield* orders.turnContextFor(worker, overseer);

      assert.strictEqual(
        context!.text,
        [
          "You are overseen by the Personal coordinator on devbox · biruk.",
          "Report your status through coordinator_report_status.",
          "Send questions to the coordinator.",
        ].join("\n"),
      );
      assert.deepStrictEqual(context!.standingOrders, []);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "includes a thread-scoped order only for the threads it names and drops retired orders",
    () =>
      Effect.gen(function* () {
        const orders = yield* begin;
        yield* orders.retire(StandingOrderId.make("order_seed-2"));
        yield* TestClock.adjust("1 minute");
        yield* orders.upsert(person, {
          text: "Only for the worker.",
          scope: { kind: "threads", threadIds: [worker] },
        });

        const forWorker = yield* orders.turnContextFor(worker, overseer);
        const forOther = yield* orders.turnContextFor(otherWorker, overseer);

        assert.deepStrictEqual(
          forWorker!.standingOrders.map((order) => order.text),
          ["Only for the worker.", SEED_1],
        );
        assert.deepStrictEqual(
          forOther!.standingOrders.map((order) => order.text),
          [SEED_1],
        );
        assert.isFalse(forWorker!.text.includes(SEED_2));
        assert.isFalse(forOther!.text.includes("Only for the worker."));
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("collapses whitespace in the overseer title and cuts it to 120 characters", () =>
    Effect.gen(function* () {
      const orders = yield* begin;
      const context = yield* orders.turnContextFor(worker, {
        ...overseer,
        title: `  Plan\n\n  the   release ${"x".repeat(200)}`,
      });
      const expected = `Plan the release ${"x".repeat(200)}`.slice(0, 120);

      assert.strictEqual(context!.overseer!.title, expected);
      assert.strictEqual(
        context!.text.split("\n")[0],
        `You are overseen by the Personal coordinator on devbox · biruk.`,
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("stays under 3500 bytes with 40 long orders and keeps whole orders only", () =>
    Effect.gen(function* () {
      const orders = yield* begin;
      for (let index = 0; index < 40; index++) {
        yield* TestClock.adjust("1 second");
        const text = `Order ${String(index).padStart(2, "0")} ` + "é".repeat(200);
        yield* orders.upsert(person, { text, scope: { kind: "all-overseen" } });
      }

      const context = yield* orders.turnContextFor(worker, overseer);
      const included = context!.standingOrders;

      const reserved = byteLength(RUCODE_FLAG_INSTRUCTION) + 1;
      assert.isAtMost(byteLength(context!.text), 3500 - reserved);
      assert.isAbove(included.length, 3);
      assert.isBelow(included.length, 42);
      assert.strictEqual(included[0]!.text.slice(0, 8), "Order 39");
      const lines = context!.text.split("\nStanding orders:\n")[1]!.split("\n");
      assert.deepStrictEqual(
        lines.slice(0, -1),
        included.map((order) => `- ${order.text}`),
      );
      assert.strictEqual(
        lines.at(-1),
        `Standing orders left out: ${42 - included.length}. Your next status report returns them; do not report just to read them.`,
      );
      const listed = yield* orders.list;
      assert.deepStrictEqual(included, listed.slice(0, included.length));
      assert.deepStrictEqual(
        yield* orders.leftOutFor(worker, overseer),
        listed.slice(included.length),
      );
      // The next order did not fit, so adding it would have crossed the limit.
      const next = listed[included.length]!;
      assert.isAbove(byteLength(`${context!.text}\n- ${next.text}`), 3500 - reserved);
    }).pipe(Effect.provide(testLayer)),
  );
});

const everywhere = { kind: "all-overseen" as const };
const long = (label: string) => `${label} `.padEnd(400, "x");

/** Replaces the seeds with `count` orders of 400 bytes each, a second apart. */
const fill = (count: number, caller: typeof person | typeof asThread) =>
  Effect.gen(function* () {
    const orders = yield* begin;
    for (const order of yield* orders.list) yield* orders.retire(order.id);
    for (let index = 0; index < count; index++) {
      yield* TestClock.adjust("1 second");
      yield* orders.upsert(caller, { text: long(`Filler ${index}`), scope: everywhere });
    }
    return orders;
  });

const add = (text: string, input: { caller?: typeof asThread; forPerson?: boolean } = {}) =>
  Effect.gen(function* () {
    const orders = yield* StandingOrders;
    yield* TestClock.adjust("1 second");
    return yield* orders.upsert(input.caller ?? person, {
      text,
      scope: everywhere,
      ...(input.forPerson === undefined ? {} : { forPerson: input.forPerson }),
    });
  });

describe("when standing orders do not all fit", () => {
  it.effect("keeps the person's orders, relayed ones too, ahead of newer coordinator ones", () =>
    Effect.gen(function* () {
      const orders = yield* fill(0, person);
      const own = yield* add(long("Person's own"));
      const relayed = yield* add(long("Relayed"), { caller: asThread, forPerson: true });
      for (let index = 0; index < 12; index++) {
        yield* add(long(`Coordinator ${index}`), { caller: asThread });
      }

      const context = yield* orders.turnContextFor(worker, overseer);

      assert.strictEqual(relayed.createdBy, "coordinator");
      assert.strictEqual(relayed.forPerson, true);
      assert.deepStrictEqual(context!.standingOrders.slice(0, 2), [relayed, own]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("warns of nothing while every order still fits", () =>
    Effect.gen(function* () {
      const orders = yield* fill(1, person);
      const added = yield* add("Short.");

      assert.strictEqual(
        standingOrdersFit(yield* orders.list, added.id, overseer, [worker], null).warning,
        null,
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("does not count the coordinator's own thread as one an order must reach", () =>
    Effect.gen(function* () {
      const orders = yield* fill(0, person);
      const own = ThreadId.make("thread:own-coordinator");
      const set = (text: string, threadIds: ReadonlyArray<ThreadId>) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("1 second");
          const added = yield* orders.upsert(person, {
            text: long(text),
            scope: { kind: "threads", threadIds },
          });
          return standingOrdersFit(yield* orders.list, added.id, overseer, [worker], own).warning;
        });

      for (let index = 0; index < 12; index++) {
        assert.strictEqual(yield* set(`Own ${index}`, [own]), null);
      }
      let warning: string | null = null;
      for (let index = 0; warning === null && index < 12; index++) {
        warning = yield* set(`Shared ${index}`, [own, worker]);
      }
      assert.isNotNull(warning);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("names a new coordinator order that does not reach threads", () =>
    Effect.gen(function* () {
      const orders = yield* fill(12, person);
      const added = yield* add(long("Late coordinator rule"), { caller: asThread });

      const warning = standingOrdersFit(
        yield* orders.list,
        added.id,
        overseer,
        [worker],
        null,
      ).warning!;

      assert.include(warning, `${added.id} (the one you just set)`);
      assert.include(warning, "Late coordinator rule");
      // Orders that were already left out before this one are not its doing.
      assert.notInclude(warning, "Filler");
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("names the older order a new one pushes out", () =>
    Effect.gen(function* () {
      const orders = yield* fill(0, person);
      const oldest = yield* add(long("Oldest rule"), { caller: asThread });
      let added = oldest;
      let warning: string | null = null;
      for (let index = 0; warning === null && index < 12; index++) {
        added = yield* add(long(`Newer ${index}`));
        warning = standingOrdersFit(yield* orders.list, added.id, overseer, [worker], null).warning;
      }

      assert.include(warning!, `${oldest.id} "Oldest rule`);
      assert.notInclude(warning!, added.id);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("replaces an order in its place and counts the room that is left", () =>
    Effect.gen(function* () {
      const orders = yield* fill(0, person);
      const roomFor = (id: StandingOrderId) =>
        Effect.map(orders.list, (list) => standingOrdersFit(list, id, overseer, [worker], null));
      yield* add(long("Oldest rule"));
      const middle = yield* add("Middle rule");
      const before = yield* roomFor((yield* add(long("Newest rule"))).id);

      yield* TestClock.adjust("1 second");
      const text = `${middle.text}, 10 more`;
      const next = yield* orders.upsert(person, { text, retire: middle.id });

      assert.deepStrictEqual(
        (yield* orders.list).map((order) => order.text),
        [long("Newest rule"), text, long("Oldest rule")],
      );
      assert.strictEqual((yield* roomFor(next.id)).bytesLeft, before.bytesLeft - 9);

      let last = next;
      while ((yield* roomFor(last.id)).warning === null) last = yield* add(long("More"));
      const over = yield* roomFor(last.id);
      assert.isBelow(over.bytesLeft, 0);
      const shorter = long("More").slice(0, over.bytesLeft);
      const fits = yield* orders.upsert(person, { text: shorter, retire: last.id });
      assert.deepStrictEqual(yield* roomFor(fits.id), { bytesLeft: 0, warning: null });
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("names an order pushed out of only the thread a new one is scoped to", () =>
    Effect.gen(function* () {
      const orders = yield* fill(0, person);
      const oldest = yield* add(long("Oldest rule"), { caller: asThread });
      let warning: string | null = null;
      for (let index = 0; warning === null && index < 12; index++) {
        yield* TestClock.adjust("1 second");
        const added = yield* orders.upsert(person, {
          text: long(`Scoped ${index}`),
          scope: { kind: "threads", threadIds: [worker] },
        });
        warning = standingOrdersFit(yield* orders.list, added.id, overseer, [worker], null).warning;
      }

      assert.include(warning!, oldest.id);
      const other = yield* orders.turnContextFor(otherWorker, overseer);
      assert.deepStrictEqual(other!.standingOrders, [oldest]);
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("checks the threads a new order names, overseen or not yet", () =>
    Effect.gen(function* () {
      const orders = yield* fill(12, person);
      const added = yield* orders.upsert(asThread, {
        text: long("For a thread not overseen yet"),
        scope: { kind: "threads", threadIds: [otherWorker] },
      });

      const warning = standingOrdersFit(
        yield* orders.list,
        added.id,
        overseer,
        [worker],
        null,
      ).warning;

      assert.include(warning ?? "", `${added.id} (the one you just set)`);
    }).pipe(Effect.provide(testLayer)),
  );

  it("lists the person's orders first in the coordinator's mandate", () => {
    const order = (index: number, createdBy: "person" | "coordinator"): StandingOrder => ({
      id: StandingOrderId.make(`order_${index}`),
      text: `Rule by the ${createdBy}.`,
      scope: everywhere,
      createdAt: START as IsoDateTime,
      createdBy,
      retiredAt: null,
    });

    const text = coordinatorMandate([], [order(0, "coordinator"), order(1, "person")], true);

    assert.isBelow(text.indexOf("Rule by the person."), text.indexOf("Rule by the coordinator."));
  });
});

it.effect.each([
  [
    true,
    "Your coordinator is Work on devbox · work. Report status with coordinator_report_status; RuCode forwards it. Send questions there with coordinator_report_status.\n" +
      RUCODE_FLAG_INSTRUCTION,
  ],
  [
    false,
    "No coordinator is reachable right now (Work on devbox · work is unreachable). Carry on with your task and put questions to the person in this thread.",
  ],
] as const)(
  "gives a remote thread only the applicable instructions when reachable is %s",
  ([reachable, text]) =>
    Effect.gen(function* () {
      const orders = yield* begin;
      const entry = yield* orders.turnContextFor(worker, {
        name: "Work",
        environmentLabel: "devbox · work",
        reachable,
      });
      assert.deepStrictEqual(entry, {
        key: "rucode_coordinator",
        text,
        overseer: null,
        standingOrders: [],
      });
      assert.isAtMost(byteLength(entry!.text), 3500);
    }).pipe(Effect.provide(testLayer)),
);
