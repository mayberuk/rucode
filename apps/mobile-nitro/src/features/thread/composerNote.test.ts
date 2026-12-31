import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { NoteError } from "@t3tools/contracts/note";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { m } from "gt-i18n";
import { expect, it, vi } from "vite-plus/test";

import { sendNoteCommand } from "./composerNote.ts";

type SendInput = Parameters<typeof sendNoteCommand>[0];
type AddResult = Awaited<ReturnType<SendInput["add"]>>;

const file = { id: "att-1", name: "log.txt" };

/** Presses send over a composer holding `typed` and one file. */
function press(typed: string, overrides: Partial<SendInput> = {}) {
  let draft = { text: typed, attachments: [file] };
  const add = vi.fn<SendInput["add"]>(async () => AsyncResult.success(null));
  const alerts: Array<[string, string]> = [];
  const toasts: Array<string> = [];
  const sent = sendNoteCommand({
    text: typed.trim(),
    typed,
    queuedEdit: false,
    threadCommand: true,
    threadId: ThreadId.make("thread-1"),
    messages: () => [
      {
        id: MessageId.make("newest"),
        role: "assistant",
        text: "Done",
        attachments: [],
        createdAt: DateTime.makeUnsafe(1_000),
      },
    ],
    connected: true,
    attachments: draft.attachments,
    upload: async () => ["up-1"],
    add,
    draft: () => draft,
    clear: () => {
      draft = { text: "", attachments: [] };
    },
    alert: (title, detail) => alerts.push([title, detail]),
    toast: (message) => toasts.push(message),
    m,
    ...overrides,
  });
  return {
    add,
    alerts,
    toasts,
    sent,
    composer: () => ({ text: draft.text, files: draft.attachments.map(({ id }) => id) }),
    type: (text: string) => {
      draft = { ...draft, text };
    },
  };
}

it.each([
  ["/note", "Saved"],
  ["/flag", "Saved to notes. Not sent to the agent."],
])(
  "saves %s with the thread link, holding the composer until it is saved",
  async (command, notice) => {
    const saving = Promise.withResolvers<AddResult>();
    const asked = Promise.withResolvers<void>();
    const add = vi.fn<SendInput["add"]>(() => {
      asked.resolve();
      return saving.promise;
    });
    const { sent, composer, alerts, toasts } = press(`${command} fix the header`, { add });
    await asked.promise;

    expect(add.mock.calls).toEqual([
      [
        {
          said: "fix the header",
          flag: command === "/flag",
          threadId: "thread-1",
          messageId: "newest",
          attachmentIds: ["up-1"],
          attachmentNames: ["log.txt"],
        },
      ],
    ]);
    expect(composer()).toEqual({ text: `${command} fix the header`, files: ["att-1"] });
    expect(toasts).toEqual([]);

    saving.resolve(AsyncResult.success(null));
    await sent;

    expect(composer()).toEqual({ text: "", files: [] });
    expect(toasts).toEqual([notice]);
    expect(alerts).toEqual([]);
  },
);

it("keeps what was typed while the note was saving", async () => {
  const saving = Promise.withResolvers<AddResult>();
  const { sent, composer, type } = press("/note first", { add: () => saving.promise });
  type("/note first and more");
  saving.resolve(AsyncResult.success(null));
  await sent;

  expect(composer()).toEqual({ text: "/note first and more", files: ["att-1"] });
});

const failure = (cause: Cause.Cause<unknown>): AddResult => AsyncResult.failure(cause);
const refused = new NoteError({ reason: "failed", detail: "The disk is full." });

it.each<[string, string, Partial<SendInput>, string, string]>([
  ["/note has no words", "/note", {}, "Save a note", "Type the words after /note, then send it."],
  [
    "/flag has no words",
    "/flag ",
    {},
    "Flag something broken",
    "Type the words after /flag, then send it.",
  ],
  [
    "not connected",
    "/note x",
    { connected: false },
    "Note not saved",
    "Connect to the server, then send it again.",
  ],
  [
    "the upload fails",
    "/note x",
    { upload: async () => Promise.reject(new Error("Upload broke.")) },
    "Note not saved",
    "Upload broke.",
  ],
  [
    "the server refuses",
    "/note x",
    { add: async () => failure(Cause.fail(refused)) },
    "Note not saved",
    "The disk is full.",
  ],
  [
    "the server is too old",
    "/flag x",
    { add: async () => failure(Cause.die("Unknown request tag: notes.add")) },
    "Note not saved",
    "Update this environment's RuCode server to save notes.",
  ],
  [
    "the outcome is unknown",
    "/note x",
    { add: async () => failure(Cause.die("socket closed")) },
    "Note not confirmed",
    "Could not confirm the note was saved. It may already be in your notes.",
  ],
])(
  "takes the send, keeps the composer and says why when %s",
  async (_, typed, overrides, title, detail) => {
    const { sent, composer, alerts, toasts } = press(typed, overrides);
    expect(sent).not.toBeNull();
    await sent;

    expect(composer()).toEqual({ text: typed, files: ["att-1"] });
    expect(alerts).toEqual([[title, detail]]);
    expect(toasts).toEqual([]);
  },
);

it.each(["/note x", "/flag x"])("refuses %s as a queued message's new text", async (typed) => {
  const { add, sent, composer, alerts } = press(typed, { queuedEdit: true, threadCommand: false });
  expect(sent).not.toBeNull();
  await sent;

  expect(add).not.toHaveBeenCalled();
  expect(composer()).toEqual({ text: typed, files: ["att-1"] });
  expect(alerts).toEqual([
    [
      "Queued message not updated",
      "A queued message can't be saved as a note. Remove /note or /flag to save it.",
    ],
  ]);
});

it.each<[string, string, Partial<SendInput>]>([
  ["an ordinary message", "fix the header", {}],
  ["a command that answers an approval", "/note no", { threadCommand: false }],
])("leaves %s to the thread's send", (_, typed, overrides) => {
  const { add, sent } = press(typed, overrides);
  expect(sent).toBeNull();
  expect(add).not.toHaveBeenCalled();
});
