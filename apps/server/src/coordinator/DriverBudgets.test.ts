import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { DriverBudgets } from "../chief/services.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Budgets from "./DriverBudgets.ts";

it.effect("keeps a driver's optional plan limits alongside its other facts when rebuilt", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("driver");
    const other = ThreadId.make("other");
    const planned = { highMinutes: 120, highUsd: 0, finishBy: "2026-11-01T12:00:00.000Z" };
    const store = yield* CoordinatorStore.CoordinatorStore;
    const fact = {
      threadId,
      factKey: "lastHeardAt",
      value: "2026-11-01T09:00:00.000Z",
      source: "rucode-events" as const,
      observedAt: "2026-11-01T09:00:00.000Z",
      budgetSeconds: null,
    };
    yield* store.putFact(fact);
    yield* Effect.gen(function* () {
      const budgets = yield* DriverBudgets;
      expect(yield* budgets.planned(threadId)).toBeNull();
      yield* budgets.attach(threadId, planned);
    }).pipe(Effect.provide(Budgets.layer));
    yield* Effect.gen(function* () {
      const budgets = yield* DriverBudgets;
      expect(yield* budgets.planned(threadId)).toEqual(planned);
      expect(yield* budgets.planned(other)).toBeNull();
      expect(
        yield* Effect.flip(budgets.attach(threadId, { ...planned, highMinutes: -1 })),
      ).toMatchObject({ _tag: "ChiefError", reason: "store-failed" });
      expect(yield* budgets.planned(threadId)).toEqual(planned);
      yield* store.putFact({
        ...fact,
        threadId: other,
        factKey: "plannedBudget",
        value: { ...planned, highUsd: -1 },
      });
      expect(yield* Effect.flip(budgets.planned(other))).toMatchObject({
        _tag: "ChiefError",
        reason: "store-failed",
      });
      const revised = { highMinutes: null, highUsd: 10, finishBy: null };
      yield* budgets.attach(threadId, revised);
      expect(yield* budgets.planned(threadId)).toEqual(revised);
      expect(yield* store.getFacts(threadId)).toContainEqual(fact);
    }).pipe(Effect.provide(Budgets.layer));
  }).pipe(
    Effect.provide(CoordinatorStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
  ),
);
