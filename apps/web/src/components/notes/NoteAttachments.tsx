import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind, type IssueRef } from "@t3tools/contracts/issue";
import type { Note } from "@t3tools/contracts/note";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react";
import { PaperclipIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";

import { useAssetUrls } from "~/assets/assetUrls";
import { Button } from "~/components/ui/button";
import { toastManager } from "~/components/ui/toast";
import { requestConfirmDialog } from "~/confirmDialog";
import { useAttachmentUploadStore } from "~/lib/attachmentUploadQueue";
import { attachmentUploadFailureText } from "~/lib/attachmentUploadState";
import { cn } from "~/lib/utils";
import { useProjects } from "~/state/entities";
import { issueEnvironment } from "~/state/issues";
import { noteEnvironment } from "~/state/notes";

import { ExpandedImageDialog } from "../chat/ExpandedImageDialog";
import { noteFileStatus } from "../issue/noteCapture.logic";
import { readableFailure } from "../pullRequest/pullRequestDetail.logic";
import { noteAttachmentResource } from "./noteAttachmentAsset";
import { NoteFileRows } from "./NoteFileRows";
import { listenForNoteFiles, useStageNoteFiles } from "./noteFiles";
import {
  addNoteFiles,
  discardNoteFile,
  noteFileId,
  removeNoteFile,
  retryNoteFile,
  useNoteFileStore,
} from "./noteFileUploads";
import { NoteImageStrip } from "./NoteImageStrip";
import { noteProjectId } from "./noteTicket.logic";

const NOTES_TRACKER = IssueTrackerKind.make("notes");

interface NoteAttachmentsProps {
  environmentId: EnvironmentId;
  /** What the caller holds of the note, shown until the note itself has been read. */
  note: Pick<Note, "key" | "status" | "joined" | "attachments">;
  readOnly?: boolean;
  /** Shown where there is nothing to list and no way to add. */
  empty?: ReactNode;
}

/**
 * A saved note's pictures and files. Adding and removing save at once, and neither is offered on
 * a closed or joined note.
 */
export function NoteAttachments(props: NoteAttachmentsProps) {
  return <Attachments key={`${props.environmentId}:${props.note.key}`} {...props} />;
}

function Attachments({ environmentId, note: held, readOnly = false, empty }: NoteAttachmentsProps) {
  const gt = useGT();
  const messages = useMessages();
  const projectId = noteProjectId(useProjects(), environmentId);
  // Read here, as a caller may hold a copy from before a file was added.
  const read = useAtomValue(noteEnvironment.get({ environmentId, input: { key: held.key } }));
  const note = Option.getOrElse(AsyncResult.value(read), () => held);
  const canWrite = useAtomValue(issueEnvironment.update.permissionAtom(environmentId));
  const editable =
    canWrite &&
    !readOnly &&
    projectId !== undefined &&
    note.status !== "closed" &&
    note.joined === null;
  const allPending = useNoteFileStore((state) => state.pending);
  const removing = useNoteFileStore((state) => state.removing);
  const uploads = useAttachmentUploadStore((state) => state.uploadsByImageId);
  const stage = useStageNoteFiles(environmentId);
  const [stageError, setStageError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [expanded, setExpanded] = useState<number | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const noteRef = (key: string): IssueRef => ({
    projectId: projectId!,
    tracker: NOTES_TRACKER,
    host: "notes",
    scope: "notes",
    key,
  });
  const pending = allPending.filter(
    (entry) => entry.environmentId === environmentId && entry.note.key === note.key,
  );
  const saved = note.attachments;
  const resources =
    projectId === undefined
      ? []
      : saved.map((file) => noteAttachmentResource(noteRef(file.key), file.name));
  const urls = useAssetUrls(environmentId, resources);

  const listed = [
    ...saved.map((file, index) => ({
      id: noteFileId(environmentId, file.key, file.name),
      name: file.name,
      sizeBytes: file.sizeBytes,
      image: file.mimeType.startsWith("image/"),
      url: urls[index] ?? null,
      resource: resources[index],
      status: "ready" as const,
      removable: !removing.has(noteFileId(environmentId, file.key, file.name)),
    })),
    ...pending.map((entry) => ({
      id: entry.file.id,
      name: entry.file.name,
      sizeBytes: entry.file.sizeBytes,
      image: entry.file.previewUrl !== null,
      url: entry.file.previewUrl,
      resource: undefined,
      status:
        entry.failure !== null
          ? ("failed" as const)
          : entry.saving
            ? ("uploading" as const)
            : noteFileStatus(uploads[entry.file.id], environmentId) === "failed"
              ? ("failed" as const)
              : ("uploading" as const),
      removable: !entry.saving,
    })),
  ];
  const pictures = listed.filter((file) => file.image && file.url !== null);

  const addFiles = (incoming: ReadonlyArray<File>) => {
    if (!editable || incoming.length === 0) return;
    const { accepted, error } = stage(incoming, saved.length + pending.length);
    setStageError(error);
    if (accepted.length > 0) addNoteFiles(environmentId, noteRef(note.key), accepted);
  };
  const takeFiles = useEffectEvent(addFiles);
  const refuseFolders = useEffectEvent(() =>
    setStageError(gt`Folders cannot be attached to a note.`),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- native paste and drop listeners on the ticket around this list
  useEffect(() => {
    if (!editable || root.current === null) return;
    return listenForNoteFiles(root.current, {
      addFiles: (files) => takeFiles(files),
      addFolders: () => refuseFolders(),
      setDragActive,
    });
  }, [editable]);

  const remove = async (id: string) => {
    const waiting = pending.find((entry) => entry.file.id === id);
    if (waiting) {
      discardNoteFile(waiting);
      setStageError(null);
      return;
    }
    const file = saved.find((entry) => noteFileId(environmentId, entry.key, entry.name) === id);
    if (!file) return;
    const confirmed = await requestConfirmDialog(
      gt`Remove ${{ name: file.name }}?\nThe file is deleted for good.`,
      { variant: "destructive", confirmLabel: gt`Remove`, initialFocus: "cancel" },
    );
    if (!confirmed) return;
    setStageError(null);
    const result = await removeNoteFile(environmentId, noteRef(file.key), file.name, note.key);
    if (!result.saved) {
      toastManager.add({
        type: "error",
        title: gt`Could not remove ${{ name: file.name }}`,
        description: readableFailure(result.cause, gt`The server did not answer.`),
      });
    }
  };
  const retry = (id: string) => {
    const entry = pending.find((other) => other.file.id === id);
    if (entry) retryNoteFile(entry);
  };

  if (!editable && listed.length === 0) return empty ?? null;
  const onRemove = editable ? (id: string) => void remove(id) : undefined;

  return (
    <div
      ref={root}
      data-note-attachments
      className={cn(
        "flex min-w-0 flex-col items-start gap-2 rounded-lg",
        dragActive && "ring-2 ring-ring",
      )}
    >
      <NoteImageStrip
        items={listed
          .filter((file) => file.image)
          .map((file) => ({
            id: file.id,
            name: file.name,
            src: file.url,
            status: file.status,
            removable: file.removable,
          }))}
        onOpen={(id) => setExpanded(pictures.findIndex((file) => file.id === id))}
        {...(onRemove ? { onRemove } : {})}
        onRetry={retry}
      />
      <NoteFileRows
        items={listed
          .filter((file) => !file.image)
          .map((file) => ({
            id: file.id,
            name: file.name,
            sizeBytes: file.sizeBytes,
            href: file.url,
            status: file.status,
            removable: file.removable,
          }))}
        {...(onRemove ? { onRemove } : {})}
        onRetry={retry}
      />
      {pending.map((entry) => {
        const upload = uploads[entry.file.id];
        const failure =
          entry.failure !== null
            ? readableFailure(entry.failure.cause, gt`The server did not answer.`)
            : upload?.status === "failed"
              ? attachmentUploadFailureText(upload, messages)
              : null;
        return failure === null ? null : (
          <p key={entry.file.id} role="alert" className="text-destructive-foreground text-xs">
            {gt`Could not add ${{ name: entry.file.name }}: ${{ reason: failure }}`}
          </p>
        );
      })}
      {stageError === null ? null : (
        <p role="alert" className="text-destructive-foreground text-xs">
          {stageError}
        </p>
      )}
      {editable ? (
        <>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => fileInput.current?.click()}
          >
            <PaperclipIcon aria-hidden />
            {gt`Attach file`}
          </Button>
          <input
            ref={fileInput}
            type="file"
            multiple
            hidden
            onChange={(event) => {
              addFiles(Array.from(event.currentTarget.files ?? []));
              event.currentTarget.value = "";
            }}
          />
        </>
      ) : null}
      {expanded === null || pictures.length === 0 ? null : (
        <ExpandedImageDialog
          preview={{
            index: expanded,
            images: pictures.map((file) => ({
              src: file.url,
              name: file.name,
              ...(file.resource
                ? {
                    actionsSource: {
                      kind: "image" as const,
                      name: file.name,
                      src: file.url,
                      asset: { environmentId, resource: file.resource },
                    },
                  }
                : {}),
            })),
          }}
          onClose={() => setExpanded(null)}
        />
      )}
    </div>
  );
}
