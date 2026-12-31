import { leavePlanMode } from "@t3tools/client-runtime/state/plan-mode";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { mSource, msg, useMessages } from "gt-react";
import { ClipboardListIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

function LeavePlanModeButton(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly label: string;
  readonly onError: (error: string | null) => void;
}) {
  const m = useMessages();
  const setInteractionMode = useOrchestrationCommand(threadEnvironment.setInteractionMode, {
    reportFailure: false,
  });
  const leave = () => {
    props.onError(null);
    return leavePlanMode({
      environmentId: props.environmentId,
      threadId: props.threadId,
      setInteractionMode,
      resolve: m,
      onError: (detail) => props.onError(detail ?? m(msg("Could not turn off Plan mode."))),
    });
  };
  return (
    <Button
      size="xs"
      variant="ghost"
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => void leave()}
    >
      {props.label}
    </Button>
  );
}

/** Shown while the thread is in Plan mode, which sending keeps; the button is the way out. */
export function planModeBannerItem(
  input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly canOperate: boolean;
    readonly onError: (error: string | null) => void;
  },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  return {
    id: "plan-mode",
    variant: "info",
    icon: <ClipboardListIcon />,
    title: resolve(msg("Plan mode")),
    ...(input.canOperate
      ? {
          actions: (
            <LeavePlanModeButton
              environmentId={input.environmentId}
              threadId={input.threadId}
              label={resolve(msg("Turn off"))}
              onError={input.onError}
            />
          ),
        }
      : {}),
  };
}
