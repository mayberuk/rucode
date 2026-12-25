import { createDispatchInstructionEnvironmentAtoms } from "@t3tools/client-runtime/state/dispatch-instruction";

import { connectionAtomRuntime } from "~/connection/runtime";

export const dispatchInstructionAtoms =
  createDispatchInstructionEnvironmentAtoms(connectionAtomRuntime);
