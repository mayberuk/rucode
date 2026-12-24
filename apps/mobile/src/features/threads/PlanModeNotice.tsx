import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { Notice } from "../../components/ui/Notice";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

/** Shown while the thread is in Plan mode, which sending keeps; the button is the way out. */
export function PlanModeNotice(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly canOperate: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const setInteractionMode = useAtomCommand(threadEnvironment.setInteractionMode, {
    label: "leave plan mode",
    reportFailure: false,
  });
  const leave = async () => {
    const result = await setInteractionMode({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, interactionMode: "default" },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        gt`Could not turn off Plan mode`,
        errorDisplayMessage(error, m) ?? gt`Try again.`,
      );
    }
  };
  return (
    <View className="px-4 pb-3">
      <Notice
        message={gt`Plan mode`}
        icon="doc.text"
        floating
        {...(props.canOperate
          ? {
              action: {
                label: gt`Turn off`,
                onPress: () => void leave(),
              },
            }
          : {})}
      />
    </View>
  );
}
