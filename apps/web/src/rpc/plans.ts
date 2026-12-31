import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { WS_METHODS } from "@t3tools/contracts/rpc";

import { connectionAtomRuntime } from "../connection/runtime";

export const planCheckStateAtomFamily = createEnvironmentRpcSubscriptionAtomFamily(
  connectionAtomRuntime,
  {
    label: "environment-data:plans:state",
    tag: WS_METHODS.plansSubscribe,
  },
);

export const startPlan = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:plans:start",
  tag: WS_METHODS.plansStart,
});

export const stopPlan = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:plans:stop",
  tag: WS_METHODS.plansStop,
});
