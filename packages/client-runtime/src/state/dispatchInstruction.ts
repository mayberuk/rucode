import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createDispatchInstructionEnvironmentAtoms<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
) {
  return {
    preview: createEnvironmentRpcCommand(runtime, {
      label: "dispatch-instruction:preview",
      tag: WS_METHODS.dispatchInstructionPreview,
    }),
    // A retry of one confirmation shares its call; a slug can have several instructions in flight.
    give: createEnvironmentRpcCommand(runtime, {
      label: "dispatch-instruction:give",
      tag: WS_METHODS.dispatchInstructionGive,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) => `${environmentId}:${input.requestId}`,
      },
    }),
    instructions: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:dispatch-instruction:list",
      tag: WS_METHODS.dispatchInstructionSubscribe,
    }),
  } as const;
}
