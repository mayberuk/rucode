import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import {
  MessageId,
  NodeId,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  WS_METHODS,
} from "@t3tools/contracts";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { DraftId, readComposerDraftPrompt, useComposerDraftStore } from "~/composerDraftStore";
import {
  addPreparingComposerImages,
  removePreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  rejectPendingCommand,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { act } from "../../test/render";
import { useHeldCommentsStore } from "~/components/chat/comments/heldCommentsStore";
import { useHeldAnswersStore } from "~/components/chat/confirmBlock/heldAnswersStore";
import {
  PNG,
  acceptAttachmentUploads,
  insertText,
  confirmQuestion,
  threadWithConfirmQuestion,
  seedHeldComposerItems,
  messageDispatches,
  mountComposerThread,
  LaunchRefused,
  holdRpc,
} from "../../test/chatViewHarness";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const remoteAnswer = "Already answered from another device";

function threadWithAnsweredQuestion(name: string, interveningAssistant = false) {
  const thread = threadWithConfirmQuestion(name);
  const [user, question] = thread.items;
  if (user?.type !== "user_message" || question?.type !== "assistant_message") {
    throw new Error("Expected a user message and an assistant question");
  }
  const plainAssistant = {
    ...question,
    id: TurnItemId.make(`${name}-plain-assistant`),
    messageId: MessageId.make(`${name}-plain-assistant`),
    ordinal: 2,
    text: "One more detail.",
  };
  const answer = {
    ...user,
    id: TurnItemId.make(`${name}-remote-answer`),
    messageId: MessageId.make(`${name}-remote-answer`),
    ordinal: interveningAssistant ? 3 : 2,
    text: `1. "${remoteAnswer}"`,
  };
  return {
    ...thread,
    items: [user, question, ...(interveningAssistant ? [plainAssistant] : []), answer],
  };
}

it.each(["image only", "text with an image"] as const)(
  "a failed first send (%s) keeps the new draft and lets the user copy any failed message text",
  async (kind) => {
    using _environment = installFakeEnvironment([]);
    const slug = kind.replaceAll(" ", "-");
    const draftId = DraftId.make(`draft-${slug}-refused`);
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
        threadId: ThreadId.make(`thread-${slug}-refused`),
      });
    // A refusal fails at once; an interrupted launch would wait for a reconnect and be resent.
    using launch = holdRpc(
      ORCHESTRATION_V2_WS_METHODS.launchThread,
      Effect.fail(new LaunchRefused()),
    );
    await using _app = await openApp(`/draft/${draftId}`);
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    // The send needs the project, which arrives with the shell snapshot.
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    // Each case starts blank, so the pasted image sits beside the text rather than inline.
    expect(editor.element().textContent).toBe("");
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
    if (kind === "text with an image") await insertText("Describe this");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
    await userEvent.keyboard("next draft");
    await expect.element(editor).toHaveTextContent("next draft");
    launch.release();

    await expect.element(page.getByText("Message not sent")).toBeVisible();
    await expect.element(editor).toHaveTextContent("next draft");
    if (kind === "image only") {
      // With no text there is nothing to copy.
      expect(page.getByText("Copy message", { exact: true }).query()).toBeNull();
      return;
    }

    const copied = new DataTransfer();
    using _copyText = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockImplementation(async (text) => {
        copied.setData("text/plain", text);
      });
    using _copy = vi.spyOn(navigator.clipboard, "write").mockImplementation(async (items) => {
      for (const item of items) {
        for (const type of item.types) {
          const blob = await item.getType(type);
          if (type.startsWith("image/")) copied.items.add(new File([blob], "shot.png", { type }));
          else copied.setData(type, await blob.text());
        }
      }
    });
    await page.getByRole("button", { name: "Copy message", exact: true }).click();
    await vi.waitFor(() => expect(copied.getData("text/plain")).toContain("Describe this"));
    await editor.click();
    await act(() =>
      editor
        .element()
        .dispatchEvent(
          new ClipboardEvent("paste", { clipboardData: copied, bubbles: true, cancelable: true }),
        ),
    );
    expect(editor.element().textContent).toContain("Describe this");
    await vi.waitFor(() =>
      expect(page.getByRole("img", { name: "shot.png" }).elements()).toHaveLength(1),
    );
  },
);

it("a file picked after the phone composer collapses still attaches", async () => {
  const thread = threadWithHistory("thread-40993", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(390, 844);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  await expect.element(page.getByRole("button", { name: "Attach files" })).toBeVisible();
  const input = document.querySelector<HTMLInputElement>(
    'form[data-chat-composer-form] input[type="file"]',
  );
  expect(input).not.toBeNull();

  // Opening the native picker blurs the editor, which collapses the phone composer.
  (editor.element() as HTMLElement).blur();
  await expect.element(page.getByRole("button", { name: "Attach files" })).not.toBeInTheDocument();
  const files = new DataTransfer();
  files.items.add(new File([PNG], "picked.png", { type: "image/png" }));
  input!.files = files.files;
  input!.dispatchEvent(new Event("change", { bubbles: true }));

  await expect.element(page.getByRole("img", { name: "picked.png" })).toBeVisible();
});

it("a stashed prompt ending in a file chip restores with the chip", async () => {
  using _environment = installFakeEnvironment([]);
  const draftId = DraftId.make("draft-28338");
  const drafts = useComposerDraftStore.getState();
  drafts.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("thread-28338"),
  });
  drafts.setPrompt(draftId, "Check [package.json](package.json) ");
  await using _app = await openApp(`/draft/${draftId}`);
  const chip = page.getByRole("button", { name: "Preview package.json" });
  await expect.element(chip).toBeVisible();
  // The stash shortcut is a no-op until the shell snapshot lists the project.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.element(chip).not.toBeInTheDocument();
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");

  await vi.waitFor(() => expect(editor.element().textContent).toContain("Check"));
  expect(editor.element().textContent).not.toContain("[package.json](package.json)");
  await expect.element(chip).toBeVisible();
});

it.each([
  ["comments, answers and text", 2, "Keep the newer option", "  Follow up"],
  ["only one comment", 1, null, ""],
  ["only answers", 0, "Keep the newer option", ""],
  ["comments and answers in an empty editor", 2, "Keep the newer option", ""],
] as const)(
  "sends %s as one message and clears only that thread's held items",
  async (name, commentCount, answer, typed) => {
    const thread = threadWithConfirmQuestion(
      `held-${commentCount}-${answer !== null}-${typed.length}`,
    );
    using _environment = installFakeEnvironment([thread], { acceptCommands: true });
    using held = seedHeldComposerItems(thread, { commentCount, answer });
    using other = seedHeldComposerItems(threadWithConfirmQuestion("held-other-thread"));
    await using _view = await mountComposerThread(thread);

    if (typed) await insertText(typed);
    await userEvent.keyboard("{Enter}");

    const expected =
      name === "comments, answers and text"
        ? `${held.links}\n\n1. "Keep the newer option"\n\n  Follow up`
        : name === "only one comment"
          ? held.links
          : name === "only answers"
            ? '1. "Keep the newer option"'
            : `${held.links}\n\n1. "Keep the newer option"`;
    await vi.waitFor(() => {
      expect(messageDispatches().map(({ threadId, text }) => ({ threadId, text }))).toEqual([
        { threadId: thread.id, text: expected },
      ]);
      expect(held.read()).toEqual({ comments: undefined, answers: undefined });
    });
    expect(other.read()).toEqual(other.initial);
  },
);

it("does not dispatch an empty editor with no sendable held items", async () => {
  const thread = threadWithConfirmQuestion("empty-held-send");
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using held = seedHeldComposerItems(thread, { commentCount: 0, answer: " " });
  await using view = await mountComposerThread(thread);
  const { editor } = view;

  await userEvent.keyboard("{Enter}");

  expect(messageDispatches()).toEqual([]);
  expect(editor.element().textContent).toBe("");
  expect(held.read()).toEqual(held.initial);
});

it("queues the composed message while a turn is running", async () => {
  const history = threadWithConfirmQuestion("queue-held-items");
  const thread = {
    ...history,
    runs: [{ ...history.runs[0]!, status: "running" as const, completedAt: null }],
  };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using held = seedHeldComposerItems(thread);
  await using _view = await mountComposerThread(thread);

  await insertText("After this turn");
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() => {
    expect(
      messageDispatches().map(({ threadId, text, dispatchMode }) => ({
        threadId,
        text,
        dispatchMode,
      })),
    ).toEqual([
      {
        threadId: thread.id,
        text: `${held.links}\n\n1. "Keep the newer option"\n\nAfter this turn`,
        dispatchMode: { type: "queue_after_active" },
      },
    ]);
    expect(held.read()).toEqual({ comments: undefined, answers: undefined });
  });
});

it.each([-1, 0, 1])(
  "validates the composed text at the character limit plus %i",
  async (offset) => {
    const thread = threadWithConfirmQuestion(`held-text-limit-${offset}`);
    using _environment = installFakeEnvironment([thread], { acceptCommands: true });
    using held = seedHeldComposerItems(thread);
    const emptyAnswerPrompt = `${held.links}\n\n1. ""\n\nTyped`;
    const answer = "x".repeat(
      PROVIDER_SEND_TURN_MAX_INPUT_CHARS - emptyAnswerPrompt.length + offset,
    );
    const { messageId, questions } = held.initial.answers!;
    useHeldAnswersStore.getState().update(held.key, messageId, questions, () => ({
      1: { picks: [], edits: {}, text: answer },
    }));
    const beforeSend = held.read();
    await using view = await mountComposerThread(thread);
    const { app, editor } = view;

    await insertText("Typed");
    await userEvent.keyboard("{Enter}");

    if (offset === 1) {
      await expect
        .element(
          app.getByText(
            "Prompt is 1 character over the 120,000-character limit. Shorten or split it before sending.",
          ),
        )
        .toBeVisible();
      expect(messageDispatches()).toEqual([]);
      expect(editor.element().textContent).toBe("Typed");
      expect(held.read()).toEqual(beforeSend);
    } else {
      await vi.waitFor(() => {
        expect(messageDispatches().map(({ text }) => text)).toEqual([
          `${held.links}\n\n1. "${answer}"\n\nTyped`,
        ]);
        expect(held.read()).toEqual({ comments: undefined, answers: undefined });
      });
    }
  },
);

it.each(["Retry this", ""])(
  "keeps both held stores on a rejected send with draft %j",
  async (typed) => {
    const thread = threadWithConfirmQuestion(`held-send-refused-${typed.length}`);
    using _environment = installFakeEnvironment([thread], {
      acceptCommands: true,
      holdCommand: (command) => command.type === "message.dispatch",
    });
    using held = seedHeldComposerItems(thread);
    await using view = await mountComposerThread(thread);
    const { app, editor } = view;

    if (typed) await insertText(typed);
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(messageDispatches().map(({ text }) => text)).toEqual([
        typed
          ? `${held.links}\n\n1. "Keep the newer option"\n\nRetry this`
          : `${held.links}\n\n1. "Keep the newer option"`,
      ]),
    );
    await vi.waitFor(() => expect(editor.element().textContent).toBe(""));
    expect(held.read()).toEqual(held.initial);
    await userEvent.keyboard("{Enter}");
    expect(messageDispatches()).toHaveLength(1);

    await rejectPendingCommand("Rejected by the provider");
    await expect.element(app.getByText("Rejected by the provider")).toBeVisible();
    expect(messageDispatches()).toHaveLength(1);
    expect(editor.element().textContent).toBe(typed);
    expect(held.read()).toEqual(held.initial);
  },
);

it("keeps held items and restores typed text when attachment preparation fails", async () => {
  const thread = threadWithConfirmQuestion("held-attachment-failure");
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using held = seedHeldComposerItems(thread);
  await using view = await mountComposerThread(thread);
  const { app, editor } = view;
  using _uploads = acceptAttachmentUploads();
  using _verify = answerRpc(WS_METHODS.assetsCreateUrl, (input: { attachmentId: string }) => {
    expect(input.attachmentId).toBe("upload-1");
    return Effect.fail(new LaunchRefused());
  });
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(app.getByRole("img", { name: "shot.png" })).toBeVisible();

  await insertText("Retry with the image");
  await userEvent.keyboard("{Enter}");

  await expect
    .element(app.getByText("Attachment 'shot.png' failed to upload.", { exact: true }).first())
    .toBeVisible();
  expect(messageDispatches()).toEqual([]);
  expect(editor.element().textContent).toBe("Retry with the image");
  expect(held.read()).toEqual(held.initial);
});

it("discards edits to accepted answers and sends new and edited comments with the next draft", async () => {
  const thread = threadWithConfirmQuestion("held-send-in-flight");
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using held = seedHeldComposerItems(thread);
  const pending = Promise.withResolvers<void>();
  const sentMessages: Extract<OrchestrationV2Command, { type: "message.dispatch" }>[] = [];
  using _release = { [Symbol.dispose]: pending.resolve };
  using _dispatch = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    (command: OrchestrationV2Command) => {
      if (command.type !== "message.dispatch") return Effect.succeed({ sequence: 1 });
      sentMessages.push(command);
      return sentMessages.length === 1
        ? Effect.promise(() => pending.promise).pipe(Effect.as({ sequence: 2 }))
        : Effect.succeed({ sequence: 3 });
    },
  );
  await using view = await mountComposerThread(thread);
  const { editor } = view;

  await insertText("First draft");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(sentMessages).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        text: `${held.links}\n\n1. "Keep the newer option"\n\nFirst draft`,
        dispatchMode: { type: "start_immediately" },
      }),
    ]),
  );
  const second = held.initial.comments![1]!;
  const heldAnswer = held.initial.answers!;
  const newAnswer = { 1: { picks: [], edits: {}, text: "An updated answer" } };
  const addedCitation = { ...second.citation, comment: "A new comment" };
  const addedId = await act(() => {
    useHeldCommentsStore.getState().update(held.key, second.id, "Updated comment");
    useHeldAnswersStore
      .getState()
      .update(held.key, heldAnswer.messageId, heldAnswer.questions, () => newAnswer);
    return useHeldCommentsStore.getState().add(held.key, addedCitation);
  });
  expect(held.read().answers).toEqual({ ...heldAnswer, answers: newAnswer });
  await insertText("Second draft");
  pending.resolve();

  await vi.waitFor(() =>
    expect(held.read()).toEqual({
      comments: [
        { id: second.id, citation: { ...second.citation, comment: "Updated comment" } },
        { id: addedId, citation: addedCitation },
      ],
      answers: undefined,
    }),
  );
  expect(editor.element().textContent).toBe("Second draft");
  await userEvent.keyboard("{Enter}");

  const secondLink = held.links.split("\n")[1]!;
  await vi.waitFor(() =>
    expect(sentMessages.map(({ text }) => text)).toEqual([
      `${held.links}\n\n1. "Keep the newer option"\n\nFirst draft`,
      [
        secondLink.replace("Check+this+too", "Updated+comment"),
        secondLink.replace("Check+this+too", "A+new+comment"),
      ].join("\n") + "\n\nSecond draft",
    ]),
  );
});

it("drops a held answer when another device answered its question and sends only the typed text", async () => {
  const thread = threadWithAnsweredQuestion("held-answered-elsewhere");
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using held = seedHeldComposerItems(thread, { commentCount: 0 });
  expect(held.initial.answers?.messageId).toBe(
    thread.items.find((item) => item.type === "assistant_message")?.messageId,
  );
  await using _view = await mountComposerThread(thread);

  await vi.waitFor(() => expect(held.read().answers).toBeUndefined());
  await insertText("Follow up");
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(messageDispatches().map(({ threadId, text }) => ({ threadId, text }))).toEqual([
      { threadId: thread.id, text: "Follow up" },
    ]),
  );
});

it.each([
  ["immediately after its question", false],
  ["after an intervening assistant message without questions", true],
] as const)("renders a sent answer %s and makes its question read-only", async (_, intervening) => {
  const thread = threadWithAnsweredQuestion(`answered-question-${intervening}`, intervening);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using view = await mountComposerThread(thread);
  const { app } = view;

  const sentAnswer = app.getByText(remoteAnswer, { exact: true });
  await expect.element(sentAnswer).toBeVisible();
  expect(sentAnswer.element().closest("[data-sent-answer]")?.textContent).toContain(
    confirmQuestion.text,
  );

  const questions = app.getByRole("group", { name: "Questions from the agent" });
  await expect.element(questions.getByText(confirmQuestion.text, { exact: true })).toBeVisible();
  await expect.element(questions.getByRole("textbox")).not.toBeInTheDocument();
  await expect.element(questions.getByRole("button")).not.toBeInTheDocument();
});

it("answers a pending agent question without attaching held comments or answers", async () => {
  const history = threadWithConfirmQuestion("held-during-question");
  const requestId = RuntimeRequestId.make("held-test-question");
  const nodeId = NodeId.make("held-test-question-node");
  const reply = history.items[1]!;
  const thread = {
    ...history,
    runtimeRequests: [
      {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input" as const,
        status: "pending" as const,
        responseCapability: { type: "message" as const },
        createdAt: reply.updatedAt,
        resolvedAt: null,
      },
    ],
    items: [
      ...history.items,
      {
        id: TurnItemId.make("held-test-question-card"),
        threadId: history.id,
        runId: null,
        nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "running" as const,
        title: null,
        startedAt: reply.updatedAt,
        completedAt: null,
        updatedAt: reply.updatedAt,
        type: "user_input_request" as const,
        requestId,
        questions: [{ id: "scope", header: "Scope", question: "Which scope?", options: [] }],
      },
    ],
  };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using held = seedHeldComposerItems(thread);
  await using view = await mountComposerThread(thread);
  const { app, editor } = view;
  await expect.element(app.getByText("Which scope?", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);

  await insertText("Keep this scope");
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(
      dispatchedCommands()
        .filter((command) => command.type !== "thread.visit")
        .map(({ commandId: _commandId, ...command }) => command),
    ).toEqual([
      {
        type: "runtime-request.respond",
        threadId: thread.id,
        requestId,
        answers: { scope: "Keep this scope" },
      },
    ]),
  );
  expect(held.read()).toEqual(held.initial);
});

it("/handoff sends its handoff prompt and leaves held items in the original thread", async () => {
  const thread = threadWithConfirmQuestion("held-during-handoff");
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using held = seedHeldComposerItems(thread);
  await using _view = await mountComposerThread(thread);

  await insertText("/handoff Preserve the draft");
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(messageDispatches().map(({ text }) => text)).toEqual([
      expect.stringMatching(
        /^Hand this work off to a fresh thread that has none of this conversation\.[\s\S]*\n\nNote from the user: Preserve the draft$/,
      ),
    ]),
  );
  const message = messageDispatches()[0]!;
  expect(message.text).not.toContain("t3-citation://");
  expect(message.text).not.toContain("Keep the newer option");
  expect(held.read()).toEqual(held.initial);
});

it("a rejected send leaves the timeline when a new draft was typed meanwhile", async () => {
  const thread = threadWithHistory("rejected-send", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );
  await expect.element(page.getByText("Failed prompt")).toBeVisible();
  await userEvent.keyboard("Next draft");

  await rejectPendingCommand("Attachment 'sample.png' cannot be sent.");

  await expect.element(page.getByText("Attachment 'sample.png' cannot be sent.")).toBeVisible();
  await expect.element(page.getByText("Failed prompt")).not.toBeInTheDocument();
  expect(editor.element().textContent).toContain("Next draft");
});

it("a send leaves a queued message alone that was opened for an edit before it ended", async () => {
  const history = threadWithHistory("rejected-send-edit", 1);
  const queuedRun = {
    ...history.runs[0]!,
    id: RunId.make("queued-run"),
    ordinal: 2,
    userMessageId: MessageId.make("queued-user"),
    status: "queued" as const,
    startedAt: null,
    completedAt: null,
  };
  const thread = { ...history, runs: [...history.runs, queuedRun] };
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "message.dispatch",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Failed prompt");
  // The send waits for this image, so it clears its draft after the edit opened.
  const image = { id: "image", name: "shot.png", file: new File([PNG], "shot.png"), hidden: false };
  const draftKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  addPreparingComposerImages(draftKey, [image]);
  await userEvent.keyboard("{Enter}");
  await userEvent.click(page.getByLabelText("Edit queued message"));
  // The placeholder of a queued run whose message is not loaded.
  await expect.element(editor).toHaveTextContent("Queued message");
  removePreparingComposerImages(draftKey, new Set([image.id]));
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("message.dispatch"),
  );

  await rejectPendingCommand("The message was refused.");
  await expect.element(page.getByText("The message was refused.")).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "queued-run.edit", text: "Queued message" }),
    ),
  );
});

it("accepts a suggested prompt when clicking the Tab hint", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-desktop-suggestion", 1);
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId: thread.runs[0]!.id, text: "Run the checks" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  await page.viewport(1280, 800);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();
  await expect.element(editor).toHaveTextContent("Run the checks");
});

it("shows and accepts a suggested prompt on touch-only iPad and collapsed phone composers", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await using _viewport = {
    [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
  };
  const thread = threadWithHistory("thread-touch-suggestion", 1);
  const runId = thread.runs[0]!.id;
  using _environment = installFakeEnvironment([thread], {
    settings: { promptSuggestionsEnabled: true },
  });
  using _suggestion = answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion, () =>
    Stream.make({ runId, text: "Check the touch composer tests" }).pipe(
      Stream.concat(Stream.never),
    ),
  );
  const realMatchMedia = window.matchMedia.bind(window);
  using _touchOnly = vi.spyOn(window, "matchMedia").mockImplementation((query) => {
    if (query === "(any-pointer: fine)" || query === "(pointer: coarse)") {
      return {
        matches: query === "(pointer: coarse)",
        media: query,
        onchange: null,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      } as MediaQueryList;
    }
    return realMatchMedia(query);
  });
  await page.viewport(390, 844);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);

  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  // Collapsed phone composer surfaces the suggestion before expanding.
  await expect
    .element(page.getByRole("button", { name: "Expand composer" }))
    .toHaveTextContent("Check the touch composer tests");
  await page.getByRole("button", { name: "Expand composer" }).click();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
  await userEvent.click(editor);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
  await vi.waitFor(() => expect(editor.element().textContent).toBe(""));

  // At iPad width with no fine pointer, the expanded composer shows and accepts the suggestion.
  await page.viewport(820, 1180);
  await expect.element(page.getByText(/Check the touch composer tests/)).toBeVisible();
  await page.getByRole("button", { name: "Use suggested prompt" }).click();
  await expect.element(editor).toHaveTextContent("Check the touch composer tests");
});

it.each([
  ["its file finishes uploading", true],
  ["the thread's earlier command is answered", false],
])("a sent message keeps its prompt in the saved draft until %s", async (_until, hasFile) => {
  const thread = threadWithHistory(hasFile ? "thread-56383" : "thread-behind-command", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.visit",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // The upload never finishes, as on a slow link when the page reloads.
  using _send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(() => {});
  const editor = page.getByTestId("composer-editor");
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  if (hasFile) {
    const input = document.querySelector<HTMLInputElement>(
      'form[data-chat-composer-form] input[type="file"]',
    );
    const files = new DataTransfer();
    files.items.add(new File(["step 1 took 9s\n"], "build.log", { type: "text/plain" }));
    input!.files = files.files;
    input!.dispatchEvent(new Event("change", { bubbles: true }));
    await expect.element(page.getByText("build.log").first()).toBeVisible();
    await userEvent.click(editor);
  }
  await insertText("Summarise the slowest steps");
  await userEvent.keyboard("{Enter}");
  // The composer is empty again; a reload must still bring back the unsent prompt.
  await vi.waitFor(() => expect(readComposerDraftPrompt(threadRef)).toBe(""));
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  expect(readComposerDraftPrompt(threadRef)).toContain("Summarise the slowest steps");
});

it("folds large logs containing thread links in both focused and redirected pastes", async () => {
  const thread = threadWithHistory("paste-thread-link", 1);
  using _environment = installFakeEnvironment([thread]);
  using _uploads = acceptAttachmentUploads();
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const log = "retrying build job\n".repeat(2_000);
  const pasteLog = (target: Element, environment: string) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData(
      "text/plain",
      `see https://app.t3.codes/threads/${environment}/${thread.id}\n${log}`,
    );
    target.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
    );
  };
  pasteLog(editor.element(), ENVIRONMENT_ID);
  await expect.element(editor.getByText("pasted-text.txt")).toBeVisible();
  (editor.element() as HTMLElement).blur();
  pasteLog(document.body, "unavailable");
  await expect.element(editor.getByText("pasted-text-2.txt")).toBeVisible();
  expect(editor.element().textContent).not.toContain("retrying build job");
});

it("keeps a plan thread in Plan mode when a message is sent to it", async () => {
  const thread = {
    ...threadWithHistory("thread-plan-send", 1),
    shell: { interactionMode: "plan" as const },
  };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using mounted = await mountComposerThread(thread);
  await insertText("keep planning");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(messageDispatches()).toContainEqual(
      expect.objectContaining({ threadId: thread.id, text: "keep planning" }),
    ),
  );
  await expect.element(mounted.editor).not.toHaveTextContent("keep planning");
  const modeChanges = () =>
    dispatchedCommands().filter((command) => command.type === "thread.interaction-mode.set");
  expect(modeChanges()).toEqual([]);

  await expect.element(page.getByText("Plan mode", { exact: true })).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Turn off" }));
  await vi.waitFor(() =>
    expect(modeChanges()).toEqual([
      expect.objectContaining({ threadId: thread.id, interactionMode: "default" }),
    ]),
  );
});
