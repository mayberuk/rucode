import { createRunsEnvironmentAtoms } from "@t3tools/client-runtime/runs/state";
import { createPluginCardsEnvironmentAtoms } from "@t3tools/client-runtime/state/pluginCards";

import { connectionAtomRuntime } from "../../connection/runtime";

export const runsEnvironment = {
  ...createPluginCardsEnvironmentAtoms(connectionAtomRuntime),
  ...createRunsEnvironmentAtoms(connectionAtomRuntime),
};
