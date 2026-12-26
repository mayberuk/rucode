import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { useState } from "react";

import { useOpenLink } from "~/browser/useOpenLink";
import { readableFailure } from "~/components/pullRequest/pullRequestDetail.logic";
import { Button, InlineButton } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { useThreadActions } from "~/hooks/useThreadActions";
import { useThreadShell } from "~/state/entities";
import { questionInboxEnvironment } from "~/state/questionInbox";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";

import type { InboxReadyItem } from "./useQuestionInbox";

export function ReadyRow(props: {
  item: InboxReadyItem;
  environmentName: string | null;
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
    const input = { environmentId, input: { threadId } };
    const marked = report(await readyDone(input), gt`Couldn't mark it done`);
    setSending(false);
    if (!marked) return;
    const toastId = toastManager.add({
      type: "success",
      title: gt`Marked done`,
      actionProps: {
        children: gt`Undo`,
        onClick: () => {
          toastManager.close(toastId);
          void readyUndoDone(input).then((result) => report(result, gt`Couldn't undo Done`));
        },
      },
      data: { actionVariant: "outline" },
    });
  };

  const settled = item.settled && shell?.settledOverride !== "active";
  const link = item.link !== null && /^https?:\/\//i.test(item.link) ? item.link : null;

  return (
    <li className="space-y-1.5 py-4">
      <p className="whitespace-pre-wrap font-medium text-sm wrap-anywhere">
        {item.what ?? item.threadTitle}
      </p>
      {item.source === "night" ? (
        <p
          className={
            item.failed ? "text-destructive-foreground text-xs" : "text-muted-foreground text-xs"
          }
        >
          {item.failed ? gt`Failed overnight` : gt`Finished overnight`}
        </p>
      ) : null}
      {item.how ? <p className="whitespace-pre-wrap text-sm wrap-anywhere">{item.how}</p> : null}
      {link ? (
        <p className="text-xs">
          <InlineButton
            tone="muted"
            className="max-w-full wrap-anywhere [--inline-button-text-align:start] [--inline-button-white-space:normal]"
            onClick={() =>
              void openLink(link).catch(() =>
                toastManager.add({ type: "error", title: gt`Could not open the link` }),
              )
            }
          >
            {link}
          </InlineButton>
        </p>
      ) : null}
      {item.installedOn.map(({ item: name, place, version, checked }) => {
        const copy = version === null ? name : `${name} ${version}`;
        return (
          <p key={`${place}:${name}`} className="text-muted-foreground text-xs wrap-anywhere">
            {checked
              ? gt`Installed: ${{ copy }} on ${{ place }}`
              : gt`Says it's installed: ${{ copy }} on ${{ place }}`}
          </p>
        );
      })}
      {item.unreadPullRequests?.map((url) => (
        <p key={url} className="text-muted-foreground text-xs wrap-anywhere">
          {gt`Couldn't read the state of ${{ url }}`}
        </p>
      ))}
      {props.environmentName ? (
        <p className="text-muted-foreground text-xs">{props.environmentName}</p>
      ) : null}
      {settled ? (
        <p className="flex items-center gap-2 text-muted-foreground text-xs">
          <span>{gt({ context: "thread status" })`Settled`}</span>
          {canOperate ? (
            <InlineButton
              touchTarget="padded"
              onClick={() =>
                void unsettleThread(threadRef).then((result) =>
                  report(result, gt`Couldn't unsettle the thread`),
                )
              }
            >
              {gt`Undo`}
            </InlineButton>
          ) : null}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2 pt-0.5">
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(threadRef),
            })
          }
        >
          {gt`Open thread`}
        </Button>
        {canOperate && !props.older ? (
          <Button size="sm" variant="ghost" disabled={sending} onClick={() => void done()}>
            {gt`Done`}
          </Button>
        ) : null}
      </div>
    </li>
  );
}
