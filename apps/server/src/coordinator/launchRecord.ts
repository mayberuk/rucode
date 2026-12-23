import { IsoDateTime, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { CoordinatorStore, CoordinatorStoreError } from "../persistence/CoordinatorStore.ts";

export const LAUNCH_FACT_KEY = "launch";

const INITIATIVE_GROUP_PREFIX = "init-";

/**
 * A `~/.claude/initiatives` slug. Thread group ids allow 64 characters, so the slug stops at 59
 * to leave room for the group prefix.
 */
export const InitiativeId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,58}$/));

export const LaunchRecord = Schema.Struct({
  initiativeId: InitiativeId,
  launcherThreadId: Schema.NullOr(ThreadId),
  orchestratorSession: Schema.NullOr(Schema.String),
  providerInstance: Schema.NullOr(Schema.String),
  recordedAt: IsoDateTime,
});
export type LaunchRecord = typeof LaunchRecord.Type;

const decodeLaunch = Schema.decodeUnknownOption(LaunchRecord);

export const initiativeGroupId = (initiativeId: string) =>
  `${INITIATIVE_GROUP_PREFIX}${initiativeId}`;

/** Replaces the launch fact a retried launch of the same thread wrote before. */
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

/** Every driver launched for a launcher thread, with its record. Undecodable facts are skipped. */
export const listLaunchesByLauncher = (
  store: CoordinatorStore["Service"],
): Effect.Effect<
  ReadonlyMap<ThreadId, ReadonlyArray<{ threadId: ThreadId; record: LaunchRecord }>>,
  CoordinatorStoreError
> =>
  store.listFacts().pipe(
    Effect.map((facts) => {
      const byLauncher = new Map<ThreadId, Array<{ threadId: ThreadId; record: LaunchRecord }>>();
      for (const fact of facts) {
        if (fact.factKey !== LAUNCH_FACT_KEY) continue;
        const record = Option.getOrUndefined(decodeLaunch(fact.value));
        if (record === undefined || record.launcherThreadId === null) continue;
        const launches = byLauncher.get(record.launcherThreadId) ?? [];
        launches.push({ threadId: fact.threadId, record });
        byLauncher.set(record.launcherThreadId, launches);
      }
      return byLauncher;
    }),
  );
