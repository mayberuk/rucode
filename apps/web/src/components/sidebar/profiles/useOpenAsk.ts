import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadAsk } from "@t3tools/client-runtime/state/sidebar-profiles/attention";
import { useNavigate } from "@tanstack/react-router";

import { useSidebarMobile } from "~/components/ui/sidebar";
import { openAssistantCitation } from "~/lib/assistantCitationNavigation";

/** The chat shows the words without their Markdown, and the shell can cut them short. */
const shownWords = (text: string) => text.replace(/[*`]/g, "").replace(/(?:\.\.\.|…)$/, "");

/** Opens a chat at the message that asks, or gives undefined for an ask no known message holds. */
export function useOpenAsk() {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  return (
    { environmentId, id: threadId }: Pick<EnvironmentThreadShell, "environmentId" | "id">,
    { messageId, text }: ThreadAsk,
    onCoordinatorRoute = false,
  ) => {
    if (messageId === undefined || text === null) return undefined;
    return () => {
      if (isMobile) setOpenMobile(false);
      const words = shownWords(text);
      openAssistantCitation(
        navigate,
        {
          version: 1,
          environmentId,
          threadId,
          messageId,
          text: words,
          start: 0,
          end: words.length,
          prefix: "",
          suffix: "",
        },
        null,
        onCoordinatorRoute,
      );
    };
  };
}
