import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";

import type { AttachmentUploadState } from "~/lib/attachmentUploadState";

import {
  hasUnsavedNoteContent,
  noteFileStatus,
  noteSaveBlock,
  resolveNoteCaptureTarget,
  summarizeNoteUploads,
  type NoteUploadSummary,
} from "./noteCapture.logic";

const laptop = EnvironmentId.make("laptop");
const vps = EnvironmentId.make("vps");
const web = ProjectId.make("web");
const api = ProjectId.make("api");

const ready = (attachmentId: string, environmentId = laptop): AttachmentUploadState => ({
  status: "ready",
  environmentId,
  attachmentId,
});
const failed = (environmentId = laptop): AttachmentUploadState => ({
  status: "failed",
  environmentId,
  reason: "Upload failed",
});
const uploading = (environmentId = laptop): AttachmentUploadState => ({
  status: "uploading",
  environmentId,
  progress: 0.5,
});

const noUploads: NoteUploadSummary = {
  uploading: 0,
  failedIds: [],
  attachmentIds: [],
  attachmentNames: [],
};

describe("resolveNoteCaptureTarget", () => {
  const environments = [
    { environmentId: laptop, supportsIssues: false },
    { environmentId: vps, supportsIssues: true },
  ];
  const projects = [
    { environmentId: laptop, projectId: web },
    { environmentId: vps, projectId: api },
  ];

  it("keeps the current thread's project when its environment supports issues", () => {
    const current = { environmentId: vps, projectId: api };
    expect(resolveNoteCaptureTarget({ current, environments, projects })).toEqual({
      status: "ready",
      target: current,
    });
  });

  it("is unavailable for the current thread's environment while it cannot hold notes, not moved to another", () => {
    const current = { environmentId: laptop, projectId: web };
    expect(resolveNoteCaptureTarget({ current, environments, projects })).toEqual({
      status: "unavailable",
      environmentId: laptop,
    });
  });

  it("targets the current thread's project again once its environment can hold notes", () => {
    const current = { environmentId: laptop, projectId: web };
    expect(
      resolveNoteCaptureTarget({
        current,
        environments: environments.map((env) => ({ ...env, supportsIssues: true })),
        projects,
      }),
    ).toEqual({ status: "ready", target: current });
  });

  it("moves to a supporting environment when the current thread's environment is not known", () => {
    const current = { environmentId: EnvironmentId.make("gone"), projectId: web };
    expect(resolveNoteCaptureTarget({ current, environments, projects })).toEqual({
      status: "ready",
      target: { environmentId: vps, projectId: api },
    });
  });

  it("uses a supporting environment when there is no current thread", () => {
    expect(resolveNoteCaptureTarget({ current: null, environments, projects })).toEqual({
      status: "ready",
      target: { environmentId: vps, projectId: api },
    });
  });

  it("skips a supporting environment that has no project", () => {
    const resolution = resolveNoteCaptureTarget({
      current: null,
      environments: [
        { environmentId: laptop, supportsIssues: true },
        { environmentId: vps, supportsIssues: true },
      ],
      projects: [{ environmentId: vps, projectId: api }],
    });
    expect(resolution).toEqual({
      status: "ready",
      target: { environmentId: vps, projectId: api },
    });
  });

  it("names no environment when there is no current thread and none supports issues", () => {
    const none = environments.map((env) => ({ ...env, supportsIssues: false }));
    expect(resolveNoteCaptureTarget({ current: null, environments: none, projects })).toEqual({
      status: "unavailable",
      environmentId: null,
    });
    expect(resolveNoteCaptureTarget({ current: null, environments: [], projects: [] })).toEqual({
      status: "unavailable",
      environmentId: null,
    });
  });
});

describe("noteFileStatus", () => {
  it("treats a file with no upload state as still uploading", () => {
    expect(noteFileStatus(undefined, laptop)).toBe("uploading");
  });

  it("reads ready, failed and uploading states of the target environment", () => {
    expect(noteFileStatus(ready("a"), laptop)).toBe("ready");
    expect(noteFileStatus(failed(), laptop)).toBe("failed");
    expect(noteFileStatus(uploading(), laptop)).toBe("uploading");
  });

  it("does not count an upload another environment holds as ready", () => {
    expect(noteFileStatus(ready("a", vps), laptop)).toBe("uploading");
  });
});

describe("summarizeNoteUploads", () => {
  it("lists attachment ids and the files' own names in file order and counts the rest", () => {
    const files = [
      { id: "f1", name: "design-spec.pdf" },
      { id: "f2", name: "broken.png" },
      { id: "f3", name: "Screenshot 2026-12-01.png" },
      { id: "f4", name: "slow.mov" },
    ];
    const summary = summarizeNoteUploads(
      files,
      { f1: ready("att-1"), f2: failed(), f3: ready("att-3"), f4: uploading() },
      laptop,
    );
    expect(summary).toEqual({
      uploading: 1,
      failedIds: ["f2"],
      attachmentIds: ["att-1", "att-3"],
      attachmentNames: ["design-spec.pdf", "Screenshot 2026-12-01.png"],
    });
  });

  it("is settled and empty for a note with no files", () => {
    expect(summarizeNoteUploads([], {}, laptop)).toEqual(noUploads);
  });
});

describe("noteSaveBlock", () => {
  const base = { said: "Fix login", fileCount: 0, saving: false, uploads: noUploads };

  it.each([
    ["words alone", base, null],
    ["an image alone", { ...base, said: "", fileCount: 1 }, null],
    ["neither words nor an image", { ...base, said: "" }, "empty"],
    ["only whitespace", { ...base, said: "  \n " }, "empty"],
    [
      "a save under way, ahead of every other reason",
      { ...base, said: "", saving: true },
      "saving",
    ],
    ["a failed upload", { ...base, uploads: { ...noUploads, failedIds: ["f1"] } }, "upload-failed"],
    ["a running upload", { ...base, uploads: { ...noUploads, uploading: 1 } }, "uploading"],
    [
      "a failed upload beside a running one",
      { ...base, uploads: { ...noUploads, uploading: 1, failedIds: ["f1"] } },
      "upload-failed",
    ],
  ])("reads %s", (_case, input, expected) => {
    expect(noteSaveBlock(input)).toBe(expected);
  });
});

describe("hasUnsavedNoteContent", () => {
  it.each([
    ["", 0, false],
    ["  \n", 0, false],
    ["x", 0, true],
    ["", 1, true],
  ])("reads %j with %i images", (said, fileCount, expected) => {
    expect(hasUnsavedNoteContent({ said, fileCount })).toBe(expected);
  });
});
