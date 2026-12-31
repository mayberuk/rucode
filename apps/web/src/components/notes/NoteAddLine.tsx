import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";
import { ArrowUpIcon } from "lucide-react";
import { useContext, useRef, useState } from "react";

import { ComposerAttachButton } from "~/components/chat/ComposerAttachButton";
import {
  makeWorkspaceFileDropHandlers,
  splitTransferredFiles,
} from "~/components/chat/workspaceFileDrop";
import {
  NOTE_BODY_MAX,
  noteSaveBlock,
  summarizeNoteUploads,
} from "~/components/issue/noteCapture.logic";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Spinner } from "~/components/ui/spinner";
import {
  retryAttachmentUpload,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "~/lib/attachmentUploadQueue";
import { isEditableFocused } from "~/lib/editableFocus";
import { cn } from "~/lib/utils";
import { noteEnvironment } from "~/state/notes";

import { releaseStagedNoteFile, useStageNoteFiles } from "./noteFiles";
import { StagedNoteFiles } from "./StagedNoteFiles";
import { noteDraftAtom } from "./useNotes";

const deniedAtom = Atom.make(false);

export function NoteAddLine(props: {
  /** Null while no connected environment takes notes, which keeps the words in the line. */
  environmentId: EnvironmentId | null;
  onSave: (said: string) => void;
}) {
  const { environmentId } = props;
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const draft = useAtomValue(noteDraftAtom);
  const canWrite = useAtomValue(
    environmentId === null ? deniedAtom : noteEnvironment.add.permissionAtom(environmentId),
  );
  const uploads = useAttachmentUploadStore((state) => state.uploadsByImageId);
  const stageFiles = useStageNoteFiles(environmentId);
  const [dragActive, setDragActive] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const summary =
    environmentId === null ? null : summarizeNoteUploads(draft.files, uploads, environmentId);
  const canSave =
    canWrite &&
    summary !== null &&
    noteSaveBlock({
      said: draft.text,
      fileCount: draft.files.length,
      saving: false,
      uploads: summary,
    }) === null;

  const addFiles = (incoming: ReadonlyArray<File>) => {
    if (incoming.length === 0) return;
    const { files } = registry.get(noteDraftAtom);
    const { accepted, error } = stageFiles(incoming, files.length);
    registry.update(noteDraftAtom, (current) => ({
      ...current,
      error,
      files: [...current.files, ...accepted],
      environmentId,
    }));
    if (environmentId === null) return;
    for (const image of accepted) startAttachmentUpload({ environmentId, image });
  };
  const refuseFolders = () =>
    registry.update(noteDraftAtom, (current) => ({
      ...current,
      error: gt`Folders cannot be attached to a note.`,
    }));
  const removeFile = (id: string) => {
    const file = draft.files.find((entry) => entry.id === id);
    if (!file) return;
    releaseStagedNoteFile(file);
    registry.update(noteDraftAtom, (current) => ({
      ...current,
      error: null,
      files: current.files.filter((entry) => entry.id !== id),
    }));
  };
  const retryFile = (id: string) => {
    const image = draft.files.find((entry) => entry.id === id);
    if (image && environmentId !== null) retryAttachmentUpload({ environmentId, image });
  };
  const drop = makeWorkspaceFileDropHandlers({
    setDragActive,
    addFiles,
    addFolders: refuseFolders,
  });

  return (
    <div
      className="flex flex-col gap-2"
      // Preventing the default keeps an open ticket from also taking the files.
      onPaste={(event) => {
        if (event.clipboardData.files.length === 0) return;
        // Words copied with a picture, as spreadsheet cells are, still belong in the line.
        const keepsWords =
          event.clipboardData.types.includes("text/plain") && isEditableFocused(event.target);
        if (!keepsWords) event.preventDefault();
        const { files, folders } = splitTransferredFiles(event.clipboardData);
        addFiles(files);
        if (folders.length > 0) refuseFolders();
      }}
      {...drop}
    >
      {draft.error === null ? null : (
        <Alert variant="error" size="compact">
          <AlertDescription>{draft.error}</AlertDescription>
        </Alert>
      )}
      <form
        className={cn(
          "flex flex-col rounded-2xl border border-input bg-card py-1.5 ps-1.5 pe-1.5 text-base text-foreground focus-within:border-ring sm:text-sm",
          dragActive && "ring-2 ring-ring",
        )}
        onSubmit={(event) => {
          event.preventDefault();
          if (canSave) props.onSave(draft.text);
        }}
      >
        {environmentId === null || draft.files.length === 0 ? null : (
          <div className="flex max-h-48 flex-col gap-2 overflow-y-auto px-1.5 pt-1 pb-2">
            <StagedNoteFiles
              files={draft.files}
              environmentId={environmentId}
              onRemove={removeFile}
              onRetry={retryFile}
            />
          </div>
        )}
        <div className="flex items-center gap-1">
          <ComposerAttachButton onOpenPicker={() => fileInput.current?.click()} />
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
          <Input
            unstyled
            size="lg"
            className="min-w-0 flex-1"
            aria-label={gt`Add a note`}
            placeholder={gt`Drop a line`}
            autoComplete="off"
            enterKeyHint="done"
            maxLength={NOTE_BODY_MAX}
            value={draft.text}
            onChange={(event) => {
              const text = event.currentTarget.value;
              registry.update(noteDraftAtom, (current) => ({ ...current, text, error: null }));
            }}
          />
          <Button type="submit" size="icon-sm-pill" aria-label={gt`Add note`} disabled={!canSave}>
            {summary !== null && summary.uploading > 0 ? (
              <Spinner size="sm" aria-hidden />
            ) : (
              <ArrowUpIcon />
            )}
          </Button>
        </div>
      </form>
    </div>
  );
}
