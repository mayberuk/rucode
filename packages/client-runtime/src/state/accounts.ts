import {
  WS_METHODS,
  type AccountKey,
  type AccountPoolKey,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { AtomRegistry, type Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentRpcInput, EnvironmentUnaryRpcTag } from "../rpc/client.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

type AccountCommandTag = Extract<EnvironmentUnaryRpcTag, `accounts.${string}`>;

export type AccountUpdatePatch = Omit<
  EnvironmentRpcInput<typeof WS_METHODS.accountsUpdate>,
  "accountKey"
>;

export function createAccountEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const subscription = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:accounts:snapshot",
    tag: WS_METHODS.accountsSubscribe,
  });
  const scheduler = createAtomCommandScheduler();
  const command = <Tag extends AccountCommandTag>(tag: Tag) =>
    createEnvironmentRpcCommand(runtime, {
      label: `environment-data:${tag}`,
      tag,
      scheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    });

  return {
    snapshot: (environmentId: EnvironmentId) => subscription({ environmentId, input: {} }),
    prepareSignIn: command(WS_METHODS.accountsPrepareSignIn),
    readBack: command(WS_METHODS.accountsReadBack),
    confirm: command(WS_METHODS.accountsConfirm),
    discardSignIn: command(WS_METHODS.accountsDiscardSignIn),
    update: command(WS_METHODS.accountsUpdate),
    renamePool: command(WS_METHODS.accountsRenamePool),
    setMachineScope: command(WS_METHODS.accountsSetMachineScope),
    resolveMismatch: command(WS_METHODS.accountsResolveMismatch),
    signOut: command(WS_METHODS.accountsSignOut),
    recheck: command(WS_METHODS.accountsRecheck),
  };
}

/** Use the client's bound commands so fleet writes share its permissions and mutation queues. */
export class AccountFleetCommands extends Context.Service<
  AccountFleetCommands,
  Pick<ReturnType<typeof createAccountEnvironmentAtoms<never, Error>>, "update" | "renamePool">
>()("@t3tools/client-runtime/state/accounts/AccountFleetCommands") {}

function runOnEnvironments<A, E>(
  environmentIds: ReadonlyArray<EnvironmentId>,
  run: (environmentId: EnvironmentId) => Effect.Effect<A, E>,
): Effect.Effect<{ failed: ReadonlyArray<EnvironmentId> }> {
  return Effect.forEach(
    new Set(environmentIds),
    (environmentId) =>
      run(environmentId).pipe(
        Effect.matchCause({
          onFailure: () => environmentId,
          onSuccess: () => null,
        }),
      ),
    { concurrency: "unbounded" },
  ).pipe(Effect.map((results) => ({ failed: results.filter((result) => result !== null) })));
}

export const updateAccountEverywhere = Effect.fn("updateAccountEverywhere")(function* ({
  accountKey,
  patch,
  environmentIds,
}: {
  readonly accountKey: AccountKey;
  readonly patch: AccountUpdatePatch;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
}) {
  const commands = yield* AccountFleetCommands;
  const registry = yield* AtomRegistry.AtomRegistry;
  const input = { ...patch, accountKey };
  return yield* runOnEnvironments(environmentIds, (environmentId) =>
    commands.update.run(registry, { environmentId, input }),
  );
});

export const renamePoolEverywhere = Effect.fn("renamePoolEverywhere")(function* ({
  poolKey,
  name,
  environmentIds,
}: {
  readonly poolKey: AccountPoolKey;
  readonly name: string | null;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
}) {
  const commands = yield* AccountFleetCommands;
  const registry = yield* AtomRegistry.AtomRegistry;
  const input = { poolKey, name };
  return yield* runOnEnvironments(environmentIds, (environmentId) =>
    commands.renamePool.run(registry, { environmentId, input }),
  );
});
