import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { parsePullRequestReference } from "@t3tools/client-runtime/pull-request-link-input";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { ExternalLinkIcon, MessageSquareIcon } from "lucide-react";
import { useState } from "react";

import { useOpenLink } from "~/browser/useOpenLink";
import { readableFailure } from "~/components/pullRequest/pullRequestDetail.logic";
import { Button, InlineButton } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useThreadActions } from "~/hooks/useThreadActions";
import { useThreadShell } from "~/state/entities";
import { questionInboxEnvironment } from "~/state/questionInbox";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";

import { InboxItem, Receipt, RowMeta } from "./InboxItem";
import type { InboxReadyItem } from "./useQuestionInbox";

export function ReadyRow(props: {
  item: InboxReadyItem;
  projectTitle: string | null;
  environmentName: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Runs once the server has taken it off the list. */
  onDone?: () => void;
  older?: boolean;
}) {
  const { item } = props;
  const { environmentId, threadId } = item;
  const gt = useGT();
  const navigate = useNavigate();
  const openLink = useOpenLink(null);
  const threadRef = scopeThreadRef(environmentId, threadId);
  const shell = useThreadShell(threadRef);
  const { unsettleThread } = useThreadActions();
  const canOperate = useAtomValue(questionInboxEnvironment.readyDone.permissionAtom(environmentId));
  const readyDone = useAtomCommand(questionInboxEnvironment.readyDone, { reportFailure: false });
  const readyUndoDone = useAtomCommand(questionInboxEnvironment.readyUndoDone, {
    reportFailure: false,
  });
  const [sending, setSending] = useState(false);

  const report = (result: AtomCommandResult<unknown, unknown>, title: string) => {
    if (result._tag === "Success") return true;
    toastManager.add({
      type: "error",
      title,
      description: readableFailure(squashAtomCommandFailure(result), "") || undefined,
    });
    return false;
  };

  const done = async () => {
    setSending(true);
    const result = await readyDone({ environmentId, input: { threadId } });
    const marked = report(result, gt`Couldn't take it off the list`);
    setSending(false);
    if (!marked) return;
    props.onDone?.();
  };
  const undo = async () => {
    setSending(true);
    const result = await readyUndoDone({ environmentId, input: { threadId } });
    report(result, gt`Couldn't put it back on the list`);
    setSending(false);
  };

  const title = item.what ?? item.threadTitle;
  const openThread = () =>
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  const sayWhatIsWrong = () => {
    const drafts = useComposerDraftStore.getState();
    if (!drafts.getComposerDraft(threadRef)?.prompt.trim()) {
      drafts.setPrompt(threadRef, gt`I tried “${{ title }}” and it doesn't work: `);
    }
    openThread();
  };

  const isNight = item.source === "night";
  const settled = item.settled && shell?.settledOverride !== "active";
  const link = item.link !== null && /^https?:\/\//i.test(item.link) ? item.link : null;
  // A pull request shows the code, which is no way to try the work.
  const page = link !== null && parsePullRequestReference(link) === null ? link : null;
  const openIt = (url: string) =>
    void openLink(url).catch(() =>
      toastManager.add({ type: "error", title: gt`Could not open the link` }),
    );
  const canReport = canOperate && !props.older;

  if (item.doneAt !== null && !props.older) {
    return (
      <Receipt
        title={title}
        action={
          <Button size="sm-touch" variant="outline" disabled={sending} onClick={() => void undo()}>
            {gt`Undo`}
          </Button>
        }
      >
        {isNight ? gt`Taken off the list` : gt`You said it works`}
      </Receipt>
    );
  }

  return (
    <InboxItem
      title={title}
      open={props.open}
      onOpenChange={props.onOpenChange}
      meta={
        props.projectTitle ? (
          <RowMeta>
            <span className="truncate" dir={textDirection(props.projectTitle)}>
              {props.projectTitle}
            </span>
          </RowMeta>
        ) : null
      }
    >
      <div className="flex flex-col gap-4 px-3 pt-1 pb-3">
        {isNight ? (
          <p
            className={
              item.failed ? "text-destructive-foreground text-sm" : "text-muted-foreground text-sm"
            }
          >
            {item.failed
              ? gt`This stopped with an error overnight.`
              : gt`This finished overnight. Its chat says what changed.`}
          </p>
        ) : null}
        {item.how ? (
          <p className="whitespace-pre-wrap text-sm wrap-anywhere" dir={textDirection(item.how)}>
            {item.how}
          </p>
        ) : null}
        {item.installedOn.length > 0 ? (
          <ul className="space-y-1 text-muted-foreground text-xs">
            {item.installedOn.map(({ item: name, place, version, checked }) => {
              const copy = version === null ? name : `${name} ${version}`;
              return (
                <li key={`${place}:${name}`} className="wrap-anywhere">
                  {checked
                    ? gt`${{ copy }} is installed on ${{ place }}.`
                    : gt`${{ copy }} should already be on ${{ place }}. Nobody has checked.`}
                </li>
              );
            })}
          </ul>
        ) : null}
        {item.unreadPullRequests?.map((url) => (
          <p key={url} className="text-muted-foreground text-xs wrap-anywhere">
            {gt`Couldn't check whether ${{ url }} is merged`}
          </p>
        ))}
        <div className="flex flex-wrap items-center gap-2">
          {page !== null ? (
            <Button className="max-sm:w-full" onClick={() => openIt(page)}>
              <ExternalLinkIcon aria-hidden />
              {gt`Open the page`}
            </Button>
          ) : isNight ? (
            <Button onClick={openThread}>{gt`Open chat`}</Button>
          ) : null}
          {!canReport ? null : isNight ? (
            <Button variant="secondary" disabled={sending} onClick={() => void done()}>
              {gt`Done`}
            </Button>
          ) : (
            <>
              <Button
                variant="secondary"
                className="max-sm:flex-1"
                disabled={sending}
                // The next item opens where this one stood, so a double click would answer both.
                onClick={(event) => (event.detail > 1 ? undefined : void done())}
              >
                {gt`It works`}
              </Button>
              <Button variant="secondary" className="max-sm:flex-1" onClick={sayWhatIsWrong}>
                {gt`It doesn't work`}
              </Button>
            </>
          )}
        </div>
        {canReport && !isNight ? (
          <p className="text-muted-foreground text-xs">
            {gt`It stays here until you answer. “It works” takes it off the list, “It doesn't work” opens its chat.`}
          </p>
        ) : null}
        {canReport && isNight ? (
          <p className="text-muted-foreground text-xs">{gt`“Done” takes it off the list.`}</p>
        ) : null}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-muted-foreground text-xs pointer-coarse:-mx-1.5 pointer-coarse:gap-y-0 empty:hidden">
          {isNight ? null : (
            <InlineButton tone="muted" touchTarget="padded" onClick={openThread}>
              <MessageSquareIcon aria-hidden className="me-1 size-3.5" />
              <span className="truncate">{gt`Open chat: ${{ name: item.threadTitle }}`}</span>
            </InlineButton>
          )}
          {link !== null && page === null ? (
            <InlineButton tone="muted" touchTarget="padded" onClick={() => openIt(link)}>
              <ExternalLinkIcon aria-hidden className="me-1 size-3.5" />
              {gt`See the code change`}
            </InlineButton>
          ) : null}
          {props.environmentName ? <span>{props.environmentName}</span> : null}
          {settled ? (
            <span className="flex items-center gap-2">
              {gt`This thread is settled.`}
              {canOperate ? (
                <InlineButton
                  touchTarget="padded"
                  onClick={() =>
                    void unsettleThread(threadRef).then((result) =>
                      report(result, gt`Couldn't unsettle the thread`),
                    )
                  }
                >
                  {gt`Unsettle`}
                </InlineButton>
              ) : null}
            </span>
          ) : null}
        </div>
      </div>
    </InboxItem>
  );
}
