import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { Link } from "@tanstack/react-router";
import { ArrowRightIcon } from "lucide-react";

import { useAskWords } from "~/components/sidebar/profiles/AskLine";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";

import { ROW_CLASS } from "./InboxItem";
import type { WaitingChat } from "./useWaitingChats";

/** Something only the thread's own chat can answer, so the row leads there. */
export function ChatRow({ chat }: { chat: WaitingChat }) {
  const { thread, ask } = chat;
  // A failure's own text is the program's error, which its chat explains better.
  const words = useAskWords(ask.kind === "failed" ? { ...ask, text: null } : ask);
  const asks = ask.text !== null && ask.kind !== "failed";
  const [first, second] = asks ? [words, thread.title] : [thread.title, words];
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id))}
      className={cn(ROW_CLASS, "hover:bg-accent/50")}
    >
      <span className="min-w-0 flex-1 wrap-anywhere">
        <span className="line-clamp-2" dir={textDirection(first)}>
          {first}
        </span>
        <span
          dir={textDirection(second)}
          className="line-clamp-1 text-muted-foreground text-xs leading-5"
        >
          {second}
        </span>
      </span>
      <ArrowRightIcon
        aria-hidden
        className="mt-0.5 size-4 shrink-0 text-muted-foreground rtl:rotate-180"
      />
    </Link>
  );
}
