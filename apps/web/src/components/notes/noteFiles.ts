import {
  clampFileAttachmentUploadBytes,
  fileAttachmentTooLargeMessage,
} from "@t3tools/client-runtime/state/attachments";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react";

import type { ComposerFileAttachment } from "~/composerDraftStore";
import { releaseAttachmentUpload } from "~/lib/attachmentUploadQueue";
import { isEditableFocused } from "~/lib/editableFocus";
import { randomUUID } from "~/lib/utils";
import { useServerConfigs } from "~/state/entities";
import { readEnvironmentScope } from "~/state/session";

import {
  composerFileAttachmentMimeType,
  fileAttachmentStagingLimit,
} from "../chat/composerAttachmentFiles";
import { makeWorkspaceFileDropHandlers, splitTransferredFiles } from "../chat/workspaceFileDrop";
import { NOTE_MAX_FILES } from "../issue/noteCapture.logic";

export type StagedNoteFile = ComposerFileAttachment & { readonly previewUrl: string | null };

export function releaseStagedNoteFile(file: StagedNoteFile) {
  if (file.previewUrl !== null) URL.revokeObjectURL(file.previewUrl);
  releaseAttachmentUpload(file.id);
}

/** Checks files picked for a note on `environmentId` that already has `count` of them. */
export function useStageNoteFiles(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const messages = useMessages();
  const configs = useServerConfigs();
  const serverConfig = environmentId === null ? undefined : configs.get(environmentId);
  const maxUploadBytes = serverConfig?.environment.capabilities.fileAttachments?.maxUploadBytes;
  const fileLimit = fileAttachmentStagingLimit({
    attachmentUploadsCapabilityKnown: serverConfig !== undefined,
    supportsAttachmentUploads: serverConfig !== undefined,
    maxFileAttachmentBytes:
      maxUploadBytes === undefined ? null : clampFileAttachmentUploadBytes(maxUploadBytes),
  });

  return (incoming: ReadonlyArray<File>, count: number) => {
    const accepted: StagedNoteFile[] = [];
    let error: string | null = null;
    for (const file of incoming) {
      if (
        environmentId === null ||
        !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
      ) {
        error = gt`This connection cannot upload attachments.`;
      } else if (fileLimit === null) {
        error = gt`This server does not support file attachments.`;
      } else if (count + accepted.length >= NOTE_MAX_FILES) {
        error = gt`A note can have up to ${{ max: NOTE_MAX_FILES }} files.`;
      } else if (file.size <= 0) {
        error = gt`'${{ name: file.name }}' is empty or could not be read.`;
      } else if (file.size > fileLimit) {
        error = fileAttachmentTooLargeMessage(file.name, fileLimit, messages);
      } else {
        const mimeType = composerFileAttachmentMimeType(file);
        accepted.push({
          type: "file",
          id: randomUUID(),
          name: file.name || "file",
          mimeType,
          sizeBytes: file.size,
          previewUrl: mimeType.startsWith("image/") ? URL.createObjectURL(file) : null,
          file:
            file.type === mimeType
              ? file
              : new File([file], file.name, { type: mimeType, lastModified: file.lastModified }),
        });
      }
    }
    return { accepted, error };
  };
}

const SCOPE = "[data-note-files-scope]";

/**
 * Takes files dropped on the ticket around `node`, or pasted anywhere in its outermost scope. A
 * paste into a text field is left alone unless the field is inside `data-note-files-fields` and
 * the clipboard holds no text.
 */
export function listenForNoteFiles(
  node: HTMLElement,
  host: {
    addFiles: (files: ReadonlyArray<File>) => void;
    addFolders: () => void;
    setDragActive: (active: boolean) => void;
  },
): () => void {
  const document = node.ownerDocument;
  const ticket = node.closest<HTMLElement>(SCOPE) ?? node;
  let page = ticket;
  for (
    let outer = page.parentElement?.closest<HTMLElement>(SCOPE);
    outer;
    outer = outer.parentElement?.closest<HTMLElement>(SCOPE)
  ) {
    page = outer;
  }

  const onPaste = (event: ClipboardEvent) => {
    const data = event.clipboardData;
    if (event.defaultPrevented || data === null || data.files.length === 0) return;
    const target = event.target as Element;
    if (target !== document.body && !page.contains(target)) return;
    if (
      isEditableFocused(target) &&
      (target.closest("[data-note-files-fields]") === null || data.types.includes("text/plain"))
    ) {
      return;
    }
    event.preventDefault();
    const { files, folders } = splitTransferredFiles(data);
    if (files.length > 0) host.addFiles(files);
    if (folders.length > 0) host.addFolders();
  };

  const handlers = makeWorkspaceFileDropHandlers(host);
  const drop = (name: keyof typeof handlers) => (event: DragEvent) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    // A surface behind the ticket, such as a chat, must not take the same files.
    event.stopPropagation();
    handlers[name](event as unknown as Parameters<(typeof handlers)[typeof name]>[0]);
  };
  const listeners = [
    ["dragenter", drop("onDragEnter")],
    ["dragover", drop("onDragOver")],
    ["dragleave", drop("onDragLeave")],
    ["drop", drop("onDrop")],
  ] as const;

  document.addEventListener("paste", onPaste);
  for (const [type, listener] of listeners) ticket.addEventListener(type, listener);
  return () => {
    document.removeEventListener("paste", onPaste);
    for (const [type, listener] of listeners) ticket.removeEventListener(type, listener);
    host.setDragActive(false);
  };
}
