import { createBrowserHistory, createRootRoute, createRouter } from "@tanstack/react-router";
import { RouterProvider } from "@tanstack/react-router";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { NoteError, type Note } from "@t3tools/contracts/note";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ComponentProps, ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import {
  ENVIRONMENT_ID,
  installFakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { act, clickWithFakeTimers, fakeTimers, render } from "../../../test/render";

await installFakeDriver();
const { FiveAtATime } = await import("./FiveAtATime");
const { AppAtomRegistryProvider, appAtomRegistry } = await import("~/rpc/atomRegistry");

type Props = ComponentProps<typeof FiveAtATime>;

async function mount(ui: ReactNode, options?: Parameters<typeof render>[1]) {
  await using stack = new AsyncDisposableStack();
  appAtomRegistry.reset();
  stack.use(
    installFakeEnvironment([
      { ...threadWithHistory("thread-work", 1), title: "Fix question count" },
    ]),
  );
  const screen = stack.use(await render(ui, options));
  const owned = stack.move();
  return {
    rerender: screen.rerender,
    router: screen.router,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

function makeNote(number: number, fields: Partial<Note> = {}): Note {
  return {
    key: `note-${number}`,
    title: `Ticket number ${number}`,
    said: `words ${number}`,
    body: "",
    status: "open",
    someday: false,
    filling: false,
    repository: null,
    attachments: [],
    source: null,
    also: [],
    writeUp: null,
    ask: null,
    history: [{ at: "2026-12-23T12:00:00.000Z", event: "opened" }],
    comesBack: null,
    skips: 0,
    skippedOn: null,
    flag: false,
    blocks: null,
    joined: null,
    repeatOf: null,
    brokeAgain: null,
    picked: null,
    built: null,
    created: "2026-12-23T12:00:00.000Z",
    updated: "2026-12-23T12:00:00.000Z",
    closedAt: null,
    ...fields,
  };
}

const entry = (note: Note) => ({ environmentId: ENVIRONMENT_ID, note });
const ready = (...notes: Note[]): Props["batch"] => ({ status: "ready", notes: notes.map(entry) });
const two = () => ready(makeNote(1), makeNote(2));

const started = makeNote(1, {
  status: "picked-up",
  picked: { threadId: ThreadId.make("thread-work") },
});
const closed = makeNote(1, { status: "closed" });
const failure = AsyncResult.failure<never, NoteError>(
  Cause.fail(new NoteError({ reason: "start_failed", detail: "That project has no model." })),
);

function makeProps(batch: Props["batch"] = two()) {
  return {
    batch,
    afterChoices: [],
    onStart: vi.fn<Props["onStart"]>(async () => AsyncResult.success(started)),
    onLater: vi.fn<Props["onLater"]>(async () => AsyncResult.success(undefined)),
    onClose: vi.fn<Props["onClose"]>(async () => AsyncResult.success(closed)),
    onComesBack: vi.fn<Props["onComesBack"]>(async () => failure),
    onAnswer: vi.fn<Props["onAnswer"]>(async () => failure),
    onOpenThread: vi.fn<Props["onOpenThread"]>(),
    onOpenSource: vi.fn<Props["onOpenSource"]>(),
    onDone: vi.fn<Props["onDone"]>(),
  } satisfies Props;
}

const five = (props: Props) => (
  <AppAtomRegistryProvider>
    <FiveAtATime {...props} />
  </AppAtomRegistryProvider>
);

const button = (name: string) => page.getByRole("button", { name, exact: true });
const text = (value: string) => page.getByText(value, { exact: true });
const title = (number: number) => page.getByRole("heading", { name: `Ticket number ${number}` });
const segments = () =>
  [...document.querySelectorAll("[data-progress] > i")].map((node) =>
    node.getAttribute("data-progress-step"),
  );
const click = (name: string) => clickWithFakeTimers(button(name));
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function reducedMotion() {
  const real = window.matchMedia.bind(window);
  const spy = vi.spyOn(window, "matchMedia").mockImplementation((query) =>
    query === "(prefers-reduced-motion: reduce)"
      ? ({
          matches: true,
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        } as unknown as MediaQueryList)
      : real(query),
  );
  return { [Symbol.dispose]: () => spy.mockRestore() };
}

describe("FiveAtATime", () => {
  it("shows the first ticket, its place in a batch of fewer than five, and focuses its title", async () => {
    const props = makeProps(ready(makeNote(1), makeNote(2), makeNote(3)));
    await using _screen = await mount(five(props));
    await expect.element(title(1)).toHaveFocus();
    await expect.element(text("1 of 3")).toBeVisible();
    expect(segments()).toEqual(["current", "ahead", "ahead"]);
    expect(title(2).elements()).toHaveLength(0);
    for (const name of ["Start it", "Later", "Close it"]) {
      await expect.element(button(name)).not.toHaveAttribute("aria-disabled");
    }
  });

  it("records one skip for a double press and moves on without waiting", async () => {
    using _timers = fakeTimers();
    const props = makeProps();
    let answer = () => {};
    props.onLater.mockImplementation(
      () => new Promise((resolve) => (answer = () => resolve(AsyncResult.success(undefined)))),
    );
    await using _screen = await mount(five(props));
    await click("Later");
    await act(() => (button("Later").element() as HTMLButtonElement).click());
    expect(props.onLater).toHaveBeenCalledExactlyOnceWith(
      entry(makeNote(1)),
      expect.any(AbortSignal),
    );
    await act(() => answer());
    await expect.element(title(2)).toHaveFocus();
    await expect.element(text("2 of 2")).toBeVisible();
    expect(segments()).toEqual(["done", "current"]);
  });

  it.each([
    { name: "Start it", prop: "onStart", status: "Picked up" },
    { name: "Close it", prop: "onClose", status: "Closed" },
  ] as const)("shows $status for 700 ms after $name", async ({ name, prop, status }) => {
    using _timers = fakeTimers();
    const props = makeProps();
    await using _screen = await mount(five(props));
    await click(name);
    expect(props[prop]).toHaveBeenCalledExactlyOnceWith(
      entry(makeNote(1)),
      expect.any(AbortSignal),
    );
    await expect
      .element(page.getByRole("article").getByText(status, { exact: true }))
      .toBeVisible();
    await expect.element(page.getByRole("status")).toHaveTextContent(status);
    for (const other of ["Start it", "Later", "Close it"]) {
      await expect.element(button(other)).toHaveAttribute("aria-disabled", "true");
    }
    await advance(699);
    await expect.element(title(1)).toBeVisible();
    await advance(1);
    await expect.element(title(2)).toHaveFocus();
    await expect.element(text("Open")).toBeVisible();
    await expect.element(button("Start it")).not.toHaveAttribute("aria-disabled");
  });

  it("moves on at once under reduced motion", async () => {
    using _motion = reducedMotion();
    using _timers = fakeTimers();
    await using _screen = await mount(five(makeProps()));
    await click("Start it");
    await expect.element(title(2)).toBeVisible();
  });

  it.each([
    { name: "Start it", prop: "onStart" },
    { name: "Later", prop: "onLater" },
    { name: "Close it", prop: "onClose" },
  ] as const)("stays and shows why when $name fails", async ({ name, prop }) => {
    using _timers = fakeTimers();
    const props = makeProps();
    props[prop].mockResolvedValueOnce(failure);
    await using _screen = await mount(five(props));
    // A scripted click leaves focus where it was.
    await act(() => (button(name).element() as HTMLElement).focus());
    await click(name);
    await advance(1_000);
    await expect.element(page.getByRole("alert")).toHaveTextContent("That project has no model.");
    await expect.element(title(1)).toBeVisible();
    await expect.element(button(name)).toHaveFocus();
    await click(name);
    await advance(700);
    await expect.element(title(2)).toBeVisible();
    expect(page.getByRole("alert").elements()).toHaveLength(0);
    expect(props[prop]).toHaveBeenCalledTimes(2);
  });

  it("stays and says so when a start succeeds but leaves the note Open", async () => {
    using _timers = fakeTimers();
    const props = makeProps();
    props.onStart.mockResolvedValueOnce(AsyncResult.success(makeNote(1)));
    await using _screen = await mount(five(props));
    await click("Start it");
    await advance(1_000);
    await expect.element(page.getByRole("alert")).toHaveTextContent("Could not start a thread");
    await expect.element(title(1)).toBeVisible();
    await click("Start it");
    await advance(700);
    await expect.element(title(2)).toBeVisible();
    expect(props.onStart).toHaveBeenCalledTimes(2);
  });

  it.each([
    { how: "never answers", run: () => new Promise<never>(() => {}), wait: 30_000 },
    { how: "drops", run: () => Promise.reject(new Error("The server did not answer.")), wait: 0 },
  ])("lets him press again on the same note when the server $how", async ({ run, wait }) => {
    using _timers = fakeTimers();
    const props = makeProps();
    props.onStart.mockImplementationOnce(run);
    await using _screen = await mount(five(props));
    await click("Start it");
    await advance(wait);
    await expect.element(page.getByRole("alert")).toHaveTextContent("The server did not answer.");
    expect(props.onStart.mock.calls[0]![1].aborted).toBe(wait > 0);
    await expect.element(title(1)).toBeVisible();
    await click("Start it");
    expect(props.onStart.mock.calls.map(([called]) => called.note.key)).toEqual([
      "note-1",
      "note-1",
    ]);
  });

  it("ends on Done for now with a way back", async () => {
    const props = makeProps(ready(makeNote(1)));
    await using _screen = await mount(five(props));
    await button("Later").click();
    await expect.element(page.getByRole("heading", { name: "Done for now" })).toHaveFocus();
    expect(button("Start it").elements()).toHaveLength(0);
    expect(props.onDone).not.toHaveBeenCalled();
    await button("Back to notes").click();
    expect(props.onDone).toHaveBeenCalledOnce();
  });

  it.each([
    { end: "tickets", batch: two(), shown: "1 of 2" },
    { end: "the end screen", batch: ready(), shown: "Done for now" },
    {
      end: "an error",
      batch: { status: "failed", retry: () => {} } as const,
      shown: "Could not load notes",
    },
  ])("shows a skeleton while loading that ends in $end", async ({ batch, shown }) => {
    const props = makeProps({ status: "loading" });
    await using screen = await mount(five(props));
    const skeleton = page.getByRole("status", { name: "Loading notes" });
    await expect.element(skeleton).toBeVisible();
    expect(text("Done for now").elements()).toHaveLength(0);
    await screen.rerender(five({ ...props, batch }));
    await expect.element(text(shown)).toBeVisible();
    expect(skeleton.elements()).toHaveLength(0);
  });

  it("retries a batch that did not load", async () => {
    const retry = vi.fn();
    await using _screen = await mount(five(makeProps({ status: "failed", retry })));
    await button("Try again").click();
    expect(retry).toHaveBeenCalledOnce();
  });

  it("keeps the batch it opened with", async () => {
    const props = makeProps();
    await using screen = await mount(five(props));
    await screen.rerender(five({ ...props, batch: ready(makeNote(3)) }));
    await screen.rerender(five({ ...props, batch: { status: "failed", retry: () => {} } }));
    await expect.element(title(1)).toBeVisible();
    await expect.element(text("1 of 2")).toBeVisible();
    await button("Later").click();
    await expect.element(title(2)).toBeVisible();
  });

  it("stays on the ticket and rewrites the line when a question is answered", async () => {
    const writeUp = {
      kind: "problem" as const,
      gist: "The phone needs a second app.",
      want: "Your threads are there.",
      where: "RuCode",
      done: [],
    };
    const ask = {
      question: "How do you want to open it?",
      line: "want" as const,
      answers: [
        { label: "Home screen", text: "You tap an icon." },
        { label: "Browser link", text: "You open a link." },
      ],
    };
    const note = makeNote(1, { writeUp, ask });
    const props = makeProps(ready(note, makeNote(2)));
    props.onAnswer.mockImplementation(async () =>
      AsyncResult.success(
        makeNote(1, { writeUp: { ...writeUp, want: "You tap an icon." }, ask: null }),
      ),
    );
    await using _screen = await mount(five(props));
    await button("Home screen").click();
    expect(props.onAnswer).toHaveBeenCalledExactlyOnceWith(
      entry(note),
      { question: ask.question, answer: "Home screen" },
      expect.any(AbortSignal),
    );
    await expect.element(text("You tap an icon.")).toBeVisible();
    expect(text(ask.question).elements()).toHaveLength(0);
    await expect.element(text("1 of 2")).toBeVisible();
    await expect.element(button("Start it")).not.toHaveAttribute("aria-disabled");
  });

  it("stays on the ticket when he sets a reminder", async () => {
    using _timers = fakeTimers();
    const props = makeProps();
    props.onComesBack.mockResolvedValueOnce(AsyncResult.success(makeNote(1, { someday: true })));
    await using _screen = await mount(five(props));
    await click("Remind me");
    await clickWithFakeTimers(page.getByRole("menuitem", { name: "Someday", exact: true }));
    await advance(700);
    expect(props.onComesBack).toHaveBeenCalledExactlyOnceWith(
      entry(makeNote(1)),
      { comesBack: null, someday: true },
      expect.any(AbortSignal),
    );
    await expect.element(title(1)).toBeVisible();
    await expect.element(button("Start it")).not.toHaveAttribute("aria-disabled");
    await click("Remind me");
    await expect
      .element(page.getByRole("menuitem", { name: "Back to Open", exact: true }))
      .toBeVisible();
  });

  it("opens the thread and the source of the ticket on screen", async () => {
    const source = {
      threadId: ThreadId.make("thread-source"),
      messageId: null,
      threadTitle: "Deep study",
      at: "2026-12-23T12:00:00.000Z",
      by: "user" as const,
    };
    const note = makeNote(1, {
      status: "picked-up",
      picked: { threadId: ThreadId.make("thread-work") },
      source,
    });
    const props = makeProps(ready(note));
    await using _screen = await mount(five(props));
    await button("Fix question count").click();
    expect(props.onOpenThread).toHaveBeenCalledExactlyOnceWith(entry(note));
    await button("Deep study").click();
    expect(props.onOpenSource).toHaveBeenCalledExactlyOnceWith(entry(note), source, "words 1");
  });

  it("leaves from the header's back button", async () => {
    const props = makeProps();
    await using _screen = await mount(five(props));
    await button("Back").click();
    expect(props.onDone).toHaveBeenCalledOnce();
  });

  it("leaves on Escape, but not when something else takes it first", async () => {
    const props = makeProps();
    await using _screen = await mount(five(props));
    await button("Remind me").click();
    await expect.element(page.getByRole("menu")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.poll(() => page.getByRole("menu").elements()).toHaveLength(0);
    expect(props.onDone).not.toHaveBeenCalled();

    const claim = (event: KeyboardEvent) => event.preventDefault();
    window.addEventListener("keydown", claim, { capture: true });
    await userEvent.keyboard("{Escape}");
    window.removeEventListener("keydown", claim, { capture: true });
    expect(props.onDone).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");
    expect(props.onDone).toHaveBeenCalledOnce();
  });

  it("returns to the list on the back gesture instead of leaving the page", async () => {
    const original = window.location.href;
    using _url = { [Symbol.dispose]: () => window.history.replaceState(null, "", original) };
    const history = createBrowserHistory();
    const props = makeProps();
    const router = createRouter({
      routeTree: createRootRoute({ component: () => five(props) }),
      history,
    });
    history.push("/threads");
    // Without a flush the two pushes collapse into one browser entry.
    history.flush();
    history.push("/notes");
    history.flush();
    await using _screen = await mount(<RouterProvider router={router} />, { router: false });
    await expect.element(title(1)).toBeVisible();
    window.history.back();
    await expect.poll(() => props.onDone.mock.calls.length).toBe(1);
    await expect.poll(() => window.location.pathname).toBe("/notes");
    history.destroy();
  });
});
