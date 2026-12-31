import { createQuestionInboxEnvironmentAtoms } from "@t3tools/client-runtime/state/question-inbox";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { readQuestionInboxes } from "../features/needsYou/needsYouRows.ts";
import { environmentCatalog } from "./environmentCatalog.ts";

export const questionInboxEnvironment = createQuestionInboxEnvironmentAtoms(connectionAtomRuntime);

/** Every enabled environment's list as one, for the screen and the two labels. */
export const questionInboxAtom = Atom.make((get) => {
  const entries = [...get(environmentCatalog.catalogValueAtom).entries];
  return readQuestionInboxes(
    entries
      .filter(([, entry]) => entry.enabled !== false)
      .map(([environmentId]) => ({
        environmentId,
        result: get(questionInboxEnvironment.stateAtomFamily({ environmentId, input: {} })),
      })),
  );
}).pipe(Atom.withLabel("nitro:question-inbox"));
