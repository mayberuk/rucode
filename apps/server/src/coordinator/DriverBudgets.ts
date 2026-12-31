import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import { ChiefError } from "@t3tools/contracts/chief";
import { CoordinatorThreadBudget } from "@t3tools/contracts/coordinator";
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
  /** When the job's limit began. A fact written before this was kept has none. */
  since: Schema.optionalKey(IsoDateTime),
});
const decode = Schema.decodeUnknownEffect(PlannedBudget);

const failure = () =>
  new ChiefError({ reason: "store-failed", detail: "Could not access the driver's budget." });

const make = Effect.gen(function* () {
  const store = yield* CoordinatorStore.CoordinatorStore;
  return DriverBudgets.of({
    attach: Effect.fn("DriverBudgets.attach")(function* (threadId, planned, since) {
      const now = DateTime.formatIso(yield* DateTime.now);
      const value = yield* decode({ ...planned, since: since ?? now }).pipe(
        Effect.mapError(failure),
      );
      yield* store
        .putFact({
          threadId,
          factKey,
          value,
          source: "dispatch-cli",
          observedAt: now,
          budgetSeconds: null,
        })
        .pipe(Effect.mapError(failure));
    }),
    planned: Effect.fn("DriverBudgets.planned")(function* (threadId) {
      const facts = yield* store.getFacts(threadId);
      const fact = facts.find((entry) => entry.factKey === factKey);
      if (fact === undefined) return null;
      const { since: _since, ...planned } = yield* decode(fact.value);
      return planned;
    }, Effect.mapError(failure)),
  });
});

export const layer = Layer.effect(DriverBudgets, make);
