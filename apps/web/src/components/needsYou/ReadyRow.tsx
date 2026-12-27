import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { ExternalLinkIcon, MessageSquareIcon } from "lucide-react";
import { useState } from "react";

import { useOpenLink } from "~/browser/useOpenLink";
import { readableFailure } from "~/components/pullRequest/pullRequestDetail.logic";
import { Button, InlineButton } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useThreadActions } from "~/hooks/useThreadActions";
import { useThreadShell } from "~/state/entities";
import { questionInboxEnvironment } from "~/state/questionInbox";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";
import { formatElapsedDurationLabel } from "~/timestampFormat";

import { InboxItem, RowMeta } from "./InboxItem";
import type { InboxReadyItem } from "./useQuestionInbox";

export function ReadyRow(props: {
  item: InboxReadyItem;
  projectTitle: string | null;
  environmentName: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  older?: boolean;
}) {
  const { item } = props;
  const { environmentId, threadId } = item;
  const gt = useGT();
  const m = useMessages();
  const now = Date.parse(`${useNowMinute()}:00Z`);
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
    const input = { environmentId, input: { threadId } };
    const marked = report(await readyDone(input), gt`Couldn't take it off the list`);
    setSending(false);
    if (!marked) return;
    const toastId = toastManager.add({
      type: "success",
      title: gt`Taken off the list`,
      actionProps: {
        children: gt`Undo`,
        onClick: () => {
          toastManager.close(toastId);
          void readyUndoDone(input).then((result) =>
            report(result, gt`Couldn't put it back on the list`),
          );
        },
      },
      data: { actionVariant: "outline" },
    });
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
  const canReport = canOperate && !props.older;

  return (
    <InboxItem
      title={title}
      open={props.open}
      onOpenChange={props.onOpenChange}
      meta={
        <RowMeta>
          {props.projectTitle ? (
            <>
              <span className="truncate" dir={textDirection(props.projectTitle)}>
                {props.projectTitle}
              </span>
              <span aria-hidden>·</span>
            </>
          ) : null}
          <span className="shrink-0">{formatElapsedDurationLabel(item.reportedAt, now, m)}</span>
        </RowMeta>
      }
    >
      <div className="space-y-4 px-3 pt-1 pb-3">
        {isNight ? (
          <p
            className={
              item.failed ? "text-destructive-foreground text-sm" : "text-muted-foreground text-sm"
            }
          >
            {item.failed
              ? gt`This stopped with an error overnight.`
              : gt`This finished overnight. Its thread says what changed.`}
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
                    ? gt`Installed on ${{ place }}: ${{ copy }}`
                    : gt`Should be on ${{ place }}: ${{ copy }}. Nothing has checked this.`}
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
          {link ? (
            <Button
              onClick={() =>
                void openLink(link).catch(() =>
                  toastManager.add({ type: "error", title: gt`Could not open the link` }),
                )
              }
            >
              <ExternalLinkIcon aria-hidden />
              {gt`Try it`}
            </Button>
          ) : isNight ? (
            <Button onClick={openThread}>{gt`Open thread`}</Button>
          ) : null}
          {!canReport ? null : isNight ? (
            <Button variant="outline" disabled={sending} onClick={() => void done()}>
              {gt`Done`}
            </Button>
          ) : (
            <>
              <Button
                variant={link ? "outline" : "default"}
                disabled={sending}
                onClick={() => void done()}
              >
                {gt`It works`}
              </Button>
              <Button variant="outline" onClick={sayWhatIsWrong}>
                {gt`It doesn't work`}
              </Button>
            </>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-muted-foreground text-xs pointer-coarse:-mx-1.5 pointer-coarse:gap-y-0">
          {isNight ? null : (
            <InlineButton tone="muted" touchTarget="padded" onClick={openThread}>
              <MessageSquareIcon aria-hidden className="me-1 size-3.5" />
              <span className="truncate" dir={textDirection(item.threadTitle)}>
                {item.threadTitle}
              </span>
            </InlineButton>
          )}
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
