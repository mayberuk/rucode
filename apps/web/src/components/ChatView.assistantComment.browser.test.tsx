import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { collectAssistantCitations } from "@t3tools/shared/assistantCitations";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
import type { ComposerHandleRef } from "~/composerHandleContext";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import {
  ASSISTANT_CITATION_DRAFT_HIGHLIGHT,
  ASSISTANT_CITATION_HOT_HIGHLIGHT,
} from "~/lib/assistantCitationHighlights";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  rejectPendingCommand,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";
import { useHeldCommentsStore } from "./chat/comments/heldCommentsStore";
import { useHeldAnswersStore } from "./chat/confirmBlock/heldAnswersStore";
import { parseConfirmSection, type HeldAnswers } from "./chat/confirmBlock/confirmBlock.logic";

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

const QUESTIONS =
  "**Just confirm — 1. Ready?**\n\n**Needs your call — 2. Which release?**\n- Stable\n- Canary\n\n**Needs your call — 3. When?**";
const PARTIAL = {
  1: { picks: [0], edits: {} },
  2: { picks: [1], edits: { 1: "Canary, on Linux" }, note: "Keep ARM" },
};
const BLOCK = "1. yes\n2. Canary, on Linux (edited: 'on Linux')\n   note: Keep ARM\n3. (no answer)";
const button = (name: string) => page.getByRole("button", { name, exact: true });
const tray = () => page.getByRole("list", { name: "Comments to send" });
const sendAnswers = () => button("Send answers and message");
const preview = () => page.getByRole("dialog", { name: "What the agent receives" });
const dispatchTexts = () =>
  dispatchedCommands()
    .filter((command) => command.type === "message.dispatch")
    .map(({ text }) => text);

async function mountReview(name: string, hold = false, turns = 2) {
  await page.viewport(1400, 950);
  const history = threadWithHistory(name, turns);
  const questionIndex = turns > 2 ? turns - 2 : 1;
  const thread = {
    ...history,
    items: history.items.map((item) =>
      item.type === "assistant_message"
        ? {
            ...item,
            text:
              item.messageId === `${name}-assistant-0`
                ? "Alpha"
                : item.messageId === `${name}-assistant-${questionIndex}`
                  ? `Beta\n\n${QUESTIONS}`
                  : item.text,
          }
        : item,
    ),
  };
  const key = `${ENVIRONMENT_ID}:${name}`;
  const comments = useHeldCommentsStore.getState();
  const answers = useHeldAnswersStore.getState();
  await using stack = new AsyncDisposableStack();
  stack.defer(() => {
    comments.clear(key);
    answers.clear(key);
  });
  stack.use(
    installFakeEnvironment([thread], {
      acceptCommands: true,
      holdCommand: (command) => hold && command.type === "message.dispatch",
    }),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${name}`] }));
  await router.load();
  stack.use(
    await render(<AppRoot router={router} />, {
      // AppRoot supplies its own router.
      router: false,
      locale: false,
    }),
  );
  await expect.element(page.getByRole("group", { name: "Questions from the agent" })).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  const replies = thread.items.filter((item) => item.type === "assistant_message");
  const first = replies[0]!;
  const questionReply = replies[questionIndex]!;
  const cleanup = stack.move();
  return {
    [Symbol.asyncDispose]: () => cleanup.disposeAsync(),
    editor,
    key,
    type: async (text: string) => {
      await userEvent.click(editor);
      await cdp().send("Input.insertText", { text });
      await expect.element(editor).toHaveTextContent(text.trim());
    },
    comment: (comment: string, second = false) =>
      comments.add(key, {
        version: 1,
        environmentId: ENVIRONMENT_ID,
        threadId: thread.id,
        messageId: second ? questionReply.messageId : first.messageId,
        text: second ? "Beta" : "Alpha",
        start: 0,
        end: second ? 4 : 5,
        prefix: "",
        suffix: "",
        comment,
      }),
    answer: (held: HeldAnswers = PARTIAL, stale = false) =>
      answers.update(
        key,
        stale ? first.messageId : questionReply.messageId,
        parseConfirmSection(QUESTIONS)!.questions,
        () => held,
      ),
    alpha: `[Assistant quote](t3-citation://v1/environment-render/${name}/${name}-assistant-0?text=Alpha&start=0&end=5&prefix=&suffix=&comment=First)`,
    beta: `[Assistant quote](t3-citation://v1/environment-render/${name}/${name}-assistant-1?text=Beta&start=0&end=4&prefix=&suffix=&comment=Second)`,
  };
}

function rows() {
  return tray()
    .getByRole("listitem")
    .elements()
    .map((row) => row.textContent);
}

it("disables empty and blank drafts, and sends typed text with no held sections", async () => {
  await using view = await mountReview("review-empty");
  view.answer({});
  await expect.element(button("Submit message")).toBeDisabled();
  expect(tray().query()).toBeNull();
  await expect.element(button("Answers, 0 of 3")).toBeVisible();
  await userEvent.click(page.getByRole("textbox", { name: "Answer to question 3" }));
  await userEvent.keyboard("{Enter}");
  await expect.element(view.editor).toHaveFocus();
  expect(dispatchTexts()).toEqual([]);
  await view.type("   ");
  await expect.element(button("Submit message")).toBeDisabled();
  await userEvent.keyboard("{Enter}");
  expect(dispatchTexts()).toEqual([]);
  await view.type("Typed");
  await userEvent.click(button("Submit message"));
  await vi.waitFor(() => expect(dispatchTexts()).toEqual(["Typed"]));
  await expect.element(button("Answers, 0 of 3")).not.toBeInTheDocument();
});

it("counts duplicate passages once per reply, caps the list and restores all numbered rows after collapse", async () => {
  await using view = await mountReview("review-tray");
  view.comment("First");
  await expect.element(button("1 comment on 1 reply")).toHaveAttribute("aria-expanded", "true");
  view.comment("First");
  await expect.element(button("2 comments on 1 reply")).toBeVisible();
  view.comment("Second", true);
  view.comment("Third\nline two\nline three");
  const header = button("4 comments on 2 replies");
  await expect.element(header).toHaveStyle({ height: "36px" });
  await expect.element(tray()).toHaveStyle({ maxHeight: "172px", overflowY: "auto" });
  expect(tray().element().scrollHeight).toBeGreaterThan(172);
  expect(tray().element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
    view.editor.element().getBoundingClientRect().top,
  );
  await expect
    .element(tray().getByText("“Beta”"))
    .toHaveStyle({ fontSize: "12px", whiteSpace: "nowrap", textOverflow: "ellipsis" });
  expect(
    getComputedStyle(
      tray()
        .getByText(/line three/)
        .element(),
    ).webkitLineClamp,
  ).toBe("2");
  await userEvent.click(header);
  await expect.element(header).toHaveAttribute("aria-expanded", "false");
  expect(tray().query()).toBeNull();
  expect(header.element().textContent).toBe("4 comments on 2 replies1234");
  await userEvent.click(header);
  await vi.waitFor(() =>
    expect(rows()).toEqual([
      "1“Alpha”First",
      "2“Alpha”First",
      "3“Beta”Second",
      "4“Alpha”Third\nline two\nline three",
    ]),
  );
});

it("keeps numbered pips and send available in the collapsed narrow composer", async () => {
  await using view = await mountReview("review-narrow");
  view.comment("First");
  view.comment("Second", true);
  await page.viewport(390, 844);
  await userEvent.click(page.getByText("Alpha", { exact: true }));
  await expect.element(button("Expand composer")).toBeVisible();
  const header = button("2 comments on 2 replies");
  await expect.element(header).toBeVisible();
  expect(header.element().textContent).toBe("2 comments on 2 replies12");
  await expect.element(header.getByText("1", { exact: true })).toBeVisible();
  await expect.element(header.getByText("2", { exact: true })).toBeVisible();
  expect(tray().query()).toBeNull();
  await expect.element(button("Send message")).toBeEnabled();
  await userEvent.click(header);
  await expect.element(tray()).toBeVisible();
});

it.each(["Delete", "Backspace", "remove button"])(
  "removes only the targeted duplicate with %s and renumbers through zero",
  async (action) => {
    await using view = await mountReview(`review-remove-${action.replace(" ", "-")}`);
    view.comment("First");
    const id = view.comment("Other");
    await expect.element(tray()).toBeVisible();
    if (action === "remove button") {
      await userEvent.click(button("Remove comment 1"));
    } else {
      (tray().getByRole("button").first().element() as HTMLElement).focus();
      await userEvent.keyboard(`{${action}}`);
    }
    await vi.waitFor(() => expect(rows()).toEqual(["1“Alpha”Other"]));
    expect(useHeldCommentsStore.getState().byThread[view.key]?.map((item) => item.id)).toEqual([
      id,
    ]);
    await userEvent.click(button("Remove comment 1"));
    await expect.element(button("Submit message")).toBeDisabled();
    expect(tray().query()).toBeNull();
    expect(useHeldCommentsStore.getState().byThread[view.key]).toBeUndefined();
  },
);

it("shows actions and heats only the hovered passage, then clears it on leave", async () => {
  await using view = await mountReview("review-hot");
  view.comment("First");
  view.comment("Second", true);
  await expect.element(tray()).toBeVisible();
  const actions = button("Edit comment 2").element().parentElement!;
  expect(getComputedStyle(actions).opacity).toBe("0");
  await userEvent.hover(tray().getByText("Second"));
  const hover = `(hover: hover) matches: ${matchMedia("(hover: hover)").matches}`;
  await vi.waitFor(() => expect(getComputedStyle(actions).opacity, hover).toBe("1"));
  await vi.waitFor(() => expect(highlighted(ASSISTANT_CITATION_HOT_HIGHLIGHT)).toEqual(["Beta"]));
  await expect.element(button("Edit comment 2")).toBeVisible();
  await expect.element(button("Remove comment 2")).toBeVisible();
  await userEvent.hover(view.editor);
  await vi.waitFor(() => expect(highlighted(ASSISTANT_CITATION_HOT_HIGHLIGHT)).toEqual([]));
});

it.each(["click", "Enter"])(
  "jumps to the selected passage with %s without sending",
  async (action) => {
    await using view = await mountReview(`review-jump-${action}`);
    view.comment("First");
    view.comment("Second", true);
    await expect.element(tray()).toBeVisible();
    const row = tray().getByText("Second");
    // Read at the paint: it can take over a second under load, and the app removes it after three.
    const painted = new Promise<string[]>((resolve) => {
      const observer = new MutationObserver(() => {
        observer.disconnect();
        resolve(highlighted("t3-assistant-citation"));
      });
      observer.observe(document.body, {
        subtree: true,
        attributeFilter: ["data-citation-highlighted"],
      });
    });
    if (action === "click") await userEvent.click(row);
    else {
      row.element().closest("button")!.focus();
      await userEvent.keyboard("{Enter}");
    }
    expect(await painted).toEqual(["Beta"]);
    expect(dispatchTexts()).toEqual([]);
  },
);

it.each(["save", "cancel"])(
  "opens the correct held comment at its source for %s",
  async (action) => {
    await using view = await mountReview(`review-edit-${action}`);
    view.comment("First");
    const id = view.comment("Second", true);
    await userEvent.click(button("Edit comment 2"));
    const input = page.getByRole("dialog", { name: "Edit comment" }).getByRole("textbox");
    await expect.element(input).toHaveValue("Second");
    await vi.waitFor(() => expect(highlighted("t3-assistant-citation")).toEqual(["Beta"]));
    await userEvent.fill(input, "Changed");
    if (action === "save") await userEvent.click(button("Save"));
    else await userEvent.keyboard("{Escape}{Escape}");
    await expect.element(input).not.toBeInTheDocument();
    const expected = action === "save" ? "Changed" : "Second";
    expect(rows()).toEqual(["1“Alpha”First", `2“Beta”${expected}`]);
    const held = useHeldCommentsStore.getState().byThread[view.key]!;
    expect([held[1]!.id, held[1]!.citation.comment]).toEqual([id, expected]);
  },
);

it("keeps plain arrows and moves beyond either edge inert and sends two links in keyboard tray order before text", async () => {
  await using view = await mountReview("review-order");
  view.comment("First");
  view.comment("Second", true);
  await expect.element(tray()).toBeVisible();
  tray().getByText("First").element().closest("button")!.focus();
  const initial = ["1“Alpha”First", "2“Beta”Second"];
  const swapped = ["1“Beta”Second", "2“Alpha”First"];
  await userEvent.keyboard("{ArrowDown}");
  expect(rows()).toEqual(initial);
  await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
  expect(rows()).toEqual(initial);
  await userEvent.keyboard("{Alt>}{ArrowDown}{/Alt}");
  expect(rows()).toEqual(swapped);
  await userEvent.keyboard("{Alt>}{ArrowDown}{/Alt}");
  expect(rows()).toEqual(swapped);
  await userEvent.keyboard("{Alt>}{ArrowUp}{/Alt}");
  expect(rows()).toEqual(initial);
  await userEvent.keyboard("{Alt>}{ArrowDown}{/Alt}");
  await view.type("Typed");
  await userEvent.click(button("Submit message"));
  await vi.waitFor(() => expect(dispatchTexts()).toEqual([`${view.beta}\n${view.alpha}\n\nTyped`]));
  await expect.element(tray()).not.toBeInTheDocument();
  expect(useHeldCommentsStore.getState().byThread[view.key]).toBeUndefined();
});

it.each(["pointerup", "pointercancel"])(
  "resolves a drag of the first comment onto the last on %s",
  async (end) => {
    await using view = await mountReview(`review-drag-${end}`);
    view.comment("First");
    view.comment("Second", true);
    view.comment("Third");
    await expect.element(tray()).toBeVisible();
    const first = tray().getByText("First");
    const from = first.element().getBoundingClientRect();
    const to = tray().getByText("Third").element().getBoundingClientRect();
    const pointer = (type: string, y: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        isPrimary: true,
        button: 0,
        buttons: type === "pointermove" || type === "pointerdown" ? 1 : 0,
        clientX: from.x + 10,
        clientY: y,
      });
    await act(() => first.element().dispatchEvent(pointer("pointerdown", from.y)));
    for (const y of [from.y + 10, to.y - 10, to.y]) {
      await act(() => document.dispatchEvent(pointer("pointermove", y)));
    }
    await act(() => document.dispatchEvent(pointer(end, to.y)));
    expect(rows()).toEqual(
      end === "pointerup"
        ? ["1“Beta”Second", "2“Alpha”Third", "3“Alpha”First"]
        : ["1“Alpha”First", "2“Beta”Second", "3“Alpha”Third"],
    );
  },
);

it("sends only a comment when the editor is empty", async () => {
  await using view = await mountReview("review-link");
  view.comment("First");
  await userEvent.click(button("Submit message"));
  await vi.waitFor(() => expect(dispatchTexts()).toEqual([view.alpha]));
  await expect.element(tray()).not.toBeInTheDocument();
});

it("drops stale answers instead of showing or sending them against the newer block", async () => {
  await using view = await mountReview("review-stale");
  view.answer(PARTIAL, true);
  await vi.waitFor(() => expect(useHeldAnswersStore.getState().byThread[view.key]).toBeUndefined());
  await expect.element(button("Answers, 0 of 3")).toBeVisible();
  await expect.element(button("Submit message")).toBeDisabled();
  await view.type("Fresh");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(dispatchTexts()).toEqual(["Fresh"]));
});

it("counts a lone note as zero picks, jumps to the first option and clears only answers", async () => {
  await using view = await mountReview("review-note");
  view.answer({ 2: { picks: [], edits: {}, note: "Check" } });
  const pill = button("Answers, 0 of 3");
  await expect.element(pill).toHaveAttribute("aria-expanded", "false");
  expect(preview().query()).toBeNull();
  await expect.element(sendAnswers()).toBeEnabled();
  await userEvent.click(pill);
  await expect.element(preview()).toBeVisible();
  expect(preview().element().querySelector("pre")!.textContent).toBe(
    "1. (no answer)\n2. (no answer)\n   note: Check\n3. (no answer)",
  );
  await userEvent.click(button("Go to question 1"));
  await expect.element(page.getByRole("button", { name: /^Yes/ })).toHaveFocus();
  view.comment("First");
  await view.type("Retain");
  await userEvent.click(pill);
  await userEvent.click(button("Clear answers"));
  await expect.element(pill).toBeVisible();
  expect(useHeldAnswersStore.getState().byThread[view.key]).toBeUndefined();
  expect(rows()).toEqual(["1“Alpha”First"]);
  expect(view.editor.element().textContent).toBe("Retain");
  await expect.element(button("Submit message")).toBeEnabled();
});

it("shows the answer placeholder, previews the pick, edit, note and typed text and dispatches exactly that block", async () => {
  await using view = await mountReview("review-answers");
  await userEvent.click(page.getByRole("button", { name: /^Yes/ }));
  await userEvent.click(button("Edit option").last());
  const edit = page.getByRole("textbox", { name: "Edit option 2" });
  await userEvent.fill(edit, "Canary, on Linux");
  await userEvent.keyboard("{Enter}N");
  await userEvent.fill(page.getByRole("textbox", { name: "Note on question 2" }), "Keep ARM");
  await userEvent.keyboard("{Enter}");
  const pill = button("Answers, 2 of 3");
  await expect.element(pill).toBeVisible();
  await expect
    .element(pill.getByText("2 of 3"))
    .toHaveStyle({ fontVariantNumeric: "tabular-nums" });
  await expect.element(page.getByText("Add a message to send with your answers")).toBeVisible();
  await expect.element(sendAnswers()).toBeEnabled();
  await view.type("YES, also ship.  ");
  await userEvent.click(pill);
  await expect.element(preview()).toBeVisible();
  await expect.element(preview()).toHaveClass("dropdown-glass");
  await expect.element(preview().getByText("What the agent receives")).toBeVisible();
  const pre = preview().element().querySelector("pre")!;
  expect(getComputedStyle(pre).fontFamily).toContain("monospace");
  expect(pre.textContent).toBe(`${BLOCK}\n\nYES, also ship.`);
  await userEvent.click(button("Go to question 3"));
  await expect.element(page.getByRole("textbox", { name: "Answer to question 3" })).toHaveFocus();
  await expect.element(preview()).not.toBeInTheDocument();
  await userEvent.click(sendAnswers());
  await vi.waitFor(() => expect(dispatchTexts()).toEqual([`${BLOCK}\n\nYES, also ship.`]));
  await expect.element(pill).not.toBeInTheDocument();
  expect(useHeldAnswersStore.getState().byThread[view.key]).toBeUndefined();
});

it("offers no jump for complete answers and sends once on question Enter without draft text", async () => {
  await using view = await mountReview("review-enter");
  view.answer();
  const field = page.getByRole("textbox", { name: "Answer to question 3" });
  await userEvent.fill(field, "Friday");
  const pill = button("Answers, 3 of 3");
  await userEvent.click(pill);
  await expect.element(preview()).toBeVisible();
  expect(page.getByRole("button", { name: /^Go to question/ }).query()).toBeNull();
  const expected =
    "1. yes\n2. Canary, on Linux (edited: 'on Linux')\n   note: Keep ARM\n3. \"Friday\"";
  expect(preview().element().querySelector("pre")!.textContent).toBe(expected);
  await userEvent.keyboard("{Escape}");
  await expect.element(preview()).not.toBeInTheDocument();
  await expect.element(pill).toHaveFocus();
  await userEvent.click(page.getByText("Friday", { exact: true }));
  await expect.element(field).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(dispatchTexts()).toEqual([expected]));
  await expect.element(pill).not.toBeInTheDocument();
});

it("previews and sends links, answers and text in one dispatch and empties both surfaces", async () => {
  await using view = await mountReview("review-together");
  view.comment("First");
  view.comment("Second", true);
  view.answer();
  await view.type("Typed");
  const expected = `${view.alpha}\n${view.beta}\n\n${BLOCK}\n\nTyped`;
  const pill = button("Answers, 2 of 3");
  await userEvent.click(pill);
  await expect.element(preview()).toBeVisible();
  expect(preview().element().querySelector("pre")!.textContent).toBe(expected);
  await userEvent.keyboard("{Escape}");
  await userEvent.click(sendAnswers());
  await vi.waitFor(() => expect(dispatchTexts()).toEqual([expected]));
  await expect.element(pill).not.toBeInTheDocument();
  expect(tray().query()).toBeNull();
  expect(useHeldCommentsStore.getState().byThread[view.key]).toBeUndefined();
  expect(useHeldAnswersStore.getState().byThread[view.key]).toBeUndefined();
});

it.each(["Retry", ""])(
  "keeps comments and answers and reports rejection after a pending double submit with %j",
  async (typed) => {
    await using view = await mountReview(`review-refused-${typed.length}`, true);
    view.comment("First");
    view.comment("Second", true);
    view.answer();
    if (typed) await view.type(typed);
    await userEvent.click(sendAnswers());
    const expected = typed
      ? `${view.alpha}\n${view.beta}\n\n${BLOCK}\n\nRetry`
      : `${view.alpha}\n${view.beta}\n\n${BLOCK}`;
    await vi.waitFor(() => expect(dispatchTexts()).toEqual([expected]));
    await userEvent.click(view.editor);
    await userEvent.keyboard("{Enter}");
    await rejectPendingCommand("Rejected by the provider");
    await expect.element(page.getByText("Rejected by the provider")).toBeVisible();
    expect(dispatchTexts()).toEqual([expected]);
    expect(rows()).toEqual(["1“Alpha”First", "2“Beta”Second"]);
    await expect.element(button("Answers, 2 of 3")).toBeVisible();
    expect(useHeldAnswersStore.getState().byThread[view.key]?.answers).toEqual(PARTIAL);
    expect(view.editor.element().textContent).toBe(typed);
  },
);

it("keeps the answers pill and its preview reachable in a collapsed composer", async () => {
  await using view = await mountReview("review-narrow-pill");
  view.answer();
  await page.viewport(390, 844);
  await userEvent.click(page.getByText("Alpha", { exact: true }));
  await expect.element(button("Expand composer")).toBeVisible();
  await expect.element(sendAnswers()).toBeEnabled();
  await userEvent.click(button("Answers, 2 of 3"));
  await expect.element(preview()).toBeVisible();
  expect(preview().element().querySelector("pre")!.textContent).toBe(BLOCK);
});

it("remounts distant timeline rows for editing and jumping back to the first unanswered question", async () => {
  await using view = await mountReview("review-distance", false, 32);
  view.comment("First");
  view.answer();
  await expect.element(tray()).toBeVisible();
  expect(page.getByText("Alpha", { exact: true }).query()).toBeNull();
  await userEvent.click(button("Edit comment 1"));
  const input = page.getByRole("dialog", { name: "Edit comment" }).getByRole("textbox");
  await expect.element(input).toHaveValue("First");
  await vi.waitFor(() => expect(highlighted("t3-assistant-citation-comment")).toEqual(["Alpha"]));
  const [held] = [...CSS.highlights.get("t3-assistant-citation-comment")!] as Range[];
  expect(
    getComputedStyle(
      held!.startContainer.parentElement!,
      "::highlight(t3-assistant-citation-comment)",
    ).backgroundColor,
  ).not.toBe("rgba(0, 0, 0, 0)");
  await userEvent.keyboard("{Escape}");
  await expect.element(input).not.toBeInTheDocument();
  const field = page.getByRole("textbox", { name: "Answer to question 3" });
  await expect.element(field).not.toBeInTheDocument();
  await userEvent.click(button("Answers, 2 of 3"));
  await userEvent.click(button("Go to question 3"));
  await expect.element(field).toHaveFocus();
  await vi.waitFor(() => {
    const rect = field.element().getBoundingClientRect();
    expect(rect.top).toBeGreaterThan(0);
    expect(rect.bottom).toBeLessThanOrEqual(tray().element().getBoundingClientRect().top - 36);
  });
});
