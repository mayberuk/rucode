import { createContext, use } from "react";

const CoordinatorReadOnlyContext = createContext(false);

/** True when this client may look at the coordinator but not change anything. */
export const CoordinatorReadOnlyProvider = CoordinatorReadOnlyContext.Provider;

export function useCoordinatorReadOnly(): boolean {
  return use(CoordinatorReadOnlyContext);
}
