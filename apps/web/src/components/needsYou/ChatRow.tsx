import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { LaterWork } from "@t3tools/client-runtime/state/question-inbox-view";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { plural, part, useGT } from "gt-react";
import { ArrowRightIcon } from "lucide-react";
import type { ReactNode } from "react";

import { withoutCodeMarks } from "~/components/chat/confirmBlock/confirmBlock.logic";
import { useAskWords } from "~/components/sidebar/profiles/AskLine";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";

import { ROW_CLASS, RowMeta } from "./InboxItem";
import type { WaitingChat } from "./useWaitingChats";

const LINK_CLASS = cn(ROW_CLASS, "hover:bg-accent/50");

function Lines(props: { first: string; second: string | null; meta?: ReactNode; link?: boolean }) {
  const { first, second } = props;
  return (
    <>
      <span className="min-w-0 flex-1 wrap-anywhere">
        <span className="line-clamp-2" dir={textDirection(first)}>
          {first}
        </span>
        {second === null ? null : (
          <span
            className="line-clamp-4 text-muted-foreground text-xs leading-5"
            dir={textDirection(second)}
          >
            {second}
          </span>
        )}
      </span>
      {props.meta}
      {props.link === false ? null : (
        <ArrowRightIcon
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-muted-foreground rtl:rotate-180"
        />
      )}
    </>
  );
}

const threadLink = (environmentId: EnvironmentId, threadId: ThreadId) => ({
  to: "/$environmentId/$threadId" as const,
  params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
});

function useWaitingWords({ thread, ask, unlistedAsk, listedCount: count }: WaitingChat): string {
  const gt = useGT();
  // A failure's own text is the program's error, which its chat explains better.
  const words = useAskWords(ask.kind === "failed" ? { ...ask, text: null } : (unlistedAsk ?? ask));
  const plainWords = ask.kind === "question" ? withoutCodeMarks(words) : words;
  if (unlistedAsk === null) {
    return gt`${plural(
      { count },
      { one: "Its question is in the list above", other: "Its questions are in the list above" },
    )}`;
  }
  // The chat can ask a listed question again in other words, which nothing here can tell apart.
  if (count > 0 && ask.kind === "question" && unlistedAsk.text !== null) {
    return gt`Its question is in the list above. In the chat it asks: “${{ question: plainWords }}”`;
  }
  if (ask.kind === "request") {
    return gt`${plural(
      { count: thread.pendingGuestMessageCount ?? 1 },
      {
        one: part`${{ count: thread.pendingGuestMessageCount ?? 1 }} guest message waiting`,
        other: part`${{ count: thread.pendingGuestMessageCount ?? 1 }} guest messages waiting`,
      },
    )}`;
  }
  if (ask.kind === "action" && ask.text === null) return gt`A step only you can do`;
  return plainWords;
}

/** A chat that waits for the person, who answers it there. */
export function ChatRow(props: { chat: WaitingChat; projectTitle: string | null }) {
  const { thread } = props.chat;
  const words = useWaitingWords(props.chat);
  return (
    <Link {...threadLink(thread.environmentId, thread.id)} className={LINK_CLASS}>
      <Lines
        first={thread.title}
        second={words}
        meta={
          props.projectTitle ? (
            <RowMeta>
              <span className="truncate" dir={textDirection(props.projectTitle)}>
                {props.projectTitle}
              </span>
            </RowMeta>
          ) : null
        }
      />
    </Link>
  );
}

/** The work first: what its steps are is for its chat, or its board, to say. */
export function LaterWorkRow(props: { work: LaterWork; projectTitle: string | null }) {
  const gt = useGT();
  const { count, environmentId, initiative, initiativeSlug, threads } = props.work;
  const [thread] = threads;
  const first = initiative || thread?.title || props.projectTitle || gt`Other`;
  const second = gt`${plural(
    { count },
    {
      one: part`${{ count }} step will need you later`,
      other: part`${{ count }} steps will need you later`,
    },
  )}`;
  if (thread) {
    return (
      <Link {...threadLink(environmentId, thread.threadId)} className={LINK_CLASS}>
        <Lines first={first} second={second} />
      </Link>
    );
  }
  return initiativeSlug ? (
    <Link to="/board" search={{ environmentId, slug: initiativeSlug }} className={LINK_CLASS}>
      <Lines first={first} second={second} />
    </Link>
  ) : (
    <div className={ROW_CLASS}>
      <Lines first={first} second={second} link={false} />
    </div>
  );
}
