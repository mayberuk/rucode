import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  EnvironmentAuthorizationError,
} from "../auth.ts";
import { NonNegativeInt, TrimmedNonEmptyString } from "../baseSchemas.ts";
import { CoordinatorError } from "../coordinator/entities.ts";
import { ProviderDriverKind, ProviderInstanceId } from "../providerInstance.ts";
import { ChiefChangeCopyInput, ChiefCopy } from "./copy.ts";
import {
  ChiefCard,
  ChiefCardAnswer,
  ChiefDone,
  ChiefFinished,
  ChiefMemory,
  ChiefProfile,
  ChiefSnapshot,
  ChiefBehindProject,
} from "./entities.ts";
import { ChiefReadMailInput, ChiefReadMailResult } from "./mail.ts";

export const CHIEF_WS_METHODS = {
  chiefSubscribe: "chief.subscribe",
  chiefBehindProjects: "chief.behindProjects",
  chiefCreate: "chief.create",
  chiefUpdate: "chief.update",
  chiefAnswer: "chief.answer",
  chiefChangeAnswer: "chief.changeAnswer",
  chiefLater: "chief.later",
  chiefBringBack: "chief.bringBack",
  chiefAcceptAlways: "chief.acceptAlways",
  chiefSendDraft: "chief.sendDraft",
  chiefAnswerReady: "chief.answerReady",
  chiefUndo: "chief.undo",
  chiefRemember: "chief.remember",
  chiefForget: "chief.forget",
  chiefReadMail: "chief.readMail",
  chiefChangeCopy: "chief.changeCopy",
  chiefPushKey: "chief.pushKey",
  chiefPushSubscribe: "chief.pushSubscribe",
  chiefPushUnsubscribe: "chief.pushUnsubscribe",
  chiefSwitchCost: "chief.switchCost",
  coordinatorSwitch: "coordinator.switch",
} as const;

export const CHIEF_RPC_SCOPES = {
  [CHIEF_WS_METHODS.chiefSubscribe]: AuthOrchestrationReadScope,
  [CHIEF_WS_METHODS.chiefBehindProjects]: AuthOrchestrationReadScope,
  [CHIEF_WS_METHODS.chiefCreate]: AuthOrchestrationOperateScope,
  [CHIEF_WS_METHODS.chiefUpdate]: AuthOrchestrationOperateScope,
  [CHIEF_WS_METHODS.chiefAnswer]: AuthOrchestrationOperateScope,
  [CHIEF_WS_METHODS.chiefChangeAnswer]: AuthOrchestrationOperateScope,
  [CHIEF_WS_METHODS.chiefLater]: AuthOrchestrationOperateScope,
  [CHIEF_WS_METHODS.chiefBringBack]: AuthOrchestrationOperateScope,
  [CHIEF_WS_METHODS.chiefAcceptAlways]: AuthOrchestrationOperateScope,
  [CHIEF_WS_METHODS.chiefSendDraft]: AuthOrchestrationOperateScope,
  [CHIEF_WS_METHODS.chiefAnswerReady]: AuthOrchestrationOperateScope,
  [CHIEF_WS_METHODS.chiefUndo]: AuthOrchestrationOperateScope,
  [CHIEF_WS_METHODS.chiefRemember]: AuthOrchestrationOperateScope,
  [CHIEF_WS_METHODS.chiefForget]: AuthOrchestrationOperateScope,
  [CHIEF_WS_METHODS.chiefReadMail]: AuthOrchestrationReadScope,
  [CHIEF_WS_METHODS.chiefChangeCopy]: AuthOrchestrationOperateScope,
  [CHIEF_WS_METHODS.chiefPushKey]: AuthOrchestrationReadScope,
  [CHIEF_WS_METHODS.chiefPushSubscribe]: AuthOrchestrationOperateScope,
  [CHIEF_WS_METHODS.chiefPushUnsubscribe]: AuthOrchestrationOperateScope,
  [CHIEF_WS_METHODS.chiefSwitchCost]: AuthOrchestrationReadScope,
  [CHIEF_WS_METHODS.coordinatorSwitch]: AuthOrchestrationOperateScope,
} as const;

const Text = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const NoFields = Schema.Struct({});

export class ChiefError extends Schema.TaggedError<ChiefError>()("ChiefError", {
  reason: Text(80),
  detail: Text(2000),
}) {
  override get message(): string {
    return `${this.reason}: ${this.detail}`;
  }
}

export const ChiefCreateInput = Schema.Struct({
  providerInstanceId: ProviderInstanceId.check(Schema.isMaxLength(256)),
  model: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
});
export type ChiefCreateInput = typeof ChiefCreateInput.Type;
export const ChiefUpdateInput = Schema.Struct({
  on: Schema.optionalKey(ChiefProfile.fields.on),
  quiet: ChiefProfile.fields.quiet,
  maySettings: Schema.optionalKey(ChiefProfile.fields.maySettings),
  notify: Schema.optionalKey(ChiefProfile.fields.notify),
  promises: ChiefProfile.fields.promises,
  birdsEye: ChiefProfile.fields.birdsEye,
  requestNames: ChiefProfile.fields.requestNames,
  behindProjects: ChiefProfile.fields.behindProjects,
  triedFirst: ChiefProfile.fields.triedFirst,
});
export type ChiefUpdateInput = typeof ChiefUpdateInput.Type;
export const ChiefCardInput = Schema.Struct({ cardId: ChiefCard.fields.id });
export type ChiefCardInput = typeof ChiefCardInput.Type;
export const ChiefAnswerInput = Schema.Struct({
  ...ChiefCardInput.fields,
  answer: ChiefCardAnswer.mapFields(Struct.pick(["kind", "optionKey", "text"])),
});
export type ChiefAnswerInput = typeof ChiefAnswerInput.Type;
export const ChiefLaterInput = Schema.Struct({
  ...ChiefCardInput.fields,
  until: ChiefCardAnswer.fields.at,
});
export type ChiefLaterInput = typeof ChiefLaterInput.Type;
export const ChiefAnswerReadyInput = Schema.Struct({
  threadId: ChiefFinished.fields.threadId,
  works: Schema.Boolean,
  text: Schema.optionalKey(Text(2000)),
});
export type ChiefAnswerReadyInput = typeof ChiefAnswerReadyInput.Type;
export const ChiefUndoInput = Schema.Struct({ doneId: ChiefDone.fields.id });
export type ChiefUndoInput = typeof ChiefUndoInput.Type;
export const ChiefRememberInput = ChiefMemory.mapFields(Struct.pick(["text", "workspaceId"]));
export type ChiefRememberInput = typeof ChiefRememberInput.Type;
export const ChiefForgetInput = Schema.Struct({ memoryId: ChiefMemory.fields.id });
export type ChiefForgetInput = typeof ChiefForgetInput.Type;
export const ChiefPushUnsubscribeInput = Schema.Struct({
  endpoint: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
});
export type ChiefPushUnsubscribeInput = typeof ChiefPushUnsubscribeInput.Type;
export const ChiefPushSubscribeInput = Schema.Struct({
  ...ChiefPushUnsubscribeInput.fields,
  p256dh: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  auth: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
});
export type ChiefPushSubscribeInput = typeof ChiefPushSubscribeInput.Type;
export const ChiefPushKeyResult = Schema.Struct({ publicKey: Text(256) });
export type ChiefPushKeyResult = typeof ChiefPushKeyResult.Type;
export const ChiefSwitchCostInput = Schema.Struct({
  model: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  driver: ProviderDriverKind,
  contextTokens: NonNegativeInt,
});
export type ChiefSwitchCostInput = typeof ChiefSwitchCostInput.Type;
/** Null when the server has no price for the model. */
export const ChiefSwitchCostResult = Schema.Struct({ usd: Schema.NullOr(Schema.Number) });
export type ChiefSwitchCostResult = typeof ChiefSwitchCostResult.Type;
export const CoordinatorSwitchInput = Schema.Struct({ on: Schema.Boolean });
export type CoordinatorSwitchInput = typeof CoordinatorSwitchInput.Type;

const error = Schema.Union([EnvironmentAuthorizationError, ChiefError]);

export const ChiefRpcs = [
  Rpc.make(CHIEF_WS_METHODS.chiefSubscribe, {
    payload: NoFields,
    success: ChiefSnapshot,
    error,
    stream: true,
  }),
  Rpc.make(CHIEF_WS_METHODS.chiefBehindProjects, {
    payload: NoFields,
    success: Schema.Array(ChiefBehindProject),
    error,
    stream: true,
  }),
  Rpc.make(CHIEF_WS_METHODS.chiefCreate, {
    payload: ChiefCreateInput,
    success: Schema.Struct({ threadId: ChiefFinished.fields.threadId, profile: ChiefProfile }),
    error,
  }),
  Rpc.make(CHIEF_WS_METHODS.chiefUpdate, {
    payload: ChiefUpdateInput,
    success: ChiefProfile,
    error,
  }),
  Rpc.make(CHIEF_WS_METHODS.chiefAnswer, {
    payload: ChiefAnswerInput,
    success: ChiefCard,
    error,
  }),
  Rpc.make(CHIEF_WS_METHODS.chiefChangeAnswer, {
    payload: ChiefCardInput,
    success: ChiefCard,
    error,
  }),
  Rpc.make(CHIEF_WS_METHODS.chiefLater, {
    payload: ChiefLaterInput,
    success: ChiefCard,
    error,
  }),
  Rpc.make(CHIEF_WS_METHODS.chiefBringBack, {
    payload: ChiefCardInput,
    success: ChiefCard,
    error,
  }),
  Rpc.make(CHIEF_WS_METHODS.chiefAcceptAlways, {
    payload: ChiefCardInput,
    success: ChiefMemory,
    error,
  }),
  Rpc.make(CHIEF_WS_METHODS.chiefSendDraft, {
    payload: ChiefCardInput,
    success: ChiefCard,
    error,
  }),
  Rpc.make(CHIEF_WS_METHODS.chiefAnswerReady, {
    payload: ChiefAnswerReadyInput,
    success: NoFields,
    error,
  }),
  Rpc.make(CHIEF_WS_METHODS.chiefUndo, {
    payload: ChiefUndoInput,
    success: ChiefDone,
    error,
  }),
  Rpc.make(CHIEF_WS_METHODS.chiefRemember, {
    payload: ChiefRememberInput,
    success: ChiefMemory,
    error,
  }),
  Rpc.make(CHIEF_WS_METHODS.chiefForget, {
    payload: ChiefForgetInput,
    success: NoFields,
    error,
  }),
  Rpc.make(CHIEF_WS_METHODS.chiefReadMail, {
    payload: ChiefReadMailInput,
    success: ChiefReadMailResult,
    error,
  }),
  Rpc.make(CHIEF_WS_METHODS.chiefChangeCopy, {
    payload: ChiefChangeCopyInput,
    success: ChiefCopy,
    error,
  }),
  Rpc.make(CHIEF_WS_METHODS.chiefPushKey, {
    payload: NoFields,
    success: ChiefPushKeyResult,
    error,
  }),
  Rpc.make(CHIEF_WS_METHODS.chiefPushSubscribe, {
    payload: ChiefPushSubscribeInput,
    success: NoFields,
    error,
  }),
  Rpc.make(CHIEF_WS_METHODS.chiefPushUnsubscribe, {
    payload: ChiefPushUnsubscribeInput,
    success: NoFields,
    error,
  }),
  Rpc.make(CHIEF_WS_METHODS.chiefSwitchCost, {
    payload: ChiefSwitchCostInput,
    success: ChiefSwitchCostResult,
    error,
  }),
  Rpc.make(CHIEF_WS_METHODS.coordinatorSwitch, {
    payload: CoordinatorSwitchInput,
    success: NoFields,
    error: Schema.Union([EnvironmentAuthorizationError, CoordinatorError]),
  }),
] as const;
