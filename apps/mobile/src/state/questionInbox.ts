import { createQuestionInboxEnvironmentAtoms } from "@t3tools/client-runtime/state/question-inbox";
import * as Atom from "effect/reactivity/Atom";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { readQuestionInboxes } from "../features/needs-you/needsYou.logic";

export const questionInboxEnvironment = createQuestionInboxEnvironmentAtoms(connectionAtomRuntime);

/** Every enabled environment's question list, read as one. */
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
}).pipe(Atom.withLabel("mobile-question-inbox"));
