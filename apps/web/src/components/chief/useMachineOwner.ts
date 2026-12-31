import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SidebarProfile } from "@t3tools/contracts/settings";

import { useAccountFleet } from "../../state/accounts";
import { machineOwner } from "./chiefSetup.logic";

export function useMachineOwner(environmentId: EnvironmentId, workspace: SidebarProfile | null) {
  const { fleet } = useAccountFleet();
  return machineOwner(
    workspace,
    fleet.machines.find((row) => row.environmentId === environmentId)?.machineScope,
  );
}
