import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ISSUE_CREATE_MAX_ATTACHMENTS } from "@t3tools/contracts/issue";

import type { AttachmentUploadState } from "~/lib/attachmentUploadState";

export const NOTES_TRACKER = "notes";

export const NOTE_BODY_MAX = 65_536;
export const NOTE_MAX_FILES = ISSUE_CREATE_MAX_ATTACHMENTS;

export interface NoteCaptureTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}

export type NoteCaptureResolution =
  | { readonly status: "ready"; readonly target: NoteCaptureTarget }
  | { readonly status: "unavailable"; readonly environmentId: EnvironmentId | null };

/**
 * The current thread's project when its environment can hold notes; a known environment that
 * cannot is reported, not replaced, so the note never lands on a machine the user did not mean.
 * Without a current thread (or on an unknown environment) it is the first project of the first
 * environment that can. Every project carries the notes tracker, so the project only routes.
 */
export function resolveNoteCaptureTarget(input: {
  readonly current: NoteCaptureTarget | null;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly supportsIssues: boolean;
  }>;
  readonly projects: ReadonlyArray<NoteCaptureTarget>;
}): NoteCaptureResolution {
  const currentEnvironment =
    input.current === null
      ? undefined
      : input.environments.find((env) => env.environmentId === input.current?.environmentId);
  if (input.current && currentEnvironment) {
    return currentEnvironment.supportsIssues
      ? { status: "ready", target: input.current }
      : { status: "unavailable", environmentId: currentEnvironment.environmentId };
  }
  for (const environment of input.environments) {
    if (!environment.supportsIssues) continue;
    const project = input.projects.find(
      (entry) => entry.environmentId === environment.environmentId,
    );
    if (project) {
      return {
        status: "ready",
        target: { environmentId: project.environmentId, projectId: project.projectId },
      };
    }
  }
  return { status: "unavailable", environmentId: null };
}

export type NoteFileStatus = "uploading" | "ready" | "failed";

/** A file whose upload has not started yet counts as uploading, as does one another environment holds. */
export function noteFileStatus(
  upload: AttachmentUploadState | undefined,
  environmentId: EnvironmentId,
): NoteFileStatus {
  if (upload === undefined || upload.environmentId !== environmentId) return "uploading";
  return upload.status === "ready" ? "ready" : upload.status === "failed" ? "failed" : "uploading";
}

export interface NoteUploadSummary {
  readonly uploading: number;
  readonly failedIds: ReadonlyArray<string>;
  readonly attachmentIds: ReadonlyArray<string>;
  /** The files' own names, in the order of `attachmentIds`. */
  readonly attachmentNames: ReadonlyArray<string>;
}

export function summarizeNoteUploads(
  files: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  uploads: Readonly<Record<string, AttachmentUploadState | undefined>>,
  environmentId: EnvironmentId,
): NoteUploadSummary {
  let uploading = 0;
  const failedIds: string[] = [];
  const attachmentIds: string[] = [];
  const attachmentNames: string[] = [];
  for (const file of files) {
    const upload = uploads[file.id];
    const status = noteFileStatus(upload, environmentId);
    if (status === "failed") failedIds.push(file.id);
    else if (status === "uploading") uploading += 1;
    else if (upload?.status === "ready") {
      attachmentIds.push(upload.attachmentId);
      attachmentNames.push(file.name);
    }
  }
  return { uploading, failedIds, attachmentIds, attachmentNames };
}

/** What the uploaded files add to a new note. */
export function noteAttachmentInput({ attachmentIds, attachmentNames }: NoteUploadSummary) {
  return attachmentIds.length > 0 ? { attachmentIds, attachmentNames } : {};
}

export type NoteSaveBlock = "saving" | "empty" | "upload-failed" | "uploading";

export function noteSaveBlock(input: {
  readonly said: string;
  readonly fileCount: number;
  readonly saving: boolean;
  readonly uploads: NoteUploadSummary;
}): NoteSaveBlock | null {
  if (input.saving) return "saving";
  if (!hasUnsavedNoteContent(input)) return "empty";
  if (input.uploads.failedIds.length > 0) return "upload-failed";
  if (input.uploads.uploading > 0) return "uploading";
  return null;
}

export function hasUnsavedNoteContent(input: {
  readonly said: string;
  readonly fileCount: number;
}): boolean {
  return input.said.trim().length > 0 || input.fileCount > 0;
}
