import "~/index.css";

import { EnvironmentId, ThreadId, WS_METHODS, type QuestionInboxState } from "@t3tools/contracts";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import {
  addSecondEnvironment,
  answerRpc,
  ENVIRONMENT_ID,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
  type FakeThread,
} from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { ChiefLabels } from "./ChiefLabels";

await installFakeDriver();
const { finishTestAfter, loadRoutes, openApp } = await import("../../../test/openApp");
const { appAtomRegistry } = await import("~/rpc/atomRegistry");

const WORK = ThreadId.make("thread-work");
const OTHER = ThreadId.make("thread-other");
await loadRoutes(`/${ENVIRONMENT_ID}/${OTHER}`, "/needs-you");
const LAPTOP_ID = EnvironmentId.make("environment-laptop");
const AT = "2026-12-26T12:00:00.000Z";

const question = (id: string) => ({
  id,
  source: "question" as const,
  question: `Should we merge ${id}?`,
  initiative: null,
  options: [],
  protected: false,
  estimateUsd: null,
  raisedAt: AT,
  endsAt: null,
  parkedAt: null,
  threads: [],
  threadCount: 0,
  earlier: null,
  changed: null,
  wouldPick: null,
  pending: null,
  progress: null,
});

const ready = (threadId: string) => ({
  threadId: ThreadId.make(threadId),
  threadTitle: threadId,
  source: "report" as const,
  failed: false,
  what: `Change from ${threadId}`,
  how: null,
  link: null,
  installedOn: [],
  reportedAt: AT,
  doneAt: null,
  agedOutAt: null,
  settled: false,
});

/** The first server has Chief on `WORK`, with three questions and two things ready. */
async function openSidebar(
  chief: Partial<FakeThread> = {},
  options: {
    readonly secondServer?: boolean;
    readonly inbox?: Partial<QuestionInboxState>;
  } = {},
) {
  await using stack = new AsyncDisposableStack();
  finishTestAfter(stack);
  await page.viewport(1280, 800);
  appAtomRegistry.reset();
  stack.defer(() => appAtomRegistry.reset());
  stack.use(
    installFakeEnvironment(
      [
        { ...threadWithHistory(WORK, 1), title: "Run the day", ...chief },
        { ...threadWithHistory(OTHER, 1), title: "Fix retries" },
      ],
      { acceptCommands: true, settings: { chiefThreadId: WORK } },
    ),
  );
  const state: QuestionInboxState = {
    status: "ok",
    asOf: AT,
    chiefThreadId: WORK,
    questions: [question("q1"), question("q2"), question("q3")],
    questionTotal: 3,
    parked: [],
    notCounted: { coordinator: 0, agents: 0 },
    ready: [ready("a"), ready("b")],
    olderTotal: 0,
    lastRefusal: null,
    ...options.inbox,
  };
  stack.use(
    answerRpc(WS_METHODS.questionInboxSubscribe, () =>
      Stream.concat(Stream.succeed(state), Stream.never),
    ),
  );
  if (options.secondServer) {
    stack.use(
      await addSecondEnvironment(
        [{ ...threadWithHistory(WORK, 1), title: "Same id, other server" }],
        { environmentId: LAPTOP_ID, label: "laptop" },
      ),
    );
  }
  // Not "/", which redirects to a new draft some time after it loads.
  const screen = stack.use(await openApp(`/${ENVIRONMENT_ID}/${OTHER}`));
  const owned = stack.move();
  return {
    screen,
    path: () => screen.router.state.location.pathname,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

const needsYou = () => page.getByRole("button", { name: "Needs you 3", exact: true });
const readyToTry = () => page.getByRole("button", { name: "Ready to try 2", exact: true });
const rowOf = (environmentId: EnvironmentId) =>
  document.querySelector<HTMLElement>(
    `[data-thread-item="${scopedThreadKey(scopeThreadRef(environmentId, WORK))}"]`,
  );
const sized = (width: string, ui: React.ReactNode) => <div style={{ width }}>{ui}</div>;

describe("ChiefLabels", () => {
  it("shows both counts with different icons, colours and words", async () => {
    await using _screen = await render(sized("300px", <ChiefLabels needsYou={3} readyCount={2} />));

    await expect.element(needsYou()).toHaveTextContent("Needs you3");
    await expect.element(readyToTry()).toHaveTextContent("Ready to try2");
    const [first, second] = [needsYou(), readyToTry()].map((label) => {
      const content = label.element().firstElementChild!;
      return {
        colour: getComputedStyle(content).color,
        icon: content.querySelector("svg")!.getAttribute("class"),
      };
    });
    expect(first!.colour).not.toBe(second!.colour);
    expect(first!.icon).toContain("lucide-circle-question-mark");
    expect(second!.icon).toContain("lucide-circle-check");
  });

  it.each([
    { needsYou: 3, readyCount: 0, shown: ["Needs you 3"] },
    { needsYou: null, readyCount: 2, shown: ["Ready to try 2"] },
    { needsYou: null, readyCount: 0, shown: [] },
    { needsYou: 0, readyCount: 0, shown: ["Needs you, nothing waiting"] },
  ])("shows no zero with $needsYou waiting and $readyCount ready", async (state) => {
    await using screen = await render(<ChiefLabels {...state} />);

    expect([...screen.container.querySelectorAll("button")].map((node) => node.ariaLabel)).toEqual(
      state.shown,
    );
  });

  it("shows Needs you without a number while only an answer that can be undone is left", async () => {
    await using _screen = await render(sized("300px", <ChiefLabels needsYou={0} readyCount={2} />));

    const label = page.getByRole("button", { name: "Needs you, nothing waiting", exact: true });
    await expect.element(label.getByText("Needs you")).toBeVisible();
    expect(label.element().textContent).toBe("Needs you");
  });

  it("keeps the icon, number, name and tooltip when narrow", async () => {
    await using _screen = await render(sized("150px", <ChiefLabels needsYou={3} readyCount={2} />));

    await expect.element(needsYou().getByText("Needs you")).not.toBeVisible();
    await expect.element(needsYou().getByText("3")).toBeVisible();
    await userEvent.hover(needsYou());
    await expect.element(page.getByText("Needs you 3")).toBeVisible();
  });
});

describe("Chief's row", () => {
  it.each(["active", "settled"] as const)(
    "opens the page from an %s row's labels and the thread from the rest of it",
    async (state) => {
      await using app = await openSidebar(
        state === "settled" ? { shell: { settledOverride: "settled" } } : {},
      );
      if (state === "settled") {
        const shelf = await vi.waitUntil(() =>
          document.querySelector<HTMLElement>('[data-sidebar-row="shelf:settled"]'),
        );
        // A real click: the list ignores presses on rows that moved without one.
        if (shelf.getAttribute("aria-expanded") === "false") await userEvent.click(shelf);
      }
      await vi.waitFor(() =>
        expect(rowOf(ENVIRONMENT_ID)?.contains(needsYou().element())).toBe(true),
      );

      await needsYou().click();
      await vi.waitFor(() => expect(app.path()).toBe("/needs-you"));
      expect(app.screen.router.state.location.hash).toBe("");

      await readyToTry().first().click();
      await vi.waitFor(() => expect(app.screen.router.state.location.hash).toBe("ready-to-try"));
      expect(app.path()).toBe("/needs-you");

      await userEvent.click(page.getByText("Run the day").first());
      await vi.waitFor(() => expect(app.path()).toBe(`/${ENVIRONMENT_ID}/${WORK}`));
    },
  );

  it.each([
    { name: "a waiting question", list: "questions", questionTotal: 1 },
    { name: "an expired question", list: "parked", questionTotal: 0 },
  ])("keeps the way to Undo after $name was answered", async ({ list, questionTotal }) => {
    const pending = { label: "Merge it", until: "2099-01-01T00:00:00.000Z" };
    const held = { ...question("q1"), pending };
    await using app = await openSidebar(
      {},
      { inbox: { questions: [], ready: [], [list]: [held], questionTotal } },
    );
    const label = page.getByRole("button", { name: "Needs you, nothing waiting", exact: true });
    await vi.waitFor(() => expect(rowOf(ENVIRONMENT_ID)?.contains(label.element())).toBe(true));

    // The list drops presses on a row for half a second after something else moved it.
    await vi.waitFor(async () => {
      await label.click();
      expect(app.path()).toBe("/needs-you");
    });
  });

  it("says Needs you once when Chief's own status reads it", async () => {
    await using _app = await openSidebar({
      shell: {
        pendingBackgroundTasks: [
          { taskId: "login", kind: "command", awaited: true, needsUserAction: true },
        ],
      },
    });
    await vi.waitFor(() =>
      expect(rowOf(ENVIRONMENT_ID)?.contains(needsYou().element())).toBe(true),
    );

    const shown = page
      .elementLocator(rowOf(ENVIRONMENT_ID)!)
      .getByText("Needs you", { exact: true })
      .elements()
      .filter((node) => node.checkVisibility());
    expect(shown).toHaveLength(1);
    expect(needsYou().element().contains(shown[0]!)).toBe(true);
  });

  it("labels only the Chief of its own server", async () => {
    await using _app = await openSidebar({}, { secondServer: true });
    await expect.element(page.getByText("Same id, other server").first()).toBeVisible();
    await vi.waitFor(() =>
      expect(rowOf(ENVIRONMENT_ID)?.contains(needsYou().element())).toBe(true),
    );

    expect(needsYou().elements()).toHaveLength(1);
    expect(rowOf(LAPTOP_ID)!.querySelector('[aria-label^="Needs you"]')).toBeNull();
  });
});
