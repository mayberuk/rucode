import {
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "./atomRegistry";

export const chiefSnapshotAtomFamily = createEnvironmentRpcSubscriptionAtomFamily(
  connectionAtomRuntime,
  {
    label: "environment-data:chief:snapshot",
    tag: WS_METHODS.chiefSubscribe,
  },
);

export const chiefBehindProjectsAtomFamily = createEnvironmentRpcSubscriptionAtomFamily(
  connectionAtomRuntime,
  {
    label: "environment-data:chief:behind-projects",
    tag: WS_METHODS.chiefBehindProjects,
  },
);

const readChiefMail = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:chief:read-mail",
  tag: WS_METHODS.chiefReadMail,
});

type ChiefMailTarget = Parameters<typeof readChiefMail.run>[1];
const chiefMailQuery = createEnvironmentQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:chief:mail",
  staleTimeMs: Number.POSITIVE_INFINITY,
  execute: (target: ChiefMailTarget) =>
    Effect.flatMap(AtomRegistry.AtomRegistry, (registry) => readChiefMail.run(registry, target)),
});

export const chiefMailAtom = (target: ChiefMailTarget) =>
  chiefMailQuery({ environmentId: target.environmentId, input: target });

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

export const changeChiefCopy = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:chief:change-copy",
  tag: WS_METHODS.chiefChangeCopy,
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

export const readChiefSwitchCost = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:chief:switch-cost",
  tag: WS_METHODS.chiefSwitchCost,
});

export function readChiefSwitchedOff(environmentId: EnvironmentId): boolean {
  const snapshot = appAtomRegistry.get(chiefSnapshotAtomFamily({ environmentId, input: {} }));
  return Option.getOrNull(AsyncResult.value(snapshot))?.profile?.on === false;
}
