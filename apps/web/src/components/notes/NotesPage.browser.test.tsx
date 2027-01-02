import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  NoteError,
  type Note,
  type NoteAddInput,
  type NoteChanged,
  type NoteEditInput,
  type NoteComesBackInput,
  type NoteKeyInput,
  type NoteRow,
  type NoteSetStatusInput,
  type NotesListInput,
  type NotesSearchInput,
  type NoteStartInput,
  type NoteUndoInput,
} from "@t3tools/contracts/note";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { isByAuthor, noteTab } from "@t3tools/shared/noteList";
import { messageMatcher } from "@t3tools/shared/paletteSearch";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { createBrowserHistory } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { makeComposerMentionDragHandlers } from "~/components/chat/composerMentionDrag";

import {
  addSecondEnvironment,
  answerRpc,
  dropConnection,
  ENVIRONMENT_ID,
  fakeDriver,
  installFakeDriver,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
} from "../../../test/fakeEnvironment";
import { act, clickWithFakeTimers, fakeTimers, render } from "../../../test/render";
import { takeUploads } from "../../../test/takeUploads";

await installFakeDriver();
const { finishTestAfter, openApp } = await import("../../../test/openApp");
const { AppRoot } = await import("~/AppRoot");
const { getRouter } = await import("~/router");
const { __setClientSettingsForTests } = await import("~/hooks/useSettings");
const { appAtomRegistry } = await import("~/rpc/atomRegistry");
const { readProjects } = await import("~/state/entities");
const { environmentPresentations } = await import("~/state/presentation");
const { linkNoteToThread } = await import("~/state/notes");
const { EMPTY_NOTE_DRAFT, mergeNotes, noteDraftAtom, noteId } = await import("./useNotes");
const { notesSearchFromUrl } = await import("./notesSearch.logic");
const { openCommandPalette } = await import("~/commandPaletteBus");

const WORK = ThreadId.make("thread-work");
const LAPTOP_ID = EnvironmentId.make("environment-laptop");
const NOW = new Date(2026, 11, 25, 12);
const daysAgo = (days: number) => new Date(2026, 11, 25 - days, 9).toISOString();

const sourceIn = (threadTitle: string): Note["source"] => ({
  threadId: ThreadId.make("thread-said"),
  messageId: null,
  threadTitle,
  at: daysAgo(1),
  by: "user",
});

function makeNote(key: string, fields: Partial<Note> = {}): Note {
  return {
    key,
    title: `Title of ${key}`,
    said: `words of ${key}`,
    body: "",
    status: "open",
    someday: false,
    filling: false,
    repository: null,
    attachments: [],
    source: sourceIn("Deep study"),
    also: [],
    writeUp: null,
    ask: null,
    history: [{ at: daysAgo(1), event: "opened" }],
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
    created: daysAgo(1),
    updated: daysAgo(1),
    closedAt: null,
    ...fields,
  };
}

const rowOf = (note: Note): NoteRow => ({
  key: note.key,
  title: note.title,
  status: note.status,
  someday: note.someday,
  filling: note.filling,
  repository: note.repository,
  source: note.source,
  kind: note.writeUp?.kind ?? null,
  comesBack: note.comesBack,
  blocks: note.blocks,
  built: note.built,
  checking: note.repeatOf?.state === "checking",
  picked: note.picked,
  brokeAgain: note.brokeAgain !== null,
  heldTwice: note.repeatOf?.state === "held-twice",
  created: note.created,
  closedAt: note.closedAt,
});

const notFound = (key: string) =>
  Effect.fail(new NoteError({ reason: "not_found", detail: `No note ${key}.` }));

/** A server that keeps notes, answering what the page asks and refusing what it should not ask. */
async function openNotes(
  path: string,
  notes: ReadonlyArray<Note>,
  options: {
    readonly width?: number;
    readonly refuseStatusFor?: string;
    readonly beforeOpen?: () => Promise<Disposable | AsyncDisposable>;
    readonly open?: (
      path: string,
    ) => Promise<AsyncDisposable & Pick<Awaited<ReturnType<typeof openApp>>, "router">>;
  } = {},
) {
  await using stack = new AsyncDisposableStack();
  finishTestAfter(stack);
  vi.setSystemTime(NOW);
  stack.defer(() => void vi.useRealTimers());
  await page.viewport(options.width ?? 1280, 800);
  appAtomRegistry.reset();
  stack.defer(() => {
    appAtomRegistry.set(noteDraftAtom, EMPTY_NOTE_DRAFT);
    appAtomRegistry.reset();
  });

  const held = new Map(notes.map((note) => [note.key, note]));
  const calls = {
    list: [] as NotesListInput[],
    add: [] as NoteAddInput[],
    edit: [] as NoteEditInput[],
    start: [] as NoteStartInput[],
    stop: [] as NoteKeyInput[],
    setStatus: [] as NoteSetStatusInput[],
    setComesBack: [] as NoteComesBackInput[],
    undo: [] as string[],
  };
  const change = (key: string, fields: Partial<Note>) => {
    const note = { ...held.get(key)!, ...fields };
    held.set(key, note);
    return note;
  };
  const undos = new Map<string, { readonly before: Note; readonly after: Note }>();
  const move = (before: Note, fields: Partial<Note>): NoteChanged => {
    const after = change(before.key, fields);
    const undo = `undo-${undos.size}`;
    undos.set(undo, { before, after });
    return { ...after, undo };
  };
  const onKey = (key: string, answer: (note: Note) => Note) => {
    const note = held.get(key);
    return note === undefined ? notFound(key) : Effect.succeed(answer(note));
  };

  // The switch the fake environment reads to say it takes notes.
  const linked = {
    tracker: "notes" as never,
    host: "notes",
    scope: "notes",
    key: "linked",
    projectId: PROJECT_ID,
    displayKey: "linked",
    title: "Linked",
    url: "https://notes.invalid/linked",
    source: "manual" as const,
    linkedAt: daysAgo(3),
  };
  stack.use(
    installFakeEnvironment(
      [{ ...threadWithHistory(WORK, 1), title: "Fix question count", issues: [linked as never] }],
      { acceptCommands: true, capabilities: { noteEditing: true } },
    ),
  );
  const answers: Record<string, (input: never) => unknown> = {
    [WS_METHODS.notesList]: (input: NotesListInput) => {
      calls.list.push(input);
      if (input.today !== "2026-12-25") return Effect.die(`today was ${input.today}`);
      const all = [...held.values()].filter((note) => note.joined === null);
      const inTab = all.filter((note) => noteTab(note) === input.tab).map(rowOf);
      const inRepository = inTab.filter(
        (row) => input.repository === undefined || row.repository === input.repository,
      );
      const agents = inRepository.filter((row) => row.source?.by === "agent").length;
      return Effect.succeed({
        rows: input.metadataOnly ? [] : inRepository.filter((row) => isByAuthor(row, input.by)),
        order: input.order,
        counts: { yours: inRepository.length - agents, agents },
        repositories: [...new Set(inTab.flatMap((row) => row.repository ?? []))],
        nextCursor: null,
        pickedUp: all
          .filter((note) => note.status === "picked-up")
          .map(({ key, title }) => ({ key, title })),
      });
    },
    [WS_METHODS.notesGet]: ({ key }: NoteKeyInput) => onKey(key, (note) => note),
    [WS_METHODS.notesSearch]: ({ query, page }: NotesSearchInput) =>
      Effect.succeed({
        matches: [...held.values()]
          .filter(
            (note) =>
              note.joined === null &&
              (page?.repository === undefined || note.repository === page.repository) &&
              messageMatcher(query)([note.title, note.said, note.repository].join("\n")) !== null,
          )
          .map((note) => ({
            row: rowOf(note),
            key: note.key,
            title: note.title,
            status: note.status,
            someday: note.someday,
            created: note.created,
            quality: 1,
            snippet: note.title.includes(query) ? null : note.said,
          })),
        nextOffset: null,
      }),
    [WS_METHODS.notesAdd]: (input: NoteAddInput) => {
      calls.add.push(input);
      const note = makeNote("added", {
        title: input.said,
        said: input.said,
        filling: true,
        source: null,
        created: NOW.toISOString(),
      });
      held.set(note.key, note);
      return Effect.succeed(note);
    },
    [WS_METHODS.notesEdit]: (input: NoteEditInput) => {
      calls.edit.push(input);
      const note = held.get(input.key);
      if (!note || note.joined)
        return Effect.fail(
          new NoteError({ reason: "invalid", detail: "This note joined another." }),
        );
      return Effect.succeed(
        change(input.key, {
          title: input.title ?? note.title,
          said: input.said ?? note.said,
          filling: input.said !== undefined,
          writeUp:
            note.writeUp && input.kind ? { ...note.writeUp, kind: input.kind } : note.writeUp,
        }),
      );
    },
    [WS_METHODS.notesStart]: (input: NoteStartInput) => {
      calls.start.push(input);
      return onKey(input.key, () =>
        change(input.key, { status: "picked-up", picked: { threadId: WORK } }),
      );
    },
    [WS_METHODS.notesStop]: (input: NoteKeyInput) => {
      calls.stop.push(input);
      return onKey(input.key, () =>
        change(input.key, { status: "open", picked: null, brokeAgain: null }),
      );
    },
    [WS_METHODS.notesSetStatus]: (input: NoteSetStatusInput) => {
      calls.setStatus.push(input);
      if (input.key === options.refuseStatusFor) return notFound(input.key);
      return onKey(input.key, (note) => {
        if (note.status === input.status) return { ...note, undo: null };
        const at = NOW.toISOString();
        return move(note, {
          status: input.status,
          closedAt: input.status === "closed" ? at : null,
          built: input.built ?? null,
          picked:
            input.status === "open"
              ? null
              : input.threadId
                ? { threadId: input.threadId }
                : note.picked,
          history: [
            ...note.history,
            { at, event: input.status === "open" ? "reopened" : input.status },
          ],
          updated: at,
        });
      });
    },
    [WS_METHODS.notesSetComesBack]: (input: NoteComesBackInput) => {
      calls.setComesBack.push(input);
      return onKey(input.key, (note) =>
        move(note, { someday: input.someday, comesBack: input.comesBack }),
      );
    },
    [WS_METHODS.notesUndo]: ({ key, undo }: NoteUndoInput) => {
      calls.undo.push(key);
      const made = undos.get(undo);
      return made?.after === held.get(key)
        ? Effect.succeed(change(key, made!.before))
        : Effect.fail(new NoteError({ reason: "invalid", detail: "This note has changed since." }));
    },
  };
  for (const [method, handler] of Object.entries(answers)) stack.use(answerRpc(method, handler));
  if (options.beforeOpen) stack.use(await options.beforeOpen());

  const screen = stack.use(await (options.open ?? openApp)(path));
  const owned = stack.move();
  return {
    router: screen.router,
    calls,
    change,
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

/**
 * `openApp` in the browser's own history, with a page before `path`: the memory history it uses
 * never asks a blocker about Back.
 */
async function openInBrowserHistory(path: string) {
  const original = window.location.href;
  const history = createBrowserHistory();
  history.push("/settings/connections");
  // Without a flush the two pushes collapse into one browser entry.
  history.flush();
  history.push(path);
  history.flush();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(history);
  await router.load();
  const screen = await render(<AppRoot router={router} />, { router: false });
  return {
    router,
    async [Symbol.asyncDispose]() {
      await screen[Symbol.asyncDispose]();
      history.destroy();
      window.history.replaceState(null, "", original);
    },
  };
}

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

const withoutProjects = () =>
  answerRpc(ORCHESTRATION_V2_WS_METHODS.subscribeShell, () =>
    Stream.make(
      {
        kind: "snapshot",
        snapshot: {
          schemaVersion: 1,
          snapshotSequence: 1,
          projects: [],
          threads: [],
          archivedThreads: [],
        },
      },
      { kind: "synchronized" },
    ).pipe(Stream.concat(Stream.never)),
  );

const row = (key: string) =>
  document.querySelector<HTMLElement>(
    `[data-note-row="${noteId({ environmentId: ENVIRONMENT_ID, key })}"]`,
  );
// The moving shine draws the words a second time, hidden from screen readers.
const spokenText = (node: Element) => {
  const copy = node.cloneNode(true) as Element;
  for (const hidden of copy.querySelectorAll("[aria-hidden]")) hidden.remove();
  return copy.textContent;
};
const rowTexts = () =>
  [...document.querySelectorAll("[data-note-row]")].map((node) => [
    spokenText(node.querySelector("[data-note-title]")!).replace(/^From an agent/, ""),
    [...node.querySelectorAll("[data-note-part]")].map(spokenText).join(" · "),
  ]);
const title = (key: string) => page.getByText(`Title of ${key}`, { exact: true });
const ticket = () => page.getByRole("article");
const ticketHeading = (name: string) => ticket().getByRole("heading", { level: 2, name });
const addLine = () => page.getByRole("textbox", { name: "Add a note" });
const moreNotes = () => page.getByRole("button", { name: "More note actions" });
const reviewFive = () => page.getByRole("menuitem", { name: "Review five at a time" });
const noteAddress = (key: string) =>
  `/notes?environmentId=${ENVIRONMENT_ID}&projectId=${PROJECT_ID}&key=${key}`;

/** Stands still until `pass`, which the page's own re-reading of an unfinished note waits for. */
const stillTimers = () => fakeTimers({ now: NOW });
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

async function add(words: string) {
  await addLine().fill(words);
  await userEvent.keyboard("{Enter}");
}

describe("the list", () => {
  it.each([1280, 390])("keeps a row's labels in view and short at %ipx", async (width) => {
    const job = "the release of the installed version on both logins ".repeat(8).trim();
    await using _notes = await openNotes(
      "/notes",
      [
        makeNote("long", {
          title: "A very long title about the notes page ".repeat(12).trim(),
          status: "picked-up",
          picked: { threadId: WORK },
          blocks: job,
        }),
        makeNote("faulty", {
          title: "A very long title about the notes page ".repeat(12).trim(),
          writeUp: { kind: "problem", gist: "", where: "", want: "", done: [] },
          repeatOf: { key: "fixed", state: "held-twice" },
          blocks: job,
        }),
      ],
      { width },
    );

    await expect.element(page.getByRole("heading", { name: "Ready to check" })).toBeVisible();
    const problem = [...row("faulty")!.querySelectorAll<HTMLElement>("[data-note-part]")].find(
      (part) => spokenText(part) === "Problem",
    )!;
    expect(problem.scrollWidth).toBeLessThanOrEqual(problem.clientWidth);
    const parts = [...row("long")!.querySelectorAll<HTMLElement>("[data-note-part]")];
    const blocks = parts.find((part) => spokenText(part) === `Blocks ${job}`)!;
    expect(blocks.getBoundingClientRect().height).toBeLessThan(30);
    expect(blocks.getBoundingClientRect().right).toBeLessThanOrEqual(width);

    await page
      .getByRole("button", { name: /A very long title/ })
      .first()
      .click();
    await expect.element(ticket().getByText(job, { exact: true })).toBeVisible();
  });

  it("puts picked-up notes first and groups the rest by recency or repository", async () => {
    await using _notes = await openNotes("/notes", [
      makeNote("older", { created: daysAgo(5), source: null }),
      makeNote("agent", {
        source: { ...sourceIn("Deep study")!, by: "agent" },
        writeUp: { kind: "idea", gist: "", want: "", where: "", done: [] },
      }),
      makeNote("newest", { created: daysAgo(0) }),
      makeNote("blocking", { created: daysAgo(9), blocks: "Recap 2" }),
      makeNote("working", {
        created: daysAgo(8),
        status: "picked-up",
        picked: { threadId: WORK },
      }),
      makeNote("again", {
        created: daysAgo(7),
        status: "picked-up",
        picked: { threadId: WORK },
        brokeAgain: { key: "report", at: daysAgo(0) },
      }),
      makeNote("twice", {
        created: daysAgo(6),
        repeatOf: { key: "fixed", state: "held-twice" },
      }),
      makeNote("done", { status: "closed", closedAt: daysAgo(1) }),
      makeNote("one-day", { someday: true }),
    ]);

    await expect.element(title("newest")).toBeVisible();
    const yours = ["again", "working", "newest", "older", "twice", "blocking"];
    const listed = () => rowTexts().map(([title]) => title?.slice("Title of ".length));
    expect(listed()).toEqual(yours);
    await expect.element(page.getByRole("heading", { name: "Last 7 days" })).toBeVisible();
    await expect
      .element(page.getByRole("heading", { name: "December", exact: true }))
      .toBeVisible();
    expect(row("blocking")!.textContent).toContain("Blocks Recap 2");
    expect(row("twice")!.textContent).toContain("The fix didn't hold twice");

    await page.getByRole("tab", { name: /^From agents/ }).click();
    await expect.poll(listed).toEqual(["agent"]);
    await expect.element(page.getByRole("button", { name: "No repository 1" })).toBeVisible();

    await moreNotes().click();
    await page.getByRole("menuitemcheckbox", { name: "All open notes" }).click();
    await expect.poll(listed).toEqual([...yours.slice(0, 3), "agent", ...yours.slice(3)]);
    expect(row("agent")!.textContent).toContain("From an agent");

    await moreNotes().click();
    await page.getByRole("menuitemcheckbox", { name: "Group by repository" }).click();
    await expect.element(page.getByRole("heading", { name: /^No repository/ })).toBeVisible();
    await expect
      .element(page.getByRole("heading", { name: "Last 7 days" }))
      .not.toBeInTheDocument();
    await expect.element(page.getByRole("textbox", { name: "Search all notes" })).toBeVisible();
  });

  it("searches across all four lists and marks both titles and excerpts", async () => {
    await using _notes = await openNotes("/notes", [
      makeNote("own", { title: "Widget drawer" }),
      makeNote("agent", {
        said: "The widget keeps moving",
        source: { ...sourceIn("Study")!, by: "agent" },
      }),
      makeNote("later", { title: "Save widget", someday: true }),
      makeNote("done", { title: "Move widget", status: "closed", closedAt: daysAgo(1) }),
      makeNote("other"),
    ]);
    await page.getByRole("textbox", { name: "Search all notes" }).fill("widget");
    const results = page.getByRole("region", { name: "Search results" });
    await expect.element(results.getByRole("heading", { name: "Closed 1" })).toBeVisible();
    expect(
      results
        .getByRole("heading")
        .elements()
        .map((heading) => heading.textContent?.trim()),
    ).toHaveLength(4);
    expect(document.querySelectorAll("[data-note-row] mark")).toHaveLength(4);
    await expect.element(title("other")).not.toBeInTheDocument();
    await results.getByText("Title of agent", { exact: true }).click();
    await expect.element(ticketHeading("Title of agent")).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await expect.element(results.getByText("Title of agent", { exact: true })).toBeVisible();
  });

  it("shows the owner when a searched word finds only that", async () => {
    await using _notes = await openNotes("/notes", [makeNote("own", { repository: "ui/widgets" })]);
    const search = page.getByRole("textbox", { name: "Search all notes" });
    await search.fill('"ui"');
    await vi.waitFor(() => expect(row("own")!.textContent).toContain("ui/widgets"));
    await search.fill("own");
    await vi.waitFor(() => expect(row("own")!.textContent).not.toContain("ui/"));
    await search.fill("ui own");
    await vi.waitFor(() => expect(row("own")!.textContent).toContain("ui/widgets"));
  });

  it("keeps the short repository name when another note was filed without an owner", async () => {
    const closed = { status: "closed" as const, closedAt: daysAgo(1) };
    await using _notes = await openNotes("/notes?tab=closed", [
      makeNote("owned", { ...closed, repository: "ui/widgets" }),
      makeNote("bare", { ...closed, repository: "widgets" }),
      makeNote("north", { ...closed, repository: "north/harbor" }),
      makeNote("south", { ...closed, repository: "south/harbor" }),
    ]);
    await vi.waitFor(() => expect(row("owned")!.textContent).toContain("widgets"));
    expect(row("owned")!.textContent).not.toContain("ui/");
    expect(row("north")!.textContent).toContain("north/harbor");
    expect(row("south")!.textContent).toContain("south/harbor");
  });

  it("selects a closed folder and keeps selections when switching lists on a phone", async () => {
    const agent = { ...sourceIn("Study")!, by: "agent" as const };
    await using _notes = await openNotes(
      "/notes",
      [
        makeNote("own"),
        makeNote("first-agent", { source: agent, repository: "harbor" }),
        makeNote("second-agent", { source: agent, repository: "toolbelt" }),
        makeNote("third-agent", { source: agent, repository: "toolbelt" }),
      ],
      { width: 390 },
    );
    await expect.element(title("own")).toBeVisible();
    await page.getByRole("button", { name: "Select", exact: true }).click();
    await title("own").click();
    await page.getByRole("tab", { name: /^From agents/ }).click();
    const folder = page.getByRole("button", { name: "toolbelt 2" });
    await expect.element(folder).toHaveAttribute("aria-expanded", "false");
    const checkbox = page.getByRole("checkbox", { name: "Select all in toolbelt" });
    await act(() => checkbox.element().focus());
    await userEvent.keyboard(" ");
    await expect.element(checkbox).toBeChecked();
    await expect.element(page.getByText("3 selected")).toBeVisible();
    const copy = page.getByRole("button", { name: "Copy" });
    await expect.element(copy).toBeVisible();
    expect(copy.element().textContent).toBe("Copy");
    const buttons = ["Copy", "Close 3", "To Someday", "Start a chat"].map((name) =>
      page.getByRole("button", { name, exact: true }).element().getBoundingClientRect(),
    );
    expect(new Set(buttons.map(({ top }) => top)).size).toBe(1);
    expect(buttons.every(({ left, right }) => left >= 0 && right <= 390)).toBe(true);
    await folder.click();
    await expect.element(title("second-agent")).toBeVisible();
    expect(row("second-agent")!.getAttribute("aria-pressed")).toBe("true");
    expect(row("third-agent")!.getAttribute("aria-pressed")).toBe("true");
    await page.getByRole("tab", { name: /^Yours/ }).click();
    await expect.element(title("own")).toBeVisible();
    expect(row("own")!.getAttribute("aria-pressed")).toBe("true");
  });

  it("moves between tabs with the arrow keys and orders Closed by when each closed", async () => {
    await using notes = await openNotes("/notes", [
      makeNote("waiting"),
      makeNote("long-ago", { status: "closed", created: daysAgo(1), closedAt: daysAgo(20) }),
      makeNote("built", {
        status: "closed",
        created: daysAgo(30),
        closedAt: daysAgo(1),
        built: { url: "https://github.com/acme/widgets/pull/95", label: "#95" },
      }),
      makeNote("just-now", { status: "closed", created: daysAgo(40), closedAt: daysAgo(0) }),
    ]);
    await expect.element(title("waiting")).toBeVisible();

    await act(() =>
      page
        .getByRole("tab", { name: /^Yours/ })
        .element()
        .focus(),
    );
    await userEvent.keyboard("{End}");
    await expect.element(title("built")).toBeVisible();
    expect(rowTexts()).toEqual([
      ["Title of just-now", "3h"],
      ["Title of built", "#95 · Thu"],
      ["Title of long-ago", "Dec 5"],
    ]);
    expect(notes.router.state.location.search).toMatchObject({ tab: "closed" });

    await userEvent.keyboard("{ArrowLeft}");
    await expect.element(page.getByText("Nothing here", { exact: true })).toBeVisible();
    expect(document.activeElement).toBe(page.getByRole("tab", { name: "Someday" }).element());
    await userEvent.keyboard("{Home}");
    await expect.element(title("waiting")).toBeVisible();
  });

  it("shows placeholder rows while loading", async () => {
    await using _notes = await openNotes("/notes", [makeNote("waiting")], {
      beforeOpen: async () => answerRpc(WS_METHODS.notesList, () => Effect.never),
    });

    await expect.element(page.getByRole("status", { name: "Loading notes" })).toBeVisible();
    await expect.element(page.getByText("Nothing here", { exact: true })).not.toBeInTheDocument();
  });

  it("reads the next page when the end of the list is reached", async () => {
    const cursors: Array<string | undefined> = [];
    const pageOf = (keys: ReadonlyArray<string>, nextCursor: string | null) =>
      Effect.succeed({
        rows: keys.map((key, index) => rowOf(makeNote(key, { created: daysAgo(index) }))),
        nextCursor,
        pickedUp: [],
      });
    await using _notes = await openNotes("/notes", [], {
      beforeOpen: async () =>
        answerRpc(WS_METHODS.notesList, ({ cursor, tab }: NotesListInput) => {
          if (tab !== "open") return pageOf([], null);
          cursors.push(cursor);
          return cursor === undefined ? pageOf(["first"], "after-first") : pageOf(["second"], null);
        }),
    });

    await expect.element(title("second")).toBeInTheDocument();
    await expect.element(title("first")).toBeVisible();
    expect(cursors).toEqual([undefined, "after-first"]);
  });

  it("holds back what sorts after an environment's last loaded note", () => {
    const listing = (environmentId: string, keys: Record<string, number>, hasMore: boolean) => ({
      environmentId: EnvironmentId.make(environmentId),
      rows: Object.entries(keys).map(([key, age]) =>
        rowOf(makeNote(key, { created: daysAgo(age) })),
      ),
      repositories: [],
      hasMore,
    });
    const keys = (hasMore: boolean) =>
      mergeNotes(
        [
          listing("laptop", { today: 0, "two-days": 2 }, hasMore),
          listing("server", { yesterday: 1, "ten-days": 10 }, false),
        ],
        "open",
        "2026-12-25",
      ).map(({ environmentId, row }) => [environmentId, row.key]);

    const loaded = [
      ["laptop", "today"],
      ["server", "yesterday"],
      ["laptop", "two-days"],
    ];
    expect(keys(true)).toEqual(loaded);
    expect(keys(false)).toEqual([...loaded, ["server", "ten-days"]]);
  });

  it("stops waiting for the next page of an environment that is no longer connected", async () => {
    using _takesNotes = laptopTakesNotes();
    let dropLaptop = () => {};
    await using _notes = await openNotes(
      "/notes",
      [makeNote("yesterday"), makeNote("ten-days", { created: daysAgo(10) })],
      {
        beforeOpen: async () => {
          const laptop = await addSecondEnvironment([], {
            environmentId: LAPTOP_ID,
            label: "laptop",
            answers: {
              [WS_METHODS.notesList]: ({ cursor, tab }: NotesListInput) =>
                tab !== "open"
                  ? Effect.succeed({ rows: [], nextCursor: null, pickedUp: [] })
                  : cursor === undefined
                    ? Effect.succeed({
                        rows: [rowOf(makeNote("two-days", { created: daysAgo(2) }))],
                        repositories: [],
                        order: "date",
                        nextCursor: "after-two-days",
                        pickedUp: [],
                      })
                    : Effect.never,
            },
          });
          dropLaptop = laptop.drop;
          return laptop;
        },
      },
    );
    await expect.element(title("two-days")).toBeVisible();
    await expect.element(title("yesterday")).toBeVisible();
    await expect.element(title("ten-days")).not.toBeInTheDocument();

    await act(() => dropLaptop());

    await expect.element(title("ten-days")).toBeVisible();
    expect(rowTexts().map(([name]) => name)).toEqual([
      "Title of yesterday",
      "Title of two-days",
      "Title of ten-days",
    ]);
  });

  it("says why notes could not be read, and Try again brings them", async () => {
    let failing = true;
    await using _notes = await openNotes("/notes", [], {
      beforeOpen: async () =>
        answerRpc(WS_METHODS.notesList, () =>
          failing
            ? Effect.fail(new NoteError({ reason: "failed", detail: "The folder is locked." }))
            : Effect.succeed({
                rows: [rowOf(makeNote("waiting"))],
                nextCursor: null,
                pickedUp: [],
              }),
        ),
    });

    await expect.element(page.getByText("Could not load notes", { exact: true })).toBeVisible();
    await expect.element(page.getByText("The folder is locked.")).toBeVisible();
    failing = false;
    await page.getByRole("button", { name: "Try again" }).click();
    await expect.element(title("waiting")).toBeVisible();
    await expect.element(page.getByText("The folder is locked.")).not.toBeInTheDocument();
  });

  it("asks to update a server that is too old for notes", async () => {
    const tooOld = (method: string) => () => Effect.die(`Unknown request tag: ${method}`);
    await using _notes = await openNotes("/notes", [], {
      beforeOpen: async () => answerRpc(WS_METHODS.notesList, tooOld(WS_METHODS.notesList)),
    });
    const update = page.getByText("Update this environment's RuCode server to use notes.");
    await expect.element(update).toBeVisible();

    using _add = answerRpc(WS_METHODS.notesAdd, tooOld(WS_METHODS.notesAdd));
    await add("do not lose me");

    await expect.element(update.nth(1)).toBeVisible();
    await expect.element(addLine()).toHaveValue("do not lose me");
  });

  it("keeps the rows it has when a later read fails", async () => {
    await using notes = await openNotes("/notes", [makeNote("waiting")]);
    await expect.element(title("waiting")).toBeVisible();

    {
      using _failing = answerRpc(WS_METHODS.notesList, () =>
        Effect.fail(new NoteError({ reason: "failed", detail: "The folder is locked." })),
      );
      await add("one more");
      await expect.element(page.getByText("The folder is locked.")).toBeVisible();
      await expect.element(title("waiting")).toBeVisible();
    }
    notes.change("added", { filling: false });
    await page.getByRole("button", { name: "Try again" }).click();
    await expect.element(page.getByText("The folder is locked.")).not.toBeInTheDocument();
    await expect.element(title("waiting")).toBeVisible();
  });

  it("offers Open Environments when no server is connected", async () => {
    await using _notes = await openNotes("/notes", [makeNote("waiting")], {
      beforeOpen: dropConnection,
    });

    await expect.element(page.getByText("Notes unavailable", { exact: true })).toBeVisible();
    expect(page.getByText("Open Environments").element().closest("a")?.pathname).toBe(
      "/settings/connections",
    );
    await moreNotes().click();
    await expect.element(reviewFive()).toHaveAttribute("aria-disabled", "true");
  });

  it("keeps its rows and a line being written when the connection is lost", async () => {
    await using _notes = await openNotes("/notes", [makeNote("waiting")]);
    await expect.element(title("waiting")).toBeVisible();
    await addLine().fill("half a thought");

    using _lost = await act(() => dropConnection());

    await expect.element(page.getByText("Not connected", { exact: true })).toBeVisible();
    await expect.element(title("waiting")).toBeVisible();
    await expect.element(addLine()).toHaveValue("half a thought");
    await expect.element(page.getByRole("button", { name: "Add note" })).toBeDisabled();
  });

  it("keeps a failed selection and undoes only the notes that closed, including the working chat", async () => {
    await using notes = await openNotes(
      "/notes",
      [makeNote("working"), makeNote("waiting"), makeNote("already"), makeNote("refused")],
      { refuseStatusFor: "refused" },
    );
    await page.getByRole("button", { name: "Select", exact: true }).click();
    await title("working").click();
    await title("waiting").click();
    await title("refused").click();
    await title("already").click();
    notes.change("already", {
      status: "closed",
      closedAt: daysAgo(0),
      built: { label: "#95", url: "https://example.org/95" },
    });
    notes.change("working", { status: "picked-up", picked: { threadId: WORK } });
    const before = notes.calls.list.filter(({ tab }) => tab === "open").length;
    await page.getByRole("button", { name: "Close 4" }).click();
    await expect.element(page.getByText("Could not change 1 note.")).toBeVisible();
    await expect.element(title("waiting")).not.toBeInTheDocument();
    expect(row("refused")!.getAttribute("aria-pressed")).toBe("true");
    expect(notes.calls.list.filter(({ tab }) => tab === "open")).toHaveLength(before + 1);
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect.element(title("waiting")).toBeVisible();
    expect(
      row("working")!.querySelector('[data-note-status="picked-up"]') ??
        row("working")!.textContent.includes("Ready to check"),
    ).toBeTruthy();
    expect(notes.calls.undo.toSorted()).toEqual(["waiting", "working"]);
  });

  it("restores the fix link on Undo of Reopen and says which notes moved on meanwhile", async () => {
    const built = { label: "#84", url: "https://example.org/84" };
    await using notes = await openNotes("/notes?tab=closed", [
      makeNote("done", { status: "closed", closedAt: daysAgo(1), built }),
      makeNote("already", { status: "closed", closedAt: daysAgo(1) }),
      makeNote("started", { status: "closed", closedAt: daysAgo(1), built }),
    ]);
    await page.getByRole("button", { name: "Select", exact: true }).click();
    await title("done").click();
    await title("already").click();
    await title("started").click();
    notes.change("already", { status: "open", closedAt: null });
    await page.getByRole("button", { name: "Reopen 3" }).click();
    await expect.element(page.getByText("Reopened 2 notes")).toBeVisible();
    notes.change("started", { status: "picked-up", picked: { threadId: WORK } });
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect.element(title("done")).toBeVisible();
    await expect
      .element(page.getByText("Undo no longer works for 1 note, so it was left as it is."))
      .toBeVisible();
    expect(page.getByRole("button", { name: "Retry" }).query()).toBeNull();
    expect(title("started").query()).toBeNull();
    expect(notes.calls.undo).toEqual(["done", "started"]);
  });

  it("keeps the reminder both ways and leaves a picked-up note open on Move to Someday", async () => {
    const comesBack = { type: "date" as const, day: "2026-12-29" };
    await using notes = await openNotes("/notes", [
      makeNote("waiting", { comesBack }),
      makeNote("working", { status: "picked-up", picked: { threadId: WORK } }),
    ]);
    await page.getByRole("button", { name: "Select", exact: true }).click();
    await title("working").click();
    await title("waiting").click();
    await page.getByRole("button", { name: "To Someday" }).click();
    await expect.element(page.getByRole("tab", { name: /^Yours/ })).toHaveFocus();
    await expect.element(page.getByText("1 picked-up note stayed open.")).toBeVisible();
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect.element(title("waiting")).toBeVisible();
    expect(notes.calls.setComesBack).toEqual([{ key: "waiting", someday: true, comesBack }]);
    expect(notes.calls.undo).toEqual(["waiting"]);
  });

  it("attaches the note of a row dragged onto a message box", async () => {
    await using _notes = await openNotes("/notes", [makeNote("waiting")]);
    await expect.element(title("waiting")).toBeVisible();
    const onNote = vi.fn(() => true);
    const handlers = makeComposerMentionDragHandlers({
      insertMentionAtEnd: () => false,
      insertPullRequestAtEnd: () => false,
      onNote,
      setDragActive: () => {},
      onInsertRejected: () => {},
    });
    await using _box = await render(
      <div
        {...handlers}
        data-testid="message-box"
        className="fixed bottom-0 left-0 z-50 size-40"
      />,
      { router: false },
    );

    // A real drag: only the browser cancels a drop whose effect the row did not allow.
    await userEvent.dragAndDrop(
      page.elementLocator(row("waiting")!),
      page.getByTestId("message-box"),
    );

    await expect
      .poll(() => onNote.mock.calls)
      .toEqual([
        [
          {
            environmentId: ENVIRONMENT_ID,
            projectId: PROJECT_ID,
            tracker: "notes",
            host: "notes",
            scope: "notes",
            key: "waiting",
            title: "Title of waiting",
          },
        ],
      ]);
  });
});

describe("adding a line", () => {
  it("shows it at once in his words, then with its tidy title", async () => {
    await using notes = await openNotes("/notes", [makeNote("waiting")]);
    await expect.element(title("waiting")).toBeVisible();

    using _timers = stillTimers();
    await add("the sidebar  flickers");
    await expect.element(page.getByText("Filling in", { exact: true })).toBeVisible();
    expect(rowTexts()[0]).toEqual(["the sidebar  flickers", "Filling in · Now"]);
    expect(notes.calls.add).toEqual([{ said: "the sidebar  flickers", flag: false }]);
    await expect.element(addLine()).toHaveValue("");

    notes.change("added", { title: "Sidebar flickers", filling: false });
    await pass(2_000);
    await expect.element(page.getByText("Sidebar flickers", { exact: true })).toBeVisible();
    expect(rowTexts()[0]).toEqual(["Sidebar flickers", "Now"]);
  });

  it("saves a line while there is no project", async () => {
    await using notes = await openNotes("/notes", [], {
      beforeOpen: async () => withoutProjects(),
    });
    await expect.element(page.getByText("No open notes", { exact: true })).toBeVisible();

    await addLine().fill("first thought");
    await expect.element(page.getByRole("button", { name: "Add note" })).toBeEnabled();
    await userEvent.keyboard("{Enter}");

    await expect.element(page.getByText("Filling in", { exact: true })).toBeVisible();
    expect(rowTexts()).toEqual([["first thought", "Filling in · Now"]]);
    expect(notes.calls.add).toEqual([{ said: "first thought", flag: false }]);
    expect(readProjects()).toEqual([]);
  });

  it("saves a line on the second of two connected servers when only that one has a project", async () => {
    using _takesNotes = laptopTakesNotes();
    const onLaptop = [makeNote("on-laptop")];
    const addedToLaptop: NoteAddInput[] = [];
    await using notes = await openNotes("/notes", [makeNote("on-first")], {
      beforeOpen: async () => {
        await using stack = new AsyncDisposableStack();
        stack.use(withoutProjects());
        stack.use(
          await addSecondEnvironment([], {
            environmentId: LAPTOP_ID,
            label: "laptop",
            answers: {
              [WS_METHODS.notesList]: () =>
                Effect.succeed({ rows: onLaptop.map(rowOf), nextCursor: null, pickedUp: [] }),
              [WS_METHODS.notesAdd]: (input: NoteAddInput) => {
                addedToLaptop.push(input);
                const note = makeNote("added", { title: input.said, said: input.said });
                onLaptop.push(note);
                return Effect.succeed(note);
              },
            },
          }),
        );
        return stack.move();
      },
    });
    await expect.element(title("on-first")).toBeVisible();
    await expect.element(title("on-laptop")).toBeVisible();
    await vi.waitFor(() =>
      expect(readProjects().map(({ environmentId }) => environmentId)).toEqual([LAPTOP_ID]),
    );

    await add("the sidebar flickers");

    await expect.element(page.getByText("the sidebar flickers", { exact: true })).toBeVisible();
    expect(addedToLaptop).toEqual([{ said: "the sidebar flickers", flag: false }]);
    expect(notes.calls.add).toEqual([]);
  });

  it("comes back to Open when it was written on another tab", async () => {
    await using _notes = await openNotes("/notes?tab=someday", [makeNote("waiting")]);
    await expect.element(page.getByText("Nothing here", { exact: true })).toBeVisible();

    await add("the sidebar flickers");

    await expect.element(page.getByText("Filling in", { exact: true })).toBeVisible();
    await expect
      .element(page.getByRole("tab", { name: /^Yours/ }))
      .toHaveAttribute("aria-selected", "true");
  });

  describe.each([
    ["someday", { someday: true }],
    ["closed", { status: "closed", closedAt: daysAgo(1) }],
  ] as const)("on the %s tab, when the server answers late", (tab, fields) => {
    /** Adds a line the server has received but not answered until `answer`. */
    async function addUnanswered(notes: Awaited<ReturnType<typeof openNotes>>) {
      const asked = Promise.withResolvers<void>();
      const answered = Promise.withResolvers<Note>();
      const held = answerRpc(WS_METHODS.notesAdd, () => {
        asked.resolve();
        return Effect.promise(() => answered.promise);
      });
      await add("the sidebar flickers");
      await asked.promise;
      return {
        answer: async () => {
          const note = makeNote("added", { title: "the sidebar flickers", filling: true });
          answered.resolve(notes.change("added", note));
          await pass(0);
        },
        [Symbol.dispose]: () => held[Symbol.dispose](),
      };
    }

    it("stays on the page he went to", async () => {
      await using notes = await openNotes(`/notes?tab=${tab}`, [makeNote("kept", fields)]);
      await expect.element(title("kept")).toBeVisible();
      using _timers = stillTimers();
      using late = await addUnanswered(notes);
      await act(() =>
        notes.router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: ENVIRONMENT_ID, threadId: WORK },
        }),
      );
      await expect.element(title("kept")).not.toBeInTheDocument();
      const visited: string[] = [];
      const stop = notes.router.subscribe("onBeforeNavigate", ({ toLocation }) => {
        visited.push(toLocation.href);
      });

      await late.answer();
      stop();

      expect(visited).toEqual([]);
      expect(notes.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${WORK}`);
    });

    it("keeps the ticket he opened meanwhile", async () => {
      await using notes = await openNotes(`/notes?tab=${tab}`, [makeNote("kept", fields)]);
      await expect.element(title("kept")).toBeVisible();
      using _timers = stillTimers();
      using late = await addUnanswered(notes);
      await clickWithFakeTimers(title("kept"));
      await expect.element(ticketHeading("Title of kept")).toBeVisible();

      await late.answer();

      await expect
        .element(page.getByRole("tab", { name: /^Yours/ }))
        .toHaveAttribute("aria-selected", "true");
      await expect.element(page.getByText("Filling in", { exact: true })).toBeVisible();
      await expect.element(ticketHeading("Title of kept")).toBeVisible();
      expect(notes.router.state.location.search).toMatchObject({ key: "kept" });
    });
  });

  it("gives its place to the older note it repeats", async () => {
    await using notes = await openNotes("/notes", [makeNote("older", { created: daysAgo(9) })]);
    await expect.element(title("older")).toBeVisible();
    using _timers = stillTimers();
    await add("said before");
    await expect.element(page.getByText("Filling in", { exact: true })).toBeVisible();

    notes.change("added", { filling: false, joined: "older" });
    await pass(2_000);

    expect(rowTexts()).toEqual([["Title of older", "Dec 16"]]);
    expect(row("older")!.dataset.arrival).toBe("joined");
    await pass(1_500);
    expect(row("older")!.hasAttribute("data-arrival")).toBe(false);
  });

  it("puts his words back with the reason when they could not be saved", async () => {
    await using _notes = await openNotes("/notes", []);
    await expect.element(page.getByText("No open notes", { exact: true })).toBeVisible();
    using _refusal = answerRpc(WS_METHODS.notesAdd, () =>
      Effect.fail(new NoteError({ reason: "failed", detail: "The disk is full." })),
    );

    await add("do not lose me");

    await expect.element(page.getByText("The disk is full.")).toBeVisible();
    await expect.element(addLine()).toHaveValue("do not lose me");
    await expect.element(page.getByText("No open notes", { exact: true })).toBeVisible();
  });

  it("keeps what he typed since, and both when he left the page, when a save fails", async () => {
    await using notes = await openNotes("/notes", []);
    await expect.element(page.getByText("No open notes", { exact: true })).toBeVisible();
    const asked = Promise.withResolvers<void>();
    const refused = Promise.withResolvers<void>();
    using _refusal = answerRpc(WS_METHODS.notesAdd, () => {
      asked.resolve();
      return Effect.promise(() => refused.promise).pipe(
        Effect.andThen(
          Effect.fail(new NoteError({ reason: "failed", detail: "The disk is full." })),
        ),
      );
    });

    await add("do not lose me");
    await asked.promise;
    await expect.element(addLine()).toHaveValue("");
    await addLine().fill("nor this");
    await act(() =>
      notes.router.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: ENVIRONMENT_ID, threadId: WORK },
      }),
    );
    await expect.element(addLine()).not.toBeInTheDocument();
    refused.resolve();
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(noteDraftAtom).error).toBe("The disk is full."),
    );
    await act(() => notes.router.navigate({ to: "/notes", search: notesSearchFromUrl({}) }));

    await expect.element(addLine()).toHaveValue("do not lose me nor this");
    await expect.element(page.getByText("The disk is full.")).toBeVisible();
  });

  const twoFiles = () => {
    const data = new DataTransfer();
    data.items.add(new File(["png"], "shot.png", { type: "image/png" }));
    data.items.add(new File(["boom"], "crash.log", { type: "text/plain" }));
    return data;
  };
  const hand = (target: Element, via: "paste" | "drop", data: DataTransfer) =>
    act(() => {
      target.dispatchEvent(
        via === "paste"
          ? new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })
          : new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }),
      );
    });
  const send = () => page.getByRole("button", { name: "Add note" });

  it.each(["paste", "drop", "picker"] as const)(
    "sends files added by %s with the note, keeping them across leaving the page",
    async (via) => {
      using _uploads = takeUploads();
      await using notes = await openNotes("/notes", []);
      await expect.element(page.getByText("No open notes", { exact: true })).toBeVisible();

      if (via === "picker") {
        await userEvent.upload(
          document.querySelector<HTMLInputElement>('input[type="file"]')!,
          Array.from(twoFiles().files),
        );
      } else {
        await hand(addLine().element(), via, twoFiles());
      }
      await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
      await expect.element(page.getByRole("button", { name: /crash\.log/ }).first()).toBeVisible();

      await act(() =>
        notes.router.navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: ENVIRONMENT_ID, threadId: WORK },
        }),
      );
      await expect.element(addLine()).not.toBeInTheDocument();
      await act(() => notes.router.navigate({ to: "/notes", search: notesSearchFromUrl({}) }));
      await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();

      await send().click();
      await vi.waitFor(() =>
        expect(notes.calls.add).toEqual([
          {
            said: "",
            flag: false,
            attachmentIds: ["pending-file-1", "pending-file-2"],
            attachmentNames: ["shot.png", "crash.log"],
          },
        ]),
      );
      await expect.element(page.getByRole("img", { name: "shot.png" })).not.toBeInTheDocument();
      await expect.element(send()).toBeDisabled();
    },
  );

  it("keeps the words and files with the reason when the note could not be saved", async () => {
    using _uploads = takeUploads();
    await using _notes = await openNotes("/notes", []);
    await expect.element(page.getByText("No open notes", { exact: true })).toBeVisible();
    using _refusal = answerRpc(WS_METHODS.notesAdd, () =>
      Effect.fail(new NoteError({ reason: "failed", detail: "The disk is full." })),
    );
    await hand(addLine().element(), "paste", twoFiles());
    await add("keep these");

    await expect.element(page.getByText("The disk is full.")).toBeVisible();
    await expect.element(addLine()).toHaveValue("keep these");
    await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();

    await page.getByRole("button", { name: "Remove shot.png" }).click();
    await page.getByRole("button", { name: "Remove crash.log" }).click();
    await expect.element(page.getByRole("img", { name: "shot.png" })).not.toBeInTheDocument();
    await expect.element(page.getByText("crash.log")).not.toBeInTheDocument();
  });

  it("gives a paste to the add line or to the open note, never both", async () => {
    using uploads = takeUploads();
    await using _notes = await openNotes(noteAddress("open-one"), [makeNote("open-one")]);
    await expect.element(ticketHeading("Title of open-one")).toBeVisible();
    const attach = page.getByRole("button", { name: "Attach files" }).element();

    await hand(attach, "paste", twoFiles());
    await expect.element(page.getByRole("button", { name: "Remove crash.log" })).toBeVisible();
    await expect.poll(() => uploads.requested.mock.calls).toHaveLength(2);
    expect(ticket().getByRole("button", { name: "Remove crash.log" }).elements()).toHaveLength(0);

    await page.getByRole("button", { name: "Remove crash.log" }).click();
    await hand(ticketHeading("Title of open-one").element(), "paste", twoFiles());
    await expect.poll(() => uploads.requested.mock.calls).toHaveLength(4);
    expect(addLine().element().closest("form")!.querySelectorAll("img")).toHaveLength(1);
  });

  it("leaves words copied with a picture to the add line, not the open note", async () => {
    using uploads = takeUploads();
    await using _notes = await openNotes(noteAddress("open-two"), [makeNote("open-two")]);
    await expect.element(ticketHeading("Title of open-two")).toBeVisible();
    const data = twoFiles();
    data.setData("text/plain", "a cell");
    const paste = new ClipboardEvent("paste", {
      clipboardData: data,
      bubbles: true,
      cancelable: true,
    });
    await act(() => void addLine().element().dispatchEvent(paste));

    expect(paste.defaultPrevented).toBe(false);
    await expect.element(page.getByRole("img", { name: "shot.png" })).toBeVisible();
    await expect.poll(() => uploads.requested.mock.calls).toHaveLength(2);
    expect(ticket().getByRole("button", { name: "Remove crash.log" }).elements()).toHaveLength(0);

    let claimed: boolean | undefined;
    document.body.addEventListener("paste", (event) => (claimed = event.defaultPrevented), {
      once: true,
    });
    await hand(page.getByRole("button", { name: "Attach files" }).element(), "paste", data);
    expect(claimed).toBe(true);
  });

  it("keeps his words and reads the list again when the server never says", async () => {
    await using notes = await openNotes("/notes", [makeNote("waiting")]);
    await expect.element(title("waiting")).toBeVisible();
    using _silence = answerRpc(WS_METHODS.notesAdd, () => Effect.never);
    await addLine().fill("maybe saved");
    const before = notes.calls.list.length;
    {
      using _timers = stillTimers();
      await clickWithFakeTimers(page.getByRole("button", { name: "Add note" }));
      expect(notes.calls.list).toHaveLength(before);
      await pass(30_000);
    }

    await expect
      .element(page.getByText("The server did not answer. The note may already be saved."))
      .toBeVisible();
    await expect.element(addLine()).toHaveValue("maybe saved");
    await vi.waitFor(() => expect(notes.calls.list.length).toBeGreaterThan(before));
  });
});

describe("a ticket", () => {
  it("keeps the draft and saves against the original key when a filling note joins another", async () => {
    await using notes = await openNotes(
      noteAddress("report"),
      [makeNote("report", { filling: true }), makeNote("older")],
      { beforeOpen: async () => stillTimers() },
    );
    const edit = page.getByRole("button", { name: "Edit", exact: true });
    await expect.element(edit).toBeVisible();
    await clickWithFakeTimers(edit);
    const words = page.getByRole("textbox", { name: "You said" });
    await words.fill("Revised report");
    notes.change("report", { joined: "older", filling: false });
    await pass(2_000);
    await vi.waitFor(() => expect(row("report")).toBeNull());
    await expect.element(words).toHaveValue("Revised report");
    const save = page.getByRole("button", { name: "Save", exact: true });
    await clickWithFakeTimers(save);
    await expect.element(page.getByText("This note joined another.")).toBeVisible();
    expect(notes.calls.edit).toEqual([{ key: "report", said: "Revised report" }]);
    await expect.element(words).toHaveValue("Revised report");
    await expect.element(save).toBeEnabled();
  });

  it("changes the kind separately, guards unsaved words and saves only the new words", async () => {
    await using notes = await openNotes("/notes", [
      makeNote("first", {
        writeUp: { kind: "problem", gist: "The old summary", where: "", want: "", done: [] },
      }),
      makeNote("second"),
    ]);
    await title("first").click();
    await ticket().getByRole("button", { name: "Problem" }).click();
    await page.getByRole("menuitem", { name: "Remove problem label" }).click();
    await expect.element(ticket().getByRole("button", { name: "Mark as problem" })).toBeVisible();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const words = page.getByRole("textbox", { name: "You said" });
    await words.fill("Revised words");
    await title("second").click();
    await expect.element(page.getByText("Discard changes to this note?")).toBeVisible();
    await page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }).click();
    await expect.element(words).toHaveValue("Revised words");
    await words.click();
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    await expect.element(ticket().getByText("Revised words")).toBeVisible();
    expect(notes.calls.edit).toEqual([
      { key: "first", kind: "idea" },
      { key: "first", said: "Revised words" },
    ]);
    await expect.element(ticket().getByRole("status", { name: "Filling in" })).toBeVisible();
  });

  it("covers the list on a phone, and Back returns to its row", async () => {
    await using notes = await openNotes("/notes", [makeNote("first"), makeNote("second")], {
      width: 390,
    });
    await title("second").click();
    await expect.element(ticketHeading("Title of second")).toHaveFocus();

    const pane = page.getByRole("region", { name: "Note", exact: true }).element();
    expect(pane.getBoundingClientRect().width).toBe(390);
    expect(row("second")!.closest("[inert]")).not.toBeNull();

    await page.getByRole("button", { name: "Back", exact: true }).click();
    await expect.element(ticket()).not.toBeInTheDocument();
    await vi.waitFor(() => expect(document.activeElement).toBe(row("second")));

    await title("first").click();
    await expect.element(ticketHeading("Title of first")).toBeVisible();
    await act(() => notes.router.history.back());
    await expect.element(ticket()).not.toBeInTheDocument();
    await vi.waitFor(() => expect(document.activeElement).toBe(row("first")));
  });

  it("stands beside the list on a laptop, and Escape returns to its row", async () => {
    await using _notes = await openNotes("/notes", [makeNote("first"), makeNote("second")]);
    await title("first").click();
    await expect.element(ticketHeading("Title of first")).toBeVisible();

    const pane = page.getByRole("region", { name: "Note", exact: true }).element();
    expect(pane.getBoundingClientRect().width).toBe(448);
    expect(row("second")!.getBoundingClientRect().right).toBeLessThanOrEqual(
      pane.getBoundingClientRect().left,
    );
    await title("second").click();
    await expect.element(ticketHeading("Title of second")).toBeVisible();
    expect(row("second")!.getAttribute("aria-current")).toBe("true");
    expect(row("first")!.hasAttribute("aria-current")).toBe(false);

    await addLine().fill("unfinished");
    await page.getByRole("button", { name: "Select", exact: true }).click();
    await expect.element(ticket()).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await expect.element(ticketHeading("Title of second")).toBeVisible();
    await expect.element(addLine()).toHaveValue("unfinished");

    await userEvent.keyboard("{Escape}");
    await expect.element(ticket()).not.toBeInTheDocument();
    await vi.waitFor(() => expect(document.activeElement).toBe(row("second")));
  });

  it("changes in place when it is started, and the row with it", async () => {
    await using notes = await openNotes("/notes", [
      makeNote("twice", { repeatOf: { key: "fixed", state: "held-twice" } }),
    ]);
    await title("twice").click();
    await expect.element(ticket().getByText("The fix didn't hold twice")).toBeVisible();

    await ticket().getByRole("button", { name: "Start it" }).click();

    await expect.element(ticket().getByText("Picked up", { exact: true })).toBeVisible();
    await expect.element(ticket().getByRole("button", { name: "Open the thread" })).toHaveFocus();
    expect(notes.calls.start).toEqual([{ key: "twice" }]);
    await expect.element(page.getByRole("heading", { name: "Ready to check" })).toBeVisible();
  });

  it("returns a note that started by itself to Open with Stop it", async () => {
    await using notes = await openNotes("/notes", [
      makeNote("again", {
        status: "picked-up",
        picked: { threadId: WORK },
        brokeAgain: { key: "report", at: daysAgo(0) },
      }),
    ]);
    await title("again").click();
    await expect.element(ticket().getByText("Started by itself", { exact: true })).toBeVisible();

    await ticket().getByRole("button", { name: "Stop it" }).click();

    await expect.element(ticket().getByText("Open", { exact: true })).toBeVisible();
    await expect.element(ticket().getByRole("button", { name: "Start it" })).toBeVisible();
    expect(notes.calls.stop).toEqual([{ key: "again" }]);
    await vi.waitFor(() => expect(rowTexts()).toEqual([["Title of again", "Thu"]]));
  });

  it("opens the thread with Try it when settling that thread closed the note", async () => {
    await using notes = await openNotes("/notes?tab=closed", [
      makeNote("settled", {
        status: "closed",
        closedAt: daysAgo(1),
        built: {
          url: `t3-thread://v2/${ENVIRONMENT_ID}/${WORK}`,
          label: "Fix question count",
        },
      }),
    ]);
    await title("settled").click();

    await ticket().getByRole("button", { name: "Try it" }).click();

    await vi.waitFor(() =>
      expect(notes.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${WORK}`),
    );
    await expect.element(page.getByText("Could not open the link")).not.toBeInTheDocument();
  });

  it("offers the projects when the server cannot tell where to start", async () => {
    await using notes = await openNotes("/notes", [makeNote("nowhere")]);
    const asked: NoteStartInput[] = [];
    using _start = answerRpc(WS_METHODS.notesStart, (input: NoteStartInput) => {
      asked.push(input);
      return input.projectId === undefined
        ? Effect.fail(
            new NoteError({
              reason: "start_failed",
              detail: "No project was found for this note.",
            }),
          )
        : Effect.succeed(
            notes.change("nowhere", { status: "picked-up", picked: { threadId: WORK } }),
          );
    });
    await title("nowhere").click();
    await ticket().getByRole("button", { name: "Start it" }).click();
    await expect.element(ticket().getByText("No project was found for this note.")).toBeVisible();

    await ticket().getByRole("button", { name: "Choose a project" }).click();
    await page.getByRole("menuitem", { name: "render" }).click();

    await expect.element(ticket().getByText("Picked up", { exact: true })).toBeVisible();
    expect(asked).toEqual([{ key: "nowhere" }, { key: "nowhere", projectId: PROJECT_ID }]);
  });

  it("goes back to the status it had with Undo after closing", async () => {
    await using notes = await openNotes("/notes?tab=someday", [
      makeNote("one-day", { someday: true }),
    ]);
    await title("one-day").click();
    await expect.element(ticketHeading("Title of one-day")).toBeVisible();
    const undo = page.getByRole("button", { name: "Undo" });

    await ticket().getByRole("button", { name: "Close it" }).click();
    await expect.element(undo).toBeVisible();
    await expect.element(page.getByText("Nothing here", { exact: true })).toBeVisible();
    await undo.click();

    await vi.waitFor(() => expect(rowTexts()).toEqual([["Title of one-day", "Thu"]]));
    expect(notes.calls.undo).toEqual(["one-day"]);
  });

  it("offers no Undo for another's close, and restores a working chat the open ticket had not heard of", async () => {
    await using notes = await openNotes("/notes", [makeNote("started"), makeNote("fixed")]);
    const undo = page.getByRole("button", { name: "Undo" });

    await title("fixed").click();
    await expect.element(ticketHeading("Title of fixed")).toBeVisible();
    notes.change("fixed", {
      status: "closed",
      closedAt: daysAgo(0),
      built: { label: "#95", url: "https://example.org/95" },
    });
    await ticket().getByRole("button", { name: "Close it" }).click();
    await expect.element(page.getByRole("dialog").getByText("Closed")).toBeVisible();
    await expect.element(ticket().getByRole("button", { name: "Reopen" })).toBeVisible();
    expect(undo.query()).toBeNull();

    await title("started").click();
    await expect.element(ticketHeading("Title of started")).toBeVisible();
    notes.change("started", { status: "picked-up", picked: { threadId: WORK } });
    await ticket().getByRole("button", { name: "Close it" }).click();
    await undo.click();
    await expect.element(ticket().getByText("Picked up", { exact: true })).toBeVisible();
    expect(notes.calls.undo).toEqual(["started"]);
  });

  it("offers Undo for 6 seconds, then stays Closed", async () => {
    await using notes = await openNotes("/notes", [makeNote("waiting")]);
    await title("waiting").click();
    await expect.element(ticketHeading("Title of waiting")).toBeVisible();
    const undo = page.getByRole("button", { name: "Undo" });

    using _timers = stillTimers();
    await clickWithFakeTimers(ticket().getByRole("button", { name: "Close it" }));
    await pass(0);
    await expect.element(ticket().getByRole("button", { name: "Reopen" })).toBeVisible();
    await pass(5_900);
    expect(undo.query()).not.toBeNull();
    await pass(1_000);
    await expect.element(undo).not.toBeInTheDocument();
    expect(notes.calls.setStatus).toEqual([{ key: "waiting", status: "closed" }]);
  });

  it("turns into the older note when its report joins that one, and so does its row", async () => {
    await using notes = await openNotes(
      "/notes",
      [
        makeNote("report", { repeatOf: { key: "fixed", state: "checking" } }),
        makeNote("fixed", { status: "closed", closedAt: daysAgo(2), created: daysAgo(9) }),
      ],
      { beforeOpen: async () => stillTimers() },
    );
    await title("report").click();
    await expect.element(ticketHeading("Title of report")).toBeVisible();
    expect(rowTexts()).toEqual([["Title of report", "Thu"]]);

    notes.change("fixed", {
      status: "picked-up",
      closedAt: null,
      picked: { threadId: WORK },
      brokeAgain: { key: "report", at: daysAgo(0) },
    });
    notes.change("report", { repeatOf: { key: "fixed", state: "same" }, joined: "fixed" });
    await pass(2_000);

    await expect.element(ticketHeading("Title of fixed")).toBeVisible();
    expect(row("fixed")!.dataset.arrival).toBe("joined-later");
    expect(rowTexts()).toEqual([["Title of fixed", "Started by itself"]]);
    expect(row("fixed")!.getAttribute("aria-current")).toBe("true");
  });
});

describe("a link", () => {
  it("opens the note it names, from any tab", async () => {
    await using _notes = await openNotes(noteAddress("done"), [
      makeNote("waiting"),
      makeNote("done", { status: "closed", closedAt: daysAgo(1) }),
    ]);

    await expect.element(ticketHeading("Title of done")).toBeVisible();
    await expect.element(title("waiting")).toBeVisible();
  });

  it("opens the note that holds the words of a joined one", async () => {
    await using _notes = await openNotes(noteAddress("repeat"), [
      makeNote("repeat", { joined: "older" }),
      makeNote("older"),
    ]);

    await expect.element(ticketHeading("Title of older")).toBeVisible();
    await vi.waitFor(() => expect(row("older")?.getAttribute("aria-current")).toBe("true"));
  });

  it.each([
    ["a note that is not there", noteAddress("gone")],
    ["an environment that is not there", "/notes?environmentId=elsewhere&projectId=p&key=gone"],
  ])("shows the list and says the note was not found for %s", async (_label, address) => {
    await using _notes = await openNotes(address, [makeNote("waiting")]);

    await expect.element(page.getByText("Note not found", { exact: true })).toBeVisible();
    await expect.element(title("waiting")).toBeVisible();
    await expect.element(ticket()).not.toBeInTheDocument();
  });
});

describe("Open notes in the command palette", () => {
  it("opens /notes with nothing selected and no search", async () => {
    await using notes = await openNotes(`${noteAddress("one-day")}&tab=someday`, [
      makeNote("one-day", { someday: true }),
      makeNote("waiting"),
    ]);
    await expect.element(ticketHeading("Title of one-day")).toBeVisible();

    await act(() => openCommandPalette({ query: "open notes" }));
    await page.getByRole("option", { name: "Open notes", exact: true }).click();

    await expect.element(title("waiting")).toBeVisible();
    await expect.element(ticket()).not.toBeInTheDocument();
    expect(notes.router.state.location.pathname).toBe("/notes");
    expect(notes.router.state.location.search).toEqual({});
  });
});

describe("Five at a time", () => {
  it("opens from its button and comes back to the list", async () => {
    await using notes = await openNotes("/notes", [makeNote("waiting")]);
    using _five = answerRpc(WS_METHODS.notesFive, () => Effect.succeed([makeNote("waiting")]));
    await expect.element(title("waiting")).toBeVisible();

    await moreNotes().click();
    await reviewFive().click();
    await expect.element(page.getByText("1 of 1", { exact: true })).toBeVisible();
    expect(notes.router.state.location.search).toMatchObject({ five: true });

    await userEvent.keyboard("{Escape}");
    await expect.element(title("waiting")).toBeVisible();
    await expect.element(moreNotes()).toHaveFocus();
    expect(notes.router.state.location.pathname).toBe("/notes");
  });

  it("offers Open Environments when it is opened while no server is connected", async () => {
    await using _notes = await openNotes("/notes?five=true", [makeNote("waiting")], {
      beforeOpen: dropConnection,
    });

    const five = page.getByRole("region", { name: "Review five at a time" });
    await expect.element(five.getByText("Notes unavailable", { exact: true })).toBeVisible();
    expect(five.getByText("Open Environments").element().closest("a")?.pathname).toBe(
      "/settings/connections",
    );
    await expect.element(page.getByText("Could not load notes")).not.toBeInTheDocument();
  });

  it.each([
    { exit: "Escape", leave: () => userEvent.keyboard("{Escape}") },
    {
      exit: "its Back button",
      leave: () =>
        page
          .getByRole("region", { name: "Review five at a time" })
          .getByRole("button", { name: "Back" })
          .click(),
    },
    { exit: "the browser's Back", leave: async () => window.history.back() },
  ])(
    "leaves the disconnected screen with $exit for the list, on its selected tab",
    async ({ leave }) => {
      await using notes = await openNotes("/notes?tab=closed&five=true", [makeNote("waiting")], {
        beforeOpen: dropConnection,
        open: openInBrowserHistory,
      });
      const five = page.getByRole("region", { name: "Review five at a time" });
      await expect.element(five.getByText("Notes unavailable", { exact: true })).toBeVisible();

      await leave();

      await expect.element(five).not.toBeInTheDocument();
      // Its button is disabled here, so the tab takes the focus instead.
      await expect.element(page.getByRole("tab", { name: "Closed" })).toHaveFocus();
      expect(window.location.pathname).toBe("/notes");
      expect(notes.router.state.location.search).toEqual({ tab: "closed" });
    },
  );

  it("keeps a batch's tickets on screen when the connection is lost", async () => {
    await using _notes = await openNotes("/notes", [makeNote("waiting")]);
    using _five = answerRpc(WS_METHODS.notesFive, () =>
      Effect.succeed([makeNote("first"), makeNote("second")]),
    );
    await expect.element(title("waiting")).toBeVisible();
    await moreNotes().click();
    await reviewFive().click();
    await expect.element(page.getByText("1 of 2", { exact: true })).toBeVisible();
    const heading = () => ticket().getByRole("heading", { level: 2 }).element().textContent;
    const before = heading();

    using _lost = await act(() => dropConnection());
    await act(() =>
      vi.waitFor(() =>
        expect(["connected", "connecting"]).not.toContain(
          appAtomRegistry.get(environmentPresentations.presentationsAtom).get(ENVIRONMENT_ID)
            ?.connection.phase,
        ),
      ),
    );

    await expect.element(page.getByText("1 of 2", { exact: true })).toBeVisible();
    expect(heading()).toBe(before);
    await expect
      .element(page.getByText("Notes unavailable", { exact: true }))
      .not.toBeInTheDocument();
  });
});

describe("a note sent into a chat", () => {
  const send = (key: string) =>
    linkNoteToThread({
      note: {
        environmentId: ENVIRONMENT_ID,
        projectId: PROJECT_ID,
        tracker: "notes",
        host: "notes",
        scope: "notes",
        key,
        title: `Title of ${key}`,
      },
      threadId: WORK,
      projectId: PROJECT_ID,
      url: `https://notes.invalid/${key}`,
      displayKey: key,
      title: `Title of ${key}`,
    });
  it("stays Open", async () => {
    await using notes = await openNotes("/notes", [makeNote("waiting")]);
    await expect.element(title("waiting")).toBeVisible();

    await send("waiting");
    // A second round trip, so anything the first send started has reached the server.
    await send("waiting");

    expect(notes.calls.setStatus).toEqual([]);
    expect(rowTexts()).toEqual([["Title of waiting", "Thu"]]);
  });
});
