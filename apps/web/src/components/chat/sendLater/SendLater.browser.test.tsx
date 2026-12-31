import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  MessageId,
  ORCHESTRATION_V2_WS_METHODS,
  type SendLaterMessage,
  SendLaterError,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../../test/fakeEnvironment";

await installFakeDriver();
const { openApp } = await import("../../../../test/openApp");
const { appAtomRegistry } = await import("../../../rpc/atomRegistry");
const { queuedRunEditDraftId, useComposerDraftStore } = await import("../../../composerDraftStore");

const NOW = Date.parse("2026-03-17T15:20:00.000Z");
const thread = threadWithHistory("thread-send-later", 1);

async function openChat(
  messages: ReadonlyArray<SendLaterMessage> = [],
  capabilities: Record<string, unknown> = { sendLater: true },
  prepare?: () => void,
) {
  await using stack = new AsyncDisposableStack();
  vi.setSystemTime(NOW);
  stack.defer(() => void vi.useRealTimers());
  appAtomRegistry.reset();
  stack.defer(() => appAtomRegistry.reset());
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  prepare?.();
  stack.use(installFakeEnvironment([thread], { capabilities }));
  stack.use(
    answerRpc(WS_METHODS.sendLaterSubscribe, () =>
      Stream.concat(Stream.make({ messages }), Stream.never),
    ),
  );
  const app = stack.use(await openApp(`/${ENVIRONMENT_ID}/${thread.id}`));
  const editor = app.getByTestId("composer-editor");
  await expect.element(app.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const moved = stack.move();
  return { editor, [Symbol.asyncDispose]: () => moved.disposeAsync() };
}

async function write(chat: Awaited<ReturnType<typeof openChat>>, text: string) {
  await userEvent.click(chat.editor);
  await cdp().send("Input.insertText", { text });
}

async function pickFiveMinutes() {
  await page.getByRole("button", { name: "Send later" }).click();
  await page.getByRole("menuitem", { name: /^5 minutes/ }).click();
}

it("stores the message for the chosen time and then clears the box", async () => {
  const stored: unknown[] = [];
  using _schedule = answerRpc(WS_METHODS.sendLaterSchedule, (input: unknown) => {
    stored.push(input);
    return Effect.void;
  });
  await using chat = await openChat();
  await write(chat, "run the tests again");
  await pickFiveMinutes();

  await vi.waitFor(() =>
    expect(stored).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        text: "run the tests again",
        sendAt: "2026-03-17T15:25:00.000Z",
      }),
    ]),
  );
  await expect.element(chat.editor).not.toHaveTextContent("run the tests again");
});

it("puts the permission mode shown in the box on the chat before the message is stored", async () => {
  const steps: string[] = [];
  using _dispatch = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    (command: { readonly type: string; readonly runtimeMode?: string }) => {
      if (command.runtimeMode) steps.push(`${command.type} ${command.runtimeMode}`);
      return Effect.succeed({ sequence: 1 });
    },
  );
  using _schedule = answerRpc(WS_METHODS.sendLaterSchedule, () => {
    steps.push("schedule");
    return Effect.void;
  });
  await using chat = await openChat();
  useComposerDraftStore
    .getState()
    .setRuntimeMode(scopeThreadRef(ENVIRONMENT_ID, thread.id), "approval-required");
  await write(chat, "delete the old branches");
  await pickFiveMinutes();

  await vi.waitFor(() =>
    expect(steps).toEqual(["thread.runtime-mode.set approval-required", "schedule"]),
  );
});

it("reopens an edit whose text outlived a reload", async () => {
  const messageId = MessageId.make("message-edited");
  await using chat = await openChat(
    [
      {
        messageId,
        threadId: thread.id,
        text: "check the deploy",
        attachments: [],
        sendAt: "2026-03-17T16:00:00.000Z",
        createdAt: "2026-03-17T15:00:00.000Z",
        held: null,
      },
    ],
    undefined,
    () =>
      useComposerDraftStore
        .getState()
        .setPrompt(
          queuedRunEditDraftId(
            scopeThreadRef(ENVIRONMENT_ID, thread.id),
            `send-later:${messageId}`,
          ),
          "check the deploy twice",
        ),
  );

  await expect.element(chat.editor).toHaveTextContent("check the deploy twice");
  await expect.element(page.getByText("Editing in the composer")).toBeVisible();
});

it("keeps everything in the box when the server does not store it", async () => {
  using _schedule = answerRpc(WS_METHODS.sendLaterSchedule, () =>
    Effect.fail(new SendLaterError({ reason: "failed", detail: "The disk is full." })),
  );
  await using chat = await openChat();
  await write(chat, "do not lose this");
  await pickFiveMinutes();

  await expect.element(page.getByText("The disk is full.")).toBeVisible();
  await expect.element(chat.editor).toHaveTextContent("do not lose this");
});

it("says why a message is held and sends it on request", async () => {
  const sent: unknown[] = [];
  using _sendNow = answerRpc(WS_METHODS.sendLaterSendNow, (input: unknown) => {
    sent.push(input);
    return Effect.void;
  });
  const messageId = MessageId.make("message-held");
  await using _chat = await openChat([
    {
      messageId,
      threadId: thread.id,
      text: "check the deploy",
      attachments: [],
      sendAt: "2026-03-17T15:00:00.000Z",
      createdAt: "2026-03-17T14:00:00.000Z",
      held: { reason: "stopped", detail: null },
    },
  ]);

  await expect.element(page.getByText("Held: you stopped this chat")).toBeVisible();
  await page.getByRole("button", { name: "Send now" }).click();

  await vi.waitFor(() => expect(sent).toEqual([{ messageId }]));
});

it("offers no clock where the server cannot send later", async () => {
  await using chat = await openChat([], {});
  await write(chat, "plain message");

  await expect.element(page.getByRole("button", { name: "Submit message" })).toBeEnabled();
  expect(page.getByRole("button", { name: "Send later" }).query()).toBeNull();
});
