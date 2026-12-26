import {
  formatComposerContextReference,
  toComposerContextId,
} from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import type { ComposerThreadDraftState } from "../../composerDraftStore";
import { decideNoteCommand } from "./noteCommand";

const emptyDraft = {
  prompt: "",
  images: [],
  files: [],
  persistedAttachments: [],
  terminalContexts: [],
  previewAnnotations: [],
  reviewComments: [],
  threadContexts: [],
  environmentContexts: [],
  slackContexts: [],
  noteContexts: [],
  replyTo: null,
} as unknown as ComposerThreadDraftState;

const image = formatComposerContextReference({
  kind: "image",
  contextId: toComposerContextId("image_1"),
  label: "shot.png",
});

const decide = (prompt: string, overrides: Partial<Parameters<typeof decideNoteCommand>[0]> = {}) =>
  decideNoteCommand({
    prompt,
    editingQueuedMessage: false,
    answeringQuestion: false,
    approvalWaiting: false,
    draft: emptyDraft,
    ...overrides,
  });

describe("decideNoteCommand", () => {
  it.each([
    ["/note the build is slow", { kind: "save", said: "the build is slow", flag: false }],
    ["/flag the build broke", { kind: "save", said: "the build broke", flag: true }],
    [`${image} /note see this`, { kind: "save", said: "see this", flag: false }],
    [`/flag broken ${image}`, { kind: "save", said: "broken", flag: true }],
    ["/note", { kind: "no-words" }],
    ["/flag   ", { kind: "no-words" }],
    [`/note ${image}`, { kind: "no-words" }],
    ["/notes are here", null],
    ["please /note this", null],
  ])("reads %j", (prompt, expected) => {
    expect(decide(prompt)).toEqual(expected);
  });

  it.each([
    ["a queued message is being edited", { editingQueuedMessage: true }],
    ["a question waits for an answer", { answeringQuestion: true }],
    ["an approval waits", { approvalWaiting: true }],
  ])("leaves the text alone while %s", (_case, overrides) => {
    expect(decide("/note keep this", overrides)).toBeNull();
  });

  it.each([
    ["a file", "file", { files: [{}] }],
    ["a note chip", "note", { noteContexts: [{}] }],
    ["a thread chip", "thread", { threadContexts: [{}] }],
    ["a terminal context", "terminal", { terminalContexts: [{}] }],
  ] as const)("refuses to save beside %s attached first", (_case, kind, extra) => {
    const reference = formatComposerContextReference({
      kind,
      contextId: toComposerContextId(`${kind}_1`),
      label: kind,
    });
    const draft = { ...emptyDraft, ...extra } as unknown as ComposerThreadDraftState;
    expect(decide(`${reference} /note keep this`, { draft })).toEqual({ kind: "other-content" });
  });

  it("refuses to save beside a quoted reply", () => {
    const draft = { ...emptyDraft, replyTo: {} } as unknown as ComposerThreadDraftState;
    expect(decide("/note keep this", { draft })).toEqual({ kind: "other-content" });
  });

  it("saves beside an attached image", () => {
    const draft = {
      ...emptyDraft,
      images: [{}],
      persistedAttachments: [{}],
    } as unknown as ComposerThreadDraftState;
    expect(decide("/note keep this", { draft })).toEqual({
      kind: "save",
      said: "keep this",
      flag: false,
    });
  });
});
