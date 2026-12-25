import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentCacheStore } from "../platform/persistence.ts";
import { createEnvironmentRpcCommand } from "../state/runtime.ts";

/** @public */
export function createRunsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | EnvironmentCacheStore | R, E>,
) {
  return {
    sendRunMessage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:send-run-message",
      tag: WS_METHODS.pluginCardsSendRunMessage,
      concurrency: { mode: "parallel" },
    }),
    cancelRunMessage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:cancel-run-message",
      tag: WS_METHODS.pluginCardsCancelRunMessage,
      concurrency: { mode: "parallel" },
    }),
    retryRunMessage: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:retry-run-message",
      tag: WS_METHODS.pluginCardsRetryRunMessage,
      concurrency: { mode: "parallel" },
    }),
    closePair: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:close-pair",
      tag: WS_METHODS.pluginCardsClosePair,
      concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
    }),
    listRunSessions: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:plugin-cards:list-run-sessions",
      tag: WS_METHODS.pluginCardsListRunSessions,
    }),
  } as const;
}
