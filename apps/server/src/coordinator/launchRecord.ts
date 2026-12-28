import { IsoDateTime, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { CoordinatorStore, CoordinatorStoreError } from "../persistence/CoordinatorStore.ts";

export const LAUNCH_FACT_KEY = "launch";
const WORKTREE_FACT_KEY = "launchedWorktree";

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
});
export type LaunchRecord = typeof LaunchRecord.Type;

const decodeLaunch = Schema.decodeUnknownOption(LaunchRecord);
const decodeWorktree = Schema.decodeUnknownOption(Schema.String);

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

export const recordLaunchedWorktree = (
  store: CoordinatorStore["Service"],
  threadId: ThreadId,
  worktree: string,
  observedAt: IsoDateTime,
): Effect.Effect<void, CoordinatorStoreError> =>
  store.putFact({
    threadId,
    factKey: WORKTREE_FACT_KEY,
    value: worktree,
    source: "rucode-events",
    observedAt,
    budgetSeconds: null,
  });

/** The worktree the thread's launch made; events that say so are pruned, this is not. */
export const readLaunchedWorktree = (
  store: CoordinatorStore["Service"],
  threadId: ThreadId,
): Effect.Effect<string | null, CoordinatorStoreError> =>
  store.getFacts(threadId).pipe(
    Effect.map((facts) => {
      const fact = facts.find((candidate) => candidate.factKey === WORKTREE_FACT_KEY);
      return fact === undefined ? null : Option.getOrNull(decodeWorktree(fact.value));
    }),
  );

/** Keeps what the first call recorded, even one that lands while this runs, and returns it. */
export const recordRepeatedLaunch = (
  store: CoordinatorStore["Service"],
  threadId: ThreadId,
  record: LaunchRecord,
): Effect.Effect<LaunchRecord, CoordinatorStoreError> =>
  store.inTransaction(
    readLaunch(store, threadId).pipe(
      Effect.filterOrElse(
        (earlier) => earlier !== null,
        () => recordLaunch(store, threadId, record).pipe(Effect.as(record)),
      ),
    ),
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
