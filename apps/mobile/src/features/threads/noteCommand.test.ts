import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import { NoteError, type NoteAddInput } from "@t3tools/contracts/note";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";

import { newestMessageId, readNoteCommand, saveNote } from "./noteCommand";

const ref = (kind: string, label: string) =>
  formatComposerContextReference({
    kind,
    contextId: ComposerContextId.make("ctx-1"),
    label,
  });

describe("readNoteCommand", () => {
  it.each([
    ["a note", "/note fix the header", "fix the header", false, false],
    ["a flag", "/flag login is broken", "login is broken", true, false],
    ["no words", "/flag", "", true, false],
    ["an image before it", `${ref("image", "a.png")} /flag broken`, "broken", true, false],
    ["a file after it", `/note see the log ${ref("file", "log.txt")}`, "see the log", false, false],
    ["only an image", `/note ${ref("image", "a.png")}`, "", false, false],
    ["a mentioned thread", `/note like ${ref("thread", "Auth")}`, "like Auth", false, false],
    ["terminal output", `/note look ${ref("terminal", "zsh")}`, "look zsh", false, true],
    ["a review comment", `/note ${ref("review-comment", "x.ts")}`, "x.ts", false, true],
  ])("reads %s", (_, text, said, flag, hasOtherContext) => {
    expect(readNoteCommand(text)).toEqual({ said, flag, hasOtherContext });
  });

  it.each(["hello", "/side why", "say /note later", "/notes x"])("ignores %s", (text) => {
    expect(readNoteCommand(text)).toBeNull();
  });
});

const message = (
  id: string,
  second: number,
  overrides: { readonly role?: "assistant" | "system"; readonly text?: string } = {},
) => ({
  id: MessageId.make(id),
  role: "user" as const,
  text: id,
  attachments: [],
  createdAt: DateTime.makeUnsafe(second * 1_000),
  ...overrides,
});

describe("newestMessageId", () => {
  it("takes the latest user or assistant message that shows something", () => {
    expect(
      newestMessageId([
        message("late", 3, { role: "assistant" }),
        message("early", 1),
        message("system", 5, { role: "system" }),
        message("empty", 4, { text: " " }),
      ]),
    ).toBe("late");
    expect(newestMessageId(undefined)).toBeUndefined();
  });
});

const failure = (cause: Cause.Cause<unknown>) => AsyncResult.failure<unknown, unknown>(cause);

function run(overrides: Partial<Parameters<typeof saveNote>[0]> = {}) {
  const add = vi.fn(
    async (
      _input: NoteAddInput,
    ): Promise<AsyncResult.Success<unknown, unknown> | ReturnType<typeof failure>> =>
      AsyncResult.success(null),
  );
  const upload = vi.fn(async (): Promise<ReadonlyArray<string> | null> => ["up-1"]);
  const input = {
    command: { said: "fix it", flag: true, hasOtherContext: false },
    threadId: ThreadId.make("thread-1"),
    messages: [message("newest", 1)],
    connected: true,
    attachments: [],
    upload,
    add,
    ...overrides,
  };
  return { add: input.add, upload: input.upload, outcome: saveNote(input) };
}

describe("saveNote", () => {
  it("saves the words with the thread and its newest message", async () => {
    const { add, upload, outcome } = run();
    expect(await outcome).toEqual({ _tag: "Saved" });
    expect(vi.mocked(add).mock.calls).toEqual([
      [{ said: "fix it", flag: true, threadId: "thread-1", messageId: "newest" }],
    ]);
    expect(upload).not.toHaveBeenCalled();
  });

  it("sends the attachments with the note", async () => {
    const { add, outcome } = run({ messages: [], attachments: [{ name: "a.png" }] });
    expect(await outcome).toEqual({ _tag: "Saved" });
    expect(vi.mocked(add).mock.calls).toEqual([
      [
        {
          said: "fix it",
          flag: true,
          threadId: "thread-1",
          attachmentIds: ["up-1"],
          attachmentNames: ["a.png"],
        },
      ],
    ]);
  });

  it.each([
    ["MissingWords", { command: { said: "", flag: false, hasOtherContext: false } }],
    ["OtherContext", { command: { said: "x", flag: false, hasOtherContext: true } }],
    ["TooManyAttachments", { attachments: Array.from({ length: 21 }, () => ({ name: "a" })) }],
    ["NotConnected", { connected: false }],
  ] as const)("refuses with %s before uploading or saving", async (tag, overrides) => {
    const { add, upload, outcome } = run(overrides);
    expect(await outcome).toEqual({ _tag: tag });
    expect(upload).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it("saves nothing when the upload fails or the draft moved on", async () => {
    const error = new Error("upload broke");
    const failed = run({
      attachments: [{ name: "a" }],
      upload: async () => Promise.reject(error),
    });
    expect(await failed.outcome).toEqual({ _tag: "Failed", error });
    expect(failed.add).not.toHaveBeenCalled();

    const abandoned = run({ attachments: [{ name: "a" }], upload: async () => null });
    expect(await abandoned.outcome).toEqual({ _tag: "Abandoned" });
    expect(abandoned.add).not.toHaveBeenCalled();
  });

  const refused = new NoteError({ reason: "failed", detail: "The disk is full." });
  it.each([
    [
      "a server without notes",
      Cause.die("Unknown request tag: notes.add"),
      { _tag: "ServerTooOld" },
    ],
    ["another defect", Cause.die("boom"), { _tag: "OutcomeUnknown" }],
    ["an interrupted call", Cause.interrupt(1), { _tag: "Abandoned" }],
    ["a refusal", Cause.fail(refused), { _tag: "Failed", error: refused }],
  ])("reports %s", async (_, cause, expected) => {
    const { outcome } = run({ add: async () => failure(cause) });
    expect(await outcome).toEqual(expected);
  });
});
