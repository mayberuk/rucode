import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { mSource, msg, useMessages } from "gt-react";
import { ClipboardListIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { DEFAULT_INTERACTION_MODE } from "../../types";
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
  const leave = async () => {
    props.onError(null);
    const result = await setInteractionMode({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, interactionMode: DEFAULT_INTERACTION_MODE },
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      props.onError(thrownErrorMessage(error, m) ?? m(msg("Could not turn off Plan mode.")));
    }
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
