import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  NoteError,
  type NoteMatch,
  type NotesSearchInput,
  type NotesSearchResult,
} from "@t3tools/contracts/note";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { OrchestrationThreadSearchMatch } from "@t3tools/contracts/threadSearch";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import {
  addSecondEnvironment,
  answerRpc,
  ENVIRONMENT_ID,
  fakeDriver,
  installFakeDriver,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
} from "../../test/fakeEnvironment";
import { act } from "../../test/render";

await installFakeDriver();
const { finishTestAfter, openApp } = await import("../../test/openApp");
const { appAtomRegistry } = await import("~/rpc/atomRegistry");
const { openCommandPalette } = await import("~/commandPaletteBus");
const { readEnvironment } = await import("~/state/environments");

const LAPTOP_ID = EnvironmentId.make("environment-laptop");

/** A linked note on a thread is what makes the fake environment say it takes notes. */
const linkedNote = {
  tracker: "notes",
  host: "notes",
  scope: "notes",
  key: "linked",
  projectId: PROJECT_ID,
  displayKey: "linked",
  title: "Linked",
  url: "https://notes.invalid/linked",
  source: "manual",
  linkedAt: "2026-12-01T00:00:00.000Z",
} as never;

/** `addSecondEnvironment` has no option for a server that takes notes. */
function laptopTakesNotes() {
  const { connect } = fakeDriver;
  const takingNotes = (config: ServerConfig): ServerConfig => ({
    ...config,
    environment: {
      ...config.environment,
      capabilities: { ...config.environment.capabilities, issues: true },
    },
  });
  return vi.spyOn(fakeDriver, "connect").mockImplementation((entry) =>
    connect(entry).pipe(
      Effect.map(({ session, ...lease }) => ({
        ...lease,
        session:
          entry.target.environmentId !== LAPTOP_ID
            ? session
            : {
                ...session,
                initialConfig: session.initialConfig.pipe(Effect.map(takingNotes)),
                subscribeServerConfig: () =>
                  session
                    .subscribeServerConfig()
                    .pipe(
                      Stream.map((event) =>
                        event.type === "snapshot"
                          ? { ...event, config: takingNotes(event.config) }
                          : event,
                      ),
                    ),
              },
      })),
    ),
  );
}

type Server = "local" | "laptop";

/** The whole app with its palette open, and a note search that answers when the test says. */
async function openPalette(
  options: {
    readonly thread?: string;
    readonly laptop?: "takes notes" | "too old";
    readonly openFirst?: boolean;
    readonly holdMessages?: boolean;
  } = {},
) {
  await using stack = new AsyncDisposableStack();
  finishTestAfter(stack);
  appAtomRegistry.reset();
  stack.defer(() => appAtomRegistry.reset());

  const asked: string[] = [];
  const replies = new Map<string, Deferred.Deferred<NotesSearchResult, NoteError>>();
  const search = (server: Server) => (input: NotesSearchInput) => {
    const id = `${server}:${input.query}`;
    const reply = Deferred.makeUnsafe<NotesSearchResult, NoteError>();
    replies.set(id, reply);
    asked.push(id);
    return Deferred.await(reply);
  };

  const messages = Deferred.makeUnsafe<{ matches: Array<OrchestrationThreadSearchMatch> }>();
  const title = options.thread ?? "Fix question count";
  stack.use(
    installFakeEnvironment([
      { ...threadWithHistory("thread-work", 1), title, issues: [linkedNote] },
    ]),
  );
  stack.use(answerRpc(WS_METHODS.notesSearch, search("local")));
  stack.use(
    answerRpc(ORCHESTRATION_V2_WS_METHODS.searchThreads, () =>
      options.holdMessages ? Deferred.await(messages) : Effect.succeed({ matches: [] }),
    ),
  );
  if (options.laptop === "takes notes") stack.use(laptopTakesNotes());
  const laptop =
    options.laptop === undefined
      ? undefined
      : stack.use(
          await addSecondEnvironment(
            [{ ...threadWithHistory("thread-laptop", 1), title: "Laptop work" }],
            {
              environmentId: LAPTOP_ID,
              label: "laptop",
              answers: {
                [WS_METHODS.notesSearch]: search("laptop"),
                [ORCHESTRATION_V2_WS_METHODS.searchThreads]: () => Effect.succeed({ matches: [] }),
              },
            },
          ),
        );

  const screen = stack.use(await openApp("/"));
  await expect.element(page.getByText(title).first()).toBeInTheDocument();
  if (laptop) await expect.element(page.getByText("Laptop work").first()).toBeInTheDocument();
  if (options.openFirst !== false) await act(() => openCommandPalette({}));
  const owned = stack.move();

  const reply = (server: Server, query: string) => {
    const pending = replies.get(`${server}:${query}`);
    if (!pending) throw new Error(`${server} was never asked for ${query}`);
    return pending;
  };
  return {
    asked,
    router: screen.router,
    dropLaptop: () => laptop!.drop(),
    answerMessages: (matches: Array<OrchestrationThreadSearchMatch>) =>
      act(() => {
        Deferred.doneUnsafe(messages, Effect.succeed({ matches }));
      }),
    answer: (server: Server, query: string, matches: ReadonlyArray<NoteMatch>) =>
      act(() => {
        Deferred.doneUnsafe(reply(server, query), Effect.succeed({ matches }));
      }),
    fail: (server: Server, query: string) =>
      act(() => {
        const refusal = new NoteError({ reason: "failed", detail: "no" });
        Deferred.doneUnsafe(reply(server, query), Effect.fail(refusal));
      }),
    /** Types the words and waits until those servers have been asked. */
    search: async (words: string, servers: ReadonlyArray<Server> = ["local"]) => {
      await userEvent.fill(input(), words);
      await vi.waitFor(() => {
        for (const server of servers) expect(asked).toContain(`${server}:${words}`);
      });
    },
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

const match = (key: string, overrides: Partial<NoteMatch> = {}): NoteMatch => ({
  key,
  title: `Note ${key}`,
  status: "open",
  someday: false,
  snippet: null,
  quality: 1,
  created: "2026-12-01T00:00:00.000Z",
  ...overrides,
});

const palette = () => page.getByRole("dialog");
const input = () => palette().getByRole("combobox");
const option = (name: RegExp) => palette().getByRole("option", { name });
const heading = () => palette().getByText("Notes", { exact: true });
const retry = () => option(/Try again/);

const rowNames = () =>
  option(/^Note /)
    .elements()
    .map((element) => /Note [a-z0-9-]+/.exec(element.textContent ?? "")?.[0]);

describe("notes in Search", () => {
  it("shows Open, Someday and Closed notes, each with its status and mark", async () => {
    await using app = await openPalette();
    await app.search("zebra");
    await app.answer("local", "zebra", [
      match("a"),
      match("b", { someday: true }),
      match("c", { status: "closed" }),
      match("d", { status: "picked-up" }),
    ]);

    await expect.element(heading()).toBeVisible();
    for (const [key, status, mark] of [
      ["a", "Open", "open"],
      ["b", "Someday", "open"],
      ["c", "Closed", "closed"],
      ["d", "Picked up", "picked-up"],
    ]) {
      const row = option(new RegExp(`^Note ${key}`));
      await expect.element(row.getByText(status!, { exact: true })).toBeVisible();
      expect(
        row.element().querySelector("[data-note-status]")?.getAttribute("data-note-status"),
      ).toBe(mark);
    }
  });

  it("shows the words that matched when they are only in the text", async () => {
    await using app = await openPalette();
    await app.search("zebra");
    await app.answer("local", "zebra", [
      match("a", { title: "Stripes", snippet: "…the zebra crossing flickers" }),
    ]);

    const row = option(/Stripes/);
    await expect.element(row).toMatchTextContent("…the zebra crossing flickers");
    expect(row.element().querySelector("mark")?.textContent).toBe("zebra");
  });

  it.each([
    { how: "press", choose: () => option(/Laptop copy/).click() },
    {
      how: "Enter",
      choose: async () => {
        // The first press takes hold of the top row, the second moves below it.
        await userEvent.keyboard("{ArrowDown}");
        await userEvent.keyboard("{ArrowDown}");
        await expect.element(option(/Laptop copy/)).toHaveAttribute("data-active");
        await userEvent.keyboard("{Enter}");
      },
    },
  ])("opens the ticket of the chosen server's note by $how", async ({ choose }) => {
    await using app = await openPalette({ laptop: "takes notes" });
    await app.search("zebra", ["local", "laptop"]);
    await app.answer("local", "zebra", [match("c", { title: "Desk copy", quality: 2 })]);
    await app.answer("laptop", "zebra", [match("c", { title: "Laptop copy", status: "closed" })]);
    await expect.element(option(/Desk copy/)).toBeVisible();
    await expect.element(option(/Laptop copy/)).toBeVisible();

    await choose();

    await vi.waitFor(() => expect(app.router.state.location.pathname).toBe("/notes"));
    expect(app.router.state.location.search).toEqual({ environmentId: LAPTOP_ID, key: "c" });
    await expect.element(palette()).not.toBeInTheDocument();
  });

  it("asks from the second letter on, and only in a plain search", async () => {
    await using app = await openPalette();
    for (const words of ["z", ">zebra", ""]) await userEvent.fill(input(), words);
    await app.search("ze");
    expect(new Set(app.asked)).toEqual(new Set(["local:ze"]));
  });

  it("asks nothing inside a submenu", async () => {
    await using app = await openPalette({ openFirst: false });
    await act(() => openCommandPalette({ open: "new-thread-in" }));
    await userEvent.fill(input(), "zebra");
    // Back at the root, the same box asks; nothing was asked from the submenu.
    await userEvent.fill(input(), "");
    await userEvent.keyboard("{Backspace}");
    await app.search("walrus");
    expect(new Set(app.asked)).toEqual(new Set(["local:walrus"]));
  });

  it("keeps threads and commands while notes load, then adds the note rows", async () => {
    await using app = await openPalette({ thread: "settings thread" });
    await app.search("settings");

    await expect.element(option(/settings thread/)).toBeVisible();
    await expect.element(option(/Open settings/i).first()).toBeVisible();
    await expect.element(heading()).not.toBeInTheDocument();

    await app.answer("local", "settings", [match("a")]);
    await expect.element(option(/^Note a/)).toBeVisible();
    await expect.element(option(/settings thread/)).toBeVisible();
  });

  it("keeps the waiting line while only notes are searched, and shows no group for none", async () => {
    await using app = await openPalette();
    await app.search("qqzz");
    await expect.element(palette().getByText("Searching thread messages…")).toBeVisible();

    await app.answer("local", "qqzz", []);

    await expect
      .element(palette().getByText("No matching commands, projects, or threads."))
      .toBeVisible();
    await expect.element(heading()).not.toBeInTheDocument();
  });

  it("offers Try again when every server fails, and it asks again with the palette open", async () => {
    await using app = await openPalette({ thread: "zebra thread", laptop: "takes notes" });
    await app.search("zebra", ["local", "laptop"]);
    await app.fail("local", "zebra");
    // One server still to answer: not yet a failure.
    await expect.element(retry()).not.toBeInTheDocument();
    await app.fail("laptop", "zebra");

    await expect.element(retry()).toBeVisible();
    await expect.element(heading()).toBeVisible();
    await expect.element(option(/zebra thread/)).toBeVisible();

    app.asked.length = 0;
    await retry().click();

    await vi.waitFor(() =>
      expect(new Set(app.asked)).toEqual(new Set(["local:zebra", "laptop:zebra"])),
    );
    await expect.element(input()).toHaveValue("zebra");
    await app.answer("local", "zebra", [match("a")]);
    await expect.element(option(/^Note a/)).toBeVisible();
    await expect.element(retry()).not.toBeInTheDocument();
  });

  it.each([
    { state: "fails", laptop: "takes notes", asked: ["local", "laptop"] },
    { state: "is still answering", laptop: "takes notes", asked: ["local", "laptop"] },
    { state: "is not connected", laptop: "takes notes", asked: ["local"] },
    { state: "is too old to search notes", laptop: "too old", asked: ["local"] },
  ] as const)("shows the notes of the others when one server $state", async (row) => {
    await using app = await openPalette({ laptop: row.laptop });
    if (row.state === "is not connected") {
      await act(() => app.dropLaptop());
      await vi.waitFor(() =>
        expect(readEnvironment(LAPTOP_ID)?.connection.phase).not.toBe("connected"),
      );
    }
    await app.search("zebra", row.asked);
    if (row.state === "fails") await app.fail("laptop", "zebra");
    await app.answer("local", "zebra", [match("a")]);

    await expect.element(option(/^Note a/)).toBeVisible();
    await expect.element(retry()).not.toBeInTheDocument();
    expect(new Set(app.asked)).toEqual(new Set(row.asked.map((server) => `${server}:zebra`)));
  });

  it("shows no Try again and no group when one server fails and the other has no notes", async () => {
    await using app = await openPalette({ laptop: "takes notes" });
    await app.search("qqzz", ["local", "laptop"]);
    await app.answer("local", "qqzz", []);
    await app.fail("laptop", "qqzz");

    await expect
      .element(palette().getByText("No matching commands, projects, or threads."))
      .toBeVisible();
    await expect.element(retry()).not.toBeInTheDocument();
    await expect.element(heading()).not.toBeInTheDocument();
  });

  it("never shows an answer for words that have since changed", async () => {
    await using app = await openPalette();
    await app.search("zebra");
    await app.search("walrus");
    await app.answer("local", "walrus", [match("new")]);
    await app.answer("local", "zebra", [match("old")]);

    await expect.element(option(/^Note new/)).toBeVisible();
    await expect.element(option(/^Note old/)).not.toBeInTheDocument();
  });

  it.each([
    { change: "unrelated words", words: "walrus" },
    { change: "one letter, too short to search", words: "z" },
  ])("drops the answered rows on a change to $change", async ({ words }) => {
    await using app = await openPalette();
    await app.search("zebra");
    await app.answer("local", "zebra", [match("a")]);
    await expect.element(option(/^Note a/)).toBeVisible();

    await userEvent.fill(input(), words);

    await expect.element(option(/^Note a/)).not.toBeInTheDocument();
  });

  it("keeps the row moved to in place when better notes arrive", async () => {
    await using app = await openPalette({ laptop: "takes notes" });
    await app.search("zebra", ["local", "laptop"]);
    await app.answer("local", "zebra", [match("a"), match("b")]);
    await expect.element(option(/^Note a/)).toBeVisible();
    // The first press after typing takes hold of the top row.
    await userEvent.keyboard("{ArrowDown}");
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(option(/^Note b ?Open/)).toHaveAttribute("data-active");

    await app.answer("laptop", "zebra", [match("best", { quality: 9 })]);

    await expect.element(option(/^Note best/)).toBeVisible();
    expect(rowNames()).toEqual(["Note a", "Note b", "Note best"]);
    await expect.element(option(/^Note b ?Open/)).toHaveAttribute("data-active");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(app.router.state.location.search).toEqual({
        environmentId: ENVIRONMENT_ID,
        key: "b",
      }),
    );
  });

  it("keeps the row moved to when message matches arrive after the notes", async () => {
    await using app = await openPalette({ holdMessages: true });
    await app.search("zebra");
    await app.answer(
      "local",
      "zebra",
      Array.from({ length: 8 }, (_, index) => match(`n${index}`)),
    );
    await expect.element(option(/^Note n0/)).toBeVisible();
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(option(/^Note n7/)).toHaveAttribute("data-active");

    await app.answerMessages([
      {
        threadId: ThreadId.make("thread-work"),
        projectId: PROJECT_ID,
        source: "user",
        snippet: "the zebra crossing",
        messageCreatedAt: "2026-12-01T00:00:00.000Z",
      },
    ]);

    await expect.element(option(/Fix question count/)).toBeVisible();
    await expect.element(option(/^Note n7/)).toHaveAttribute("data-active");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(app.router.state.location.search).toEqual({
        environmentId: ENVIRONMENT_ID,
        key: "n7",
      }),
    );
  });

  it.each([
    { beside: "nothing", thread: "Fix question count", shown: 20 },
    { beside: "a matching thread", thread: "zebra thread", shown: 5 },
  ])(
    "lets a better note from a slower server in among $shown rows beside $beside",
    async ({ thread, shown }) => {
      await using app = await openPalette({ thread, laptop: "takes notes" });
      await app.search("zebra", ["local", "laptop"]);
      await app.answer(
        "local",
        "zebra",
        Array.from({ length: 20 }, (_, index) => match(`weak${index}`)),
      );
      await expect.element(option(/^Note weak0 ?Open/)).toBeVisible();

      await app.answer("laptop", "zebra", [match("best", { quality: 9 })]);

      await expect.element(option(/^Note best/)).toBeVisible();
      expect(rowNames().slice(0, 2)).toEqual(["Note best", "Note weak0"]);
      if (shown === 5) expect(rowNames()).toHaveLength(shown);
    },
  );

  it("stays on a row below the notes each time more notes arrive", async () => {
    await using app = await openPalette({ thread: "theme work", laptop: "takes notes" });
    await app.search("theme", ["local", "laptop"]);
    await expect.element(option(/theme work/)).toBeVisible();
    await userEvent.keyboard("{ArrowUp}");
    const rows = () => palette().getByRole("option").elements();
    const active = () => rows().filter((row) => row.hasAttribute("data-active"));
    await vi.waitFor(() => expect(active()).toEqual([rows().at(-1)]));
    const held = active()[0]!.textContent;
    // Screen readers and the next press follow the list's own position, not only the paint.
    const holdsRow = () =>
      vi.waitFor(() => {
        expect(active().map((row) => row.textContent)).toEqual([held]);
        expect(input().element().getAttribute("aria-activedescendant")).toBe(active()[0]!.id);
      });

    await app.answer("local", "theme", [match("a")]);
    await vi.waitFor(() => expect(rowNames()).toEqual(["Note a"]));
    await holdsRow();
    await app.answer("laptop", "theme", [match("b"), match("c")]);
    await vi.waitFor(() => expect(rowNames()).toEqual(["Note a", "Note b", "Note c"]));
    await holdsRow();

    const above = rows()[rows().findIndex((row) => row.textContent === held) - 1]!.textContent;
    await userEvent.keyboard("{ArrowUp}");
    await vi.waitFor(() => expect(active().map((row) => row.textContent)).toEqual([above]));
  });

  it("shows 20 notes of all servers, best first", async () => {
    await using app = await openPalette({ laptop: "takes notes" });
    await app.search("zebra", ["local", "laptop"]);
    const some = (prefix: string, quality: number) =>
      Array.from({ length: 15 }, (_, index) => match(`${prefix}${index}`, { quality }));
    await app.answer("local", "zebra", some("low", 1));
    await expect.element(option(/^Note low0 ?Open/)).toBeVisible();
    await app.answer("laptop", "zebra", some("high", 2));
    await app.search("walrus", ["local", "laptop"]);
    await app.answer("local", "walrus", []);
    await app.answer("laptop", "walrus", []);
    await expect.element(option(/^Note /)).not.toBeInTheDocument();
    // Both answers are on hand now, so nothing shown holds its place.
    await userEvent.fill(input(), "zebra");

    // The list is virtualized, so the last row is reached by keyboard.
    await expect.element(option(/^Note high0 ?Open/)).toBeVisible();
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(option(/^Note low4 ?Open/)).toHaveAttribute("data-highlighted");
    await expect.element(option(/^Note low5 ?Open/)).not.toBeInTheDocument();
  });
});
