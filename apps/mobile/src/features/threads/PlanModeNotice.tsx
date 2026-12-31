import { leavePlanMode } from "@t3tools/client-runtime/state/plan-mode";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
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
  const leave = () =>
    leavePlanMode({
      environmentId: props.environmentId,
      threadId: props.threadId,
      setInteractionMode,
      resolve: m,
      onError: (detail) => Dialog.alert(gt`Could not turn off Plan mode`, detail ?? gt`Try again.`),
    });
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
