import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { mSource, msg, useMessages } from "gt-react";
import { MessageSquarePlusIcon } from "lucide-react";
import { useState } from "react";

import type { MessageResolver } from "../../i18n/messages";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/** Closing hides the notice at once; it comes back if the server did not save that. */
export function useCloseLongChatNotice(
  onError: (threadId: ThreadId, error: string | null) => void,
) {
  const m = useMessages();
  const save = useOrchestrationCommand(threadEnvironment.closeLongChatNotice, {
    reportFailure: false,
  });
  const [closed, setClosed] = useState<ReadonlySet<ThreadId>>(() => new Set());
  const close = async (environmentId: EnvironmentId, threadId: ThreadId) => {
    setClosed((ids) => new Set(ids).add(threadId));
    onError(threadId, null);
    const result = await save({ environmentId, input: { threadId } });
    if (result._tag !== "Failure") return;
    setClosed((ids) => new Set([...ids].filter((id) => id !== threadId)));
    if (isAtomCommandInterrupted(result)) return;
    onError(
      threadId,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        m(msg("Could not close this notice.")),
    );
  };
  return { closed, close };
}

export function longChatBannerItem(
  input: {
    readonly sending: boolean;
    readonly onContinue: () => void;
    readonly onClose: () => void;
  },
  resolve: MessageResolver = mSource,
): ComposerBannerStackItem {
  return {
    id: "long-chat",
    variant: "info",
    icon: <MessageSquarePlusIcon />,
    title: resolve(msg("This long chat costs more per message")),
    description: resolve(msg("A fresh one starts from a summary.")),
    actions: (
      <Button
        size="xs"
        variant="secondary"
        disabled={input.sending}
        onPointerDown={(event) => event.preventDefault()}
        onClick={input.onContinue}
      >
        {resolve(msg("Continue in a fresh chat"))}
      </Button>
    ),
    dismissLabel: resolve(msg("Close")),
    onDismiss: input.onClose,
  };
}
