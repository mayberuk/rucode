import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts/rpc";

import { connectionAtomRuntime } from "../connection/runtime";

export const coordinatorSnapshotAtomFamily = createEnvironmentRpcSubscriptionAtomFamily(
  connectionAtomRuntime,
  {
    label: "environment-data:coordinator:snapshot",
    tag: WS_METHODS.coordinatorSubscribe,
  },
);

export const getCoordinatorBoard = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:coordinator:get-board",
  tag: WS_METHODS.coordinatorGetBoard,
});

export const decideCoordinatorCall = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:coordinator:decide-call",
  tag: WS_METHODS.coordinatorDecideCall,
});

export const askCoordinatorWhy = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:coordinator:ask-why",
  tag: WS_METHODS.coordinatorAskWhy,
});

export const setCoordinatorRuleEffect = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:coordinator:set-rule-effect",
  tag: WS_METHODS.coordinatorSetRuleEffect,
});

export const snoozeCoordinatorRule = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:coordinator:snooze-rule",
  tag: WS_METHODS.coordinatorSnoozeRule,
});

export const upsertCoordinatorGrantEntry = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:coordinator:upsert-grant-entry",
  tag: WS_METHODS.coordinatorUpsertGrantEntry,
});

export const removeCoordinatorWatch = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:coordinator:remove-watch",
  tag: WS_METHODS.coordinatorRemoveWatch,
});

export const upsertCoordinatorStandingOrder = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:coordinator:upsert-standing-order",
  tag: WS_METHODS.coordinatorUpsertStandingOrder,
});

export const retireCoordinatorStandingOrder = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:coordinator:retire-standing-order",
  tag: WS_METHODS.coordinatorRetireStandingOrder,
});

export const overseeThread = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:coordinator:oversee",
  tag: WS_METHODS.coordinatorOversee,
});

export const releaseThread = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:coordinator:release",
  tag: WS_METHODS.coordinatorRelease,
});

export const createCoordinator = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:coordinator:create",
  tag: WS_METHODS.coordinatorCreate,
});

export const updateCoordinator = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:coordinator:update",
  tag: WS_METHODS.coordinatorUpdate,
});

export const startCoordinatorFresh = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:coordinator:start-fresh",
  tag: WS_METHODS.coordinatorStartFresh,
});

export const switchCoordinator = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:coordinator:switch",
  tag: WS_METHODS.coordinatorSwitch,
});

export const removeCoordinator = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:coordinator:remove",
  tag: WS_METHODS.coordinatorRemove,
});
