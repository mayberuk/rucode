import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { NoteError, type Note, type NoteAddInput } from "@t3tools/contracts/note";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import {
  answerRpc,
  dispatchedCommands,
  dropConnection,
  ENVIRONMENT_ID,
  installFakeDriver,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { act, fakeTimers } from "../../../test/render";

await installFakeDriver();
const { openApp } = await import("../../../test/openApp");
// Loaded here so the first test does not spend its time limit loading the chat view.
await import("~/components/ChatView");
const { appAtomRegistry } = await import("~/rpc/atomRegistry");
const { DraftId, useComposerDraftStore } = await import("~/composerDraftStore");

const NOW = "2026-12-25T12:00:00.000Z";

const savedNote = ({ said, flag }: NoteAddInput): Note => ({
  key: "saved",
  title: said,
  said,
  body: "",
  status: "open",
  someday: false,
  filling: true,
  repository: null,
  attachments: [],
  source: null,
  also: [],
  writeUp: null,
  ask: null,
  history: [{ at: NOW, event: "opened" }],
  comesBack: null,
  skips: 0,
  skippedOn: null,
  flag,
  blocks: null,
  joined: null,
  repeatOf: null,
  brokeAgain: null,
  picked: null,
  built: null,
  created: NOW,
  updated: NOW,
  closedAt: null,
});

const insertText = (text: string) => cdp().send("Input.insertText", { text });
const editor = () => page.getByTestId("composer-editor");
const editorText = () => editor().element().textContent;
const send = () => userEvent.keyboard("{Enter}");
const sentCommands = () =>
  dispatchedCommands().filter((command) => command.type !== "thread.visit");

async function type(text: string) {
  await userEvent.click(editor());
  await insertText(text);
}

/** A server that takes notes, answering each add with `answer`. */
function fakeNotes(
  thread: FakeThread | null,
  answer: (input: NoteAddInput) => Effect.Effect<Note, NoteError> = (input) =>
    Effect.succeed(savedNote(input)),
  otherThreads: ReadonlyArray<FakeThread> = [],
) {
  appAtomRegistry.reset();
  const added: NoteAddInput[] = [];
  const environment = installFakeEnvironment(thread ? [thread, ...otherThreads] : [], {
    acceptCommands: true,
  });
  const rpc = answerRpc(WS_METHODS.notesAdd, (input: NoteAddInput) => {
    added.push(input);
    return answer(input);
  });
  return {
    added,
    [Symbol.dispose]: () => {
      rpc[Symbol.dispose]();
      appAtomRegistry.reset();
      environment[Symbol.dispose]();
    },
  };
}

async function openThread(thread: FakeThread) {
  await page.viewport(1400, 900);
  await using stack = new AsyncDisposableStack();
  const app = stack.use(await openApp(`/${ENVIRONMENT_ID}/${thread.id}`));
  await expect.element(page.getByText(`${thread.id}: question 0`).first()).toBeVisible();
  stack.move();
  return app;
}

/** Takes any file the composer uploads, naming it `note-upload`. */
function fakeUploads() {
  const stack = new DisposableStack();
  stack.use(
    answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
      Effect.succeed({ attachmentId: "note-upload", relativeUrl: "/upload", expiresAt: 0 }),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.assetsCreateUrl, () =>
      Effect.succeed({ relativeUrl: "/note-upload", expiresAt: 0 }),
    ),
  );
  stack.use(vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200));
  stack.use(
    vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (this: XMLHttpRequest) {
      queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
    }),
  );
  return stack;
}

async function paste(file: File) {
  const clipboardData = new DataTransfer();
  clipboardData.items.add(file);
  await userEvent.click(editor());
  editor()
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
}

const png = () =>
  new File(
    [
      Uint8Array.from(
        atob(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
        ),
        (character) => character.charCodeAt(0),
      ),
    ],
    "shot.png",
    { type: "image/png" },
  );

it.each([
  ["/note the sidebar flickers", false, "Saved"],
  ["/flag the sidebar flickers", true, "Saved to notes. Not sent to the agent."],
])("saves %s with its thread, starts no turn and offers the note", async (words, flag, said) => {
  const thread = threadWithHistory(`note-saved-${flag}`, 1);
  using notes = fakeNotes(thread);
  await using app = await openThread(thread);

  await type(words);
  await send();

  await expect.element(page.getByText(said, { exact: true })).toBeVisible();
  expect(notes.added).toEqual([{ said: "the sidebar flickers", flag, threadId: thread.id }]);
  expect(editorText()).toBe("");
  expect(sentCommands()).toEqual([]);

  await userEvent.click(page.getByRole("button", { name: "Open note" }));
  await vi.waitFor(() => expect(app.router.state.location.pathname).toBe("/notes"));
  expect(app.router.state.location.search).toMatchObject({
    key: "saved",
    environmentId: ENVIRONMENT_ID,
    projectId: PROJECT_ID,
  });
});

it.each([
  ["/not", "Save a note", "/note "],
  ["/fla", "Flag something broken", "/flag "],
])("offers %s in the command menu as %s and inserts %s", async (typed, label, inserted) => {
  const thread = threadWithHistory(`note-menu-${typed.slice(1)}`, 1);
  using notes = fakeNotes(thread);
  await using _app = await openThread(thread);

  await type(typed);
  await userEvent.click(page.getByRole("option", { name: new RegExp(label) }));

  await vi.waitFor(() => expect(editorText()).toBe(inserted));
  expect(notes.added).toEqual([]);
  expect(sentCommands()).toEqual([]);
});

describe("while the server has not answered", () => {
  async function sendUnanswered(name: string) {
    const thread = threadWithHistory(name, 1);
    const answered = Promise.withResolvers<void>();
    await using stack = new AsyncDisposableStack();
    const notes = stack.use(
      fakeNotes(thread, (input) =>
        Effect.promise(() => answered.promise).pipe(Effect.as(savedNote(input))),
      ),
    );
    stack.use(await openThread(thread));
    await type("/note the sidebar flickers");
    await send();
    await vi.waitFor(() => expect(notes.added).toHaveLength(1));
    const opened = stack.move();
    return {
      notes,
      answer: () => answered.resolve(),
      [Symbol.asyncDispose]: () => opened.disposeAsync(),
    };
  }

  it("keeps the words, and saves them once however often Enter is pressed", async () => {
    await using pending = await sendUnanswered("note-held");

    await send();
    expect(editorText()).toBe("/note the sidebar flickers");

    pending.answer();
    await expect.element(page.getByText("Saved", { exact: true })).toBeVisible();
    expect(editorText()).toBe("");
    expect(pending.notes.added).toHaveLength(1);
  });

  it("leaves a draft that changed meanwhile", async () => {
    await using pending = await sendUnanswered("note-changed");

    await type(" and jumps");
    pending.answer();

    await expect.element(page.getByText("Saved", { exact: true })).toBeVisible();
    expect(editorText()).toBe("/note the sidebar flickers and jumps");
  });
});

it.each(["/note ", "/flag "])("keeps %s with no words and saves nothing", async (words) => {
  const thread = threadWithHistory(`note-empty-${words.slice(1, 5)}`, 1);
  using notes = fakeNotes(thread);
  await using _app = await openThread(thread);

  await type(words);
  await send();

  await expect
    .element(page.getByText("Write what to save after the command.", { exact: true }))
    .toBeVisible();
  expect(editorText()).toBe(words);
  expect(notes.added).toEqual([]);
  expect(sentCommands()).toEqual([]);
});

it("keeps a draft that holds more than words and images", async () => {
  using _uploads = fakeUploads();
  const thread = threadWithHistory("note-other-content", 1);
  using notes = fakeNotes(thread);
  await using _app = await openThread(thread);
  await paste(new File(["trace"], "trace.log", { type: "text/plain" }));
  await expect.element(page.getByText("trace.log").first()).toBeVisible();

  await type("/note the log shows it");
  await send();

  await expect
    .element(
      page.getByText(
        "A note holds words and images only. Remove the other attachments, then send again.",
        { exact: true },
      ),
    )
    .toBeVisible();
  expect(editorText()).toContain("/note the log shows it");
  expect(notes.added).toEqual([]);
  expect(sentCommands()).toEqual([]);
});

it("saves an attached image with the words and not the reference to it", async () => {
  using _uploads = fakeUploads();
  const thread = threadWithHistory("note-image", 1);
  using notes = fakeNotes(thread);
  await using _app = await openThread(thread);
  await paste(png());
  await expect.element(page.getByRole("img", { name: "shot.png" }).first()).toBeVisible();

  await type("/note the button is cut off");
  await send();

  await expect.element(page.getByText("Saved", { exact: true })).toBeVisible();
  expect(notes.added).toEqual([
    {
      said: "the button is cut off",
      flag: false,
      threadId: thread.id,
      attachmentIds: ["note-upload"],
      attachmentNames: ["shot.png"],
    },
  ]);
  await expect.element(page.getByRole("img", { name: "shot.png" })).not.toBeInTheDocument();
  expect(sentCommands()).toEqual([]);
});

it("keeps the draft and the image when the image cannot be uploaded", async () => {
  using _uploads = fakeUploads();
  using _status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(500);
  const thread = threadWithHistory("note-upload-failed", 1);
  using notes = fakeNotes(thread);
  await using _app = await openThread(thread);
  await paste(png());
  await expect.element(page.getByRole("img", { name: "shot.png" }).first()).toBeVisible();

  await type("/note the button is cut off");
  await send();

  await expect.element(page.getByText("Note not saved", { exact: true })).toBeVisible();
  expect(editorText()).toContain("/note the button is cut off");
  await expect.element(page.getByRole("img", { name: "shot.png" }).first()).toBeVisible();
  expect(notes.added).toEqual([]);
  expect(sentCommands()).toEqual([]);
});

it("saves from a draft chat without a link", async () => {
  using notes = fakeNotes(null);
  const draftId = DraftId.make("draft-note");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-note-draft"),
    });
  await page.viewport(1400, 900);
  await using app = await openApp(`/draft/${draftId}`);
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  await type("/note try this later");
  await send();

  await expect.element(page.getByText("Saved", { exact: true })).toBeVisible();
  expect(notes.added).toEqual([{ said: "try this later", flag: false }]);
  expect(app.router.state.location.pathname).toBe(`/draft/${draftId}`);
  expect(sentCommands()).toEqual([]);
});

it("keeps a refused draft, shows why, and saves it when sent again", async () => {
  const thread = threadWithHistory("note-refused", 1);
  let refuse = true;
  using notes = fakeNotes(thread, (input) =>
    refuse
      ? Effect.fail(new NoteError({ reason: "failed", detail: "The disk is full." }))
      : Effect.succeed(savedNote(input)),
  );
  await using _app = await openThread(thread);

  await type("/note do not lose me");
  await send();

  await expect.element(page.getByText("The disk is full.")).toBeVisible();
  expect(editorText()).toBe("/note do not lose me");

  refuse = false;
  await send();

  await expect.element(page.getByText("Saved", { exact: true })).toBeVisible();
  expect(editorText()).toBe("");
  expect(notes.added).toHaveLength(2);
  expect(notes.added[1]).toEqual(notes.added[0]);
});

it("puts words the draft no longer holds back into the thread left when saving fails", async () => {
  const thread = threadWithHistory("note-left", 1);
  const other = threadWithHistory("note-left-other", 1);
  const answered = Promise.withResolvers<void>();
  using notes = fakeNotes(
    thread,
    () =>
      Effect.promise(() => answered.promise).pipe(
        Effect.andThen(
          Effect.fail(new NoteError({ reason: "failed", detail: "The disk is full." })),
        ),
      ),
    [other],
  );
  await using app = await openThread(thread);
  await type("/note said on the way out");
  await send();
  await vi.waitFor(() => expect(notes.added).toHaveLength(1));

  await act(() =>
    app.router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId: ENVIRONMENT_ID, threadId: other.id },
    }),
  );
  await expect.element(page.getByText(`${other.id}: question 0`).first()).toBeVisible();
  const left = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await act(() => useComposerDraftStore.getState().setPrompt(left, "written since"));
  answered.resolve();

  await expect.element(page.getByText("The disk is full.")).toBeVisible();
  expect(useComposerDraftStore.getState().getComposerDraft(left)?.prompt).toBe(
    "/note said on the way out written since",
  );
  expect(editorText()).toBe("");
});

it("keeps the draft and says it may be saved when the server never answers", async () => {
  const thread = threadWithHistory("note-unanswered", 1);
  using notes = fakeNotes(thread, () => Effect.never);
  await using _app = await openThread(thread);
  await type("/note maybe saved");
  {
    using _timers = fakeTimers();
    await send();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
  }

  await expect
    .element(page.getByText("The server did not answer. The note may already be saved."))
    .toBeVisible();
  expect(editorText()).toBe("/note maybe saved");
  expect(notes.added).toHaveLength(1);
});

it("keeps the draft and says so while the server is not connected", async () => {
  const thread = threadWithHistory("note-offline", 1);
  using notes = fakeNotes(thread);
  await using _app = await openThread(thread);
  await type("/note written offline");
  using _offline = await dropConnection();
  await expect.element(page.getByText(/Reconnect|disconnected|offline/i).first()).toBeVisible();

  await send();

  await expect
    .element(page.getByText("Reconnecting to the environment. Try again once it is connected."))
    .toBeVisible();
  expect(editorText()).toBe("/note written offline");
  expect(notes.added).toEqual([]);
});

it("treats the command as the answer while a question waits", async () => {
  const history = threadWithHistory("note-question", 1);
  const requestId = RuntimeRequestId.make("note-question");
  const nodeId = NodeId.make("note-question-node");
  const at = history.items[1]!.updatedAt;
  const thread: FakeThread = {
    ...history,
    runtimeRequests: [
      {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt: at,
        resolvedAt: null,
      },
    ],
    items: [
      ...history.items,
      {
        id: TurnItemId.make("note-question-card"),
        threadId: history.id,
        runId: null,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "running",
        title: null,
        startedAt: at,
        completedAt: null,
        updatedAt: at,
        type: "user_input_request",
        requestId,
        questions: [{ id: "scope", header: "Scope", question: "Which scope?", options: [] }],
      },
    ],
  };
  using notes = fakeNotes(thread);
  await using _app = await openThread(thread);
  await expect.element(page.getByText("Which scope?", { exact: true }).first()).toBeVisible();

  await type("/note keep this scope");
  await send();

  await vi.waitFor(() =>
    expect(sentCommands()).toEqual([
      expect.objectContaining({
        type: "runtime-request.respond",
        requestId,
        answers: { scope: "/note keep this scope" },
      }),
    ]),
  );
  expect(notes.added).toEqual([]);
});

it("treats the command as the reply to a waiting approval", async () => {
  const history = threadWithHistory("note-approval", 1);
  const requestId = RuntimeRequestId.make("note-approval");
  const nodeId = NodeId.make("note-approval-node");
  const at = history.items[1]!.updatedAt;
  const thread: FakeThread = {
    ...history,
    runtimeRequests: [
      {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "command",
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId: ProviderSessionId.make("note-approval-session"),
        },
        createdAt: at,
        resolvedAt: null,
      },
    ],
    items: [
      ...history.items,
      {
        id: TurnItemId.make("note-approval-card"),
        threadId: history.id,
        runId: null,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "running",
        title: null,
        startedAt: at,
        completedAt: null,
        updatedAt: at,
        type: "approval_request",
        requestId,
        requestKind: "command",
        prompt: "rm build",
      },
    ],
  };
  using notes = fakeNotes(thread);
  await using _app = await openThread(thread);
  await expect.element(page.getByText("rm build").first()).toBeVisible();

  await type("/note use vp instead");
  await send();

  await vi.waitFor(() =>
    expect(sentCommands()).toContainEqual(
      expect.objectContaining({
        type: "runtime-request.respond",
        requestId,
        decision: "decline",
      }),
    ),
  );
  await vi.waitFor(() =>
    expect(sentCommands()).toContainEqual(
      expect.objectContaining({ type: "message.dispatch", text: "/note use vp instead" }),
    ),
  );
  expect(notes.added).toEqual([]);
});
