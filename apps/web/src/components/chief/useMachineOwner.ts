import type { EnvironmentId, SidebarProfile } from "@t3tools/contracts";

import { useAccountFleet } from "../../state/accounts";
import { machineOwner } from "./chiefSetup.logic";

export function useMachineOwner(environmentId: EnvironmentId, workspace: SidebarProfile | null) {
  const { fleet } = useAccountFleet();
  return machineOwner(
    workspace,
    fleet.machines.find((row) => row.environmentId === environmentId)?.machineScope,
  );
}
