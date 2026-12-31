import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react";

import { noteFileStatus } from "~/components/issue/noteCapture.logic";
import { useAttachmentUploadStore } from "~/lib/attachmentUploadQueue";
import { attachmentUploadFailureText } from "~/lib/attachmentUploadState";

import { NoteFileRows } from "./NoteFileRows";
import type { StagedNoteFile } from "./noteFiles";
import { NoteImageStrip } from "./NoteImageStrip";

/** The files a note not yet saved will carry, with how each upload is going. */
export function StagedNoteFiles(props: {
  readonly files: ReadonlyArray<StagedNoteFile>;
  readonly environmentId: EnvironmentId;
  readonly onRemove: (id: string) => void;
  readonly onRetry: (id: string) => void;
}) {
  const messages = useMessages();
  const uploads = useAttachmentUploadStore((state) => state.uploadsByImageId);
  const items = props.files.map((file) => ({
    id: file.id,
    name: file.name,
    sizeBytes: file.sizeBytes,
    src: file.previewUrl,
    href: file.previewUrl,
    status: noteFileStatus(uploads[file.id], props.environmentId),
    removable: true,
  }));
  return (
    <>
      <NoteImageStrip
        items={items.filter((item) => item.src !== null)}
        onRemove={props.onRemove}
        onRetry={props.onRetry}
      />
      <NoteFileRows
        items={items.filter((item) => item.src === null)}
        onRemove={props.onRemove}
        onRetry={props.onRetry}
      />
      {props.files.map((file) => {
        const upload = uploads[file.id];
        return upload?.status === "failed" ? (
          <p key={file.id} className="text-xs text-destructive-foreground">
            {attachmentUploadFailureText(upload, messages)}
          </p>
        ) : null;
      })}
    </>
  );
}
