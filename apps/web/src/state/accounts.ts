import {
  AccountFleetCommands,
  createAccountEnvironmentAtoms,
  updateAccountEverywhere,
} from "@t3tools/client-runtime/state/accounts";
import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts";
import { mergeAccountFleet } from "@t3tools/shared/accountRegistry";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";

import {
  fleetLoad,
  type MachineSnapshotResult,
} from "../components/settings/accountsSettings.logic";
import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironments } from "./environments";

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

const idsOf = (key: string) =>
  key === "" ? [] : key.split("\n").map((id) => EnvironmentId.make(id));

const fleetSnapshotsAtom = Atom.family((key: string) =>
  Atom.make((get): ReadonlyArray<MachineSnapshotResult> =>
    idsOf(key).map((environmentId) => ({
      environmentId,
      result: get(accountEnvironment.snapshot(environmentId)),
    })),
  ),
);

// Every account mutation needs the same providers:manage scope, so one command speaks for all.
const manageableAtom = Atom.family((key: string) =>
  Atom.make(
    (get): ReadonlySet<EnvironmentId> =>
      new Set(
        idsOf(key).filter((environmentId) =>
          get(accountEnvironment.update.permissionAtom(environmentId)),
        ),
      ),
  ),
);

export function useAccountFleet() {
  const { environments } = useEnvironments();
  const enabled = environments.filter((environment) => environment.entry.enabled);
  const connected = enabled.filter((environment) => environment.connection.phase === "connected");
  const key = connected.map((environment) => environment.environmentId).join("\n");
  const results = useAtomValue(fleetSnapshotsAtom(key));
  const manageable = useAtomValue(manageableAtom(key));
  const load = fleetLoad(results);
  const fleet = mergeAccountFleet(load.snapshots);
  const labelOf = (environmentId: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === environmentId)?.label ??
    environmentId;
  return { enabled, connected, results, load, fleet, manageable, labelOf };
}
