import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { IssueRef, IssueUpdateInput } from "@t3tools/contracts/issue";
import * as Effect from "effect/Effect";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { create } from "zustand";

import { NOTE_ACTION_DEADLINE_MS, settleWithin } from "~/components/issue/noteSelection.logic";
import {
  readAttachmentUpload,
  releaseAttachmentUpload,
  retryAttachmentUpload,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "~/lib/attachmentUploadQueue";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { issueEnvironment, refreshIssueLists } from "~/state/issues";
import { assetEnvironment } from "~/state/assets";
import { noteEnvironment } from "~/state/notes";

import { noteAttachmentResource } from "./noteAttachmentAsset";
import type { StagedNoteFile } from "./noteFiles";

const REREAD_DEADLINE_MS = 5_000;

export interface PendingNoteFile {
  readonly file: StagedNoteFile;
  readonly environmentId: EnvironmentId;
  readonly note: IssueRef;
  readonly saving: boolean;
  /** Why the note refused it; a failed upload is read from the upload queue instead. */
  readonly failure: { readonly cause: unknown } | null;
}

/** Outlives the ticket, so a file still uploading when it closes is saved all the same. */
export const useNoteFileStore = create<{
  readonly pending: ReadonlyArray<PendingNoteFile>;
  readonly removing: ReadonlySet<string>;
}>(() => ({ pending: [], removing: new Set() }));

export const noteFileId = (environmentId: EnvironmentId, key: string, name: string) =>
  `${environmentId}:${key}/${name}`;

function change(id: string, fields: Partial<PendingNoteFile>) {
  useNoteFileStore.setState(({ pending }) => ({
    pending: pending.map((entry) => (entry.file.id === id ? { ...entry, ...fields } : entry)),
  }));
}

/** A server that never answers counts as not saved. */
async function updateNote(environmentId: EnvironmentId, input: IssueUpdateInput) {
  const controller = new AbortController();
  const settled = await settleWithin(
    () =>
      runAtomCommand(
        appAtomRegistry,
        issueEnvironment.update,
        { environmentId, input },
        { reportFailure: false, signal: controller.signal },
      ),
    NOTE_ACTION_DEADLINE_MS,
  );
  if (settled.status === "ok" && settled.value._tag === "Success") return { saved: true } as const;
  controller.abort();
  const cause =
    settled.status === "ok" && settled.value._tag === "Failure"
      ? squashAtomCommandFailure(settled.value)
      : settled.status === "failed"
        ? settled.error
        : null;
  return { saved: false, cause } as const;
}

/** Waits for the note to be read again, so a saved file does not blink out in between. */
async function reread(environmentId: EnvironmentId, key: string) {
  noteEnvironment.batch.refresh(appAtomRegistry, environmentId);
  refreshIssueLists(environmentId);
  const note = noteEnvironment.get({ environmentId, input: { key } });
  await settleWithin(
    () =>
      Effect.runPromiseExit(
        AtomRegistry.getResult(appAtomRegistry, note, { suspendOnWaiting: true }),
      ),
    REREAD_DEADLINE_MS,
  );
}

function drop(entry: PendingNoteFile) {
  useNoteFileStore.setState(({ pending }) => ({
    pending: pending.filter((other) => other.file.id !== entry.file.id),
  }));
  if (entry.file.previewUrl !== null) URL.revokeObjectURL(entry.file.previewUrl);
  releaseAttachmentUpload(entry.file.id);
}

async function save(entry: PendingNoteFile, attachmentId: string) {
  const { environmentId, note, file } = entry;
  change(file.id, { saving: true });
  const result = await updateNote(environmentId, {
    ...note,
    addAttachmentIds: [attachmentId],
    addAttachmentNames: [file.name],
  });
  if (!result.saved) {
    change(file.id, { saving: false, failure: { cause: result.cause } });
    return;
  }
  await reread(environmentId, note.key);
  // Signed URLs are cached by note and name, so one minted for a removed namesake would be reused.
  appAtomRegistry.refresh(
    assetEnvironment.createUrl({
      environmentId,
      input: { resource: noteAttachmentResource(note, file.name) },
    }),
  );
  drop(entry);
}

function saveUploaded() {
  for (const { file, environmentId } of useNoteFileStore.getState().pending) {
    const entry = useNoteFileStore.getState().pending.find((other) => other.file.id === file.id);
    if (!entry || entry.saving || entry.failure !== null) continue;
    const upload = readAttachmentUpload(file.id);
    if (upload?.status === "ready" && upload.environmentId === environmentId) {
      void save(entry, upload.attachmentId);
    }
  }
}

useAttachmentUploadStore.subscribe(saveUploaded);

export function addNoteFiles(
  environmentId: EnvironmentId,
  note: IssueRef,
  files: ReadonlyArray<StagedNoteFile>,
) {
  useNoteFileStore.setState(({ pending }) => ({
    pending: [
      ...pending,
      ...files.map((file) => ({ file, environmentId, note, saving: false, failure: null })),
    ],
  }));
  for (const image of files) startAttachmentUpload({ environmentId, image });
}

export function retryNoteFile(entry: PendingNoteFile) {
  if (entry.failure === null) {
    retryAttachmentUpload({ environmentId: entry.environmentId, image: entry.file });
    return;
  }
  change(entry.file.id, { failure: null });
  saveUploaded();
}

export function discardNoteFile(entry: PendingNoteFile) {
  if (!entry.saving) drop(entry);
}

/** Removes a saved file from the note that keeps it, and rereads the note being looked at. */
export async function removeNoteFile(
  environmentId: EnvironmentId,
  keeper: IssueRef,
  name: string,
  shownKey: string,
) {
  const id = noteFileId(environmentId, keeper.key, name);
  if (useNoteFileStore.getState().removing.has(id)) return { saved: true } as const;
  useNoteFileStore.setState(({ removing }) => ({ removing: new Set(removing).add(id) }));
  const result = await updateNote(environmentId, { ...keeper, removeAttachmentNames: [name] });
  if (result.saved) await reread(environmentId, shownKey);
  useNoteFileStore.setState(({ removing }) => {
    const next = new Set(removing);
    next.delete(id);
    return { removing: next };
  });
  return result;
}
