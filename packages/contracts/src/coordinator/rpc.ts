import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { ProviderInstanceId } from "../providerInstance.ts";
import { IsoDateTime, ThreadId, TrimmedNonEmptyString, NonNegativeInt } from "../baseSchemas.ts";
import {
  BoardRow,
  CallDecision,
  CallStatus,
  CoordinatorCall,
  CoordinatorCallId,
  CoordinatorError,
  CoordinatorProfile,
  CoordinatorSnapshot,
  GrantEntry,
  GrantEntryId,
  OverseenLink,
  RoutingTarget,
  RuleEffect,
  RuleId,
  StandingOrder,
  StandingOrderId,
  WakeDigest,
  WatchId,
} from "./entities.ts";

export const COORDINATOR_WS_METHODS = {
  coordinatorSubscribe: "coordinator.subscribe",
  coordinatorGetBoard: "coordinator.getBoard",
  coordinatorListCalls: "coordinator.listCalls",
  coordinatorListWakes: "coordinator.listWakes",
  coordinatorCreate: "coordinator.create",
  coordinatorUpdate: "coordinator.update",
  coordinatorStartFresh: "coordinator.startFresh",
  coordinatorRemove: "coordinator.remove",
  coordinatorSetCoordinatorThread: "coordinator.setCoordinatorThread",
  coordinatorOversee: "coordinator.oversee",
  coordinatorRelease: "coordinator.release",
  coordinatorDecideCall: "coordinator.decideCall",
  coordinatorAskWhy: "coordinator.askWhy",
  coordinatorSetRuleEffect: "coordinator.setRuleEffect",
  coordinatorSnoozeRule: "coordinator.snoozeRule",
  coordinatorUpsertGrantEntry: "coordinator.upsertGrantEntry",
  coordinatorRetireGrantEntry: "coordinator.retireGrantEntry",
  coordinatorUpsertStandingOrder: "coordinator.upsertStandingOrder",
  coordinatorRetireStandingOrder: "coordinator.retireStandingOrder",
  coordinatorRemoveWatch: "coordinator.removeWatch",
  coordinatorSetHold: "coordinator.setHold",
  coordinatorSetSettings: "coordinator.setSettings",
  coordinatorSetFlagStatus: "coordinator.setFlagStatus",
  coordinatorMarkDeadLetterRead: "coordinator.markDeadLetterRead",
} as const;

export const COORDINATOR_RPC_SCOPES = {
  [COORDINATOR_WS_METHODS.coordinatorSubscribe]: AuthOrchestrationReadScope,
  [COORDINATOR_WS_METHODS.coordinatorGetBoard]: AuthOrchestrationReadScope,
  [COORDINATOR_WS_METHODS.coordinatorListCalls]: AuthOrchestrationReadScope,
  [COORDINATOR_WS_METHODS.coordinatorListWakes]: AuthOrchestrationReadScope,
  [COORDINATOR_WS_METHODS.coordinatorCreate]: AuthOrchestrationOperateScope,
  [COORDINATOR_WS_METHODS.coordinatorUpdate]: AuthOrchestrationOperateScope,
  [COORDINATOR_WS_METHODS.coordinatorStartFresh]: AuthOrchestrationOperateScope,
  [COORDINATOR_WS_METHODS.coordinatorRemove]: AuthOrchestrationOperateScope,
  [COORDINATOR_WS_METHODS.coordinatorSetCoordinatorThread]: AuthOrchestrationOperateScope,
  [COORDINATOR_WS_METHODS.coordinatorOversee]: AuthOrchestrationOperateScope,
  [COORDINATOR_WS_METHODS.coordinatorRelease]: AuthOrchestrationOperateScope,
  [COORDINATOR_WS_METHODS.coordinatorDecideCall]: AuthOrchestrationOperateScope,
  [COORDINATOR_WS_METHODS.coordinatorAskWhy]: AuthOrchestrationOperateScope,
  [COORDINATOR_WS_METHODS.coordinatorSetRuleEffect]: AuthOrchestrationOperateScope,
  [COORDINATOR_WS_METHODS.coordinatorSnoozeRule]: AuthOrchestrationOperateScope,
  [COORDINATOR_WS_METHODS.coordinatorUpsertGrantEntry]: AuthOrchestrationOperateScope,
  [COORDINATOR_WS_METHODS.coordinatorRetireGrantEntry]: AuthOrchestrationOperateScope,
  [COORDINATOR_WS_METHODS.coordinatorUpsertStandingOrder]: AuthOrchestrationOperateScope,
  [COORDINATOR_WS_METHODS.coordinatorRetireStandingOrder]: AuthOrchestrationOperateScope,
  [COORDINATOR_WS_METHODS.coordinatorRemoveWatch]: AuthOrchestrationOperateScope,
  [COORDINATOR_WS_METHODS.coordinatorSetHold]: AuthOrchestrationOperateScope,
  [COORDINATOR_WS_METHODS.coordinatorSetSettings]: AuthOrchestrationOperateScope,
  [COORDINATOR_WS_METHODS.coordinatorSetFlagStatus]: AuthOrchestrationOperateScope,
  [COORDINATOR_WS_METHODS.coordinatorMarkDeadLetterRead]: AuthOrchestrationOperateScope,
} as const;

const NoFields = Schema.Struct({});
const error = Schema.Union([EnvironmentAuthorizationError, CoordinatorError]);

export const CoordinatorGetBoardInput = Schema.Struct({ since: IsoDateTime });
export const CoordinatorBoard = Schema.Struct({
  rows: Schema.Array(BoardRow),
  now: IsoDateTime,
});
export type CoordinatorBoard = typeof CoordinatorBoard.Type;

const COORDINATOR_LIST_CALLS_MAX = 100;
const COORDINATOR_LIST_WAKES_MAX = 50;
const COORDINATOR_ASK_WHY_MAX_LENGTH = 500;

export const CoordinatorListCallsInput = Schema.Struct({
  status: Schema.optionalKey(CallStatus),
  before: Schema.optionalKey(IsoDateTime),
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: COORDINATOR_LIST_CALLS_MAX })),
  ),
});
export const CoordinatorListWakesInput = Schema.Struct({
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: COORDINATOR_LIST_WAKES_MAX })),
  ),
});

export const CoordinatorCreateInput = Schema.Struct({
  name: CoordinatorProfile.fields.name,
  scope: CoordinatorProfile.fields.scope,
  providerInstanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  dailyBudgetUsd: CoordinatorProfile.fields.dailyBudgetUsd,
});
export type CoordinatorCreateInput = typeof CoordinatorCreateInput.Type;
export const CoordinatorUpdateInput = Schema.Struct({
  name: Schema.optionalKey(CoordinatorProfile.fields.name),
  scope: Schema.optionalKey(CoordinatorProfile.fields.scope),
  dailyBudgetUsd: Schema.optionalKey(CoordinatorProfile.fields.dailyBudgetUsd),
});
export type CoordinatorUpdateInput = typeof CoordinatorUpdateInput.Type;
export const CoordinatorSetCoordinatorThreadInput = Schema.Struct({
  threadId: Schema.NullOr(ThreadId),
});
export const CoordinatorThreadInput = Schema.Struct({ threadId: ThreadId });
export const CoordinatorDecideCallInput = Schema.Struct({
  callId: CoordinatorCallId,
  decision: CallDecision,
});
export const CoordinatorAskWhyInput = Schema.Struct({
  callId: CoordinatorCallId,
  question: Schema.String.check(Schema.isMaxLength(COORDINATOR_ASK_WHY_MAX_LENGTH)),
});
export const CoordinatorSetRuleEffectInput = Schema.Struct({ ruleId: RuleId, effect: RuleEffect });
export const CoordinatorSnoozeRuleInput = Schema.Struct({
  ruleId: RuleId,
  until: Schema.NullOr(IsoDateTime),
});
export const CoordinatorUpsertGrantEntryInput = Schema.Struct({
  id: Schema.optionalKey(GrantEntryId),
  section: GrantEntry.fields.section,
  action: GrantEntry.fields.action,
  label: GrantEntry.fields.label,
  words: GrantEntry.fields.words,
  saidOn: GrantEntry.fields.saidOn,
  limits: GrantEntry.fields.limits,
  enabled: GrantEntry.fields.enabled,
});
export const CoordinatorRetireGrantEntryInput = Schema.Struct({ id: GrantEntryId });
export const CoordinatorUpsertStandingOrderInput = Schema.Struct({
  id: Schema.optionalKey(StandingOrderId),
  text: StandingOrder.fields.text,
  scope: StandingOrder.fields.scope,
});
export const CoordinatorRetireStandingOrderInput = Schema.Struct({ id: StandingOrderId });
export const CoordinatorRemoveWatchInput = Schema.Struct({ id: WatchId });
export const CoordinatorSetHoldInput = Schema.Struct({
  threadId: ThreadId,
  hold: Schema.NullOr(
    Schema.Struct({ until: IsoDateTime, reason: Schema.String.check(Schema.isMaxLength(200)) }),
  ),
});
export const CoordinatorSetSettingsInput = Schema.Struct({
  dailyBudgetUsd: Schema.optionalKey(CoordinatorProfile.fields.dailyBudgetUsd),
  routingTarget: Schema.optionalKey(RoutingTarget),
  flagsFilePath: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export const CoordinatorSetFlagStatusInput = Schema.Struct({
  at: Schema.String,
  summary: Schema.String,
  status: Schema.Literals(["fixed", "wontfix", "open"]),
});
export const CoordinatorMarkDeadLetterReadInput = Schema.Struct({ id: Schema.String });

const CoordinatorSubscribeRpc = Rpc.make(COORDINATOR_WS_METHODS.coordinatorSubscribe, {
  payload: NoFields,
  success: CoordinatorSnapshot,
  error,
  stream: true,
});
const CoordinatorGetBoardRpc = Rpc.make(COORDINATOR_WS_METHODS.coordinatorGetBoard, {
  payload: CoordinatorGetBoardInput,
  success: CoordinatorBoard,
  error,
});
const CoordinatorListCallsRpc = Rpc.make(COORDINATOR_WS_METHODS.coordinatorListCalls, {
  payload: CoordinatorListCallsInput,
  success: Schema.Struct({ calls: Schema.Array(CoordinatorCall) }),
  error,
});
const CoordinatorListWakesRpc = Rpc.make(COORDINATOR_WS_METHODS.coordinatorListWakes, {
  payload: CoordinatorListWakesInput,
  success: Schema.Struct({ wakes: Schema.Array(WakeDigest) }),
  error,
});
const CoordinatorCreateRpc = Rpc.make(COORDINATOR_WS_METHODS.coordinatorCreate, {
  payload: CoordinatorCreateInput,
  success: Schema.Struct({ profile: CoordinatorProfile, threadId: ThreadId }),
  error,
});
const CoordinatorUpdateRpc = Rpc.make(COORDINATOR_WS_METHODS.coordinatorUpdate, {
  payload: CoordinatorUpdateInput,
  success: CoordinatorProfile,
  error,
});
const CoordinatorStartFreshRpc = Rpc.make(COORDINATOR_WS_METHODS.coordinatorStartFresh, {
  payload: NoFields,
  success: CoordinatorThreadInput,
  error,
});
const CoordinatorRemoveRpc = Rpc.make(COORDINATOR_WS_METHODS.coordinatorRemove, {
  payload: NoFields,
  success: Schema.Struct({ released: NonNegativeInt, supersededCalls: NonNegativeInt }),
  error,
});
const CoordinatorSetCoordinatorThreadRpc = Rpc.make(
  COORDINATOR_WS_METHODS.coordinatorSetCoordinatorThread,
  { payload: CoordinatorSetCoordinatorThreadInput, success: NoFields, error },
);
const CoordinatorOverseeRpc = Rpc.make(COORDINATOR_WS_METHODS.coordinatorOversee, {
  payload: CoordinatorThreadInput,
  success: Schema.Struct({ link: OverseenLink }),
  error,
});
const CoordinatorReleaseRpc = Rpc.make(COORDINATOR_WS_METHODS.coordinatorRelease, {
  payload: CoordinatorThreadInput,
  success: NoFields,
  error,
});
const CoordinatorDecideCallRpc = Rpc.make(COORDINATOR_WS_METHODS.coordinatorDecideCall, {
  payload: CoordinatorDecideCallInput,
  success: Schema.Struct({ call: CoordinatorCall }),
  error,
});
const CoordinatorAskWhyRpc = Rpc.make(COORDINATOR_WS_METHODS.coordinatorAskWhy, {
  payload: CoordinatorAskWhyInput,
  success: Schema.Struct({ call: CoordinatorCall }),
  error,
});
const CoordinatorSetRuleEffectRpc = Rpc.make(COORDINATOR_WS_METHODS.coordinatorSetRuleEffect, {
  payload: CoordinatorSetRuleEffectInput,
  success: NoFields,
  error,
});
const CoordinatorSnoozeRuleRpc = Rpc.make(COORDINATOR_WS_METHODS.coordinatorSnoozeRule, {
  payload: CoordinatorSnoozeRuleInput,
  success: NoFields,
  error,
});
const CoordinatorUpsertGrantEntryRpc = Rpc.make(
  COORDINATOR_WS_METHODS.coordinatorUpsertGrantEntry,
  {
    payload: CoordinatorUpsertGrantEntryInput,
    success: Schema.Struct({ entry: GrantEntry }),
    error,
  },
);
const CoordinatorRetireGrantEntryRpc = Rpc.make(
  COORDINATOR_WS_METHODS.coordinatorRetireGrantEntry,
  { payload: CoordinatorRetireGrantEntryInput, success: NoFields, error },
);
const CoordinatorUpsertStandingOrderRpc = Rpc.make(
  COORDINATOR_WS_METHODS.coordinatorUpsertStandingOrder,
  {
    payload: CoordinatorUpsertStandingOrderInput,
    success: Schema.Struct({ order: StandingOrder }),
    error,
  },
);
const CoordinatorRetireStandingOrderRpc = Rpc.make(
  COORDINATOR_WS_METHODS.coordinatorRetireStandingOrder,
  { payload: CoordinatorRetireStandingOrderInput, success: NoFields, error },
);
const CoordinatorRemoveWatchRpc = Rpc.make(COORDINATOR_WS_METHODS.coordinatorRemoveWatch, {
  payload: CoordinatorRemoveWatchInput,
  success: NoFields,
  error,
});
const CoordinatorSetHoldRpc = Rpc.make(COORDINATOR_WS_METHODS.coordinatorSetHold, {
  payload: CoordinatorSetHoldInput,
  success: NoFields,
  error,
});
const CoordinatorSetSettingsRpc = Rpc.make(COORDINATOR_WS_METHODS.coordinatorSetSettings, {
  payload: CoordinatorSetSettingsInput,
  success: NoFields,
  error,
});
const CoordinatorSetFlagStatusRpc = Rpc.make(COORDINATOR_WS_METHODS.coordinatorSetFlagStatus, {
  payload: CoordinatorSetFlagStatusInput,
  success: NoFields,
  error,
});

const CoordinatorMarkDeadLetterReadRpc = Rpc.make(
  COORDINATOR_WS_METHODS.coordinatorMarkDeadLetterRead,
  { payload: CoordinatorMarkDeadLetterReadInput, success: NoFields, error },
);

export const CoordinatorRpcs = [
  CoordinatorSubscribeRpc,
  CoordinatorGetBoardRpc,
  CoordinatorListCallsRpc,
  CoordinatorListWakesRpc,
  CoordinatorCreateRpc,
  CoordinatorUpdateRpc,
  CoordinatorStartFreshRpc,
  CoordinatorRemoveRpc,
  CoordinatorSetCoordinatorThreadRpc,
  CoordinatorOverseeRpc,
  CoordinatorReleaseRpc,
  CoordinatorDecideCallRpc,
  CoordinatorAskWhyRpc,
  CoordinatorSetRuleEffectRpc,
  CoordinatorSnoozeRuleRpc,
  CoordinatorUpsertGrantEntryRpc,
  CoordinatorRetireGrantEntryRpc,
  CoordinatorUpsertStandingOrderRpc,
  CoordinatorRetireStandingOrderRpc,
  CoordinatorRemoveWatchRpc,
  CoordinatorSetHoldRpc,
  CoordinatorSetSettingsRpc,
  CoordinatorSetFlagStatusRpc,
  CoordinatorMarkDeadLetterReadRpc,
] as const;
