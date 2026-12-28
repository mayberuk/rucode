import { ChiefError, CoordinatorThreadBudget, IsoDateTime } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { DriverBudgets } from "../chief/services.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";

export const factKey = "plannedBudget";
export const PlannedBudget = Schema.Struct({
  highMinutes: CoordinatorThreadBudget.fields.highMinutes,
  highUsd: CoordinatorThreadBudget.fields.highUsd,
  finishBy: Schema.NullOr(IsoDateTime),
});
const decode = Schema.decodeUnknownEffect(PlannedBudget);

const failure = () =>
  new ChiefError({ reason: "store-failed", detail: "Could not access the driver's budget." });

const make = Effect.gen(function* () {
  const store = yield* CoordinatorStore.CoordinatorStore;
  return DriverBudgets.of({
    attach: Effect.fn("DriverBudgets.attach")(function* (threadId, planned) {
      const value = yield* decode(planned).pipe(Effect.mapError(failure));
      yield* store
        .putFact({
          threadId,
          factKey,
          value,
          source: "dispatch-cli",
          observedAt: DateTime.formatIso(yield* DateTime.now),
          budgetSeconds: null,
        })
        .pipe(Effect.mapError(failure));
    }),
    planned: Effect.fn("DriverBudgets.planned")(function* (threadId) {
      const facts = yield* store.getFacts(threadId);
      const fact = facts.find((entry) => entry.factKey === factKey);
      if (fact === undefined) return null;
      return yield* decode(fact.value);
    }, Effect.mapError(failure)),
  });
});

export const layer = Layer.effect(DriverBudgets, make);
