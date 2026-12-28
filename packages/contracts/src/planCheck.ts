import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Rpc from "effect/rpc/Rpc";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "./auth.ts";
import {
  ForwardCompatibleNullable,
  ForwardCompatibleOptional,
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  isNonBlank,
} from "./baseSchemas.ts";
import { ChiefError } from "./chief/rpc.ts";

const Text = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const Amount = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));
const At = IsoDateTime.check(isNonBlank, Schema.isMaxLength(64));
const Id = Text(256).check(isNonBlank);
// Dispatch copies whole plan lines into these fields, and a need's key is its question.
const PlanLine = Text(4096);

const estimateField = <S extends Schema.Top>(schema: S) =>
  ForwardCompatibleOptional(Schema.NullOr(schema));

const estimateList = <S extends Schema.Top>(item: S, maxLength: number) =>
  estimateField(
    Schema.Array(ForwardCompatibleNullable(item))
      .check(Schema.isMaxLength(maxLength))
      .pipe(
        Schema.decodeTo(
          Schema.Array(Schema.toType(item)),
          SchemaTransformation.transform({
            decode: (items): readonly S["Type"][] => items.filter((entry) => entry !== null),
            encode: (items) => items,
          }),
        ),
      ),
  );

const EstimateDollars = Schema.Struct({
  low: Amount,
  likely: Amount,
  high: Amount,
  basis: Schema.Literals(["history", "built-in"]),
  samples: NonNegativeInt,
});

const EstimateFinish = Schema.Struct({
  likelyAt: At,
  lateAt: At,
  basis: Text(40),
  text: Text(280),
});

const EstimateStep = Schema.Struct({
  id: Id,
  name: PlanLine,
  wave: NonNegativeInt,
  tier: Text(40),
  engine: Schema.NullOr(Text(80)),
  model: Schema.NullOr(Text(256)),
  dependsOn: Schema.Array(Id).check(Schema.isMaxLength(100)),
  startMinute: Amount,
  endMinute: Amount,
  dollars: Amount,
});

const EstimatePart = Schema.Struct({
  id: Id,
  name: PlanLine,
  repo: Text(256),
  wave: NonNegativeInt,
  phases: NonNegativeInt,
  modelMinutes: Amount,
  startMinute: Amount,
  endMinute: Amount,
  dollars: Amount,
  steps: Schema.Array(EstimateStep).check(Schema.isMaxLength(200)),
});

const estimateNeedFields = {
  key: PlanLine.check(isNonBlank),
  part: Id,
  text: PlanLine,
  why: PlanLine,
  waits: estimateField(Text(280)),
  atMinute: Schema.NullOr(Amount),
  url: estimateField(Text(2048)),
};

const EstimateNeed = Schema.Union([
  Schema.Struct({ ...estimateNeedFields, kind: Schema.Literal("do") }),
  Schema.Struct({
    ...estimateNeedFields,
    kind: Schema.Literal("decide"),
    options: estimateField(
      Schema.Array(Schema.Struct({ key: Id, label: Text(120) })).check(Schema.isMaxLength(20)),
    ),
    suggested: estimateField(Id),
  }),
]);

const SimilarPlan = Schema.Struct({
  slug: Id,
  repo: Text(256),
  parts: NonNegativeInt,
  steps: NonNegativeInt,
  activeMinutes: Amount,
  holdupMinutes: Amount,
  dollars: Schema.NullOr(Amount),
});

const RecordedEstimateCheck = Schema.Struct({
  id: Id,
  at: At,
  model: Text(256),
  before: Schema.Struct({
    likelyMinutes: Amount,
    highMinutes: Amount,
    dollarsLikely: Amount,
    dollarsHigh: Amount,
  }),
  items: Schema.Array(
    Schema.Struct({
      outcome: Schema.Literals(["applied", "kept"]),
      finding: PlanLine,
      change: Schema.NullOr(PlanLine),
      why: Schema.NullOr(PlanLine),
      savesMinutes: Schema.NullOr(Schema.Finite),
      savesDollars: Schema.NullOr(Schema.Finite),
    }),
  ).check(Schema.isMaxLength(50)),
});

export const PlanEstimate = Schema.Struct({
  v: Schema.Literal(1),
  type: Schema.Literal("plan-estimate"),
  planDigest: estimateField(Id),
  scope: estimateField(Text(40)),
  lowMinutes: estimateField(Amount),
  likelyMinutes: estimateField(Amount),
  highMinutes: estimateField(Amount),
  dollars: estimateField(EstimateDollars),
  finish: estimateField(EstimateFinish),
  parts: estimateList(EstimatePart, 50),
  needs: estimateList(EstimateNeed, 100),
  similar: estimateField(Schema.Array(SimilarPlan).check(Schema.isMaxLength(3))),
  check: estimateField(RecordedEstimateCheck),
});
export type PlanEstimate = typeof PlanEstimate.Type;

const PlanChoice = Schema.Struct({ text: Text(500), label: Text(120) });
const PlanChoices = Schema.Array(PlanChoice).check(Schema.isMaxLength(100));

export const PlanCheckState = Schema.Struct({
  threadId: ThreadId.check(Schema.isMaxLength(256)),
  planKey: Id,
  title: Text(280),
  estimate: Schema.NullOr(PlanEstimate),
  stale: Schema.Boolean,
  check: Schema.Struct({
    id: Text(256),
    state: Schema.Literals(["none", "running", "checked", "failed"]),
    startedAt: Schema.NullOr(At),
    endedAt: Schema.NullOr(At),
  }),
  start: Schema.Struct({
    state: Schema.Literals(["idle", "held", "started", "stopped"]),
    choices: PlanChoices,
  }),
});
export type PlanCheckState = typeof PlanCheckState.Type;

export const PLAN_WS_METHODS = {
  plansSubscribe: "plans.subscribe",
  plansStart: "plans.start",
  plansStop: "plans.stop",
} as const;

export const PLAN_RPC_SCOPES = {
  [PLAN_WS_METHODS.plansSubscribe]: AuthOrchestrationReadScope,
  [PLAN_WS_METHODS.plansStart]: AuthOrchestrationOperateScope,
  [PLAN_WS_METHODS.plansStop]: AuthOrchestrationOperateScope,
} as const;

export const PlanSubscribeInput = Schema.Struct({ threadId: PlanCheckState.fields.threadId });
export type PlanSubscribeInput = typeof PlanSubscribeInput.Type;
export const PlanStopInput = Schema.Struct({ ...PlanSubscribeInput.fields, planKey: Id });
export type PlanStopInput = typeof PlanStopInput.Type;
export const PlanStartInput = Schema.Struct({ ...PlanStopInput.fields, choices: PlanChoices });
export type PlanStartInput = typeof PlanStartInput.Type;

const error = Schema.Union([EnvironmentAuthorizationError, ChiefError]);

export const PlanRpcs = [
  Rpc.make(PLAN_WS_METHODS.plansSubscribe, {
    payload: PlanSubscribeInput,
    success: Schema.NullOr(PlanCheckState),
    error,
    stream: true,
  }),
  Rpc.make(PLAN_WS_METHODS.plansStart, {
    payload: PlanStartInput,
    success: PlanCheckState,
    error,
  }),
  Rpc.make(PLAN_WS_METHODS.plansStop, {
    payload: PlanStopInput,
    success: PlanCheckState,
    error,
  }),
] as const;
