import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { LaterWork } from "@t3tools/client-runtime/state/question-inbox-view";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { plural, part, useGT } from "gt-react";
import { ArrowRightIcon } from "lucide-react";

import { useAskWords } from "~/components/sidebar/profiles/AskLine";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";

import { ROW_CLASS } from "./InboxItem";
import type { WaitingChat } from "./useWaitingChats";

function TwoLines({ first, second }: { first: string; second: string }) {
  return (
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
  );
}

function ThreadLink(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  first: string;
  second: string;
}) {
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(scopeThreadRef(props.environmentId, props.threadId))}
      className={cn(ROW_CLASS, "hover:bg-accent/50")}
    >
      <TwoLines first={props.first} second={props.second} />
      <ArrowRightIcon
        aria-hidden
        className="mt-0.5 size-4 shrink-0 text-muted-foreground rtl:rotate-180"
      />
    </Link>
  );
}

/** Something only the thread's own chat can answer, so the row leads there. */
export function ChatRow({ chat }: { chat: WaitingChat }) {
  const { thread, ask } = chat;
  // A failure's own text is the program's error, which its chat explains better.
  const words = useAskWords(ask.kind === "failed" ? { ...ask, text: null } : ask);
  const asks = ask.text !== null && ask.kind !== "failed";
  const [first, second] = asks ? [words, thread.title] : [thread.title, words];
  return (
    <ThreadLink
      environmentId={thread.environmentId}
      threadId={thread.id}
      first={first}
      second={second}
    />
  );
}

export function LaterWorkRow(props: { work: LaterWork; projectTitle: string | null }) {
  const gt = useGT();
  const { count, environmentId, initiative, threads } = props.work;
  const second = initiative ?? props.projectTitle ?? gt`Other`;
  const first = gt`${plural(
    { count },
    {
      one: part`${{ count }} step, nothing to do yet`,
      other: part`${{ count }} steps, nothing to do yet`,
    },
  )}`;
  const [thread] = threads;
  return thread ? (
    <ThreadLink
      environmentId={environmentId}
      threadId={thread.threadId}
      first={first}
      second={second}
    />
  ) : (
    <div className={ROW_CLASS}>
      <TwoLines first={first} second={second} />
    </div>
  );
}
