import { useAtomValue } from "@effect/atom-react";
import { atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, MessageId } from "@t3tools/contracts/baseSchemas";
import type { ChiefChangeCopyInput, ChiefCopy, ChiefSnapshot } from "@t3tools/contracts/chief";
import type { MessageCopiedFrom } from "@t3tools/contracts/composerContext";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react";
import { ConciergeBellIcon } from "lucide-react";
import { useState } from "react";

import ChatMarkdown from "~/components/ChatMarkdown";
import { Button } from "~/components/ui/button";
import { changeChiefCopy, chiefSnapshotAtomFamily } from "~/rpc/chief";
import { useEnvironmentLabel } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";

import { Chevron, Disclosure, type MailReader, SenderMark, useTime } from "./MailLines";

const Bell = () => (
  <ConciergeBellIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
);

const copyOf =
  (messageId: MessageId) =>
  (result: AsyncResult.AsyncResult<ChiefSnapshot, unknown>): ChiefCopy | null =>
    Option.getOrNull(AsyncResult.value(result))?.copies?.find(
      (copy) => copy.messageId === messageId,
    ) ?? null;

/** Under a message that tagged Chief: where the copy has got to, until Chief's answer is here. */
export function ChiefCopyLine({
  messageId,
  environmentId,
  canOperate,
  onOpenThread,
}: {
  messageId: MessageId;
  /** The server of the chat the message was typed in. */
  environmentId: EnvironmentId;
  canOperate: boolean;
  onOpenThread: NonNullable<MailReader["onOpenThread"]>;
}) {
  const gt = useGT();
  const m = useMessages();
  const copy = useAtomValue(
    chiefSnapshotAtomFamily({ environmentId, input: {} }),
    copyOf(messageId),
  );
  const computer = useEnvironmentLabel(copy?.chief.environmentId ?? null) ?? gt`Its computer`;
  const change = useAtomCommand(changeChiefCopy, { reportFailure: false });
  const [press, setPress] = useState<{ busy: boolean; failure: string | null }>({
    busy: false,
    failure: null,
  });
  if (copy === null) return null;

  const act = async (input: Omit<ChiefChangeCopyInput, "messageId">) => {
    setPress({ busy: true, failure: null });
    const outcome = await change({ environmentId, input: { messageId, ...input } });
    setPress({
      busy: false,
      failure: outcome._tag === "Failure" ? atomCommandFailureMessage(outcome, m) : null,
    });
  };
  const button = (label: string, onClick: () => void) => (
    <Button size="xs" variant="outline" disabled={press.busy} onClick={onClick}>
      {label}
    </Button>
  );
  const changes = (label: string, input: Omit<ChiefChangeCopyInput, "messageId">) =>
    canOperate ? button(label, () => void act(input)) : null;
  const open = () =>
    button(gt({ context: "verb, opens a chat" })`Open`, () =>
      onOpenThread(copy.chief.threadId, copy.chief.environmentId),
    );
  const tryAgain = () => changes(gt`Try again`, { action: "send" });

  const line = (() => {
    switch (copy.state) {
      case "preparing":
      case "queued":
        return {
          title: gt`Chief`,
          detail: gt`Next in line`,
          action: changes(gt`Don't send`, { action: "stop" }),
        };
      case "working":
        return { title: gt`Chief`, detail: gt`Working…`, action: open() };
      case "answered":
        return null;
      case "unanswered":
        return { title: gt`Chief didn't answer`, action: open() };
      case "stopped":
        return { title: gt`Not sent to Chief`, muted: true };
      case "off":
        return {
          title: gt`Not sent to Chief`,
          detail: gt`Chief is off`,
          action: changes(gt`Turn on and send`, { action: "send", turnOn: true }),
        };
      case "offline":
        return {
          title: gt`Not sent to Chief`,
          detail: gt`${{ environment: computer }} is offline`,
          action: tryAgain(),
        };
      case "outdated":
        return {
          title: gt`Not sent to Chief`,
          detail: gt`${{ computer }} needs an update first`,
          action: tryAgain(),
        };
      case "gone":
        return { title: gt`Not sent to Chief`, detail: gt`Chief is not set up` };
      case "failed":
        return { title: gt`Not sent to Chief`, action: tryAgain() };
    }
  })();
  if (line === null) return null;
  return (
    <div className="flex max-w-full flex-col items-end gap-1 pe-1">
      <div className="flex min-h-9 max-w-full flex-wrap items-center justify-end gap-x-2.5 text-sm pointer-coarse:min-h-11">
        <span role="status" className="flex min-w-0 items-center gap-2.5">
          <Bell />
          <span className={line.muted ? "text-muted-foreground" : undefined}>{line.title}</span>
          {line.detail ? (
            <span className="min-w-0 text-muted-foreground text-xs wrap-anywhere">
              {line.detail}
            </span>
          ) : null}
        </span>
        {line.action}
      </div>
      {press.failure ? (
        <p role="alert" className="text-destructive-foreground text-xs wrap-anywhere">
          {press.failure}
        </p>
      ) : null}
    </div>
  );
}

const openButton = (label: string, onClick: () => void) => (
  <Button size="xs" variant="outline" onClick={onClick}>
    {label}
  </Button>
);

/** Chief's own words, in the chat whose message tagged it. */
export function ChiefAnswerLine({
  text,
  question,
  at,
  chief,
  reader,
}: {
  text: string;
  /** The start of the message it answers, when the chat had several for Chief. */
  question: string | undefined;
  at: string;
  chief: { readonly environmentId: EnvironmentId; readonly threadId: ChiefCopy["threadId"] } | null;
  reader: MailReader;
}) {
  const gt = useGT();
  const time = useTime(reader);
  const { onOpenThread } = reader;
  return (
    <div data-thread-find-text="true">
      <Disclosure
        startsOpen
        found={reader.found}
        label={
          <>
            <Bell />
            <span className="min-w-0 wrap-anywhere">{gt`Chief answered`}</span>
            <time className="shrink-0 text-muted-foreground text-xs tabular-nums" dateTime={at}>
              {time(at)}
            </time>
            <Chevron />
          </>
        }
        aside={
          chief === null || onOpenThread === null
            ? null
            : openButton(gt({ context: "verb, opens a chat" })`Open`, () =>
                onOpenThread(chief.threadId, chief.environmentId),
              )
        }
      >
        {question === undefined ? null : (
          <p className="ms-7 me-2 mb-1.5 truncate border-current/25 border-s-2 ps-2 text-muted-foreground text-xs">
            {question}
          </p>
        )}
        <ChatMarkdown
          text={text}
          cwd={undefined}
          environmentId={chief?.environmentId}
          headingLevelOffset={2}
          lineBreaks
          className="ps-7 pe-2 pb-2"
        />
      </Disclosure>
    </div>
  );
}

/** In Chief's chat, under a message the person typed in another chat. */
export function CopiedFromLine({
  from,
  at,
  reader,
}: {
  from: MessageCopiedFrom;
  at: string;
  reader: MailReader;
}) {
  const gt = useGT();
  const time = useTime(reader);
  const { onOpenThread } = reader;
  return (
    <div className="flex w-full max-w-[80%] flex-col items-end">
      <Disclosure
        found={reader.found}
        className="w-auto max-w-full text-muted-foreground hover:text-foreground"
        label={
          <>
            <SenderMark environmentId={from.environmentId} />
            <span className="line-clamp-2 min-w-0 wrap-anywhere">
              {gt`From ${{ chat: from.title }}`}
            </span>
            <time className="shrink-0 text-xs tabular-nums" dateTime={at}>
              {time(at)}
            </time>
            <Chevron />
          </>
        }
      >
        <div className="flex w-full flex-col items-start gap-2 px-1 pt-1 pb-3 text-sm">
          <ChatMarkdown
            text={from.notes}
            cwd={undefined}
            environmentId={from.environmentId}
            headingLevelOffset={2}
            lineBreaks
            className="w-full text-muted-foreground"
          />
          {onOpenThread === null
            ? null
            : openButton(gt`Open chat`, () => onOpenThread(from.threadId, from.environmentId))}
        </div>
      </Disclosure>
    </div>
  );
}
