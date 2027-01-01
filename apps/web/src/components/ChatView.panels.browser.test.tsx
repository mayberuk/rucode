import appCss from "~/index.css?inline";
import { recordServerClock } from "@t3tools/client-runtime/clock";
import { createMemoryHistory } from "@tanstack/react-router";
import {
  scopeProjectRef,
  scopeThreadRef,
  scopedThreadKey,
} from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import type { DispatchDecisionCard } from "@t3tools/contracts/pluginCards";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS, type SidebarProfile } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { AppRoot } from "~/AppRoot";
import { DraftId, readComposerDraftPrompt, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useRightPanelStore } from "~/rightPanelStore";
import { createBrowserVoiceInputPlatform } from "~/speech/browserVoiceInput";
import { chooseAudioDestination } from "~/speech/voiceConsent";
import { draftFanoutSelectionsAtom } from "~/components/chat/chatViewSend";
import {
  ACTIVE_PROFILE_STORAGE_KEY,
  activateProfile,
} from "~/components/sidebar/profiles/activeProfile";
import { getRouter } from "~/router";
import { buildAskAboutPullRequestHandoff } from "~/components/pullRequest/pullRequestDetail.logic";
import { writeHandoffToComposer } from "~/components/pullRequest/usePullRequestActions";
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
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { act, render } from "../../test/render";
import { type ComposerBannerStackItem } from "~/components/chat/ComposerBannerStack";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  PNG,
  acceptAttachmentUploads,
  insertText,
  threadWithConfirmQuestion,
  seedHeldComposerItems,
  mountComposerThread,
  LaunchRefused,
  holdRpc,
  RUN_AT,
  serveLiveState,
  liveState,
  useViewport,
} from "../../test/chatViewHarness";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/speech/browserVoiceInput"), { spy: true });

// The inline details card takes its width from the stylesheet; the rest of this file relies on
// unstyled layout, so only the tests that need the card load it.
function applyAppStylesheet(): Disposable {
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  return { [Symbol.dispose]: () => style.remove() };
}

// Layout follows the viewport, which otherwise carries over from the previous test.
await page.viewport(1400, 900);

it("opens Lineage in the right panel alongside the Slack tab", async () => {
  using _styles = applyAppStylesheet();
  const parent = threadWithHistory("lineage-parent", 1);
  const child = {
    ...threadWithHistory("lineage-child", 1),
    providerSubagentOf: parent.id,
  };
  await using _width = await useViewport(1920, 1200);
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

function hostClockAhead(aheadMs: number): Disposable {
  recordServerClock(ENVIRONMENT_ID, {
    serverTimeMs: aheadMs,
    requestedAtMs: 0,
    receivedAtMs: 0,
  });
  return {
    [Symbol.dispose]: () =>
      recordServerClock(ENVIRONMENT_ID, {
        serverTimeMs: undefined,
        requestedAtMs: 0,
        receivedAtMs: 0,
      }),
  };
}

it("a first New worktree send reaches launch while Git status is pending", async () => {
  await using _width = await useViewport(1920, 1200);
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
  using _hostClock = hostClockAhead(120_000);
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
  await expect.element(setup.getByText(/^\d\.\ds$/).first()).toBeVisible();
  await userEvent.click(setup.getByRole("button", { name: "Details" }));
  await expect.element(setup.getByText("Project", { exact: true })).toBeVisible();
  launch.release();
  await expect.element(projectCheck).not.toBeInTheDocument();
  await expect.element(editor).toHaveTextContent("Start without waiting for status");
});

// regression: #52584 "Ask a question" left the caret before the pull request chip, so `/` opened no menu
it("a draft opened with a pull request chip starts with the caret after the chip", async () => {
  await using _width = await useViewport(390, 844);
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

it("opening the right panel keeps the chat on screen", async () => {
  const thread = threadWithHistory("thread-panel", 1);
  using _environment = installFakeEnvironment([thread]);
  await page.viewport(1400, 900);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();

  await act(() =>
    useRightPanelStore.getState().open(scopeThreadRef(ENVIRONMENT_ID, thread.id), "diff"),
  );

  // The chat once rendered forever here, and the app's error screen replaced both.
  await vi.waitFor(() =>
    expect(document.querySelector("[data-active-tab='true']")).toHaveTextContent("Diff"),
  );
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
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

it("answers a thread's open decision from the composer", async () => {
  const thread = threadWithHistory("composer-decision-thread", 1);
  using _environment = installFakeEnvironment([thread]);
  const card: DispatchDecisionCard = {
    id: "dispatch.decision:/home/me/repo#d-1",
    threadId: thread.id,
    kind: "dispatch.decision",
    placement: { type: "time", at: RUN_AT },
    updatedAt: RUN_AT,
    actions: [],
    data: {
      decisionId: "d-1",
      dir: "/home/me/repo",
      decisionKind: "scope",
      question: "Close the initiative without the last wave?",
      options: [
        { key: "drop", label: "Drop the wave and close", recommended: false },
        { key: "keep", label: "Keep it open", recommended: false },
      ],
      defaultKey: null,
      state: "open",
      choice: null,
      chosenBy: null,
      chosenVia: null,
      raisedAt: RUN_AT,
      applyAfter: null,
      resolvedAt: null,
      needsPerson: true,
      protection: null,
      initiative: "nov18",
      part: "ui",
      wave: 3,
      phase: null,
      answerable: "yes",
      answer: null,
    },
  };
  using _cards = answerRpc(WS_METHODS.pluginCardsSubscribeThread, () =>
    Stream.concat(Stream.succeed({ threadId: thread.id, cards: [card] }), Stream.never),
  );
  const answers: unknown[] = [];
  using _answer = answerRpc(WS_METHODS.pluginCardsAnswerDecision, (input: unknown) => {
    answers.push(input);
    return Effect.succeed({ delivery: "started" });
  });
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);

  await page.getByRole("button", { name: /Keep it open/ }).click();
  await page.getByRole("button", { name: "Answer", exact: true }).click();

  await vi.waitFor(() =>
    expect(answers).toEqual([{ threadId: thread.id, cardId: card.id, optionKey: "keep" }]),
  );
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
  await act(() => useRightPanelStore.getState().openThread(parentRef, sideChat.id));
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
