import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { dismissibleQuestionsThrough } from "@t3tools/client-runtime/state/threads";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import * as Haptics from "expo-haptics";
import { getMessages, msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";

export async function dismissThreadQuestions(thread: EnvironmentThreadShell): Promise<void> {
  const m = await getMessages();
  const title = m(msg("Could not dismiss question"));
  if (!readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope)) {
    Dialog.alert(title, m(msg("This connection cannot change threads.")));
    return;
  }
  void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  const result = await runAtomCommand(
    appAtomRegistry,
    threadEnvironment.dismissQuestions,
    {
      environmentId: thread.environmentId,
      input: { threadId: thread.id, askedThrough: dismissibleQuestionsThrough(thread.source) },
    },
    { reportFailure: false },
  );
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    const error = squashAtomCommandFailure(result);
    Dialog.alert(title, errorDisplayMessage(error, m) ?? m(msg("Try again.")));
  }
}
