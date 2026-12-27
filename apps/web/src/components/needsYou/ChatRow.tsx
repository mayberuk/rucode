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

function TwoLines({ first, second, more }: { first: string; second: string; more?: string }) {
  return (
    <span className="min-w-0 flex-1 wrap-anywhere">
      <span className="line-clamp-8" dir={textDirection(first)}>
        {first}
      </span>
      <span className="flex gap-1 text-muted-foreground text-xs leading-5">
        <span dir={textDirection(second)} className="line-clamp-1">
          {second}
        </span>
        {more ? <span className="shrink-0">· {more}</span> : null}
      </span>
    </span>
  );
}

function LinkLines(props: { first: string; second: string; more?: string }) {
  return (
    <>
      <TwoLines {...props} />
      <ArrowRightIcon
        aria-hidden
        className="mt-0.5 size-4 shrink-0 text-muted-foreground rtl:rotate-180"
      />
    </>
  );
}

function ThreadLink(props: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  first: string;
  second: string;
  more?: string;
}) {
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(scopeThreadRef(props.environmentId, props.threadId))}
      className={cn(ROW_CLASS, "hover:bg-accent/50")}
    >
      <LinkLines
        first={props.first}
        second={props.second}
        {...(props.more ? { more: props.more } : {})}
      />
    </Link>
  );
}

/** Something only the thread's own chat can answer, so the row leads there. */
export function ChatRow({ chat }: { chat: WaitingChat }) {
  const gt = useGT();
  const { thread, ask } = chat;
  const count = ask.kind === "question" ? ask.more : 0;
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
      {...(count > 0
        ? {
            more: gt`${plural({ count }, { one: part`${{ count }} more question`, other: part`${{ count }} more questions` })}`,
          }
        : {})}
    />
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
      <ThreadLink
        environmentId={environmentId}
        threadId={thread.threadId}
        first={first}
        second={second}
      />
    );
  }
  return initiativeSlug ? (
    <Link
      to="/board"
      search={{ environmentId, slug: initiativeSlug }}
      className={cn(ROW_CLASS, "hover:bg-accent/50")}
    >
      <LinkLines first={first} second={second} />
    </Link>
  ) : (
    <div className={ROW_CLASS}>
      <TwoLines first={first} second={second} />
    </div>
  );
}
