import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  MessageId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { CoordinatorSnapshot } from "@t3tools/contracts/coordinator";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import {
  QuestionInboxError,
  type QuestionAnswerInput,
  type QuestionIdInput,
  type QuestionInboxItem,
  type QuestionInboxState,
  type ReadyThreadInput,
  type ReadyToTryItem,
} from "@t3tools/contracts/questionInbox";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { recordServerClock } from "@t3tools/client-runtime/clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import {
  addSecondEnvironment,
  answerRpc,
  ENVIRONMENT_ID,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { act } from "../../../test/render";

await installFakeDriver();
const { finishTestAfter, openApp } = await import("../../../test/openApp");
const { appAtomRegistry } = await import("~/rpc/atomRegistry");
const { runAtomCommand } = await import("@t3tools/client-runtime/state/runtime");
const { environmentCatalog } = await import("~/connection/catalog");
const { useThreadFindStore } = await import("~/components/chat/threadFindStore");

const WORK = ThreadId.make("thread-work");
const OTHER = ThreadId.make("thread-other");
const LAPTOP_ID = EnvironmentId.make("environment-laptop");
const NOW = new Date(2026, 11, 26, 12);
const fromNow = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function question(id: string, fields: Partial<QuestionInboxItem> = {}): QuestionInboxItem {
  return {
    id,
    source: "question",
    question: `Should we merge ${id}?`,
    initiative: "Checkout retries",
    options: [
      { key: "merge", label: "Merge it" },
      { key: "wait", label: "Wait" },
    ],
    protected: false,
    estimateUsd: null,
    raisedAt: fromNow(-HOUR),
    endsAt: fromNow(23 * HOUR + MINUTE),
    parkedAt: null,
    threads: [
      { threadId: WORK, title: "Fix retries" },
      { threadId: OTHER, title: "Review retries" },
    ],
    threadCount: 2,
    earlier: null,
    changed: null,
    wouldPick: null,
    pending: null,
    progress: null,
    ...fields,
  };
}

function ready(threadId: string, fields: Partial<ReadyToTryItem> = {}): ReadyToTryItem {
  return {
    threadId: ThreadId.make(threadId),
    threadTitle: `Title of ${threadId}`,
    source: "report",
    failed: false,
    what: `Change from ${threadId}`,
    how: "Open Settings",
    link: null,
    installedOn: [],
    reportedAt: fromNow(-HOUR),
    doneAt: null,
    agedOutAt: null,
    settled: false,
    ...fields,
  };
}

function inbox(fields: Partial<QuestionInboxState> = {}): QuestionInboxState {
  return {
    status: "ok",
    asOf: fromNow(0),
    chiefThreadId: null,
    questions: [],
    questionTotal: fields.questions?.length ?? 0,
    parked: [],
    notCounted: { coordinator: 0, agents: 0 },
    ready: [],
    olderTotal: 0,
    lastRefusal: null,
    ...fields,
  };
}

/** A server whose list the test pushes, recording what the page asks of it. */
async function openPage(
  first: QuestionInboxState | null,
  options: {
    readonly width?: number;
    readonly path?: string;
    readonly answer?: () => Effect.Effect<void, QuestionInboxError>;
    readonly undo?: () => Effect.Effect<void, QuestionInboxError>;
    readonly done?: () => Effect.Effect<void, QuestionInboxError>;
    readonly older?: ReadonlyArray<ReadyToTryItem>;
    readonly olderFailsOnce?: boolean;
    readonly subscribe?: () => Stream.Stream<QuestionInboxState>;
    readonly shells?: Readonly<Record<string, Partial<OrchestrationV2ThreadShell>>>;
    readonly beforeOpen?: () => Promise<AsyncDisposable>;
  } = {},
) {
  await using stack = new AsyncDisposableStack();
  finishTestAfter(stack);
  vi.setSystemTime(NOW);
  stack.defer(() => void vi.useRealTimers());
  await page.viewport(options.width ?? 1280, 800);
  appAtomRegistry.reset();
  stack.defer(() => appAtomRegistry.reset());

  let latest = first;
  const listeners = new Set<(state: QuestionInboxState) => void>();
  const states = Stream.callback<QuestionInboxState>((queue) =>
    Effect.sync(() => {
      const listener = (state: QuestionInboxState) => void Queue.offerUnsafe(queue, state);
      listeners.add(listener);
      if (latest !== null) listener(latest);
    }),
  );
  const calls = {
    subscribe: 0,
    answer: [] as QuestionAnswerInput[],
    notNeeded: [] as QuestionIdInput[],
    undo: [] as QuestionIdInput[],
    done: [] as ReadyThreadInput[],
    undoDone: [] as ReadyThreadInput[],
    older: 0,
  };
  const thread = (id: string, title: string) => ({
    ...threadWithHistory(id, 1),
    title,
    shell: options.shells?.[id] ?? {},
  });
  stack.use(
    installFakeEnvironment([thread(WORK, "Fix retries"), thread(OTHER, "Review retries")], {
      acceptCommands: true,
    }),
  );
  const record =
    <A,>(into: A[], result: () => Effect.Effect<void, QuestionInboxError> = () => Effect.void) =>
    (input: A) => {
      into.push(input);
      return result();
    };
  const answers: Record<string, (input: never) => unknown> = {
    [WS_METHODS.questionInboxSubscribe]: () => {
      calls.subscribe += 1;
      return options.subscribe?.() ?? states;
    },
    [WS_METHODS.questionInboxAnswer]: record(calls.answer, options.answer),
    [WS_METHODS.questionInboxNotNeeded]: record(calls.notNeeded),
    [WS_METHODS.questionInboxUndo]: record(calls.undo, options.undo),
    [WS_METHODS.readyToTryDone]: record(calls.done, options.done),
    [WS_METHODS.readyToTryUndoDone]: record(calls.undoDone),
    [WS_METHODS.readyToTryOlder]: () => {
      calls.older += 1;
      return options.olderFailsOnce && calls.older === 1
        ? Effect.fail(new QuestionInboxError({ reason: "failed" }))
        : Effect.succeed({ items: options.older ?? [] });
    },
  };
  for (const [method, handler] of Object.entries(answers)) stack.use(answerRpc(method, handler));
  if (options.beforeOpen) stack.use(await options.beforeOpen());

  const screen = stack.use(await openApp(options.path ?? "/needs-you"));
  const owned = stack.move();
  return {
    router: screen.router,
    calls,
    push: (next: QuestionInboxState) =>
      act(() => {
        latest = next;
        for (const listener of listeners) listener(next);
      }),
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

const laptop = (state: QuestionInboxState, scopes?: ReadonlyArray<never>) => () =>
  addSecondEnvironment([], {
    environmentId: LAPTOP_ID,
    label: "laptop",
    ...(scopes ? { scopes } : {}),
    answers: {
      [WS_METHODS.questionInboxSubscribe]: () => Stream.concat(Stream.succeed(state), Stream.never),
    },
  });

const button = (name: string) => page.getByRole("button", { name, exact: true });
/** A row's own button, whose name goes on with its age or time left. */
const row = (title: string) => page.getByRole("button", { name: title, exact: false }).first();
const text = (value: string) => page.getByText(value, { exact: true });
const pageRoot = () => document.querySelector<HTMLElement>('[data-page="needs-you"]')!;
/** The count beside the open list's name. */
const pageCount = () => pageRoot().querySelector("h1")?.nextElementSibling?.textContent;
const READY_PATH = "/needs-you#ready-to-try";
/** Opens the list of finished work. */
const openReady = (first: QuestionInboxState, options: Parameters<typeof openPage>[1] = {}) =>
  openPage(first, { ...options, path: READY_PATH });

describe("answering", () => {
  it("sends the pressed option, says it is being saved and drops the row once recorded", async () => {
    await using app = await openPage(inbox({ questions: [question("q1")] }));
    await expect.element(text("Should we merge q1?")).toBeVisible();

    await userEvent.click(button("Merge it"));

    await expect.poll(() => app.calls.answer).toEqual([{ id: "q1", optionKey: "merge" }]);
    await expect.element(text("Saving your answer")).toBeVisible();
    for (const name of ["Merge it", "Wait", "Close without answering"]) {
      await expect.element(button(name)).not.toBeInTheDocument();
    }

    await app.push(inbox({ questions: [] }));
    await expect.element(text("Saving your answer")).not.toBeInTheDocument();
    await expect.element(text("You answered “Merge it”")).toBeVisible();
    await expect.element(text("Nothing needs you right now")).toBeVisible();
  });

  it("keeps an answered question's place, and a second tap answers nothing else", async () => {
    const oneChat = { threads: [{ threadId: WORK, title: "Fix retries" }], threadCount: 1 };
    const [q1, q2, q3] = [question("q1"), question("q2"), question("q3", oneChat)];
    await using app = await openPage(inbox({ questions: [q1, q2, q3] }));
    await userEvent.click(row("Should we merge q2?"));
    await expect.poll(() => button("Wait").elements().length).toBe(1);
    await userEvent.click(button("Wait"));
    await expect.poll(() => app.calls.answer).toEqual([{ id: "q2", optionKey: "wait" }]);
    await app.push(inbox({ questions: [q1, q3] }));
    await expect.element(text("You answered “Wait”")).toBeVisible();
    const lines = [...pageRoot().querySelectorAll("section > ul > li")].map(
      (line) => line.textContent,
    );
    expect(lines.map((line) => /q\d/.exec(line)?.[0])).toEqual(["q1", "q2", "q3"]);

    await expect.element(row("Should we merge q3?")).toHaveAttribute("aria-expanded", "true");
    await expect.poll(() => button("Wait").elements().length).toBe(1);
    for (const name of ["Wait", "Close without answering"]) {
      const secondTap = new MouseEvent("click", { bubbles: true });
      Object.defineProperty(secondTap, "timeStamp", { value: 1 });
      (button(name).element() as HTMLElement).dispatchEvent(secondTap);
    }
    expect(app.calls.notNeeded).toEqual([]);
    await expect
      .poll(
        async () => {
          await userEvent.click(button("Close without answering"));
          return app.calls.notNeeded;
        },
        { timeout: 5_000 },
      )
      .toEqual([{ id: "q3" }]);
    expect(app.calls.answer).toHaveLength(1);
    await app.push(inbox({ questions: [q1] }));
    await expect.element(text("Closed. Nothing is picked.")).toBeVisible();
    await expect.element(button("Open chat")).toBeVisible();
  });

  it("opens the question the person left for its chat, even when a newer one is on top", async () => {
    const oneChat = { threads: [{ threadId: WORK, title: "Fix retries" }], threadCount: 1 };
    const [q1, q2] = [question("q1"), question("q2", oneChat)];
    await using app = await openPage(inbox({ questions: [q1, q2] }));
    await userEvent.click(row("Should we merge q2?"));
    await userEvent.click(button("Open chat “Fix retries”"));
    await expect.poll(() => app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${WORK}`);
    await app.push(inbox({ questions: [question("q3", { raisedAt: fromNow(-MINUTE) }), q1, q2] }));

    app.router.history.back();

    await expect.element(row("Should we merge q2?")).toHaveAttribute("aria-expanded", "true");
    await expect.element(row("Should we merge q3?")).toHaveAttribute("aria-expanded", "false");
  });

  it("says once what happens without an answer, and where to say more to a coordinator", async () => {
    await using _app = await openPage(
      inbox({
        questions: [
          question("q1", {
            source: "call",
            question: "Install it tonight? If you do nothing, it waits for Monday.",
            final: true,
          }),
        ],
      }),
    );
    await expect.element(text("If you do nothing, it waits for Monday.")).toBeVisible();
    await expect
      .element(text("An answer can't be undone. To say more, write in its chat."))
      .toBeVisible();
    await expect.element(page.getByText(/until you answer/)).not.toBeInTheDocument();
  });

  it("shows the options before the host says what this client may do, and sends a press after", async () => {
    const session = Promise.withResolvers<void>();
    await using app = await openPage(inbox({ questions: [question("q1")] }), {
      beforeOpen: async () => {
        const answered = globalThis.fetch;
        globalThis.fetch = async (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.includes("/api/auth/session")) await session.promise;
          return answered(input, init);
        };
        return {
          [Symbol.asyncDispose]: async () => {
            session.resolve();
            globalThis.fetch = answered;
          },
        };
      },
    });
    await expect.element(text("Should we merge q1?")).toBeVisible();
    for (const name of ["Merge it", "Wait", "Close without answering"]) {
      expect(button(name).elements()).toHaveLength(1);
    }

    await userEvent.click(button("Merge it"));
    await expect.element(page.getByRole("button", { name: /^Merge it/ })).toBeDisabled();
    expect(app.calls.answer).toEqual([]);

    session.resolve();
    await expect.poll(() => app.calls.answer).toEqual([{ id: "q1", optionKey: "merge" }]);
  });

  it("drops a question with no option", async () => {
    await using app = await openPage(inbox({ questions: [question("q1")] }));
    await userEvent.click(button("Close without answering"));
    await expect.poll(() => app.calls.notNeeded).toEqual([{ id: "q1" }]);
    await expect.element(text("Closing. Nothing is picked.")).toBeVisible();
    await expect.element(text("Saving your answer")).not.toBeInTheDocument();
    expect(app.calls.answer).toEqual([]);
  });

  it("tells two account requests of one chat apart by the agent's words, closed and answered", async () => {
    const ask = (id: string, words: string) =>
      question(id, {
        options: [
          { key: "allow", label: "Allow" },
          { key: "no", label: "No" },
        ],
        accountAsk: { accountName: "Spare", words, limitUsd: 5 },
        threads: [{ threadId: WORK, title: "Shop launch" }],
        threadCount: 1,
      });
    const invoices = ask("q1", "Check the March invoices");
    const basket = ask("q2", "Draw the empty basket");
    await using app = await openPage(inbox({ questions: [invoices, basket] }));
    await expect.element(text("Draw the empty basket")).toBeVisible();

    await userEvent.click(button("Allow"));
    await expect.element(text("Saving your answer")).toBeVisible();
    await expect.element(text("Check the March invoices")).toBeVisible();

    await app.push(inbox({ questions: [basket] }));
    await expect.element(text("You answered “Allow”")).toBeVisible();
    await expect.element(text("Check the March invoices")).toBeVisible();
  });

  it("offers to close a question only when a chat can say so", async () => {
    const alone = { initiative: null, threads: [], threadCount: 0 };
    await using app = await openPage(inbox({ questions: [question("q1", alone)] }));
    await expect.element(button("Merge it")).toBeEnabled();
    await expect.element(button("Close without answering")).not.toBeInTheDocument();
    // Nothing names the work it belongs to, so nothing stands above it.
    expect(pageRoot().querySelectorAll("h2")).toHaveLength(0);

    await app.push(inbox({ questions: [question("q1", alone)], chiefThreadId: OTHER }));
    await expect.element(button("Close without answering")).toBeEnabled();

    await app.push(inbox({ questions: [question("q1", { ...alone, source: "call" })] }));
    await expect.element(button("Close without answering")).toBeEnabled();
  });

  it("shows a pending answer with the seconds left, and Undo brings the buttons back", async () => {
    const pending = { label: "Merge it", until: fromNow(42_000) };
    await using app = await openPage(inbox({ questions: [question("q1", { pending })] }));
    await expect.element(text("You answered “Merge it”")).toBeVisible();
    await expect.element(button("Merge it")).not.toBeInTheDocument();

    await userEvent.click(button("Undo (42 s)"));
    await expect.poll(() => app.calls.undo).toEqual([{ id: "q1" }]);

    await app.push(inbox({ questions: [question("q1")] }));
    await expect.element(button("Merge it")).toBeEnabled();
    await expect.element(text("You answered “Merge it”")).not.toBeInTheDocument();
  });

  it.each([
    ["ahead of", HOUR],
    ["behind", -HOUR],
  ])("counts Undo on the host's clock when the browser runs %s it", async (_name, ahead) => {
    await using app = await openPage(inbox({ questions: [question("q1")] }));
    await expect.element(button("Merge it")).toBeVisible();
    await using stack = new AsyncDisposableStack();
    const clock = (serverTimeMs: number | undefined) =>
      recordServerClock(ENVIRONMENT_ID, {
        serverTimeMs,
        requestedAtMs: NOW.getTime(),
        receivedAtMs: NOW.getTime(),
      });
    stack.defer(() => clock(undefined));
    clock(NOW.getTime() - ahead);

    const pending = { label: "Merge it", until: fromNow(42_000 - ahead) };
    await app.push(inbox({ questions: [question("q1", { pending })] }));

    await expect.element(button("Undo (42 s)")).toBeVisible();
  });

  it("drops an old refusal once another client has answered", async () => {
    await using app = await openPage(inbox({ questions: [question("q1")] }), {
      answer: () => Effect.fail(new QuestionInboxError({ reason: "failed" })),
    });
    await userEvent.click(button("Merge it"));
    const refusal = text("The answer wasn't recorded. Try again.");
    await expect.element(refusal).toBeVisible();

    const pending = { label: "Wait", until: fromNow(42_000) };
    await app.push(inbox({ questions: [question("q1", { pending })] }));

    await expect.element(text("You answered “Wait”")).toBeVisible();
    await expect.element(refusal).not.toBeInTheDocument();
  });

  it("drops an Undo refusal once the held answer is gone", async () => {
    const pending = { label: "Merge it", until: fromNow(42_000) };
    await using app = await openPage(inbox({ questions: [question("q1", { pending })] }), {
      undo: () => Effect.fail(new QuestionInboxError({ reason: "failed" })),
    });
    await userEvent.click(button("Undo (42 s)"));
    await expect.element(text("Couldn't undo. Try again.")).toBeVisible();

    await app.push(inbox({ questions: [question("q1")] }));

    await expect.element(button("Merge it")).toBeEnabled();
    await expect.element(text("Couldn't undo. Try again.")).not.toBeInTheDocument();
  });

  it("keeps Undo disabled after it was accepted until the list changes", async () => {
    const pending = { label: "Merge it", until: fromNow(42_000) };
    await using app = await openPage(inbox({ questions: [question("q1", { pending })] }));
    await userEvent.click(button("Undo (42 s)"));
    await expect.poll(() => app.calls.undo).toEqual([{ id: "q1" }]);
    await act(async () => {});
    await expect.element(button("Undo (42 s)")).toBeDisabled();
    await expect.element(text("Saving your answer")).not.toBeInTheDocument();
  });

  it("offers no second answer after an accepted retry while another list changes", async () => {
    const progress = { status: "failed" as const, label: "Merge it", detail: "Disk full." };
    // Answered already, so that q1 opens by itself whichever list comes first.
    const pending = { label: "Wait", until: fromNow(42_000) };
    let second!: Awaited<ReturnType<ReturnType<typeof laptop>>>;
    await using app = await openPage(inbox({ questions: [question("q1", { progress })] }), {
      beforeOpen: async () =>
        (second = await laptop(inbox({ questions: [question("remote", { pending })] }))()),
    });
    await expect.element(text("Should we merge remote?")).toBeVisible();
    await userEvent.click(button("Merge it"));
    await expect.poll(() => app.calls.answer).toEqual([{ id: "q1", optionKey: "merge" }]);

    await act(() => second.drop());
    await expect.element(page.getByText("laptop is offline", { exact: false })).toBeVisible();

    await expect.element(button("Merge it")).not.toBeInTheDocument();
    await expect.element(text("Saving your answer")).toBeVisible();
    await expect.element(text("Disk full.")).not.toBeInTheDocument();
  });

  it("shows why a recording was refused and gives the buttons back", async () => {
    await using app = await openPage(inbox({ questions: [question("q1")] }));
    await userEvent.click(button("Merge it"));
    await expect.element(text("Saving your answer")).toBeVisible();

    const progress = {
      status: "failed" as const,
      label: "Merge it",
      detail: "Run dp decision answer in a terminal.",
    };
    await app.push(inbox({ questions: [question("q1", { progress })] }));

    await expect.element(text("Run dp decision answer in a terminal.")).toBeVisible();
    await expect.element(button("Merge it")).toBeEnabled();
    await expect.element(text("Saving your answer")).not.toBeInTheDocument();

    await userEvent.click(row("Should we merge q1?"));
    await expect.element(text("Not saved")).toBeVisible();
  });

  it("shows a refused call in the row and gives the buttons back", async () => {
    await using _app = await openPage(inbox({ questions: [question("q1")] }), {
      answer: () =>
        Effect.fail(
          new QuestionInboxError({ reason: "refused", detail: "Quote a message first." }),
        ),
    });
    await userEvent.click(button("Merge it"));
    await expect.element(text("Quote a message first.")).toBeVisible();
    await expect.element(button("Merge it")).toBeEnabled();
  });

  it.each([
    ["closed", "This question is already closed"],
    ["not-recorded", "The answer wasn't recorded. Try again."],
  ] as const)(
    "says what a %s refusal means when the server sends no words",
    async (reason, line) => {
      await using _app = await openPage(inbox({ questions: [question("q1")] }), {
        answer: () => Effect.fail(new QuestionInboxError({ reason })),
      });
      await userEvent.click(button("Merge it"));
      await expect.element(text(line)).toBeVisible();
      await expect.element(button("Merge it")).toBeEnabled();
    },
  );

  it.each([
    ["too-late", "Too late to undo"],
    ["dp-missing", "dispatch is not installed"],
    ["failed", "Couldn't undo. Try again."],
  ] as const)("says why Undo was refused as %s, beside the answer", async (reason, line) => {
    const pending = { label: "Merge it", until: fromNow(42_000) };
    await using _app = await openPage(inbox({ questions: [question("q1", { pending })] }), {
      undo: () => Effect.fail(new QuestionInboxError({ reason })),
    });
    await userEvent.click(button("Undo (42 s)"));
    await expect.element(text(line)).toBeVisible();
    await expect.element(text("You answered “Merge it”")).toBeVisible();
  });

  it("offers the thread when the answer cannot be posted anywhere", async () => {
    await using app = await openPage(inbox({ questions: [question("q1")] }), {
      answer: () => Effect.fail(new QuestionInboxError({ reason: "nowhere-to-answer" })),
    });
    await userEvent.click(button("Merge it"));
    await expect.element(text("This can't be saved from here. Answer in its chat.")).toBeVisible();
    await userEvent.click(button("Open one of 2 chats"));
    await userEvent.click(page.getByRole("menuitem", { name: "Fix retries" }));
    await expect.poll(() => app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${WORK}`);
  });
});

describe("a question row", () => {
  it("opens the earlier words at their message", async () => {
    const earlier = {
      quote: "thread-other: question 0",
      threadId: OTHER,
      messageId: MessageId.make("thread-other-user-0"),
      at: new Date(2026, 11, 20, 9).toISOString(),
    };
    await using app = await openPage(inbox({ questions: [question("q1", { earlier })] }));
    await expect.element(page.getByText(/You said on .*20.*:/)).toBeVisible();

    await userEvent.click(button("thread-other: question 0"));

    await expect.poll(() => app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${OTHER}`);
    await expect.poll(() => useThreadFindStore.getState().query).toBe("thread-other: question 0");
    expect(useThreadFindStore.getState().start?.entryId).toBe("thread-other-user-0");
  });

  it("says what it costs, what silence does and which threads asked", async () => {
    await using app = await openPage(
      inbox({
        questions: [
          question("q1", {
            estimateUsd: 12,
            fallback: { label: "Wait", at: fromNow(34 * MINUTE + 1_000) },
          }),
        ],
      }),
    );
    await expect.element(text("34 min left")).toBeVisible();
    await expect.element(text("Costs up to $12.00.")).toBeVisible();
    await expect.element(page.getByText(/^If you don't answer, “Wait” is picked \(/)).toBeVisible();

    await userEvent.click(button("Open one of 2 chats"));
    await userEvent.click(page.getByRole("menuitem", { name: "Review retries" }));
    await expect.poll(() => app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${OTHER}`);
  });

  it("puts a refused typed yes above the questions", async () => {
    await using _app = await openPage(
      inbox({
        questions: [question("q1")],
        lastRefusal: { detail: "That message was not yours.", at: fromNow(-MINUTE) },
      }),
    );
    const refusal = text("That message was not yours.");
    await expect.element(refusal).toBeVisible();
    expect(
      refusal.element().compareDocumentPosition(text("Should we merge q1?").element()) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("answers by number and goes on to the next question with the focus", async () => {
    await using app = await openPage(
      inbox({
        questions: [
          question("q1"),
          question("q2", { raisedAt: fromNow(-3 * HOUR) }),
          question("soon", {
            raisedAt: fromNow(-5 * HOUR),
            fallback: { label: "Wait", at: fromNow(HOUR) },
          }),
          question("elsewhere", {
            initiative: "Other work",
            threads: [],
            threadCount: 0,
            fallback: { label: "Wait", at: fromNow(HOUR + MINUTE) },
          }),
        ],
      }),
    );
    await expect.element(row("Should we merge soon?")).toHaveAttribute("aria-expanded", "true");
    const order = [...pageRoot().querySelectorAll<HTMLElement>("[data-question]")];
    expect(order.map((item) => item.dataset.question)).toEqual(["soon", "q1", "q2", "elsewhere"]);

    // A key pressed outside the question answers nothing.
    await act(() => (row("Should we merge q1?").element() as HTMLElement).focus());
    await userEvent.keyboard("2");
    expect(app.calls.answer).toEqual([]);

    await act(() => (row("Should we merge soon?").element() as HTMLElement).focus());
    await userEvent.keyboard("2");

    await expect.poll(() => app.calls.answer).toEqual([{ id: "soon", optionKey: "wait" }]);
    await expect.element(row("Should we merge q1?")).toHaveAttribute("aria-expanded", "true");
    await expect.element(row("Should we merge q1?")).toHaveFocus();
    await expect.element(row("Should we merge q2?")).toHaveAttribute("aria-expanded", "false");

    // It opened by itself, so the same key pressed again must not answer it.
    await userEvent.keyboard("2");
    expect(app.calls.answer).toHaveLength(1);
    await userEvent.click(row("Should we merge q2?"));
    await userEvent.keyboard("2");
    await expect.poll(() => app.calls.answer.at(-1)).toEqual({ id: "q2", optionKey: "wait" });
  });

  it("keeps its open question when a more urgent one arrives", async () => {
    const waiting = question("q1");
    await using app = await openPage(inbox({ questions: [waiting] }));
    await expect.element(row("Should we merge q1?")).toHaveAttribute("aria-expanded", "true");
    const soon = question("soon", { fallback: { label: "Wait", at: fromNow(HOUR) } });
    await app.push(inbox({ questions: [soon, waiting] }));
    await expect.element(row("Should we merge soon?")).toHaveAttribute("aria-expanded", "false");
    await expect.element(row("Should we merge q1?")).toHaveAttribute("aria-expanded", "true");
  });

  it("opens what the person has to judge", async () => {
    await using _app = await openPage(
      inbox({
        questions: [
          question("q1", {
            why: "Only you can judge how it looks.",
            open: { url: "https://example.test/preview", label: "Open the preview" },
            options: [{ key: "yes", label: "Ship it", effect: "It goes into the next release." }],
            wouldPick: "yes",
            final: true,
          }),
        ],
      }),
    );
    await expect.element(text("Only you can judge how it looks.")).toBeVisible();
    await expect
      .element(text("Nothing is decided until you answer. An answer can't be undone."))
      .toBeVisible();
    await expect.element(button("Open the preview")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: /^Ship it.*Suggested.*It goes into the next/ }))
      .toBeVisible();
  });

  it("shows the command for an answer only a terminal can give, and sends nothing", async () => {
    const command = "dp question answer q1 yes --confirm";
    await using app = await openPage(
      inbox({
        questions: [question("q1", { options: [{ key: "yes", label: "Allow it", command }] })],
      }),
    );
    await expect.element(page.getByText(/this answer is given in a terminal/)).toBeVisible();
    await userEvent.click(button("Allow it"));
    await expect
      .element(
        page
          .getByRole("status")
          .getByText(/dp question/)
          .first(),
      )
      .toBeVisible();
    await expect.element(text("To answer “Allow it”, run this in a terminal:")).toBeVisible();
    expect(pageRoot().textContent).toContain(command);
    expect(app.calls.answer).toEqual([]);
  });

  it("keeps steps that are not due out of the count, in a closed fold", async () => {
    await using _app = await openPage(
      inbox({
        questions: [question("q1")],
        later: [question("q9", { waitsFor: "the next release" })],
      }),
    );
    await expect.poll(() => pageRoot().querySelector("h1 + span")?.textContent).toBe("1");
    await expect.element(text("Should we merge q9?")).not.toBeInTheDocument();

    await userEvent.click(button("Steps for later"));
    await userEvent.click(row("Should we merge q9?"));
    await expect
      .element(text("Nothing to do yet. This comes after the next release."))
      .toBeVisible();
    await expect.element(button("No longer needed")).toBeVisible();
    await expect.element(button("Merge it")).not.toBeInTheDocument();
    await userEvent.click(button("Answer it early"));
    await expect.element(button("Merge it")).toHaveFocus();
  });

  it("names the work of steps written for agents, never the notes themselves", async () => {
    const note = (id: string) =>
      question(id, {
        question: "purge-old waits: merge",
        agentNotes: true,
        initiative: "Kites",
        initiativeSlug: "kites-2026",
        threads: [],
        threadCount: 0,
      });
    await using app = await openPage(
      inbox({ questions: [question("q1")], later: [note("q8"), note("q9")] }),
    );
    await userEvent.click(button("Steps for later"));
    expect(pageRoot().textContent).not.toContain("purge-old");
    await userEvent.click(
      page.getByRole("link", { name: "Kites 2 steps will need you later", exact: true }),
    );
    await expect
      .poll(() => app.router.state.location)
      .toMatchObject({ pathname: "/board", search: { slug: "kites-2026" } });
  });

  it("shows one question by itself when a link names it", async () => {
    await using app = await openPage(inbox({ questions: [question("q1"), question("q2")] }), {
      path: `/needs-you?question=${encodeURIComponent(`${ENVIRONMENT_ID}:q2`)}`,
    });
    await expect.element(text("Should we merge q2?")).toBeVisible();
    await expect.element(text("Should we merge q1?")).not.toBeInTheDocument();
    await userEvent.click(button("Merge it"));
    await expect.poll(() => app.calls.answer).toEqual([{ id: "q2", optionKey: "merge" }]);
    await userEvent.click(page.getByRole("link", { name: "See everything that needs you" }));
    await expect.element(text("Should we merge q1?")).toBeVisible();
  });

  it("asks before answering a later step that a link names", async () => {
    await using _app = await openPage(inbox({ later: [question("q9")] }), {
      path: `/needs-you?question=${encodeURIComponent(`${ENVIRONMENT_ID}:q9`)}`,
    });
    await expect.element(text("Should we merge q9?")).toBeVisible();
    await expect.element(button("Merge it")).not.toBeInTheDocument();
    await userEvent.click(button("Answer it early"));
    await expect.element(button("Merge it")).toHaveFocus();
  });

  it("shows an answer's short words and keeps its full label for the record", async () => {
    const options = [
      { key: "widen", label: "Also let it change a.ts, b.ts", shortLabel: "Let it change 2 files" },
    ];
    await using app = await openPage(inbox({ questions: [question("q1", { options })] }));
    await userEvent.click(button("Let it change 2 files"));
    await expect.poll(() => app.calls.answer).toEqual([{ id: "q1", optionKey: "widen" }]);
    await app.push(inbox());
    await expect.element(text("You answered “Let it change 2 files”")).toBeVisible();
  });

  it("shows the whole list when the linked question is gone", async () => {
    await using _app = await openPage(inbox({ questions: [question("q1")] }), {
      path: `/needs-you?question=${encodeURIComponent(`${ENVIRONMENT_ID}:gone`)}`,
    });
    await expect.element(text("Should we merge q1?")).toBeVisible();
    await expect
      .element(page.getByRole("link", { name: "See everything that needs you" }))
      .not.toBeInTheDocument();
  });

  it("wraps a 600 character question at 390 pixels, keeping its line breaks", async () => {
    const long = `First line.\n${"x".repeat(300)} ${"long words ".repeat(27)}`.slice(0, 600);
    await using _app = await openPage(inbox({ questions: [question("q1", { question: long })] }), {
      width: 390,
    });
    await expect.element(button("Merge it")).toBeVisible();
    const node = pageRoot().querySelector<HTMLElement>('[data-question="q1"] p')!;
    expect(node.textContent).toBe(long.slice("First line.\n".length).trim());
    expect(getComputedStyle(node).whiteSpace).toBe("pre-wrap");
    for (const element of [node, ...pageRoot().querySelectorAll<HTMLElement>("button")]) {
      expect(element.getBoundingClientRect().right).toBeLessThanOrEqual(390);
    }
    expect(node.scrollWidth).toBeLessThanOrEqual(node.clientWidth);
  });

  it("has no buttons for a client that may only read", async () => {
    await using _app = await openPage(inbox(), {
      beforeOpen: laptop(
        inbox({
          questions: [question("remote", { threads: [], threadCount: 0 })],
          ready: [ready("thread-remote", { settled: true })],
        }),
        [AuthOrchestrationReadScope] as never,
      ),
    });
    await expect.element(text("Should we merge remote?")).toBeVisible();
    await expect.element(text("laptop").first()).toBeVisible();
    for (const name of ["Merge it", "Wait", "Close without answering", "It works"]) {
      await expect.element(button(name)).not.toBeInTheDocument();
    }
  });
});

describe("chats waiting for you", () => {
  const asks = (id: string): Partial<OrchestrationV2ThreadShell> => {
    const askedAt = DateTime.makeUnsafe(fromNow(-HOUR));
    return {
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make(`question:${id}`),
        kind: "user_input",
        createdAt: askedAt,
        blocking: false,
      },
      openQuestions: [
        { key: id, summary: `What about ${id}?`, kind: "needs-your-call", firstAskedAt: askedAt },
      ],
      openQuestionCount: 1,
    };
  };
  const main = () => page.elementLocator(pageRoot());

  it("lists every one below the questions, and says what each waits for", async () => {
    const row = (title: string, words: string) =>
      main().getByRole("link", { name: new RegExp(`^${title}\\s*${words}`) });
    const inList = "Its question is in the list above";
    const fix = [{ threadId: WORK, title: "Fix" }];
    await using app = await openPage(
      inbox({ questions: [question("q1", { threads: fix, question: "What about work?" })] }),
      { shells: { [WORK]: asks("work"), [OTHER]: asks("other") } },
    );
    await expect
      .element(main().getByRole("heading", { name: "Chats waiting for you" }))
      .toBeVisible();
    await expect.element(row("Fix retries", inList)).toBeVisible();
    await expect.element(row("Review retries", "What about other")).toBeVisible();
    await expect.poll(pageCount).toBe("2");

    // The coordinator asks what is on its card, whichever chat the card is about.
    const card = { threads: fix, askedBy: ThreadId.make(OTHER), question: "What about other?" };
    await app.push(inbox({ questions: [question("q1", { ...card, source: "call" })] }));
    await expect.element(row("Fix retries", "What about work")).toBeVisible();
    await expect.element(row("Review retries", inList)).toBeVisible();
    await app.push(
      inbox({ questions: [question("q1", { ...card, source: "call", question: "Other words?" })] }),
    );
    await expect
      .element(row("Review retries", `${inList}. In the chat it asks: “What about other`))
      .toBeVisible();

    await app.push(inbox());
    await expect.element(main().getByText("What about other?")).toBeVisible();
    await expect.element(main().getByText("What about work?")).toBeVisible();
    await expect.poll(pageCount).toBe("2");
    await userEvent.click(main().getByRole("link", { name: /^Review retries/ }));
    await vi.waitFor(() => expect(app.router.state.location.pathname).toContain(OTHER));
  });

  const COORDINATOR = ThreadId.make("thread-coordinator");
  const snoozed = (agoMs: number, forMs: number): Partial<OrchestrationV2ThreadShell> => ({
    snoozedAt: DateTime.makeUnsafe(fromNow(-agoMs)),
    snoozedUntil: DateTime.makeUnsafe(fromNow(forMs)),
  });
  /** A coordinator's records, read: `waitingOn` is what it has on `OTHER`. */
  const records =
    (waitingOn: "person" | "coordinator", runState: "on" | "off" = "on") =>
    async () => {
      const stack = new AsyncDisposableStack();
      stack.use(
        answerRpc(WS_METHODS.coordinatorSubscribe, () => {
          const unknown = { value: null, source: "unknown", observedAt: null, budgetSeconds: null };
          const snapshot = {
            generatedAt: fromNow(0),
            coordinatorThreadId: COORDINATOR,
            runState,
            profile: null,
            sources: [],
            threads: [
              {
                threadId: OTHER,
                link: { releasedAt: null },
                status: unknown,
                stage: unknown,
                waitingOn: {
                  ...unknown,
                  value: { kind: waitingOn, label: "question", since: fromNow(-HOUR) },
                },
              },
            ],
            remoteThreads: [],
            host: unknown,
            cacheWindow: unknown,
            spend: unknown,
            modelMix: unknown,
            delegate: unknown,
            rules: [],
            watches: [],
            grant: [],
            standingOrders: [],
            pendingBatch: 0,
            nextBatchAt: null,
            flags: { open: 0, latest: [] },
            lastWake: null,
            calls: {
              open: [],
              reviewedToday: [],
              implementationToday: [],
              counts: { waitsForYou: 0, toReview: 0 },
            },
          } as unknown as CoordinatorSnapshot;
          return Stream.concat(Stream.succeed(snapshot), Stream.never);
        }),
      );
      return stack;
    };

  it.each<[string, Partial<OrchestrationV2ThreadShell>]>([
    // Nothing was read from the coordinator, so the chat may be waiting for the person.
    ["a coordinator runs whose records are unread", { overseenByThreadId: COORDINATOR }],
    ["whose snooze is over", snoozed(2 * HOUR, -MINUTE)],
    ["that asked after the person snoozed it", snoozed(2 * HOUR, HOUR)],
    [
      "the person settled",
      // The server sends no question of a settled chat as pending, so a guest's message waits here.
      {
        settledOverride: "settled",
        settledAt: DateTime.makeUnsafe(fromNow(-MINUTE)),
        pendingRuntimeRequest: null,
        pendingGuestMessageCount: 1,
      },
    ],
  ])("lists and counts one %s", async (_name, state) => {
    await using _app = await openPage(inbox(), {
      shells: { [WORK]: asks("work"), [OTHER]: { ...asks("other"), ...state } },
    });
    await expect.element(main().getByText("What about work?")).toBeVisible();
    await expect.element(main().getByRole("link", { name: /^Review retries/ })).toBeVisible();
    await expect.poll(pageCount).toBe("2");
  });

  it("leaves off a snoozed chat until it wakes", async () => {
    await using _app = await openPage(inbox(), {
      shells: { [WORK]: asks("work"), [OTHER]: { ...asks("other"), ...snoozed(MINUTE, HOUR) } },
    });
    await expect.element(main().getByText("What about work?")).toBeVisible();
    await expect.poll(pageCount).toBe("1");
    await expect
      .element(main().getByRole("link", { name: /^Review retries/ }))
      .not.toBeInTheDocument();
  });

  it("lists a chat whose overseer is no longer the coordinator", async () => {
    await using _app = await openPage(inbox(), {
      shells: {
        [WORK]: asks("work"),
        [OTHER]: { ...asks("other"), overseenByThreadId: ThreadId.make("thread-former") },
      },
      beforeOpen: records("coordinator"),
    });
    await expect.element(main().getByText("What about work?")).toBeVisible();
    await expect.element(main().getByRole("link", { name: /^Review retries/ })).toBeVisible();
    await expect.poll(pageCount).toBe("2");
  });

  it("lists a coordinator's chats while it is off", async () => {
    await using _app = await openPage(inbox(), {
      shells: {
        [WORK]: asks("work"),
        [OTHER]: { ...asks("other"), overseenByThreadId: COORDINATOR },
      },
      beforeOpen: records("coordinator", "off"),
    });
    await expect.element(main().getByText("What about work?")).toBeVisible();
    await expect.element(main().getByRole("link", { name: /^Review retries/ })).toBeVisible();
    await expect.poll(pageCount).toBe("2");
  });

  it.each([
    ["coordinator", "1"],
    ["person", "2"],
  ] as const)(
    "lists a coordinator's chat that waits for the %s: %s in all",
    async (kind, count) => {
      await using _app = await openPage(inbox(), {
        shells: {
          [WORK]: asks("work"),
          [OTHER]: { ...asks("other"), overseenByThreadId: COORDINATOR },
        },
        beforeOpen: records(kind),
      });
      await expect.element(main().getByText("What about work?")).toBeVisible();
      await expect.poll(pageCount).toBe(count);
    },
  );
});

describe("with Chief on", () => {
  const CHIEF = ThreadId.make("chief");
  const chiefOn = async () => {
    const answer = answerRpc(WS_METHODS.chiefSubscribe, () =>
      Stream.concat(
        Stream.make({
          chiefThreadId: CHIEF,
          profile: { on: true, createdAt: fromNow(-HOUR), maySettings: true, notify: "questions" },
          cards: [],
          comingUp: [],
          done: [],
          finished: [],
          handedOn: [],
          memories: [],
        }),
        Stream.never,
      ),
    );
    return { [Symbol.asyncDispose]: async () => answer[Symbol.dispose]() };
  };
  const chiefCard = question("chief:card-1", { source: "call", question: "Shall I restart it?" });

  it("lists what Chief does not hold, and goes to Chief once only its own cards are left", async () => {
    await using app = await openPage(
      inbox({ chiefThreadId: CHIEF, questions: [question("q1"), chiefCard] }),
      { beforeOpen: chiefOn },
    );
    await expect.element(text("Should we merge q1?")).toBeVisible();
    await expect.element(text("Shall I restart it?")).not.toBeInTheDocument();
    await expect.poll(pageCount).toBe("1");
    expect(app.router.state.location.pathname).toBe("/needs-you");

    await app.push(inbox({ chiefThreadId: CHIEF, questions: [chiefCard] }));
    await expect.poll(() => app.router.state.location.pathname).toBe("/chief");
  });

  it("takes the marks off an open list when the switch is turned off", async () => {
    // An entry from a linked computer keeps its mark, since that server has no Chief to ask.
    let turnSwitch = (_triedFirst: boolean) => {};
    const snapshot = (triedFirst: boolean) => ({
      chiefThreadId: CHIEF,
      profile: {
        on: true,
        createdAt: fromNow(-HOUR),
        maySettings: true,
        notify: "questions",
        triedFirst,
      },
      cards: [],
      comingUp: [],
      done: [],
      finished: [],
      handedOn: [],
      memories: [],
    });
    const switching = async () => {
      const answer = answerRpc(WS_METHODS.chiefSubscribe, () =>
        Stream.callback<boolean>((queue) =>
          Effect.sync(() => {
            turnSwitch = (triedFirst) => void Queue.offerUnsafe(queue, triedFirst);
            turnSwitch(true);
          }),
        ).pipe(Stream.map(snapshot)),
      );
      return { [Symbol.asyncDispose]: async () => answer[Symbol.dispose]() };
    };
    await using _app = await openPage(
      inbox({
        chiefThreadId: CHIEF,
        ready: [ready("thread-work", { triedMark: { version: "RuCode 0.1.208" } })],
      }),
      { beforeOpen: switching, path: READY_PATH },
    );
    await expect.element(text("Worked for an agent on RuCode 0.1.208")).toBeVisible();

    await act(async () => turnSwitch(false));
    await expect.element(text("Worked for an agent on RuCode 0.1.208")).not.toBeInTheDocument();
  });

  it("still shows the finished work", async () => {
    await using app = await openPage(
      inbox({ chiefThreadId: CHIEF, ready: [ready("thread-work")] }),
      { beforeOpen: chiefOn, path: READY_PATH },
    );
    await expect.element(button("It works")).toBeVisible();
    expect(app.router.state.location.pathname).toBe("/needs-you");
  });
});

describe("ready to try", () => {
  it("says in its place that an item works, and Undo brings it back", async () => {
    await using app = await openReady(inbox({ ready: [ready("thread-work")] }));
    await userEvent.click(button("It works"));
    await expect.poll(() => app.calls.done).toEqual([{ threadId: WORK }]);
    await app.push(inbox({ ready: [ready("thread-work", { doneAt: fromNow(0) })] }));
    await expect.element(text("You said it works")).toBeVisible();
    await expect.element(button("It works")).not.toBeInTheDocument();
    await expect.element(text("Nothing to try right now")).toBeVisible();

    await userEvent.click(button("Undo"));
    await expect.poll(() => app.calls.undoDone).toEqual([{ threadId: WORK }]);
    await app.push(inbox({ ready: [ready("thread-work")] }));
    await expect.element(button("It works")).toBeEnabled();
  });

  it("keeps the row and says so when It works fails", async () => {
    await using _app = await openReady(inbox({ ready: [ready("thread-work")] }), {
      done: () => Effect.fail(new QuestionInboxError({ reason: "failed", detail: "Disk full." })),
    });
    await userEvent.click(button("It works"));
    await expect.element(text("Couldn't take it off the list")).toBeVisible();
    await expect.element(text("Change from thread-work")).toBeVisible();
    await expect.element(button("It works")).toBeEnabled();
  });

  it("opens the thread with a draft on It doesn't work", async () => {
    await using app = await openReady(inbox({ ready: [ready("thread-work")] }));
    await userEvent.click(button("It doesn't work"));
    await expect.poll(() => app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${WORK}`);
    const draft = page.getByText("I tried “Change from thread-work” and it doesn't work:");
    await expect.element(draft).toBeVisible();
    expect(app.calls.done).toEqual([]);
  });

  it("links only web addresses, and never a pull request as the way to try it", async () => {
    await using _app = await openReady(
      inbox({
        ready: [
          ready("thread-work", { link: "https://example.test/preview" }),
          ready("thread-other", { link: "javascript:alert(1)" }),
          ready("thread-code", { link: "https://github.com/acme/kites/pull/47" }),
        ],
      }),
    );
    await expect.element(button("Open the page")).toBeVisible();
    await userEvent.click(row("Change from thread-other"));
    await expect.element(button("It works")).toBeVisible();
    await expect.element(button("Open the page")).not.toBeInTheDocument();
    await userEvent.click(row("Change from thread-code"));
    await expect.element(button("See the code change")).toBeVisible();
    await expect.element(button("Open the page")).not.toBeInTheDocument();
  });

  it("opens the chat of a settled thread", async () => {
    await using app = await openReady(inbox({ ready: [ready("thread-work", { settled: true })] }), {
      shells: { [WORK]: { settledOverride: "settled" } },
    });
    await userEvent.click(button("Open chat “Title of thread-work”"));
    await expect.poll(() => app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${WORK}`);
  });

  it("says Installed only for a checked copy", async () => {
    await using _app = await openReady(
      inbox({
        ready: [
          ready("thread-work", {
            installedOn: [
              { item: "dispatch", place: "devbox", version: "2.1", checked: true },
              { item: "dispatch", place: "laptop", version: "2.1", checked: false },
              { item: "dispatch", place: "server", version: "2.1", checked: true },
              { item: "gitty", place: "laptop", version: null, checked: false },
            ],
          }),
        ],
      }),
    );
    await expect.element(text("dispatch 2.1 is installed on devbox and server.")).toBeVisible();
    await expect
      .element(text("dispatch 2.1 should be on laptop, but nobody has checked."))
      .toBeVisible();
    await expect.element(text("gitty should be on laptop, but nobody has checked.")).toBeVisible();
  });

  it("names the pull requests it could not check", async () => {
    const url = "https://example.test/repo/pull/1";
    await using _app = await openReady(
      inbox({ ready: [ready("thread-work", { unreadPullRequests: [url] })] }),
    );
    await expect.element(text(`Couldn't check whether ${url} is merged`)).toBeVisible();
  });

  it("stands apart from the questions, and the empty question list leads to it", async () => {
    const finished = [ready("thread-work")];
    await using app = await openPage(inbox({ questions: [question("q1")], ready: finished }));
    await expect.element(text("Should we merge q1?")).toBeVisible();
    await expect.element(text("Change from thread-work")).not.toBeInTheDocument();

    await app.push(inbox({ ready: finished }));
    await userEvent.click(page.getByRole("link", { name: "See what is ready to try" }));

    await expect
      .element(page.getByRole("heading", { level: 1, name: "Ready to try", exact: true }))
      .toBeVisible();
    await expect.element(button("It works")).toBeVisible();
  });

  it("leads to it while questions are still waiting", async () => {
    await using _app = await openPage(
      inbox({ questions: [question("q1")], ready: [ready("thread-work")] }),
    );
    await userEvent.click(page.getByRole("link", { name: "See what is ready to try" }));
    await expect.element(button("It works")).toBeVisible();
  });

  it("leads to it when only older finished work is left, with and without a question", async () => {
    await using app = await openPage(inbox({ questions: [question("q1")], olderTotal: 1 }));
    const link = page.getByRole("link", { name: "See what is ready to try" });
    await expect.element(link).toBeVisible();
    await app.push(inbox({ olderTotal: 1 }));
    await expect.element(text("Nothing needs you right now")).toBeVisible();
    await expect.element(link).toBeVisible();
  });

  it("goes to the questions from the sidebar menu of a phone, and uncovers them", async () => {
    await using _app = await openReady(inbox({ questions: [question("q1")] }), { width: 390 });
    await userEvent.click(page.getByRole("button", { name: /sidebar/i }).first());
    const more = page.getByRole("button", { name: "More", exact: true });
    await userEvent.click(more);
    await userEvent.click(page.getByRole("menuitem", { name: "Needs you", exact: true }));

    await expect.element(more).not.toBeInTheDocument();
    await expect.element(button("Merge it")).toBeVisible();
  });

  it("asks for the older entries when Older is opened", async () => {
    await using app = await openReady(inbox({ olderTotal: 1 }), {
      older: [ready("thread-old", { agedOutAt: fromNow(-HOUR) })],
    });
    await expect.element(page.getByRole("button", { name: "Older 1" })).toBeVisible();
    expect(app.calls.older).toBe(0);

    await userEvent.click(page.getByRole("button", { name: "Older 1" }));

    await userEvent.click(row("Change from thread-old"));
    await expect.element(button("Open chat “Title of thread-old”")).toBeVisible();
    await expect.element(button("It works")).not.toBeInTheDocument();
    expect(app.calls.older).toBe(1);
  });

  it("lists each older entry of one thread once when Older is read again", async () => {
    const old = (what: string, days: number, thread = "thread-old") =>
      ready(thread, { what, reportedAt: fromNow(-days * 24 * HOUR), agedOutAt: fromNow(-HOUR) });
    const older = [old("Second try", 8), old("First try", 9)];
    await using app = await openReady(inbox({ olderTotal: 2 }), { older });
    const fold = page.getByRole("button", { name: /^Older/ });
    await userEvent.click(fold);
    await expect.element(text("First try")).toBeVisible();
    await userEvent.click(fold);

    older.unshift(old("Other thread", 7, "thread-new"));
    await app.push(inbox({ olderTotal: 3 }));
    await userEvent.click(fold);

    await expect.element(text("Other thread")).toBeVisible();
    await expect.element(text("Second try")).toBeVisible();
    await expect.element(text("First try")).toBeVisible();
    expect(page.getByText(/^(First try|Second try|Other thread)$/).elements()).toHaveLength(3);
  });
});

describe("states", () => {
  it("shows the skeleton until the first list arrives", async () => {
    await using app = await openPage(null);
    const skeleton = page.getByRole("status", { name: "Loading questions" });
    await expect.element(skeleton).toBeVisible();
    await expect.element(text("Nothing needs you right now")).not.toBeInTheDocument();

    await app.push(inbox());

    await expect.element(text("Nothing needs you right now")).toBeVisible();
    await expect.element(skeleton).not.toBeInTheDocument();
  });

  it("says how many questions are cut off and unreadable, and nothing once whole", async () => {
    const q1 = question("q1");
    await using app = await openPage(inbox({ questions: [q1], questionTotal: 3, unreadable: 2 }));
    const line = text(
      "Showing 1 of 3 questions. Answer some to see the rest. " +
        "Couldn't read 2 more. Ask a chat to list your open questions.",
    );
    await expect.element(line).toBeVisible();

    await app.push(inbox({ questions: [q1] }));

    await expect.element(page.getByText(/Showing \d+ of/)).not.toBeInTheDocument();
    await expect.element(page.getByText(/Couldn't read/)).not.toBeInTheDocument();
  });

  it("counts an older server's parked questions once, cut off or not", async () => {
    // Its total leaves out the ones whose time ran out, which it sends apart.
    const older = {
      questions: [question("q1")],
      parked: [question("p1", { parkedAt: fromNow(-HOUR) })],
    };
    await using app = await openPage(inbox({ ...older, questionTotal: 2 }));
    await expect
      .element(text("Showing 2 of 3 questions. Answer some to see the rest."))
      .toBeVisible();

    await app.push(inbox({ ...older, questionTotal: 1 }));

    await expect.element(page.getByText(/Showing \d+ of/)).not.toBeInTheDocument();
  });

  it("does not say nothing needs the person while a question cannot be read", async () => {
    await using _app = await openPage(inbox({ unreadable: 1 }));
    await expect
      .element(text("Couldn't read 1 question. Ask a chat to list your open questions."))
      .toBeVisible();
    await expect.element(text("Nothing needs you right now")).not.toBeInTheDocument();
  });

  it("asks for an update instead of loading forever on a server without the list", async () => {
    await using _app = await openPage(null, {
      subscribe: () => Stream.die("Unknown request tag: questionInbox.subscribe"),
    });
    await expect
      .element(text("Update RuCode on Render scenarios to see its questions"))
      .toBeVisible();
    await expect
      .element(page.getByRole("status", { name: "Loading questions" }))
      .not.toBeInTheDocument();
    await expect.element(text("Nothing needs you right now")).not.toBeInTheDocument();
  });

  it.each([
    ["dp-missing", "dispatch is not installed on laptop"],
    ["dp-too-old", "dispatch on laptop is too old"],
  ] as const)("names the environment where dp is %s and keeps the others", async (status, line) => {
    await using _app = await openPage(inbox({ questions: [question("q1")] }), {
      beforeOpen: laptop(inbox({ status, asOf: null })),
    });
    await expect.element(text(line)).toBeVisible();
    await expect.element(text("Should we merge q1?")).toBeVisible();
  });

  it("keeps the last list after a failed read, says how old it is and retries", async () => {
    await using app = await openPage(
      inbox({ status: "failed", asOf: fromNow(-12 * MINUTE), questions: [question("q1")] }),
    );
    await expect
      .element(
        page.getByText(
          "Couldn't refresh the questions on Render scenarios · Last read 12 minutes ago",
        ),
      )
      .toBeVisible();
    await expect.poll(() => pageRoot().querySelector("h1 + span")?.textContent).toBe("1+");
    await expect.element(text("Should we merge q1?")).toBeVisible();
    const before = app.calls.subscribe;

    await userEvent.click(button("Retry"));

    await expect.poll(() => app.calls.subscribe).toBe(before + 1);
    await expect.element(text("Should we merge q1?")).toBeVisible();
  });

  it.each([
    ["/needs-you", "Nothing needs you right now"],
    [READY_PATH, "Nothing to try right now"],
  ])("offers Retry on %s when the list could never be read", async (path, empty) => {
    await using app = await openPage(null, {
      path,
      subscribe: () => Stream.die("socket closed early"),
    });
    await expect.element(text("Couldn't read the questions on Render scenarios")).toBeVisible();
    await expect.element(text(empty)).not.toBeInTheDocument();
    const before = app.calls.subscribe;
    await userEvent.click(button("Retry"));
    await expect.poll(() => app.calls.subscribe).toBe(before + 1);
  });

  it("says the older entries could not be read and reads them again", async () => {
    await using app = await openReady(inbox({ olderTotal: 1 }), {
      older: [ready("thread-old", { agedOutAt: fromNow(-HOUR) })],
      olderFailsOnce: true,
    });
    await userEvent.click(page.getByRole("button", { name: "Older 1" }));
    await expect.element(text("Couldn't read the older entries")).toBeVisible();
    await userEvent.click(button("Retry"));
    await expect.element(text("Change from thread-old")).toBeVisible();
    expect(app.calls.older).toBe(2);
  });

  it("does not name an environment the person turned off as offline", async () => {
    await using _app = await openPage(inbox(), {
      beforeOpen: laptop(inbox({ questions: [question("remote")] })),
    });
    await expect.element(text("Should we merge remote?")).toBeVisible();

    await act(() =>
      runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, {
        environmentId: LAPTOP_ID,
        enabled: false,
      }),
    );

    await expect.element(text("Should we merge remote?")).not.toBeInTheDocument();
    await expect.element(text("Nothing needs you right now")).toBeVisible();
    await expect
      .element(page.getByText("laptop is offline", { exact: false }))
      .not.toBeInTheDocument();
  });

  it("says that no environment is connected when every one is turned off", async () => {
    await using _app = await openPage(inbox());
    await expect.element(text("Nothing needs you right now")).toBeVisible();

    await act(() =>
      runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, {
        environmentId: ENVIRONMENT_ID,
        enabled: false,
      }),
    );

    await expect.element(text("No environment connected")).toBeVisible();
    await expect.element(text("Connect an environment to see what needs you.")).toBeVisible();
    await expect.element(text("Nothing needs you right now")).not.toBeInTheDocument();
  });

  describe("when the connection to a machine drops", () => {
    const LAST_SEEN = "laptop is offline. This is what was last seen there.";
    const NO_ANSWER = "You can answer once this machine is back online.";

    /** This machine asks one question; a laptop asks two and has work to try. */
    const openWithLaptop = async () => {
      let list = inbox({
        questions: [
          question("remote", { fallback: { label: "Wait", at: fromNow(-MINUTE) } }),
          question("second"),
        ],
        ready: [ready("thread-remote")],
      });
      let second!: Awaited<ReturnType<typeof addSecondEnvironment>>;
      const app = await openPage(null, {
        older: [ready("thread-old", { agedOutAt: fromNow(-MINUTE) })],
        beforeOpen: async () =>
          (second = await addSecondEnvironment([], {
            environmentId: LAPTOP_ID,
            label: "laptop",
            answers: {
              [WS_METHODS.questionInboxAnswer]: () => Effect.void,
              [WS_METHODS.questionInboxSubscribe]: () =>
                Stream.concat(
                  Stream.sync(() => list),
                  Stream.never,
                ),
            },
          })),
      });
      // The first list to arrive opens its first question, so the laptop's comes first.
      await expect.element(text("Should we merge remote?")).toBeVisible();
      await app.push(inbox({ questions: [question("local")], olderTotal: 1 }));
      await expect.element(button("Merge it")).toBeEnabled();
      await expect.poll(pageCount).toBe("3");
      return {
        app,
        drop: () => act(() => second.drop()),
        reconnect: async (next: QuestionInboxState) => {
          list = next;
          second.allowReconnect();
          await act(() => runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, LAPTOP_ID));
        },
      };
    };

    it("keeps its rows, its open question and the counts, and takes no answer", async () => {
      const { app, drop } = await openWithLaptop();
      await using _app = app;
      await drop();

      await expect.element(text(LAST_SEEN)).toBeVisible();
      for (const id of ["remote", "second", "local"]) {
        await expect.element(text(`Should we merge ${id}?`)).toBeVisible();
      }
      expect(pageCount()).toBe("3");
      await expect.element(button("Merge it")).toBeDisabled();
      await expect.element(button("Close without answering")).toBeDisabled();
      await expect.element(page.getByText(NO_ANSWER, { exact: false })).toBeVisible();

      await expect
        .element(page.getByText("Nothing is decided", { exact: false }))
        .not.toBeInTheDocument();

      await userEvent.click(row("Should we merge local?"));
      await expect.element(button("Merge it")).toBeEnabled();

      await act(() => app.router.navigate({ to: "/needs-you", hash: "ready-to-try" }));
      await expect.element(text(LAST_SEEN)).toBeVisible();
      await expect.element(text("Change from thread-remote")).toBeVisible();
      await expect.element(button("It works")).toBeDisabled();
      await expect.element(button("It doesn't work")).toBeDisabled();
      await expect.element(page.getByText(NO_ANSWER, { exact: false })).toBeVisible();

      await userEvent.click(button("Older 1"));
      await expect.element(text("Change from thread-old")).toBeVisible();
      await expect.element(text("Couldn't read the older entries")).not.toBeInTheDocument();
    });

    it("offers the answers again when the server forgot the one it took", async () => {
      const { app, drop, reconnect } = await openWithLaptop();
      await using _app = app;
      await userEvent.click(button("Merge it"));
      await expect.element(text("Saving your answer")).toBeVisible();
      await drop();
      await expect.element(text(LAST_SEEN)).toBeVisible();

      await reconnect(inbox({ questions: [question("remote")] }));
      await expect.element(text(LAST_SEEN)).not.toBeInTheDocument();
      await expect.element(text("Saving your answer")).not.toBeInTheDocument();
      await expect.element(row("Should we merge remote?")).toBeVisible();
    });

    it("says only that it is offline when its last read had failed", async () => {
      let second!: Awaited<ReturnType<ReturnType<typeof laptop>>>;
      await using _app = await openPage(inbox(), {
        beforeOpen: async () => (second = await laptop(inbox({ status: "failed" }))()),
      });
      await expect.element(button("Retry")).toBeVisible();
      await act(() => second.drop());
      await expect.element(text(LAST_SEEN)).toBeVisible();
      await expect.element(button("Retry")).not.toBeInTheDocument();
    });

    it("stops saying that nothing is waiting, which it can no longer know", async () => {
      let second!: Awaited<ReturnType<ReturnType<typeof laptop>>>;
      await using _app = await openPage(inbox(), {
        beforeOpen: async () => (second = await laptop(inbox())()),
      });
      await expect.element(text("Nothing needs you right now")).toBeVisible();
      await act(() => second.drop());
      await expect.element(text(LAST_SEEN)).toBeVisible();
      await expect.element(text("Nothing needs you right now")).not.toBeInTheDocument();
    });

    it("shows the fresh list once it is back, with the open question still open", async () => {
      const { app, drop, reconnect } = await openWithLaptop();
      await using _app = app;
      await drop();
      await expect.element(text(LAST_SEEN)).toBeVisible();

      await reconnect(inbox({ questions: [question("remote")] }));
      await expect.element(text(LAST_SEEN)).not.toBeInTheDocument();
      await expect.element(text("Should we merge second?")).not.toBeInTheDocument();
      await expect.poll(pageCount).toBe("2");
      await expect.element(row("Should we merge remote?")).toHaveAttribute("aria-expanded", "true");
      await expect.element(button("Merge it")).toBeEnabled();
      await expect.element(page.getByText(NO_ANSWER, { exact: false })).not.toBeInTheDocument();
    });
  });
});
