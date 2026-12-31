import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render, act } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { useCommandPaletteStore } from "../commandPaletteStore";
import { LAST_USED_PROJECT_STORAGE_KEY } from "../hooks/useHandleNewThread";
import { removeLocalStorageItem } from "../hooks/useLocalStorage";
import { makeThreadFixture } from "../test-fixtures";
import type { Project, Thread } from "../types";
import { CommandPalette } from "./CommandPaletteHost";
import { filterCommandPaletteGroups } from "./CommandPalette.logic";
import type { CoordinatorProfile } from "@t3tools/contracts/coordinator";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { RegistryContext } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { slackEnvironment } from "../state/slack";
import Sidebar from "./Sidebar";
import { SidebarChromeFooter } from "./sidebar/SidebarChrome";
import { isSidebarUtilityPage, startMainAppLocationTracking } from "./sidebar/mainAppLocation";
import { SidebarProvider } from "./ui/sidebar";

const entities = vi.hoisted(() => ({
  slackEnvironmentId: null as EnvironmentId | null,
  coordinatorHomes: [] as Array<{
    environmentId: EnvironmentId;
    threadId: ThreadId;
    profile: CoordinatorProfile | null;
  }>,
  projects: [] as ReadonlyArray<Project>,
  threads: [] as ReadonlyArray<Thread>,
  activeThread: undefined as Thread | undefined,
  handleNewThread: vi.fn(async () => undefined),
  preloadThreadPullRequestsPanel: vi.fn(),
}));
const inbox = vi.hoisted(() => {
  const empty = {
    needsYou: 0,
    readyCount: 0,
    questions: [],
    parked: [],
    problems: [],
    loading: [],
  };
  return { empty, view: empty };
});
const waitingChats = vi.hoisted(
  (): Array<{
    listedCount: number;
    ask: { kind: "question" };
    thread: { environmentId: string; id: string };
  }> => [],
);
vi.mock("./needsYou/useQuestionInbox", () => ({ useQuestionInbox: () => inbox }));
vi.mock("./needsYou/useWaitingChats", () => ({ useWaitingChats: () => waitingChats }));
vi.mock("./CommandPalette.logic", { spy: true });
vi.mock("./chat/rightPanelSurfacePreload", async (original) => ({
  ...(await original<typeof import("./chat/rightPanelSurfacePreload")>()),
  preloadThreadPullRequestsPanel: entities.preloadThreadPullRequestsPanel,
}));

vi.mock("./coordinator/useCoordinator", async (original) => ({
  ...(await original<typeof import("./coordinator/useCoordinator")>()),
  useCoordinatorHomes: () => entities.coordinatorHomes,
  useCoordinatorThreadIds: () =>
    new Map(
      entities.coordinatorHomes.map(({ environmentId, threadId }) => [environmentId, threadId]),
    ),
}));

vi.mock("../state/server", async (original) => {
  const actual = await original<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const { THREAD_JUMP_KEYBINDING_COMMANDS } = await import("@t3tools/contracts/keybindings");
  // The default jump bindings are desktop-only; these hold in the browser too.
  const jumpBindings = compileResolvedKeybindingsConfig(
    THREAD_JUMP_KEYBINDING_COMMANDS.map((command, index) => ({
      key: `mod+${index + 1}`,
      command,
    })),
  );
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(jumpBindings) };
});

vi.mock("../hooks/useHandleNewThread", async (original) => {
  const actual = await original<typeof import("../hooks/useHandleNewThread")>();
  return {
    ...actual,
    useHandleNewThread: () => ({
      ...actual.useHandleNewThread(),
      activeThread: entities.activeThread,
      handleNewThread: entities.handleNewThread,
    }),
  };
});

vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => entities.projects,
  useQuietThreadShells: () => entities.threads,
  useVisibleThreadShells: () => entities.threads,
  usePaletteThreadShells: () => entities.threads,
  readVisibleThreadShells: () => entities.threads,
  useServerConfigs: () =>
    new Map([
      [
        EnvironmentId.make("local"),
        { environment: { capabilities: {} }, settings: DEFAULT_SERVER_SETTINGS },
      ],
    ]),
}));

vi.mock("./slack/page/useSlackPageEnvironmentId", () => ({
  useSlackPageEnvironmentId: () => entities.slackEnvironmentId,
}));

function setup(state: Partial<typeof entities> = {}) {
  // Earlier browser test files share this origin's localStorage; a remembered project
  // that is not listed here hides the default "New thread in <project>" row.
  removeLocalStorageItem(LAST_USED_PROJECT_STORAGE_KEY);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  entities.slackEnvironmentId = state.slackEnvironmentId ?? null;
  entities.coordinatorHomes = state.coordinatorHomes ?? [];
  entities.projects = state.projects ?? [];
  entities.threads = state.threads ?? [];
  entities.activeThread = state.activeThread;
  entities.handleNewThread.mockClear();
  entities.preloadThreadPullRequestsPanel.mockClear();
}

function setupThreadWithLinkedPullRequest() {
  const thread = makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    pullRequests: [
      {
        host: "github.com",
        repository: "acme/app",
        number: 1,
        url: "https://github.com/acme/app/pull/1",
        source: "manual",
        linkedAt: "2026-03-01T00:00:00.000Z",
        snapshot: null,
        stack: null,
      },
    ],
  });
  setup({ threads: [thread], activeThread: thread });
}

function makeProject(title: string): Project {
  return {
    id: ProjectId.make(title),
    environmentId: EnvironmentId.make("local"),
    title,
    workspaceRoot: `/work/${title}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    scripts: [],
  };
}

/** Newest first, so `alpha N` is the Nth search result. */
function makeSearchableThreads(count: number) {
  return Array.from({ length: count }, (_, index) =>
    makeThreadFixture({
      id: ThreadId.make(`alpha-${index}`),
      environmentId: EnvironmentId.make("local"),
      title: `alpha ${index}`,
      updatedAt: new Date(Date.UTC(2026, 2, 1, 0, count - index)).toISOString(),
    }),
  );
}

describe("CommandPalette open intents", () => {
  it("finds both coordinator destinations and hides their conversation results", async () => {
    const local = EnvironmentId.make("local");
    const remote = EnvironmentId.make("remote");
    const threadId = ThreadId.make("coordinator");
    const profile: CoordinatorProfile = {
      name: "Work",
      scope: { patterns: [], unmatched: true },
      providerInstanceId: "codex",
      model: "gpt-6",
      dailyBudgetUsd: 10,
      createdAt: "2026-12-14T13:47:00.000Z",
    };
    setup({
      coordinatorHomes: [
        { environmentId: local, threadId, profile: { ...profile, name: "Personal" } },
        { environmentId: remote, threadId, profile },
      ],
      threads: [
        makeThreadFixture({
          environmentId: local,
          id: threadId,
          title: "Coordinator conversation",
        }),
        makeThreadFixture({
          environmentId: remote,
          id: threadId,
          title: "Coordinator conversation",
        }),
      ],
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "coordinator" });
    await expect
      .element(page.getByRole("option", { name: /Open Personal coordinator/ }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole("option", { name: /Coordinator conversation/ }))
      .not.toBeInTheDocument();
    await page.getByRole("option", { name: /Open Work coordinator/ }).click();
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe("/coordinator/remote"),
    );
  });

  it.each([
    { needsYou: 4, chats: 1, count: "5" },
    { needsYou: 0, chats: 1, count: "1" },
    { needsYou: 0, chats: 0, count: "" },
  ])("shows $count beside Needs you, as the sidebar does", async ({ needsYou, chats, count }) => {
    setup();
    inbox.view = { ...inbox.empty, needsYou, readyCount: 2 };
    waitingChats.push(
      ...Array.from({ length: chats }, (_, index) => ({
        listedCount: 0,
        ask: { kind: "question" as const },
        thread: { environmentId: "local", id: `waiting-${index}` },
      })),
    );
    using stack = new DisposableStack();
    stack.defer(() => {
      inbox.view = inbox.empty;
      waitingChats.length = 0;
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "needs you" });
    const option = page.getByRole("option", { name: /Needs you/ });
    await expect.element(option).toBeVisible();
    expect(option.element().textContent).toBe(`Needs you${count && ` ${count}`}`);
    await option.click();
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/needs-you"));

    openCommandPalette({ query: "ready to try" });
    await page.getByRole("option", { name: "Ready to try 2" }).click();
    await vi.waitFor(() => expect(screen.router?.state.location.hash).toBe("ready-to-try"));
  });

  it("opens a searched project's latest listed thread, not a newer subagent, delegated task, or parked thread", async () => {
    const environmentId = EnvironmentId.make("local");
    const projectId = ProjectId.make("acme");
    const parentId = ThreadId.make("parent");
    const delegatedId = ThreadId.make("delegated");
    setup({
      projects: [
        {
          id: projectId,
          environmentId,
          title: "Acme",
          workspaceRoot: "/work/acme",
          repositoryIdentity: null,
          defaultModelSelection: null,
          createdAt: "2026-03-01T00:00:00.000Z",
          updatedAt: "2026-03-01T00:00:00.000Z",
          scripts: [],
        },
      ],
      threads: [
        makeThreadFixture({
          id: parentId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-02T00:00:00.000Z",
        }),
        makeThreadFixture({
          id: ThreadId.make("subagent"),
          environmentId,
          projectId,
          updatedAt: "2026-03-03T00:00:00.000Z",
          lineage: {
            rootThreadId: parentId,
            parentThreadId: parentId,
            relationshipToParent: "subagent",
          },
        }),
        makeThreadFixture({
          id: delegatedId,
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-04T00:00:00.000Z",
          delegatedFrom: {
            environmentId,
            threadId: parentId,
            title: "Parent",
          },
        }),
        makeThreadFixture({
          id: ThreadId.make("settled"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-05T00:00:00.000Z",
          settledOverride: "settled",
        }),
        makeThreadFixture({
          id: ThreadId.make("snoozed"),
          environmentId,
          projectId,
          latestUserMessageAt: "2026-03-06T00:00:00.000Z",
          snoozedUntil: "2999-01-01T00:00:00.000Z",
        }),
      ],
    });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Acme" });
    await page.getByRole("option", { name: /Acme/ }).first().click();

    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/parent"));
  });

  it("numbers filtered New thread in... rows from 1 and jumps to them", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ open: "new-thread-in" });
    await userEvent.fill(page.getByPlaceholder("Search..."), "li");
    await expect.element(page.getByRole("option", { name: /server/ })).not.toBeInTheDocument();
    await expect.element(page.getByRole("option", { name: /lima/ })).toMatchTextContent("Ctrl1");
    await userEvent.keyboard("{Control>}1{/Control}");

    await vi.waitFor(() =>
      expect(entities.handleNewThread).toHaveBeenCalledWith({
        environmentId: EnvironmentId.make("local"),
        projectId: ProjectId.make("lima"),
      }),
    );
  });

  it("lets Shift+Home and Shift+End select text in the search input", async () => {
    setup({ projects: [makeProject("server"), makeProject("lima")] });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "lima" });
    const input = page.getByRole("combobox");
    await expect.element(input).toHaveValue("lima");
    await expect.element(page.getByRole("option", { name: /lima/ }).first()).toBeVisible();
    const element = input.element() as HTMLInputElement;
    element.setSelectionRange(4, 4);

    await userEvent.keyboard("{Shift>}{Home}{/Shift}");
    expect([element.selectionStart, element.selectionEnd]).toEqual([0, 4]);

    element.setSelectionRange(0, 0);
    await userEvent.keyboard("{Shift>}{End}{/Shift}");
    expect([element.selectionStart, element.selectionEnd]).toEqual([0, 4]);
  });

  it("shows the environment label on scratch threads without a project", async () => {
    const environmentId = EnvironmentId.make("remote");
    setup({
      projects: [],
      threads: [
        makeThreadFixture({
          id: ThreadId.make("scratch-thread"),
          environmentId,
          projectId: ProjectId.make("missing-scratch-project"),
          title: "Scratchpad investigation",
          branch: null,
        }),
      ],
    });
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({ query: "Scratchpad" });

    const option = page.getByRole("option", { name: /Scratchpad investigation/ });
    await expect.element(option).toBeVisible();
    await expect.element(option.getByText("Remote")).toBeVisible();
  });

  it.each([
    { label: "Open Slack", query: "slack", pathname: "/slack" },
    { label: "Open board", query: "board", pathname: "/board" },
  ])("navigates to $pathname from the palette", async ({ label, query, pathname }) => {
    setup();
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ query });
    await page.getByRole("option", { name: label, exact: true }).click();
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(pathname));
  });

  it("preloads the linked items panel when hover after typing highlights its row", async () => {
    setupThreadWithLinkedPullRequest();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await userEvent.fill(page.getByRole("combobox"), "linked");
    const option = page.getByRole("option", { name: /Show linked items/ });
    await option.hover();

    await expect.element(option).toHaveAttribute("data-highlighted");
    expect(entities.preloadThreadPullRequestsPanel).toHaveBeenCalled();
  });

  it("highlights the first row after typing, and one ArrowDown reaches and preloads the second", async () => {
    setupThreadWithLinkedPullRequest();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

    openCommandPalette({});
    await userEvent.fill(page.getByRole("combobox"), "stack");
    const rows = page.getByRole("option");
    await expect.element(rows.nth(1)).toMatchTextContent("Show linked items");
    await expect.element(rows.first()).toHaveAttribute("data-active");
    expect(entities.preloadThreadPullRequestsPanel).not.toHaveBeenCalled();
    await userEvent.keyboard("{ArrowDown}");

    await expect.element(rows.nth(1)).toHaveAttribute("data-active");
    await expect.element(rows.first()).not.toHaveAttribute("data-active");
    expect(entities.preloadThreadPullRequestsPanel).toHaveBeenCalled();
  });

  it("moves the highlight without filtering again, and Enter opens the row it reached", async () => {
    setup({ threads: makeSearchableThreads(20) });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);

    // Typing would leave a debounced message search to land among the moves.
    openCommandPalette({ query: "alpha" });
    const rows = page.getByRole("option", { name: /alpha/ });
    // The first move also records that the user reached the results.
    await rows.nth(1).hover();
    await expect.element(rows.nth(1)).toHaveAttribute("data-active");

    const filterPasses = vi.mocked(filterCommandPaletteGroups);
    filterPasses.mockClear();
    await rows.nth(2).hover();
    await expect.element(rows.nth(2)).toHaveAttribute("data-active");
    await userEvent.keyboard("{ArrowDown>15/}");

    const active = page.getByRole("option", { name: /alpha 17/ });
    await expect.element(active).toHaveAttribute("data-active");
    await expect.element(active).toBeInViewport();
    expect(document.querySelectorAll('[role="option"][data-active]')).toHaveLength(1);
    expect(filterPasses.mock.calls.length, "redundant palette filter passes").toBe(0);

    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/local/alpha-17"));
  });

  it.each([
    { name: "opens the typed thread", text: "alpha 7", opens: "/local/alpha-7" },
    {
      name: "keeps a mouse choice that still matches",
      settled: "alpha",
      text: "alpha 1",
      hover: /alpha 12/,
      opens: "/local/alpha-12",
    },
  ])("Enter before the rows follow the text $name", async (row) => {
    const { settled = "", text, hover, opens } = row;
    setup({ projects: [makeProject("server")], threads: makeSearchableThreads(20) });
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);
    openCommandPalette({ query: settled });
    const oldRow = page.getByRole("option", { name: hover ?? /New thread in server/ });
    await expect.element(oldRow).toBeVisible();
    const oldRowElement = oldRow.element();

    // One task: the browser gets no chance to render the deferred rows between the events.
    const input = page.getByRole("combobox").element() as HTMLInputElement;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setValue.call(input, text);
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    if (hover) oldRowElement.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );

    await expect.element(oldRow).not.toBeInTheDocument();
    expect(entities.handleNewThread).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(opens));
  });

  it.each([
    ["MacIntel", "Meta"],
    ["Linux x86_64", "Control"],
  ])(
    "%s copy prefers selected search text over the highlighted thread",
    async (platform, modifier) => {
      using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      // Its linked PR must not replace the thread the user picked.
      setupThreadWithLinkedPullRequest();
      const others = makeSearchableThreads(2);
      const picked = { ...entities.threads[0]!, title: "alpha linked" };
      entities.threads = [...others, picked];
      entities.activeThread = others[0];
      using write = vi.spyOn(navigator.clipboard, "write").mockResolvedValue();
      await using _screen = await render(<CommandPalette>{null}</CommandPalette>);

      openCommandPalette({ query: "alpha" });
      const linked = page.getByRole("option", { name: /alpha linked/ });
      await linked.hover();
      await expect.element(linked).toHaveAttribute("data-active");
      await expect.element(page.getByText("Copy thread", { exact: true })).toBeVisible();
      const input = page.getByRole("combobox").element() as HTMLInputElement;

      input.setSelectionRange(1, 1);
      await userEvent.keyboard("{Shift>}{ArrowRight>3/}{/Shift}");
      await expect.element(page.getByText("Copy thread", { exact: true })).not.toBeInTheDocument();
      const copy = new KeyboardEvent("keydown", {
        key: "c",
        metaKey: modifier === "Meta",
        ctrlKey: modifier === "Control",
        bubbles: true,
        cancelable: true,
      });
      expect(input.dispatchEvent(copy)).toBe(true);
      expect(window.getSelection()?.toString()).toBe("lph");
      expect(write).not.toHaveBeenCalled();
      expect(useCommandPaletteStore.getState().open).toBe(true);

      await userEvent.keyboard("{ArrowRight}");
      await expect.element(page.getByText("Copy thread", { exact: true })).toBeVisible();
      await userEvent.keyboard(`{${modifier}>}c{/${modifier}}`);
      await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
      const copied = await write.mock.calls[0]![0][0]!.getType("text/plain");
      expect(await copied.text()).toContain(`/local/${picked.id}`);
      expect(useCommandPaletteStore.getState().open).toBe(false);
    },
  );
});

vi.mock("./slack/page/useSlackPageEnvironmentId", () => ({
  useSlackPageEnvironmentId: () => entities.slackEnvironmentId,
}));

describe("sidebar inbox and utility pages", () => {
  it("renders the inbox thread list with Slack and Board in its footer", async () => {
    const project = makeProject("acme-app");
    const thread = makeThreadFixture({
      environmentId: project.environmentId,
      projectId: project.id,
      title: "Checkout retries",
      settledOverride: "active",
    });
    setup({ projects: [project], threads: [thread] });
    const previousSettings = getClientSettings();
    using settings = new DisposableStack();
    settings.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...previousSettings, boringSidebarEnabled: false });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await expect
      .element(screen.getByTestId("sidebar-row-card").filter({ hasText: thread.title }))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Slack", exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Board", exact: true })).toBeVisible();
  });

  it.each([
    { state: "no environment", environmentId: null, count: 7, label: "Slack", text: "" },
    {
      state: "zero unseen",
      environmentId: EnvironmentId.make("local"),
      count: 0,
      label: "Slack",
      text: "",
    },
    {
      state: "one unseen",
      environmentId: EnvironmentId.make("local"),
      count: 1,
      label: "Slack, 1 new",
      text: "1",
    },
    {
      state: "several unseen",
      environmentId: EnvironmentId.make("local"),
      count: 12,
      label: "Slack, 12 new",
      text: "12",
    },
    {
      state: "the display limit",
      environmentId: EnvironmentId.make("local"),
      count: 99,
      label: "Slack, 99 new",
      text: "99",
    },
    {
      state: "above the display limit",
      environmentId: EnvironmentId.make("local"),
      count: 100,
      label: "Slack, 100 new",
      text: "99+",
    },
  ])("shows the Slack entry with $state", async ({ environmentId, count, label, text }) => {
    setup({ slackEnvironmentId: environmentId });
    const selectedCount = Atom.make(count);
    const otherCount = Atom.make(35);
    using _unseenCount = vi
      .spyOn(slackEnvironment, "unseenCount")
      .mockImplementation((id) => (id === environmentId ? selectedCount : otherCount));

    await using screen = await render(
      <SidebarProvider>
        <SidebarChromeFooter />
      </SidebarProvider>,
    );
    const slack = screen.getByRole("button", { name: label, exact: true });
    await expect.element(slack).toBeVisible();
    expect(slack.element().textContent).toBe(text);
  });

  it("updates the Slack count as unseen messages arrive and are read", async () => {
    setup({ slackEnvironmentId: EnvironmentId.make("local") });
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    const unseenCount = Atom.make(0);
    using _unseenCount = vi.spyOn(slackEnvironment, "unseenCount").mockReturnValue(unseenCount);
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <SidebarProvider>
          <SidebarChromeFooter />
        </SidebarProvider>
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByRole("button", { name: "Slack", exact: true })).toBeVisible();
    await act(() => registry.set(unseenCount, 2));
    const slack = screen.getByRole("button", { name: "Slack, 2 new", exact: true });
    await expect.element(slack).toBeVisible();
    expect(slack.element().textContent).toBe("2");
    await act(() => registry.set(unseenCount, 0));
    const cleared = screen.getByRole("button", { name: "Slack", exact: true });
    await expect.element(cleared).toBeVisible();
    expect(cleared.element().textContent).toBe("");
  });

  it.each([
    { label: "Slack", pathname: "/slack" },
    { label: "Board", pathname: "/board" },
  ])("returns to the inbox from $pathname", async ({ label, pathname }) => {
    setup();
    await using screen = await render(
      <SidebarProvider>
        <SidebarChromeFooter />
      </SidebarProvider>,
    );
    const router = screen.router!;
    using _tracking = { [Symbol.dispose]: startMainAppLocationTracking(router) };

    await screen.getByRole("button", { name: label, exact: true }).click();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe(pathname));
    await screen.getByRole("button", { name: "Back", exact: true }).click();
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/"));
  });

  it.each([
    ["/workflows", true],
    ["/issues", true],
    ["/pull-requests", true],
    ["/projects/local/project", true],
    ["/slack/settings", false],
    ["/boardwalk", false],
    ["/", false],
    ["", false],
  ])("classifies the utility route %j as %s", (pathname, expected) => {
    expect(isSidebarUtilityPage(pathname)).toBe(expected);
  });
});
