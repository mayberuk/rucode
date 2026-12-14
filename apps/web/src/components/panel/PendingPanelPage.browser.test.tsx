import { EMBER_THEME } from "@t3tools/shared/themePalettes";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, clickWithFakeTimers, fakeTimers, render } from "../../../test/render";
import { PendingPanelPage } from "./PendingPanelPage";

const TOKEN = "eyJzaWQiOiJkZXNrLXBhbmVsIn0.c2lnbmF0dXJl";
const LIST_PATH = "/api/pending-requests";

interface WireOption {
  readonly label: string;
  readonly value: string;
}

interface WireQuestion {
  readonly id: string;
  readonly header: string;
  readonly question: string;
  readonly multiSelect: boolean;
  readonly options: ReadonlyArray<WireOption>;
}

type WirePrompt =
  | { readonly type: "questions"; readonly questions: ReadonlyArray<WireQuestion> }
  | {
      readonly type: "approval";
      readonly requestKind: "command";
      readonly prompt: string;
      readonly reason: string | null;
    };

interface WireItem {
  readonly threadId: string;
  readonly requestId: string;
  readonly projectName: string;
  readonly threadTitle: string;
  readonly createdAt: string;
  readonly answerable: boolean;
  readonly prompt: WirePrompt;
}

const options = (...labels: ReadonlyArray<string>) =>
  labels.map((label) => ({ label, value: label.toLowerCase() }));

function questionItem(
  requestId: string,
  questions: ReadonlyArray<Omit<WireQuestion, "header"> & { header?: string }>,
  overrides: Partial<WireItem> = {},
): WireItem {
  return {
    threadId: `thread-${requestId}`,
    requestId,
    projectName: "rucode",
    threadTitle: `Thread ${requestId}`,
    createdAt: "2026-12-14T18:00:00.000Z",
    answerable: true,
    prompt: {
      type: "questions",
      questions: questions.map((question) => ({ header: "Header", ...question })),
    },
    ...overrides,
  };
}

function approvalItem(requestId: string): WireItem {
  return {
    threadId: `thread-${requestId}`,
    requestId,
    projectName: "rucode",
    threadTitle: `Thread ${requestId}`,
    createdAt: "2026-12-14T18:00:00.000Z",
    answerable: true,
    prompt: {
      type: "approval",
      requestKind: "command",
      prompt: "Run vp test?",
      reason: "Checks the change",
    },
  };
}

interface Call {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | null;
  readonly credentials: RequestCredentials | undefined;
  readonly body: unknown;
}

type AnswerReply =
  | { readonly status: number; readonly body: unknown; readonly answers: boolean }
  | "network-error"
  | "hang";

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** A RuCode panel listener: it answers only the panel's two endpoints, to the panel's token. */
function fakeRuCode(initialItems: ReadonlyArray<WireItem>) {
  const server = {
    items: [...initialItems],
    calls: [] as Call[],
    list: { status: 200 } as { status: number } | "network-error",
    answer: { status: 200, body: { outcome: "answered" }, answers: true } as AnswerReply,
    held: null as Promise<void> | null,
    hold() {
      let release = () => {};
      server.held = new Promise<void>((resolve) => {
        release = () => {
          server.held = null;
          resolve();
        };
      });
      return () => act(release);
    },
  };
  const fetchSpy = vi.spyOn(window, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input), window.location.origin);
    const method = init?.method ?? "GET";
    server.calls.push({
      method,
      url: String(input),
      authorization: new Headers(init?.headers).get("Authorization"),
      credentials: init?.credentials,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    if (url.origin !== window.location.origin) throw new TypeError("cross-origin request");
    if (new Headers(init?.headers).get("Authorization") !== `Bearer ${TOKEN}`) {
      return json(401, {});
    }
    if (method === "GET" && url.pathname === LIST_PATH) {
      if (server.held) await server.held;
      if (server.list === "network-error") throw new TypeError("Failed to fetch");
      if (server.list.status !== 200) return json(server.list.status, {});
      return json(200, { items: server.items });
    }
    const answer = /^\/api\/pending-requests\/([^/]+)\/([^/]+)\/answer$/.exec(url.pathname);
    if (method === "POST" && answer) {
      const reply = server.answer;
      const removeAnswered = () => {
        server.items = server.items.filter(
          (item) =>
            item.threadId !== decodeURIComponent(answer[1]!) ||
            item.requestId !== decodeURIComponent(answer[2]!),
        );
      };
      if (reply === "hang") {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        });
      }
      if (reply === "network-error") throw new TypeError("Failed to fetch");
      if (reply.answers) removeAnswered();
      return json(reply.status, reply.body);
    }
    return json(404, {});
  });
  return Object.assign(server, { [Symbol.dispose]: () => fetchSpy.mockRestore() });
}

function visit(path: string): Disposable {
  const previous = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  window.history.replaceState(window.history.state, "", path);
  return {
    [Symbol.dispose]: () => window.history.replaceState(window.history.state, "", previous),
  };
}

const posts = (calls: ReadonlyArray<Call>) => calls.filter((call) => call.method === "POST");
const lists = (calls: ReadonlyArray<Call>) => calls.filter((call) => call.method === "GET");

function answerPost(item: WireItem, body: unknown): Call {
  return {
    method: "POST",
    url: `/api/pending-requests/${item.threadId}/${item.requestId}/answer`,
    authorization: `Bearer ${TOKEN}`,
    credentials: "omit",
    body,
  };
}

const listCall: Call = {
  method: "GET",
  url: LIST_PATH,
  authorization: `Bearer ${TOKEN}`,
  credentials: "omit",
  body: undefined,
};

describe("PendingPanelPage", () => {
  it("lists one card per request, oldest first, titled by project and thread, at scale 1.5", async () => {
    using _page = visit(`/panel?look=morning#token=${TOKEN}`);
    using server = fakeRuCode([
      questionItem(
        "late",
        [{ id: "q", question: "Later?", multiSelect: false, options: options("Yes") }],
        {
          createdAt: "2026-12-14T18:10:00.000Z",
          projectName: "dispatch",
          threadTitle: "Wave two",
        },
      ),
      questionItem(
        "early",
        [{ id: "q", question: "Earlier?", multiSelect: false, options: options("Yes") }],
        {
          createdAt: "2026-12-14T18:00:00.000Z",
          projectName: "rucode",
          threadTitle: "Desk panel",
        },
      ),
    ]);
    await using screen = await render(<PendingPanelPage />);

    await expect.element(screen.getByRole("article").first()).toBeVisible();
    const cards = screen.getByRole("article").elements();
    expect(cards.map((card) => card.getAttribute("aria-label"))).toEqual([
      "rucode · Desk panel",
      "dispatch · Wave two",
    ]);
    expect(cards.map((card) => card.querySelector("p")?.textContent)).toEqual([
      "Earlier?",
      "Later?",
    ]);
    expect(screen.container.querySelector("main")?.style.zoom).toBe("1.5");
    expect(server.calls.length).toBeGreaterThan(0);
    expect(server.calls).toEqual(server.calls.map(() => listCall));
    expect(document.documentElement.classList.contains("dark")).toBe(false);
  });

  it("answers a lone single-choice question with one tap and shows Answered until the next list drops it", async () => {
    const item = questionItem("one", [
      { id: "ship", question: "Ship it?", multiSelect: false, options: options("Now", "Later") },
    ]);
    using _page = visit(`/panel?look=morning#token=${TOKEN}`);
    using server = fakeRuCode([item]);
    await using screen = await render(<PendingPanelPage />);
    await expect.element(screen.getByRole("button", { name: "Later" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Send" }).query()).toBeNull();
    await expect.element(screen.getByText("Other answer? Use RuCode")).toBeVisible();

    const release = server.hold();
    await userEvent.click(screen.getByRole("button", { name: "Later" }));

    await expect.element(screen.getByText("Answered", { exact: true })).toBeVisible();
    expect(screen.getByRole("button", { name: "Now" }).query()).toBeNull();
    expect(posts(server.calls)).toEqual([
      answerPost(item, { type: "answers", answers: { ship: "later" } }),
    ]);

    await release();
    await expect.element(screen.getByText("Nothing waiting")).toBeVisible();
    expect(screen.getByRole("article").query()).toBeNull();
    expect(posts(server.calls)).toHaveLength(1);
  });

  it("toggles multi-select options and posts the selected values as an array on Send", async () => {
    const item = questionItem("multi", [
      {
        id: "checks",
        question: "Which checks?",
        multiSelect: true,
        options: options("Lint", "Test", "Types"),
      },
    ]);
    using _page = visit(`/panel?look=morning#token=${TOKEN}`);
    using server = fakeRuCode([item]);
    await using screen = await render(<PendingPanelPage />);
    const send = screen.getByRole("button", { name: "Send" });
    await expect.element(send).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "Types" }));
    await userEvent.click(screen.getByRole("button", { name: "Lint" }));
    await userEvent.click(screen.getByRole("button", { name: "Types" }));
    await userEvent.click(screen.getByRole("button", { name: "Test" }));
    await expect
      .element(screen.getByRole("button", { name: "Lint" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect
      .element(screen.getByRole("button", { name: "Types" }))
      .toHaveAttribute("aria-pressed", "false");
    expect(posts(server.calls)).toEqual([]);

    await userEvent.click(send);
    await expect.element(screen.getByText("Nothing waiting")).toBeVisible();
    expect(posts(server.calls)).toEqual([
      answerPost(item, { type: "answers", answers: { checks: ["lint", "test"] } }),
    ]);
  });

  it("keeps Send disabled until every question has a selection and posts all answers in one call", async () => {
    const item = questionItem("two", [
      { id: "scope", question: "Where?", multiSelect: false, options: options("Web", "Mobile") },
      {
        id: "checks",
        question: "Which checks?",
        multiSelect: true,
        options: options("Lint", "Test"),
      },
    ]);
    using _page = visit(`/panel?look=morning#token=${TOKEN}`);
    using server = fakeRuCode([item]);
    await using screen = await render(<PendingPanelPage />);
    const send = screen.getByRole("button", { name: "Send" });

    await userEvent.click(screen.getByRole("button", { name: "Web" }));
    await expect
      .element(screen.getByRole("button", { name: "Web" }))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(send).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Mobile" }));
    await userEvent.click(screen.getByRole("button", { name: "Test" }));
    await expect
      .element(screen.getByRole("button", { name: "Web" }))
      .toHaveAttribute("aria-pressed", "false");
    await expect.element(send).toBeEnabled();
    expect(posts(server.calls)).toEqual([]);

    await userEvent.click(send);
    await expect.element(screen.getByText("Nothing waiting")).toBeVisible();
    expect(posts(server.calls)).toEqual([
      answerPost(item, { type: "answers", answers: { scope: "mobile", checks: ["test"] } }),
    ]);
  });

  it.each([
    ["Allow", "accept"],
    ["Deny", "decline"],
  ] as const)("posts %s on an approval as %s", async (label, decision) => {
    const item = approvalItem("approval");
    using _page = visit(`/panel?look=morning#token=${TOKEN}`);
    using server = fakeRuCode([item]);
    await using screen = await render(<PendingPanelPage />);
    await expect.element(screen.getByText("Run vp test?")).toBeVisible();
    await expect.element(screen.getByText("Checks the change")).toBeVisible();
    expect(screen.getByText("Other answer? Use RuCode").query()).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: label }));
    await expect.element(screen.getByText("Nothing waiting")).toBeVisible();
    expect(posts(server.calls)).toEqual([answerPost(item, { type: "decision", decision })]);
  });

  it("shows Answer in RuCode and no answer buttons for a request the panel cannot answer", async () => {
    using _page = visit(`/panel?look=morning#token=${TOKEN}`);
    using server = fakeRuCode([
      questionItem(
        "typed",
        [{ id: "q", question: "Name it?", multiSelect: false, options: options("A") }],
        {
          answerable: false,
        },
      ),
    ]);
    await using screen = await render(<PendingPanelPage />);
    await expect.element(screen.getByText("Answer in RuCode")).toBeVisible();
    expect(screen.getByRole("button").elements()).toEqual([]);
    expect(posts(server.calls)).toEqual([]);
  });

  it("shows Answer in RuCode when the server refuses the answer as not answerable", async () => {
    const item = questionItem("refused", [
      { id: "q", question: "Pick?", multiSelect: false, options: options("A", "B") },
    ]);
    using _page = visit(`/panel?look=morning#token=${TOKEN}`);
    using server = fakeRuCode([item]);
    server.answer = {
      status: 422,
      body: { code: "not_answerable", reason: "not_resumable" },
      answers: false,
    };
    await using screen = await render(<PendingPanelPage />);
    await userEvent.click(screen.getByRole("button", { name: "A" }));
    await expect.element(screen.getByText("Answer in RuCode")).toBeVisible();
    expect(screen.getByRole("button").elements()).toEqual([]);
  });

  it("shows Answered in RuCode on a 409 and drops the card on the next list", async () => {
    const item = questionItem("raced", [
      { id: "q", question: "Pick?", multiSelect: false, options: options("A", "B") },
    ]);
    using _page = visit(`/panel?look=morning#token=${TOKEN}`);
    using server = fakeRuCode([item]);
    server.answer = {
      status: 409,
      body: { code: "already_answered", status: "resolved" },
      answers: true,
    };
    await using screen = await render(<PendingPanelPage />);

    const release = server.hold();
    await userEvent.click(screen.getByRole("button", { name: "B" }));
    await expect.element(screen.getByText("Answered in RuCode")).toBeVisible();
    expect(screen.getByRole("button").elements()).toEqual([]);

    await release();
    await expect.element(screen.getByText("Nothing waiting")).toBeVisible();
    expect(screen.getByText("Answered in RuCode").query()).toBeNull();
  });

  it("shows Answered when an answer with an unknown outcome landed", async () => {
    const item = questionItem("lost-reply", [
      { id: "q", question: "Pick?", multiSelect: false, options: options("A", "B") },
    ]);
    using _page = visit(`/panel?look=morning#token=${TOKEN}`);
    using server = fakeRuCode([item]);
    using _timers = fakeTimers();
    await using screen = await render(<PendingPanelPage />);
    await expect.element(screen.getByRole("button", { name: "A" })).toBeEnabled();
    server.answer = "network-error";
    // The answer landed; only its reply was lost.
    server.items = [];

    await clickWithFakeTimers(screen.getByRole("button", { name: "A" }));
    await expect.element(screen.getByText("Answered", { exact: true })).toBeVisible();
    expect(lists(server.calls)).toHaveLength(2);
    expect(screen.getByText("Not sent. Tap to try again").query()).toBeNull();

    await act(() => vi.advanceTimersByTime(5_000));
    await expect.element(screen.getByText("Nothing waiting")).toBeVisible();
  });

  it("re-enables the buttons with Not sent when an answer with an unknown outcome did not land", async () => {
    const item = questionItem("dropped", [
      { id: "q", question: "Pick?", multiSelect: false, options: options("A", "B") },
    ]);
    using _page = visit(`/panel?look=morning#token=${TOKEN}`);
    using server = fakeRuCode([item]);
    await using screen = await render(<PendingPanelPage />);
    server.answer = "network-error";

    await userEvent.click(screen.getByRole("button", { name: "B" }));
    await expect.element(screen.getByText("Not sent. Tap to try again")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "B" })).toBeEnabled();
    expect(screen.getByText("Answered", { exact: true }).query()).toBeNull();

    server.answer = { status: 200, body: { outcome: "answered" }, answers: true };
    await userEvent.click(screen.getByRole("button", { name: "B" }));
    await expect.element(screen.getByText("Nothing waiting")).toBeVisible();
    expect(posts(server.calls)).toEqual([
      answerPost(item, { type: "answers", answers: { q: "b" } }),
      answerPost(item, { type: "answers", answers: { q: "b" } }),
    ]);
  });

  it("treats an answer with no reply after 10 seconds as an unknown outcome", async () => {
    const item = questionItem("slow", [
      { id: "q", question: "Pick?", multiSelect: false, options: options("A", "B") },
    ]);
    using _page = visit(`/panel?look=morning#token=${TOKEN}`);
    using server = fakeRuCode([item]);
    using _timers = fakeTimers();
    await using screen = await render(<PendingPanelPage />);
    await expect.element(screen.getByRole("button", { name: "A" })).toBeEnabled();
    server.answer = "hang";

    await clickWithFakeTimers(screen.getByRole("button", { name: "A" }));
    await act(() => vi.advanceTimersByTime(9_999));
    await expect.element(screen.getByRole("button", { name: "A" })).toBeDisabled();
    expect(screen.getByText("Not sent. Tap to try again").query()).toBeNull();

    await act(() => vi.advanceTimersByTime(1));
    await expect.element(screen.getByText("Not sent. Tap to try again")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "A" })).toBeEnabled();
    expect(posts(server.calls)).toEqual([
      answerPost(item, { type: "answers", answers: { q: "a" } }),
    ]);
  });

  it("shows a static Loading… while the first list is pending, then the cards", async () => {
    using _page = visit(`/panel?look=morning#token=${TOKEN}`);
    using server = fakeRuCode([
      questionItem("first", [
        { id: "q", question: "Ready?", multiSelect: false, options: options("Yes") },
      ]),
    ]);
    const release = server.hold();
    await using screen = await render(<PendingPanelPage />);
    await expect.element(screen.getByText("Loading…")).toBeVisible();
    expect(screen.container.querySelector("[class*='animate-']")).toBeNull();

    await release();
    await expect.element(screen.getByText("Ready?")).toBeVisible();
    expect(screen.getByText("Loading…").query()).toBeNull();
  });

  it("shows Nothing waiting for an empty list", async () => {
    using _page = visit(`/panel?look=morning#token=${TOKEN}`);
    using server = fakeRuCode([]);
    await using screen = await render(<PendingPanelPage />);
    await expect.element(screen.getByText("Nothing waiting")).toBeVisible();
    expect(server.calls.length).toBeGreaterThan(0);
    expect(server.calls).toEqual(server.calls.map(() => listCall));
  });

  it("shows Panel not set up and makes no request when the URL has no token", async () => {
    using _page = visit("/panel?look=morning");
    using server = fakeRuCode([]);
    using _timers = fakeTimers();
    await using screen = await render(<PendingPanelPage />);
    await expect.element(screen.getByText("Panel not set up")).toBeVisible();
    await act(() => vi.advanceTimersByTime(15_000));
    expect(server.calls).toEqual([]);
  });

  it.each([401, 403])(
    "shows Panel access revoked on %i and recovers when the credential works again",
    async (status) => {
      using _page = visit(`/panel?look=morning#token=${TOKEN}`);
      using server = fakeRuCode([]);
      server.list = { status };
      using _timers = fakeTimers();
      await using screen = await render(<PendingPanelPage />);
      await expect.element(screen.getByText("Panel access revoked")).toBeVisible();

      server.list = { status: 200 };
      await act(() => vi.advanceTimersByTime(5_000));
      await expect.element(screen.getByText("Nothing waiting")).toBeVisible();
    },
  );

  it.each([
    ["a network error", "network-error"],
    ["a 500", { status: 500 }],
    ["a 502", { status: 502 }],
    ["a 404 from a server without the endpoints", { status: 404 }],
  ] as const)(
    "shows Can't reach RuCode on %s, retries every 5 seconds and returns to the cards",
    async (_name, failure) => {
      using _page = visit(`/panel?look=morning#token=${TOKEN}`);
      using server = fakeRuCode([
        questionItem("back", [
          { id: "q", question: "Still there?", multiSelect: false, options: options("Yes") },
        ]),
      ]);
      server.list = failure;
      using _timers = fakeTimers();
      await using screen = await render(<PendingPanelPage />);
      await expect.element(screen.getByText("Can't reach RuCode")).toBeVisible();
      const failedLists = lists(server.calls).length;

      await act(() => vi.advanceTimersByTime(4_999));
      expect(lists(server.calls)).toHaveLength(failedLists);
      await act(() => vi.advanceTimersByTime(1));
      await vi.waitFor(() => expect(lists(server.calls)).toHaveLength(failedLists + 1));
      await expect.element(screen.getByText("Can't reach RuCode")).toBeVisible();

      server.list = { status: 200 };
      await act(() => vi.advanceTimersByTime(5_000));
      await expect.element(screen.getByText("Still there?")).toBeVisible();
      expect(screen.getByText("Can't reach RuCode").query()).toBeNull();
    },
  );

  it("polls only while the page is visible and refetches when it becomes visible", async () => {
    using _page = visit(`/panel?look=morning#token=${TOKEN}`);
    using server = fakeRuCode([]);
    using _timers = fakeTimers();
    await using screen = await render(<PendingPanelPage />);
    await expect.element(screen.getByText("Nothing waiting")).toBeVisible();
    const visibleLists = lists(server.calls).length;

    using visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await act(() => vi.advanceTimersByTime(15_000));
    expect(lists(server.calls)).toHaveLength(visibleLists);

    visibility.mockReturnValue("visible");
    await act(() => document.dispatchEvent(new Event("visibilitychange")));
    await vi.waitFor(() => expect(lists(server.calls)).toHaveLength(visibleLists + 1));
  });

  it.each([
    ["dusk", "dark", EMBER_THEME.variants!.dark!.canvas],
    ["morning", "light", EMBER_THEME.colors.canvas],
  ] as const)(
    "paints look=%s as the Ember %s look without writing the theme to storage",
    async (look, appearance, canvas) => {
      using _page = visit(`/panel?look=${look}#token=${TOKEN}`);
      using _server = fakeRuCode([]);
      using setItem = vi.spyOn(Storage.prototype, "setItem");
      await using screen = await render(<PendingPanelPage />);
      await expect.element(screen.getByText("Nothing waiting")).toBeVisible();

      const root = document.documentElement;
      expect(root.classList.contains("dark")).toBe(appearance === "dark");
      expect(root.dataset.themeId).toBe("ember");
      expect(root.style.getPropertyValue("--app-theme-canvas")).toBe(canvas);
      expect(setItem.mock.calls).toEqual([]);
    },
  );
});
