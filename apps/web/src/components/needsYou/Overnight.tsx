import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { plural, part, useGT } from "gt-react";
import { ArrowRightIcon } from "lucide-react";
import { useState } from "react";

import { readableFailure } from "~/components/pullRequest/pullRequestDetail.logic";
import { Button, InlineButton } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { cn } from "~/lib/utils";
import { questionInboxEnvironment } from "~/state/questionInbox";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";

import { Receipt, ROW_CLASS, RowMeta } from "./InboxItem";
import type { InboxReadyItem } from "./useQuestionInbox";

/** A chat that finished while nobody was told. Only the chat knows what came of it. */
export function OvernightRow(props: { item: InboxReadyItem; projectTitle: string | null }) {
  const { item, projectTitle } = props;
  const gt = useGT();
  return (
    <Link
      to="/$environmentId/$threadId"
      params={buildThreadRouteParams(scopeThreadRef(item.environmentId, item.threadId))}
      className={cn(ROW_CLASS, "hover:bg-accent/50")}
    >
      <span className="min-w-0 flex-1 wrap-anywhere">
        <span className="line-clamp-2" dir={textDirection(item.threadTitle)}>
          {item.threadTitle}
        </span>
        {item.failed ? (
          <span className="block text-destructive-foreground text-xs leading-5">
            {gt`Stopped with an error`}
          </span>
        ) : null}
      </span>
      {projectTitle ? (
        <RowMeta>
          <span className="truncate" dir={textDirection(projectTitle)}>
            {projectTitle}
          </span>
        </RowMeta>
      ) : null}
      <ArrowRightIcon
        aria-hidden
        className="mt-0.5 size-4 shrink-0 text-muted-foreground rtl:rotate-180"
      />
    </Link>
  );
}

/** One machine's chats, because clearing them needs that machine's permission. */
export function Overnight(props: {
  environmentId: EnvironmentId;
  environmentName: string | null;
  items: ReadonlyArray<InboxReadyItem>;
  projectTitle: (item: InboxReadyItem) => string | null;
}) {
  const { environmentId, environmentName } = props;
  const gt = useGT();
  const canOperate = useAtomValue(questionInboxEnvironment.readyDone.permissionAtom(environmentId));
  const readyDone = useAtomCommand(questionInboxEnvironment.readyDone, { reportFailure: false });
  const readyUndoDone = useAtomCommand(questionInboxEnvironment.readyUndoDone, {
    reportFailure: false,
  });
  const [sending, setSending] = useState(false);
  const [cleared, setCleared] = useState<ReadonlyArray<ThreadId>>([]);
  const items = props.items.filter((item) => item.doneAt === null);

  /** Returns the threads it worked for. */
  const send = async (
    command: typeof readyDone | typeof readyUndoDone,
    threadIds: ReadonlyArray<ThreadId>,
    failure: string,
  ) => {
    setSending(true);
    const results = await Promise.all(
      threadIds.map(async (threadId) => ({
        threadId,
        result: await command({ environmentId, input: { threadId } }),
      })),
    );
    setSending(false);
    const failed = results.find(({ result }) => result._tag !== "Success")?.result;
    if (failed && failed._tag !== "Success") {
      toastManager.add({
        type: "error",
        title: failure,
        description: readableFailure(squashAtomCommandFailure(failed), "") || undefined,
      });
    }
    return results.filter(({ result }) => result._tag === "Success").map((sent) => sent.threadId);
  };
  const clear = async () => {
    const threadIds = items.map((item) => item.threadId);
    setCleared(await send(readyDone, threadIds, gt`Couldn't clear the list`));
  };
  const undo = async () => {
    const back = await send(readyUndoDone, cleared, gt`Couldn't put it back on the list`);
    setCleared((current) => current.filter((threadId) => !back.includes(threadId)));
  };

  if (items.length + cleared.length === 0) return null;
  const heading = gt`Chats that finished overnight`;
  return (
    <section className="pt-6 first-of-type:pt-2">
      <div className="flex h-8 items-center justify-between gap-2 text-muted-foreground text-xs pointer-coarse:-me-1.5">
        <h2 className="truncate">
          {environmentName ? `${heading} · ${environmentName}` : heading}
        </h2>
        {canOperate && items.length > 0 ? (
          <InlineButton
            tone="muted"
            touchTarget="padded"
            disabled={sending}
            onClick={() => void clear()}
          >
            {gt`Clear`}
          </InlineButton>
        ) : null}
      </div>
      <ul>
        {items.map((item) => (
          <li key={`${item.threadId}:${item.reportedAt}`}>
            <OvernightRow item={item} projectTitle={props.projectTitle(item)} />
          </li>
        ))}
      </ul>
      {cleared.length > 0 ? (
        <Receipt
          title={gt`${plural(
            { count: cleared.length },
            {
              one: part`${{ count: cleared.length }} chat`,
              other: part`${{ count: cleared.length }} chats`,
            },
          )}`}
          action={
            <Button
              size="sm-touch"
              variant="outline"
              disabled={sending}
              onClick={() => void undo()}
            >
              {gt`Undo`}
            </Button>
          }
        >
          {gt`Taken off the list`}
        </Receipt>
      ) : null}
    </section>
  );
}
