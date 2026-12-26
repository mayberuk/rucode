import { createQuestionInboxEnvironmentAtoms } from "@t3tools/client-runtime/state/question-inbox";

import { connectionAtomRuntime } from "../connection/runtime";

export const questionInboxEnvironment = createQuestionInboxEnvironmentAtoms(connectionAtomRuntime);
