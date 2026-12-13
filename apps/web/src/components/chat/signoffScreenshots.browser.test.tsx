import { createMemoryHistory } from "@tanstack/react-router";
import { MessageId, TurnItemId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  createAssistantTextSelector,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent, type Locator } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getThemeSnapshot, setAppearanceMode, setTheme } from "~/hooks/useTheme";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { useHeldCommentsStore } from "./comments/heldCommentsStore";
import {
  buildAnswersBlock,
  parseConfirmSection,
  type HeldAnswers,
} from "./confirmBlock/confirmBlock.logic";
import { useHeldAnswersStore } from "./confirmBlock/heldAnswersStore";

vi.mock("../../../../../packages/client-runtime/src/connection/driver.ts", async (original) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    original<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

// Vite can resolve the installed package outside this linked worktree.
vi.mock(import("@t3tools/client-runtime/connection"), async (original) => {
  const actual = await original();
  const [loadConnection] = Object.values(
    import.meta.glob<typeof actual.Connection>(
      "../../../../../packages/client-runtime/src/connection/layer.ts",
    ),
  );
  return { ...actual, Connection: await loadConnection!() };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

const button = (name: string) => page.getByRole("button", { name, exact: true });
const disclosure = () => button("What the agent receives");
const questionBlock = () => page.getByRole("group", { name: "Questions from the agent" });

async function capture(name: string, ready: Locator) {
  await expect.element(ready).toBeVisible();
  await document.fonts.ready;
  const path = `/tmp/cp-shots/${name}.png`;
  try {
    await page.screenshot({ path, animations: "disabled" });
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes(`Access denied to "${path}"`)) {
      throw error;
    }
    await page.screenshot({
      path: `../../../../../.claude/work/cp-shots/${name}.png`,
      animations: "disabled",
    });
  }
}

async function mountThread(thread: FakeThread) {
  await page.viewport(1100, 800);
  await using stack = new AsyncDisposableStack();
  const { theme, appearanceMode } = getThemeSnapshot();
  setTheme("t3-chat");
  setAppearanceMode("dark");
  stack.defer(() => {
    setTheme(theme);
    setAppearanceMode(appearanceMode);
  });
  const key = `${ENVIRONMENT_ID}:${thread.id}`;
  stack.defer(() => {
    useHeldCommentsStore.getState().clear(key);
    useHeldAnswersStore.getState().clear(key);
  });
  stack.use(installFakeEnvironment([thread], { acceptCommands: true }));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  stack.use(
    await render(<AppRoot router={router} />, {
      // AppRoot supplies the router and locale providers.
      router: false,
      locale: false,
    }),
  );
  return stack.move();
}

function conversation(name: string, title: string, prompt: string, reply: string) {
  const thread = threadWithHistory(name, 1);
  const [user, assistant] = thread.items;
  if (user?.type !== "user_message" || assistant?.type !== "assistant_message") {
    throw new Error("Expected one user prompt and one assistant reply");
  }
  return {
    thread: {
      ...thread,
      title,
      items: [
        { ...user, text: prompt },
        { ...assistant, text: reply },
      ],
    },
    user,
    assistant,
  };
}

function withSentMessage({ thread, user }: ReturnType<typeof conversation>, text: string) {
  // The fake driver accepts sends without publishing the resulting timeline item.
  const id = `${thread.id}-sent`;
  return {
    ...thread,
    items: [
      ...thread.items,
      {
        ...user,
        id: TurnItemId.make(id),
        messageId: MessageId.make(id),
        ordinal: thread.items.length,
        text,
      },
    ],
  };
}

const FIRST_QUOTE = "The coordinator becomes a RuCode role with its own recorded state.";
const SECOND_QUOTE = "The server can track idle threads, failed runs, and new decisions.";
const THIRD_QUOTE = "It wakes the model only when a rule says judgment is needed.";
const FIRST_COMMENT = "Keep the link visible in both threads.";
const SECOND_COMMENT = "Include slow test runs in this list.";
const HELD_COMMENT = "Show which rule woke the model.";

function commentConversation(name: string) {
  const reply = [FIRST_QUOTE, SECOND_QUOTE, THIRD_QUOTE].join("\n\n");
  const fixture = conversation(
    name,
    "Coordinator and friction",
    "Where are you on the coordinator? Give me your current lean.",
    reply,
  );
  const citation = (text: string, comment: string) => {
    const start = reply.indexOf(text);
    return {
      ...createAssistantTextSelector(reply, start, start + text.length)!,
      version: 1,
      environmentId: ENVIRONMENT_ID,
      threadId: fixture.thread.id,
      messageId: fixture.assistant.messageId,
      comment,
    } as const;
  };
  return { ...fixture, citation };
}

function sentCommentText({ citation }: ReturnType<typeof commentConversation>) {
  return [
    serializeAssistantCitation(citation(FIRST_QUOTE, FIRST_COMMENT)),
    serializeAssistantCitation(citation(SECOND_QUOTE, SECOND_COMMENT)),
    "",
    "Write up the coordinator proposal with those details.",
  ].join("\n");
}

it("captures the comment selection and composer tray", async () => {
  await using _view = await mountThread(commentConversation("signoff-comment-draft").thread);
  const passage = page.getByText(FIRST_QUOTE, { exact: true });
  await expect.element(passage).toHaveStyle({ pointerEvents: "auto" });
  await userEvent.tripleClick(passage);
  await capture("comment-selection-toolbar", page.getByRole("group", { name: "Selected text" }));

  await userEvent.click(button("Comment on selection (C)"));
  await userEvent.fill(
    page.getByRole("textbox", { name: "Comment on selected text" }),
    FIRST_COMMENT,
  );
  await userEvent.click(button("Add"));
  const tray = page.getByRole("list", { name: "Comments to send" });
  await expect.element(tray.getByText(`“${FIRST_QUOTE}”`, { exact: true })).toBeVisible();
  await capture("comment-composer-tray", tray.getByText(FIRST_COMMENT));
});

it("captures the sent comment pairs, disclosure, and transcript markers", async () => {
  const fixture = commentConversation("signoff-comment-sent");
  await using _view = await mountThread(withSentMessage(fixture, sentCommentText(fixture)));
  await expect.element(page.getByText("2 comments", { exact: true })).toBeVisible();
  await capture("comment-sent-pairs", disclosure());

  await userEvent.click(disclosure());
  await capture("comment-sent-expanded", page.getByText(/^> The coordinator becomes/));
  await userEvent.click(disclosure());

  useHeldCommentsStore
    .getState()
    .add(`${ENVIRONMENT_ID}:${fixture.thread.id}`, fixture.citation(THIRD_QUOTE, HELD_COMMENT));
  await expect.element(button("Edit transcript comment 1")).toBeVisible();
  await userEvent.hover(button("Go to comment 1"));
  await capture("comment-transcript-markers", page.getByRole("tooltip").getByText(FIRST_COMMENT));
});

it("captures the answered transcript comment markers", async () => {
  const fixture = commentConversation("signoff-comment-answered");
  const history = threadWithHistory(fixture.thread.id, 2);
  const [, , sent, reply] = history.items;
  if (sent?.type !== "user_message" || reply?.type !== "assistant_message") {
    throw new Error("Expected a sent comment message and an assistant reply");
  }
  await using _view = await mountThread({
    ...history,
    title: fixture.thread.title,
    items: [
      ...fixture.thread.items,
      { ...sent, text: sentCommentText(fixture) },
      { ...reply, text: "The proposal links both threads and covers slow test runs." },
    ],
  });

  const firstMarker = button("Go to comment 1");
  const secondMarker = button("Go to comment 2");
  await expect.element(firstMarker).toHaveAttribute("data-transcript-comment-marker", "answered");
  await expect.element(secondMarker).toHaveAttribute("data-transcript-comment-marker", "answered");
  await capture("comment-transcript-answered", firstMarker);
});

const QUESTIONS = [
  "**Just confirm — 1. Should I draft the Tailscale request for IT?**",
  "**Needs your call — 2. Which release should get the change?**\n- Stable\n- Canary",
  "**Needs your call — 3. What reconnect problem are you seeing?**",
].join("\n\n");
const PARTIAL_ANSWERS: HeldAnswers = {
  1: { picks: [0], edits: {} },
  2: { picks: [1], edits: { 1: "Canary, on Linux" }, note: "Keep ARM covered." },
};
const ALL_ANSWERS: HeldAnswers = {
  ...PARTIAL_ANSWERS,
  3: { picks: [], edits: {}, text: "Recover the session after sleep." },
};

function questionConversation(name: string, questionText = QUESTIONS) {
  return conversation(
    name,
    "Answering the agent's questions",
    "Write up the Tailscale ask and check the release plan.",
    `A few things to settle before I write this up.\n\n${questionText}`,
  );
}

it("captures unanswered, partial, and fully held questions", async () => {
  const fixture = questionConversation("signoff-questions-draft");
  await using _view = await mountThread(fixture.thread);
  await expect
    .element(button("Answers, 0 of 3").getByText("0 of 3", { exact: true }))
    .toBeVisible();
  await capture("questions-unanswered", questionBlock().getByRole("button", { name: /^Yes/ }));

  const key = `${ENVIRONMENT_ID}:${fixture.thread.id}`;
  const questions = parseConfirmSection(QUESTIONS)!.questions;
  const answers = useHeldAnswersStore.getState();
  answers.update(key, fixture.assistant.messageId, questions, () => PARTIAL_ANSWERS);
  await expect
    .element(questionBlock().getByText("Note: Keep ARM covered.", { exact: true }))
    .toBeVisible();
  await capture("questions-partial", button("Answers, 2 of 3"));

  answers.update(key, fixture.assistant.messageId, questions, () => ALL_ANSWERS);
  await capture("questions-answers-held", button("Answers, 3 of 3"));
});

it("captures the sent answer card and its read-only question block", async () => {
  const fixture = questionConversation("signoff-questions-sent");
  const answerBlock = buildAnswersBlock(parseConfirmSection(QUESTIONS)!.questions, ALL_ANSWERS);
  await using _view = await mountThread(
    withSentMessage(fixture, `${answerBlock}\n\nKeep the IT request to one page.`),
  );
  await expect.element(questionBlock()).toBeVisible();
  await capture("questions-sent-card", disclosure());
});

it("captures a read-only question answered from another device", async () => {
  const question = "What should change?";
  const fixture = questionConversation(
    "signoff-questions-elsewhere",
    `**Needs your call — 1. ${question}**`,
  );
  await using _view = await mountThread(
    withSentMessage(fixture, '1. "Already answered from another device"'),
  );
  await expect.element(disclosure()).toBeVisible();
  await capture(
    "questions-answered-elsewhere",
    questionBlock().getByText(question, { exact: true }),
  );
});
