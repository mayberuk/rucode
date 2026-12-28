import { underWay, type WorkspaceWork } from "@t3tools/client-runtime/state/chief/view";

import { useNowMinute } from "../../hooks/useNowMinute";

export function useChiefWork(workspaces: ReadonlyArray<WorkspaceWork>) {
  return underWay({ workspaces, now: `${useNowMinute()}:00Z` });
}
