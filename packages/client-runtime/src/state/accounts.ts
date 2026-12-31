import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type { EnvironmentUnaryRpcTag } from "../rpc/client.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

type AccountCommandTag = Extract<EnvironmentUnaryRpcTag, `accounts.${string}`>;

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
