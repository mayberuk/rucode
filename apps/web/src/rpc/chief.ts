import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atomRegistry";

export const chiefSnapshotAtomFamily = createEnvironmentRpcSubscriptionAtomFamily(
  connectionAtomRuntime,
  {
    label: "environment-data:chief:snapshot",
    tag: WS_METHODS.chiefSubscribe,
  },
);

export const createChief = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:chief:create",
  tag: WS_METHODS.chiefCreate,
});

export const updateChief = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:chief:update",
  tag: WS_METHODS.chiefUpdate,
});

export const answerChiefCard = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:chief:answer",
  tag: WS_METHODS.chiefAnswer,
});

export const changeChiefAnswer = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:chief:change-answer",
  tag: WS_METHODS.chiefChangeAnswer,
});

export const snoozeChiefCard = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:chief:later",
  tag: WS_METHODS.chiefLater,
});

export const bringBackChiefCard = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:chief:bring-back",
  tag: WS_METHODS.chiefBringBack,
});

export const acceptChiefAlways = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:chief:accept-always",
  tag: WS_METHODS.chiefAcceptAlways,
});

export const sendChiefDraft = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:chief:send-draft",
  tag: WS_METHODS.chiefSendDraft,
});

export const answerChiefReady = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:chief:answer-ready",
  tag: WS_METHODS.chiefAnswerReady,
});

export const undoChiefAction = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:chief:undo",
  tag: WS_METHODS.chiefUndo,
});

export const rememberForChief = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:chief:remember",
  tag: WS_METHODS.chiefRemember,
});

export const forgetChiefMemory = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:chief:forget",
  tag: WS_METHODS.chiefForget,
});

export const getChiefPushKey = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:chief:push-key",
  tag: WS_METHODS.chiefPushKey,
});

export const subscribeChiefPush = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:chief:push-subscribe",
  tag: WS_METHODS.chiefPushSubscribe,
});

export const unsubscribeChiefPush = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:chief:push-unsubscribe",
  tag: WS_METHODS.chiefPushUnsubscribe,
});

export function readChiefSwitchedOff(environmentId: EnvironmentId): boolean {
  const snapshot = appAtomRegistry.get(chiefSnapshotAtomFamily({ environmentId, input: {} }));
  return Option.getOrNull(AsyncResult.value(snapshot))?.profile?.on === false;
}
