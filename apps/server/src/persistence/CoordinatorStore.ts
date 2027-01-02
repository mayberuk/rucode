import {
  ProjectId,
  CommandId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  RunId,
  ThreadId,
  isNonBlank,
} from "@t3tools/contracts/baseSchemas";
import {
  ChiefAwaited,
  ChiefCard,
  ChiefCardAnswer,
  ChiefCardOption,
  ChiefComingUp,
  ChiefCopy,
  ChiefCopyState,
  ChiefCreateInput,
  ChiefDetailRecord,
  ChiefDone,
  ChiefFinished,
  ChiefHandedOn,
  ChiefHeldMessage,
  ChiefHold,
  ChiefMemory,
  ChiefNotice,
  ChiefProfile,
  ChiefPushSubscribeInput,
  ChiefReceiveAnswerParameters,
  ChiefReceiveQuestionParameters,
  ChiefRideRecord,
  ChiefWake,
  ChiefWakeCause,
} from "@t3tools/contracts/chief";
import {
  CoordinatorCall,
  CoordinatorProfile,
  CoordinatorRuleState,
  CoordinatorSource,
  CoordinatorStage,
  CoordinatorWatch,
  Creation,
  DispatchRunView,
  FrictionFlag,
  GrantAction,
  GrantEntry,
  GrantEntryId,
  GrantRequest,
  OverseenLink,
  RemoteOversight,
  RemoteThread,
  RoutingTarget,
  RuleId,
  StandingOrder,
  WakeDigest,
  BoardSegment,
} from "@t3tools/contracts/coordinator";
import { PlanCheckState } from "@t3tools/contracts/planCheck";
import {
  KeptReading,
  ListEvent,
  PieceWaits,
  PromiseChiefs,
  PromiseEntry,
  PromiseMode,
  PromiseView,
} from "@t3tools/contracts/promises";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as SqlSchema from "effect/sql/SqlSchema";

import { PersistenceDecodeError, PersistenceSqlError } from "./Errors.ts";

export type CoordinatorStoreError = PersistenceSqlError | PersistenceDecodeError;

const GrantUse = Schema.Struct({
  entryId: GrantEntryId,
  action: GrantAction,
  at: IsoDateTime,
  threadId: Schema.NullOr(ThreadId),
  /** The other environment an allowed restart was for. */
  environmentId: Schema.optionalKey(EnvironmentId),
  /** The raise an allowed spend increase was for. */
  raise: Schema.optionalKey(
    Schema.Struct({ run: Schema.String, fromUsd: Schema.Number, toUsd: Schema.Number }),
  ),
});
export type GrantUse = typeof GrantUse.Type;

const RuleFire = Schema.Struct({
  ruleId: RuleId,
  at: IsoDateTime,
  threadId: Schema.NullOr(ThreadId),
  summary: Schema.String,
  source: Schema.optionalKey(CoordinatorSource),
});

const RuleStateBody = Schema.Struct({
  id: CoordinatorRuleState.fields.id,
  effect: CoordinatorRuleState.fields.effect,
  defaultEffect: CoordinatorRuleState.fields.defaultEffect,
  snoozedUntil: CoordinatorRuleState.fields.snoozedUntil,
  lastFiredAt: CoordinatorRuleState.fields.lastFiredAt,
});

const FlagOverlay = Schema.Struct({
  at: FrictionFlag.fields.at,
  summary: FrictionFlag.fields.summary,
  status: FrictionFlag.fields.status,
});

const DeadLetter = Schema.Struct({
  sequence: Schema.Number,
  type: Schema.String,
  cause: Schema.String,
  summary: Schema.String,
  at: IsoDateTime,
});

const UnlinkedDecision = Schema.Struct({
  ts: Schema.String,
  id: Schema.String,
  dir: Schema.String,
  kind: Schema.String,
  part: Schema.String,
  wave: Schema.Number,
  initiative: Schema.optionalKey(Schema.String),
  needs_person: Schema.optionalKey(Schema.Boolean),
  person_only: Schema.optionalKey(Schema.String),
});
export type UnlinkedDecision = typeof UnlinkedDecision.Type;

const RecordKindSchema = Schema.Literals([
  "call",
  "standing-order",
  "grant-entry",
  "grant-use",
  "watch",
  "creation",
  "wake",
  "rule-fire",
  "rule-state",
  "flag-overlay",
  "dead-letter",
  "remote-oversight",
  "person-chat",
  "first-link",
  "remote-thread",
  "chief-card",
  "chief-delivery",
  "chief-wake",
  "chief-held",
  "chief-awaited",
  "chief-detail",
  "chief-ride",
  "chief-notice",
  "chief-copy",
  "chief-copy-received",
  "question-reply",
  "question-source",
  "question-route",
  "chief-done",
  "chief-coming-up",
  "chief-finished",
  "chief-handed-on",
  "chief-memory",
  "chief-push",
  "chief-push-pending",
  "plan-check",
  "promise",
  "piece-wait",
  "work-reading",
  "list-event",
  "review-mark",
  "merge-paper",
]);

export type CoordinatorRecordKind = typeof RecordKindSchema.Type;

const reviewedPullRequest = {
  repository: Schema.String,
  number: Schema.Int,
  commit: Schema.String,
} as const;

const recordBodySchemas = {
  call: CoordinatorCall,
  "standing-order": StandingOrder,
  "grant-entry": GrantEntry,
  "grant-use": GrantUse,
  watch: CoordinatorWatch,
  creation: Creation,
  wake: WakeDigest,
  "rule-fire": RuleFire,
  "rule-state": RuleStateBody,
  "flag-overlay": FlagOverlay,
  "dead-letter": DeadLetter,
  "remote-oversight": RemoteOversight,
  "person-chat": Schema.Struct({}),
  "first-link": Schema.Struct({}),
  "remote-thread": RemoteThread,
  "chief-card": ChiefCard.mapFields(
    (fields) => ({
      ...fields,
      fingerprints: Schema.optionalKey(Schema.Array(Schema.NullOr(Schema.String))),
      /** Chief was asked to confirm this question and has not replied. */
      confirmAsked: Schema.optionalKey(Schema.Boolean),
      /** Linked work that gave no reply when last checked. */
      unreached: Schema.optionalKey(Schema.Array(Schema.String)),
      goAhead: Schema.optionalKey(
        Schema.Struct({
          optionKey: ChiefCardOption.fields.key,
          request: GrantRequest,
          allowed: Schema.Boolean,
          entryId: Schema.NullOr(Schema.String),
          reason: Schema.NullOr(Schema.String),
        }),
      ),
      settingChange: Schema.optionalKey(
        Schema.NullOr(
          Schema.Struct({
            setting: Schema.String,
            from: Schema.String,
            to: Schema.String,
            claimed: Schema.Boolean,
            /** False from the claim until the change is recorded or Chief knows it was not made. */
            settled: Schema.optionalKey(Schema.Boolean),
          }),
        ),
      ),
    }),
    { unsafePreserveChecks: true },
  ),
  "question-reply": Schema.Struct({
    ...ChiefReceiveAnswerParameters.fields,
    checked: Schema.optionalKey(Schema.Boolean),
    refusal: Schema.optionalKey(Schema.String),
  }),
  "question-source": Schema.Struct({
    options: ChiefCard.fields.options,
    irreversible: Schema.Boolean,
    question: Schema.optionalKey(ChiefReceiveQuestionParameters),
  }),
  "question-route": Schema.Struct({
    target: EnvironmentId,
    unreachableAt: Schema.optionalKey(IsoDateTime),
    ref: Schema.optionalKey(ChiefReceiveAnswerParameters.fields.ref),
    answer: Schema.optionalKey(ChiefCardAnswer),
  }),
  "chief-wake": ChiefWake,
  "chief-held": ChiefHeldMessage,
  "chief-awaited": ChiefAwaited,
  "chief-detail": ChiefDetailRecord,
  "chief-ride": ChiefRideRecord,
  "chief-notice": ChiefNotice,
  /** On the server a message was typed on. Its status is a `ChiefCopyState`. */
  "chief-copy": Schema.Struct({
    chief: ChiefCopy.fields.chief,
    runId: RunId,
    notes: Schema.NullOr(Schema.String),
  }),
  /** On Chief's server, by the copy's message id. Its status is "open" or "closed". */
  "chief-copy-received": Schema.Struct({
    from: EnvironmentId,
    messageId: MessageId,
    /** The last state the sending server took. */
    told: ChiefCopyState,
  }),
  "chief-delivery": Schema.Struct({
    text: Schema.String,
    by: Schema.optionalKey(ChiefCardAnswer.fields.by),
    coordinator: Schema.optionalKey(Schema.String),
    chiefSent: Schema.optionalKey(Schema.Boolean),
    reminder: Schema.optionalKey(ChiefComingUp),
    ready: Schema.optionalKey(
      Schema.Struct({ threadId: ThreadId, reportedAt: IsoDateTime, works: Schema.Boolean }),
    ),
  }),
  "chief-done": ChiefDone,
  "chief-coming-up": ChiefComingUp,
  "chief-finished": ChiefFinished,
  "chief-handed-on": ChiefHandedOn,
  "chief-memory": ChiefMemory,
  "chief-push": ChiefPushSubscribeInput,
  "chief-push-pending": Schema.Struct({
    notice: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("card"), id: Schema.String }),
      Schema.Struct({ kind: Schema.Literal("ready"), threadId: ThreadId, reportedAt: IsoDateTime }),
    ]),
    subscriptionId: Schema.String,
    attempt: Schema.Int,
    retryAt: Schema.Int,
  }),
  "plan-check": PlanCheckState,
  promise: PromiseEntry,
  "piece-wait": PieceWaits,
  "work-reading": KeptReading,
  "list-event": ListEvent,
  "review-mark": Schema.Struct({
    ...reviewedPullRequest,
    reviewedBy: Schema.String,
    /** The chat that said so. */
    threadId: ThreadId,
    at: IsoDateTime,
    withdrawn: Schema.optionalKey(Schema.Literal(true)),
  }),
  "merge-paper": Schema.Struct({
    ...reviewedPullRequest,
    threadIds: Schema.Array(ThreadId),
    verdict: Schema.Literals(["would-merge", "would-not-merge"]),
    why: Schema.String,
    at: IsoDateTime,
  }),
} as const satisfies Record<CoordinatorRecordKind, Schema.Top>;

export type CoordinatorRecordBody<Kind extends CoordinatorRecordKind> =
  (typeof recordBodySchemas)[Kind]["Type"];

export interface CoordinatorRecord<Kind extends CoordinatorRecordKind = CoordinatorRecordKind> {
  readonly kind: Kind;
  readonly id: string;
  readonly status: string | null;
  readonly threadId: ThreadId | null;
  readonly createdAt: IsoDateTime;
  readonly updatedAt: IsoDateTime;
  readonly body: CoordinatorRecordBody<Kind>;
}

const PromiseListAt = IsoDateTime.check(isNonBlank, Schema.isMaxLength(64));

const settingSchemas = {
  chiefThreadId: Schema.NullOr(ThreadId),
  chiefProfile: Schema.NullOr(ChiefProfile),
  promiseList: Schema.Struct({
    mode: PromiseMode,
    since: PromiseListAt,
    /** When the list last left Off. */
    readingSince: PromiseListAt,
  }),
  promiseView: PromiseView,
  /** The unlinked chats the list has already named to Chief. */
  promiseUnlinked: Schema.Array(Schema.String),
  promiseChiefs: PromiseChiefs,
  chiefHold: ChiefHold,
  chiefWatch: Schema.Struct({
    said: Schema.Record(Schema.String, Schema.String),
    pending: Schema.NullOr(
      Schema.Struct({
        id: Schema.String,
        text: Schema.String,
      }),
    ),
  }),
  chiefSetup: Schema.NullOr(
    Schema.Struct({
      threadId: ThreadId,
      projectId: ProjectId,
      worktreePath: Schema.String,
      input: ChiefCreateInput,
    }),
  ),
  coordinatorThreadId: Schema.NullOr(ThreadId),
  coordinatorProfile: Schema.NullOr(CoordinatorProfile),
  coordinatorRemoval: Schema.NullOr(
    Schema.Struct({
      threadId: ThreadId,
      commandId: CommandId,
      released: Schema.Number,
      supersededCalls: Schema.Number,
    }),
  ),
  coordinatorSince: Schema.NullOr(Schema.String),
  /** Watches ended because the chat became Chief, restored once it no longer is, or is switched off. */
  chiefEndedWatches: Schema.Array(Schema.Struct({ threadId: ThreadId, remote: Schema.Boolean })),
  dailyBudgetUsd: Schema.Number,
  routingTarget: Schema.NullOr(RoutingTarget),
  flagsFilePath: Schema.NullOr(Schema.String),
  /** The flags that were open at the first start; their presence also says that start has happened. */
  flagsSeeded: Schema.Array(Schema.String),
  /** Open decisions, as dispatch's feed raised them, that no run relates to yet. */
  unlinkedDecisions: Schema.Array(UnlinkedDecision),
} as const;

type CoordinatorSettingKey = keyof typeof settingSchemas;

const cursorSchemas = {
  "domain-events": Schema.Number,
  "run-feed": Schema.Struct({ ino: Schema.Number, offset: Schema.Number, seq: Schema.Number }),
} as const;

type CoordinatorCursorName = keyof typeof cursorSchemas;

type StoredLink = OverseenLink & { readonly workdir: string | null };

interface StoredFact {
  readonly threadId: ThreadId;
  readonly factKey: string;
  readonly value: unknown;
  readonly source: CoordinatorSource;
  readonly observedAt: IsoDateTime;
  readonly budgetSeconds: number | null;
}

interface StageSegment {
  readonly id: number;
  readonly threadId: ThreadId;
  readonly kind: BoardSegment["kind"];
  readonly stage: CoordinatorStage | null;
  readonly step: string | null;
  readonly source: CoordinatorSource;
  readonly startedAt: IsoDateTime;
  readonly endedAt: IsoDateTime | null;
}

interface StoredDispatchRun {
  readonly pid: number;
  readonly openedAt: IsoDateTime;
  readonly view: DispatchRunView;
}

interface PhaseDuration {
  readonly part: string;
  readonly phase: string;
  readonly seconds: number;
  readonly settledAt: IsoDateTime;
}

interface ListRecordsInput<Kind extends CoordinatorRecordKind> {
  readonly kind: Kind;
  readonly status?: string;
  readonly threadId?: ThreadId;
  /** Inclusive lower bound on `createdAt`. */
  readonly createdFrom?: IsoDateTime;
  /** Exclusive upper bound on `createdAt`. */
  readonly createdBefore?: IsoDateTime;
  readonly updatedFrom?: IsoDateTime;
  /** Exclusive upper bound on `updatedAt`. */
  readonly updatedBefore?: IsoDateTime;
  readonly remindersDueBy?: IsoDateTime;
  readonly wakeCause?: ChiefWakeCause;
  readonly oldestFirst?: boolean;
  readonly skipUnreadable?: boolean;
  readonly limit: number;
}

export class CoordinatorStore extends Context.Service<
  CoordinatorStore,
  {
    readonly getSetting: <Key extends CoordinatorSettingKey>(
      key: Key,
    ) => Effect.Effect<Option.Option<(typeof settingSchemas)[Key]["Type"]>, CoordinatorStoreError>;
    readonly putSetting: <Key extends CoordinatorSettingKey>(
      key: Key,
      value: (typeof settingSchemas)[Key]["Type"],
      updatedAt: IsoDateTime,
    ) => Effect.Effect<void, CoordinatorStoreError>;
    readonly getCursor: <Name extends CoordinatorCursorName>(
      name: Name,
    ) => Effect.Effect<Option.Option<(typeof cursorSchemas)[Name]["Type"]>, CoordinatorStoreError>;
    readonly putCursor: <Name extends CoordinatorCursorName>(
      name: Name,
      value: (typeof cursorSchemas)[Name]["Type"],
      updatedAt: IsoDateTime,
    ) => Effect.Effect<void, CoordinatorStoreError>;
    /** Replaces the row for the link's thread; releasing a link rewrites it with `releasedAt`. */
    readonly putLink: (link: StoredLink) => Effect.Effect<void, CoordinatorStoreError>;
    /** Oldest link first, released ones included. */
    readonly listLinks: () => Effect.Effect<ReadonlyArray<StoredLink>, CoordinatorStoreError>;
    readonly getFacts: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<StoredFact>, CoordinatorStoreError>;
    /** Replaces the fact stored under the same thread and key. */
    readonly putFact: (fact: StoredFact) => Effect.Effect<void, CoordinatorStoreError>;
    readonly listFacts: () => Effect.Effect<ReadonlyArray<StoredFact>, CoordinatorStoreError>;
    /**
     * Jobs started with a limit, or the chats asked for with a `limitUsd` of 0. A deleted job is
     * not listed by its limit: its helper links are purged, so its cost would read low.
     */
    readonly listJobs: (roots?: ReadonlyArray<string>) => Effect.Effect<
      ReadonlyArray<{
        readonly jobThreadId: string;
        /** Its chat is settled or archived. */
        readonly finished: boolean;
        /** The first limit; a later raise is stored elsewhere. */
        readonly limitUsd: number;
        readonly startedAt: number;
        readonly worktreePath: string | null;
        /** When the worktree was another chat's, first and last millisecond. */
        readonly worktreeTaken: ReadonlyArray<readonly [number, number]>;
        /** The job's own chat and its helpers', at any depth. */
        readonly threadIds: ReadonlyArray<string>;
      }>,
      CoordinatorStoreError
    >;
    /** Returns the new segment's id. */
    readonly appendStageSegment: (
      segment: Omit<StageSegment, "id" | "endedAt">,
    ) => Effect.Effect<number, CoordinatorStoreError>;
    readonly closeStageSegment: (
      id: number,
      endedAt: IsoDateTime,
    ) => Effect.Effect<void, CoordinatorStoreError>;
    /** Segments that end at or after `since` or are still open, oldest first. */
    readonly listStageSegments: (input: {
      readonly threadId?: ThreadId;
      readonly since: IsoDateTime;
    }) => Effect.Effect<ReadonlyArray<StageSegment>, CoordinatorStoreError>;
    /** Every segment still open, oldest first, read through the partial index on open rows. */
    readonly listOpenStageSegments: () => Effect.Effect<
      ReadonlyArray<StageSegment>,
      CoordinatorStoreError
    >;
    /** Replaces the row for the same run, wave and pid. */
    readonly putDispatchRun: (run: StoredDispatchRun) => Effect.Effect<void, CoordinatorStoreError>;
    /** Most recent row first. */
    readonly listDispatchRuns: (filter?: {
      readonly state?: DispatchRunView["state"];
      readonly part?: string;
    }) => Effect.Effect<ReadonlyArray<StoredDispatchRun>, CoordinatorStoreError>;
    /** Where and when each dispatch run with a recorded driver chat ran. */
    readonly listDrivenRuns: Effect.Effect<
      ReadonlyArray<{
        readonly dir: string;
        readonly threadId: string;
        readonly openedAt: string;
        readonly lastRowAt: string;
      }>,
      CoordinatorStoreError
    >;
    readonly appendPhaseDuration: (
      duration: PhaseDuration,
    ) => Effect.Effect<void, CoordinatorStoreError>;
    /** Newest first; every part when `part` is absent. */
    readonly listPhaseDurations: (input: {
      readonly part?: string;
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<PhaseDuration>, CoordinatorStoreError>;
    /** Replaces the record with the same kind and id. */
    readonly putRecord: <Kind extends CoordinatorRecordKind>(
      record: CoordinatorRecord<Kind>,
    ) => Effect.Effect<void, CoordinatorStoreError>;
    readonly getRecord: <Kind extends CoordinatorRecordKind>(
      kind: Kind,
      id: string,
    ) => Effect.Effect<Option.Option<CoordinatorRecord<Kind>>, CoordinatorStoreError>;
    readonly removeRecord: (
      kind: CoordinatorRecordKind,
      id: string,
    ) => Effect.Effect<void, CoordinatorStoreError>;
    /** The kind of each record written or removed, sent before an enclosing transaction commits. */
    readonly subscribeRecordChanges: Effect.Effect<
      Stream.Stream<CoordinatorRecordKind>,
      never,
      Scope.Scope
    >;
    /** Newest `createdAt` first by default. */
    readonly listRecords: <Kind extends CoordinatorRecordKind>(
      input: ListRecordsInput<Kind>,
    ) => Effect.Effect<ReadonlyArray<CoordinatorRecord<Kind>>, CoordinatorStoreError>;
    readonly inTransaction: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | CoordinatorStoreError, R>;
  }
>()("t3/persistence/CoordinatorStore") {}

const RecordRow = Schema.Struct({
  kind: RecordKindSchema,
  id: Schema.String,
  status: Schema.NullOr(Schema.String),
  threadId: Schema.NullOr(ThreadId),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  body: Schema.String,
});

const LinkRow = Schema.Struct({
  ...OverseenLink.fields,
  workdir: Schema.NullOr(Schema.String),
});

const FactRow = Schema.Struct({
  threadId: ThreadId,
  factKey: Schema.String,
  value: Schema.fromJsonString(Schema.Unknown),
  source: CoordinatorSource,
  observedAt: IsoDateTime,
  budgetSeconds: Schema.NullOr(Schema.Number),
});

const SegmentRow = Schema.Struct({
  id: Schema.Number,
  threadId: ThreadId,
  kind: BoardSegment.fields.kind,
  stage: Schema.NullOr(CoordinatorStage),
  step: Schema.NullOr(Schema.String),
  source: CoordinatorSource,
  startedAt: IsoDateTime,
  endedAt: Schema.NullOr(IsoDateTime),
});

const DispatchRunRow = Schema.Struct({
  pid: Schema.Number,
  openedAt: IsoDateTime,
  view: Schema.fromJsonString(DispatchRunView),
});

const PhaseDurationRow = Schema.Struct({
  part: Schema.String,
  phase: Schema.String,
  seconds: Schema.Number,
  settledAt: IsoDateTime,
});

const KvRow = Schema.Struct({ value: Schema.String });

type KvSchema = Schema.Constraint & {
  readonly DecodingServices: never;
  readonly EncodingServices: never;
};

const encodeFactValue = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeRunView = Schema.encodeEffect(Schema.fromJsonString(DispatchRunView));

const SETTING_PREFIX = "setting:";
const CURSOR_PREFIX = "cursor:";

function sqlOrDecodeError(operation: string) {
  return (cause: unknown): CoordinatorStoreError =>
    Schema.isSchemaError(cause)
      ? PersistenceDecodeError.fromSchemaError(operation, cause)
      : new PersistenceSqlError({ operation, cause });
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const recordChanges = yield* PubSub.unbounded<CoordinatorRecordKind>();

  const findKv = SqlSchema.findOneOption({
    Request: Schema.String,
    Result: KvRow,
    execute: (key) => sql`SELECT value_json AS "value" FROM coordinator_kv WHERE key = ${key}`,
  });
  const writeKv = (key: string, valueJson: string, updatedAt: IsoDateTime) =>
    sql`
      INSERT INTO coordinator_kv (key, value_json, updated_at)
      VALUES (${key}, ${valueJson}, ${updatedAt})
      ON CONFLICT (key) DO UPDATE SET
        value_json = excluded.value_json, updated_at = excluded.updated_at
    `;

  const readKv = <S extends KvSchema>(
    prefix: string,
    name: string,
    schema: S,
    operation: string,
  ) => {
    const decode = Schema.decodeEffect(Schema.fromJsonString(schema));
    return findKv(`${prefix}${name}`).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeedNone,
          onSome: (row) => decode(row.value).pipe(Effect.asSome),
        }),
      ),
      Effect.mapError(sqlOrDecodeError(operation)),
    );
  };
  const saveKv = <S extends KvSchema>(
    prefix: string,
    name: string,
    schema: S,
    value: S["Type"],
    updatedAt: IsoDateTime,
    operation: string,
  ) => {
    const encode = Schema.encodeEffect(Schema.fromJsonString(schema));
    return encode(value).pipe(
      Effect.flatMap((json) => writeKv(`${prefix}${name}`, json, updatedAt)),
      Effect.mapError(sqlOrDecodeError(operation)),
      Effect.asVoid,
    );
  };

  const linkRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: LinkRow,
    execute: () => sql`
      SELECT thread_id AS "threadId", overseer_thread_id AS "overseerThreadId",
        reason AS "reason", created_at AS "createdAt", created_by AS "createdBy",
        released_at AS "releasedAt", workdir AS "workdir"
      FROM coordinator_links ORDER BY created_at, thread_id
    `,
  });

  const selectFacts = sql`
    SELECT thread_id AS "threadId", fact_key AS "factKey", value_json AS "value",
      source AS "source", observed_at AS "observedAt", budget_seconds AS "budgetSeconds"
    FROM coordinator_facts
  `;
  const factRowsFor = SqlSchema.findAll({
    Request: Schema.NullOr(ThreadId),
    Result: FactRow,
    execute: (threadId) => sql`
      ${selectFacts}
      WHERE ${threadId === null ? sql`1 = 1` : sql`thread_id = ${threadId}`}
      ORDER BY thread_id, fact_key
    `,
  });

  const segmentRows = SqlSchema.findAll({
    Request: Schema.Struct({ threadId: Schema.NullOr(ThreadId), since: IsoDateTime }),
    Result: SegmentRow,
    execute: ({ threadId, since }) => sql`
      SELECT id AS "id", thread_id AS "threadId", kind AS "kind", stage AS "stage",
        step AS "step", source AS "source", started_at AS "startedAt", ended_at AS "endedAt"
      FROM coordinator_stage_segments
      WHERE ${threadId === null ? sql`1 = 1` : sql`thread_id = ${threadId}`}
        AND (ended_at IS NULL OR ended_at >= ${since})
      ORDER BY started_at, id
    `,
  });

  const openSegmentRows = SqlSchema.findAll({
    Request: Schema.Void,
    Result: SegmentRow,
    execute: () => sql`
      SELECT id AS "id", thread_id AS "threadId", kind AS "kind", stage AS "stage",
        step AS "step", source AS "source", started_at AS "startedAt", ended_at AS "endedAt"
      FROM coordinator_stage_segments
      WHERE ended_at IS NULL
      ORDER BY started_at, id
    `,
  });

  const dispatchRunRows = SqlSchema.findAll({
    Request: Schema.Struct({
      state: Schema.NullOr(Schema.String),
      part: Schema.NullOr(Schema.String),
    }),
    Result: DispatchRunRow,
    execute: ({ state, part }) => sql`
      SELECT pid AS "pid", opened_at AS "openedAt", view_json AS "view"
      FROM coordinator_dispatch_runs
      WHERE ${state === null ? sql`1 = 1` : sql`state = ${state}`}
        AND ${part === null ? sql`1 = 1` : sql`part = ${part}`}
      ORDER BY last_row_at DESC, run, wave, pid
    `,
  });

  const phaseDurationRows = SqlSchema.findAll({
    Request: Schema.Struct({ part: Schema.NullOr(Schema.String), limit: Schema.Number }),
    Result: PhaseDurationRow,
    execute: ({ part, limit }) => sql`
      SELECT part AS "part", phase AS "phase", seconds AS "seconds", settled_at AS "settledAt"
      FROM coordinator_phase_durations
      WHERE ${part === null ? sql`1 = 1` : sql`part = ${part}`}
      ORDER BY settled_at DESC, rowid DESC
      LIMIT ${limit}
    `,
  });

  const selectRecords = sql`
    SELECT kind AS "kind", id AS "id", status AS "status", thread_id AS "threadId",
      created_at AS "createdAt", updated_at AS "updatedAt", body_json AS "body"
    FROM coordinator_records
  `;
  const recordRows = SqlSchema.findAll({
    Request: Schema.Struct({
      kind: RecordKindSchema,
      status: Schema.NullOr(Schema.String),
      threadId: Schema.NullOr(ThreadId),
      createdFrom: Schema.NullOr(IsoDateTime),
      createdBefore: Schema.NullOr(IsoDateTime),
      updatedFrom: Schema.NullOr(IsoDateTime),
      updatedBefore: Schema.NullOr(IsoDateTime),
      remindersDueBy: Schema.NullOr(IsoDateTime),
      wakeCause: Schema.NullOr(ChiefWakeCause),
      oldestFirst: Schema.Boolean,
      limit: Schema.Number,
    }),
    Result: RecordRow,
    execute: (input) => sql`
      ${selectRecords}
      WHERE kind = ${input.kind}
        AND ${input.status === null ? sql`1 = 1` : sql`status = ${input.status}`}
        AND ${input.wakeCause === null ? sql`1 = 1` : sql`json_extract(body_json, '$.cause') = ${input.wakeCause}`}
        AND ${input.threadId === null ? sql`1 = 1` : sql`thread_id = ${input.threadId}`}
        AND ${input.createdFrom === null ? sql`1 = 1` : sql`created_at >= ${input.createdFrom}`}
        AND ${input.createdBefore === null ? sql`1 = 1` : sql`created_at < ${input.createdBefore}`}
        AND ${input.updatedFrom === null ? sql`1 = 1` : sql`updated_at >= ${input.updatedFrom}`}
        AND ${input.updatedBefore === null ? sql`1 = 1` : sql`updated_at < ${input.updatedBefore}`}
      ORDER BY ${
        input.remindersDueBy === null
          ? sql``
          : sql`
        (julianday(created_at) <= julianday(${input.remindersDueBy})
          AND json_extract(body_json, '$.kind') = 'reminder') DESC,`
      }
        ${input.oldestFirst ? sql`created_at ASC, id ASC` : sql`created_at DESC, id DESC`}
      LIMIT ${input.limit}
    `,
  });
  const recordRow = SqlSchema.findOneOption({
    Request: Schema.Struct({ kind: RecordKindSchema, id: Schema.String }),
    Result: RecordRow,
    execute: ({ kind, id }) => sql`${selectRecords} WHERE kind = ${kind} AND id = ${id}`,
  });

  const decodeRecord = <Kind extends CoordinatorRecordKind>(
    row: typeof RecordRow.Type,
    kind: Kind,
  ): Effect.Effect<CoordinatorRecord<Kind>, PersistenceDecodeError> => {
    const decode = Schema.decodeEffect(Schema.fromJsonString(recordBodySchemas[kind]));
    return decode(row.body).pipe(
      Effect.map((body): CoordinatorRecord<Kind> => ({
        kind,
        id: row.id,
        status: row.status,
        threadId: row.threadId,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        body,
      })),
      Effect.mapError((cause) =>
        PersistenceDecodeError.fromSchemaError(`decodeCoordinatorRecord:${kind}`, cause),
      ),
    );
  };

  const sqlOnly = (operation: string) => (cause: unknown) =>
    new PersistenceSqlError({ operation, cause });

  return CoordinatorStore.of({
    getSetting: Effect.fn("CoordinatorStore.getSetting")(function* (key) {
      return yield* readKv(
        SETTING_PREFIX,
        key,
        settingSchemas[key],
        `getCoordinatorSetting:${key}`,
      );
    }),
    putSetting: Effect.fn("CoordinatorStore.putSetting")(function* (key, value, updatedAt) {
      yield* saveKv(
        SETTING_PREFIX,
        key,
        settingSchemas[key],
        value,
        updatedAt,
        `putCoordinatorSetting:${key}`,
      );
    }),
    getCursor: Effect.fn("CoordinatorStore.getCursor")(function* (name) {
      return yield* readKv(
        CURSOR_PREFIX,
        name,
        cursorSchemas[name],
        `getCoordinatorCursor:${name}`,
      );
    }),
    putCursor: Effect.fn("CoordinatorStore.putCursor")(function* (name, value, updatedAt) {
      yield* saveKv(
        CURSOR_PREFIX,
        name,
        cursorSchemas[name],
        value,
        updatedAt,
        `putCoordinatorCursor:${name}`,
      );
    }),

    putLink: Effect.fn("CoordinatorStore.putLink")(
      function* (link) {
        yield* sql`
          INSERT INTO coordinator_links (
            thread_id, overseer_thread_id, reason, created_at, created_by, released_at, workdir
          ) VALUES (
            ${link.threadId}, ${link.overseerThreadId}, ${link.reason}, ${link.createdAt},
            ${link.createdBy}, ${link.releasedAt}, ${link.workdir}
          )
          ON CONFLICT (thread_id) DO UPDATE SET
            overseer_thread_id = excluded.overseer_thread_id, reason = excluded.reason,
            created_at = excluded.created_at, created_by = excluded.created_by,
            released_at = excluded.released_at, workdir = excluded.workdir
        `;
      },
      Effect.mapError(sqlOnly("putCoordinatorLink")),
    ),
    listLinks: Effect.fn("CoordinatorStore.listLinks")(
      function* () {
        return yield* linkRows(undefined);
      },
      Effect.mapError(sqlOrDecodeError("listCoordinatorLinks")),
    ),

    getFacts: Effect.fn("CoordinatorStore.getFacts")(
      function* (threadId) {
        return yield* factRowsFor(threadId);
      },
      Effect.mapError(sqlOrDecodeError("getCoordinatorFacts")),
    ),
    putFact: Effect.fn("CoordinatorStore.putFact")(
      function* (fact) {
        const valueJson = yield* encodeFactValue(fact.value);
        yield* sql`
          INSERT INTO coordinator_facts (
            thread_id, fact_key, value_json, source, observed_at, budget_seconds
          ) VALUES (
            ${fact.threadId}, ${fact.factKey}, ${valueJson}, ${fact.source}, ${fact.observedAt},
            ${fact.budgetSeconds}
          )
          ON CONFLICT (thread_id, fact_key) DO UPDATE SET
            value_json = excluded.value_json, source = excluded.source,
            observed_at = excluded.observed_at, budget_seconds = excluded.budget_seconds
        `;
      },
      Effect.mapError(sqlOrDecodeError("putCoordinatorFact")),
    ),
    listFacts: Effect.fn("CoordinatorStore.listFacts")(
      function* () {
        return yield* factRowsFor(null);
      },
      Effect.mapError(sqlOrDecodeError("listCoordinatorFacts")),
    ),
    listJobs: Effect.fn("CoordinatorStore.listJobs")(
      function* (roots?: ReadonlyArray<string>) {
        const seed =
          roots === undefined
            ? sql`
                SELECT f.thread_id, json_extract(f.value_json, '$.budgetUsd'), f.thread_id
                FROM coordinator_facts f
                JOIN orchestration_v2_projection_threads t ON t.thread_id = f.thread_id
                WHERE f.fact_key = 'launch' AND json_extract(f.value_json, '$.budgetUsd') > 0
                  AND t.deleted_at IS NULL
              `
            : sql`
                SELECT thread_id, 0, thread_id FROM orchestration_v2_projection_threads
                WHERE thread_id IN ${sql.in(roots)}
              `;
        const rows = yield* sql<{
          readonly jobThreadId: string;
          readonly limitUsd: number;
          readonly threadId: string;
          readonly finished: number;
          readonly startedAt: string;
          readonly worktreePath: string | null;
        }>`
          WITH RECURSIVE job(root, limit_usd, thread_id) AS (
            ${seed}
            UNION
            SELECT job.root, job.limit_usd, s.child_thread_id
            FROM job
            JOIN orchestration_v2_projection_subagents s ON s.thread_id = job.thread_id
            WHERE s.child_thread_id IS NOT NULL
          )
          SELECT job.root AS "jobThreadId", job.limit_usd AS "limitUsd",
            job.thread_id AS "threadId",
            t.archived_at IS NOT NULL
              OR json_extract(t.payload_json, '$.settledOverride') IS 'settled' AS "finished",
            json_extract(t.payload_json, '$.createdAt') AS "startedAt",
            json_extract(t.payload_json, '$.worktreePath') AS "worktreePath"
          FROM job
          JOIN orchestration_v2_projection_threads t ON t.thread_id = job.root
        `;
        const paths = [...new Set(rows.flatMap((row) => row.worktreePath ?? []))];
        const users = yield* sql<{ readonly threadId: string; readonly worktreePath: string }>`
          SELECT thread_id AS "threadId",
            json_extract(payload_json, '$.worktreePath') AS "worktreePath"
          FROM orchestration_v2_projection_threads
          WHERE json_extract(payload_json, '$.worktreePath')
            IN ${sql.in(paths)}
        `;
        const jobs = Object.values(Object.groupBy(rows, (row) => row.jobThreadId)).map(
          (members = []) => {
            const own = new Set(members.map((member) => member.threadId));
            const others = users
              .filter((user) => user.worktreePath === members[0]!.worktreePath)
              .flatMap((user) => (own.has(user.threadId) ? [] : [user.threadId]));
            // A helper that works elsewhere says nothing about who holds this folder.
            const here = others.length === 0 ? [] : users.map((user) => user.threadId);
            return { first: members[0]!, own: [...own], here, others };
          },
        );
        const asked = [
          ...new Set(
            jobs.flatMap((job) => (job.others.length === 0 ? [] : [...job.own, ...job.others])),
          ),
        ];
        const turns =
          asked.length === 0
            ? []
            : yield* sql<{
                readonly threadId: string;
                readonly startedAt: string;
                readonly completedAt: string | null;
                readonly active: number;
              }>`
                SELECT thread_id AS "threadId",
                  json_extract(payload_json, '$.startedAt') AS "startedAt",
                  completed_at AS "completedAt",
                  status IN ('preparing', 'starting', 'running', 'waiting') AS "active"
                FROM orchestration_v2_projection_runs
                WHERE thread_id IN ${sql.in(asked)}
                  AND json_extract(payload_json, '$.startedAt') IS NOT NULL
              `;
        const spansOf = (threadIds: ReadonlyArray<string>) => {
          const wanted = new Set(threadIds);
          return turns.flatMap((turn) => {
            if (!wanted.has(turn.threadId)) return [];
            const from = Date.parse(turn.startedAt);
            const to =
              turn.completedAt !== null
                ? Date.parse(turn.completedAt)
                : turn.active === 1
                  ? Number.MAX_SAFE_INTEGER
                  : from;
            return [[from, to] as const];
          });
        };
        return jobs.map(({ first, own, here, others }) => {
          const { jobThreadId, limitUsd, finished, startedAt, worktreePath } = first;
          const mine = spansOf(here.filter((threadId) => own.includes(threadId)));
          return {
            jobThreadId,
            finished: finished === 1,
            limitUsd,
            startedAt: Date.parse(startedAt),
            worktreePath,
            // Another chat keeps the folder after its turn, until the job works there again:
            // what it left running in the background is not the job's.
            worktreeTaken: spansOf(others).map(([from, to]) => {
              const resumed = mine.reduce(
                (next, [start, end]) => (end >= to ? Math.min(next, Math.max(start, to)) : next),
                Number.MAX_SAFE_INTEGER,
              );
              return [from, resumed === to ? to : resumed - 1] as const;
            }),
            threadIds: own,
          };
        });
      },
      Effect.mapError(sqlOrDecodeError("listJobs")),
    ),

    appendStageSegment: Effect.fn("CoordinatorStore.appendStageSegment")(
      function* (segment) {
        const rows = yield* sql<{ id: number }>`
          INSERT INTO coordinator_stage_segments (
            thread_id, kind, stage, step, source, started_at
          ) VALUES (
            ${segment.threadId}, ${segment.kind}, ${segment.stage}, ${segment.step},
            ${segment.source}, ${segment.startedAt}
          )
          RETURNING id
        `;
        const [row] = rows;
        if (row === undefined) {
          return yield* Effect.die(new Error("stage segment insert returned no row"));
        }
        return row.id;
      },
      Effect.mapError(sqlOnly("appendCoordinatorStageSegment")),
    ),
    closeStageSegment: Effect.fn("CoordinatorStore.closeStageSegment")(
      function* (id, endedAt) {
        yield* sql`
          UPDATE coordinator_stage_segments SET ended_at = ${endedAt}
          WHERE id = ${id} AND ended_at IS NULL
        `;
      },
      Effect.mapError(sqlOnly("closeCoordinatorStageSegment")),
    ),
    listStageSegments: Effect.fn("CoordinatorStore.listStageSegments")(
      function* ({ threadId, since }) {
        return yield* segmentRows({ threadId: threadId ?? null, since });
      },
      Effect.mapError(sqlOrDecodeError("listCoordinatorStageSegments")),
    ),
    listOpenStageSegments: Effect.fn("CoordinatorStore.listOpenStageSegments")(
      function* () {
        return yield* openSegmentRows(undefined);
      },
      Effect.mapError(sqlOrDecodeError("listCoordinatorOpenStageSegments")),
    ),

    putDispatchRun: Effect.fn("CoordinatorStore.putDispatchRun")(
      function* ({ pid, openedAt, view }) {
        const viewJson = yield* encodeRunView(view);
        yield* sql`
          INSERT INTO coordinator_dispatch_runs (
            run, wave, pid, role, dir, part, initiative, state, opened_at, last_row_at, every_s,
            outcome, view_json
          ) VALUES (
            ${view.run}, ${view.wave}, ${pid}, ${view.role}, ${view.dir}, ${view.part},
            ${view.initiative}, ${view.state}, ${openedAt}, ${view.lastRowAt},
            ${view.everySeconds}, ${view.outcome}, ${viewJson}
          )
          ON CONFLICT (run, wave, pid) DO UPDATE SET
            role = excluded.role, dir = excluded.dir, part = excluded.part,
            initiative = excluded.initiative, state = excluded.state,
            opened_at = excluded.opened_at, last_row_at = excluded.last_row_at,
            every_s = excluded.every_s, outcome = excluded.outcome,
            view_json = excluded.view_json
        `;
      },
      Effect.mapError(sqlOrDecodeError("putCoordinatorDispatchRun")),
    ),
    listDispatchRuns: Effect.fn("CoordinatorStore.listDispatchRuns")(
      function* (filter) {
        return yield* dispatchRunRows({
          state: filter?.state ?? null,
          part: filter?.part ?? null,
        });
      },
      Effect.mapError(sqlOrDecodeError("listCoordinatorDispatchRuns")),
    ),

    listDrivenRuns: sql<{
      readonly dir: string;
      readonly threadId: string;
      readonly openedAt: string;
      readonly lastRowAt: string;
    }>`
      SELECT dir, json_extract(view_json, '$.threadId') AS "threadId",
        opened_at AS "openedAt", last_row_at AS "lastRowAt"
      FROM coordinator_dispatch_runs
      WHERE json_extract(view_json, '$.threadId') IS NOT NULL
    `.pipe(Effect.mapError(sqlOnly("listCoordinatorDrivenRuns"))),

    appendPhaseDuration: Effect.fn("CoordinatorStore.appendPhaseDuration")(
      function* (duration) {
        yield* sql`
          INSERT INTO coordinator_phase_durations (part, phase, seconds, settled_at)
          VALUES (${duration.part}, ${duration.phase}, ${duration.seconds}, ${duration.settledAt})
        `;
      },
      Effect.mapError(sqlOnly("appendCoordinatorPhaseDuration")),
    ),
    listPhaseDurations: Effect.fn("CoordinatorStore.listPhaseDurations")(
      function* ({ part, limit }) {
        return yield* phaseDurationRows({ part: part ?? null, limit });
      },
      Effect.mapError(sqlOrDecodeError("listCoordinatorPhaseDurations")),
    ),

    subscribeRecordChanges: PubSub.subscribe(recordChanges).pipe(
      Effect.map(Stream.fromSubscription),
    ),
    putRecord: Effect.fn("CoordinatorStore.putRecord")(function* (record) {
      const encodeBody = Schema.encodeEffect(Schema.fromJsonString(recordBodySchemas[record.kind]));
      const bodyJson = yield* encodeBody(record.body).pipe(
        Effect.mapError((cause) =>
          PersistenceDecodeError.fromSchemaError(`encodeCoordinatorRecord:${record.kind}`, cause),
        ),
      );
      yield* sql`
        INSERT INTO coordinator_records (
          kind, id, status, thread_id, created_at, updated_at, body_json
        ) VALUES (
          ${record.kind}, ${record.id}, ${record.status}, ${record.threadId}, ${record.createdAt},
          ${record.updatedAt}, ${bodyJson}
        )
        ON CONFLICT (kind, id) DO UPDATE SET
          status = excluded.status, thread_id = excluded.thread_id,
          created_at = excluded.created_at, updated_at = excluded.updated_at,
          body_json = excluded.body_json
      `.pipe(Effect.mapError(sqlOnly(`putCoordinatorRecord:${record.kind}`)));
      yield* PubSub.publish(recordChanges, record.kind);
    }),
    getRecord: Effect.fn("CoordinatorStore.getRecord")(function* (kind, id) {
      const row = yield* recordRow({ kind, id }).pipe(
        Effect.mapError(sqlOrDecodeError(`getCoordinatorRecord:${kind}`)),
      );
      return yield* Option.match(row, {
        onNone: () => Effect.succeedNone,
        onSome: (value) => decodeRecord(value, kind).pipe(Effect.asSome),
      });
    }),
    removeRecord: Effect.fn("CoordinatorStore.removeRecord")(function* (kind, id) {
      yield* sql`DELETE FROM coordinator_records WHERE kind = ${kind} AND id = ${id}`.pipe(
        Effect.mapError(sqlOnly(`removeCoordinatorRecord:${kind}`)),
      );
      yield* PubSub.publish(recordChanges, kind);
    }),
    listRecords: Effect.fn("CoordinatorStore.listRecords")(function* (input) {
      const rows = yield* recordRows({
        kind: input.kind,
        status: input.status ?? null,
        threadId: input.threadId ?? null,
        createdFrom: input.createdFrom ?? null,
        createdBefore: input.createdBefore ?? null,
        updatedFrom: input.updatedFrom ?? null,
        updatedBefore: input.updatedBefore ?? null,
        remindersDueBy: input.remindersDueBy ?? null,
        wakeCause: input.wakeCause ?? null,
        oldestFirst: input.oldestFirst ?? false,
        limit: input.limit,
      }).pipe(Effect.mapError(sqlOrDecodeError(`listCoordinatorRecords:${input.kind}`)));
      if (input.skipUnreadable) {
        const decoded = yield* Effect.forEach(rows, (row) =>
          decodeRecord(row, input.kind).pipe(Effect.option),
        );
        return decoded.flatMap((record) => (Option.isSome(record) ? [record.value] : []));
      }
      return yield* Effect.forEach(rows, (row) => decodeRecord(row, input.kind));
    }),

    inTransaction: Effect.fn("CoordinatorStore.inTransaction")((effect) =>
      sql
        .withTransaction(effect)
        .pipe(
          Effect.mapError((cause) =>
            SqlError.isSqlError(cause)
              ? new PersistenceSqlError({ operation: "coordinatorTransaction", cause })
              : cause,
          ),
        ),
    ),
  });
});

export const layer = Layer.effect(CoordinatorStore, make);
