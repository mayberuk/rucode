import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { SendLaterMessage } from "@t3tools/contracts/sendLater";
import type { TimestampFormat } from "@t3tools/contracts/settings";
import { isAttachmentOnlyBootstrapPrompt } from "@t3tools/shared/composerContextReferences";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { AlarmClockIcon, ArrowUpIcon, PencilIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useAssetUrls } from "../../../assets/assetUrls";
import { useNowUntil } from "../../../hooks/useNowUntil";
import { readLocalApi } from "../../../localApi";
import { useAtomCommand } from "../../../state/use-atom-command";
import { formatUpcomingTimestamp } from "../../../timestampFormat";
import { isImageAttachment, type ChatImageAttachment } from "../../../types";
import { newMessageId } from "~/lib/utils";
import { Button } from "../../ui/button";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { toastManager } from "../../ui/toast";
import type { ExpandedImagePreview } from "../ExpandedImagePreview";
import { QueuedMessage, unsentPreviewText } from "../QueuedRunsControl";
import { heldLabel, timeLeftLabel } from "./sendLater.logic";
import { sendLaterEnvironment, useSendLaterAccess, useSendLaterMessages } from "./sendLaterState";

interface SendLaterMessagesProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly editingMessageId: string | null;
  readonly isSavingEdit: boolean;
  /** Set while something else holds the composer, such as an open question. */
  readonly editBlockedReason: string | null;
  readonly onEdit: (message: SendLaterMessage) => void;
  readonly onCancelEdit: () => void;
  readonly timestampFormat: TimestampFormat;
  readonly onOpenThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
}

/** A chat's waiting and held messages, after the queued ones. */
export function SendLaterMessages(props: SendLaterMessagesProps) {
  const gt = useGT();
  const messages = useSendLaterMessages(props.environmentId, props.threadId);
  if (messages === null || messages.length === 0) return null;
  return (
    <section
      aria-label={gt`${plural(
        { count: messages.length },
        {
          one: part`${{ count: messages.length }} scheduled message`,
          other: part`${{ count: messages.length }} scheduled messages`,
        },
      )}`}
      data-thread-send-later="true"
      className="mx-auto flex w-full max-w-(--chat-content-max-width) flex-col gap-2 pb-4"
    >
      <ol className="flex flex-col items-end gap-3">
        {messages.map((message) => (
          <SendLaterRow {...props} key={message.messageId} message={message} />
        ))}
      </ol>
    </section>
  );
}

function SendLaterRow(props: SendLaterMessagesProps & { readonly message: SendLaterMessage }) {
  const { message, environmentId } = props;
  const gt = useGT();
  const resolve = useMessages();
  const nowMs = useNowUntil(Date.parse(message.sendAt));
  const { canSchedule, canList } = useSendLaterAccess(environmentId);
  const schedule = useAtomCommand(sendLaterEnvironment.schedule, { reportFailure: false });
  const sendNow = useAtomCommand(sendLaterEnvironment.sendNow, { reportFailure: false });
  const cancel = useAtomCommand(sendLaterEnvironment.cancel, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const isEditing = message.messageId === props.editingMessageId;

  const imageResources = message.attachments
    .filter((attachment) => attachment.type === "image")
    .map((attachment) => ({ _tag: "attachment" as const, attachmentId: attachment.id }));
  const imageUrls = useAssetUrls(environmentId, imageResources);
  const thumbnails = message.attachments
    .filter(isImageAttachment)
    .map<ChatImageAttachment>((attachment, index) => {
      const previewUrl = imageUrls[index];
      return { ...attachment, type: "image", ...(previewUrl ? { previewUrl } : {}) };
    });

  const report = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title,
      description: thrownErrorMessage(error, resolve) ?? undefined,
    });
  };

  const send = async () => {
    setBusy(true);
    const result = await sendNow({ environmentId, input: { messageId: message.messageId } });
    setBusy(false);
    report(resolve(msg("Could not send the message")), result);
  };

  const scheduleAgain = async () => {
    const result = await schedule({
      environmentId,
      input: {
        // The cancelled id may already hold a refused command.
        messageId: newMessageId(),
        threadId: message.threadId,
        text: message.text,
        attachments: message.attachments,
        ...(message.context === undefined ? {} : { context: message.context }),
        ...(message.modelSelection === undefined ? {} : { modelSelection: message.modelSelection }),
        sendAt: message.sendAt,
        creationSource: "web",
      },
    });
    report(resolve(msg("Could not schedule the message")), result);
  };

  const remove = async () => {
    // Cancelling deletes the files, so there would be nothing to undo with.
    if (message.attachments.length > 0) {
      const confirmed = await readLocalApi()?.dialogs.confirm(
        [gt`Cancel this scheduled message?`, gt`Its attachments are deleted with it.`].join("\n"),
        { variant: "destructive" },
      );
      if (!confirmed) return;
    }
    setBusy(true);
    const result = await cancel({ environmentId, input: { messageId: message.messageId } });
    setBusy(false);
    report(resolve(msg("Could not cancel the message")), result);
    // A held message must not come back as one the clock sends.
    if (
      result._tag !== "Success" ||
      message.attachments.length > 0 ||
      message.held !== null ||
      !canSchedule ||
      Date.parse(message.sendAt) <= Date.now()
    ) {
      return;
    }
    const toastId = toastManager.add({
      type: "success",
      title: resolve(msg("Scheduled message cancelled")),
      actionProps: {
        children: resolve(msg("Undo")),
        onClick: () => {
          toastManager.close(toastId);
          void scheduleAgain();
        },
      },
    });
  };

  const held = heldLabel(message, props.timestampFormat, nowMs, resolve);
  const previewText = isAttachmentOnlyBootstrapPrompt(message.text)
    ? ""
    : unsentPreviewText(message.text);

  return (
    <li
      aria-label={held === null ? gt`Scheduled message` : gt`Held message`}
      aria-current={isEditing ? "true" : undefined}
      className="group/queued flex w-full flex-col items-end gap-1"
    >
      <QueuedMessage
        environmentId={environmentId}
        message={undefined}
        previewText={previewText}
        thumbnails={thumbnails}
        isEditing={isEditing}
        timestampFormat={props.timestampFormat}
        onOpenThread={props.onOpenThread}
        onImageExpand={props.onImageExpand}
      >
        {isEditing ? (
          <>
            <span className="px-1 text-foreground">
              <T>Editing in the composer</T>
            </span>
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Cancel editing scheduled message`}
              disabled={props.isSavingEdit}
              onClick={props.onCancelEdit}
            >
              <T>Cancel</T>
            </Button>
          </>
        ) : canList ? (
          <>
            <Button size="xs" variant="ghost-muted" disabled={busy} onClick={() => void send()}>
              <ArrowUpIcon />
              <T>Send now</T>
            </Button>
            <SharedTooltipTrigger
              render={<span className="flex shrink-0" />}
              label={props.editBlockedReason ?? gt`Edit in the composer`}
            >
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Edit scheduled message`}
                disabled={busy || props.isSavingEdit || props.editBlockedReason !== null}
                onClick={() => props.onEdit(message)}
              >
                <PencilIcon />
              </Button>
            </SharedTooltipTrigger>
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Cancel scheduled message`}
                  disabled={busy}
                  onClick={() => void remove()}
                />
              }
              label={gt`Cancel scheduled message`}
            >
              <XIcon />
            </SharedTooltipTrigger>
          </>
        ) : null}
        <span
          className={
            message.held?.reason === "failed"
              ? "flex min-w-0 items-center gap-1 px-1 font-medium text-warning-foreground"
              : "flex min-w-0 items-center gap-1 px-1"
          }
        >
          <AlarmClockIcon aria-hidden className="size-3 shrink-0" />
          {held ?? (
            <>
              <span>
                {formatUpcomingTimestamp(
                  message.sendAt,
                  props.timestampFormat,
                  nowMs,
                  undefined,
                  resolve,
                )}
              </span>
              <span aria-hidden>·</span>
              <span>{timeLeftLabel(message.sendAt, nowMs, resolve)}</span>
            </>
          )}
        </span>
      </QueuedMessage>
    </li>
  );
}
