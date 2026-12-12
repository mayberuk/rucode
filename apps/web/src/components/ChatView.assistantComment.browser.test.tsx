import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
import type { ComposerHandleRef } from "~/composerHandleContext";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { ASSISTANT_CITATION_DRAFT_HIGHLIGHT } from "~/lib/assistantCitationHighlights";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";
import { useHeldCommentsStore } from "./chat/comments/heldCommentsStore";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return {
    ...actual,
    layer: Layer.succeed(actual.ConnectionDriver, {
      ...fakeDriver,
      connect(entry: Parameters<FakeDriver["connect"]>[0]) {
        expect(entry.target).toMatchObject({ environmentId: ENVIRONMENT_ID });
        return fakeDriver.connect(entry);
      },
    }),
  };
});

// A linked worktree can resolve the installed package outside the tree that Vite mocks above.
vi.mock(import("@t3tools/client-runtime/connection"), async (original) => {
  const actual = await original();
  const [loadConnection] = Object.values(
    import.meta.glob<typeof actual.Connection>(
      "../../../../packages/client-runtime/src/connection/layer.ts",
    ),
  );
  return { ...actual, Connection: await loadConnection!() };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const composerAvailability = vi.hoisted(() => ({ unavailable: false }));
vi.mock(import("~/composerHandleContext"), async (original) => {
  const actual = await original();
  const wrappers = new WeakMap<ComposerHandleRef, ComposerHandleRef>();
  return {
    ...actual,
    useComposerHandleContext: () => {
      const ref = actual.useComposerHandleContext();
      if (!ref) return null;
      let wrapper = wrappers.get(ref);
      if (!wrapper) {
        wrapper = {
          get current() {
            return composerAvailability.unavailable ? null : ref.current;
          },
          set current(handle) {
            ref.current = handle;
          },
        };
        wrappers.set(ref, wrapper);
      }
      return wrapper;
    },
  };
});

const ANSWER = "Answer 0 for thread-quote.";
const COMMENT = "Check this line.";

const highlighted = (name: string) =>
  [...(CSS.highlights.get(name) ?? [])].map((range) => (range as Range).toString());

async function selectInAnswer(text: string) {
  const target = page.getByText(text, { exact: true });
  await expect.element(target).toHaveStyle({ pointerEvents: "auto" });
  await userEvent.tripleClick(target);
  await expect.element(page.getByRole("group", { name: "Selected text" })).toBeVisible();
}

// Its own file, and one test: the app's shell subscription and the composer draft outlive a test.
it("holds comments on their thread, highlights the passage, and leaves side chat insertion intact", async () => {
  await page.viewport(1400, 900);
  const history = threadWithHistory("thread-quote", 1);
  const thread = {
    ...history,
    items: history.items.map((item) =>
      item.type === "assistant_message" ? { ...item, text: ANSWER } : item,
    ),
  };
  const threadKey = `${ENVIRONMENT_ID}:${thread.id}`;
  useHeldCommentsStore.getState().clear(threadKey);
  using _held = { [Symbol.dispose]: () => useHeldCommentsStore.getState().clear(threadKey) };
  using _composer = {
    [Symbol.dispose]: () => {
      composerAvailability.unavailable = false;
    },
  };
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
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
    locale: false,
  });
  await expect.element(page.getByText(ANSWER)).toBeVisible();
  expect(CSS.highlights.has(ASSISTANT_CITATION_DRAFT_HIGHLIGHT)).toBe(false);

  const editor = page.getByTestId("composer-editor");
  const commentButton = page.getByRole("button", { name: "Comment on selection (C)" });
  const commentInput = page.getByRole("textbox", { name: "Comment on selected text" });
  const quote = {
    version: 1,
    environmentId: ENVIRONMENT_ID,
    threadId: thread.id,
    messageId: "thread-quote-assistant-0",
    start: 0,
    end: 26,
    text: ANSWER,
    prefix: "",
    suffix: "",
  };

  await selectInAnswer(ANSWER);
  const selectedPassage = window.getSelection()!.toString();
  expect(selectedPassage.trim()).toBe(ANSWER);
  composerAvailability.unavailable = true;
  await userEvent.keyboard("c");
  await expect.element(page.getByText("The composer is not ready", { exact: true })).toBeVisible();
  await expect
    .element(
      page.getByText(
        "Try commenting on the selection after the connection or pending input is resolved.",
      ),
    )
    .toBeVisible();
  await expect.element(commentButton).toBeEnabled();
  expect(window.getSelection()?.toString()).toBe(selectedPassage);
  expect(commentInput.query()).toBeNull();
  expect(useHeldCommentsStore.getState().byThread[threadKey]).toBeUndefined();

  composerAvailability.unavailable = false;
  await userEvent.click(commentButton);
  await expect.element(commentInput).toHaveFocus();
  await userEvent.keyboard(COMMENT);
  await userEvent.click(page.getByRole("button", { name: "Add", exact: true }));
  await expect.element(commentInput).not.toBeInTheDocument();
  expect(useHeldCommentsStore.getState().byThread[threadKey]).toEqual([
    { id: expect.any(String), citation: { ...quote, comment: COMMENT } },
  ]);
  await expect.element(editor).toHaveTextContent("");
  expect(document.querySelector("[data-assistant-citation-chip]")).toBeNull();
  await vi.waitFor(() => {
    expect(highlighted(ASSISTANT_CITATION_DRAFT_HIGHLIGHT)).toEqual([ANSWER]);
  });

  await selectInAnswer(ANSWER);
  await userEvent.click(page.getByRole("button", { name: "Ask in side chat", exact: true }));
  const panel = page.getByRole("link", { name: `View cited assistant text: ${ANSWER}` });
  await expect.element(panel).toBeVisible();
  expect(panel.element().closest("[data-side-chat-pane]")).not.toBeNull();
  const sideCitation = collectAssistantCitations(
    panel.element().getAttribute("data-markdown-copy") ?? "",
  );
  expect(sideCitation.map(({ citation }) => citation)).toEqual([quote]);
  await expect.element(editor.first()).toHaveTextContent("");
  expect(useHeldCommentsStore.getState().byThread[threadKey]).toEqual([
    { id: expect.any(String), citation: { ...quote, comment: COMMENT } },
  ]);
  expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([]);
});
