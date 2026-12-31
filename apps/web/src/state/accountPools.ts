import { createAccountPoolAtoms } from "@t3tools/client-runtime/state/accountPools";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { connectionAtomRuntime } from "../connection/runtime";
import { accountEnvironment } from "./accounts";
import { environmentPresentations } from "./presentation";

/** The account screens read this one instance; `createAccountPoolAtoms` keeps sync state. */
export const accountPools = createAccountPoolAtoms(
  connectionAtomRuntime,
  environmentPresentations.presentationsAtom,
  accountEnvironment.snapshot,
);

export function startAccountPoolSync(registry: AtomRegistry.AtomRegistry) {
  const fiber = Effect.runFork(Effect.scoped(accountPools.sync(registry)));
  const resume = () => {
    if (document.visibilityState === "visible") accountPools.refresh(registry);
  };
  document.addEventListener("visibilitychange", resume);
  return () => {
    document.removeEventListener("visibilitychange", resume);
    Effect.runFork(Fiber.interrupt(fiber));
  };
}
