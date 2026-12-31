import appCss from "../index.css?inline";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import { sortSettledThreads } from "@t3tools/client-runtime/state/thread-sort";
import * as shelfHooks from "../state/olderSettledShelf";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_CLIENT_SETTINGS, type ServerSettings, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { resolveSidebarRowLayout } from "./sidebar/sidebarRowLayout";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { useState } from "react";
import { act, fakeTimers, render, stubGlobal } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget, readThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { I18nProvider } from "../i18n/I18nProvider";
import { readEnvironmentServerConfigLoaded, readThreadShell, useProjects, useQuietThreadShells, useServerConfigEnvironmentIds, useThreadShell } from "../state/entities";
import { projectFaviconUrlAtom } from "../state/assets";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { useEnvironmentIdentities, readEnvironmentProviders, useConnectedEnvironmentIds, useEnvironment, usePrimaryEnvironmentId } from "../state/environments";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { useUiStateStore } from "../uiStateStore";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { SharedTooltipProvider } from "./ui/shared-tooltip";
import { SidebarProvider } from "./ui/sidebar";
import { threadFamilies } from "../state/threads";
import type { ChiefSnapshot } from "@t3tools/contracts/chief";
import type { CoordinatorProfile, CoordinatorSnapshot, CoordinatorThreadRecord, Fact } from "@t3tools/contracts/coordinator";
import type { LocalApi } from "@t3tools/contracts/ipc";
import type { PluginThreadCards } from "@t3tools/contracts/pluginCards";
import { Atom } from "effect/reactivity";
import { RegistryContext } from "@effect/atom-react";
import { Route as needsYouRoute } from "../routes/_chat.needs-you";
import { useDispatchDecisionCounts, useDispatchDecisionThreadKeys, useThreadCliSession } from "../pluginCards/live/liveAtoms";
import { usePluginThreadCards } from "../pluginCards/core/usePluginCards";
import { readLocalApi } from "../localApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { overseeThread, releaseThread } from "../rpc/coordinator";
import { toastManager } from "./ui/toast";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";


vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/assets", { spy: true });
vi.mock("@t3tools/client-runtime/state/thread-sort", { spy: true });
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock("../state/terminalSessions", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  const actual = await original();
  const settings = Atom.make<ServerSettings | null>(null).pipe(Atom.keepAlive);
  coordinatorTest.serverSettings = settings;
  return {
    ...actual,
    primaryServerKeybindingsAtom: Atom.make(keybindings),
    primaryServerSettingsAtom: Atom.make(
      (get) => get(settings) ?? get(actual.primaryServerSettingsAtom),
    ),
  };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: ({ hiddenDecisionCount = 0 }: { hiddenDecisionCount?: number }) => (
    <output data-testid="hidden-decision-count">{hiddenDecisionCount}</output>
  ),
}));

const inbox = vi.hoisted(() => {
  const empty = {
    needsYou: 0,
    readyCount: 0,
    olderTotal: 0,
    questionTotal: 0,
    unreadable: 0,
    questions: [] as ReadonlyArray<{ environmentId: string; id: string; threadId: string }>,
    ready: [],
    problems: [],
  };
  return { empty, view: empty, loading: [], failed: false, incomplete: false, skeleton: false };
});
vi.mock("./needsYou/useQuestionInbox", () => ({ useQuestionInbox: () => inbox }));
// Only the needs-you route renders the page, and that test is about which page it picks.
vi.mock("./needsYou/NeedsYouPage", () => ({ NeedsYouPage: () => <h1>Needs you page</h1> }));
vi.mock("../pluginCards/live/liveAtoms", { spy: true });
vi.mock("../pluginCards/core/usePluginCards", { spy: true });
type ChiefSnapshotResult = AsyncResult.AsyncResult<ChiefSnapshot, unknown>;
const chiefTest = vi.hoisted(() => ({
  snapshotAtom: null! as (id: EnvironmentId) => Atom.Writable<ChiefSnapshotResult>,
}));
vi.mock("../rpc/chief", async (original) => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const snapshotAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make<ChiefSnapshotResult>(AsyncResult.initial(true)).pipe(Atom.keepAlive),
  );
  chiefTest.snapshotAtom = snapshotAtom;
  return {
    ...(await original<typeof import("../rpc/chief")>()),
    chiefSnapshotAtomFamily: (input: { environmentId: EnvironmentId }) =>
      snapshotAtom(input.environmentId),
  };
});
type CoordinatorSnapshotResult = AsyncResult.AsyncResult<CoordinatorSnapshot, unknown>;
type CoordinatorConnectionResult = AsyncResult.AsyncResult<
  readonly [{ readonly phase: "connected" | "offline" }, Option.Option<never>]
>;

const coordinatorTest = vi.hoisted(() => ({
  serverSettings: null! as Atom.Writable<ServerSettings | null>,
  environments: null! as Atom.Writable<ReadonlyArray<EnvironmentId> | null>,
  snapshotAtom: null! as (id: EnvironmentId) => Atom.Writable<CoordinatorSnapshotResult>,
  connectionAtom: null! as (id: EnvironmentId) => Atom.Writable<CoordinatorConnectionResult>,
  commands: new Map<unknown, ReturnType<typeof vi.fn>>(),
}));

vi.mock("../state/presentation", async (original) => {
  const actual = await original<typeof import("../state/presentation")>();
  const { Atom } = await import("effect/reactivity");
  const ids = Atom.make<ReadonlyArray<EnvironmentId> | null>(null).pipe(Atom.keepAlive);
  coordinatorTest.environments = ids;
  return {
    ...actual,
    environmentSummaries: {
      ...actual.environmentSummaries,
      environmentIdsAtom: Atom.make(
        (get) => get(ids) ?? get(actual.environmentSummaries.environmentIdsAtom),
      ),
      connectedEnvironmentIdsAtom: Atom.make(
        (get) => get(ids) ?? get(actual.environmentSummaries.connectedEnvironmentIdsAtom),
      ),
    },
  };
});

vi.mock("@t3tools/client-runtime/state/runtime", async (original) => {
  const actual = await original<typeof import("@t3tools/client-runtime/state/runtime")>();
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const connectionAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make<CoordinatorConnectionResult>(AsyncResult.initial()).pipe(Atom.keepAlive),
  );
  coordinatorTest.connectionAtom = connectionAtom;
  return {
    ...actual,
    environmentConnectionAtom: (
      runtime: Parameters<typeof actual.environmentConnectionAtom>[0],
      id: EnvironmentId,
    ) =>
      Atom.make((get) => {
        const connection = get(connectionAtom(id));
        return connection._tag === "Initial"
          ? get(actual.environmentConnectionAtom(runtime, id))
          : connection;
      }),
  };
});

vi.mock("./coordinator/useCoordinator", async (original) => ({
  ...(await original<typeof import("./coordinator/useCoordinator")>()),
  useCoordinatorNow: () => new Date("2026-12-14T13:48:00.000Z"),
}));

vi.mock("../rpc/coordinator", async (original) => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const snapshotAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make<CoordinatorSnapshotResult>(AsyncResult.initial(true)).pipe(Atom.keepAlive),
  );
  coordinatorTest.snapshotAtom = snapshotAtom;
  return {
    ...(await original<typeof import("../rpc/coordinator")>()),
    coordinatorSnapshotAtomFamily: (input: { environmentId: EnvironmentId; input: object }) => {
      expect(input.input).toEqual({});
      return snapshotAtom(input.environmentId);
    },
  };
});
vi.mock("../state/use-atom-command", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/use-atom-command")>();
  return {
    ...actual,
    useAtomCommand: ((command: unknown, options: unknown) =>
      coordinatorTest.commands.get(command) ??
      (actual.useAtomCommand as (...args: ReadonlyArray<unknown>) => unknown)(
        command,
        options,
      )) as typeof actual.useAtomCommand,
  };
});
// The live plugin state comes over a connection these tests never open.
vi.mocked(useDispatchDecisionThreadKeys).mockReturnValue(new Set());
vi.mocked(useDispatchDecisionCounts).mockReturnValue(new Map());
vi.mocked(useThreadCliSession).mockReturnValue(null);

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("sidebar header new thread", () => {
  it.each([
    { mode: "normal", count: 2, shift: false, picker: true },
    { mode: "boring", count: 1, shift: false, picker: false },
  ] as const)("$mode sidebar, $count projects, shift=$shift: picker=$picker", async (scenario) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    const projects = [project("active"), project("idle")].slice(0, scenario.count);
    const currentProjectRef = {
      environmentId: projects[0]!.environmentId,
      projectId: projects[0]!.id,
    };
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: currentProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }), {
      modifiers: scenario.shift ? ["Shift"] : [],
    });

    if (scenario.picker) {
      expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
      expect(startThread).not.toHaveBeenCalled();
    } else {
      expect(openCommandPalette).not.toHaveBeenCalled();
      expect(startThread).toHaveBeenCalledExactlyOnceWith(currentProjectRef);
    }
  });
});

it("hides and restores an environment's threads and drafts from the project picker", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  const ui = useUiStateStore.getState();
  const drafts = useComposerDraftStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  stack.defer(() => useComposerDraftStore.setState(drafts, true));
  useUiStateStore.setState({ sidebarProjectScopeKeys: [], sidebarExcludedEnvironmentIds: [] });
  const local = project("web");
  const remote = { ...project("api"), environmentId: EnvironmentId.make("remote") };
  vi.mocked(useEnvironmentIdentities).mockReturnValue([
    { environmentId: local.environmentId, label: "Laptop" },
    { environmentId: remote.environmentId, label: "Studio" },
  ]);
  vi.mocked(useProjects).mockReturnValue([local, remote]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    threadShell(local.id, 0),
    { ...threadShell(remote.id, 1), environmentId: remote.environmentId },
  ]);
  stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
  const draftId = DraftId.make("studio-draft");
  drafts.setProjectDraftThreadId(scopeProjectRef(remote.environmentId, remote.id), draftId, {
    threadId: ThreadId.make("studio-thread"),
  });
  drafts.setPrompt(draftId, "Unsent on Studio");

  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  const draft = screen.getByTestId("sidebar-draft-row");
  const remoteThread = screen.getByText("Thread 1").first();
  await expect.element(draft).toBeInTheDocument();
  await expect.element(remoteThread).toBeInTheDocument();
  await screen.getByRole("combobox", { name: "Projects", exact: true }).click();
  await page.getByRole("button", { name: "All environments" }).click();
  await page.getByRole("checkbox", { name: "Studio" }).click();
  await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
  await expect.element(remoteThread).not.toBeInTheDocument();
  await expect.element(draft).not.toBeInTheDocument();
  await page.getByRole("checkbox", { name: "All environments" }).click();
  await expect.element(remoteThread).toBeInTheDocument();
  await expect.element(draft).toBeInTheDocument();
});

it("offers a way back when the environment filter hides every thread", async () => {
  using stack = new DisposableStack();
  const ui = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  const local = project("web");
  const remote = { ...project("api"), environmentId: EnvironmentId.make("remote") };
  useUiStateStore.setState({
    sidebarProjectScopeKeys: [],
    sidebarExcludedEnvironmentIds: [local.environmentId],
  });
  vi.mocked(useEnvironmentIdentities).mockReturnValue([
    { environmentId: local.environmentId, label: "Laptop" },
    { environmentId: remote.environmentId, label: "Studio" },
  ]);
  vi.mocked(useProjects).mockReturnValue([local, remote]);
  vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(local.id, 0)]);
  stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());

  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  await expect
    .element(screen.getByText("No threads in the selected environments"))
    .toBeInTheDocument();
  await screen.getByRole("button", { name: "Show all environments" }).click();
  await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
  expect(useUiStateStore.getState().sidebarExcludedEnvironmentIds).toEqual([]);
});

<<<<<<< ours
describe("sidebar empty state", () => {
  const sidebar = () => (
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>
  );
  const setup = (projects: Project[], threads: EnvironmentThreadShell[]) => {
    const stack = new DisposableStack();
    const ui = useUiStateStore.getState();
    stack.defer(() => useUiStateStore.setState(ui, true));
    useUiStateStore.setState({ sidebarProjectScopeKeys: [], sidebarExcludedEnvironmentIds: [] });
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    stack.defer(() => vi.mocked(useProjects).mockRestore());
    stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
    return stack;
  };

  it("offers to add a project when there is none", async () => {
    using _stack = setup([], []);
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(sidebar());

    await expect.element(screen.getByText("No projects yet")).toBeVisible();
    await screen.getByRole("button", { name: "Add project", exact: true }).last().click();
    expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "add-project" });
  });

  it("names a selected project that has no threads and returns to all projects", async () => {
    const empty = project("web");
    const busy = project("api");
    using _stack = setup([empty, busy], [threadShell(busy.id, 0)]);
    await using screen = await render(sidebar());

    await userEvent.click(screen.getByRole("combobox", { name: "Projects", exact: true }));
    await page.getByRole("option", { name: "web" }).click();
    await userEvent.keyboard("{Escape}");
    await expect.element(screen.getByText("No threads in web yet")).toBeVisible();
    await screen.getByRole("button", { name: "Show all projects" }).click();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
  });
||||||| base
=======
// regression: #33251 opening a thread outside the project filter reset it to All projects
it("keeps unrelated projects filtered out when a thread outside the filter opens", async () => {
  using stack = new DisposableStack();
  const ui = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(ui, true));
  const [filtered, opened, unrelated] = [project("web"), project("api"), project("docs")];
  useUiStateStore.setState({
    sidebarProjectScopeKeys: [`local:${filtered.workspaceRoot}`],
    sidebarExcludedEnvironmentIds: [],
  });
  const openedThread = threadShell(opened.id, 1);
  vi.mocked(useProjects).mockReturnValue([filtered, opened, unrelated]);
  vi.mocked(useQuietThreadShells).mockReturnValue([
    threadShell(filtered.id, 0),
    openedThread,
    threadShell(unrelated.id, 2),
  ]);
  vi.mocked(useThreadRouteTarget).mockReturnValue(null);
  stack.defer(() => vi.mocked(useProjects).mockRestore());
  stack.defer(() => vi.mocked(useQuietThreadShells).mockRestore());
  stack.defer(() => vi.mocked(useThreadRouteTarget).mockRestore());
  const routeReveal = { observedKey: null, pendingKey: null };
  const sidebar = () => (
    <SidebarProvider>
      <Sidebar routeReveal={routeReveal} />
    </SidebarProvider>
  );

  await using screen = await render(sidebar());
  await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
  await expect.element(screen.getByText("Thread 1")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Thread 2")).not.toBeInTheDocument();

  vi.mocked(useThreadRouteTarget).mockReturnValue({
    kind: "server",
    threadRef: scopeThreadRef(openedThread.environmentId, openedThread.id),
  });
  await screen.rerender(sidebar());
  await expect.element(screen.getByText("Thread 1").first()).toBeInTheDocument();
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).not.toEqual([]);
  await expect.element(screen.getByText("Thread 2")).not.toBeInTheDocument();
>>>>>>> theirs
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them
describe("sidebar numbered jumps", () => {
  it("numbers the unsent draft at the top before the threads below it", async () => {
    const initial = useComposerDraftStore.getState();
    using stack = new DisposableStack();
    stack.defer(() => useComposerDraftStore.setState(initial, true));
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    const thread = threadShell(web.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const draftId = DraftId.make("unsent-draft");
    initial.setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId, {
      threadId: ThreadId.make("unsent-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    initial.setPrompt(draftId, "Unsent prompt");

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const draftRow = screen.getByTestId("sidebar-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    await userEvent.keyboard("{Control>}");
    await expect.element(screen.getByText("Ctrl+1")).toBeVisible();
    await expect.element(draftRow.getByText("Ctrl+1")).toBeVisible();
    await expect.element(screen.getByText("Ctrl+2")).toBeVisible();
    await userEvent.keyboard("{/Control}");

    // Previous thread from the open thread steps up to the draft above it.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).not.toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
  });
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
  });
}

describe("sidebar render isolation", () => {
  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    threads.unshift(threadShell(activeProject.id, 100));
    // A real wall-clock minute tick mid-test re-renders every row and reads as a leak.
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);
    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(2);
    expect(rowRenders() - beforeHold, "rows without a jump hint re-rendered").toBe(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });

  it("reuses the sorted Settled shelf while only an active thread changes", async () => {
    const activeProject = project("active");
    const active = threadShell(activeProject.id, 0);
    const settled = Array.from({ length: 40 }, (_, index) => ({
      ...threadShell(activeProject.id, index + 1),
      settledOverride: "settled" as const,
      settledAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    }));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([active, ...settled]);
    await using _restore = {
      [Symbol.asyncDispose]: async () => {
        vi.mocked(useNowMinute).mockReset();
        vi.mocked(useProjects).mockReset();
        vi.mocked(useQuietThreadShells).mockReset();
      },
    };
    const ui = () => (
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    );
    await using screen = await render(ui());
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();

    const sortsBefore = vi.mocked(sortSettledThreads).mock.calls.length;
    const readsBefore = vi.mocked(useQuietThreadShells).mock.calls.length;
    for (let tick = 1; tick <= 5; tick += 1) {
      vi.mocked(useQuietThreadShells).mockReturnValue([
        { ...active, runningSubagentCount: tick },
        ...settled,
      ]);
      await screen.rerender(ui());
    }
    expect(vi.mocked(useQuietThreadShells).mock.calls.length - readsBefore).toBeGreaterThan(4);
    expect(
      vi.mocked(sortSettledThreads).mock.calls.length - sortsBefore,
      "redundant settled sorts while only an active thread changed",
    ).toBe(0);

    const resettled = { ...settled[0]!, settledAt: "2026-01-02T00:00:00.000Z" };
    vi.mocked(useQuietThreadShells).mockReturnValue([active, resettled, ...settled.slice(1)]);
    await screen.rerender(ui());
    const resorts = vi.mocked(sortSettledThreads).mock.results.slice(sortsBefore);
    expect(resorts).toHaveLength(1);
    expect(resorts[0]?.value[0]).toBe(resettled);
  });

  it("virtualizes a large projects menu, isolates thread rows, and defers offscreen and flyby favicons", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());

    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarProjectSortOrder: "manual" });

    const previousScopeKeys = useUiStateStore.getState().sidebarProjectScopeKeys;
    useUiStateStore.getState().setSidebarProjectScopeKeys([]);
    stack.defer(() => useUiStateStore.getState().setSidebarProjectScopeKeys(previousScopeKeys));

    const projects = Array.from({ length: 120 }, (_, index) =>
      project(`project-${String(index).padStart(3, "0")}`),
    );
    const threads = Array.from({ length: 4 }, (_, index) => threadShell(projects[0]!.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: projects[0]!.environmentId,
      threadId: threads[0]!.id,
    };

    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: projects[0]!.environmentId,
        projectId: projects[0]!.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    vi.mocked(projectFaviconUrlAtom).mockClear();
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useThreadRouteTarget).mockReset();
      vi.mocked(useHandleNewThread).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex h-[640px] w-72 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 3").first()).toBeInTheDocument();

    const requestedMenuProjectCwds = () =>
      new Set(
        vi
          .mocked(projectFaviconUrlAtom)
          .mock.calls.map(([target]) => target.cwd)
          .filter((cwd) => cwd !== projects[0]!.workspaceRoot),
      );
    expect(requestedMenuProjectCwds().size).toBe(0);

    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;
    const beforeOpen = rowRenders();
    await userEvent.click(screen.getByRole("combobox", { name: "Projects", exact: true }));
    const searchInput = page.getByPlaceholder("Search projects...");
    await expect.element(searchInput).toBeVisible();

    await vi.waitFor(() => {
      const items = document.querySelectorAll('[data-slot="combobox-item"]');
      expect(items.length).toBeGreaterThan(0);
      expect(items.length).toBeLessThan(35);
      expect(requestedMenuProjectCwds().size).toBeGreaterThan(0);
    });
    expect(rowRenders() - beforeOpen, "opening Projects menu re-rendered thread rows").toBe(0);

    const mountedOnOpen = document.querySelectorAll('[data-slot="combobox-item"]');
    expect(mountedOnOpen[0]?.getAttribute("aria-setsize")).toBe("122");
    expect(requestedMenuProjectCwds().size).toBeLessThan(mountedOnOpen.length);

    // Highlight an early option via keyboard before manually scrolling far away;
    // aria-activedescendant must keep resolving to that same mounted option.
    const searchInputEl = searchInput.element() as HTMLInputElement;
    await userEvent.keyboard("{ArrowDown}");
    let activeIdBeforeScroll = "";
    await vi.waitFor(() => {
      const activeId = searchInputEl.getAttribute("aria-activedescendant");
      expect(activeId).toBeTruthy();
      const activeOption = document.getElementById(activeId!);
      expect(activeOption?.textContent).toContain("project-000");
      activeIdBeforeScroll = activeId!;
    });

    // Jumping past middle rows settles on the destination without fetching skipped rows.
    const listRoot = document.querySelector<HTMLElement>('[data-slot="combobox-list"]')!;
    const scrollEl = Array.from(listRoot.querySelectorAll<HTMLElement>("*")).find(
      (element) => element.scrollHeight > element.clientHeight,
    )!;
    await act(() => {
      scrollEl.scrollTop = 960;
      scrollEl.dispatchEvent(new Event("scroll"));
      scrollEl.scrollTop = 2560;
      scrollEl.dispatchEvent(new Event("scroll"));
    });

    await vi.waitFor(() => {
      const hasDeepLoaded = Array.from(requestedMenuProjectCwds()).some((cwd) => {
        const match = /^\/projects\/project-(\d+)$/.exec(cwd);
        return match !== null && Number(match[1]) >= 65;
      });
      expect(hasDeepLoaded).toBe(true);
    });
    expect(requestedMenuProjectCwds().has("/projects/project-030")).toBe(false);
    expect(searchInputEl.getAttribute("aria-activedescendant")).toBe(activeIdBeforeScroll);
    const activeOptionAfterScroll = document.getElementById(activeIdBeforeScroll);
    expect(activeOptionAfterScroll).not.toBeNull();
    expect(activeOptionAfterScroll?.textContent).toContain("project-000");
    // Only the active row stays pinned offscreen; neighboring top rows still unmount.
    expect(
      Array.from(document.querySelectorAll('[data-slot="combobox-item"]')).some((item) =>
        item.textContent?.includes("project-002"),
      ),
    ).toBe(false);

    // Search stays isolated from thread rows, commits via Enter, and deep reopen skips row 0..5.
    const beforeSearch = rowRenders();
    await userEvent.type(searchInput, "project-095");
    await expect.element(page.getByText("project-095")).toBeVisible();
    expect(rowRenders() - beforeSearch, "searching projects re-rendered thread rows").toBe(0);
    await userEvent.keyboard("{Enter}");
    await expect.element(searchInput).not.toBeInTheDocument();
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([
      "local:/projects/project-095",
    ]);

    vi.mocked(projectFaviconUrlAtom).mockClear();
    await userEvent.click(screen.getByRole("combobox", { name: "Projects: project-095" }));
    const reopenedSearch = page.getByPlaceholder("Search projects...");
    await expect.element(page.getByText("project-095")).toBeVisible();
    await vi.waitFor(() => expect(requestedMenuProjectCwds().size).toBeGreaterThan(0));
    expect(requestedMenuProjectCwds().has("/projects/project-002")).toBe(false);

    await userEvent.type(reopenedSearch, "project-001");
    await expect.element(page.getByText("project-001")).toBeVisible();
    await userEvent.clear(reopenedSearch);
    await expect.element(page.getByText("project-095")).toBeVisible();

    await userEvent.keyboard("{ArrowDown}{Shift>}{Enter}{/Shift}");
    await vi.waitFor(() =>
      expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual([
        "local:/projects/project-095",
        "local:/projects/project-096",
      ]),
    );
    await expect.element(reopenedSearch).toBeVisible();
  });

  it("only re-renders affected thread rows when switching threads", async () => {
    // Keep visibility subscriptions fixed while counting route-driven renders.
    using _observer = stubGlobal("IntersectionObserver", undefined);
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const activeProject = project("active");
    const threads = ["aa", "ba", "ca", "da"].map((activeOrderKey, index) => ({
      ...threadShell(activeProject.id, index),
      activeOrderKey,
    }));
    const keys = threads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    const settledThread = threads[1]!;
    const selection = useThreadSelectionStore.getState();
    selection.clearSelection();
    stack.defer(() => selection.clearSelection());
    stack.defer(() => ThreadUndo.invalidate("settle", keys[1]!));

    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReset();
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    vi.mocked(readThreadShell).mockImplementation((ref) =>
      ref.threadId === settledThread.id && settle.mock.calls.length > 0
        ? { ...settledThread, settledOverride: "settled", settledAt: settledThread.createdAt }
        : (threads.find((thread) => thread.id === ref.threadId) ?? null),
    );
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigEnvironmentIds).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
      vi.mocked(readThreadShell).mockReset();
    });

    const root = createRootRoute({
      component: () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      ),
    });
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({ getParentRoute: () => root, path: "/" }),
        createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/local/thread-0"] }),
      disableGlobalCatchBoundary: true,
    });
    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await using screen = await render(
      <I18nProvider>
        <RouterProvider router={router} />
      </I18nProvider>,
      {
        // The sidebar needs real route params for each navigation.
        router: false,
      },
    );
    const row = (index: number) =>
      page.elementLocator(screen.container.querySelector(`[data-sidebar-row="${keys[index]}"]`)!);
    const unaffectedRowRenders = () =>
      vi.mocked(useThreadRunningTerminalIds).mock.calls.filter(([ref]) => {
        return ref.threadId === threads[2]!.id || ref.threadId === threads[3]!.id;
      }).length;
    await expect.element(row(0)).toHaveAttribute("aria-current", "page");
    const beforeSwitch = unaffectedRowRenders();
    expect(beforeSwitch).toBeGreaterThan(0);

    await userEvent.click(screen.getByText("Thread 1", { exact: true }));
    await expect.element(row(1)).toHaveAttribute("aria-current", "page");
    expect(unaffectedRowRenders() - beforeSwitch, "unaffected row renders").toBe(0);

    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.click(screen.getByText("Thread 3", { exact: true }), { modifiers: [modifier] });
    expect(useThreadSelectionStore.getState().selectedThreadKeys).toEqual(
      new Set([keys[1], keys[3]]),
    );
    expect(router.state.location.pathname).toBe("/local/thread-1");

    await act(() => selection.clearSelection());
    await userEvent.click(row(1).getByRole("button", { name: "Settle thread", exact: true }));
    expect(settle).toHaveBeenCalledExactlyOnceWith({
      environmentId: settledThread.environmentId,
      input: { threadId: settledThread.id },
    });
    await expect.element(row(2)).toHaveAttribute("aria-current", "page");
  });

  it("only re-renders the search results whose highlight changes", async () => {
    // Keep visibility subscriptions fixed while counting highlight-driven renders.
    using _observer = stubGlobal("IntersectionObserver", undefined);
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 6 }, (_, index) => threadShell(activeProject.id, index));
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    stack.defer(() => {
      vi.mocked(useNowMinute).mockReset();
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    using _timers = fakeTimers();
    const search = screen.getByRole("combobox", { name: "Search threads" });
    await userEvent.fill(search, "Threa");
    const results = screen
      .getByRole("listbox", { name: "Thread search results" })
      .getByRole("option");
    await expect.element(results).toHaveLength(6);
    await expect.element(results.nth(0)).toHaveAttribute("aria-selected", "true");
    // The message search debounce renders the sidebar once; polling assertions advance fake
    // timers, so finish it before counting.
    vi.advanceTimersByTime(1_000);
    const untouched = new Set(threads.slice(4).map((thread) => thread.id));
    const rendersOfUntouched = () =>
      vi
        .mocked(useThreadRunningTerminalIds)
        .mock.calls.filter(([ref]) => ref.threadId !== null && untouched.has(ref.threadId)).length;

    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(results.nth(1)).toHaveAttribute("aria-selected", "true");
    // The first move renders the sidebar once, to lock the message order.
    vi.mocked(useQuietThreadShells).mockClear();
    await userEvent.hover(results.nth(2));
    await expect.element(results.nth(2)).toHaveAttribute("aria-selected", "true");
    expect(
      rendersOfUntouched(),
      "redundant search result renders while the highlight moved between other rows",
    ).toBe(0);

    await userEvent.keyboard("{ArrowDown}");
    await expect.element(results.nth(3)).toHaveAttribute("aria-selected", "true");
    expect(useQuietThreadShells, "sidebar renders while the highlight moved").toHaveBeenCalledTimes(
      0,
    );

    vi.mocked(useThreadRunningTerminalIds).mockClear();
    await userEvent.fill(search, "Thread");
    await expect.element(results.nth(0)).toHaveAttribute("aria-selected", "true");
    expect(rendersOfUntouched(), "redundant search result renders while typing").toBe(0);
  });
});

describe("sidebar settle sweep", () => {
  // regression: #53960 dragging off the Settle button into the chat pane settled every row the cursor's y crossed
  it("settles nothing when the press is released outside the sidebar", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });

    const activeProject = project("active");
    const threads = ["aa", "ba", "ca", "da"].map((activeOrderKey, index) => ({
      ...threadShell(activeProject.id, index),
      activeOrderKey,
    }));
    const keys = threads.map((thread) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)),
    );
    stack.defer(() => {
      for (const key of keys) ThreadUndo.invalidate("settle", key);
    });
    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    stack.defer(() => {
      vi.mocked(useProjects).mockReset();
      vi.mocked(useQuietThreadShells).mockReset();
      vi.mocked(useServerConfigEnvironmentIds).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/" },
    );
    const rowAt = (index: number) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="${keys[index]}"]`)!;
    await expect.element(page.elementLocator(rowAt(3))).toBeInTheDocument();
    const button = rowAt(0).querySelector<HTMLElement>('button[aria-label="Settle thread"]')!;
    const start = button.getBoundingClientRect();
    const outsideX = rowAt(0).getBoundingClientRect().right + 400;
    const pointer = (type: string, x: number, y: number, buttons: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        pointerId: 1,
        button: 0,
        buttons,
        clientX: x,
        clientY: y,
      });

    await act(() => {
      button.dispatchEvent(pointer("pointerdown", start.x + 4, start.y + 4, 1));
      document.dispatchEvent(pointer("pointermove", outsideX, start.y + 4, 1));
      const below = rowAt(2).getBoundingClientRect();
      document.dispatchEvent(pointer("pointermove", outsideX, below.y + 10, 1));
      document.dispatchEvent(pointer("pointerup", outsideX, below.y + 10, 0));
    });

    expect(settle).not.toHaveBeenCalled();
  });
});

describe("sidebar thread click", () => {
  // regression: #40715 macOS counts quick clicks on different rows, so the next row got detail 2 and was ignored
  it("opens another thread when the click arrives with a double-click count", async () => {
    const activeProject = project("active");
    const threads = [threadShell(activeProject.id, 0), threadShell(activeProject.id, 1)];
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    const openRow = screen.getByText("Thread 0").first().element();
    await act(() => {
      openRow.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }),
      );
    });
    expect(navigate).not.toHaveBeenCalled();

    const row = screen.getByText("Thread 1").first().element();
    await act(() => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    });

    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: "thread-1" }) }),
    );
  });
});

describe("sidebar rename", () => {
  it("keeps the row while it is renamed, and ends the rename when the row leaves", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    const proj = project("t3code");
    const idle = threadShell(proj.id, 0);
    const other = threadShell(proj.id, 1);
    const running: EnvironmentThreadShell = {
      ...idle,
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-active"),
        providerInstanceId: idle.providerInstanceId,
        providerName: null,
        lastError: null,
        updatedAt: "2026-01-01T00:05:00.000Z",
      },
    };
    for (const scope of [vi.mocked(readEnvironmentScope), vi.mocked(useEnvironmentScope)]) {
      scope.mockReturnValue(true);
      stack.defer(() => scope.mockRestore());
    }
    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([proj.environmentId]));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: proj.environmentId, projectId: proj.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    const show = (...threads: EnvironmentThreadShell[]) => {
      vi.mocked(useQuietThreadShells).mockReturnValue(threads);
      return (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      );
    };
    await using screen = await render(show(idle, other));
    const row = (thread: EnvironmentThreadShell) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row="local:${thread.id}"]`);
    const title = screen.getByRole("textbox", { name: "Thread title" });
    const rename = async (thread: EnvironmentThreadShell) => {
      await vi.waitFor(() => expect(row(thread)).not.toBeNull());
      await act(() => row(thread)!.focus());
      await userEvent.keyboard("{F2}");
      await expect.element(title).toHaveFocus();
    };

    await rename(idle);
    await userEvent.keyboard("New");
    await screen.rerender(show(running, other));
    await userEvent.keyboard("er");
    await expect.element(title).toHaveValue("Newer");
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(row(idle)).toBeNull());

    await rename(other);
    await screen.rerender(show(running, { ...other, archivedAt: "2026-01-02T00:00:00.000Z" }));
    await vi.waitFor(() => expect(row(other)).toBeNull());
    await screen.rerender(show(running, other));
    await vi.waitFor(() => expect(row(other)).not.toBeNull());
    expect(title.query()).toBeNull();
  });
});

describe("sidebar settled pagination", () => {
  it("retries a failed page without revealing another one", async () => {
    // Threads below `loaded` are listed; a page past them fails while `failing` is set.
    let loaded = 0;
    let failing = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => {
      const [, setVersion] = useState(0);
      if (!failing) loaded = Math.max(loaded, input.visibleCount);
      return {
        ...originalShelf(input),
        isListed: (thread) => Number(thread.id.split("-")[1]) < loaded,
        failed: input.visibleCount > loaded,
        retry: () => {
          if (input.visibleCount <= loaded) return;
          failing = false;
          setVersion((version) => version + 1);
        },
      };
    });
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${String(index).padStart(2, "0")}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const settledRows = () =>
      screen.container.querySelectorAll(
        '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
      ).length;
    const retryButton = screen.getByRole("button", {
      name: "Could not load older threads. Retry",
      exact: true,
    });
    const moreButton = screen.getByRole("button", { name: /^Show \d+ more$/ });

    await expect.element(moreButton).toBeInTheDocument();
    expect(settledRows()).toBe(10);

    failing = true;
    await act(() => (moreButton.element() as HTMLButtonElement).click());
    await expect.element(retryButton).toBeInTheDocument();
    expect(settledRows()).toBe(10);
    await act(() => (retryButton.element() as HTMLButtonElement).click());
    await expect.element(moreButton).toBeInTheDocument();
    expect(settledRows()).toBe(35);
  });

  // regression: #55393 one offline environment's failed page blocked revealing rows other environments already loaded
  it("reveals loaded rows while another environment's page has failed", async () => {
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      isListed: () => true,
      failed: true,
      retry: () => {},
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${String(index).padStart(2, "0")}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const settledRows = () =>
      screen.container.querySelectorAll(
        '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
      ).length;
    const more = () =>
      screen.container.querySelector<HTMLButtonElement>('[data-sidebar-row="settled:more"]')!;
    await expect.poll(() => more()).not.toBeNull();
    expect(settledRows()).toBe(10);

    await act(() => more().click());

    await expect.poll(settledRows).toBe(35);
  });
});

describe("sidebar settled placement", () => {
  // regression: #57384 a settled thread showed in Active while its environment's config was missing
  it("keeps a settled thread in Settled while its environment's config has not loaded", async () => {
    const activeProject = project("active");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make("settled-thread"),
        title: "Settled thread",
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    ]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set());
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = () =>
      screen.container.querySelector<HTMLElement>('[data-sidebar-row="shelf:settled"]');
    await expect.poll(shelf).not.toBeNull();
    if (shelf()!.getAttribute("aria-expanded") === "false") await act(() => shelf()!.click());

    await expect
      .poll(
        () =>
          screen.container.querySelectorAll(
            '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
          ).length,
      )
      .toBe(1);
  });

  // regression: #61399 Settled rows drew the project icon after the layout hid it
  it("hides the project icon on a settled row when the layout hides it", async () => {
    const previousSettings = getClientSettings();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarRowLayout: { hidden: ["projectIcon"] },
    });
    const activeProject = project("active");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make("settled-thread"),
        title: "Settled thread",
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    ]);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await using _restore = {
      [Symbol.asyncDispose]: async () => __setClientSettingsForTests(previousSettings),
    };
    const shelf = () =>
      screen.container.querySelector<HTMLElement>('[data-sidebar-row="shelf:settled"]');
    await expect.poll(shelf).not.toBeNull();
    if (shelf()!.getAttribute("aria-expanded") === "false") await act(() => shelf()!.click());
    const settledRow = () =>
      screen.container.querySelector<HTMLElement>(
        '[data-sidebar-parent="shelf:settled"][data-sidebar-row]:not([data-sidebar-row="settled:more"])',
      );
    await expect.poll(settledRow).not.toBeNull();

    expect(settledRow()!.querySelector('[data-slot="project-monogram"]')).toBeNull();
  });
});

async function useDesktopViewport() {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  return { [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height) };
}

/** Elements that poke out of the card, which would paint over the card next to it. */
function overflowingParts(card: HTMLElement) {
  const box = card.getBoundingClientRect();
  return [...card.querySelectorAll<HTMLElement>("*")].flatMap((node) => {
    const rect = node.getBoundingClientRect();
    const past = Math.max(
      rect.right - box.right,
      box.left - rect.left,
      rect.bottom - box.bottom,
      box.top - rect.top,
    );
    return rect.width > 0 && rect.height > 0 && past > 0.5
      ? [`${Math.round(past)}px ${node.outerHTML.slice(0, 60)}`]
      : [];
  });
}

describe("sidebar thread card layout", () => {
  const states = ["plain", "long", "linked", "working", "pinned"] as const;
  const RUNNING_TERMINALS = ["term-1"];
  // Heights per thread state, in the order above, including the li's py-0.5.
  it.each([
    { name: "default", layout: {}, heights: [82, 82, 82, 82, 82] },
    // Heights are measured back at the 16px default, so the card must scale with its contents.
    {
      name: "default, 20px interface font",
      layout: {},
      fontSize: 20,
      heights: [82, 82, 82, 82, 82],
    },
    {
      name: "everything on one line",
      layout: {
        top: [
          "projectIcon",
          "projectName",
          "title",
          "branch",
          "terminals",
          "pullRequest",
          "issues",
          "agents",
          "spacer",
          "time",
        ],
        middle: [],
        bottom: [],
        hidden: ["environment"],
      },
      heights: [40, 40, 40, 40, 40],
    },
    {
      name: "fixed height",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: ["branch", "spacer", "agents"],
        // An older layout that kept only one line still means a fixed height.
        keep: ["bottom"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // A kept line with nothing on it still folds.
      name: "fixed height, title on top, empty middle",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
        hidden: ["projectName", "terminals", "issues"],
        keep: ["middle", "bottom"],
      },
      heights: [58, 58, 58, 58, 58],
    },
    {
      name: "fixed height with only the title",
      layout: {
        top: [],
        middle: ["title"],
        bottom: [],
        hidden: [
          "projectIcon",
          "projectName",
          "branch",
          "agents",
          "environment",
          "terminals",
          "subagents",
          "pullRequest",
          "issues",
        ],
        keep: ["middle", "bottom"],
      },
      heights: [64, 64, 64, 64, 64],
    },
    {
      name: "fixed height with only agents under the title",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["spacer", "agents"],
        hidden: ["branch", "terminals", "pullRequest", "issues", "time"],
        keep: ["middle", "bottom"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // The time keeps a sparse card's last line, so that line never folds.
      name: "time on the bottom line",
      layout: {
        top: ["projectIcon", "projectName"],
        middle: ["title"],
        bottom: ["branch", "spacer", "time"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // Under Fit, only the long title takes a second line; the hint stays at one line.
      name: "title wrapping onto two lines",
      layout: { middle: ["title:wrap"] },
      heights: [82, 102, 82, 82, 82],
      reserved: [82, 82, 82, 82, 82],
    },
    {
      // Same height reserves the second line on every card.
      name: "title wrapping, same height",
      layout: { middle: ["title:wrap"], keep: ["middle", "bottom"] },
      heights: [102, 102, 102, 102, 102],
    },
    {
      // On the top line hover controls narrow the title, so it reserves both lines to not jump.
      name: "title wrapping on the top line",
      layout: {
        top: ["projectIcon", "title:wrap", "time"],
        middle: [],
        bottom: ["environment:wide", "spacer", "pullRequest", "agents"],
        hidden: ["projectName"],
      },
      heights: [78, 78, 78, 78, 78],
    },
    {
      // With the time hidden, a status still shows, at the end of the top line.
      name: "time hidden",
      layout: {
        top: ["projectIcon", "projectName", "spacer"],
        middle: ["title"],
        bottom: ["branch", "spacer", "terminals", "pullRequest", "issues", "agents"],
        hidden: ["time"],
      },
      heights: [82, 82, 82, 82, 82],
    },
    {
      // A time that ends the top line sits in the status slot, even after agents fold into it.
      name: "title on top, agents folding into its line",
      layout: {
        top: ["projectIcon", "title", "time"],
        middle: [],
        bottom: ["branch", "agents"],
        hidden: ["projectName", "terminals", "pullRequest", "issues", "environment"],
      },
      heights: [40, 58, 58, 58, 58],
    },
    {
      name: "compact forms",
      layout: {
        top: ["projectIcon", "projectName", "branch:compact", "spacer", "time"],
        middle: ["title", "environment:compact"],
        bottom: ["terminals", "pullRequest", "issues", "spacer", "agents"],
      },
      heights: [64, 64, 82, 64, 64],
    },
    {
      name: "empty middle, title on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: [],
        bottom: ["title", "branch", "pullRequest", "issues", "agents"],
      },
      heights: [62, 62, 62, 62, 62],
    },
    // Threads on two machines show the environment; the long thread lives on the second one.
    {
      name: "two environments, wide environment on the bottom line",
      layout: {
        top: ["projectIcon", "projectName", "spacer", "time"],
        middle: ["title"],
        bottom: ["environment:wide", "branch", "spacer", "pullRequest", "issues", "agents"],
      },
      heights: [82, 82, 82, 82, 82],
      environments: 2,
    },
    {
      name: "two environments, wide environment crowding the title's line",
      layout: {
        top: ["projectIcon", "title", "environment:wide", "spacer", "time"],
        middle: [],
        bottom: ["branch", "spacer", "pullRequest", "agents"],
      },
      heights: [40, 58, 58, 58, 58],
      environments: 2,
    },
  ])("$name: every card fits the height it reserves", async (row) => {
    const { layout, heights } = row;
    const environments = "environments" in row ? row.environments : 1;
    const scale = ("fontSize" in row ? row.fontSize : 16) / 16;
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const root = document.documentElement;
    const previousFontSize = root.style.fontSize;
    root.style.fontSize = `${16 * scale}px`;
    stack.defer(() => {
      root.style.fontSize = previousFontSize;
    });
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarRowLayout: layout,
      sidebarWorkingShelfEnabled: true,
    });
    const shortProject = project("web");
    const longName = "a-project-name-long-enough-to-crowd-any-line-it-is-placed-on";
    const remoteId = EnvironmentId.make("remote");
    const remoteLabel = "Studio Mac mini in the back office";
    const longProject = {
      ...project("long"),
      title: longName,
      ...(environments === 2 && { environmentId: remoteId }),
    };
    const environmentId = shortProject.environmentId;
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId, label: "This Mac" },
      ...(environments === 2 ? [{ environmentId: remoteId, label: remoteLabel }] : []),
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    const thread = (state: (typeof states)[number]) =>
      makeThreadFixture({
        environmentId: state === "long" ? longProject.environmentId : environmentId,
        id: ThreadId.make(`thread-${state}`),
        projectId: state === "long" ? longProject.id : shortProject.id,
        title:
          state === "long"
            ? "A thread title long enough that it can never fit on one sidebar line at all"
            : `Thread ${state}`,
        branch:
          state === "long"
            ? "feature/a-branch-name-long-enough-to-crowd-the-line-it-sits-on-too"
            : state === "plain"
              ? null
              : "fix/login",
        pinnedAt: state === "pinned" ? "2026-01-01T00:00:00.000Z" : null,
        ...(state === "working" && {
          runtime: {
            status: "running" as const,
            activeRunId: null,
            providerInstanceId: ProviderInstanceId.make("codex"),
            providerName: "Codex",
            lastError: null,
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
        }),
        ...(state === "linked" && {
          pullRequests: [
            {
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 4242,
              url: "https://github.com/pingdotgg/t3code/pull/4242",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              snapshot: null,
              stack: null,
            },
          ],
          issues: [
            {
              tracker: IssueTrackerKind.make("linear"),
              host: "linear.app",
              scope: "example",
              key: "ABCDE-1234",
              projectId: shortProject.id,
              url: "https://linear.app/example/issue/ABCDE-1234",
              source: "manual" as const,
              linkedAt: "2026-01-01T00:00:00.000Z",
              displayKey: "ABCDE-1234",
              title: "Login redirect loops",
            },
          ],
        }),
      });
    vi.mocked(useThreadRunningTerminalIds).mockImplementation(({ threadId }) =>
      threadId === ThreadId.make("thread-linked") ? RUNNING_TERMINALS : [],
    );
    stack.defer(() => vi.mocked(useThreadRunningTerminalIds).mockRestore());
    // A server config is what lets rows show linked pull requests and issues.
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([environmentId, remoteId]));
    vi.mocked(useProjects).mockReturnValue([shortProject, longProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(states.map(thread));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId, projectId: shortProject.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    await using screen = await render(
      <SidebarProvider>
        {/* The app sidebar's width, so crowded lines have to fit it. */}
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    const working = screen.getByRole("button", { name: "Working 1" });
    if (working.element().getAttribute("aria-expanded") !== "true") await userEvent.click(working);
    for (const state of states) {
      await expect.element(screen.getByText(thread(state).title).first()).toBeVisible();
    }
    if (!("hidden" in layout && layout.hidden.includes("pullRequest"))) {
      await expect.element(screen.getByRole("link", { name: /PR #4242/ })).toBeInTheDocument();
    }
    for (const [index, state] of states.entries()) {
      const item = screen.container.querySelector<HTMLElement>(
        `[data-thread-item$="thread-${state}"]`,
      )!;
      const card = item.querySelector<HTMLElement>("[data-testid=sidebar-row-card] > div")!;
      const reserved =
        Number.parseFloat(getComputedStyle(item).containIntrinsicSize.replace("auto ", "")) / scale;
      expect(Math.round(item.getBoundingClientRect().height / scale), state).toBe(heights[index]);
      expect(reserved + 4, `${state} reserved`).toBe(
        ("reserved" in row ? row.reserved : heights)[index],
      );
      expect(overflowingParts(card), state).toEqual([]);
      const issueKey = card.querySelector<HTMLElement>(
        '[aria-label^="Issue ABCDE-1234"] span > span',
      );
      if (issueKey) {
        const button = issueKey.closest("button")!;
        const siblings = [...button.parentElement!.children].filter((child) => child !== button);
        // Past its old 64px cap (78px with the icon) the key takes only room the line's other
        // text leaves over.
        const grown = button.getBoundingClientRect().width / scale - 78;
        const clippedText = siblings.filter(
          (child) =>
            child.classList.contains("basis-0") &&
            [child, ...child.querySelectorAll("*")].some(
              (node) => node.scrollWidth > node.clientWidth,
            ),
        );
        if (clippedText.length > 0)
          expect(grown, `${state}: issue key took a label's room`).toBeLessThan(1.5);
        // And it is clipped only when it got at least the spacers' share of that room.
        if (issueKey.scrollWidth > issueKey.clientWidth) {
          const freeRoom = siblings
            .filter((child) => child.classList.contains("flex-1"))
            .reduce((sum, child) => sum + child.getBoundingClientRect().width / scale, 0);
          expect(freeRoom, `${state}: issue key clipped beside free room`).toBeLessThanOrEqual(
            Math.max(grown, 0) + 1,
          );
        }
      }
      if ("top" in layout && layout.top.at(-1) === "time") {
        const inlineTime = card.querySelector(":scope > div:first-child > .tabular-nums");
        expect(inlineTime, `${state}: time outside the status slot`).toBeNull();
      }
      if (state === "working") {
        // The status takes the time's place: on its line, or the top line when the time is hidden.
        const timeLine =
          (["middle", "bottom"] as const).find(
            (line) =>
              line in layout && (layout as Record<string, string[]>)[line]!.includes("time"),
          ) ?? "top";
        const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
        let working: Node | null = null;
        while (working === null && walker.nextNode()) {
          if (walker.currentNode.textContent === "Working") working = walker.currentNode;
        }
        const lines = [...card.children];
        const statusLine = lines.findIndex((line) => line.contains(working));
        expect(statusLine, "working: line holding the status").toBe(
          timeLine === "top" ? 0 : timeLine === "bottom" ? lines.length - 1 : 1,
        );
      }
      // The environment shows wherever the layout places it, as on main, even with one machine.
      const resolved = resolveSidebarRowLayout(layout);
      const placesEnvironment = (["top", "middle", "bottom"] as const).some((line) =>
        resolved[line].some((token) => token.id === "environment"),
      );
      const environmentLabel = state === "long" && environments === 2 ? remoteLabel : "This Mac";
      const showsEnvironment =
        card.querySelector(`[aria-label="${environmentLabel}"]`) !== null ||
        card.textContent?.includes(environmentLabel) === true;
      expect(showsEnvironment, `${state}: environment shown`).toBe(placesEnvironment);
      const title = screen.getByText(thread(state).title, { exact: true }).first().element();
      expect(title.getBoundingClientRect().width, state).toBeGreaterThan(0);
      // Hover swaps the status label for the row's controls.
      await userEvent.hover(card);
      expect(overflowingParts(card), `${state} hovered`).toEqual([]);
    }
  });

  it("shows the running subagents badge on a Working thread with no pending background tasks", async () => {
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: true });
    const proj = project("t3code");
    const workingWithSubagents = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("thread-working-subagents"),
      projectId: proj.id,
      title: "J: Three-Tier Telemetry Privacy Audit",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-active"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "codex",
        lastError: null,
        updatedAt: "2026-06-20T00:05:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-active"),
        status: "running",
        requestedAt: "2026-06-20T00:00:00.000Z",
        startedAt: "2026-06-20T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      pendingBackgroundTasks: [],
      runningSubagentCount: 4,
    });
    const workingWithoutSubagents = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("thread-working-solo"),
      projectId: proj.id,
      title: "Solo working thread",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-solo"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "codex",
        lastError: null,
        updatedAt: "2026-06-20T00:05:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-solo"),
        status: "running",
        requestedAt: "2026-06-20T00:00:00.000Z",
        startedAt: "2026-06-20T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      pendingBackgroundTasks: [],
    });

    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      workingWithSubagents,
      workingWithoutSubagents,
    ]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: proj.environmentId, projectId: proj.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

    const workingToggle = screen.getByRole("button", { name: /^Working\s*2$/ });
    if (workingToggle.element().getAttribute("aria-expanded") !== "true") {
      await userEvent.click(workingToggle);
    }

    await expect.element(screen.getByText(workingWithSubagents.title)).toBeVisible();
    await expect.element(screen.getByText(workingWithoutSubagents.title)).toBeVisible();

    const withBadgeRow = screen.container.querySelector<HTMLElement>(
      '[data-thread-item$="thread-working-subagents"]',
    )!;
    const withoutBadgeRow = screen.container.querySelector<HTMLElement>(
      '[data-thread-item$="thread-working-solo"]',
    )!;

    const badge = withBadgeRow.querySelector('[role="img"][aria-label="4 subagents running"]');
    expect(badge).not.toBeNull();
    expect(badge?.textContent).toBe("4");
    expect(withoutBadgeRow.querySelector('[role="img"][aria-label*="subagent"]')).toBeNull();
  });

  it("keeps a thread busy with background work in its row when the Working shelf is off", async () => {
    await using _viewport = await useDesktopViewport();
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, sidebarWorkingShelfEnabled: false });
    const proj = project("t3code");
    const before = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("thread-before"),
      projectId: proj.id,
      title: "Thread before",
      activeOrderKey: "aa",
    });
    const busy = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("thread-busy"),
      projectId: proj.id,
      title: "Thread busy with a watch",
      activeOrderKey: "ba",
      runtime: {
        status: "running",
        activeRunId: RunId.make("run-busy"),
        providerInstanceId: ProviderInstanceId.make("codex"),
        providerName: "codex",
        lastError: null,
        updatedAt: "2026-06-20T00:05:00.000Z",
      },
      latestRun: {
        runId: RunId.make("run-busy"),
        status: "running",
        requestedAt: "2026-06-20T00:00:00.000Z",
        startedAt: "2026-06-20T00:00:00.000Z",
        completedAt: null,
        assistantMessageId: null,
      },
      pendingBackgroundTasks: [
        {
          taskId: "watch-pr",
          description: "Watching pull request #7",
          kind: "monitor",
          awaited: true,
        },
      ],
    });
    const after = makeThreadFixture({
      environmentId: proj.environmentId,
      id: ThreadId.make("thread-after"),
      projectId: proj.id,
      title: "Thread after",
      activeOrderKey: "ca",
    });

    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue([before, busy, after]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: proj.environmentId, projectId: proj.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

<<<<<<< ours
    await expect.element(screen.getByText(busy.title)).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /^Working\s*\d+$/ }))
      .not.toBeInTheDocument();
    const rowIds = [...screen.container.querySelectorAll<HTMLElement>("[data-thread-item]")]
      .map((row) => row.dataset.threadItem ?? "")
      .flatMap((key) => [before, busy, after].filter((thread) => key.endsWith(thread.id)))
      .map((thread) => thread.id);
    expect(rowIds).toEqual([before.id, busy.id, after.id]);
||||||| base
    const heading = (section: string) =>
      screen.container.querySelector<HTMLButtonElement>(
        `button[data-sidebar-row="group:${section}:shared-group"]`,
      )!;
    await expect.element(heading("snoozed")).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(heading("snoozed"));
    await expect.element(heading("snoozed")).toHaveAttribute("aria-expanded", "true");
    expect(heading("active").getAttribute("aria-expanded")).toBe("true");
=======
    const heading = (section: string) =>
      screen.container.querySelector<HTMLButtonElement>(
        `button[data-sidebar-row="group:${section}:shared-group"]`,
      )!;
    await expect.element(heading("snoozed")).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(heading("snoozed"));
    await expect.element(heading("snoozed")).toHaveAttribute("aria-expanded", "true");
    expect(heading("active").getAttribute("aria-expanded")).toBe("true");

    // A bulk delete must spare selected rows the heading hides.
    const selection = useThreadSelectionStore.getState();
    stack.defer(() => selection.clearSelection());
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    for (const id of ["active-1", "snoozed-1"]) {
      await userEvent.click(screen.getByText(id, { exact: true }), { modifiers: [modifier] });
    }
    expect(useThreadSelectionStore.getState().selectedThreadKeys.size).toBe(2);
    await userEvent.click(heading("snoozed"));
    await expect.element(heading("snoozed")).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(screen.getByText("active-1", { exact: true }), { button: "right" });
    await expect.element(page.getByText("Delete (1)", { exact: true })).toBeVisible();
    await userEvent.keyboard("{Escape}");
>>>>>>> theirs
  });
});

describe("sidebar decisions", () => {
  const listProject = project("active");
  const shell = (id: string, overrides: Parameters<typeof makeThreadFixture>[0] = {}) =>
    makeThreadFixture({
      environmentId: listProject.environmentId,
      projectId: listProject.id,
      id: ThreadId.make(id),
      title: id,
      ...overrides,
    });
  const keyOf = (thread: EnvironmentThreadShell) =>
    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const decided = shell("decided", {
    settledOverride: "settled",
    settledAt: "2026-01-01T00:00:00.000Z",
  });
  const ready = shell("ready");

  function setup(
    threads: EnvironmentThreadShell[],
    decisionKeys: ReadonlySet<string>,
    decisionCounts: ReadonlyMap<string, number> = new Map([...decisionKeys].map((key) => [key, 1])),
  ) {
    const stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: false });
    vi.mocked(useDispatchDecisionThreadKeys).mockReturnValue(decisionKeys);
    stack.defer(() => vi.mocked(useDispatchDecisionThreadKeys).mockReturnValue(new Set()));
    vi.mocked(useDispatchDecisionCounts).mockReturnValue(decisionCounts);
    stack.defer(() => vi.mocked(useDispatchDecisionCounts).mockReturnValue(new Map()));
    vi.mocked(useProjects).mockReturnValue([listProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: listProject.environmentId, projectId: listProject.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    // Settled and snoozed shelves place a thread only once its environment's config is loaded.
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([listProject.environmentId]));
    stack.defer(() => vi.mocked(useServerConfigEnvironmentIds).mockRestore());
    return stack;
  }

  const ui = () => (
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>
  );
  it("says a decision is waiting on an active thread's card", async () => {
    const asking = shell("asking");
    using _stack = setup([asking, ready], new Set([keyOf(asking)]));
    await using screen = await render(ui());

    const row = (thread: EnvironmentThreadShell) =>
      screen.container.querySelector<HTMLElement>(`[data-thread-item="${keyOf(thread)}"]`)!;
    await vi.waitFor(() => expect(row(asking).textContent).toContain("Decision"));
    expect(row(ready).textContent).not.toContain("Decision");
  });

  it("hands the footer the decisions only an archived thread holds, once, and none a row carries", async () => {
    const archived = shell("archived", { archivedAt: "2026-01-02T00:00:00.000Z" });
    const decisions = new Map([
      [keyOf(archived), 2],
      [keyOf(decided), 1],
    ]);
    using _stack = setup([archived, decided, ready], new Set(decisions.keys()), decisions);
    await using screen = await render(ui());

    await expect.element(screen.getByTestId("hidden-decision-count")).toHaveTextContent("2");
  });
});

// regression: #41549 a grouped project's folder New thread went to the primary copy
describe("sidebar project folder new thread", () => {
  it("starts in the copy of the viewed thread, as the new-thread shortcut does", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: true,
      sidebarProjectGroupingMode: "repository",
    });
    const primary = EnvironmentId.make("local");
    const dev1 = EnvironmentId.make("dev1");
    const repositoryIdentity = {
      canonicalKey: "github.com/acme/demo-repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/demo-repo.git",
      },
      displayName: "acme/demo-repo",
    };
    const primaryCopy = { ...project("demo-primary"), repositoryIdentity };
    const dev1Copy = {
      ...project("demo-dev1"),
      environmentId: dev1,
      repositoryIdentity,
    };
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(primary);
    stack.defer(() => vi.mocked(usePrimaryEnvironmentId).mockRestore());
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([primary, dev1]);
    stack.defer(() => vi.mocked(useConnectedEnvironmentIds).mockRestore());
    vi.mocked(useProjects).mockReturnValue([primaryCopy, dev1Copy]);
    const dev1Thread = makeThreadFixture({
      environmentId: dev1,
      id: ThreadId.make("dev1-thread"),
      projectId: dev1Copy.id,
      title: "dev1 work",
    });
    vi.mocked(useQuietThreadShells).mockReturnValue([dev1Thread]);
    const threadRef = scopeThreadRef(dev1, dev1Thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    const dev1ProjectRef = scopeProjectRef(dev1, dev1Copy.id);
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: dev1Thread,
      defaultProjectRef: dev1ProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: threadRef,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "New thread in acme/demo-repo" }));

    expect(startThread).toHaveBeenCalledExactlyOnceWith(dev1ProjectRef);
  });
});

describe("sidebar Jarvis days", () => {
  const listProject = project("active");
  const environmentId = listProject.environmentId;
  const PINNED_AT = "2026-12-01T06:00:00.000Z";
  const jarvisShell = (
    id: string,
    tags: string[],
    overrides: Parameters<typeof makeThreadFixture>[0] = {},
  ) => {
    const base = makeThreadFixture({
      environmentId,
      projectId: listProject.id,
      id: ThreadId.make(id),
      title: id,
      ...overrides,
    });
    return { ...base, source: { ...base.source, tags } };
  };
  const today = jarvisShell("jarvis-today", ["jarvis", "jarvis:2026-12-01"], {
    title: "Jarvis · 2026-12-01",
    pinnedAt: PINNED_AT,
  });
  const yesterday = jarvisShell("jarvis-yesterday", ["jarvis", "jarvis:2026-11-30"], {
    title: "Jarvis · 2026-11-30",
  });
  const plain = makeThreadFixture({
    environmentId,
    projectId: listProject.id,
    id: ThreadId.make("plain"),
    title: "Checkout retries",
  });
  const keyOf = (thread: EnvironmentThreadShell) =>
    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  const AT = "2026-12-01T08:00:00.000Z";
  const proposal = (id: string, state: "proposed" | "succeeded") => ({
    id: `jarvis.proposal:${id}`,
    threadId: today.id,
    kind: "jarvis.proposal",
    placement: { type: "time", at: AT },
    updatedAt: AT,
    actions:
      state === "proposed"
        ? [
            { id: "confirm:hash", label: "Confirm", type: "command" },
            { id: "cancel:hash", label: "Cancel", type: "command" },
          ]
        : [],
    data: {
      card: {
        id,
        threadId: today.id,
        kind: "reply",
        title: `Card ${id}`,
        source: "group/app",
        ask: "Reply?",
        context: null,
        options: [],
        effectText: "Reply",
        effectHash: "hash",
        state,
        reason: null,
        proposedAt: AT,
        decidedAt: null,
        settledAt: null,
        expiresAt: null,
        outcome: null,
      },
    },
  });

  function setup(threads: EnvironmentThreadShell[], routeThread: EnvironmentThreadShell | null) {
    const stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: false });
    const routeRef =
      routeThread === null ? null : scopeThreadRef(routeThread.environmentId, routeThread.id);
    vi.mocked(useProjects).mockReturnValue([listProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue(
      routeRef === null ? null : { kind: "server", threadRef: routeRef },
    );
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId, projectId: listProject.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: routeRef,
    });
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([environmentId]));
    stack.defer(() => vi.mocked(useServerConfigEnvironmentIds).mockRestore());
    const cardRefs: Array<ScopedThreadRef | null> = [];
    vi.mocked(usePluginThreadCards).mockImplementation((threadRef) => {
      cardRefs.push(threadRef);
      return threadRef?.threadId === today.id
        ? ({
            threadId: today.id,
            cards: [
              proposal("a", "proposed"),
              proposal("b", "succeeded"),
              proposal("c", "proposed"),
            ],
          } as unknown as PluginThreadCards)
        : null;
    });
    stack.defer(() => vi.mocked(usePluginThreadCards).mockRestore());
    return { stack, cardRefs };
  }

  const ui = () => (
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>
  );
  const row = (container: HTMLElement, thread: EnvironmentThreadShell) =>
    container.querySelector<HTMLElement>(`[data-sidebar-row="${keyOf(thread)}"]`);
  async function setSettledShelf(container: HTMLElement, expanded: boolean) {
    const shelf = container.querySelector<HTMLElement>('[data-sidebar-row="shelf:settled"]')!;
    if ((shelf.getAttribute("aria-expanded") === "true") !== expanded) {
      await act(() => shelf.click());
    }
  }

  it("pins today's row with its waiting count and puts earlier days on the collapsed Settled shelf", async () => {
    const { stack, cardRefs } = setup([today, yesterday, plain], null);
    using _stack = stack;
    await using screen = await render(ui());
    await vi.waitFor(() => expect(row(screen.container, today)).not.toBeNull());
    await setSettledShelf(screen.container, false);

    const todayRow = row(screen.container, today)!;
    expect(todayRow.getAttribute("aria-label")).toBe(
      "Jarvis · Tue Dec 1, 2 waiting on you, active",
    );
    expect(todayRow.textContent).toContain("Jarvis · Tue Dec 1");
    expect(todayRow.querySelector("[aria-hidden='true'].tabular-nums")?.textContent).toBe("2");
    expect(todayRow.getAttribute("data-sidebar-parent")).toBeNull();
    expect(row(screen.container, plain)?.getAttribute("data-sidebar-parent")).toBeNull();
    expect(row(screen.container, yesterday)).toBeNull();

    await setSettledShelf(screen.container, true);
    await vi.waitFor(() => expect(row(screen.container, yesterday)).not.toBeNull());
    const yesterdayRow = row(screen.container, yesterday)!;
    expect(yesterdayRow.getAttribute("data-sidebar-parent")).toBe("shelf:settled");
    expect(yesterdayRow.textContent).toContain("Jarvis · Mon Nov 30");
    expect(yesterdayRow.getAttribute("aria-label")).not.toContain("waiting on you");
    expect(
      cardRefs.every((threadRef) => threadRef === null || threadRef.threadId === today.id),
    ).toBe(true);
    await setSettledShelf(screen.container, false);
  });

  it("still draws the open earlier Jarvis thread under the collapsed Settled shelf", async () => {
    const { stack } = setup([today, yesterday, plain], yesterday);
    using _stack = stack;
    await using screen = await render(ui());
    await vi.waitFor(() => expect(row(screen.container, today)).not.toBeNull());
    await setSettledShelf(screen.container, false);

    await vi.waitFor(() =>
      expect(row(screen.container, yesterday)?.getAttribute("data-sidebar-parent")).toBe(
        "shelf:settled",
      ),
    );
  });

  it("leaves a Jarvis thread with a malformed day tag in Active under its stored title", async () => {
    const malformed = jarvisShell("jarvis-malformed", ["jarvis", "jarvis:2026-13-01"], {
      title: "Jarvis · 2026-13-01",
    });
    const { stack } = setup([today, malformed], null);
    using _stack = stack;
    await using screen = await render(ui());
    await vi.waitFor(() => expect(row(screen.container, malformed)).not.toBeNull());

    const malformedRow = row(screen.container, malformed)!;
    expect(malformedRow.getAttribute("data-sidebar-parent")).toBeNull();
    expect(malformedRow.getAttribute("aria-label")).toBe("Jarvis · 2026-13-01, active");
  });
});

describe("sidebar coordinator", () => {
  const listProject = project("active");
  const environmentId = listProject.environmentId;
  const COORDINATOR = ThreadId.make("coordinator");
  const AT = "2026-12-14T13:47:00.000Z";
  const remoteEnvironmentId = EnvironmentId.make("remote-sidebar");
  const personalProfile: CoordinatorProfile = {
    name: "Personal",
    scope: { patterns: [], unmatched: true },
    providerInstanceId: "codex",
    model: "gpt-6",
    dailyBudgetUsd: 10,
    createdAt: AT,
  };
  const shell = (id: string, title: string) =>
    makeThreadFixture({
      environmentId,
      projectId: listProject.id,
      id: ThreadId.make(id),
      title,
    });
  const coordinatorShell = shell("coordinator", "Coordinator thread");
  const audit = shell("audit", "Audit fixes");
  const gateway = shell("gateway", "Gateway-tools review");
  const plain = shell("plain", "Checkout retries");
  const keyOf = (thread: EnvironmentThreadShell) =>
    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

  const fact = <A,>(value: A | null): Fact<A> => ({
    value,
    source: "rucode-events",
    observedAt: AT,
    budgetSeconds: null,
  });
  const record = (
    thread: EnvironmentThreadShell,
    overrides: Partial<CoordinatorThreadRecord> = {},
  ): CoordinatorThreadRecord => ({
    threadId: thread.id,
    projectId: listProject.id,
    title: thread.title,
    link: {
      threadId: thread.id,
      overseerThreadId: COORDINATOR,
      reason: "dispatch-driver",
      createdAt: AT,
      createdBy: "auto",
      releasedAt: null,
    },
    provider: fact({ providerKind: "codex", model: null }),
    helpers: fact({ claude: 0, codex: 0 }),
    status: fact({ threadStatus: "running", update: null, needs: "nothing" }),
    stage: fact({ stage: "building", step: null, stageSource: "dispatch" }),
    health: "ok",
    group: "on-track",
    waitingOn: fact(null),
    nextExpected: fact(null),
    spend: fact({
      usd: 1,
      ceilingUsd: null,
      ceilingSource: null,
      driverUsd: 1,
      helpersUsd: 0,
      unpricedTurns: 0,
    }),
    run: fact(null),
    progress: fact([]),
    pullRequests: fact([]),
    stageClaim: null,
    hold: null,
    lastHeardAt: "2026-12-14T13:40:00.000Z",
    ...overrides,
  });
  const snapshot = {
    generatedAt: AT,
    coordinatorThreadId: COORDINATOR,
    sources: [],
    threads: [
      record(audit),
      record(gateway, {
        health: "stale",
        group: "watching",
        lastHeardAt: "2026-12-14T13:01:00.000Z",
      }),
    ],
    calls: {
      open: [],
      reviewedToday: [],
      implementationToday: [],
      counts: { waitsForYou: 0, toReview: 2 },
    },
  } as unknown as CoordinatorSnapshot;

  function setup(
    threads: EnvironmentThreadShell[],
    options: {
      snapshotState?: "configured" | "unconfigured" | "loading";
      connected?: boolean;
      canOperate?: boolean;
      multiple?: boolean;
      folders?: boolean;
    } = {},
  ) {
    const {
      snapshotState = "configured",
      connected = true,
      canOperate = true,
      multiple = false,
      folders = false,
    } = options;
    const stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: folders,
      timestampFormat: "24-hour",
    });
    const scratchProject = {
      ...project("scratch"),
      environmentId: remoteEnvironmentId,
      isScratch: true as const,
    };
    vi.mocked(useProjects).mockReturnValue(
      multiple ? [listProject, scratchProject] : [listProject],
    );
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([environmentId, remoteEnvironmentId]),
    );
    stack.defer(() => vi.mocked(useServerConfigEnvironmentIds).mockRestore());
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId, projectId: listProject.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue(
      connected ? (multiple ? [environmentId, remoteEnvironmentId] : [environmentId]) : [],
    );
    stack.defer(() => vi.mocked(useConnectedEnvironmentIds).mockRestore());
    vi.mocked(readEnvironmentScope).mockReturnValue(canOperate);
    vi.mocked(useEnvironmentScope).mockReturnValue(canOperate);
    stack.defer(() => vi.mocked(readEnvironmentScope).mockRestore());
    stack.defer(() => vi.mocked(useEnvironmentScope).mockRestore());
    const ids = multiple ? [environmentId, remoteEnvironmentId] : [environmentId];
    appAtomRegistry.set(coordinatorTest.environments, ids);
    stack.defer(() => appAtomRegistry.set(coordinatorTest.environments, null));
    for (const id of ids) {
      const profile =
        id === remoteEnvironmentId
          ? { ...personalProfile, name: "Work" }
          : multiple
            ? personalProfile
            : null;
      appAtomRegistry.set(
        coordinatorTest.connectionAtom(id),
        AsyncResult.success([{ phase: connected ? "connected" : "offline" }, Option.none()]),
      );
      appAtomRegistry.set(
        coordinatorTest.snapshotAtom(id),
        snapshotState === "loading"
          ? AsyncResult.initial(true)
          : AsyncResult.success({
              ...snapshot,
              profile,
              coordinatorThreadId: snapshotState === "configured" ? COORDINATOR : null,
            }),
      );
      stack.defer(() => {
        appAtomRegistry.set(coordinatorTest.snapshotAtom(id), AsyncResult.initial(true));
        appAtomRegistry.set(coordinatorTest.connectionAtom(id), AsyncResult.initial());
      });
    }
    const commands = {
      oversee: vi.fn().mockResolvedValue(AsyncResult.success({})),
      release: vi.fn().mockResolvedValue(AsyncResult.success({})),
    };
    coordinatorTest.commands = new Map<unknown, ReturnType<typeof vi.fn>>([
      [overseeThread, commands.oversee],
      [releaseThread, commands.release],
    ]);
    stack.defer(() => coordinatorTest.commands.clear());
    return { stack, commands };
  }

  const ui = () => (
    <RegistryContext.Provider value={appAtomRegistry}>
      <SidebarProvider>
        <div style={{ display: "flex", flexDirection: "column", height: 420, width: 256 }}>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>
    </RegistryContext.Provider>
  );
  const row = (container: HTMLElement, thread: EnvironmentThreadShell) =>
    container.querySelector<HTMLElement>(`[data-sidebar-row="${keyOf(thread)}"]`);
  const coordinatorRow = (container: HTMLElement) =>
    container.querySelector<HTMLElement>("[data-sidebar-row='coordinator']");

  async function menuOn(
    container: HTMLElement,
    thread: EnvironmentThreadShell,
    choice: string | null = null,
    listed = [
      "coordinate-thread",
      "stop-coordinating",
      "make-coordinator",
      "stop-being-coordinator",
    ],
  ) {
    const show = vi.fn().mockResolvedValue(choice);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    await userEvent.click(row(container, thread)!, { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    const items: ReadonlyArray<{ id: string }> = show.mock.lastCall![0];
    return items.map((item) => item.id).filter((id) => listed.includes(id));
  }

  it.each([
    ["on a thread no coordinator oversees", "claudeAgent", {}, ["make-chief"]],
    [
      "without a coordinator",
      "claudeAgent",
      { snapshotState: "unconfigured" as const },
      ["make-chief"],
    ],
    ["before a snapshot arrives", "claudeAgent", { snapshotState: "loading" as const }, []],
    ["on a dropped connection", "claudeAgent", { connected: false }, []],
    ["on a Codex thread", "codex", {}, []],
  ])("offers Make this Chief %s (%s): %j", async (_name, driver, options, expected) => {
    const { stack } = setup([plain], options);
    using _stack = stack;
    const { instanceId } = plain.modelSelection;
    vi.mocked(readEnvironmentProviders).mockReturnValue([{ instanceId, driver }] as never);
    stack.defer(() => void vi.mocked(readEnvironmentProviders).mockRestore());
    await using screen = await render(ui());
    expect(await menuOn(screen.container, plain, null, ["make-chief"])).toEqual(expected);
  });

  it("draws no coordinator row when no environment names one", async () => {
    const { stack } = setup([audit, plain], { snapshotState: "unconfigured" });
    using _stack = stack;
    await using screen = await render(ui());
    await vi.waitFor(() => expect(row(screen.container, plain)).not.toBeNull());
    expect(coordinatorRow(screen.container)).toBeNull();
  });

  it("folds the threads each coordinator runs under its own row", async () => {
    const overseen = (thread: EnvironmentThreadShell) => ({
      ...thread,
      source: { ...thread.source, overseenByThreadId: COORDINATOR },
    });
    const driver = overseen(audit);
    const sibling = overseen(gateway);
    const settled = overseen({
      ...shell("settled", "Settled driver"),
      settledOverride: "settled",
      settledAt: AT,
    });
    const remote = overseen(
      makeThreadFixture({
        environmentId: remoteEnvironmentId,
        projectId: project("scratch").id,
        id: ThreadId.make("remote-driver"),
        title: "Remote driver",
      }),
    );
    const { stack } = setup([driver, sibling, settled, remote, plain], { multiple: true });
    using _stack = stack;
    stack.defer(() => localStorage.removeItem("t3code:sidebar:coordinated-threads-expanded"));
    const listed = () =>
      Array.from(
        document.querySelectorAll<HTMLElement>("[data-thread-item], [data-coordinator-pinned]"),
        (item) =>
          item.dataset.threadItem ??
          (item.querySelector("[data-sidebar-row=coordinator]")?.ariaLabel ?? item.textContent)
            .split(",")
            .at(0),
      );
    await using screen = await render(ui());
    await vi.waitFor(() => expect(listed()).toEqual(["Personal", "Work", keyOf(plain)]));

    // The open thread keeps its row, in its place under the coordinator.
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(environmentId, driver.id),
    });
    await screen.rerender(ui());
    expect(listed()).toEqual(["Personal", keyOf(driver), "Work", keyOf(plain)]);

    const personal = screen.getByRole("button", { name: "Threads run by Personal: 2" });
    await expect.element(personal).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(personal);
    await expect.element(personal).toHaveAttribute("aria-expanded", "true");
    expect(listed()).toEqual([
      "Personal",
      ...[driver, sibling].map(keyOf).toSorted(),
      "Work",
      keyOf(plain),
    ]);

    await userEvent.click(screen.getByRole("button", { name: "Threads run by Work: 1" }));
    expect(listed().slice(-3)).toEqual(["Work", keyOf(remote), keyOf(plain)]);

    row(screen.container, driver)!.focus();
    await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
    await expect.element(personal).toHaveFocus();
    await expect.element(personal).toHaveAttribute("aria-expanded", "false");

    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    await screen.rerender(ui());
    await vi.waitFor(() => expect(row(screen.container, driver)).toBeNull());
    await userEvent.fill(screen.getByRole("combobox", { name: "Search threads" }), "Audit");
    await expect.element(screen.getByText("Audit fixes", { exact: true })).toBeInTheDocument();

    // A coordinator that cannot be read loses its row, not the way to its threads.
    await userEvent.fill(screen.getByRole("combobox", { name: "Search threads" }), "");
    await act(() =>
      appAtomRegistry.set(
        coordinatorTest.snapshotAtom(environmentId),
        AsyncResult.failure(Cause.fail("store failure")),
      ),
    );
    await vi.waitFor(() =>
      expect(listed()).toEqual(["Work", keyOf(remote), "Coordinator", keyOf(plain)]),
    );
    await userEvent.click(screen.getByRole("button", { name: "Threads run by Coordinator: 2" }));
    expect(row(screen.container, driver)).not.toBeNull();
  });

  it("starts a new thread, not one a coordinator runs, when the last own thread is settled", async () => {
    const driver = { ...audit, source: { ...audit.source, overseenByThreadId: COORDINATOR } };
    const { stack } = setup([driver, plain]);
    using _stack = stack;
    localStorage.setItem(
      "t3code:sidebar:coordinated-threads-expanded",
      JSON.stringify([environmentId]),
    );
    stack.defer(() => localStorage.removeItem("t3code:sidebar:coordinated-threads-expanded"));
    stack.defer(() => ThreadUndo.invalidate("settle", keyOf(plain)));
    const threadRef = scopeThreadRef(environmentId, plain.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(readThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    const { handleNewThread } = useHandleNewThread();
    vi.mocked(readEnvironmentServerConfigLoaded).mockReturnValue(true);
    const settle = vi.fn().mockResolvedValue(AsyncResult.success(undefined));
    vi.mocked(useOrchestrationCommand).mockReturnValue(settle);
    vi.mocked(readThreadShell).mockImplementation((ref) =>
      ref.threadId === driver.id
        ? driver
        : { ...plain, settledOverride: settle.mock.calls.length > 0 ? "settled" : null },
    );
    stack.defer(() => {
      vi.mocked(readThreadRouteTarget).mockReset();
      vi.mocked(readEnvironmentServerConfigLoaded).mockReset();
      vi.mocked(useOrchestrationCommand).mockReset();
      vi.mocked(readThreadShell).mockReset();
    });

    await using screen = await render(ui());
    await vi.waitFor(() => expect(row(screen.container, driver)).not.toBeNull());
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);
    await userEvent.click(
      page
        .elementLocator(row(screen.container, plain)!)
        .getByRole("button", { name: "Settle thread", exact: true }),
    );
    await vi.waitFor(() => expect(handleNewThread).toHaveBeenCalledOnce());
    expect(navigate).not.toHaveBeenCalled();
  });

  it("keeps a thread with the same local ID on a server without a coordinator", async () => {
    const ordinaryThread = makeThreadFixture({
      environmentId: remoteEnvironmentId,
      id: COORDINATOR,
      title: "Ordinary conversation",
    });
    const { stack } = setup([coordinatorShell, ordinaryThread]);
    using _stack = stack;
    await using screen = await render(ui());
    await expect
      .element(screen.getByText("Ordinary conversation", { exact: true }))
      .toBeInTheDocument();
    expect(row(screen.container, coordinatorShell)).toBeNull();
  });

  it("pins both profiles and hides their backing threads from project, No project, search and Settled", async () => {
    const scratchProjectId = project("scratch").id;
    const remoteCoordinator = makeThreadFixture({
      id: COORDINATOR,
      environmentId: remoteEnvironmentId,
      projectId: scratchProjectId,
      title: "Work coordination",
    });
    const remoteThread = makeThreadFixture({
      environmentId: remoteEnvironmentId,
      projectId: scratchProjectId,
      title: "Searchable scratch",
    });
    const settledSibling = makeThreadFixture({
      environmentId,
      projectId: listProject.id,
      title: "Settled sibling",
      settledOverride: "settled",
      settledAt: AT,
    });
    const { stack } = setup(
      [coordinatorShell, remoteCoordinator, plain, remoteThread, settledSibling],
      {
        multiple: true,
        folders: true,
      },
    );
    using _stack = stack;
    await using screen = await render(ui());
    await expect
      .element(screen.getByText("No project", { exact: true }).first())
      .toBeInTheDocument();
    const pinned = [...screen.container.querySelectorAll('[data-sidebar-row="coordinator"]')];
    expect(pinned.map((entry) => entry.getAttribute("aria-label"))).toEqual([
      "Personal, pinned, 2 runs, 0 need you, 1 stale",
      "Work, pinned, 2 runs, 0 need you, 1 stale",
    ]);
    expect(row(screen.container, coordinatorShell)).toBeNull();
    expect(row(screen.container, remoteCoordinator)).toBeNull();

    const shelf = screen.container.querySelector('[data-sidebar-row="shelf:settled"]')!;
    expect(shelf.textContent).toMatch(/Settled\s*1/);
    await userEvent.click(shelf);
    await expect.element(screen.getByText("Settled sibling", { exact: true })).toBeInTheDocument();

    const search = screen.getByRole("combobox", { name: "Search threads" });
    await userEvent.fill(search, "coord");
    expect(row(screen.container, coordinatorShell)).toBeNull();
    expect(row(screen.container, remoteCoordinator)).toBeNull();
    await userEvent.fill(search, "Searchable scratch");
    await expect
      .element(screen.getByText("Searchable scratch", { exact: true }))
      .toBeInTheDocument();

    await userEvent.fill(search, "");
    vi.mocked(useQuietThreadShells).mockReturnValue([
      { ...coordinatorShell, settledOverride: "settled" },
      remoteCoordinator,
      plain,
      remoteThread,
      settledSibling,
    ]);
    await screen.rerender(ui());
    expect(
      screen.container.querySelector('[data-sidebar-row="shelf:settled"]')?.textContent,
    ).toMatch(/Settled\s*1/);
    expect(row(screen.container, coordinatorShell)).toBeNull();
  });

  it("remembers both homes through loading and loss, then hides only the failed row", async () => {
    const { stack } = setup([coordinatorShell, plain], { multiple: true });
    using _stack = stack;
    await using screen = await render(ui());
    const coordinatorLabels = () =>
      [...screen.container.querySelectorAll('[data-sidebar-row="coordinator"]')].map((entry) =>
        entry.getAttribute("aria-label"),
      );
    expect(coordinatorLabels()).toEqual([
      "Personal, pinned, 2 runs, 0 need you, 1 stale",
      "Work, pinned, 2 runs, 0 need you, 1 stale",
    ]);

    await act(() => {
      appAtomRegistry.set(coordinatorTest.snapshotAtom(environmentId), AsyncResult.initial(true));
      appAtomRegistry.set(
        coordinatorTest.connectionAtom(remoteEnvironmentId),
        AsyncResult.success([{ phase: "offline" }, Option.none()], { timestamp: Date.parse(AT) }),
      );
    });
    const formattedLoss = new Intl.DateTimeFormat("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(AT));
    expect(coordinatorLabels()).toEqual([
      "Personal, pinned",
      `Work, pinned, unknown since ${formattedLoss}`,
    ]);
    expect(row(screen.container, coordinatorShell)).toBeNull();

    await act(() =>
      appAtomRegistry.set(
        coordinatorTest.snapshotAtom(environmentId),
        AsyncResult.failure(Cause.fail("store failure")),
      ),
    );
    expect(coordinatorLabels()).toEqual([`Work, pinned, unknown since ${formattedLoss}`]);
    expect(row(screen.container, coordinatorShell)).toBeNull();
    expect(screen.container.textContent).not.toContain("store failure");
  });

  it("excludes an older backing thread from Settled before its page has loaded", async () => {
    const oldCoordinator = makeThreadFixture({
      environmentId,
      id: COORDINATOR,
      projectId: listProject.id,
      settledOverride: "settled",
      settledAt: "2026-01-01T00:00:00.000Z",
    });
    const { stack } = setup([plain]);
    using _stack = stack;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    const before = "2026-02-01T00:00:00.000Z";
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      environments: new Map([
        [
          environmentId,
          {
            older: { before, beforeMs: Date.parse(before), counts: new Map([[listProject.id, 3]]) },
            pages: { reads: [], frontier: null, status: "ready" },
          },
        ],
      ]),
      unloadedCount: () => 3,
    }));
    const family = Atom.make(
      AsyncResult.success({ snapshotSequence: 1, threads: [oldCoordinator.source] }),
    );
    using readFamily = vi.spyOn(threadFamilies, "familyAtom").mockImplementation((id, threadId) => {
      expect([id, threadId]).toEqual([environmentId, COORDINATOR]);
      return family;
    });

    await using screen = await render(ui());
    const settled = screen.container.querySelector('[data-sidebar-row="shelf:settled"]');
    expect(settled?.textContent).toMatch(/Settled\s*2/);
    expect(readFamily).toHaveBeenCalledExactlyOnceWith(environmentId, COORDINATOR);
    expect(row(screen.container, oldCoordinator)).toBeNull();
  });

  it("pins the coordinator above the thread list and keeps it there while the list scrolls", async () => {
    const fillers = Array.from({ length: 30 }, (_, index) =>
      shell(`filler-${index}`, `Filler ${index}`),
    );
    const { stack } = setup([audit, gateway, plain, ...fillers]);
    using _stack = stack;
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    await using screen = await render(ui());
    await vi.waitFor(() => expect(coordinatorRow(screen.container)).not.toBeNull());

    const pinned = coordinatorRow(screen.container)!;
    expect(pinned.getAttribute("aria-label")).toBe(
      "Coordinator, pinned, 2 runs, 0 need you, 1 stale",
    );
    expect(
      Array.from(
        pinned.querySelectorAll<HTMLElement>("[data-run-mark]"),
        (mark) => mark.dataset.runMark,
      ),
    ).toEqual(["stale", "normal"]);
    const rows = Array.from(screen.container.querySelectorAll<HTMLElement>("[data-sidebar-row]"));
    expect(rows[0]).toBe(pinned);

    const viewport = pinned.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
    const before = row(screen.container, plain)!.getBoundingClientRect().top;
    await act(() => {
      viewport.scrollTop = 400;
    });
    await vi.waitFor(() =>
      expect(row(screen.container, plain)!.getBoundingClientRect().top).toBeLessThan(before - 300),
    );
    expect(
      Math.abs(pinned.getBoundingClientRect().top - viewport.getBoundingClientRect().top),
    ).toBeLessThanOrEqual(8);
  });

  it("marks coordinated rows, tints the silent one and shows how long it has been quiet", async () => {
    const { stack } = setup([audit, gateway, plain]);
    using _stack = stack;
    await using screen = await render(ui());
    await vi.waitFor(() => expect(row(screen.container, gateway)).not.toBeNull());

    const mark = (thread: EnvironmentThreadShell) =>
      row(screen.container, thread)!.querySelector<HTMLElement>("[data-coordinated-mark]");
    expect(mark(audit)?.dataset.coordinatedMark).toBe("normal");
    expect(mark(audit)?.getAttribute("aria-label")).toBe("Overseen by the coordinator");
    expect(mark(gateway)?.dataset.coordinatedMark).toBe("warning");
    expect(mark(gateway)?.getAttribute("aria-label")).toBe(
      "Overseen by the coordinator, needs attention",
    );
    expect(mark(plain)).toBeNull();
    expect(
      row(screen.container, gateway)!.querySelector("[data-coordinated-stale]")?.textContent,
    ).toBe("47m");
    expect(row(screen.container, audit)!.querySelector("[data-coordinated-stale]")).toBeNull();
  });

  it.each([
    ["a thread it does not oversee", "plain", ["coordinate-thread"]],
    ["a coordinated thread", "audit", ["stop-coordinating"]],
  ])("offers the coordinator actions that apply to %s", async (_, id, expected) => {
    const thread = [plain, audit, coordinatorShell].find((entry) => entry.id === id)!;
    const { stack } = setup([plain, audit, coordinatorShell]);
    using _stack = stack;
    await using screen = await render(ui());
    await vi.waitFor(() => expect(row(screen.container, thread)).not.toBeNull());
    expect(await menuOn(screen.container, thread)).toEqual(expected);
  });

  it.each([
    ["before a snapshot arrives", { snapshotState: "loading" as const }],
    ["when the snapshot names no coordinator", { snapshotState: "unconfigured" as const }],
    ["while the environment is disconnected", { connected: false }],
    ["without permission to operate", { canOperate: false }],
  ])("offers no coordinator action %s", async (_, options) => {
    const { stack } = setup([plain, audit], options);
    using _stack = stack;
    await using screen = await render(ui());
    await vi.waitFor(() => expect(row(screen.container, plain)).not.toBeNull());
    expect(await menuOn(screen.container, plain)).toEqual([]);
  });

  it.each([
    ["coordinate-thread", "plain", "oversee", { threadId: "plain" }],
    ["stop-coordinating", "audit", "release", { threadId: "audit" }],
  ] as const)(
    "runs %s on %s through its coordinator command",
    async (choice, id, command, input) => {
      const thread = [plain, audit, coordinatorShell].find((entry) => entry.id === id)!;
      const { stack, commands } = setup([plain, audit, coordinatorShell]);
      using _stack = stack;
      await using screen = await render(ui());
      await vi.waitFor(() => expect(row(screen.container, thread)).not.toBeNull());
      await menuOn(screen.container, thread, choice);
      await vi.waitFor(() => expect(commands[command]).toHaveBeenCalledTimes(1));
      expect(commands[command]).toHaveBeenCalledWith({ environmentId, input });
      for (const [name, spy] of Object.entries(commands)) {
        if (name !== command) expect(spy).not.toHaveBeenCalled();
      }
    },
  );

  it("reports a coordinator command that fails", async () => {
    const { stack, commands } = setup([plain, audit]);
    using _stack = stack;
    commands.oversee.mockResolvedValue(AsyncResult.failure(Cause.fail("refused")));
    const add = vi.spyOn(toastManager, "add");
    stack.defer(() => add.mockRestore());
    await using screen = await render(ui());
    await vi.waitFor(() => expect(row(screen.container, plain)).not.toBeNull());
    await menuOn(screen.container, plain, "coordinate-thread");
    await vi.waitFor(() =>
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({ type: "error", title: "Failed to coordinate thread" }),
      ),
    );
  });
});

describe("sidebar thread group collapse", () => {
  // regression: #51884 toggling a group in Snoozed collapsed the same group in Active above it
  it("expands a group in Snoozed without collapsing it in Active", async () => {
    using stack = new DisposableStack();
    for (const key of ["t3code:sidebar:collapsed-groups", "t3code:sidebar:snoozed-expanded"]) {
      const previous = window.localStorage.getItem(key);
      stack.defer(() =>
        previous === null
          ? window.localStorage.removeItem(key)
          : window.localStorage.setItem(key, previous),
      );
    }
    window.localStorage.removeItem("t3code:sidebar:collapsed-groups");
    window.localStorage.setItem("t3code:sidebar:snoozed-expanded", "true");

    const proj = project("t3code");
    const group = { id: "shared-group", name: "Shared Group" };
    const thread = (id: string, snoozed: boolean) =>
      makeThreadFixture({
        environmentId: proj.environmentId,
        id: ThreadId.make(id),
        projectId: proj.id,
        title: id,
        group,
        ...(snoozed
          ? { snoozedAt: "2026-01-01T00:00:00.000Z", snoozedUntil: "2099-01-01T00:00:00.000Z" }
          : {}),
      });

    vi.mocked(useProjects).mockReturnValue([proj]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      thread("active-1", false),
      thread("active-2", false),
      thread("snoozed-1", true),
      thread("snoozed-2", true),
    ]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(new Set([proj.environmentId]));
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: { environmentId: proj.environmentId, projectId: proj.id },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: null,
    });

    await using screen = await render(
      <SidebarProvider>
        <div className="flex w-64 min-w-0 flex-col overflow-hidden">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );

    const heading = (section: string) =>
      screen.container.querySelector<HTMLButtonElement>(
        `button[data-sidebar-row="group:${section}:shared-group"]`,
      )!;
    await expect.element(heading("snoozed")).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(heading("snoozed"));
    await expect.element(heading("snoozed")).toHaveAttribute("aria-expanded", "true");
    expect(heading("active").getAttribute("aria-expanded")).toBe("true");
  });
});

describe("sidebar thread group rows", () => {
  // regression: #62559 grouped rows drew the project icon after the layout hid it
  it("hides the project icon on a grouped row when the layout hides it", async () => {
    const previousSettings = getClientSettings();
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      sidebarRowLayout: { hidden: ["projectIcon"] },
    });
    await using _restore = {
      [Symbol.asyncDispose]: async () => __setClientSettingsForTests(previousSettings),
    };
    const activeProject = project("active");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make("grouped-thread"),
        title: "Grouped thread",
        group: { id: "icon-group", name: "Icon group" },
      }),
    ]);
    vi.mocked(useServerConfigEnvironmentIds).mockReturnValue(
      new Set([activeProject.environmentId]),
    );
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const groupedRow = () =>
      screen.container.querySelector<HTMLElement>('[data-testid="sidebar-row-outline"]');
    await expect.poll(groupedRow).not.toBeNull();

    expect(groupedRow()!.querySelector('[data-slot="project-monogram"]')).toBeNull();
  });
});

describe("sidebar thread hover card", () => {
  it("lays a right-to-left machine name out right to left", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const machineName = "حاسوب المكتب الرئيسي في الطابق الثاني";
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(activeProject.id, 0)]);
    vi.mocked(useEnvironmentIdentities).mockReturnValue([
      { environmentId: activeProject.environmentId, label: machineName },
    ]);
    stack.defer(() => vi.mocked(useEnvironmentIdentities).mockRestore());
    await using screen = await render(
      <SharedTooltipProvider>
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      </SharedTooltipProvider>,
    );

    await userEvent.hover(screen.getByText("Thread 0").first());

    const cardLine = () =>
      Array.from(document.querySelectorAll('[data-slot="tooltip-popup"] .truncate')).find(
        (element) => element.textContent === machineName,
      );
    await expect.poll(() => cardLine()?.getAttribute("dir")).toBe("rtl");
  });
});

describe("sidebar thread project name", () => {
  // regression: #57096 a thread in a repository's subfolder project showed the repository's name
  it("names a subfolder project, not its repository group, on the thread row", async () => {
    const repositoryIdentity = {
      canonicalKey: "github.com/example-org/demo-repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example-org/demo-repo.git",
      },
      provider: SourceControlProviderKind.make("github"),
      owner: "example-org",
      name: "demo-repo",
      displayName: "example-org/demo-repo",
      rootPath: "/projects/demo-repo",
    };
    const root = {
      ...project("demo-repo"),
      workspaceRoot: "/projects/demo-repo",
      repositoryIdentity,
    };
    const storefront = {
      ...project("storefront"),
      workspaceRoot: "/projects/demo-repo/apps/storefront",
      repositoryIdentity,
    };
    vi.mocked(useProjects).mockReturnValue([root, storefront]);
    vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(storefront.id, 0)]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await expect.element(screen.getByText("Thread 0").first()).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Thread 0, storefront" }))
      .toBeInTheDocument();
  });
});

describe("sidebar needs you", () => {
  it.each([
    { name: "with something ready to try", readyCount: 2 },
    { name: "with only older work", readyCount: 0, olderTotal: 1 },
    { name: "with a list it could not read", readyCount: 0, failed: true },
  ])("draws no row for questions or finished work, $name", async (view) => {
    const web = project("web");
    const asking = { ...threadShell(web.id, 0), hasPendingApprovals: true };
    using stack = new DisposableStack();
    vi.mocked(useProjects).mockReturnValue([web]);
    vi.mocked(useQuietThreadShells).mockReturnValue([asking, threadShell(web.id, 1)]);
    inbox.view = {
      ...inbox.empty,
      needsYou: 3,
      readyCount: view.readyCount,
      olderTotal: view.olderTotal ?? 0,
    };
    inbox.failed = inbox.incomplete = view.failed === true;
    stack.defer(() => {
      inbox.view = inbox.empty;
      inbox.failed = inbox.incomplete = false;
      vi.mocked(useProjects).mockRestore();
      vi.mocked(useQuietThreadShells).mockRestore();
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /^(Needs you|Ready to try)/ }).elements()).toEqual([]);
  });
});

describe("sidebar Chief", () => {
  const environmentId = EnvironmentId.make("local");
  const chiefSnapshot = (
    profile: { on: boolean } | null,
    cards: ReadonlyArray<object>,
  ): ChiefSnapshot => ({
    chiefThreadId: profile === null ? null : ThreadId.make("chief-chat"),
    profile:
      profile === null
        ? null
        : {
            on: profile.on,
            createdAt: "2026-12-01T00:00:00.000Z",
            maySettings: true,
            notify: "questions",
          },
    cards: cards as ChiefSnapshot["cards"],
    comingUp: [],
    done: [],
    finished: [],
    handedOn: [],
    memories: [],
  });
  const answered = (profile: { on: boolean } | null, cards: ReadonlyArray<object> = []) =>
    AsyncResult.success(chiefSnapshot(profile, cards));
  const connection = (phase: "connected" | "offline") =>
    AsyncResult.success([{ phase }, Option.none()] as const);

  function setup(
    result: ChiefSnapshotResult,
    environments: ReadonlyArray<EnvironmentId> = [environmentId],
  ) {
    const stack = new DisposableStack();
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    vi.mocked(useQuietThreadShells).mockReturnValue([threadShell(web.id, 0)]);
    const chiefCards = ["chief:card-1", "chief:card-2", "chief:card-3"].map((id) => ({
      environmentId,
      id,
      threadId: "chief-chat",
    }));
    inbox.view = {
      ...inbox.empty,
      needsYou: 3,
      questionTotal: 3,
      questions: chiefCards,
      readyCount: 2,
    };
    appAtomRegistry.set(coordinatorTest.environments, environments);
    appAtomRegistry.set(coordinatorTest.connectionAtom(environmentId), connection("connected"));
    appAtomRegistry.set(chiefTest.snapshotAtom(environmentId), result);
    stack.defer(() => {
      inbox.view = inbox.empty;
      appAtomRegistry.set(coordinatorTest.environments, null);
      appAtomRegistry.set(coordinatorTest.connectionAtom(environmentId), AsyncResult.initial());
      appAtomRegistry.set(chiefTest.snapshotAtom(environmentId), AsyncResult.initial(true));
      vi.mocked(useProjects).mockRestore();
      vi.mocked(useQuietThreadShells).mockRestore();
    });
    return stack;
  }

  const ui = () => (
    <RegistryContext.Provider value={appAtomRegistry}>
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    </RegistryContext.Provider>
  );
  const chiefRow = (screen: Awaited<ReturnType<typeof render>>) =>
    screen.getByRole("button", { name: /^Chief/ });
  const rowsBelow = (screen: Awaited<ReturnType<typeof render>>) =>
    screen
      .getByRole("link", { name: /^(Needs you|Ready to try)/ })
      .elements()
      .map((link) => link.ariaLabel);

  const waiting = { id: "card-1", kind: "question", status: "open", otherwise: null, askedAt: "" };
  const work = (index: number, fields: object) => ({
    environmentId,
    threadId: `work-${index}`,
    doneAt: null,
    agedOutAt: null,
    ...fields,
  });
  const told = { name: "Edit your notes", firstStep: "Choose Notes in the sidebar" };

  it.each([
    { waits: "a question and ready work", cards: [waiting], ready: 11, line: "1 question" },
    { waits: "eleven things to try", cards: [], ready: 11, line: "3 to try" },
    // With no item that has a plain name, the older ones are the ready list.
    { waits: "only work without a plain name", cards: [], ready: 0, line: "1 to try" },
  ])("says at most one short thing under Chief with $waits", async ({ cards, ready, line }) => {
    using _stack = setup(answered({ on: true }, cards));
    inbox.view = {
      ...inbox.empty,
      ready: [
        work(0, { what: "Copy a repository for a backtest" }),
        ...Array.from({ length: ready }, (_, index) => work(index + 1, told)),
      ] as never,
    };
    await using screen = await render(ui());

    await expect.element(chiefRow(screen)).toBeVisible();
    expect(chiefRow(screen).element().textContent).toBe(`Chief${line}`);
    expect(rowsBelow(screen)).toEqual([]);
  });

  it.each([
    { name: "without workspaces", workspaces: false },
    { name: "in a workspace", workspaces: true },
  ])("lists Chief's open chat only at the top, and finds it by search, $name", async (view) => {
    using stack = setup(answered({ on: true }));
    const web = project("web");
    const chief = { ...threadShell(web.id, 0), id: ThreadId.make("chief-chat"), title: "Chief" };
    vi.mocked(useQuietThreadShells).mockReturnValue([chief, threadShell(web.id, 1)]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(environmentId, chief.id),
    });
    if (view.workspaces)
      appAtomRegistry.set(coordinatorTest.serverSettings, {
        ...DEFAULT_SERVER_SETTINGS,
        sidebarProfiles: [
          {
            id: "personal",
            name: "Personal",
            icon: "house",
            iconColor: "violet",
            theme: null,
            environmentIds: [environmentId],
            coordinatorEnvironmentId: null,
          },
        ],
      });
    stack.defer(() => {
      appAtomRegistry.set(coordinatorTest.serverSettings, null);
      vi.mocked(useThreadRouteTarget).mockReset();
    });
    await using screen = await render(ui());
    const listed = () =>
      screen.container.querySelector(`[data-sidebar-row="${environmentId}:${chief.id}"]`);

    await expect.element(screen.getByText("Thread 1").first()).toBeInTheDocument();
    await expect.element(chiefRow(screen)).toHaveAccessibleName("Chief");
    expect(listed()).toBeNull();

    await userEvent.fill(screen.getByRole("combobox", { name: "Search threads" }), "Chief");
    await expect
      .poll(() => screen.getByRole("option", { name: /Chief/ }).elements())
      .toHaveLength(1);
  });

  it("keeps the project filter when the open chat is Chief's", async () => {
    using stack = setup(answered({ on: true }));
    const web = project("web");
    const api = project("api");
    vi.mocked(useProjects).mockReturnValue([web, api]);
    const chief = { ...threadShell(web.id, 0), id: ThreadId.make("chief-chat") };
    vi.mocked(useQuietThreadShells).mockReturnValue([chief, threadShell(api.id, 1)]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(environmentId, chief.id),
    });
    const ui_ = useUiStateStore.getState();
    stack.defer(() => {
      useUiStateStore.setState(ui_, true);
      vi.mocked(useThreadRouteTarget).mockReset();
    });
    const filter = ["local:/projects/api"];
    useUiStateStore.setState({
      sidebarProjectScopeKeys: filter,
      sidebarExcludedEnvironmentIds: [],
    });

    await using screen = await render(ui());

    await expect.element(screen.getByText("Thread 1").first()).toBeInTheDocument();
    await expect.element(chiefRow(screen)).toHaveAccessibleName("Chief");
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual(filter);
  });

  it.each([
    { name: "there is no Chief", profile: null, line: "Set up" },
    { name: "Chief is switched off", profile: { on: false }, line: "Switched off" },
  ])("draws no rows below Chief when $name", async ({ profile, line }) => {
    using _stack = setup(answered(profile));
    await using screen = await render(ui());

    await expect.element(chiefRow(screen)).toHaveTextContent(`Chief${line}`);
    expect(rowsBelow(screen)).toEqual([]);
  });

  it.each([
    { name: "a chat", id: "thread-1" },
    { name: "Chief's own chat", id: "chief-chat" },
  ])("marks the open question of $name while Chief is switched off", async ({ id }) => {
    using _stack = setup(answered({ on: false }));
    const web = project("web");
    vi.mocked(useQuietThreadShells).mockReturnValue([
      {
        ...threadShell(web.id, 1),
        id: ThreadId.make(id),
        title: "Asking",
        hasPendingUserInput: true,
      },
    ]);
    await using screen = await render(ui());

    await expect.element(screen.getByText("Input", { exact: true })).toBeVisible();
  });

  it("says Chief's own chat has questions, ahead of anything ready", async () => {
    using stack = setup(answered({ on: true }));
    const chief = { ...threadShell(project("web").id, 0), id: ThreadId.make("chief-chat") };
    const asked = (key: string) => ({ key, summary: `${key}?` });
    vi.mocked(useThreadShell).mockReturnValue({
      ...chief,
      source: {
        ...chief.source,
        pendingRuntimeRequest: { id: "question:a", kind: "user_input" },
        openQuestions: [asked("a"), asked("b")],
      } as never,
    });
    stack.defer(() => void vi.mocked(useThreadShell).mockRestore());
    inbox.view = { ...inbox.empty, ready: [work(1, told)] as never };
    await using screen = await render(ui());

    await expect.element(chiefRow(screen)).toHaveTextContent("Chief2 questions");
  });

  it("shows no second line, and draws no rows, until the server answers", async () => {
    using _stack = setup(AsyncResult.initial(true));
    await using screen = await render(ui());

    await expect.element(chiefRow(screen)).toBeVisible();
    expect(chiefRow(screen).element().textContent).toBe("Chief");
    expect(rowsBelow(screen)).toEqual([]);

    await act(() =>
      appAtomRegistry.set(chiefTest.snapshotAtom(environmentId), answered({ on: true }, [waiting])),
    );

    await expect.element(chiefRow(screen)).toHaveTextContent("Chief1 question");
    expect(rowsBelow(screen)).toEqual([]);
  });

  it("does not go back to loading while a server that never answered is retried", async () => {
    using _stack = setup(AsyncResult.initial(true));
    const failed = { reason: "network", message: "Unreachable" };
    const report = (phase: "connecting" | "backoff", attempt: number, lastFailure: unknown) =>
      act(() =>
        appAtomRegistry.set(
          coordinatorTest.connectionAtom(environmentId),
          AsyncResult.success([{ phase, attempt, lastFailure }, Option.none()] as never),
        ),
      );
    await using screen = await render(ui());
    const text = () => chiefRow(screen).element().textContent;

    await report("connecting", 1, null);
    await expect.poll(text).toBe("Chief");

    await report("backoff", 1, failed);
    await expect.poll(text).toBe("ChiefSet up");

    await report("connecting", 2, failed);
    expect(text()).toBe("ChiefSet up");
  });

  it("draws no rows while Chief's server is offline", async () => {
    using _stack = setup(answered({ on: true }));
    await using screen = await render(ui());
    await expect.element(chiefRow(screen)).toHaveAccessibleName("Chief");
    expect(rowsBelow(screen)).toEqual([]);
    const report = (phase: "connected" | "offline") =>
      act(() =>
        appAtomRegistry.set(coordinatorTest.connectionAtom(environmentId), connection(phase)),
      );

    await report("offline");
    await expect.poll(() => chiefRow(screen).element().textContent).toMatch(/offline/i);
    expect(rowsBelow(screen)).toEqual([]);

    await report("connected");
    await expect.poll(() => rowsBelow(screen)).toEqual([]);
  });

  it("says Chief's server is offline and still opens Chief", async () => {
    using stack = setup(answered({ on: true }));
    vi.mocked(useEnvironment).mockImplementation(
      (id) => (id === environmentId ? { label: "devbox" } : null) as never,
    );
    stack.defer(() => void vi.mocked(useEnvironment).mockRestore());
    await using screen = await render(ui());
    await expect.element(chiefRow(screen)).toHaveAccessibleName("Chief");

    await act(() =>
      appAtomRegistry.set(coordinatorTest.connectionAtom(environmentId), connection("offline")),
    );

    await expect
      .poll(() => chiefRow(screen).element().textContent)
      .toMatch(/devbox offline since \d{1,2}:\d{2}/);
    await chiefRow(screen).click();
    expect(screen.router?.state.location.pathname).toBe("/chief");
  });

  it("offers setup when there are no servers", async () => {
    using _stack = setup(AsyncResult.initial(true), []);
    await using screen = await render(ui());

    await expect.element(chiefRow(screen)).toHaveTextContent("ChiefSet up");
    await chiefRow(screen).click();
    expect(screen.router?.state.location.pathname).toBe("/chief");
  });

  it("puts Chief above the workspace switcher", async () => {
    using stack = setup(answered({ on: true }));
    appAtomRegistry.set(coordinatorTest.serverSettings, {
      ...DEFAULT_SERVER_SETTINGS,
      sidebarProfiles: [
        {
          id: "personal",
          name: "Personal",
          icon: "house",
          iconColor: "violet",
          theme: null,
          environmentIds: [environmentId],
          coordinatorEnvironmentId: null,
        },
      ],
    });
    stack.defer(() => appAtomRegistry.set(coordinatorTest.serverSettings, null));
    await using screen = await render(ui());

    const switcher = screen.getByRole("group", { name: "Workspace" });
    await expect.element(switcher).toBeVisible();
    expect(chiefRow(screen).element().compareDocumentPosition(switcher.element())).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  const oldLink = () => {
    const root = createRootRoute();
    const router = createRouter({
      routeTree: root.addChildren([
        createRoute({
          getParentRoute: () => root,
          path: "/needs-you",
          component: needsYouRoute.options.component!,
        }),
        createRoute({ getParentRoute: () => root, path: "/chief", component: () => "Chief page" }),
      ]),
      history: createMemoryHistory({ initialEntries: ["/needs-you"] }),
      disableGlobalCatchBoundary: true,
    });
    const tree = (
      <RegistryContext.Provider value={appAtomRegistry}>
        <SidebarProvider>
          <RouterProvider router={router} />
        </SidebarProvider>
      </RegistryContext.Provider>
    );
    return { router, tree };
  };

  it("opens an old needs-you link at Chief once Chief is known to be on", async () => {
    using _stack = setup(AsyncResult.initial(true));
    const { router, tree } = oldLink();
    await using _screen = await render(tree, { router: false });

    await act(() =>
      appAtomRegistry.set(chiefTest.snapshotAtom(environmentId), answered({ on: true })),
    );

    await expect.poll(() => router.state.location.pathname).toBe("/chief");
  });

  it.each([
    { name: "Chief is switched off", on: false, phase: "connected" as const },
    { name: "Chief's server is offline", on: true, phase: "offline" as const },
  ])("keeps an old needs-you link on its page when $name", async ({ on, phase }) => {
    using _stack = setup(answered({ on }));
    appAtomRegistry.set(coordinatorTest.connectionAtom(environmentId), connection(phase));
    const { router, tree } = oldLink();
    await using screen = await render(tree, { router: false });

    await expect.element(screen.getByRole("heading", { name: "Needs you page" })).toBeVisible();
    expect(router.state.location.pathname).toBe("/needs-you");
  });
});
