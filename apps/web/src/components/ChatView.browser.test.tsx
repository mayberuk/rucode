import appCss from "~/index.css?inline";
import { createMemoryHistory } from "@tanstack/react-router";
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
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ThreadLaunchInput,
  PluginCardError,
  type PluginLiveState,
  type PluginRun,
  type PluginRunMessage,
  type PluginRunRole,
  type PluginRunSendInput,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  type SidebarProfile,
  ThreadId,
  TurnItemId,
  WS_METHODS,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  decodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { createModelSelection } from "@t3tools/shared/model";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";

// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import {
  composerFileNeedsReattach,
  DraftId,
  readComposerDraftPrompt,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { buildMessageContext } from "~/lib/composerContextRecords";
import {
  forgetVoiceRecording,
  readVoiceRecording,
  saveVoiceRecording,
} from "~/lib/voiceRecordingStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { createBrowserVoiceInputPlatform } from "~/speech/browserVoiceInput";
import { chooseAudioDestination } from "~/speech/voiceConsent";
import { draftFanoutSelectionsAtom } from "~/components/chat/chatViewSend";
import {
  ACTIVE_PROFILE_STORAGE_KEY,
  activateProfile,
} from "~/components/sidebar/profiles/activeProfile";
import { getRouter } from "~/router";
import {
  addPreparingComposerImages,
  removePreparingComposerImages,
} from "~/components/chat/preparingComposerImages";
import { buildAskAboutPullRequestHandoff } from "~/components/pullRequest/pullRequestDetail.logic";
import { writeHandoffToComposer } from "~/components/pullRequest/usePullRequestActions";
import { openThreadPopout, threadPopoutWindow } from "~/threadPopoutStore";
import {
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  rejectPendingCommand,
  threadWithHistory,
  type FakeDriver,
  dropConnection,
  fakeDriver,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { act, render, stubGlobal } from "../../test/render";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import { type ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import { useHeldCommentsStore } from "~/components/chat/comments/heldCommentsStore";
import { useHeldAnswersStore } from "~/components/chat/confirmBlock/heldAnswersStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { pluginLiveStateAtomFamily } from "~/rpc/pluginCards";
import { readEnvironment } from "~/state/environments";
import { environmentShell } from "~/state/shell";

// The inline details card takes its width from the stylesheet; the rest of this file relies on
// unstyled layout, so only the tests that need the card load it.
function applyAppStylesheet(): Disposable {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

it("opens Lineage in the right panel alongside the Slack tab", async () => {
  using _styles = applyAppStylesheet();
  const parent = threadWithHistory("lineage-parent", 1);
  const child = {
    ...threadWithHistory("lineage-child", 1),
    providerSubagentOf: parent.id,
  };
  await page.viewport(1920, 1200);
  using _environment = installFakeEnvironment([parent, child]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const ref = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  const store = useRightPanelStore.getState();
  store.openSlack(ref);
  store.setThreadPanelOpen(ref, "inline", true);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${parent.id}`] }),
  );
  await router.load();
  await using screen = await render(<AppRoot router={router} />, {
    // AppRoot supplies the thread route.
    router: false,
  });
  await screen.getByRole("button", { name: "Open subagents in panel" }).click();

  const panel = screen.getByTestId("thread-subagents-panel");
  await expect.element(panel.getByText(child.title, { exact: true })).toBeVisible();
  const rightPanel = page.elementLocator(panel.element().closest("[data-preview-panel-mode]")!);
  await expect
    .element(rightPanel.getByRole("button", { name: "Slack", exact: true }))
    .toBeVisible();
});

const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  ),
  (char) => char.charCodeAt(0),
);

/** Accepts every attachment upload without sending its bytes, until disposed. */
function acceptAttachmentUploads(): Disposable {
  const mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "upload-1", relativeUrl: "/upload", expiresAt: 0 }),
  );
  // Sending verifies each ready upload still exists on the server.
  const verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/upload-1", expiresAt: 0 }),
  );
  const status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  return {
    [Symbol.dispose]: () => {
      send.mockRestore();
      status.mockRestore();
      mint[Symbol.dispose]();
      verify[Symbol.dispose]();
    },
  };
}

// One input event, where typing a key at a time takes seconds on a loaded CI runner.
const insertText = (text: string) => cdp().send("Input.insertText", { text });

const confirmQuestion = {
  number: 1,
  group: "needs-your-call",
  groupLabel: "Needs your call",
  text: "What should change?",
  kind: "open",
  multiple: false,
  options: [],
} as const;

function threadWithConfirmQuestion(name: string) {
  const thread = threadWithHistory(name, 1);
  return {
    ...thread,
    items: thread.items.map((item) =>
      item.type === "assistant_message"
        ? { ...item, text: `${item.text}\n\n**Needs your call — 1. ${confirmQuestion.text}**` }
        : item,
    ),
  };
}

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

function seedHeldComposerItems(
  thread: ReturnType<typeof threadWithHistory>,
  {
    commentCount = 2,
    answer = "Keep the newer option",
  }: { commentCount?: number; answer?: string | null } = {},
) {
  const ref = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const key = scopedThreadKey(ref);
  const reply = thread.items.find((item) => item.type === "assistant_message")!;
  const commentsStore = useHeldCommentsStore.getState();
  const answersStore = useHeldAnswersStore.getState();
  commentsStore.clear(key);
  answersStore.clear(key);
  const links = [
    {
      text: "Answer 0",
      end: 8,
      suffix: " for",
      comment: "Please expand",
      query: "text=Answer+0&start=0&end=8&prefix=&suffix=+for&comment=Please+expand",
    },
    {
      text: "Answer",
      end: 6,
      suffix: " 0",
      comment: "Check this too",
      query: "text=Answer&start=0&end=6&prefix=&suffix=+0&comment=Check+this+too",
    },
  ]
    .slice(0, commentCount)
    .map(({ text, end, suffix, comment, query }) => {
      commentsStore.add(key, {
        version: 1,
        ...ref,
        messageId: reply.messageId,
        text,
        start: 0,
        end,
        prefix: "",
        suffix,
        comment,
      });
      return `[Assistant quote](t3-citation://v1/${ENVIRONMENT_ID}/${thread.id}/${reply.messageId}?${query})`;
    });
  if (answer !== null) {
    answersStore.update(key, reply.messageId, [confirmQuestion], () => ({
      1: { picks: [], edits: {}, text: answer },
    }));
  }
  const read = () => ({
    comments: useHeldCommentsStore.getState().byThread[key],
    answers: useHeldAnswersStore.getState().byThread[key],
  });
  return {
    key,
    links: links.join("\n"),
    read,
    initial: read(),
    [Symbol.dispose]: () => {
      commentsStore.clear(key);
      answersStore.clear(key);
    },
  };
}

function messageDispatches() {
  return dispatchedCommands().filter((command) => command.type === "message.dispatch");
}

async function mountComposerThread(thread: ReturnType<typeof threadWithHistory>) {
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    followUpBehavior: "queue",
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using stack = new AsyncDisposableStack();
  const app = stack.use(
    await render(<AppRoot router={router} />, {
      // AppRoot supplies the thread route.
      router: false,
    }),
  );
  const editor = app.getByTestId("composer-editor");
  await expect.element(app.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(editor);
  const stackMoved = stack.move();
  return { app, editor, [Symbol.asyncDispose]: () => stackMoved.disposeAsync() };
}

/** Holds every call to `method` until `release`, then ends it with `end`, until disposed. */
class LaunchRefused extends Schema.TaggedError<LaunchRefused>()("LaunchRefused", {}) {}

function holdRpc<Input>(method: string, end: Effect.Effect<never, Error>) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held).pipe(Effect.andThen(end));
  });
  return { calls, release, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

// The socket is the only fake layer.
// Spies only: every export keeps its behaviour until a test fakes it.
vi.mock(import("~/speech/browserVoiceInput"), { spy: true });

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Null runs the real compression; a test sets it to hold an image in preparation.
const compression = vi.hoisted(() => ({ gate: null as Promise<void> | null }));

vi.mock(import("~/lib/imageCompression"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    prepareImageForAttachment: async (...args) => {
      await compression.gate;
      return actual.prepareImageForAttachment(...args);
    },
  };
});

it("a new draft does not load its reserved thread before the server lists it", async () => {
  using _environment = installFakeEnvironment([]);
  using fetchSpy = vi.spyOn(globalThis, "fetch");
  const draftId = DraftId.make("draft-27443");
  const threadId = ThreadId.make("thread-27443");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });

  await using _app = await openApp(`/draft/${draftId}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  // The shell snapshot has arrived once the sidebar lists the project, so the connection is up.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  const threadRequests = fetchSpy.mock.calls
    .map(([input]) => String(input instanceof Request ? input.url : input))
    .filter((url) => url.includes(`/api/orchestration/threads/${threadId}/`));
  // A 404 here marks the thread deleted, and the view never loads it once the send creates it.
  expect(threadRequests).toEqual([]);
});

it("a first New worktree send reaches launch while Git status is pending", async () => {
  using _environment = installFakeEnvironment([]);
  using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [],
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 0,
    }),
  );
  using _layoutCommands = answerRpc(WS_METHODS.workspaceLayoutCommands, () =>
    Effect.succeed({ commands: [] }),
  );
  using launch = holdRpc<OrchestrationV2ThreadLaunchInput>(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    Effect.fail(new LaunchRefused()),
  );
  const draftId = DraftId.make("draft-git-status-pending");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-git-status-pending"),
      envMode: "worktree",
      workspaceExplicit: true,
    });
  await using _app = await openApp(`/draft/${draftId}`);
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await insertText("Start without waiting for status");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
  expect(launch.calls[0]?.workspaceStrategy).toEqual({ type: "worktree" });
  const projectCheck = page.getByText("Check project and base branch", { exact: true }).first();
  await expect.element(projectCheck).toBeVisible();
  const setup = page.getByRole("region", { name: "Worktree setup" });
  await expect.element(setup.getByText("Check out files")).toBeVisible();
  await expect.element(setup.getByText("Start agent")).toBeVisible();
  await userEvent.click(setup.getByRole("button", { name: "Details" }));
  await expect.element(setup.getByText("Project", { exact: true })).toBeVisible();
  launch.release();
  await expect.element(projectCheck).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent("Start without waiting for status");
});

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

it.each(["new", "existing"] as const)(
  "Enter while an image compresses shows a cancellable banner, cancels on edit or Esc, and still sends after leaving a %s thread",
  async (kind) => {
    const thread =
      kind === "existing"
        ? threadWithConfirmQuestion("upload-wait-existing")
        : threadWithHistory("upload-wait-new", 1);
    const other = threadWithHistory(`upload-wait-other-${kind}`, 1);
    using held = seedHeldComposerItems(thread, {
      commentCount: kind === "existing" ? 2 : 0,
      answer: kind === "existing" ? "Keep the newer option" : null,
    });
    using _environment = installFakeEnvironment(kind === "existing" ? [thread, other] : [other], {
      acceptCommands: true,
    });
    const draftId = DraftId.make(`draft-upload-wait-${kind}`);
    if (kind === "new") {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId: thread.id,
        });
    }
    using launch = holdRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, Effect.interrupt);
    await using app = await openApp(
      kind === "new" ? `/draft/${draftId}` : `/${ENVIRONMENT_ID}/${thread.id}`,
    );
    const compressed = Promise.withResolvers<void>();
    compression.gate = compressed.promise;
    using _compression = { [Symbol.dispose]: () => (compression.gate = null) };
    using _uploads = acceptAttachmentUploads();
    const editor = page.getByTestId("composer-editor");
    await expect.element(editor).toBeVisible();
    await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );

    // Enter arms the send and shows the banner plus a disabled spinner button.
    await userEvent.keyboard("check image{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    const waitingButton = page.getByRole("button", { name: "Sending when ready", exact: true });
    await expect.element(waitingButton).toBeDisabled();
    await expect.element(waitingButton).toHaveAttribute("aria-busy", "true");
    expect(messageDispatches()).toEqual([]);
    expect(held.read()).toEqual(held.initial);

    // Typing disarms the queued send and keeps the edit.
    await userEvent.keyboard(" now");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();
    await expect.element(editor).toHaveTextContent("check image now");
    expect(held.read()).toEqual(held.initial);

    // Enter arms again; Esc cancels cleanly.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByText("Sending once image is ready")).not.toBeInTheDocument();
    expect(messageDispatches()).toEqual([]);
    expect(held.read()).toEqual(held.initial);

    // Enter arms again; leaving the thread still sends once the image is ready.
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByText("Sending once image is ready")).toBeVisible();
    await app.router.navigate({ to: `/${ENVIRONMENT_ID}/${other.id}` });
    await expect.element(page.getByText(`Answer 0 for upload-wait-other-${kind}.`)).toBeVisible();

    compressed.resolve();
    await vi.waitFor(() => {
      if (kind === "new") {
        expect(launch.calls).toHaveLength(1);
      } else {
        expect(dispatchedCommands()).toContainEqual(
          expect.objectContaining({
            type: "message.dispatch",
            threadId: thread.id,
            text: `${held.links}\n\n1. "Keep the newer option"\n\ncheck image now`,
            attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
          }),
        );
        expect(held.read()).toEqual({ comments: undefined, answers: undefined });
      }
    });
    launch.release();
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

// regression: #52584 "Ask a question" left the caret before the pull request chip, so `/` opened no menu
it("a draft opened with a pull request chip starts with the caret after the chip", async () => {
  using _environment = installFakeEnvironment([]);
  await using app = await openApp("/");
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();

  // Mirrors "Ask a question": open a new draft, then write the handoff once navigation resolves.
  const draftId = DraftId.make("draft-52584");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId: ThreadId.make("thread-52584"),
    });
  await act(async () => {
    await app.router.navigate({ to: "/draft/$draftId", params: { draftId } });
    writeHandoffToComposer(
      draftId,
      buildAskAboutPullRequestHandoff({
        number: 7,
        title: "Change README",
        url: "https://github.com/acme/widgets/pull/7",
        headBranch: "feature",
        baseBranch: "main",
        state: "open",
        isDraft: false,
      }),
    );
  });
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor.getByRole("button", { name: /#7/ })).toBeVisible();
  await expect.element(editor).toHaveFocus();

  await insertText("/");
  // Typed text belongs after the chip; before it, `/` touches the chip's link and reads as a path.
  await vi.waitFor(() => expect(editor.element().textContent?.trimEnd().endsWith("/")).toBe(true));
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

it("Enter on an empty prompt resumes an interrupted thread", async () => {
  const history = threadWithHistory("interrupted", 1);
  const interruptedRun = { ...history.runs[0]!, status: "interrupted" as const };
  const thread = { ...history, runs: [interruptedRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Resume thread" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Enter}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ manualContinuationOfRunId: interruptedRun.id }),
    ),
  );
});

it("Escape in the empty composer shows Stop as Stopping, like a click", async () => {
  const history = threadWithHistory("stopping", 1);
  const runningRun = { ...history.runs[0]!, status: "running" as const, completedAt: null };
  const thread = { ...history, runs: [runningRun] };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{Escape}");

  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: expect.stringMatching(/^(thread\.stop|run\.interrupt)$/) }),
    ),
  );
  // The accepted interrupt's events never arrive, so the run stays active, as it does while
  // the provider is still stopping.
  await expect
    .element(page.getByRole("button", { name: "Stopping" }), { timeout: 2_000 })
    .toBeDisabled();
});

it("/side sends the draft's attachments and context, and keeps them when it does not start", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithConfirmQuestion("side-attachments");
  using held = seedHeldComposerItems(thread);
  let holdFork = false;
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => holdFork && command.type === "thread.fork",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const image = page.getByRole("img", { name: "shot.png" });
  const sendImageToSideChat = async () => {
    await userEvent.click(editor);
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    await expect.element(image).toBeVisible();
    await insertText("/side what is this?");
    await userEvent.keyboard("{Enter}");
    await expect.element(image).not.toBeInTheDocument();
  };
  // The tab opens once the start finished; until then `/side` refuses another side chat.
  const sideChatTabs = page.getByRole("button", { name: "Side chat", exact: true });
  const sentMessage = async (fields: Record<string, unknown>, openTabs: number) => {
    await vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", ...fields }),
      ),
    );
    await expect.element(sideChatTabs).toHaveLength(openTabs);
  };

  await sendImageToSideChat();
  await sentMessage(
    {
      text: "what is this?",
      attachments: [expect.objectContaining({ type: "image", id: "upload-1" })],
      context: {
        version: 1,
        records: [expect.objectContaining({ kind: "image", attachmentId: "upload-1" })],
      },
    },
    1,
  );
  expect(held.read()).toEqual(held.initial);

  // A reply alone is enough to send.
  await page.getByRole("button", { name: "Reply to this response" }).first().click();
  await userEvent.click(editor);
  await insertText("/side ");
  await userEvent.keyboard("{Enter}");
  await sentMessage(
    {
      context: expect.objectContaining({
        records: [expect.objectContaining({ kind: "response" })],
      }),
    },
    2,
  );

  // A failed start puts the message back after the draft typed meanwhile.
  holdFork = true;
  await sendImageToSideChat();
  await insertText("next draft");
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "thread.fork")).toHaveLength(
      3,
    ),
  );
  await rejectPendingCommand("Side chats are paused.");
  await expect.element(image).toBeVisible();
  await vi.waitFor(() =>
    expect((editor.element() as HTMLElement).innerText.split("\n").filter(Boolean)).toEqual([
      "next draft",
      "/side what is this?",
    ]),
  );
  expect(held.read()).toEqual(held.initial);
});

it("/fork from the command menu leaves a draft with an image alone, as sending /fork does", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("fork-attachments", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  using _uploads = acceptAttachmentUploads();
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([PNG], "shot.png", { type: "image/png" }));
  editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
  await insertText("/fork");
  await userEvent.click(page.getByText("/fork", { exact: true }).last());

  await expect
    .poll(() => dispatchedCommands().filter((command) => command.type === "thread.fork"), {
      timeout: 1_000,
    })
    .toHaveLength(0);
  await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
});

it("/side in a thread pop-out starts nothing and keeps the draft", async () => {
  const thread = threadWithHistory("side-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const prompt = "/side what is this?";
  useComposerDraftStore.getState().setPrompt(threadRef, prompt);

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const send = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(button?.disabled).toBe(false);
    return button!;
  });
  send.click();

  // The text once went to the thread as an ordinary message.
  await vi.waitFor(() =>
    expect(`${document.body.textContent}${popout.body.textContent}`).toContain(
      "Side chat not started",
    ),
  );
  expect(dispatchedCommands().map((sent) => sent.type)).not.toContain("message.dispatch");
  expect(readComposerDraftPrompt(threadRef)).toBe(prompt);
});

it("returns focus to the pop-out composer when one of its menus closes", async () => {
  const thread = threadWithHistory("menu-focus-popout", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popoutWindow = threadPopoutWindow(threadRef)!;
  const popout = popoutWindow.document;
  const trigger = await vi.waitFor(() => {
    const button = popout.querySelector<HTMLButtonElement>('button[aria-label="GPT-5.4"]');
    expect(button).not.toBeNull();
    return button!;
  });
  // The main window keeps focus on its own field while the user works in the pop-out.
  const mainInput = document.body.appendChild(document.createElement("input"));
  using _mainInput = { [Symbol.dispose]: () => mainInput.remove() };
  mainInput.focus();

  await act(async () => {
    trigger.focus();
    trigger.click();
  });
  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("true"));
  const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
  await act(async () => {
    popout.activeElement?.dispatchEvent(
      new PopoutKeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });

  await vi.waitFor(() => expect(trigger.getAttribute("aria-expanded")).toBe("false"));
  await vi.waitFor(() =>
    expect(popout.activeElement?.getAttribute("contenteditable")).toBe("true"),
  );
});

it("copies selected Markdown and user context chips in a thread pop-out", async () => {
  const baseThread = threadWithHistory("copy-popout", 1);
  const messageContext = buildMessageContext({
    terminalContexts: [
      {
        id: "term-popout-1",
        threadId: baseThread.id,
        createdAt: "2026-01-01T00:00:00.000Z",
        terminalId: "default",
        terminalLabel: "Terminal 1",
        lineStart: 1,
        lineEnd: 2,
        text: "echo popout-context-ok",
      },
    ],
    reviewComments: [],
    previewAnnotations: [],
  })!;
  const terminalRecord = messageContext.records[0]!;
  const userMessageText = `Check ${formatComposerContextReference(terminalRecord)} please`;
  const firstUserItem = baseThread.items[0]!;
  const thread = {
    ...baseThread,
    items: [
      firstUserItem.type === "user_message"
        ? { ...firstUserItem, text: userMessageText, context: messageContext }
        : firstUserItem,
      ...baseThread.items.slice(1),
    ],
  };
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  using _environment = installFakeEnvironment([thread]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const answer = `Answer 0 for ${thread.id}.`;
  await expect.element(page.getByText(answer)).toBeVisible();

  expect(await openThreadPopout(threadRef, () => import("./threadPopoutChat"))).toBe(true);
  const popout = threadPopoutWindow(threadRef)!.document;
  const paragraph = await vi.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find((p) => p.textContent === answer);
    expect(match).toBeDefined();
    return match!;
  });
  const range = popout.createRange();
  range.selectNodeContents(paragraph);
  const selection = popout.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  const clipboardData = new DataTransfer();
  paragraph.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, clipboardData }));

  // The handler once read the main window's selection and left the copy to the browser.
  expect(clipboardData.getData("text/plain")).toBe(answer);

  // Context chips were dropped because the handler read the main window's empty selection.
  window.getSelection()?.removeAllRanges();
  const userParagraph = await vi.waitFor(() => {
    const match = [...popout.querySelectorAll("p")].find(
      (p) => p.textContent?.includes("Check") && p.textContent?.includes("please"),
    );
    expect(match).toBeDefined();
    return match!;
  });
  const userRange = popout.createRange();
  userRange.selectNodeContents(userParagraph);
  selection.removeAllRanges();
  selection.addRange(userRange);
  const userClipboardData = new DataTransfer();
  userParagraph.dispatchEvent(
    new ClipboardEvent("copy", {
      bubbles: true,
      cancelable: true,
      clipboardData: userClipboardData,
    }),
  );

  expect(userClipboardData.getData("text/plain")).toBe(userMessageText);
  // Chips are buttons, which the rich text copy drops as controls.
  const pasted = new DOMParser().parseFromString(
    userClipboardData.getData("text/html"),
    "text/html",
  );
  expect(pasted.body.textContent).toBe(`Check ${terminalRecord.label} please`);
  expect(pasted.querySelector("button, svg")).toBeNull();
  expect(
    decodeComposerContextFragment(userClipboardData.getData(COMPOSER_CONTEXT_CLIPBOARD_MIME))
      ?.records,
  ).toEqual([terminalRecord]);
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

it("pastes oversized local files as path chips in full access and keeps the limit error otherwise", async () => {
  const thread = threadWithHistory("oversized-local-paste", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  await insertText("extract this OLD please");
  await userEvent.keyboard(
    "{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{Shift>}{ArrowLeft}{ArrowLeft}{ArrowLeft}{/Shift}",
  );

  const archive = new File(["x"], "Fight Night Round 3 (USA).7z", {
    type: "application/x-7z-compressed",
  });
  Object.defineProperty(archive, "size", { value: 51 * 1024 * 1024 });
  const dispatchFilePaste = (files: File[]) => {
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        types: ["Files", "text/plain"],
        files,
        items: files.map((file) => ({
          kind: "file",
          type: file.type,
          getAsFile: () => file,
          webkitGetAsEntry: () => ({ isDirectory: false }),
        })),
        getData: (format: string) =>
          format === "text/plain" ? files.map((file) => file.name).join("\n") : "",
      },
    });
    editor.element().dispatchEvent(event);
  };

  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }

  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .toBeVisible();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        text: "extract this [Fight Night Round 3 (USA).7z](/tmp/Fight%20Night%20Round%203%20%28USA%29.7z) please",
      }),
    ),
  );

  // Mixed ordinary-file + oversized local paste mid-prompt keeps both chips together at the caret.
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await userEvent.click(editor);
  await insertText("check this please");
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}{ArrowLeft}");
  const note = new File(["hello"], "note.txt", { type: "text/plain" });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([note, archive]);
    });
  }
  await vi.waitFor(() =>
    expect(readComposerDraftPrompt(threadRef)).toMatch(
      /^check this \[note\.txt\]\(t3-context:\/\/v1\/file\/[^)]+\) \[Fight Night Round 3 \(USA\)\.7z\]\(\/tmp\/Fight%20Night%20Round%203%20%28USA%29\.7z\) please$/,
    ),
  );
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
  });

  // On a WSL local backend, Windows paths convert before insertion.
  {
    const toLocalBackendPath = vi.fn(async (_backendId: string, windowsPath: string) =>
      windowsPath.replace(/^C:\\Users\\test\\/, "/mnt/c/Users/test/").replaceAll("\\", "/"),
    );
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [{ id: "primary", runningDistro: "Ubuntu" }],
      getPathForFile: (file: File) => `C:\\Users\\test\\${file.name}`,
      toLocalBackendPath,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
    expect(toLocalBackendPath).toHaveBeenCalledWith(
      "primary",
      "C:\\Users\\test\\Fight Night Round 3 (USA).7z",
    );
    await expect
      .element(
        page.getByRole("button", {
          name: "Preview /mnt/c/Users/test/Fight Night Round 3 (USA).7z",
        }),
      )
      .toBeVisible();
  }

  // Outside full access, the same local file still hits the attachment size limit error.
  await act(() => {
    useComposerDraftStore.getState().clearComposerContent(threadRef);
    useComposerDraftStore.getState().setRuntimeMode(threadRef, "approval-required");
  });
  {
    using _bridge = stubGlobal("desktopBridge", {
      getLocalEnvironmentEnabled: () => true,
      getLocalEnvironmentBootstraps: () => [],
      getPathForFile: (file: File) => `/tmp/${file.name}`,
      getWindowZoomFactor: () => 1,
    });
    await act(() => {
      dispatchFilePaste([archive]);
    });
  }
  await expect.element(page.getByText(/exceeds the .* attachment limit\./)).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Preview /tmp/Fight Night Round 3 (USA).7z" }))
    .not.toBeInTheDocument();
});

it("opening the right panel keeps the chat on screen", async () => {
  const thread = threadWithHistory("thread-panel", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();

  act(() => useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, thread.id), "diff"));

  // The chat once rendered forever here, and the app's error screen replaced both.
  await vi.waitFor(() =>
    expect(document.querySelector("[data-active-tab='true']")).toHaveTextContent("Diff"),
  );
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
});

it("leaves a deleted thread's link when the environment has no other threads", async () => {
  const deleted = { ...threadWithHistory("thread-deleted", 1), deleted: true as const };
  using _environment = installFakeEnvironment([deleted]);
  await page.viewport(1400, 900);
  const deletedPath = `/${ENVIRONMENT_ID}/${deleted.id}`;
  const leftDeletedThread = Promise.withResolvers<string>();
  await using _app = await openApp(deletedPath, ({ history }) => {
    const unsubscribe = history.subscribe(() => {
      if (history.location.pathname === deletedPath) return;
      unsubscribe();
      leftDeletedThread.resolve(history.location.pathname);
    });
  });

  expect(await leftDeletedThread.promise).toBe("/");
});

it("a delegated thread names its source by the environment's current name in both places", async () => {
  // The source was renamed after it delegated, and this client is connected to it.
  const delegated = {
    ...threadWithHistory("thread-delegated", 1),
    linkOrigin: { sessionId: "session-source", label: "RuCode · old-name", access: "full-access" },
    delegatedFrom: {
      environmentId: ENVIRONMENT_ID,
      threadId: ThreadId.make("parent"),
      title: "Parent",
    },
  } as const;
  using _environment = installFakeEnvironment([delegated]);
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${delegated.id}`);

  await expect.element(page.getByText("Subagent of")).toBeVisible();
  await expect
    .element(page.getByText(/^From /), { timeout: 5_000 })
    .toHaveTextContent("From Render scenarios");
});

// Null shows the real handoff notice; the fake environment's shell carries no handoff to show.
const handoffBanner = vi.hoisted(() => ({ item: null as ComposerBannerStackItem | null }));

vi.mock(import("~/components/chat/ThreadHandoffBanner"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useThreadHandoffBannerItem: (shell) => {
      const real = actual.useThreadHandoffBannerItem(shell);
      return handoffBanner.item ?? real;
    },
  };
});

const RUN_AT = "2026-01-01T00:00:00.000Z";

/** Opens the thread wide, with the inline details card closed: it takes the status card's slot. */
async function showRunStatusCard(threadId: ThreadId) {
  await page.viewport(1280, 900);
  useRightPanelStore
    .getState()
    .setThreadPanelOpen(scopeThreadRef(ENVIRONMENT_ID, threadId), "inline", false);
}

/** Serves the environment's live plugin state from what the test pushes, until disposed. */
function serveLiveState() {
  let queue: Queue.Queue<PluginLiveState, PluginCardError> | null = null;
  const answer = answerRpc(WS_METHODS.pluginCardsSubscribeLive, () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const next = yield* Queue.unbounded<PluginLiveState, PluginCardError>();
        queue = next;
        return Stream.fromQueue(next);
      }),
    ),
  );
  // Earlier views in this file left the shared subscription on an unanswered stream.
  appAtomRegistry.refresh(pluginLiveStateAtomFamily({ environmentId: ENVIRONMENT_ID, input: {} }));
  const opened = async () => {
    await vi.waitFor(() => expect(queue).not.toBeNull());
    return queue!;
  };
  return {
    push: async (state: PluginLiveState) => {
      const target = await opened();
      await act(() => {
        Queue.offerUnsafe(target, state);
      });
    },
    fail: async () => {
      const target = await opened();
      await act(() => {
        Queue.failCauseUnsafe(target, Cause.fail(new PluginCardError({ reason: "dp-failed" })));
      });
    },
    [Symbol.dispose]: () => answer[Symbol.dispose](),
  };
}

function pairRun(
  slug: string,
  threads: Readonly<Record<PluginRunRole, ReadonlyArray<ThreadId>>>,
  messages: ReadonlyArray<PluginRunMessage> = [],
): PluginRun {
  const roleState = (role: PluginRunRole) => ({
    role,
    sessionId: `${slug}-${role}`,
    threadId: threads[role].at(-1) ?? null,
    incarnation: threads[role].length,
    incarnations: threads[role].length,
    threadIds: threads[role],
    model: null,
    name: null,
    paneId: null,
    attachCommand: `dp attach ${slug} ${role}`,
  });
  return {
    slug,
    dir: `/workspace/.dispatch/${slug}`,
    state: "running",
    stateReason: null,
    stateAt: RUN_AT,
    admission: "open",
    done: false,
    needsPersonCount: 0,
    flags: [],
    flagsAt: null,
    lastCheckIn: null,
    spend: { usd: 1.5, ceilingUsd: 20, state: "exact", asOf: RUN_AT },
    roles: { driver: roleState("driver"), supervisor: roleState("supervisor") },
    messages,
    updatedAt: RUN_AT,
    closedAt: null,
  };
}

function runMessage(
  slug: string,
  id: string,
  to: PluginRunRole,
  text: string,
  status: PluginRunMessage["status"],
): PluginRunMessage {
  return {
    id,
    slug,
    to,
    text,
    sentText: null,
    filePath: null,
    attachmentCount: 0,
    status,
    reason: null,
    detail: null,
    targetSessionId: null,
    attempts: status === "queued" ? 0 : 1,
    createdAt: RUN_AT,
    updatedAt: RUN_AT,
    deliveredAt: status === "delivered" ? RUN_AT : null,
  };
}

function supervisorQuestion(slug: string, question: string): PluginLiveState["decisions"][number] {
  return {
    cardId: `${slug}-decision`,
    decisionId: `${slug}-decision`,
    dir: `/workspace/.dispatch/${slug}`,
    kind: "question",
    question,
    initiative: slug,
    part: "part-1",
    threadId: null,
    needsPerson: true,
    raisedAt: RUN_AT,
    applyAfter: null,
  };
}

function liveState(
  input: Partial<Pick<PluginLiveState, "runs" | "decisions" | "cliSessions">>,
): PluginLiveState {
  return {
    asOf: RUN_AT,
    initiatives: [],
    children: [],
    decisions: [],
    waitingThreadIds: [],
    runs: [],
    dispatch: {
      checkedAt: RUN_AT,
      dp: {
        status: "ok",
        path: "/usr/local/bin/dp",
        version: "1.0.0",
        minimumVersion: "1.0.0",
        detail: null,
      },
      tmux: { available: true, version: "3.4", reason: null },
      claude: { found: true, version: "2.0.0" },
      messaging: { usable: true, reason: null },
      steering: { available: true, reason: null },
    },
    ...input,
  };
}

const runHeader = () => document.querySelector("[data-run-header-bar]");

const recipientToggle = (role: "Driver" | "Supervisor") =>
  page.getByRole("group", { name: "Send to" }).getByRole("button", { name: role, exact: true });

it("a pair's thread keeps the terminal guard until its run resolves, then stays greyed when live state fails", async () => {
  const driver = threadWithHistory("run-resolve-driver", 1);
  using _environment = installFakeEnvironment([driver]);
  using live = serveLiveState();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await showRunStatusCard(driver.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${driver.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${driver.id}.`)).toBeVisible();
  expect(runHeader()).toBeNull();

  const terminalSession = {
    threadId: driver.id,
    sessionId: "run-resolve-session",
    owner: "terminal" as const,
    status: "idle" as const,
    name: null,
    inTmux: true,
    backgroundWorkKept: false,
  };
  await live.push(liveState({ cliSessions: [terminalSession] }));
  await expect.element(page.getByText(/^Open in a terminal/)).toBeVisible();
  expect(runHeader()).toBeNull();

  const question = "Which base branch should wave two use?";
  const editorBeforeRun = page.getByTestId("composer-editor").element();
  const answerBeforeRun = page.getByText(`Answer 0 for ${driver.id}.`).element();
  await live.push(
    liveState({
      cliSessions: [terminalSession],
      runs: [pairRun("run-resolve", { driver: [driver.id], supervisor: [] })],
      decisions: [supervisorQuestion("run-resolve", question)],
    }),
  );
  await vi.waitFor(() => expect(runHeader()).not.toBeNull());
  // The same elements, not remounted copies: the composer keeps its focus and the timeline its scroll.
  expect(page.getByTestId("composer-editor").element()).toBe(editorBeforeRun);
  expect(page.getByText(`Answer 0 for ${driver.id}.`).element()).toBe(answerBeforeRun);
  // Take over moves to the pair menu, and sending goes through dispatch instead.
  await expect.element(page.getByText(/^Open in a terminal/)).not.toBeInTheDocument();
  await expect.element(recipientToggle("Supervisor")).toHaveAttribute("aria-pressed", "true");
  const reply = page.getByRole("region", { name: "Pair status" }).getByRole("button", {
    name: "Reply",
  });
  await expect.element(reply).toBeEnabled();

  await live.fail();
  await expect.element(reply).toBeDisabled();
  expect(runHeader()).not.toBeNull();
  await expect.element(page.getByText(question)).toBeVisible();
});

it("a thread's terminal session holds Send only once its status settles, sits below a handoff notice, and a dropped take-over keeps the last known state", async () => {
  const thread = threadWithHistory("cli-session-thread", 1);
  using _environment = installFakeEnvironment([thread]);
  using live = serveLiveState();
  handoffBanner.item = {
    id: "thread-handoff:cli-session-thread:pending",
    variant: "info",
    icon: null,
    title: "Moving to Laptop when this turn ends",
  };
  using _handoff = { [Symbol.dispose]: () => (handoffBanner.item = null) };
  const takeOvers: unknown[] = [];
  using _takeOver = answerRpc(WS_METHODS.cliSessionsTakeOver, (input: unknown) => {
    takeOvers.push(input);
    // The reply is lost with the connection, so whether the server took over is unknown.
    return Effect.interrupt;
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Ship it");
  const submit = page.getByRole("button", { name: "Submit message" });
  const heldSend = page.getByRole("button", { name: "Open in a terminal", exact: true });

  // Loading: nothing is known yet, so nothing is held.
  await expect.element(submit).toBeEnabled();
  expect(page.getByText(/^Open in a terminal/).query()).toBeNull();

  await live.push(liveState({ cliSessions: [] }));
  await expect.element(submit).toBeEnabled();
  expect(page.getByText(/^Open in a terminal/).query()).toBeNull();

  await live.push(
    liveState({
      cliSessions: [
        {
          threadId: thread.id,
          sessionId: "cli-session",
          owner: "terminal",
          status: "idle",
          name: null,
          inTmux: true,
          backgroundWorkKept: false,
        },
      ],
    }),
  );
  await expect.element(page.getByText("Open in a terminal · idle")).toBeVisible();
  await expect.element(heldSend).toBeDisabled();
  const handoffNotice = page.getByText("Moving to Laptop when this turn ends").element();
  const sessionNotice = page.getByText("Open in a terminal · idle").element();
  expect(handoffNotice.compareDocumentPosition(sessionNotice)).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );

  await page.getByRole("button", { name: "Take over" }).click();
  await vi.waitFor(() => expect(takeOvers).toEqual([{ threadId: thread.id }]));
  await live.fail();
  await expect.element(page.getByRole("button", { name: "Take over" })).toBeEnabled();
  await expect.element(page.getByText("Open in a terminal · idle")).toBeVisible();
  await expect.element(heldSend).toBeDisabled();
});

it("a terminal-session status that fails to load holds nothing", async () => {
  const thread = threadWithHistory("cli-session-failed", 1);
  using _environment = installFakeEnvironment([thread]);
  using live = serveLiveState();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();
  await live.fail();
  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("Ship it");

  await expect.element(page.getByRole("button", { name: "Submit message" })).toBeEnabled();
  expect(page.getByText(/^Open in a terminal/).query()).toBeNull();
});

it("an earlier driver session shows the run's chrome and sent messages, and other threads stay plain", async () => {
  const earlier = threadWithHistory("run-chrome-driver-1", 1);
  const quiet = threadWithHistory("run-chrome-quiet", 1);
  const unrelated = threadWithHistory("run-chrome-unrelated", 1);
  const current = ThreadId.make("run-chrome-driver-2");
  using _environment = installFakeEnvironment([earlier, quiet, unrelated]);
  using live = serveLiveState();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await showRunStatusCard(earlier.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${earlier.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await live.push(
    liveState({
      runs: [
        pairRun(
          "run-chrome",
          { driver: [earlier.id, current], supervisor: [ThreadId.make("run-chrome-supervisor")] },
          [
            runMessage("run-chrome", "m-1", "supervisor", "Keep the API stable.", "delivered"),
            runMessage("run-chrome", "m-2", "driver", "Rebase before the gate.", "queued"),
          ],
        ),
        pairRun("run-quiet", { driver: [], supervisor: [quiet.id] }),
      ],
    }),
  );

  await expect.element(page.getByText("Earlier session")).toBeVisible();
  expect(
    page.getByRole("link", { name: "Open the current driver" }).element().getAttribute("href"),
  ).toContain(current);
  await expect.element(page.getByRole("region", { name: "Pair status" })).toBeVisible();
  await expect.element(page.getByText("Keep the API stable.")).toBeVisible();
  await expect.element(page.getByText("Delivered", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Rebase before the gate.")).toBeVisible();
  await expect.element(page.getByText("Queued · sends when the session is idle")).toBeVisible();
  await expect.element(recipientToggle("Supervisor")).toBeVisible();

  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${quiet.id}` }));
  await expect.element(page.getByText(`Answer 0 for ${quiet.id}.`)).toBeVisible();
  await vi.waitFor(() => expect(runHeader()).not.toBeNull());
  expect(document.querySelector("[data-run-message-status]")).toBeNull();

  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/${unrelated.id}` }));
  await expect.element(page.getByText(`Answer 0 for ${unrelated.id}.`)).toBeVisible();
  expect(runHeader()).toBeNull();
  expect(page.getByRole("region", { name: "Pair status" }).query()).toBeNull();
  expect(page.getByRole("group", { name: "Send to" }).query()).toBeNull();
});

it("a run send queues through dispatch, and an unconfirmed one keeps the draft and resends with the same request", async () => {
  const supervisor = threadWithHistory("run-send-supervisor", 1);
  using _environment = installFakeEnvironment([supervisor]);
  using live = serveLiveState();
  const sends: PluginRunSendInput[] = [];
  using _sends = answerRpc(WS_METHODS.pluginCardsSendRunMessage, (input: PluginRunSendInput) => {
    sends.push(input);
    // The first reply is lost with the connection, so the server may or may not have queued it.
    return sends.length === 1
      ? Effect.interrupt
      : Effect.succeed({
          message: runMessage(input.slug, "m-sent", input.to, input.text, "queued"),
        });
  });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${supervisor.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await live.push(
    liveState({
      runs: [
        pairRun("run-send", {
          driver: [ThreadId.make("run-send-driver")],
          supervisor: [supervisor.id],
        }),
      ],
    }),
  );
  await expect.element(recipientToggle("Supervisor")).toHaveAttribute("aria-pressed", "true");
  const draft = () =>
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, supervisor.id))
      ?.prompt ?? "";

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("Ship wave two{Enter}");
  await vi.waitFor(() => expect(sends).toHaveLength(1));
  await expect
    .element(
      page.getByText("Couldn't confirm the message was queued. Sending again won't duplicate it."),
    )
    .toBeVisible();
  expect(draft()).toBe("Ship wave two");
  expect(runHeader()).not.toBeNull();

  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(sends).toHaveLength(2));
  expect(sends[0]).toMatchObject({ slug: "run-send", to: "supervisor", text: "Ship wave two" });
  expect(sends[1]!.clientRequestId).toBe(sends[0]!.clientRequestId);
  await vi.waitFor(() => expect(draft()).toBe(""));
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("message.dispatch");
});

it("Message supervisor and Reply address the supervisor and focus the composer", async () => {
  const driver = threadWithHistory("run-reply-driver", 1);
  using _environment = installFakeEnvironment([driver]);
  using live = serveLiveState();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await showRunStatusCard(driver.id);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${driver.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const question = "Should the migration run before the deploy?";
  await live.push(
    liveState({
      runs: [
        pairRun("run-reply", {
          driver: [driver.id],
          supervisor: [ThreadId.make("run-reply-supervisor")],
        }),
      ],
      decisions: [supervisorQuestion("run-reply", question)],
    }),
  );
  const editor = page.getByTestId("composer-editor");

  await recipientToggle("Driver").click();
  await expect.element(recipientToggle("Driver")).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Message supervisor" }).click();
  await expect.element(recipientToggle("Supervisor")).toHaveAttribute("aria-pressed", "true");
  await expect.element(editor).toHaveFocus();

  await recipientToggle("Driver").click();
  await page
    .getByRole("region", { name: "Pair status" })
    .getByRole("button", { name: "Reply" })
    .click();
  await expect.element(recipientToggle("Supervisor")).toHaveAttribute("aria-pressed", "true");
  await expect.element(editor).toHaveFocus();
  expect(
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, driver.id))
      ?.prompt,
  ).toBe(`> ${question}\n\n`);
});

/** Resubscribes the shared connection's server config, which an earlier test in this file loaded. */
function reloadServerConfig() {
  const label = `environment-data:server:config-projection:${ENVIRONMENT_ID}`;
  for (const atom of appAtomRegistry.getNodes().keys()) {
    if (typeof atom !== "string" && atom.label?.[0] === label) appAtomRegistry.refresh(atom);
  }
}

it("a rate-limited run shows its banner in the composer", async () => {
  const driver = threadWithHistory("run-limited-driver", 1);
  using _environment = installFakeEnvironment([driver], {
    providers: [
      CODEX_PROVIDER,
      {
        ...CLAUDE_PROVIDER,
        usageLimits: {
          checkedAt: RUN_AT,
          windows: [
            {
              id: "five-hour",
              kind: "session",
              label: "5-hour",
              usedPercent: 100,
              resetsAt: "2099-01-01T00:00:00.000Z",
            },
          ],
        },
      },
    ],
  });
  reloadServerConfig();
  using _restoreConfig = { [Symbol.dispose]: reloadServerConfig };
  using live = serveLiveState();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${driver.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${driver.id}.`)).toBeVisible();
  await live.push(
    liveState({
      runs: [
        pairRun("run-limited", {
          driver: [driver.id],
          supervisor: [ThreadId.make("run-limited-supervisor")],
        }),
      ],
    }),
  );

  await expect
    .element(page.getByText(/the run can't act on them until the window resets\.$/))
    .toBeVisible();
  expect(runHeader()).not.toBeNull();
});

/** Offline, the thread view stays only for a thread the shell lists. */
async function shellLists(threadId: ThreadId) {
  await vi.waitFor(() =>
    expect(
      Option.getOrNull(
        appAtomRegistry.get(environmentShell.stateValueAtom(ENVIRONMENT_ID)).snapshot,
      )?.threads.map((thread) => thread.id),
    ).toContain(threadId),
  );
}

it("an offline run's banner replaces the environment banner, and its Retry now reconnects", async () => {
  const driver = threadWithHistory("run-offline-driver", 1);
  using _environment = installFakeEnvironment([driver]);
  using live = serveLiveState();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${driver.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${driver.id}.`)).toBeVisible();
  await live.push(
    liveState({
      runs: [
        pairRun("run-offline", {
          driver: [driver.id],
          supervisor: [ThreadId.make("run-offline-supervisor")],
        }),
      ],
    }),
  );
  await vi.waitFor(() => expect(runHeader()).not.toBeNull());
  await shellLists(driver.id);

  using connection = await dropConnection();
  const runBanner = page.getByText(
    "It was running when last seen. Sending resumes when it's back.",
  );
  await expect.element(runBanner).toBeVisible();
  // The environment banner shows at once for an offline machine, so its absence is the filter.
  expect(readEnvironment(ENVIRONMENT_ID)?.connection.phase).toBe("error");
  expect(page.getByText(/ is offline$/).query()).toBeNull();
  expect(page.getByRole("button", { name: "Reconnect", exact: true }).query()).toBeNull();
  expect(runHeader()).not.toBeNull();

  connection.restore();
  await page.getByRole("button", { name: "Retry now" }).click();
  await expect.element(runBanner).not.toBeInTheDocument();
  expect(readEnvironment(ENVIRONMENT_ID)?.connection.phase).toBe("connected");
  expect(runHeader()).not.toBeNull();
});

it("the status card stays reachable beside the open inline details card", async () => {
  using _styles = applyAppStylesheet();
  const driver = threadWithHistory("run-card-driver", 1);
  using _environment = installFakeEnvironment([driver]);
  using live = serveLiveState();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  await page.viewport(1280, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${driver.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${driver.id}.`)).toBeVisible();
  await live.push(
    liveState({
      runs: [
        pairRun("run-card", {
          driver: [driver.id],
          supervisor: [ThreadId.make("run-card-supervisor")],
        }),
      ],
    }),
  );

  const statusCard = page.getByRole("region", { name: "Pair status" });
  await expect.element(statusCard).toBeVisible();
  expect(document.querySelector('[data-thread-details-panel="inline"]')).not.toBeNull();
});

it("a device awaiting approval keeps its environment banner in the run view", async () => {
  const { ConnectionTransientError } = await import("@t3tools/client-runtime/connection");
  const driver = threadWithHistory("run-approval-driver", 1);
  using _environment = installFakeEnvironment([driver]);
  using live = serveLiveState();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${driver.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  await expect.element(page.getByText(`Answer 0 for ${driver.id}.`)).toBeVisible();
  await live.push(
    liveState({
      runs: [
        pairRun("run-approval", {
          driver: [driver.id],
          supervisor: [ThreadId.make("run-approval-supervisor")],
        }),
      ],
    }),
  );
  await vi.waitFor(() => expect(runHeader()).not.toBeNull());
  await shellLists(driver.id);

  using _connection = await dropConnection();
  await expect
    .element(page.getByText("It was running when last seen. Sending resumes when it's back."))
    .toBeVisible();
  // The next attempt is turned away until the host approves this device.
  using _pending = vi.spyOn(fakeDriver, "connect").mockImplementation(() =>
    Effect.fail(
      new ConnectionTransientError({
        reason: "approval-pending",
        detail: "This device is waiting for approval on the host.",
      }),
    ),
  );
  await page.getByRole("button", { name: "Retry now" }).click();
  await expect.element(page.getByText(/is waiting to approve this device$/)).toBeVisible();
  expect(readEnvironment(ENVIRONMENT_ID)?.connection.awaitingApproval).toBe(true);
  expect(runHeader()).not.toBeNull();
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

it("recovers a saved voice recording from IndexedDB when reloaded mid-upload", async () => {
  const thread = threadWithHistory("thread-voice-reload", 1);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  const recording = new File([new Uint8Array(32_044)], "recording-1700000000000.wav", {
    type: "audio/wav",
  });
  saveVoiceRecording(recording);
  using _cleanup = { [Symbol.dispose]: () => forgetVoiceRecording(recording.name) };
  await vi.waitFor(async () =>
    expect(
      await readVoiceRecording({ name: recording.name, sizeBytes: recording.size }),
    ).not.toBeNull(),
  );

  useComposerDraftStore.getState().addFiles(threadRef, [
    {
      type: "file",
      id: "voice-reload-1",
      name: recording.name,
      mimeType: "audio/wav",
      sizeBytes: recording.size,
      file: recording,
    },
  ]);
  window.dispatchEvent(new Event("beforeunload"));
  await useComposerDraftStore.persist.rehydrate();
  const hydrated = useComposerDraftStore.getState().getComposerDraft(threadRef)?.files[0];
  expect(hydrated && composerFileNeedsReattach(hydrated)).toBe(true);

  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  using _uploads = acceptAttachmentUploads();
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 0 for ${thread.id}.`)).toBeVisible();

  await vi.waitFor(() => {
    const recovered = useComposerDraftStore.getState().getComposerDraft(threadRef)?.files[0];
    expect(recovered?.file).toBeInstanceOf(File);
    expect(recovered?.uploadedAttachmentId).toBe("upload-1");
  });
  await expect.element(page.getByText("Attach again")).not.toBeInTheDocument();
});

// regression: #57058 clicking the open thread's sidebar row again left focus on the row
it("clicking the open thread's sidebar row again keeps the composer ready to type", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("refocus-alpha", 1);
  const beta = threadWithHistory("refocus-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  await using app = await openApp(`/${ENVIRONMENT_ID}/${alpha.id}`);
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  await expect.element(betaRow).toBeVisible();

  await userEvent.click(betaRow);
  await vi.waitFor(() => expect(app.router.state.location.pathname).toContain(beta.id));
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
});

it("F2 right after clicking the open thread's sidebar row still starts its rename", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("rename-alpha", 1);
  const beta = threadWithHistory("rename-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${beta.id}`);
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }),
  );
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();
  const focusedKeys: string[] = [];
  const recordKey = (event: Event) => {
    if (event instanceof KeyboardEvent) focusedKeys.push(event.key);
  };
  editor.element().addEventListener("keydown", recordKey);
  await userEvent.keyboard("{F2}");
  editor.element().removeEventListener("keydown", recordKey);
  await vi.waitFor(() =>
    expect(document.querySelector(`[data-sidebar-row="${betaKey}"] input`)).toHaveFocus(),
  );
  // The focused surface (a terminal, when one has focus) must not also receive the F2.
  expect(focusedKeys).toEqual([]);
});

it("a confirmed sidebar rename shows the new title while the server is saving it", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("rename-pending", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.metadata.update",
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const threadKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, thread.id));
  const row = await vi.waitFor(() => {
    const element = document.querySelector<HTMLElement>(
      `[role="button"][data-sidebar-row="${threadKey}"]`,
    );
    expect(element).not.toBeNull();
    return element!;
  });
  await userEvent.click(page.elementLocator(row));
  await userEvent.keyboard("{F2}");
  const input = await vi.waitFor(() => {
    const element = document.querySelector<HTMLInputElement>(
      `[data-sidebar-row="${threadKey}"] input`,
    );
    expect(element).toHaveFocus();
    return element!;
  });
  await userEvent.fill(page.elementLocator(input), "Deployment tasks");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().map((command) => command.type)).toContain("thread.metadata.update"),
  );

  await vi.waitFor(() =>
    expect(document.querySelector(`[data-sidebar-row="${threadKey}"] input`)).toBeNull(),
  );
  expect(document.querySelector(`[data-sidebar-row="${threadKey}"]`)?.textContent).toContain(
    "Deployment tasks",
  );
  expect(document.querySelector(`[data-sidebar-row="${threadKey}"]`)?.textContent).not.toContain(
    thread.title,
  );
});

it("/fork in an embedded side chat forks from its last completed response", async () => {
  await page.viewport(1400, 900);
  const parent = threadWithHistory("parent-fork", 1);
  const sideChat = { ...threadWithHistory("side-fork", 1), sideChatOf: parent.id };
  const parentRef = scopeThreadRef(ENVIRONMENT_ID, parent.id);
  const sideChatRef = scopeThreadRef(ENVIRONMENT_ID, sideChat.id);
  using _environment = installFakeEnvironment([parent, sideChat], { acceptCommands: true });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${parent.id}`);
  await expect.element(page.getByText(`Answer 0 for ${parent.id}.`)).toBeVisible();
  act(() => useRightPanelStore.getState().openThread(parentRef, sideChat.id));
  await expect.element(page.getByText(`Answer 0 for ${sideChat.id}.`)).toBeVisible();

  const sideEditor = page.getByTestId("side-thread-pane").getByTestId("composer-editor");
  await userEvent.click(sideEditor);
  await insertText("/fork");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    expect(
      dispatchedCommands().find((command) => command.type === "thread.fork"),
      "side chat /fork dispatches thread.fork",
    ).toEqual(
      expect.objectContaining({
        sourceThreadId: sideChat.id,
        sourcePoint: { type: "run", runId: sideChat.runs[0]!.id },
      }),
    );
  });
  await expect
    .element(page.getByRole("textbox", { name: `Message ${sideChat.title} fork`, exact: true }))
    .toBeVisible();
  expect(readComposerDraftPrompt(sideChatRef)).toBe("");
});

it("a model picked for an existing thread reaches the server before any message is sent", async () => {
  const stored = {
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5.4",
    options: [{ id: "reasoningEffort", value: "high" }],
  };
  const thread = { ...threadWithHistory("thread-model-pick", 1), modelSelection: stored };
  const aliasThread = {
    ...threadWithHistory("thread-model-alias", 1),
    modelSelection: { ...stored, model: "gpt-5-codex" },
  };
  using _environment = installFakeEnvironment([thread, aliasThread], { acceptCommands: true });
  await using app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText("Answer 0 for thread-model-pick.")).toBeVisible();

  const modelSets = () =>
    dispatchedCommands().filter((command) => command.type === "thread.model-selection.set");

  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.5/ }).click();
  await vi.waitFor(() =>
    expect(modelSets()).toEqual([
      expect.objectContaining({
        threadId: thread.id,
        modelSelection: { instanceId: "codex", model: "gpt-5.5" },
      }),
    ]),
  );

  // A thread stored under an alias keeps its options when its canonical model is picked.
  await userEvent.keyboard("{Escape}");
  await app.router.navigate({ href: `/${ENVIRONMENT_ID}/${aliasThread.id}` });
  await expect.element(page.getByText("Answer 0 for thread-model-alias.")).toBeVisible();
  await page.getByRole("button", { name: "GPT-5.4", exact: true }).click();
  await page.getByRole("option", { name: /GPT-5\.4/ }).click();
  await vi.waitFor(() =>
    expect(modelSets().at(-1)).toEqual(
      expect.objectContaining({ threadId: aliasThread.id, modelSelection: stored }),
    ),
  );
});

const CLAUDE = ProviderInstanceId.make("claudeAgent");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

/** A Claude thread whose 250k-token context went cold long ago, with its native thread kept for handoff. */
function coldClaudeThread(threadId = "thread-claude") {
  const thread = threadWithHistory(threadId, 3, {
    instanceId: CLAUDE,
    model: "claude-opus-4-6",
  });
  const at = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
  const providerThread: OrchestrationV2ProviderThread = {
    id: ProviderThreadId.make("provider-thread-claude"),
    driver: CLAUDE_DRIVER,
    providerInstanceId: CLAUDE,
    providerSessionId: null,
    appThreadId: thread.id,
    ownerNodeId: null,
    nativeThreadRef: { driver: CLAUDE_DRIVER, nativeId: "native-claude", strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 3,
    handoffIds: [],
    forkedFrom: null,
    pendingBackgroundTasks: [],
    contextUsage: { usedTokens: 250_000, maxTokens: 1_000_000 },
    nativeMetadata: null,
    goal: null,
    createdAt: at,
    updatedAt: at,
  };
  return { ...thread, providerThreads: [providerThread] };
}

it("sends a Codex follow-up on a cold Claude thread without compacting first", async () => {
  const thread = coldClaudeThread();
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    providers: [CLAUDE_PROVIDER, CODEX_PROVIDER],
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByText(`Answer 2 for ${thread.id}.`)).toBeVisible();
  const compactAndSend = page.getByRole("button", { name: "Compact and send" });
  await expect.element(compactAndSend).toBeVisible();

  await page.getByRole("button", { name: "Claude Opus 4.6", exact: true }).click();
  // The picker lists only the active provider's models until you search.
  await userEvent.type(page.getByPlaceholder("Search models..."), "GPT-5.4");
  await page.getByRole("option", { name: "GPT-5.4", exact: false }).click();
  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
  await expect.element(compactAndSend).not.toBeInTheDocument();
  // Picking a model leaves the composer's settings menu open.
  await userEvent.keyboard("{Escape}");

  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.type(editor, "keep going");
  await userEvent.keyboard("{Enter}");

  const messages = () =>
    dispatchedCommands().flatMap((command) =>
      command.type === "message.dispatch"
        ? [{ text: command.text, instanceId: command.modelSelection?.instanceId }]
        : [],
    );
  const sent = { text: "keep going", instanceId: CODEX_PROVIDER.instanceId };
  await vi.waitFor(() => expect(messages()).toContainEqual(sent));
  expect(messages()).toEqual([sent]);
});

async function openBootstrapThread(codex: Record<string, unknown>) {
  const thread = { ...threadWithHistory("thread-bootstrap", 0), title: "New thread" };
  await using stack = new AsyncDisposableStack();
  stack.use(
    installFakeEnvironment([thread], { providers: [codex, CLAUDE_PROVIDER], acceptCommands: true }),
  );
  stack.use(await openApp(`/${ENVIRONMENT_ID}/${thread.id}`));
  return stack.move();
}

// `t3` in a folder makes one empty thread there on Codex, whether or not Codex is installed.
it("the empty thread the server made on Codex uses the agent that is set up", async () => {
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "error",
    auth: { status: "unknown" },
    message: "Codex CLI (`codex`) is not installed or not on PATH.",
    setup: { canAuthenticate: true, canInstall: true },
  });

  await expect.element(page.getByRole("button", { name: /Opus 4\.6/ })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "GPT-5.4", exact: true }))
    .not.toBeInTheDocument();
  await expect.element(page.getByText(/Codex is not set up/)).not.toBeInTheDocument();

  // The first message goes to the agent the composer shows.
  const editor = page.getByTestId("composer-editor");
  // The send needs the project, which arrives with the shell snapshot.
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await userEvent.keyboard("hello{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        modelSelection: expect.objectContaining({ instanceId: CLAUDE_PROVIDER.instanceId }),
      }),
    ),
  );
});

it("keeps Codex while it is still being checked", async () => {
  // The first status before a check reads as not installed, but is not known yet.
  await using _app = await openBootstrapThread({
    ...CODEX_PROVIDER,
    installed: false,
    version: null,
    status: "warning",
    auth: { status: "unknown" },
  });

  await expect.element(page.getByRole("button", { name: "GPT-5.4", exact: true })).toBeVisible();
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

const sidebarProfile = (id: string, environmentIds: SidebarProfile["environmentIds"]) => ({
  id,
  name: id,
  icon: "house",
  iconColor: "violet",
  theme: null,
  environmentIds,
  coordinatorEnvironmentId: null,
});

// This environment's login belongs to the first workspace, so only the open one explains "work".
const SIDEBAR_PROFILES = [sidebarProfile("personal", [ENVIRONMENT_ID]), sidebarProfile("work", [])];

function openWorkWorkspace(): Disposable {
  activateProfile("work");
  return { [Symbol.dispose]: () => window.localStorage.removeItem(ACTIVE_PROFILE_STORAGE_KEY) };
}

const tagCommands = () =>
  dispatchedCommands().filter((command) => command.type === "thread.tag.set");

const expectTagFailureLogged = (warn: { mock: { calls: ReadonlyArray<ReadonlyArray<unknown>> } }) =>
  vi.waitFor(() =>
    expect(warn.mock.calls.map(([message]) => String(message))).toContainEqual(
      expect.stringMatching(/^\[atom-command\] .* failed$/),
    ),
  );

/** Succeeds every call to `method` once `release` is called. */
function holdSuccess<Input>(method: string, value: unknown) {
  const held = Promise.withResolvers<void>();
  const calls: Input[] = [];
  const answer = answerRpc(method, (input: Input) => {
    calls.push(input);
    return Effect.promise(() => held.promise).pipe(Effect.as(value));
  });
  return { calls, release: held.resolve, [Symbol.dispose]: () => answer[Symbol.dispose]() };
}

it("saves a first message's new chat in the workspace that was open at send", async () => {
  using _environment = installFakeEnvironment([], {
    settings: { sidebarProfiles: SIDEBAR_PROFILES },
    holdCommand: (command) => command.type === "thread.tag.set",
    acceptCommands: true,
  });
  using _workspace = openWorkWorkspace();
  using launch = holdSuccess<OrchestrationV2ThreadLaunchInput>(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    { sequence: 1 },
  );
  const draftId = DraftId.make("draft-filed");
  const threadId = ThreadId.make("thread-filed");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });
  await using _app = await openApp(`/draft/${draftId}`);
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(editor);
  await insertText("File this chat");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(launch.calls).toHaveLength(1));
  expect(tagCommands()).toEqual([]);

  activateProfile("personal");
  launch.release();
  await vi.waitFor(() =>
    expect(tagCommands()).toEqual([
      expect.objectContaining({ threadId, tag: "profile:work", tagged: true }),
    ]),
  );

  using warn = vi.spyOn(console, "warn");
  await rejectPendingCommand("Tag refused");
  await expectTagFailureLogged(warn);
  await expect.element(editor).not.toHaveTextContent("File this chat");
  await expect.element(page.getByText("Message not sent")).not.toBeInTheDocument();
  expect(tagCommands()).toHaveLength(1);
});

it("saves each chat one message starts with several models in the open workspace", async () => {
  using _environment = installFakeEnvironment([], {
    // Multiple models are refused by a server without it.
    capabilities: { requiredWorktreeBootstrap: true },
    providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
    settings: { sidebarProfiles: SIDEBAR_PROFILES },
    acceptCommands: true,
    holdCommand: (command) => command.type === "thread.tag.set",
  });
  using _workspace = openWorkWorkspace();
  using _refs = answerRpc(WS_METHODS.vcsListRefs, () =>
    Effect.succeed({
      refs: [],
      isRepo: true,
      hasPrimaryRemote: false,
      nextCursor: null,
      totalCount: 0,
    }),
  );
  using layout = holdSuccess(WS_METHODS.workspaceLayoutCommands, { commands: [] });
  using launch = holdSuccess<OrchestrationV2ThreadLaunchInput>(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    { sequence: 1 },
  );
  launch.release();
  const draftId = DraftId.make("draft-filed-models");
  const threadId = ThreadId.make("thread-filed-models");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
      threadId,
      branch: "main",
      envMode: "worktree",
      workspaceExplicit: true,
    });
  await using _app = await openApp(`/draft/${draftId}`);
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toBeVisible();
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await act(() =>
    appAtomRegistry.set(
      draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, threadId))),
      [CODEX_PROVIDER, CLAUDE_PROVIDER].map((provider) =>
        createModelSelection(
          ProviderInstanceId.make(provider.instanceId),
          provider.models[0]!.slug,
        ),
      ),
    ),
  );
  await userEvent.click(editor);
  await insertText("File both chats");
  await userEvent.keyboard("{Enter}");

  // Switching while the send still waits must not move the chats.
  await vi.waitFor(() => expect(layout.calls).toHaveLength(1));
  activateProfile("personal");
  layout.release();

  await vi.waitFor(() => expect(tagCommands()).toHaveLength(2));
  expect(launch.calls).toHaveLength(2);
  expect(tagCommands()).toEqual(
    expect.arrayContaining(
      launch.calls.map(({ threadId }) =>
        expect.objectContaining({ threadId, tag: "profile:work", tagged: true }),
      ),
    ),
  );
  using warn = vi.spyOn(console, "warn");
  await rejectPendingCommand("Tag refused");
  await expectTagFailureLogged(warn);
});

it("saves a dictated first message in the workspace open when send was pressed", async () => {
  using _environment = installFakeEnvironment([], {
    capabilities: { voiceTranscription: true },
    settings: { sidebarProfiles: SIDEBAR_PROFILES },
    acceptCommands: true,
  });
  using _workspace = openWorkWorkspace();
  using launch = holdSuccess<OrchestrationV2ThreadLaunchInput>(
    ORCHESTRATION_V2_WS_METHODS.launchThread,
    { sequence: 1 },
  );
  launch.release();
  using dictation = fakeDictation();
  const draftId = DraftId.make("draft-filed-dictated");
  const threadId = ThreadId.make("thread-filed-dictated");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, { threadId });
  await using _app = await openApp(`/draft/${draftId}`);
  await expect.element(page.getByText("render", { exact: true }).first()).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Start voice input" }));
  await expect.element(page.getByRole("button", { name: "Stop voice input" })).toBeVisible();
  await userEvent.click(page.getByRole("button", { name: "Submit message" }));

  // The same draft stays on screen while the transcript is still on its way.
  activateProfile("personal");
  dictation.finish("File the dictated chat");
  await vi.waitFor(() =>
    expect(tagCommands()).toEqual([
      expect.objectContaining({ threadId, tag: "profile:work", tagged: true }),
    ]),
  );
});

/** A microphone and a transcriber that answers only when the test says so. */
function fakeDictation() {
  const transcript = Promise.withResolvers<string>();
  const environmentFetch = globalThis.fetch;
  // The fake environment has no voice endpoints; disposing it restores the real fetch.
  globalThis.fetch = async (input, init) =>
    String(input instanceof Request ? input.url : input).endsWith("/voice/status")
      ? Response.json({
          supported: true,
          state: "ready",
          modelId: "test-model",
          model: "Test",
          size: 1,
          supportsStreaming: false,
          supportsTranslation: false,
          acceleration: "auto",
          benchmarkTier: "accelerated",
          modelUnloadTimeout: "min_15",
          gpuDevices: [],
        })
      : environmentFetch(input, init);
  const platform = vi.mocked(createBrowserVoiceInputPlatform).mockReturnValue({
    recorder: {
      uri: "blob:recording",
      prepareToRecordAsync: async () => {},
      record() {},
      stop: async () => {},
    },
    transcriber: {
      prepare: async () => ({ locale: "en", transcribe: () => transcript.promise }),
    },
    cancelRecording() {},
    deleteRecording() {},
  } as never);
  chooseAudioDestination({ kind: "environment", environmentId: ENVIRONMENT_ID });
  return {
    finish: transcript.resolve,
    [Symbol.dispose]: () => {
      globalThis.fetch = environmentFetch;
      platform.mockReset();
      chooseAudioDestination(null);
    },
  };
}

it("leaves an existing thread's workspace alone when a message is sent to it", async () => {
  const thread = threadWithHistory("thread-already-filed", 1);
  using _environment = installFakeEnvironment([thread], {
    settings: { sidebarProfiles: SIDEBAR_PROFILES },
    acceptCommands: true,
  });
  using _workspace = openWorkWorkspace();
  await using mounted = await mountComposerThread(thread);
  const sent = (text: string) =>
    vi.waitFor(() =>
      expect(dispatchedCommands()).toContainEqual(
        expect.objectContaining({ type: "message.dispatch", threadId: thread.id, text }),
      ),
    );
  await insertText("keep going");
  await userEvent.keyboard("{Enter}");
  await sent("keep going");
  await expect.element(mounted.editor).not.toHaveTextContent("keep going");
  // A second send starts only once the first has finished, after any tag would have gone out.
  await insertText("and again");
  await userEvent.keyboard("{Enter}");
  await sent("and again");
  expect(tagCommands()).toEqual([]);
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
