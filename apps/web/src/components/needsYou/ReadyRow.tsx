import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { parsePullRequestReference } from "@t3tools/client-runtime/pull-request-link-input";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useLocale } from "gt-react";
import { ExternalLinkIcon, MessageSquareIcon } from "lucide-react";
import { useState } from "react";

import { useOpenLink } from "~/browser/useOpenLink";
import { readableFailure } from "~/components/pullRequest/pullRequestDetail.logic";
import { Button, InlineButton } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useThreadActions } from "~/hooks/useThreadActions";
import { useThreadShell } from "~/state/entities";
import { useEnvironmentConnected } from "~/state/environments";
import { questionInboxEnvironment } from "~/state/questionInbox";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { buildThreadRouteParams } from "~/threadRoutes";

import { InboxItem, Receipt, RowMeta } from "./InboxItem";
import type { InboxReadyItem } from "./useQuestionInbox";

/** One line for each version, however many places have it. */
function installs(copies: InboxReadyItem["installedOn"]) {
  const lines = new Map<string, { copy: string; checked: boolean; places: Array<string> }>();
  for (const { checked, item, place, version } of copies) {
    const copy = version === null ? item : `${item} ${version}`;
    const key = `${checked}:${copy}`;
    const line = lines.get(key) ?? { copy, checked, places: [] };
    line.places.push(place);
    lines.set(key, line);
  }
  return [...lines.values()];
}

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
  const list = new Intl.ListFormat(useLocale(), { type: "conjunction" });
  const copies = installs(item.installedOn);
  const alike = new Set(copies.map(({ copy }) => copy)).size === 1;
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
  const offline = !useEnvironmentConnected(environmentId);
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
          <Button
            size="sm-touch"
            variant="outline"
            disabled={sending || offline}
            onClick={() => void undo()}
          >
            {gt`Undo`}
          </Button>
        }
      >
        {gt`You said it works`}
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
        {item.how ? (
          <p className="whitespace-pre-wrap text-sm wrap-anywhere" dir={textDirection(item.how)}>
            {item.how}
          </p>
        ) : null}
        {copies.length > 0 ? (
          <ul className="space-y-1 text-muted-foreground text-xs">
            {copies.map(({ copy, checked, places }) => {
              const where = list.format(places);
              return (
                <li key={`${checked}:${copy}`} className="wrap-anywhere">
                  {alike
                    ? checked
                      ? gt`Installed on ${{ where }}.`
                      : gt`It should be on ${{ where }}, but nobody has checked.`
                    : checked
                      ? gt`${{ copy }} is installed on ${{ where }}.`
                      : gt`${{ copy }} should be on ${{ where }}, but nobody has checked.`}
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
          ) : null}
          {canReport ? (
            <>
              <Button
                variant="secondary"
                className="max-sm:flex-1"
                disabled={sending || offline}
                // The next item opens where this one stood, so a double click would answer both.
                onClick={(event) => (event.detail > 1 ? undefined : void done())}
              >
                {gt`It works`}
              </Button>
              <Button
                variant="secondary"
                className="max-sm:flex-1"
                disabled={offline}
                onClick={sayWhatIsWrong}
              >
                {gt`It doesn't work`}
              </Button>
            </>
          ) : null}
        </div>
        {canReport ? (
          <p className="text-muted-foreground text-xs">
            {offline
              ? gt`You can answer once this machine is back online.`
              : gt`It stays here until you answer. “It works” takes it off the list, “It doesn't work” opens its chat.`}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-muted-foreground text-xs pointer-coarse:-mx-1.5 pointer-coarse:-my-2 pointer-coarse:gap-y-0">
          <InlineButton
            tone="muted"
            touchTarget="padded"
            className="min-w-0 shrink"
            onClick={openThread}
          >
            <MessageSquareIcon aria-hidden className="me-1 size-3.5 shrink-0" />
            <span className="truncate">{gt`Open chat “${{ name: item.threadTitle }}”`}</span>
          </InlineButton>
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
