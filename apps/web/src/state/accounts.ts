import {
  AccountFleetCommands,
  createAccountEnvironmentAtoms,
  updateAccountEverywhere,
} from "@t3tools/client-runtime/state/accounts";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";

export const accountEnvironment = createAccountEnvironmentAtoms(connectionAtomRuntime);

/** Fans an account edit out through this client's own commands, so it shares their queues. */
export function updateAccountOnMachines(
  registry: AtomRegistry.AtomRegistry,
  input: Parameters<typeof updateAccountEverywhere>[0],
) {
  return Effect.runPromise(
    updateAccountEverywhere(input).pipe(
      Effect.provideService(AccountFleetCommands, {
        update: accountEnvironment.update,
        renamePool: accountEnvironment.renamePool,
      }),
      Effect.provideService(AtomRegistry.AtomRegistry, registry),
    ),
  );
}
