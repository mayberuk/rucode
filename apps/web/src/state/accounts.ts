import { createAccountEnvironmentAtoms } from "@t3tools/client-runtime/state/accounts";
import { useAtomValue } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { mergeAccountFleet } from "@t3tools/shared/accountRegistry";
import * as Atom from "effect/reactivity/Atom";

import {
  fleetLoad,
  type MachineSnapshotResult,
} from "../components/settings/accountsSettings.logic";
import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironments } from "./environments";

export const accountEnvironment = createAccountEnvironmentAtoms(connectionAtomRuntime);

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
