import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  IssueOperationError,
  IssueTrackerKind,
  type IssueListEntry,
  type IssueListInput,
  type IssueListResult,
} from "@t3tools/contracts/issue";
import type { ProjectSearchEntriesInput } from "@t3tools/contracts/project";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import "~/index.css";
import { getRouter } from "~/router";
import { AppAtomRegistryProvider, appAtomRegistry } from "~/rpc/atomRegistry";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  answerRpc,
  dispatchedCommands,
  dropConnection,
  fakeDriver,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../../test/fakeEnvironment";
import { useRightPanelStore } from "../../rightPanelStore";
import { openApp } from "../../../test/openApp";
import { act, fakeTimers, render } from "../../../test/render";
import { ComposerCommandMenu, type ComposerCommandItem } from "./ComposerCommandMenu";
import { armFreshSession, readFreshSessionArm } from "./freshSessionArms";
import { useComposerMenuItems } from "./useComposerMenuItems";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

vi.mock(import("~/hooks/useNowMinute"), () => ({
  useNowMinute: () => "2026-01-02T18:00",
}));

const LONG = "A description long enough to be cut off in a narrow menu row";
const items: ComposerCommandItem[] = Array.from({ length: 30 }, (_, index) => ({
  id: `command:${index}`,
  type: "slash-command",
  command: "model",
  label: `/command-${index}`,
  description: `${LONG} ${index}`,
}));

function Menu(props: {
  activeItemId: string | null;
  items?: ComposerCommandItem[];
  resolvedTheme?: "light" | "dark";
}) {
  return (
    <div className="w-80">
      <ComposerCommandMenu
        listId="suggestions"
        composerFormRef={{ current: null }}
        items={props.items ?? items}
        resolvedTheme={props.resolvedTheme ?? "light"}
        isLoading={false}
        triggerKind={props.items ? "path" : "slash-command"}
        activeItemId={props.activeItemId}
        onHighlightedItemChange={() => {}}
        onSelect={() => {}}
        onDismiss={() => {}}
      />
    </div>
  );
}

const today = "2026-01-02T18:00:00.000Z";
const releaseNote: IssueListEntry = {
  projectId: PROJECT_ID,
  projectTitle: "Widgets",
  tracker: IssueTrackerKind.make("notes"),
  host: "notes",
  scope: "notes",
  key: "release-checklist",
  displayKey: "release-checklist",
  title: "Tighten the release checklist",
  repository: "acme/widgets",
  url: "file:///notes/release-checklist.md",
  author: null,
  state: { category: "open", name: "Open" },
  createdAt: today,
  updatedAt: today,
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
};
const calendarNote: IssueListEntry = {
  ...releaseNote,
  key: "release-calendar",
  displayKey: "release-calendar",
  title: "Review the release calendar",
  url: "file:///notes/release-calendar.md",
};
const issueAnswer = (entries: ReadonlyArray<IssueListEntry>): IssueListResult => ({
  entries,
  viewers: {},
  trackers: [],
  errors: [],
  nextCursors: {},
});
const fileItem: ComposerCommandItem = {
  id: "path:file:release.ts",
  type: "path",
  path: "release.ts",
  pathKind: "file",
  searchTarget: { environmentId: ENVIRONMENT_ID, cwd: "/workspace/render", query: "" },
  label: "release.ts",
  description: "",
};

it.each([
  ["t3-chat", "light"],
  ["t3-chat", "dark"],
  ["ocean", "dark"],
] as const)(
  "labels the note group above its first row in %s %s and keeps the other items in order",
  async (themeId, resolvedTheme) => {
    const root = document.documentElement;
    const previousThemeId = root.dataset.themeId;
    const wasDark = root.classList.contains("dark");
    root.dataset.themeId = themeId;
    root.classList.toggle("dark", resolvedTheme === "dark");
    using _theme = {
      [Symbol.dispose]: () => {
        if (previousThemeId === undefined) delete root.dataset.themeId;
        else root.dataset.themeId = previousThemeId;
        root.classList.toggle("dark", wasDark);
      },
    };
    const noteItems: ComposerCommandItem[] = [releaseNote, calendarNote].map((entry) => ({
      id: entry.key,
      type: "note",
      note: { ...entry, environmentId: ENVIRONMENT_ID, tracker: "notes" },
      label: entry.title,
      description: "Open",
    }));
    const thread: ComposerCommandItem = {
      id: "thread:review",
      type: "thread",
      thread: { environmentId: ENVIRONMENT_ID, threadId: threadWithHistory("review", 0).id },
      label: "Review changes",
      description: "",
    };
    await using screen = await render(
      <Menu
        activeItemId={null}
        items={[thread, ...noteItems, fileItem]}
        resolvedTheme={resolvedTheme}
      />,
    );
    const group = screen.getByRole("group", { name: "Notes", exact: true });
    await expect.element(group.getByText("Notes", { exact: true })).toBeVisible();
    const first = group.getByRole("option", { name: /Tighten the release checklist/ });
    expect(
      group.getByText("Notes", { exact: true }).element().getBoundingClientRect().bottom,
    ).toBeLessThanOrEqual(first.element().getBoundingClientRect().top);
    expect(
      screen
        .getByRole("option")
        .elements()
        .map((row) => row.getAttribute("data-composer-item-id")),
    ).toEqual(["thread:review", "release-checklist", "release-calendar", "path:file:release.ts"]);
  },
);

it("omits the Notes label when there are only file suggestions", async () => {
  await using screen = await render(<Menu activeItemId={null} items={[fileItem]} />);
  await expect.element(screen.getByRole("option", { name: "release.ts" })).toBeVisible();
  await expect.element(screen.getByText("Notes", { exact: true })).not.toBeInTheDocument();
});

/** Runs `use` on the answers each database has saved for the next start. */
async function onSavedQueries(
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => IDBRequest,
) {
  const results: unknown[] = [];
  for (const { name } of await indexedDB.databases()) {
    if (name === undefined) continue;
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open(name);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const database = request.result;
        const finish = () => {
          database.close();
          resolve();
        };
        if (!database.objectStoreNames.contains("query")) return finish();
        const transaction = database.transaction("query", mode);
        const operation = use(transaction.objectStore("query"));
        transaction.oncomplete = () => {
          results.push(operation.result);
          finish();
        };
        transaction.onerror = () => reject(transaction.error);
      };
    });
  }
  return results.flat();
}

/** Note lists are saved for the next start, so an earlier case's answer would show in this one. */
const clearSavedQueries = () => onSavedQueries("readwrite", (store) => store.clear());

function installMentionEnvironment(
  name: string,
  supportsIssues = true,
  acceptCommands = false,
  turns = 1,
) {
  appAtomRegistry.reset();
  const thread = threadWithHistory(name, turns);
  const capabilityFixture = {
    ...threadWithHistory(`${name}-linked`, 0),
    issues: [
      {
        ...releaseNote,
        source: "manual" as const,
        linkedAt: today,
      },
    ],
  };
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const environment = installFakeEnvironment(
    supportsIssues ? [thread, capabilityFixture] : [thread],
    { acceptCommands },
  );
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  const load = async () => {
    await page.viewport(1400, 900);
    await clearSavedQueries();
    await router.load();
  };
  return {
    editor,
    threadId: thread.id,
    load,
    router,
    [Symbol.dispose]: () => {
      appAtomRegistry.reset();
      environment[Symbol.dispose]();
    },
  };
}

const drawer = page.getByRole("listbox", { name: "Files and folders", exact: true });
const commandDrawer = () => document.querySelector("[data-composer-command-drawer]");
const noteOption = (title: string) => drawer.getByRole("option", { name: new RegExp(title) });
const insertText = (text: string) => cdp().send("Input.insertText", { text });
const keepFiles = () =>
  answerRpc(WS_METHODS.projectsSearchEntries, () =>
    Effect.succeed({ entries: [{ kind: "file", path: "release.ts" }], truncated: false }),
  );

it.each(["today", "empty", "failure"] as const)(
  "shows the bare @ loading state and settles correctly on %s",
  async (result) => {
    using environment = installMentionEnvironment(`bare-mention-${result}`);
    const reply = Promise.withResolvers<void>();
    const calls: IssueListInput[] = [];
    using _notes = answerRpc(WS_METHODS.issuesList, (input: IssueListInput) => {
      calls.push(input);
      return Effect.promise(() => reply.promise).pipe(
        Effect.andThen(
          result === "failure"
            ? Effect.fail(
                new IssueOperationError({ operation: "list", detail: "Notes unavailable" }),
              )
            : Effect.succeed(
                issueAnswer([
                  { ...calendarNote, createdAt: "2026-01-01T18:00:00.000Z" },
                  ...(result === "today" ? [releaseNote] : []),
                ]),
              ),
        ),
      );
    });
    const files = Promise.withResolvers<void>();
    using _files = answerRpc(WS_METHODS.projectsSearchEntries, () =>
      Effect.promise(() => files.promise).pipe(
        Effect.as({ entries: [{ kind: "file", path: "release.ts" }], truncated: false }),
      ),
    );
    await environment.load();
    // AppRoot owns the application router.
    await using _screen = await render(<AppRoot router={environment.router} />, { router: false });
    await expect.element(environment.editor).toBeVisible();
    await userEvent.click(environment.editor);
    using _timers = fakeTimers();
    await insertText("@");
    await expect
      .element(page.getByText("Searching workspace files...", { exact: true }).last())
      .toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(200));
    await vi.waitFor(() =>
      expect(calls).toEqual([
        { projectId: PROJECT_ID, state: "all", host: "notes", sort: "created", limit: 200 },
      ]),
    );
    await act(() => files.resolve());
    expect(commandDrawer()?.textContent).toBe("Searching workspace files...");

    await act(() => reply.resolve());
    await expect.element(noteOption("release.ts")).toBeVisible();
    if (result === "today") {
      await expect.element(noteOption(releaseNote.title)).toBeVisible();
      expect(drawer.getByRole("option").elements()[0]).toBe(
        noteOption(releaseNote.title).element(),
      );
    } else {
      await expect.element(drawer.getByText("Notes", { exact: true })).not.toBeInTheDocument();
    }
    await expect.element(noteOption(calendarNote.title)).not.toBeInTheDocument();
  },
);

it.each(["dismisses", "selects", "finds no match"] as const)(
  "%s after keeping the composer menu open across spaces",
  async (outcome) => {
    using environment = installMentionEnvironment(
      `multi-word-mention-${outcome.replaceAll(" ", "-")}`,
    );
    const noMatchReply = Promise.withResolvers<void>();
    const calls: IssueListInput[] = [];
    using _notes = answerRpc(WS_METHODS.issuesList, (input: IssueListInput) => {
      calls.push(input);
      return input.query === "unavailable"
        ? Effect.promise(() => noMatchReply.promise).pipe(Effect.as(issueAnswer([])))
        : Effect.succeed(issueAnswer([releaseNote, calendarNote]));
    });
    const pathQueries: string[] = [];
    using _files = answerRpc(
      WS_METHODS.projectsSearchEntries,
      (input: ProjectSearchEntriesInput) => {
        pathQueries.push(input.query);
        return Effect.succeed({
          entries: [{ kind: "file", path: "release.ts" }],
          truncated: false,
        });
      },
    );
    await environment.load();
    // AppRoot owns the application router.
    await using _screen = await render(<AppRoot router={environment.router} />, { router: false });
    await userEvent.click(environment.editor);
    using _timers = fakeTimers();
    await insertText("See @release");
    await act(() => vi.advanceTimersByTimeAsync(200));
    await expect.element(noteOption(releaseNote.title)).toBeVisible();
    await expect.element(noteOption(calendarNote.title)).toBeVisible();
    await expect.element(noteOption("release.ts")).toBeVisible();
    const initialFileQueries = pathQueries.slice();
    expect(initialFileQueries).toEqual(["release"]);
    await userEvent.keyboard(" ");
    await expect.element(noteOption(releaseNote.title)).toBeVisible();
    await expect.element(noteOption(calendarNote.title)).toBeVisible();

    const word = outcome === "finds no match" ? "unavailable" : "CHECKLIST";
    await insertText(word);
    await act(() => vi.advanceTimersByTimeAsync(200));
    if (outcome === "finds no match") {
      await vi.waitFor(() => expect(calls.at(-1)?.query).toBe("unavailable"));
      expect(commandDrawer()).toBeNull();
      await act(() => noMatchReply.resolve());
      await vi.waitFor(() => expect(commandDrawer()).toBeNull());
      expect(environment.editor.element().textContent).toBe("See @release unavailable");
      // One more word is searched before the search ends.
      await insertText(" documentation");
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(environment.editor.element().textContent).toBe(
        "See @release unavailable documentation",
      );
      expect(commandDrawer()).toBeNull();
      // Advancing the timers can return before the searches they start are sent.
      await vi.waitFor(() => {
        expect(calls.at(-1)?.query).toBe("documentation");
        expect(pathQueries[1]).toBe("release unavailable");
      });
      const settledCalls = calls.length;
      const settledFileQueries = pathQueries.length;
      await insertText(" today");
      await act(() => vi.advanceTimersByTimeAsync(200));
      expect(commandDrawer()).toBeNull();
      expect(calls).toHaveLength(settledCalls);
      expect(pathQueries).toHaveLength(settledFileQueries);
    } else {
      await expect.element(noteOption(releaseNote.title)).toBeVisible();
      await expect.element(noteOption(calendarNote.title)).not.toBeInTheDocument();
      await expect.element(noteOption("release.ts")).not.toBeInTheDocument();
      await userEvent.keyboard(outcome === "dismisses" ? "{Escape}" : "{Enter}");
      await vi.waitFor(() => expect(commandDrawer()).toBeNull());
      if (outcome === "selects") {
        await expect
          .element(environment.editor.getByText(releaseNote.title, { exact: true }))
          .toHaveAttribute("data-slot", "context-chip-label");
        expect(environment.editor.element().textContent?.trimEnd()).toBe(
          "See Tighten the release checklist",
        );
      } else {
        expect(environment.editor.element().textContent).toBe("See @release CHECKLIST");
        await insertText(" status");
        expect(environment.editor.element().textContent).toBe("See @release CHECKLIST status");
        expect(commandDrawer()).toBeNull();
      }
    }
    expect(outcome === "finds no match" ? pathQueries.slice(0, 2) : pathQueries).toEqual([
      "release",
      `release ${word}`,
    ]);
  },
);

it("offers a note that only a longer second word's search returns", async () => {
  using environment = installMentionEnvironment("second-word-mention");
  const olderNote: IssueListEntry = {
    ...releaseNote,
    key: "older",
    title: "Checklist for a retrospective",
  };
  using _notes = answerRpc(WS_METHODS.issuesList, (input: IssueListInput) =>
    Effect.succeed(issueAnswer(input.query === "retrospective" ? [olderNote] : [releaseNote])),
  );
  using _files = answerRpc(WS_METHODS.projectsSearchEntries, () =>
    Effect.succeed({ entries: [], truncated: false }),
  );
  await environment.load();
  // AppRoot owns the application router.
  await using _screen = await render(<AppRoot router={environment.router} />, { router: false });
  await userEvent.click(environment.editor);
  using _timers = fakeTimers();
  await insertText("See @checklist");
  await act(() => vi.advanceTimersByTimeAsync(200));
  await expect.element(noteOption(releaseNote.title)).toBeVisible();
  await userEvent.keyboard(" ");
  await expect.element(noteOption(releaseNote.title)).toBeVisible();
  await insertText("retrospective");
  expect(commandDrawer()).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(200));
  await expect.element(noteOption(olderNote.title)).toBeVisible();
  await expect.element(noteOption(releaseNote.title)).not.toBeInTheDocument();
});

it("keeps file suggestions when issues are unsupported and closes on Escape", async () => {
  using environment = installMentionEnvironment("unsupported-issues-mention", false);
  const requested = vi.fn(() => Effect.succeed(issueAnswer([releaseNote])));
  using _notes = answerRpc(WS_METHODS.issuesList, requested);
  using _files = keepFiles();
  await environment.load();
  // AppRoot owns the application router.
  await using _screen = await render(<AppRoot router={environment.router} />, { router: false });
  await userEvent.click(environment.editor);
  using _timers = fakeTimers();
  await insertText("@");
  await act(() => vi.advanceTimersByTimeAsync(200));
  await expect.element(noteOption("release.ts")).toBeVisible();
  await expect.element(drawer.getByText("Notes", { exact: true })).not.toBeInTheDocument();
  expect(requested).not.toHaveBeenCalled();
  await insertText("release.ts");
  await expect.element(noteOption("release.ts")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(commandDrawer()).toBeNull());
  expect(environment.editor.element().textContent).toBe("@release.ts");
  await userEvent.keyboard("{Control>}a{/Control}");
  await insertText("/model");
  await expect.element(page.getByRole("listbox", { name: "Commands", exact: true })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await vi.waitFor(() => expect(commandDrawer()).toBeNull());
  expect(environment.editor.element().textContent).toBe("/model");
});

function ProjectlessMenu() {
  const { items, isLoading } = useComposerMenuItems({
    composerTrigger: { kind: "path", query: "", rangeStart: 0, rangeEnd: 1 },
    environmentId: ENVIRONMENT_ID,
    linkedEnvironments: new Map(),
    gitCwd: "/workspace/render",
    activeThreadId: null,
    activeProjectId: null,
    pullRequestProjectId: null,
    pullRequestRepository: null,
    threadPullRequests: undefined,
    sideChatAvailable: false,
    sideChatDisabledReason: null,
    freshSessionAvailable: false,
    handoffAvailable: false,
    forkAvailable: false,
    secretAvailable: false,
    compactSlashCommandAvailable: false,
    slashCommandAtPromptStart: false,
    selectedProvider: ProviderDriverKind.make("codex"),
    selectedProviderSkills: [],
    selectedProviderSlashCommands: [],
    showSkillsInSlashMenu: false,
    workspaceSkillsScanning: false,
    questionAttachmentTarget: null,
    modelMentions: { instanceEntries: [], modelOptionsByInstance: new Map() },
  });
  return (
    <ComposerCommandMenu
      listId="projectless-suggestions"
      composerFormRef={{ current: null }}
      items={items}
      resolvedTheme="light"
      isLoading={isLoading}
      triggerKind="path"
      activeItemId={null}
      onHighlightedItemChange={() => {}}
      onSelect={() => {}}
      onDismiss={() => {}}
    />
  );
}

it("keeps file suggestions when the composer has no project in an issue-enabled environment", async () => {
  using environment = installMentionEnvironment("projectless-mention");
  const requested = vi.fn(() => Effect.succeed(issueAnswer([releaseNote])));
  using _notes = answerRpc(WS_METHODS.issuesList, requested);
  using _files = keepFiles();
  await environment.load();
  // AppRoot owns the application router.
  await using screen = await render(
    <>
      <AppRoot router={environment.router} />
      <AppAtomRegistryProvider>
        <ProjectlessMenu />
      </AppAtomRegistryProvider>
    </>,
    { router: false },
  );
  await expect.element(screen.getByRole("option", { name: "release.ts" })).toBeVisible();
  await expect.element(drawer.getByText("Notes", { exact: true })).not.toBeInTheDocument();
  expect(requested).not.toHaveBeenCalled();
});

it("highlights the note that leads the @ list, even when file rows arrived first", async () => {
  using environment = installMentionEnvironment("note-leads-highlight");
  const onboardingNote: IssueListEntry = {
    ...releaseNote,
    key: "onboarding-rework",
    displayKey: "onboarding-rework",
    title: "Plan the onboarding rework",
    url: "file:///notes/onboarding-rework.md",
  };
  using _notes = answerRpc(WS_METHODS.issuesList, (input: IssueListInput) =>
    Effect.succeed(issueAnswer(input.query === "onb" ? [onboardingNote] : [])),
  );
  using _files = answerRpc(WS_METHODS.projectsSearchEntries, () =>
    Effect.succeed({ entries: [{ kind: "file", path: "notes.ts" }], truncated: false }),
  );
  await environment.load();
  // AppRoot owns the application router.
  await using _screen = await render(<AppRoot router={environment.router} />, { router: false });
  await userEvent.click(environment.editor);
  await insertText("@onb");
  await expect.element(noteOption("notes.ts")).toBeVisible();
  await expect.element(noteOption(onboardingNote.title)).toBeVisible();

  const options = drawer.getByRole("option").elements();
  expect(options[0]).toBe(noteOption(onboardingNote.title).element());
  expect(options[0]?.getAttribute("aria-selected")).toBe("true");
  expect(noteOption("notes.ts").element().getAttribute("aria-selected")).toBe("false");

  await userEvent.keyboard("{Enter}");
  await expect
    .element(environment.editor.getByText(onboardingNote.title, { exact: true }))
    .toHaveAttribute("data-slot", "context-chip-label");
  expect(environment.editor.element().textContent?.trimEnd()).toBe(onboardingNote.title);
});

it("labels the file rows under the notes, with the notebook icon on note rows", async () => {
  using environment = installMentionEnvironment("files-heading");
  using _notes = answerRpc(WS_METHODS.issuesList, () => Effect.succeed(issueAnswer([releaseNote])));
  using _files = keepFiles();
  await environment.load();
  // AppRoot owns the application router.
  await using _screen = await render(<AppRoot router={environment.router} />, { router: false });
  await userEvent.click(environment.editor);
  await insertText("@");
  await expect.element(noteOption(releaseNote.title)).toBeVisible();
  await expect.element(drawer.getByText("Files", { exact: true })).toBeVisible();
  expect(
    noteOption(releaseNote.title).element().querySelector(".lucide-notebook-pen"),
  ).not.toBeNull();
  expect(noteOption(releaseNote.title).element().querySelector(".lucide-sticky-note")).toBeNull();
});

it("lists a note titled by its generated id as Untitled note in the @ menu", async () => {
  using environment = installMentionEnvironment("untitled-in-menu");
  const generated: IssueListEntry = {
    ...releaseNote,
    key: "2026-06-12-a1b2c3d4",
    displayKey: "2026-06-12-a1b2c3d4",
    title: "2026-06-12-a1b2c3d4",
    url: "file:///notes/2026-06-12-a1b2c3d4.md",
  };
  using _notes = answerRpc(WS_METHODS.issuesList, () => Effect.succeed(issueAnswer([generated])));
  using _files = keepFiles();
  await environment.load();
  // AppRoot owns the application router.
  await using _screen = await render(<AppRoot router={environment.router} />, { router: false });
  await userEvent.click(environment.editor);
  await insertText("@");
  await expect.element(noteOption("Untitled note")).toBeVisible();
  expect(drawer.element().textContent).not.toContain(generated.title);
});

it("closes the @ menu on a space after a query no note matched, so Enter sends", async () => {
  using environment = installMentionEnvironment("anchor-released", true, true);
  using _notes = answerRpc(WS_METHODS.issuesList, (input: IssueListInput) =>
    Effect.succeed(issueAnswer(input.query === undefined ? [releaseNote] : [])),
  );
  using _files = keepFiles();
  await environment.load();
  // AppRoot owns the application router.
  await using _screen = await render(<AppRoot router={environment.router} />, { router: false });
  await userEvent.click(environment.editor);
  await insertText("@");
  await expect.element(noteOption(releaseNote.title)).toBeVisible();
  await insertText("alice");
  await expect.element(noteOption(releaseNote.title)).not.toBeInTheDocument();
  await insertText(" ");
  await vi.waitFor(() => expect(commandDrawer()).toBeNull());
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([
      expect.objectContaining({ text: "@alice" }),
    ]),
  );
  expect(dispatchedCommands().map((command) => command.type)).not.toContain(
    "thread.model-selection.set",
  );
});

it("sends /handoff literally when the user attaches an image", async () => {
  using environment = installMentionEnvironment("handoff-image", false, true);
  using _mint = answerRpc(WS_METHODS.attachmentsCreateUploadUrl, () =>
    Effect.succeed({ attachmentId: "handoff-upload", relativeUrl: "/upload", expiresAt: 0 }),
  );
  using _verify = answerRpc(WS_METHODS.assetsCreateUrl, () =>
    Effect.succeed({ relativeUrl: "/handoff-upload", expiresAt: 0 }),
  );
  await environment.load();
  // AppRoot owns the application router.
  await using _screen = await render(<AppRoot router={environment.router} />, { router: false });
  using _status = vi.spyOn(XMLHttpRequest.prototype, "status", "get").mockReturnValue(200);
  using _send = vi.spyOn(XMLHttpRequest.prototype, "send").mockImplementation(function (
    this: XMLHttpRequest,
  ) {
    queueMicrotask(() => this.dispatchEvent(new ProgressEvent("load")));
  });
  const bytes = Uint8Array.from(
    atob(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    ),
    (character) => character.charCodeAt(0),
  );
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File([bytes], "handoff.png", { type: "image/png" }));
  await userEvent.click(environment.editor);
  environment.editor
    .element()
    .dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  await expect.element(page.getByRole("img", { name: "handoff.png" })).toBeVisible();
  await insertText("/handoff keep this image");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([
      expect.objectContaining({
        threadId: environment.threadId,
        text: "/handoff keep this image",
        attachments: [expect.objectContaining({ name: "handoff.png" })],
      }),
    ]),
  );
});

const handoffOption = () => page.getByRole("option", { name: /^\/handoff(?:\s|$)/ });

it("completes /handoff and dispatches its note even on a server without fresh sessions", async () => {
  using environment = installMentionEnvironment("handoff-note", false, true);
  const withoutFreshSessions = (config: ServerConfig): ServerConfig => ({
    ...config,
    environment: {
      ...config.environment,
      capabilities: { ...config.environment.capabilities, freshContext: false },
    },
  });
  const connect = fakeDriver.connect;
  using _driver = vi.spyOn(fakeDriver, "connect").mockImplementation((entry) =>
    connect(entry).pipe(
      Effect.map((lease) => ({
        ...lease,
        session: {
          ...lease.session,
          initialConfig: Effect.map(lease.session.initialConfig, withoutFreshSessions),
          subscribeServerConfig: () =>
            lease.session
              .subscribeServerConfig()
              .pipe(
                Stream.map((event) =>
                  event.type === "snapshot"
                    ? { ...event, config: withoutFreshSessions(event.config) }
                    : event,
                ),
              ),
        },
      })),
    ),
  );
  await environment.load();
  // AppRoot owns the application router.
  await using _screen = await render(<AppRoot router={environment.router} />, { router: false });
  await userEvent.click(environment.editor);
  await insertText("/");
  await expect.element(handoffOption()).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: /^\/clear(?:\s|$)/ }))
    .not.toBeInTheDocument();
  await insertText("hand");
  await expect.element(handoffOption()).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(handoffOption()).not.toBeInTheDocument();
  await expect.element(environment.editor).toHaveFocus();
  expect(environment.editor.element().textContent).toBe("/handoff ");
  expect(
    dispatchedCommands().filter(
      (command) => command.type === "message.dispatch" || command.type === "thread.fork",
    ),
  ).toEqual([]);

  await insertText("Finish the release.\nInclude the test results.");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    const messages = dispatchedCommands().filter((command) => command.type === "message.dispatch");
    expect(messages).toEqual([
      expect.objectContaining({
        threadId: environment.threadId,
        attachments: [],
        text: expect.stringContaining("t3_thread_fresh_handoff"),
      }),
    ]);
    expect(messages[0]!.text).toMatch(
      /\n\nNote from the user: Finish the release\.\nInclude the test results\.$/,
    );
  });
  expect(dispatchedCommands().map((command) => command.type)).not.toContain("thread.fork");
});

it("sends bare /handoff with no note and keeps an armed fresh session for the next message", async () => {
  using environment = installMentionEnvironment("handoff-bare", false, true);
  await environment.load();
  // AppRoot owns the application router.
  await using _screen = await render(<AppRoot router={environment.router} />, { router: false });
  const threadKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, environment.threadId));
  await act(() => armFreshSession(threadKey));
  const armed = readFreshSessionArm(threadKey);
  await userEvent.click(environment.editor);
  await insertText("/handoff ");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    const messages = dispatchedCommands().filter((command) => command.type === "message.dispatch");
    expect(messages).toEqual([
      expect.objectContaining({
        threadId: environment.threadId,
        attachments: [],
        text: expect.stringMatching(
          /^Hand this work off to a fresh thread.*\n[\s\S]*Do not continue the work here\.$/,
        ),
      }),
    ]);
    expect(messages[0]).not.toHaveProperty("freshContext");
  });
  expect(readFreshSessionArm(threadKey)).toBe(armed);
});

it.each([
  { name: "no-history", turns: 0, text: "/handoff" },
  { name: "inline", turns: 1, text: "Mention /handoff" },
  { name: "different-command", turns: 1, text: "/handoff-later" },
])("sends $name text literally", async ({ name, turns, text }) => {
  using environment = installMentionEnvironment(`handoff-${name}`, false, true, turns);
  await environment.load();
  // AppRoot owns the application router.
  await using _screen = await render(<AppRoot router={environment.router} />, { router: false });
  await userEvent.click(environment.editor);
  await insertText(text);
  await expect.element(handoffOption()).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter((command) => command.type === "message.dispatch")).toEqual([
      expect.objectContaining({ threadId: environment.threadId, text }),
    ]),
  );
});

const UNAVAILABLE = "Pull requests are not available for this project.";

function Composer() {
  const composerFormRef = useRef<HTMLFormElement>(null);
  const [open, setOpen] = useState(true);
  return (
    <div>
      <button type="button">Conversation</button>
      <form ref={composerFormRef}>
        <textarea aria-label="Message" defaultValue="#" />
      </form>
      {open && (
        <ComposerCommandMenu
          listId="composer-suggestions"
          composerFormRef={composerFormRef}
          items={[]}
          resolvedTheme="light"
          isLoading={false}
          triggerKind="pull-request"
          emptyStateText={UNAVAILABLE}
          activeItemId={null}
          onHighlightedItemChange={() => {}}
          onSelect={() => {}}
          onDismiss={() => setOpen(false)}
        />
      )}
    </div>
  );
}

it("closes on a click outside the drawer and the composer, and stays open on clicks inside them", async () => {
  await using _ = await render(<Composer />);
  const notice = page.getByText(UNAVAILABLE);

  await notice.click();
  await page.getByRole("textbox", { name: "Message" }).click();
  await expect.element(notice).toBeVisible();

  await page.getByRole("button", { name: "Conversation" }).click();
  await expect.element(notice).not.toBeInTheDocument();
});

it.each([
  ["an issue", "slow to answer"],
  ["an issue", "unreachable"],
  ["nothing", "slow to answer"],
  ["nothing", "unreachable"],
] as const)(
  "opens Issues on a saved list of %s while the environment is %s",
  async (held, environmentState) => {
    const tracker = { tracker: IssueTrackerKind.make("github"), host: "github.com" };
    const issue: IssueListEntry = { ...releaseNote, ...tracker, scope: "acme/widgets", key: "7" };
    const issues = held === "an issue" ? [issue] : [];
    const answer: IssueListResult = {
      ...issueAnswer(issues),
      trackers: [
        { ...tracker, projectCount: 1, configured: true, capabilities: null, detail: null },
      ],
    };
    using _environment = installMentionEnvironment("saved-issues");
    await clearSavedQueries();
    const row = page.getByText(issue.title, { exact: true });
    const empty = page.getByText("No issues under these filters.", { exact: true });
    {
      using _list = answerRpc(WS_METHODS.issuesList, () => Effect.succeed(answer));
      await using _firstStart = await openApp("/issues");
      await expect.element(issues.length > 0 ? row : empty).toBeVisible();
      await vi.waitFor(async () =>
        expect(await onSavedQueries("readonly", (store) => store.getAllKeys())).toContainEqual(
          expect.stringContaining("environment-data:issues:list"),
        ),
      );
    }
    appAtomRegistry.reset();

    let reads = 0;
    using _list = answerRpc(WS_METHODS.issuesList, () => {
      reads += 1;
      return Effect.never;
    });
    using _connection = environmentState === "unreachable" ? await dropConnection() : null;
    await using _secondStart = await openApp("/issues");
    if (environmentState === "slow to answer") await vi.waitFor(() => expect(reads).toBe(1));
    if (issues.length > 0) {
      await expect.element(row).toBeVisible();
    } else if (environmentState === "slow to answer") {
      await expect.element(page.getByRole("status", { name: "Loading issues" })).toBeVisible();
    } else {
      await expect.element(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
    }
    await expect.element(empty).not.toBeInTheDocument();
  },
);

it("labels what is written in a GitLab chat and sends each label as the link it stands for", async () => {
  appAtomRegistry.reset();
  await page.viewport(1400, 900);
  const thread = threadWithHistory("link-labels", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    capabilities: { pullRequests: true },
    repositoryIdentity: {
      canonicalKey: "gitlab.com/acme/shop",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://gitlab.com/acme/shop.git",
      },
      provider: SourceControlProviderKind.make("gitlab"),
      owner: "acme",
      name: "shop",
      displayName: "acme/shop",
    },
  });
  const project = "https://gitlab.com/acme/shop/-";
  const previews = vi.fn(({ number }: { readonly number: number }) =>
    Effect.succeed({
      projectId: PROJECT_ID,
      repository: "acme/shop",
      number,
      title: "Keep the cart after sign-in",
      url: `${project}/merge_requests/${number}`,
      author: null,
      state: "merged",
      isDraft: false,
      createdAt: today,
    }),
  );
  using _previews = answerRpc(WS_METHODS.pullRequestsPreview, previews);
  const pipelines = vi.fn(() => Effect.succeed({ status: "failure" }));
  using _pipelines = answerRpc(WS_METHODS.pullRequestsPipelineStatus, pipelines);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);

  await userEvent.keyboard("Why did !546 end with ");
  await act(async () => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", `${project}/pipelines/31`);
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, cancelable: true, bubbles: true }),
      );
  });
  const mergeRequest = { name: "!546, Merged: Keep the cart after sign-in", exact: true };
  await expect.element(editor.getByRole("link", mergeRequest)).toBeVisible();
  await expect.element(editor.getByRole("link", { name: "Pipeline failed" })).toBeVisible();

  await userEvent.keyboard("{Enter}");
  await expect.element(editor).toHaveTextContent("");
  await vi.waitFor(() =>
    expect(JSON.stringify(dispatchedCommands())).toContain(
      `Why did [!546](${project}/merge_requests/546) end with [Pipeline 31](${project}/pipelines/31)`,
    ),
  );
  await expect.element(page.getByRole("link", mergeRequest)).toBeVisible();
  await expect.element(page.getByRole("link", { name: "Pipeline failed" })).toBeVisible();
  expect(previews).toHaveBeenCalledOnce();
  expect(pipelines).toHaveBeenCalledOnce();
});

it("labels a pasted GitHub pull request and asks GitHub about it only when it is pointed at", async () => {
  appAtomRegistry.reset();
  await page.viewport(1400, 900);
  const thread = threadWithHistory("github-label", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    capabilities: { pullRequests: true },
    repositoryIdentity: {
      canonicalKey: "github.com/acme/shop",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/shop.git",
      },
      provider: SourceControlProviderKind.make("github"),
      owner: "acme",
      name: "shop",
      displayName: "acme/shop",
    },
  });
  const url = "https://github.com/acme/docs/pull/12";
  const previews = vi.fn(() =>
    Effect.succeed({
      projectId: PROJECT_ID,
      repository: "acme/docs",
      number: 12,
      title: "Explain the new cart",
      url,
      author: null,
      state: "merged",
      isDraft: false,
      createdAt: today,
    }),
  );
  using _previews = answerRpc(WS_METHODS.pullRequestsPreview, previews);
  await using _app = await openApp(`/${ENVIRONMENT_ID}/${thread.id}`);
  const editor = page.getByRole("textbox", { name: `Message ${thread.title}`, exact: true });
  await userEvent.click(editor);
  await act(async () => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", url);
    editor
      .element()
      .dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, cancelable: true, bubbles: true }),
      );
  });
  const label = { name: "docs#12", exact: true };
  await expect.element(editor.getByRole("link", label)).toBeVisible();
  await userEvent.keyboard("is ready{Enter}");
  await expect.element(editor).toHaveTextContent("");
  await vi.waitFor(() =>
    expect(JSON.stringify(dispatchedCommands())).toContain(`[docs#12](${url}) is ready`),
  );
  const sent = page.getByRole("link", label);
  await expect.element(sent).toBeVisible();
  expect(previews).not.toHaveBeenCalled();

  await sent.hover();
  await expect.element(page.getByText("Explain the new cart")).toBeVisible();
  expect(previews).toHaveBeenCalledOnce();

  await sent.click({ button: "right" });
  await expect.element(page.getByText("Link to thread", { exact: true })).toBeVisible();
  expect(useRightPanelStore.getState().byThreadKey).toEqual({});
});
