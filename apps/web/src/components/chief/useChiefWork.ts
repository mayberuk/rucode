import { chiefRow, underWay, type WorkspaceWork } from "@t3tools/client-runtime/state/chief/view";

import { useNowMinute } from "../../hooks/useNowMinute";

export function useChiefWork(
  workspaces: ReadonlyArray<WorkspaceWork>,
  row: Omit<Parameters<typeof chiefRow>[0], "underWay" | "now">,
) {
  const now = `${useNowMinute()}:00Z`;
  const moving = underWay({ workspaces, now });
  return {
    row: chiefRow({ ...row, underWay: moving, now }),
    underWay: moving,
  };
}
