import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentCacheStore } from "../platform/persistence.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

/** @public */
export function createPluginCardsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | EnvironmentCacheStore | R, E>,
) {
  return {
    liveStateAtomFamily: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:plugin-cards:live",
      tag: WS_METHODS.pluginCardsSubscribeLive,
    }),
    dropInitiative: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:drop-initiative",
      tag: WS_METHODS.pluginCardsDropInitiative,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    closeInitiative: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:close-initiative",
      tag: WS_METHODS.pluginCardsCloseInitiative,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    reopenInitiative: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:reopen-initiative",
      tag: WS_METHODS.pluginCardsReopenInitiative,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    moveBoardInitiative: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:move-board-initiative",
      tag: WS_METHODS.pluginCardsMoveBoardInitiative,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    refreshDispatchReadiness: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:refresh-dispatch-readiness",
      tag: WS_METHODS.pluginCardsRefreshDispatchReadiness,
    }),
  } as const;
}
