import {
  AuthOrchestrationReadScope,
  EnvironmentId,
  MessageId,
  QuestionInboxError,
  ThreadId,
  WS_METHODS,
  type QuestionAnswerInput,
  type QuestionIdInput,
  type QuestionInboxItem,
  type QuestionInboxState,
  type ReadyThreadInput,
  type ReadyToTryItem,
} from "@t3tools/contracts";
import { recordServerClock } from "@t3tools/client-runtime/clock";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { setLocale } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import {
  addSecondEnvironment,
  answerRpc,
  dispatchedCommands,
  ENVIRONMENT_ID,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { act } from "../../../test/render";
import { DEFAULT_LOCALE } from "../../i18n/locales";

await installFakeDriver();
const { finishTestAfter, loadRoutes, openApp } = await import("../../../test/openApp");
const { appAtomRegistry } = await import("~/rpc/atomRegistry");
const { runAtomCommand } = await import("@t3tools/client-runtime/state/runtime");
const { environmentCatalog } = await import("~/connection/catalog");
const { toastManager } = await import("~/components/ui/toast");
const { useThreadFindStore } = await import("~/components/chat/threadFindStore");

const WORK = ThreadId.make("thread-work");
const OTHER = ThreadId.make("thread-other");
await loadRoutes("/needs-you", `/${ENVIRONMENT_ID}/${WORK}`);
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
    wouldPick: "merge",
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
    readonly answer?: () => Effect.Effect<void, QuestionInboxError>;
    readonly undo?: () => Effect.Effect<void, QuestionInboxError>;
    readonly done?: () => Effect.Effect<void, QuestionInboxError>;
    readonly older?: ReadonlyArray<ReadyToTryItem>;
    readonly olderFailsOnce?: boolean;
    readonly subscribe?: () => Stream.Stream<QuestionInboxState>;
    readonly settledThread?: string;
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
    ...(options.settledThread === id ? { shell: { settledOverride: "settled" as const } } : {}),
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

  const screen = stack.use(await openApp("/needs-you"));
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
const text = (value: string) => page.getByText(value, { exact: true });
const pageRoot = () => document.querySelector<HTMLElement>('[data-page="needs-you"]')!;

describe("answering", () => {
  it("sends the pressed option, shows Recording and drops the row once recorded", async () => {
    await using app = await openPage(inbox({ questions: [question("q1")] }));
    await expect.element(text("Should we merge q1?")).toBeVisible();
    // Neither option may look chosen, even with one the agent would pick.
    expect(button("Merge it").element().className).toBe(button("Wait").element().className);

    await userEvent.click(button("Merge it"));

    await expect.poll(() => app.calls.answer).toEqual([{ id: "q1", optionKey: "merge" }]);
    await expect.element(text("Recording")).toBeVisible();
    await expect.element(button("Merge it")).toBeDisabled();
    await expect.element(button("Wait")).toBeDisabled();
    await expect.element(button("Not needed")).toBeDisabled();

    await app.push(inbox({ questions: [] }));
    await expect.element(text("Should we merge q1?")).not.toBeInTheDocument();
    await expect.element(text("Nothing needs you")).toBeVisible();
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
    for (const name of ["Merge it", "Wait", "Not needed"]) {
      expect(button(name).elements()).toHaveLength(1);
    }

    await userEvent.click(button("Merge it"));
    await expect.element(text("Recording")).toBeVisible();
    expect(app.calls.answer).toEqual([]);

    session.resolve();
    await expect.poll(() => app.calls.answer).toEqual([{ id: "q1", optionKey: "merge" }]);
  });

  it("closes a question with Not needed and no option", async () => {
    await using app = await openPage(inbox({ questions: [question("q1")] }));
    await userEvent.click(button("Not needed"));
    await expect.poll(() => app.calls.notNeeded).toEqual([{ id: "q1" }]);
    expect(app.calls.answer).toEqual([]);
  });

  it("shows a pending answer with the seconds left, and Undo brings the buttons back", async () => {
    const pending = { label: "Merge it", until: fromNow(42_000) };
    await using app = await openPage(inbox({ questions: [question("q1", { pending })] }));
    await expect.element(text("Answered “Merge it”")).toBeVisible();
    await expect.element(button("Merge it")).not.toBeInTheDocument();

    await userEvent.click(button("Undo (42 s)"));
    await expect.poll(() => app.calls.undo).toEqual([{ id: "q1" }]);

    await app.push(inbox({ questions: [question("q1")] }));
    await expect.element(button("Merge it")).toBeEnabled();
    await expect.element(text("Answered “Merge it”")).not.toBeInTheDocument();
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

    await expect.element(text("Answered “Wait”")).toBeVisible();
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
    await expect.element(text("Recording")).not.toBeInTheDocument();
  });

  it("keeps the buttons disabled after an accepted retry while another list changes", async () => {
    const progress = { status: "failed" as const, label: "Merge it", detail: "Disk full." };
    let second!: Awaited<ReturnType<ReturnType<typeof laptop>>>;
    await using app = await openPage(inbox({ questions: [question("q1", { progress })] }), {
      beforeOpen: async () =>
        (second = await laptop(inbox({ questions: [question("remote", { options: [] })] }))()),
    });
    await expect.element(text("Should we merge remote?")).toBeVisible();
    await userEvent.click(button("Merge it"));
    await expect.poll(() => app.calls.answer).toEqual([{ id: "q1", optionKey: "merge" }]);

    await act(() => second.drop());
    await expect.element(text("Should we merge remote?")).not.toBeInTheDocument();

    await expect.element(button("Merge it")).toBeDisabled();
    await expect.element(text("Recording")).toBeVisible();
    await expect.element(text("Disk full.")).not.toBeInTheDocument();
  });

  it("shows why a recording was refused and gives the buttons back", async () => {
    await using app = await openPage(inbox({ questions: [question("q1")] }));
    await userEvent.click(button("Merge it"));
    await expect.element(text("Recording")).toBeVisible();

    const progress = {
      status: "failed" as const,
      label: "Merge it",
      detail: "Run dp decision answer in a terminal.",
    };
    await app.push(inbox({ questions: [question("q1", { progress })] }));

    await expect.element(text("Run dp decision answer in a terminal.")).toBeVisible();
    await expect.element(button("Merge it")).toBeEnabled();
    await expect.element(text("Recording")).not.toBeInTheDocument();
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
    await expect.element(text("Answered “Merge it”")).toBeVisible();
  });

  it("offers the thread when the answer cannot be posted anywhere", async () => {
    await using app = await openPage(inbox({ questions: [question("q1")] }), {
      answer: () => Effect.fail(new QuestionInboxError({ reason: "nowhere-to-answer" })),
    });
    await userEvent.click(button("Merge it"));
    await userEvent.click(button("Open the thread to answer"));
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

  it("shows its initiative, threads, time left, cost, the last refusal and what is not counted", async () => {
    await using app = await openPage(
      inbox({
        questions: [question("q1", { protected: true, estimateUsd: 12 })],
        parked: [question("q2", { parkedAt: fromNow(-HOUR), endsAt: null })],
        notCounted: { coordinator: 5, agents: 2 },
        lastRefusal: { detail: "That message was not yours.", at: fromNow(-MINUTE) },
      }),
    );
    await expect.element(text("Checkout retries").first()).toBeVisible();
    await expect.element(text("ends in 23 h")).toBeVisible();
    await expect.element(text("$12")).toBeVisible();
    await expect.element(button("Merge it")).toBeEnabled();
    await expect
      .element(text("Not counted: 5 with the coordinator, 2 between agents."))
      .toBeVisible();
    const refusal = text("That message was not yours.").element();
    const first = text("Should we merge q1?").element();
    expect(refusal.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await expect.element(text("Should we merge q2?")).not.toBeInTheDocument();
    await userEvent.click(page.getByRole("button", { name: "Ran out of time 1" }));
    await expect.element(text("Should we merge q2?")).toBeVisible();

    await userEvent.click(button("asked in 2 threads").first());
    await userEvent.click(page.getByRole("menuitem", { name: "Review retries" }));
    await expect.poll(() => app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${OTHER}`);
  });

  it("has no menu when none of the threads that asked can be named", async () => {
    await using _app = await openPage(
      inbox({ questions: [question("q1", { threads: [], threadCount: 1 })] }),
    );
    await expect.element(text("asked in 1 thread")).toBeVisible();
    await expect.element(button("asked in 1 thread")).not.toBeInTheDocument();
  });

  it("wraps a 600 character question at 390 pixels, keeping its line breaks", async () => {
    const long = `First line.\n${"x".repeat(300)} ${"long words ".repeat(27)}`.slice(0, 600);
    await using _app = await openPage(inbox({ questions: [question("q1", { question: long })] }), {
      width: 390,
    });
    await expect.element(button("Merge it")).toBeVisible();
    const node = pageRoot().querySelector<HTMLElement>('[data-question="q1"] p')!;
    expect(node.textContent).toBe(long);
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
    for (const name of ["Merge it", "Wait", "Not needed", "Done", "Undo"]) {
      await expect.element(button(name)).not.toBeInTheDocument();
    }
  });
});

describe("ready to try", () => {
  it("removes a row on Done and offers Undo, which closes the notice", async () => {
    const add = toastManager.add;
    // Without its timeout, only Undo can close the notice.
    using _add = vi
      .spyOn(toastManager, "add")
      .mockImplementation((toast) => add({ ...toast, timeout: 0 }));
    await using app = await openPage(inbox({ ready: [ready("thread-work")] }));
    await userEvent.click(button("Done"));
    await expect.poll(() => app.calls.done).toEqual([{ threadId: WORK }]);
    await app.push(inbox({ ready: [ready("thread-work", { doneAt: fromNow(0) })] }));
    await expect.element(text("Change from thread-work")).not.toBeInTheDocument();
    await expect.element(text("Marked done")).toBeVisible();

    await userEvent.click(button("Undo"));
    await expect.poll(() => app.calls.undoDone).toEqual([{ threadId: WORK }]);
    await expect.element(text("Marked done")).not.toBeInTheDocument();
  });

  it("keeps the row and says so when Done fails", async () => {
    await using _app = await openPage(inbox({ ready: [ready("thread-work")] }), {
      done: () => Effect.fail(new QuestionInboxError({ reason: "failed", detail: "Disk full." })),
    });
    await userEvent.click(button("Done"));
    await expect.element(text("Couldn't mark it done")).toBeVisible();
    await expect.element(text("Change from thread-work")).toBeVisible();
    await expect.element(button("Done")).toBeEnabled();
  });

  it("links only web addresses", async () => {
    await using _app = await openPage(
      inbox({
        ready: [
          ready("thread-work", { link: "https://example.test/preview" }),
          ready("thread-other", { link: "javascript:alert(1)" }),
        ],
      }),
    );
    await expect.element(button("https://example.test/preview")).toBeVisible();
    await expect.element(page.getByText("javascript:alert(1)")).not.toBeInTheDocument();
  });

  it("shows Settled with an Undo that unsettles the thread, which still opens", async () => {
    await using app = await openPage(inbox({ ready: [ready("thread-work", { settled: true })] }), {
      settledThread: WORK,
    });
    await expect
      .element(page.elementLocator(pageRoot()).getByText("Settled", { exact: true }))
      .toBeVisible();
    await userEvent.click(button("Undo"));
    await expect
      .poll(() => dispatchedCommands().filter((command) => command.type === "thread.unsettle"))
      .toMatchObject([{ threadId: WORK, reason: "user" }]);

    await userEvent.click(button("Open thread"));
    await expect.poll(() => app.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${WORK}`);
  });

  it("words Settled for one thread, not for a list of them", async () => {
    await using _app = await openPage(inbox({ ready: [ready("thread-work", { settled: true })] }), {
      settledThread: WORK,
    });
    await using stack = new AsyncDisposableStack();
    stack.defer(() => act(() => setLocale(DEFAULT_LOCALE)));
    await act(() => setLocale("es"));
    const row = page.elementLocator(pageRoot());
    await expect.element(row.getByText("Resuelto", { exact: true })).toBeVisible();
  });

  it("says Installed only for a checked copy", async () => {
    await using _app = await openPage(
      inbox({
        ready: [
          ready("thread-work", {
            installedOn: [
              { item: "dispatch", place: "devbox", version: "2.1", checked: true },
              { item: "dispatch", place: "laptop", version: "2.1", checked: false },
              { item: "gitty", place: "laptop", version: null, checked: false },
            ],
          }),
        ],
      }),
    );
    await expect.element(text("Installed: dispatch 2.1 on devbox")).toBeVisible();
    await expect.element(text("Says it's installed: dispatch 2.1 on laptop")).toBeVisible();
    await expect.element(text("Says it's installed: gitty on laptop")).toBeVisible();
    await expect.element(text("Installed: dispatch 2.1 on laptop")).not.toBeInTheDocument();
  });

  it("lists night entries and unread pull requests under Nothing needs you", async () => {
    await using _app = await openPage(
      inbox({
        ready: [
          ready("thread-work", { source: "night", what: null, how: null }),
          ready("thread-other", {
            source: "night",
            failed: true,
            what: null,
            how: null,
            unreadPullRequests: [
              "https://example.test/repo/pull/1",
              "https://example.test/repo/pull/2",
            ],
          }),
        ],
      }),
    );
    await expect.element(text("Nothing needs you")).toBeVisible();
    await expect.element(text("Title of thread-work")).toBeVisible();
    await expect.element(text("Finished overnight")).toBeVisible();
    await expect.element(text("Title of thread-other")).toBeVisible();
    await expect.element(text("Failed overnight")).toBeVisible();
    for (const number of [1, 2]) {
      await expect
        .element(text(`Couldn't read the state of https://example.test/repo/pull/${number}`))
        .toBeVisible();
    }
  });

  it("asks for the older entries when Older is opened", async () => {
    await using app = await openPage(inbox({ olderTotal: 1 }), {
      older: [ready("thread-old", { agedOutAt: fromNow(-HOUR) })],
    });
    await expect.element(page.getByRole("button", { name: "Older 1" })).toBeVisible();
    expect(app.calls.older).toBe(0);

    await userEvent.click(page.getByRole("button", { name: "Older 1" }));

    await expect.element(text("Change from thread-old")).toBeVisible();
    await expect.element(button("Open thread")).toBeVisible();
    await expect.element(button("Done")).not.toBeInTheDocument();
    expect(app.calls.older).toBe(1);
  });

  it("lists each older entry of one thread once when Older is read again", async () => {
    const old = (what: string, days: number, thread = "thread-old") =>
      ready(thread, { what, reportedAt: fromNow(-days * 24 * HOUR), agedOutAt: fromNow(-HOUR) });
    const older = [old("Second try", 8), old("First try", 9)];
    await using app = await openPage(inbox({ olderTotal: 2 }), { older });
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
    await expect.element(text("Nothing needs you")).not.toBeInTheDocument();

    await app.push(inbox());

    await expect.element(text("Nothing needs you")).toBeVisible();
    await expect.element(skeleton).not.toBeInTheDocument();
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
    await expect.element(text("Nothing needs you")).not.toBeInTheDocument();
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
    await expect.element(text("Last read 12 minutes ago")).toBeVisible();
    await expect.poll(() => pageRoot().querySelector("h1 + span")?.textContent).toBe("1");
    await expect.element(text("Should we merge q1?")).toBeVisible();
    const before = app.calls.subscribe;

    await userEvent.click(button("Retry"));

    await expect.poll(() => app.calls.subscribe).toBe(before + 1);
    await expect.element(text("Should we merge q1?")).toBeVisible();
  });

  it("offers Retry when the list could never be read", async () => {
    await using app = await openPage(null, {
      subscribe: () => Stream.die("socket closed early"),
    });
    await expect.element(text("Couldn't read the questions on Render scenarios")).toBeVisible();
    await expect.element(text("Nothing needs you")).not.toBeInTheDocument();
    const before = app.calls.subscribe;
    await userEvent.click(button("Retry"));
    await expect.poll(() => app.calls.subscribe).toBe(before + 1);
  });

  it("says the older entries could not be read and reads them again", async () => {
    await using app = await openPage(inbox({ olderTotal: 1 }), {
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
    await expect.element(text("Nothing needs you")).toBeVisible();
    await expect.element(text("laptop is offline")).not.toBeInTheDocument();
  });

  it("says that no environment is connected when every one is turned off", async () => {
    await using _app = await openPage(inbox());
    await expect.element(text("Nothing needs you")).toBeVisible();

    await act(() =>
      runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, {
        environmentId: ENVIRONMENT_ID,
        enabled: false,
      }),
    );

    await expect.element(text("No environment connected")).toBeVisible();
    await expect.element(text("Connect an environment to see what needs you.")).toBeVisible();
    await expect.element(text("Nothing needs you")).not.toBeInTheDocument();
  });

  it("names an environment as offline until it reconnects", async () => {
    let second!: Awaited<ReturnType<ReturnType<typeof laptop>>>;
    await using _app = await openPage(inbox(), {
      beforeOpen: async () => (second = await laptop(inbox({ questions: [question("remote")] }))()),
    });
    await expect.element(text("Should we merge remote?")).toBeVisible();

    await act(() => second.drop());
    await expect.element(text("laptop is offline")).toBeVisible();
    await expect.element(text("Should we merge remote?")).not.toBeInTheDocument();

    second.allowReconnect();
    await act(() => runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, LAPTOP_ID));
    await expect.element(text("Should we merge remote?")).toBeVisible();
    await expect.element(text("laptop is offline")).not.toBeInTheDocument();
  });
});
