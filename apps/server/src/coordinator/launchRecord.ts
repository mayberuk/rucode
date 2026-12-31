import { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { DriverBudgets } from "../chief/services.ts";
import { CoordinatorStore, type CoordinatorStoreError } from "../persistence/CoordinatorStore.ts";
import * as Budgets from "./DriverBudgets.ts";

export const LAUNCH_FACT_KEY = "launch";

const INITIATIVE_GROUP_PREFIX = "init-";

/**
 * A `~/.claude/initiatives` slug. Thread group ids allow 64 characters, so the slug stops at 59
 * to leave room for the group prefix.
 */
export const InitiativeId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,58}$/));

export const LaunchRecord = Schema.Struct({
  initiativeId: Schema.NullOr(InitiativeId),
  launcherThreadId: Schema.NullOr(ThreadId),
  orchestratorSession: Schema.NullOr(Schema.String),
  providerInstance: Schema.NullOr(Schema.String),
  recordedAt: IsoDateTime,
  /** When the job should be done. Absent and null both mean no expected time. */
  doneBy: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  budgetUsd: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type LaunchRecord = typeof LaunchRecord.Type;

/** A limit alone is no reason for the launching thread to sleep until the new one is done. */
export const launcherWaits = ({ initiativeId, doneBy, budgetUsd }: LaunchRecord) =>
  initiativeId !== null || doneBy != null || budgetUsd === undefined;

const decodeLaunch = Schema.decodeUnknownOption(LaunchRecord);

export const initiativeGroupId = (initiativeId: string) =>
  `${INITIATIVE_GROUP_PREFIX}${initiativeId}`;

/** For the call that launched the thread. A repeat of it uses `recordRepeatedLaunch`. */
export const recordLaunch = (
  store: CoordinatorStore["Service"],
  threadId: ThreadId,
  record: LaunchRecord,
): Effect.Effect<void, CoordinatorStoreError> =>
  store.putFact({
    threadId,
    factKey: LAUNCH_FACT_KEY,
    value: record,
    source: "rucode-events",
    observedAt: record.recordedAt,
    budgetSeconds: null,
  });

export const readLaunch = (
  store: CoordinatorStore["Service"],
  threadId: ThreadId,
): Effect.Effect<LaunchRecord | null, CoordinatorStoreError> =>
  store.getFacts(threadId).pipe(
    Effect.map((facts) => {
      const fact = facts.find((candidate) => candidate.factKey === LAUNCH_FACT_KEY);
      return fact === undefined ? null : Option.getOrNull(decodeLaunch(fact.value));
    }),
  );

/** Keeps what the first call recorded, even one that lands while this runs, and returns it. */
export const recordRepeatedLaunch = (
  store: CoordinatorStore["Service"],
  threadId: ThreadId,
  record: LaunchRecord,
) =>
  store.inTransaction(
    Effect.gen(function* () {
      const earlier = yield* readLaunch(store, threadId);
      if (earlier !== null) return earlier;
      yield* recordLaunch(store, threadId, record);
      if (record.doneBy != null || record.budgetUsd !== undefined) {
        const finishBy = record.doneBy ?? null;
        const highMinutes =
          finishBy === null
            ? null
            : (Date.parse(finishBy) - Date.parse(record.recordedAt)) / 60_000;
        yield* DriverBudgets.use((budgets) =>
          budgets.attach(
            threadId,
            { highMinutes, highUsd: record.budgetUsd ?? null, finishBy },
            record.recordedAt,
          ),
        ).pipe(Effect.provide(Budgets.layer), Effect.provideService(CoordinatorStore, store));
      }
      return record;
    }),
  );

/** Every launched driver with its record. Undecodable facts are skipped. */
export const listLaunches = (
  store: CoordinatorStore["Service"],
): Effect.Effect<
  ReadonlyArray<{ threadId: ThreadId; record: LaunchRecord }>,
  CoordinatorStoreError
> =>
  store.listFacts().pipe(
    Effect.map((facts) =>
      facts.flatMap((fact) => {
        if (fact.factKey !== LAUNCH_FACT_KEY) return [];
        const record = Option.getOrUndefined(decodeLaunch(fact.value));
        return record === undefined ? [] : [{ threadId: fact.threadId, record }];
      }),
    ),
  );
