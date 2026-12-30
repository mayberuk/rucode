import {
  MessageId,
  ThreadId,
  WS_METHODS,
  type AssetCreateUrlInput,
  type IssueUpdateInput,
  type Note,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { confirmDialogsFor } from "~/confirmDialog";
import "~/index.css";

import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeDriver,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { act, clickWithFakeTimers, fakeTimers, render } from "../../../test/render";
import type { NoteTicketActions } from "./NoteTicket";

await installFakeDriver();
const { NoteTicket } = await import("./NoteTicket");
const { AppAtomRegistryProvider, appAtomRegistry } = await import("~/rpc/atomRegistry");

/** Renders the ticket over a fake environment that has the thread a note can be picked up in. */
async function mount(ui: ReactNode) {
  await using stack = new AsyncDisposableStack();
  appAtomRegistry.reset();
  stack.use(
    installFakeEnvironment([
      { ...threadWithHistory("thread-work", 1), title: "Fix question count" },
    ]),
  );
  // Only the request the server would accept gets a URL.
  stack.use(
    answerRpc(WS_METHODS.assetsCreateUrl, ({ resource }: AssetCreateUrlInput) =>
      resource._tag === "issue-attachment" &&
      resource.projectId === PROJECT_ID &&
      resource.tracker === "notes" &&
      resource.host === "notes" &&
      resource.scope === "notes"
        ? Effect.succeed({
            relativeUrl: `/favicon-32x32.png?${resource.key}/${resource.name}`,
            expiresAt: 4_102_444_800_000,
          })
        : Effect.never,
    ),
  );
  const screen = stack.use(await render(ui));
  const owned = stack.move();
  return {
    container: screen.container,
    rerender: screen.rerender,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

function onChristmasDay(): Disposable {
  vi.setSystemTime(new Date(2026, 11, 25, 12));
  return { [Symbol.dispose]: () => void vi.useRealTimers() };
}

const source = {
  threadId: ThreadId.make("thread-1"),
  messageId: MessageId.make("message-1"),
  threadTitle: "Deep study",
  at: "2026-12-24T12:00:00.000Z",
  by: "user" as const,
};

function makeNote(fields: Partial<Note> = {}): Note {
  return {
    key: "note-1",
    title: "Open RuCode on the phone",
    said: "one more thing\nit should just open",
    body: "",
    status: "open",
    someday: false,
    filling: false,
    repository: null,
    attachments: [],
    source,
    also: [],
    writeUp: {
      kind: "problem",
      gist: "The phone needs a second app.",
      want: "Your threads are there.",
      where: "RuCode on the phone",
      done: ["It opens without T3 Connect", "It works on mobile data"],
    },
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

function makeActions() {
  return {
    start: vi.fn(),
    stop: vi.fn(),
    close: vi.fn(),
    reopen: vi.fn(),
    setComesBack: vi.fn(),
    answer: vi.fn(),
    openThread: vi.fn(),
    openBuilt: vi.fn(),
    openSource: vi.fn(),
  } satisfies NoteTicketActions;
}

type Props = Parameters<typeof NoteTicket>[0];

function ticket(note: Note, actions: NoteTicketActions, props: Partial<Props> = {}) {
  return (
    <AppAtomRegistryProvider>
      <NoteTicket
        note={note}
        environmentId={ENVIRONMENT_ID}
        pending={null}
        error={null}
        actions={actions}
        afterChoices={[]}
        {...props}
      />
    </AppAtomRegistryProvider>
  );
}

const button = (name: string) => page.getByRole("button", { name, exact: true });
const text = (value: string) => page.getByText(value, { exact: true });

const picked = makeNote({
  status: "picked-up",
  picked: { threadId: ThreadId.make("thread-work") },
});
const brokeAgain = { ...picked, brokeAgain: { key: "repeat", at: "2026-12-24T10:00:00.000Z" } };

const ask = {
  question: "How do you want to open it?",
  line: "want" as const,
  answers: [
    { label: "Home screen", text: "You tap an icon." },
    { label: "Browser link", text: "You open a link." },
  ],
};

describe("NoteTicket", () => {
  it("shows title, status, his words, agent part, question and history in that order", async () => {
    await using screen = await mount(ticket(makeNote({ ask }), makeActions()));
    const content = screen.container.textContent ?? "";
    const positions = [
      "Open RuCode on the phone",
      "Open",
      "Problem",
      "You said",
      "one more thing\nit should just open",
      "Deep study",
      "Dec 24",
      "What happens",
      "What you want",
      "Where",
      "Done when",
      "Not sure",
      "History",
      "Opened",
    ].map((part, index) => content.indexOf(part, index === 1 ? 24 : 0));
    expect(positions).not.toContain(-1);
    expect(positions).toEqual(positions.toSorted((a, b) => a - b));
    const quote = text("one more thing it should just open").element();
    expect(getComputedStyle(quote).whiteSpace).toBe("pre-wrap");
    expect(page.getByRole("checkbox").elements()).toHaveLength(0);
    expect(text("Done").elements()).toHaveLength(0);
  });

  it("heads an agent's note and an idea by what they are", async () => {
    const note = makeNote({ source: { ...source, by: "agent" } });
    await using _screen = await mount(
      ticket({ ...note, writeUp: { ...note.writeUp!, kind: "idea" } }, makeActions()),
    );
    await expect.element(text("An agent said")).toBeVisible();
    await expect.element(text("The idea")).toBeVisible();
    await expect.element(text("Idea")).toBeVisible();
    await expect.element(button("Idea")).not.toBeInTheDocument();
    expect(text("You said").elements()).toHaveLength(0);
    expect(text("What happens").elements()).toHaveLength(0);
  });

  it("links his words and each repeat to their own message, and shows a repeat's words on press", async () => {
    const actions = makeActions();
    const repeatSource = { ...source, threadTitle: "Phone setup", threadId: ThreadId.make("t-2") };
    await using _screen = await mount(
      ticket(
        makeNote({
          also: [
            {
              key: "r1",
              text: "still needs the app",
              source: repeatSource,
              at: "2026-12-12T12:00:00.000Z",
            },
            { key: "r2", text: "typed by hand", source: null, at: "2026-12-13T12:00:00.000Z" },
          ],
        }),
        actions,
      ),
    );
    await button("Deep study").click();
    expect(actions.openSource).toHaveBeenLastCalledWith(
      source,
      "one more thing\nit should just open",
    );

    expect(text("still needs the app").elements()).toHaveLength(0);
    await button("Also Dec 12, in Phone setup").click();
    await expect.element(text("still needs the app")).toBeVisible();
    await button("Open Phone setup").click();
    expect(actions.openSource).toHaveBeenLastCalledWith(repeatSource, "still needs the app");

    await button("Also Dec 13").click();
    await expect.element(text("typed by hand")).toBeVisible();
    expect(actions.openSource).toHaveBeenCalledTimes(2);
  });

  it("shows his images from the note that keeps each one, and only shows them when read-only", async () => {
    await using _screen = await mount(
      ticket(
        makeNote({
          attachments: [
            { key: "note-1", name: "one.png", mimeType: "image/png", sizeBytes: 1 },
            { key: "r1", name: "two.png", mimeType: "image/png", sizeBytes: 1 },
          ],
        }),
        makeActions(),
        { readOnly: true },
      ),
    );
    await expect
      .element(page.getByRole("img", { name: "one.png" }))
      .toHaveAttribute("src", expect.stringContaining("?note-1/one.png"));
    await expect
      .element(page.getByRole("img", { name: "two.png" }))
      .toHaveAttribute("src", expect.stringContaining("?r1/two.png"));
    expect(button("Remove one.png").elements()).toHaveLength(0);
    expect(button("Attach file").elements()).toHaveLength(0);

    await button("Preview two.png").click();
    await expect
      .element(page.getByRole("dialog").getByRole("img", { name: "two.png" }))
      .toBeVisible();
  });

  const report = { key: "r1", name: "report.pdf", mimeType: "application/pdf", sizeBytes: 2048 };
  const noteRef = {
    projectId: PROJECT_ID,
    tracker: "notes",
    host: "notes",
    scope: "notes",
  };

  /** The server's upload slot, and the bytes arriving at it. */
  function takeUploads() {
    const requested = vi.fn();
    const slot = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, ({ name }: { name: string }) => {
      requested(name);
      return Effect.succeed({
        attachmentId: "pending-file-1",
        relativeUrl: "/api/attachments/upload/token",
        expiresAt: 4_102_444_800_000,
      });
    });
    const send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
      this: XMLHttpRequest,
    ) {
      Object.defineProperty(this, "status", { value: 204 });
      this.dispatchEvent(new ProgressEvent("load"));
    });
    return {
      requested,
      [Symbol.dispose]: () => {
        send.mockRestore();
        slot[Symbol.dispose]();
      },
    };
  }

  function recordUpdates() {
    const update = vi.fn();
    const disposable = answerRpc(WS_METHODS.issuesUpdate, (input: IssueUpdateInput) => {
      update(input);
      return Effect.void;
    });
    return { update, [Symbol.dispose]: () => disposable[Symbol.dispose]() };
  }

  it.each(["paste", "drop", "picker"] as const)(
    "saves a file added by %s to the note at once",
    async (via) => {
      using _uploads = takeUploads();
      await using screen = await mount(ticket(makeNote(), makeActions()));
      using updates = recordUpdates();
      await expect.element(button("Attach file")).toBeVisible();
      const data = new DataTransfer();
      data.items.add(new File(["boom"], "crash.log", { type: "text/plain" }));
      const title = screen.container.querySelector("h2")!;

      await act(() => {
        if (via === "picker") {
          const input = screen.container.querySelector<HTMLInputElement>('input[type="file"]')!;
          expect(input.accept).toBe("");
          input.files = data.files;
          input.dispatchEvent(new Event("change", { bubbles: true }));
          return;
        }
        title.dispatchEvent(
          via === "paste"
            ? new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })
            : new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }),
        );
      });

      await expect
        .poll(() => updates.update.mock.calls)
        .toEqual([
          [
            {
              ...noteRef,
              key: "note-1",
              addAttachmentIds: ["pending-file-1"],
              addAttachmentNames: ["crash.log"],
            },
          ],
        ]);
    },
  );

  it("offers a file for download, and removes it only once confirmed", async () => {
    const confirmDialogs = confirmDialogsFor(window);
    using _host = { [Symbol.dispose]: confirmDialogs.subscribe(() => {}) };
    await using _screen = await mount(ticket(makeNote({ attachments: [report] }), makeActions()));
    using updates = recordUpdates();
    const link = page.getByRole("link", { name: /report\.pdf/ });
    await expect.element(link).toHaveAttribute("href", expect.stringContaining("?r1/report.pdf"));
    await expect.element(link).toHaveAttribute("download", "report.pdf");

    await button("Remove report.pdf").click();
    await act(() => confirmDialogs.respond(confirmDialogs.read(), false));
    expect(updates.update).not.toHaveBeenCalled();
    await act(() => confirmDialogs.completeClose(confirmDialogs.read()));

    await button("Remove report.pdf").click();
    expect(confirmDialogs.read()).toMatchObject({ variant: "destructive" });
    await act(() => confirmDialogs.respond(confirmDialogs.read(), true));
    await expect
      .poll(() => updates.update.mock.calls)
      .toEqual([[{ ...noteRef, key: "r1", removeAttachmentNames: ["report.pdf"] }]]);
  });

  it.each([
    { name: "closed", note: makeNote({ status: "closed", attachments: [report] }) },
    { name: "joined to another", note: makeNote({ joined: "note-2", attachments: [report] }) },
  ])("lists the files of a $name note with no way to change them", async ({ note }) => {
    await using _screen = await mount(ticket(note, makeActions()));
    await expect.element(page.getByRole("link", { name: /report\.pdf/ })).toBeVisible();
    expect(button("Remove report.pdf").elements()).toHaveLength(0);
    expect(button("Attach file").elements()).toHaveLength(0);
  });

  it("leaves a paste meant for another field alone", async () => {
    using uploads = takeUploads();
    await using _screen = await mount(
      <>
        {ticket(makeNote(), makeActions())}
        <input aria-label="Elsewhere" />
      </>,
    );
    await expect.element(button("Attach file")).toBeVisible();
    const data = new DataTransfer();
    data.items.add(new File(["x"], "shot.png", { type: "image/png" }));
    const event = new ClipboardEvent("paste", {
      clipboardData: data,
      bubbles: true,
      cancelable: true,
    });

    await act(() =>
      page.getByRole("textbox", { name: "Elsewhere" }).element().dispatchEvent(event),
    );

    expect(event.defaultPrevented).toBe(false);
    expect(uploads.requested).not.toHaveBeenCalled();
  });

  it.each([
    { name: "Open", note: makeNote(), shown: { "Start it": "start", "Close it": "close" } },
    { name: "Picked up", note: picked, shown: { "Open the thread": "openThread" } },
    {
      name: "Broke again",
      note: brokeAgain,
      shown: { "Open the thread": "openThread", "Stop it": "stop" },
    },
    { name: "Closed by hand", note: makeNote({ status: "closed" }), shown: { Reopen: "reopen" } },
    {
      name: "Closed with something built",
      note: makeNote({ status: "closed", built: { url: "https://example.test/97", label: "#97" } }),
      shown: { "Try it": "openBuilt", Reopen: "reopen" },
    },
    {
      name: "Closed by a commit",
      note: makeNote({ status: "closed", built: { url: "4f2a9c1", label: "4f2a9c1" } }),
      shown: { Reopen: "reopen" },
    },
  ] as const)("offers the buttons of a note that is $name", async ({ note, shown }) => {
    const actions = makeActions();
    await using _screen = await mount(ticket(note, actions));
    const all = ["Start it", "Close it", "Open the thread", "Stop it", "Try it", "Reopen"];
    expect(all.filter((name) => button(name).elements().length > 0)).toEqual(
      all.filter((name) => name in shown),
    );
    for (const [name, action] of Object.entries(shown)) {
      await button(name).click();
      expect(actions[action as "start"]).toHaveBeenCalledExactlyOnceWith();
    }
  });

  it("says Started by itself only for a fault that came back, and names both events", async () => {
    const actions = makeActions();
    await using screen = await mount(ticket(picked, actions));
    expect(text("Started by itself").elements()).toHaveLength(0);
    await button("Fix question count").click();
    expect(actions.openThread).toHaveBeenCalledExactlyOnceWith();

    await screen.rerender(ticket(brokeAgain, actions));
    await expect.element(text("Started by itself")).toBeVisible();

    await screen.rerender(
      ticket(
        makeNote({
          history: [
            { at: "2026-12-23T12:00:00.000Z", event: "broke-again" },
            { at: "2026-12-24T12:00:00.000Z", event: "stopped" },
          ],
        }),
        actions,
      ),
    );
    await expect.element(text("Started by itself")).toBeVisible();
    await expect.element(text("Stopped")).toBeVisible();
    expect(button("Stop it").elements()).toHaveLength(0);
  });

  it("says the fix didn't hold twice beside Start it, only while that report waits", async () => {
    const actions = makeActions();
    const line = text("The fix didn't hold twice");
    const waiting = makeNote({ repeatOf: { key: "fixed", state: "held-twice" } });
    await using screen = await mount(ticket(waiting, actions));
    await expect.element(line).toBeVisible();
    await expect.element(button("Start it")).toBeVisible();

    await screen.rerender(ticket({ ...waiting, status: "picked-up" }, actions));
    expect(line.elements()).toHaveLength(0);
    await screen.rerender(
      ticket(makeNote({ repeatOf: { key: "fixed", state: "checking" } }), actions),
    );
    expect(line.elements()).toHaveLength(0);
  });

  it("keeps what only opens something when he may not change notes", async () => {
    const readOnly = { readOnly: true };
    await using screen = await mount(ticket(makeNote({ ask }), makeActions(), readOnly));
    await expect.element(button("Deep study")).toBeVisible();
    for (const name of ["Start it", "Close it", "Remind me", "Home screen"]) {
      expect(button(name).elements()).toHaveLength(0);
    }

    await screen.rerender(ticket(brokeAgain, makeActions(), readOnly));
    await expect.element(button("Open the thread")).toBeVisible();
    expect(button("Stop it").elements()).toHaveLength(0);
  });

  it("shows a way out beside the failure", async () => {
    await using _screen = await mount(
      ticket(makeNote(), makeActions(), {
        error: "No project was found for this note.",
        errorAction: <button type="button">Choose a project</button>,
      }),
    );
    const alert = page.getByRole("alert");
    await expect.element(alert.getByText("No project was found for this note.")).toBeVisible();
    await expect.element(alert.getByRole("button", { name: "Choose a project" })).toBeVisible();
  });

  it("ticks the Done when lines only for a closed note with something built", async () => {
    const actions = makeActions();
    const built = { url: "https://example.test/97", label: "#97" };
    await using screen = await mount(ticket(makeNote({ status: "closed" }), actions));
    expect(text("Done").elements()).toHaveLength(0);
    await screen.rerender(ticket(makeNote({ built }), actions));
    expect(text("Done").elements()).toHaveLength(0);
    await screen.rerender(ticket(makeNote({ status: "closed", built }), actions));
    expect(text("Done").elements()).toHaveLength(2);
    await expect.element(text("#97")).toBeVisible();
  });

  it("shows a skeleton while filling and ends in the agent part or in none", async () => {
    const actions = makeActions();
    const filling = makeNote({ filling: true, writeUp: null });
    await using screen = await mount(ticket(filling, actions));
    const skeleton = page.getByRole("status", { name: "Filling in" });
    await expect.element(skeleton).toBeVisible();
    await expect.element(text("one more thing it should just open")).toBeVisible();
    expect(button("Start it").elements()).toHaveLength(0);

    await screen.rerender(ticket(makeNote(), actions));
    await expect.element(text("What you want")).toBeVisible();
    expect(skeleton.elements()).toHaveLength(0);

    await screen.rerender(ticket(filling, actions));
    await screen.rerender(ticket(makeNote({ writeUp: null }), actions));
    expect(skeleton.elements()).toHaveLength(0);
    expect(screen.container.querySelector("[data-note-agent]")).toBeNull();
    for (const name of ["Open", "Opened"]) await expect.element(text(name)).toBeVisible();
    await expect.element(text("one more thing it should just open")).toBeVisible();
    await expect.element(button("Start it")).toBeEnabled();
  });

  it("calls answer once, highlights the changed line for about a second and focuses it", async () => {
    const actions = makeActions();
    await using screen = await mount(ticket(makeNote({ ask }), actions));
    await expect.element(button("Browser link")).toBeVisible();
    using _timers = fakeTimers();
    await clickWithFakeTimers(button("Browser link"));
    expect(actions.answer).toHaveBeenCalledExactlyOnceWith({
      question: "How do you want to open it?",
      answer: "Browser link",
    });
    const note = makeNote();
    await screen.rerender(
      ticket({ ...note, writeUp: { ...note.writeUp!, want: "You open a link." } }, actions),
    );
    const line = text("You open a link.");
    await expect.element(line).toHaveAttribute("data-lit");
    await expect.element(line).toHaveFocus();
    await act(() => vi.advanceTimersByTime(800));
    expect(line.element().hasAttribute("data-lit")).toBe(true);
    await act(() => vi.advanceTimersByTime(400));
    expect(line.element().hasAttribute("data-lit")).toBe(false);
  });

  it("does not highlight the changed line under reduced motion", async () => {
    const real = window.matchMedia.bind(window);
    const spy = vi.spyOn(window, "matchMedia").mockImplementation((query) => {
      const list = real(query);
      return query === "(prefers-reduced-motion: reduce)"
        ? ({
            matches: true,
            media: query,
            addEventListener: () => {},
            removeEventListener: () => {},
          } as unknown as MediaQueryList)
        : list;
    });
    try {
      const actions = makeActions();
      await using screen = await mount(ticket(makeNote({ ask }), actions));
      await button("Browser link").click();
      const note = makeNote();
      await screen.rerender(
        ticket({ ...note, writeUp: { ...note.writeUp!, want: "You open a link." } }, actions),
      );
      await expect.element(text("You open a link.")).toHaveFocus();
      await expect.element(text("You open a link.")).not.toHaveAttribute("data-lit");
    } finally {
      spy.mockRestore();
    }
  });

  it("disables only the pressed button, then shows the failure beside the buttons", async () => {
    const actions = makeActions();
    await using screen = await mount(ticket(brokeAgain, actions));
    await button("Stop it").click();
    await screen.rerender(ticket(brokeAgain, actions, { pending: "stop" }));
    await expect.element(button("Stop it")).toBeDisabled();
    await expect.element(button("Open the thread")).toBeEnabled();

    await screen.rerender(ticket(brokeAgain, actions, { error: "Could not stop the thread." }));
    await expect.element(page.getByRole("alert")).toHaveTextContent("Could not stop the thread.");
    await expect.element(button("Stop it")).toBeEnabled();
    await expect.element(text("Picked up")).toBeVisible();
    const footer = screen.container.querySelector("footer")!;
    expect(footer.contains(page.getByRole("alert").element())).toBe(true);
  });

  it("disables only the pressed answer", async () => {
    const actions = makeActions();
    await using screen = await mount(ticket(makeNote({ ask }), actions));
    await button("Home screen").click();
    await screen.rerender(ticket(makeNote({ ask }), actions, { pending: "answer" }));
    await expect.element(button("Home screen")).toBeDisabled();
    for (const name of ["Browser link", "Start it", "Close it"]) {
      await expect.element(button(name)).toBeEnabled();
    }
    await screen.rerender(ticket(makeNote({ ask }), actions, { error: "Question replaced." }));
    await expect.element(button("Home screen")).toBeEnabled();
  });

  it("enables the button again after a dropped connection and follows the stored status", async () => {
    const actions = makeActions();
    await using screen = await mount(ticket(makeNote(), actions));
    await button("Start it").click();
    await screen.rerender(ticket(makeNote(), actions, { pending: "start" }));
    await expect.element(button("Start it")).toBeDisabled();
    await screen.rerender(ticket(makeNote(), actions));
    await expect.element(button("Start it")).toBeEnabled();
    await screen.rerender(ticket(picked, actions));
    await expect.element(text("Picked up")).toBeVisible();
    await expect.element(button("Open the thread")).toBeEnabled();
  });

  it("replaces the status buttons with a given footer and still shows the failure", async () => {
    await using _screen = await mount(
      ticket(makeNote(), makeActions(), { footer: <p>Five footer</p>, error: "No luck." }),
    );
    await expect.element(text("Five footer")).toBeVisible();
    await expect.element(page.getByRole("alert")).toHaveTextContent("No luck.");
    expect(button("Start it").elements()).toHaveLength(0);
  });

  const afterChoices = ["a", "b", "c", "d"].map((key) => ({ key, title: `Job ${key}` }));
  const items = () =>
    page
      .getByRole("menuitem")
      .elements()
      .map((item) => item.textContent);

  it.each([
    ["Monday", { comesBack: { type: "date", day: "2026-12-28" }, someday: false }],
    ["After Job b", { comesBack: { type: "note", key: "b", title: "Job b" }, someday: false }],
    ["Someday", { comesBack: null, someday: true }],
  ])("sets when a note comes back from %s", async (name, value) => {
    using _today = onChristmasDay();
    const actions = makeActions();
    await using _screen = await mount(ticket(makeNote(), actions, { afterChoices }));
    await button("Remind me").click();
    await expect.element(page.getByRole("menu")).toBeVisible();
    expect(items()).toEqual([
      "Monday",
      "Pick a date",
      "After Job a",
      "After Job b",
      "After Job c",
      "Someday",
    ]);
    await page.getByRole("menuitem", { name, exact: true }).click();
    expect(actions.setComesBack).toHaveBeenCalledExactlyOnceWith(value);
  });

  it.each([
    {
      name: "a reminder",
      note: makeNote({ comesBack: { type: "date", day: "2027-01-12" } }),
      trigger: "Comes back: Tue, Jan 12",
      last: "No reminder",
    },
    {
      name: "an event",
      note: makeNote({ comesBack: { type: "event", text: "Sam replies" } }),
      trigger: "Comes back: After Sam replies",
      last: "No reminder",
    },
    {
      name: "Someday",
      note: makeNote({ someday: true }),
      trigger: "Remind me",
      last: "Back to Open",
    },
  ])("clears $name from the last menu entry", async ({ note, trigger, last }) => {
    const actions = makeActions();
    await using _screen = await mount(ticket(note, actions));
    await button(trigger).click();
    await expect.element(page.getByRole("menu")).toBeVisible();
    expect(items().at(-1)).toBe(last);
    await page.getByRole("menuitem", { name: last }).click();
    expect(actions.setComesBack).toHaveBeenCalledExactlyOnceWith({
      comesBack: null,
      someday: false,
    });
  });

  it("works from the keyboard and returns focus to its button", async () => {
    using _today = onChristmasDay();
    const actions = makeActions();
    await using _screen = await mount(ticket(makeNote(), actions));
    const trigger = button("Remind me");
    (trigger.element() as HTMLElement).focus();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("menuitem", { name: "Monday" })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(page.getByRole("menuitem", { name: "Pick a date" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(trigger).toHaveFocus();
    expect(actions.setComesBack).not.toHaveBeenCalled();
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("menuitem", { name: "Monday" })).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(actions.setComesBack).toHaveBeenCalledExactlyOnceWith({
      comesBack: { type: "date", day: "2026-12-28" },
      someday: false,
    });
    await expect.element(trigger).toHaveFocus();
  });

  it("picks a date from the calendar, from tomorrow on", async () => {
    using _today = onChristmasDay();
    const actions = makeActions();
    await using _screen = await mount(ticket(makeNote(), actions));
    await button("Remind me").click();
    await page.getByRole("menuitem", { name: "Pick a date" }).click();
    await expect.element(page.getByRole("grid")).toBeVisible();
    await expect.element(page.getByRole("button", { name: /December 25/ })).toBeDisabled();
    await page.getByRole("button", { name: /December 30/ }).click();
    expect(actions.setComesBack).toHaveBeenCalledExactlyOnceWith({
      comesBack: { type: "date", day: "2026-12-30" },
      someday: false,
    });
  });
});
