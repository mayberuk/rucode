import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  SendLaterError,
  type ChatAttachment,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationMessageContext,
  type ScopedThreadRef,
  type SendLaterMessage,
  type ThreadId,
} from "@t3tools/contracts";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { removeInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { msg, useMessages } from "gt-react";
import { useEffect, type RefObject } from "react";

import {
  composerDraftHasUserContent,
  queuedRunEditDraftId,
  useComposerDraftStore,
  type ComposerThreadTarget,
} from "../../../composerDraftStore";
import { namedClipboardTarget, writeTextToClipboard } from "../../../hooks/useCopyToClipboard";
import { useStableCallback } from "../../../hooks/useStableCallback";
import { releaseDraftAttachments } from "../../../lib/attachmentUploadQueue";
import { appAtomRegistry } from "../../../rpc/atomRegistry";
import { useAtomCommand } from "../../../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import type { ChatComposerHandle } from "../ChatComposer";
import { composerDraftContentChanged } from "../composerSend.logic";
import { discardQueuedEditDraft } from "../queuedMessageEdit";
import {
  buildEditedMessage,
  fillEditDraft,
  readEditedMessage,
  removeAttachmentReferences,
  useEditingAttachments,
  type useQueuedRunEdit,
} from "../useQueuedRunEdit";
import { sendLaterEnvironment, useSendLaterMessages } from "./sendLaterState";

type MessageEdit = ReturnType<typeof useQueuedRunEdit>;

interface EditingMessage {
  readonly threadId: ThreadId;
  readonly messageId: SendLaterMessage["messageId"];
  readonly originalText: string;
  readonly originalModelSelection?: ModelSelection | undefined;
  readonly originalAttachments: ReadonlyArray<ChatAttachment>;
  readonly existingAttachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext | undefined;
}

// Keyed by the route thread, so an edit survives navigating away and back.
const editsAtom = Atom.make<Readonly<Record<string, EditingMessage>>>({}).pipe(Atom.keepAlive);
const savingAtom = Atom.make<Readonly<Record<string, true>>>({}).pipe(Atom.keepAlive);
const isSendLaterError = Schema.is(SendLaterError);

const draftIdOf = (threadRef: ScopedThreadRef, messageId: string) =>
  queuedRunEditDraftId(threadRef, `send-later:${messageId}`);

export function activeSendLaterEditDraftId(threadRef: ScopedThreadRef) {
  const editing = appAtomRegistry.get(editsAtom)[scopedThreadKey(threadRef)];
  return editing === undefined ? null : draftIdOf(threadRef, editing.messageId);
}

function setEntry<A>(
  atom: Atom.Writable<Readonly<Record<string, A>>>,
  key: string,
  value: A | null,
) {
  const { [key]: _, ...rest } = appAtomRegistry.get(atom);
  appAtomRegistry.set(atom, value === null ? rest : { ...rest, [key]: value });
}

/**
 * Edits a waiting message the way a queued one is edited. `edit` is what the composer drives:
 * this message's edit while one is open, else the queued message's.
 */
export function useSendLaterEdit(input: {
  readonly environmentId: EnvironmentId;
  readonly routeThreadRef: ScopedThreadRef;
  readonly currentRouteThreadKeyRef: { readonly current: string | null };
  readonly threadDraftTarget: ComposerThreadTarget;
  readonly activeThreadId: ThreadId | null;
  readonly promptRef: { current: string };
  readonly composerRef: RefObject<ChatComposerHandle | null>;
  readonly queuedEdit: MessageEdit;
}) {
  const m = useMessages();
  const { environmentId, routeThreadRef, threadDraftTarget, queuedEdit, promptRef, composerRef } =
    input;
  const update = useAtomCommand(sendLaterEnvironment.update, { reportFailure: false });
  const editKey = scopedThreadKey(routeThreadRef);
  const stored = useAtomValue(editsAtom)[editKey] ?? null;
  const editing = input.activeThreadId === null ? null : stored;
  const isSaving = useAtomValue(savingAtom)[editKey] === true;
  const messages = useSendLaterMessages(environmentId, input.activeThreadId);
  const attachments = useEditingAttachments(environmentId, editing);
  const target = editing === null ? null : draftIdOf(routeThreadRef, editing.messageId);

  const focusComposerSoon = () => {
    window.requestAnimationFrame(() => {
      if (input.currentRouteThreadKeyRef.current === editKey) composerRef.current?.focusAtEnd();
    });
  };
  const close = (messageId: string) => {
    discardQueuedEditDraft(draftIdOf(routeThreadRef, messageId));
    setEntry(editsAtom, editKey, null);
    focusComposerSoon();
  };

  /** The message left the list, so what is in the box moves to the chat's own draft. */
  const leave = useStableCallback((edited: EditingMessage) => {
    const editTarget = draftIdOf(routeThreadRef, edited.messageId);
    const store = useComposerDraftStore.getState();
    // Its stored attachments cannot go into a draft, so their chips go.
    for (const attachment of edited.originalAttachments) {
      removeAttachmentReferences(editTarget, edited.context, attachment);
    }
    const draft = store.getComposerDraft(editTarget);
    const title = m(msg("This message was already sent or cancelled"));
    if (!composerDraftHasUserContent(store.getComposerDraft(threadDraftTarget))) {
      store.moveComposerContent(editTarget, threadDraftTarget);
      toastManager.add(
        stackedThreadToast({
          type: "info",
          title,
          description: m(msg("Your text is still in the composer.")),
        }),
      );
    } else {
      const text = draft?.prompt ?? "";
      toastManager.add(
        stackedThreadToast({
          type: "warning",
          title,
          description: m(msg("Your new draft was kept.")),
          timeout: 0,
          actionProps: {
            children: m(msg("Copy message")),
            onClick: () => void writeTextToClipboard(text, namedClipboardTarget("failed message")),
          },
        }),
      );
    }
    close(edited.messageId);
  });

  const gone =
    editing !== null &&
    !isSaving &&
    messages !== null &&
    !messages.some((message) => message.messageId === editing.messageId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the clock or another client can take the message from the server's list
  useEffect(() => {
    if (gone && editing !== null) leave(editing);
  }, [gone, editing, leave]);

  const cancelEdit = useStableCallback(() => {
    const current = appAtomRegistry.get(editsAtom)[editKey];
    if (current === undefined || editKey in appAtomRegistry.get(savingAtom)) return;
    close(current.messageId);
  });

  const openEdit = (message: SendLaterMessage, resume: boolean) => {
    if (input.activeThreadId === null || editKey in appAtomRegistry.get(savingAtom)) return;
    if (!resume) queuedEdit.cancelEdit();
    if (editing !== null && editing.messageId !== message.messageId) cancelEdit();
    const editTarget = draftIdOf(routeThreadRef, message.messageId);
    const restored = readEditedMessage(message.text, message.context);
    // A draft of this edit that outlived a reload keeps what it holds.
    if (
      !composerDraftHasUserContent(useComposerDraftStore.getState().getComposerDraft(editTarget))
    ) {
      fillEditDraft(editTarget, restored, message.modelSelection);
    }
    setEntry(editsAtom, editKey, {
      threadId: message.threadId,
      messageId: message.messageId,
      originalText: restored.text,
      originalModelSelection: message.modelSelection,
      originalAttachments: message.attachments,
      existingAttachments: message.attachments,
      context: message.context,
    });
    if (!resume) focusComposerSoon();
  };
  const beginEdit = useStableCallback((message: SendLaterMessage) => openEdit(message, false));
  const resumeEdit = useStableCallback((message: SendLaterMessage) => openEdit(message, true));

  // The open edit lives in memory but its draft is saved, so after a reload only the draft is left.
  const savedEdit = useComposerDraftStore((store) =>
    stored === null && !queuedEdit.isEditing
      ? messages?.find((message) =>
          composerDraftHasUserContent(
            store.draftsByThreadKey[draftIdOf(routeThreadRef, message.messageId)],
          ),
        )
      : undefined,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the saved draft and its message load from outside React
  useEffect(() => {
    if (savedEdit !== undefined) resumeEdit(savedEdit);
  }, [savedEdit, resumeEdit]);

  const saveEdit: MessageEdit["saveEdit"] = async (content, setThreadError, submission) => {
    if (editing === null || target === null || isSaving) return;
    const added = [...content.images, ...content.files];
    if (editing.existingAttachments.length + added.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      setThreadError(
        editing.threadId,
        m(
          msg`A message can have at most ${{ max: PROVIDER_SEND_TURN_MAX_ATTACHMENTS }} attachments.`,
        ),
      );
      return;
    }
    const text = content.replyTo
      ? removeInlineContextReference(content.prompt, content.replyTo.contextId).prompt
      : content.prompt;
    if (text.trim().length === 0 && editing.existingAttachments.length + added.length === 0) return;
    setEntry(savingAtom, editKey, true);
    const before = useComposerDraftStore.getState().getComposerDraft(target);
    const draftChanged = () =>
      composerDraftContentChanged(
        before,
        useComposerDraftStore.getState().getComposerDraft(target),
      );
    const edited = await buildEditedMessage({
      environmentId,
      draftTarget: target,
      editing,
      content,
      draftChanged,
    });
    if (edited.error !== null) {
      setEntry(savingAtom, editKey, null);
      setThreadError(editing.threadId, edited.error);
      return;
    }
    try {
      await submission?.keepRuntimeMode?.(editing.threadId);
    } catch (error) {
      setEntry(savingAtom, editKey, null);
      setThreadError(
        editing.threadId,
        thrownErrorMessage(error, m) ?? m(msg("Could not save the scheduled message.")),
      );
      return;
    }
    const result = await update({
      environmentId,
      input: {
        messageId: editing.messageId,
        threadId: editing.threadId,
        content: {
          text: edited.text,
          attachments: edited.attachments,
          context: edited.context,
          modelSelection: content.modelSelection,
        },
        ...(submission?.sendAt === undefined ? {} : { sendAt: submission.sendAt }),
      },
    });
    if (result._tag === "Failure") {
      setEntry(savingAtom, editKey, null);
      const error = squashAtomCommandFailure(result);
      if (isSendLaterError(error) && error.reason === "gone") return leave(editing);
      setThreadError(
        editing.threadId,
        thrownErrorMessage(error, m) ?? m(msg("Could not save the scheduled message.")),
      );
      return;
    }
    releaseDraftAttachments(added);
    setThreadError(editing.threadId, null);
    close(editing.messageId);
    if (input.currentRouteThreadKeyRef.current === editKey) {
      promptRef.current = "";
      composerRef.current?.resetCursorState();
    }
    setEntry(savingAtom, editKey, null);
  };

  const sendLaterEdit: MessageEdit = {
    editingRunId: null,
    isEditing: true,
    isSaving,
    draftTarget: target ?? threadDraftTarget,
    editingAttachments: attachments.editingAttachments,
    removedEditingAttachments: attachments.removedEditingAttachments,
    beginEdit: queuedEdit.beginEdit,
    cancelEdit,
    canMoveEditToStash: false,
    removeEditedRun: queuedEdit.removeEditedRun,
    removeEditingAttachment: (attachmentId) => {
      if (editing === null || target === null) return;
      removeAttachmentReferences(
        target,
        editing.context,
        editing.existingAttachments.find((attachment) => attachment.id === attachmentId),
      );
      setEntry(editsAtom, editKey, {
        ...editing,
        existingAttachments: editing.existingAttachments.filter(
          (attachment) => attachment.id !== attachmentId,
        ),
      });
    },
    restoreEditingAttachment: (restored) => {
      if (editing === null) return;
      const kept = new Set([...editing.existingAttachments.map(({ id }) => id), restored.id]);
      setEntry(editsAtom, editKey, {
        ...editing,
        existingAttachments: editing.originalAttachments.filter(({ id }) => kept.has(id)),
      });
    },
    saveEdit,
  };

  return {
    edit: editing === null ? queuedEdit : sendLaterEdit,
    editingMessageId: editing?.messageId ?? null,
    beginEdit,
    cancelEdit,
  };
}
