import {
  clampFileAttachmentUploadBytes,
  fileAttachmentTooLargeMessage,
} from "@t3tools/client-runtime/state/attachments";
import {
  isAtomCommandOutcomeUnknown,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationOperateScope, type Note } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { PaperclipIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { create } from "zustand";

import { requestConfirmDialog } from "~/confirmDialog";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import {
  releaseAttachmentUpload,
  retryAttachmentUpload,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "~/lib/attachmentUploadQueue";
import { attachmentUploadFailureText } from "~/lib/attachmentUploadState";
import { cn, isMacPlatform, randomUUID } from "~/lib/utils";
import type { ComposerFileAttachment } from "~/composerDraftStore";
import { useProjects, useServerConfigs } from "~/state/entities";
import { useEnvironments } from "~/state/environments";
import { refreshIssueLists } from "~/state/issues";
import { noteEnvironment } from "~/state/notes";
import { readEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { makeWorkspaceFileDropHandlers, splitTransferredFiles } from "../chat/workspaceFileDrop";
import {
  composerFileAttachmentMimeType,
  fileAttachmentStagingLimit,
} from "../chat/composerAttachmentFiles";
import { NoteBodyField } from "../notes/NoteBodyField";
import { NoteImageStrip } from "../notes/NoteImageStrip";
import { noteLinkOptions } from "../notes/notesSearch.logic";
import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Kbd } from "../ui/kbd";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import {
  NOTE_MAX_FILES,
  hasUnsavedNoteContent,
  noteFileStatus,
  noteSaveBlock,
  resolveNoteCaptureTarget,
  summarizeNoteUploads,
  type NoteCaptureTarget,
} from "./noteCapture.logic";
import { NOTE_ACTION_DEADLINE_MS, settleWithin } from "./noteSelection.logic";

export type NoteAddOutcome =
  | { readonly status: "saved"; readonly note: Note }
  | { readonly status: "refused"; readonly error: unknown }
  /** The server never said, so the note may exist. */
  | { readonly status: "unknown" };

export async function addNoteWithinDeadline<E>(
  add: (signal: AbortSignal) => Promise<AtomCommandResult<Note, E>>,
): Promise<NoteAddOutcome> {
  const controller = new AbortController();
  const settled = await settleWithin(() => add(controller.signal), NOTE_ACTION_DEADLINE_MS);
  if (settled.status === "ok" && settled.value._tag === "Success") {
    return { status: "saved", note: settled.value.value };
  }
  controller.abort();
  return settled.status === "ok" &&
    settled.value._tag === "Failure" &&
    !isAtomCommandOutcomeUnknown(settled.value)
    ? { status: "refused", error: squashAtomCommandFailure(settled.value) }
    : { status: "unknown" };
}

export function showNoteSavedToast(input: {
  readonly title: string;
  readonly openLabel: string;
  readonly open: () => void;
}): void {
  const toastId = toastManager.add({
    type: "success",
    title: input.title,
    data: { actionVariant: "outline" },
    actionProps: {
      children: input.openLabel,
      onClick: () => {
        toastManager.close(toastId);
        input.open();
      },
    },
  });
}

const useNoteCaptureStore = create<{ readonly open: boolean }>(() => ({ open: false }));

export function openNoteCapture(): void {
  useNoteCaptureStore.setState({ open: true });
}

function closeNoteCapture(): void {
  useNoteCaptureStore.setState({ open: false });
}

export function NoteCaptureDialogHost() {
  const open = useNoteCaptureStore((state) => state.open);
  return open ? <NoteCaptureDialog /> : null;
}

function NoteCaptureDialog() {
  const { environments } = useEnvironments();
  const projects = useProjects();
  const { activeThread, activeDraftThread } = useHandleNewThread();
  const currentEnvironmentId = activeThread?.environmentId ?? activeDraftThread?.environmentId;
  const currentProjectId = activeThread?.projectId ?? activeDraftThread?.projectId;
  // Fixed on open: files upload to one environment, so a later reconnect must not move the note.
  const [resolution] = useState(() => {
    const currentProject = projects.find(
      (project) =>
        project.environmentId === currentEnvironmentId && project.id === currentProjectId,
    );
    return resolveNoteCaptureTarget({
      current: currentProject
        ? { environmentId: currentProject.environmentId, projectId: currentProject.id }
        : null,
      environments: environments.map((environment) => ({
        environmentId: environment.environmentId,
        supportsIssues:
          environment.connection.phase === "connected" &&
          environment.serverConfig?.environment.capabilities.issues === true,
      })),
      projects: projects.map((project) => ({
        environmentId: project.environmentId,
        projectId: project.id,
      })),
    });
  });

  if (resolution.status === "ready") {
    return <NoteCaptureForm target={resolution.target} />;
  }
  return (
    <NoteCaptureUnavailable
      environmentLabel={
        environments.find((environment) => environment.environmentId === resolution.environmentId)
          ?.label ?? null
      }
    />
  );
}

function NoteCaptureUnavailable({ environmentLabel }: { environmentLabel: string | null }) {
  const gt = useGT();
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : closeNoteCapture())}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>New note</T>
          </DialogTitle>
          <DialogDescription>
            {environmentLabel === null ? (
              <T>
                Notes need a connected environment that supports issues. Connect one, then try
                again.
              </T>
            ) : (
              gt`Notes cannot be saved to ${{ environment: environmentLabel }} right now. Reconnect it, then try again.`
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="outline" size="sm" onClick={closeNoteCapture}>
            <T>Close</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

type CaptureFile = ComposerFileAttachment & { readonly previewUrl: string | null };

function releaseCaptureFile(file: CaptureFile) {
  if (file.previewUrl !== null) URL.revokeObjectURL(file.previewUrl);
  releaseAttachmentUpload(file.id);
}

function NoteCaptureForm({ target }: { target: NoteCaptureTarget }) {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const { environmentId, projectId } = target;
  const [body, setBody] = useState("");
  const [files, setFiles] = useState<ReadonlyArray<CaptureFile>>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const saveInFlight = useRef(false);
  const confirmingDiscard = useRef(false);
  const stagedFiles = useRef(new Map<string, CaptureFile>());
  const fileInput = useRef<HTMLInputElement>(null);
  const bodyContainer = useRef<HTMLDivElement>(null);
  const uploads = useAttachmentUploadStore((state) => state.uploadsByImageId);
  const serverConfig = useServerConfigs().get(environmentId);
  const addNote = useAtomCommand(noteEnvironment.add, { reportFailure: false });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases staged object URLs held until unmount
  useEffect(() => {
    const staged = stagedFiles.current;
    return () => {
      for (const file of staged.values()) releaseCaptureFile(file);
      staged.clear();
    };
  }, []);

  const summary = summarizeNoteUploads(files, uploads, environmentId);
  const block = noteSaveBlock({
    said: body,
    fileCount: files.length,
    saving,
    uploads: summary,
  });
  const fileLimit = fileAttachmentStagingLimit({
    attachmentUploadsCapabilityKnown: serverConfig !== undefined,
    supportsAttachmentUploads: serverConfig !== undefined,
    maxFileAttachmentBytes:
      serverConfig?.environment.capabilities.fileAttachments?.maxUploadBytes === undefined
        ? null
        : clampFileAttachmentUploadBytes(
            serverConfig.environment.capabilities.fileAttachments.maxUploadBytes,
          ),
  });

  const addFiles = (incoming: ReadonlyArray<File>) => {
    if (saveInFlight.current || incoming.length === 0) return;
    const accepted: CaptureFile[] = [];
    let error: string | null = null;
    for (const file of incoming) {
      if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
        error = gt`This connection cannot upload attachments.`;
      } else if (fileLimit === null) {
        error = gt`This server does not support file attachments.`;
      } else if (stagedFiles.current.size + accepted.length >= NOTE_MAX_FILES) {
        error = gt`A note can have up to ${{ max: NOTE_MAX_FILES }} images.`;
      } else if (!composerFileAttachmentMimeType(file).startsWith("image/")) {
        error = gt`Only images can be added to a note.`;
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
          previewUrl: URL.createObjectURL(file),
          file:
            file.type === mimeType
              ? file
              : new File([file], file.name, { type: mimeType, lastModified: file.lastModified }),
        });
      }
    }
    setFileError(error);
    if (accepted.length === 0) return;
    setFiles((current) => [...current, ...accepted]);
    for (const image of accepted) {
      stagedFiles.current.set(image.id, image);
      startAttachmentUpload({ environmentId, image });
    }
  };

  const removeFile = (id: string) => {
    const file = stagedFiles.current.get(id);
    if (!file || saveInFlight.current) return;
    stagedFiles.current.delete(id);
    releaseCaptureFile(file);
    setFiles((current) => current.filter((entry) => entry.id !== id));
    setFileError(null);
  };

  const fileFolderError = () => setFileError(gt`Folders cannot be attached to a note.`);
  const dropHandlers = () =>
    makeWorkspaceFileDropHandlers({ setDragActive, addFiles, addFolders: fileFolderError });

  const save = async () => {
    if (block !== null || saveInFlight.current || confirmingDiscard.current) return;
    saveInFlight.current = true;
    setSaving(true);
    setSaveError(null);
    const outcome = await addNoteWithinDeadline((signal) =>
      addNote(
        {
          environmentId,
          input: {
            said: body,
            flag: false,
            ...(summary.attachmentIds.length > 0
              ? {
                  attachmentIds: summary.attachmentIds,
                  attachmentNames: summary.attachmentNames,
                }
              : {}),
          },
        },
        { signal },
      ),
    );
    if (outcome.status !== "saved") {
      saveInFlight.current = false;
      setSaveError(
        outcome.status === "refused"
          ? readableFailure(outcome.error, gt`The note could not be saved.`)
          : gt`The server did not answer. The note may already be saved.`,
      );
      setSaving(false);
      return;
    }
    refreshIssueLists(environmentId);
    showNoteSavedToast({
      title: gt`Saved`,
      openLabel: gt`Open note`,
      open: () =>
        void navigate(noteLinkOptions({ environmentId, projectId, key: outcome.note.key })),
    });
    closeNoteCapture();
  };

  const requestClose = () => {
    if (saveInFlight.current || confirmingDiscard.current) return;
    if (!hasUnsavedNoteContent({ said: body, fileCount: files.length })) {
      closeNoteCapture();
      return;
    }
    const confirmation = requestConfirmDialog(
      gt`Discard this note?\nWhat you wrote and any attached images will be lost.`,
      { variant: "destructive" },
    );
    if (!confirmation) {
      closeNoteCapture();
      return;
    }
    confirmingDiscard.current = true;
    void confirmation.then((confirmed) => {
      confirmingDiscard.current = false;
      if (confirmed) closeNoteCapture();
    });
  };

  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : requestClose())}>
      <DialogPopup initialFocus={() => bodyContainer.current?.querySelector("textarea") ?? true}>
        <DialogHeader>
          <DialogTitle>
            <T>New note</T>
          </DialogTitle>
        </DialogHeader>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
          onKeyDown={(event) => {
            if (
              event.key !== "Enter" ||
              event.defaultPrevented ||
              event.nativeEvent.isComposing ||
              event.keyCode === 229
            ) {
              return;
            }
            if ((event.metaKey || event.ctrlKey) && !event.shiftKey) {
              event.preventDefault();
              if (!event.repeat) void save();
            }
          }}
          onPaste={(event) => {
            if (event.defaultPrevented || event.clipboardData.files.length === 0) return;
            event.preventDefault();
            addFiles(Array.from(event.clipboardData.files));
          }}
          onDragEnter={(event) => dropHandlers().onDragEnter(event)}
          onDragOver={(event) => dropHandlers().onDragOver(event)}
          onDragLeave={(event) => dropHandlers().onDragLeave(event)}
          onDrop={(event) => {
            if (!event.defaultPrevented) {
              dropHandlers().onDrop(event);
              return;
            }
            setDragActive(false);
            if (splitTransferredFiles(event.dataTransfer).folders.length > 0) fileFolderError();
          }}
        >
          <fieldset disabled={saving} className="flex min-h-0 min-w-0 flex-col">
            <DialogPanel>
              <div
                className={cn(
                  "flex flex-col gap-1 rounded-lg",
                  dragActive && "ring-2 ring-ring ring-inset",
                )}
              >
                <div ref={bodyContainer}>
                  <NoteBodyField value={body} onChange={setBody} onPasteFiles={addFiles} flush />
                </div>
                <div className="flex flex-col gap-2 empty:hidden">
                  <NoteImageStrip
                    items={files.map((file) => ({
                      id: file.id,
                      name: file.name,
                      src: file.previewUrl,
                      status: noteFileStatus(uploads[file.id], environmentId),
                    }))}
                    onRemove={removeFile}
                    onRetry={(id) => {
                      const image = stagedFiles.current.get(id);
                      if (image && !saveInFlight.current) {
                        retryAttachmentUpload({ environmentId, image });
                      }
                    }}
                  />
                  {files.map((file) => {
                    const upload = uploads[file.id];
                    return upload?.status === "failed" ? (
                      <p key={file.id} className="text-xs text-destructive-foreground">
                        {attachmentUploadFailureText(upload, messages)}
                      </p>
                    ) : null;
                  })}
                  {fileError ? (
                    <p role="alert" className="text-xs text-destructive-foreground">
                      {fileError}
                    </p>
                  ) : null}
                  {saveError ? (
                    <Alert variant="error">
                      <AlertDescription>{saveError}</AlertDescription>
                      <AlertAction>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={block !== null}
                          onClick={() => void save()}
                        >
                          <T>Retry</T>
                        </Button>
                      </AlertAction>
                    </Alert>
                  ) : null}
                </div>
              </div>
            </DialogPanel>
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-3 gap-y-2 px-6 pt-1 pb-6">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label={gt`Attach images`}
                  onClick={() => fileInput.current?.click()}
                >
                  <PaperclipIcon aria-hidden />
                </Button>
                <input
                  ref={fileInput}
                  type="file"
                  accept="image/*"
                  multiple
                  hidden
                  onChange={(event) => {
                    addFiles(Array.from(event.currentTarget.files ?? []));
                    event.currentTarget.value = "";
                  }}
                />
              </div>
              <div className="ms-auto flex shrink-0 items-center gap-1.5">
                <Button
                  type="submit"
                  size="sm"
                  disabled={block !== null}
                  aria-keyshortcuts="Meta+Enter Control+Enter"
                >
                  {saving ? (
                    <>
                      <Spinner size="sm" aria-hidden />
                      <T>Saving…</T>
                    </>
                  ) : summary.uploading > 0 ? (
                    <>
                      <Spinner size="sm" aria-hidden />
                      <T>Uploading…</T>
                    </>
                  ) : (
                    <T>Save</T>
                  )}
                </Button>
                <Kbd aria-hidden>{isMacPlatform(navigator.platform) ? "⌘↵" : "Ctrl+↵"}</Kbd>
              </div>
            </div>
          </fieldset>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
