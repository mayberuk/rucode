import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { View } from "react-native";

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
  const setInteractionMode = useAtomCommand(
    threadEnvironment.setInteractionMode,
    "leave plan mode",
  );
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
                onPress: () =>
                  void setInteractionMode({
                    environmentId: props.environmentId,
                    input: { threadId: props.threadId, interactionMode: "default" },
                  }),
              },
            }
          : {})}
      />
    </View>
  );
}
