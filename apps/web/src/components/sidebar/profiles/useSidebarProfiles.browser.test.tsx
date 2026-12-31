import { RegistryContext } from "@effect/atom-react";
import { RelayConnectionTarget } from "@t3tools/client-runtime/connection";
import { scopeThreadShell } from "@t3tools/client-runtime/state/models";
import { EMPTY_SHELL_STATE } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type SidebarProfile } from "@t3tools/contracts/settings";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type * as Atom from "effect/reactivity/Atom";
import { useLayoutEffect, useRef } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render, stubGlobal } from "../../../../test/render";
import { DraftId, useComposerDraftStore } from "../../../composerDraftStore";
import { environmentCatalog } from "../../../connection/catalog";
import { connectionAtomRuntime } from "../../../connection/runtime";
import { getThemeSnapshot, setTheme } from "../../../hooks/useTheme";
import { chiefSnapshotAtomFamily } from "../../../rpc/chief";
import { primaryServerSettingsAtom } from "../../../state/server";
import { environmentShell } from "../../../state/shell";
import { ToastProvider } from "../../ui/toast";
import { ACTIVE_PROFILE_STORAGE_KEY, readActiveProfileState } from "./activeProfile";
import { switchTheme } from "./switchTheme";
import { moveThreadToProfile, useSidebarProfiles } from "./useSidebarProfiles";

const HOME = EnvironmentId.make("home");
const OFFICE = EnvironmentId.make("office");
const AT = DateTime.makeUnsafe("2026-03-17T19:12:28.000Z");
const CODEX = ProviderInstanceId.make("codex");

const PERSONAL: SidebarProfile = {
  id: "personal",
  name: "Personal",
  icon: "house",
  iconColor: "violet",
  theme: "t3-chat",
  environmentIds: [HOME],
  coordinatorEnvironmentId: null,
};
const WORK: SidebarProfile = {
  ...PERSONAL,
  id: "work",
  name: "Work",
  theme: "ocean",
  environmentIds: [OFFICE],
};

function thread(environmentId: EnvironmentId, name: string, tags: ReadonlyArray<string> = []) {
  const id = ThreadId.make(name);
  return scopeThreadShell(environmentId, {
    id,
    projectId: ProjectId.make("project"),
    title: name,
    providerInstanceId: CODEX,
    modelSelection: { instanceId: CODEX, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: id, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: null,
    activeRunId: null,
    status: "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: AT,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: AT,
    deletedAt: null,
    tags: [...tags],
  });
}
const chat = thread(HOME, "chat");
const job = thread(OFFICE, "job");
const delegated = (tags: ReadonlyArray<string> = []) =>
  scopeThreadShell(HOME, {
    ...thread(HOME, "chat", tags).source,
    delegatedFrom: { environmentId: OFFICE, threadId: job.id, title: job.title },
  });

/** Stands in for the thread list: 1,000 px of rows in a 100 px viewport. */
function Sidebar() {
  const { profiles, active, switchTo, rememberScroll, restoreScroll } = useSidebarProfiles();
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (list.current) restoreScroll(list.current);
  }, [restoreScroll]);
  return (
    <>
      <output>{active?.name ?? "No workspace"}</output>
      {profiles.map(({ id, name }) => (
        <button key={id} type="button" onClick={() => switchTo(id)}>
          {name}
        </button>
      ))}
      <div
        ref={list}
        data-testid="list"
        style={{ height: 100, overflow: "auto" }}
        onScroll={(event) => rememberScroll(event.currentTarget)}
      >
        <div style={{ height: 1000 }} />
      </div>
    </>
  );
}

function createTestRouter(path: string) {
  const root = createRootRoute({
    component: () => (
      <>
        <Sidebar />
        <Outlet />
      </>
    ),
  });
  const paths = ["/", "/$environmentId/$threadId", "/draft/$draftId", "/settings", "/board"];
  // Chief's thread is looked up by this route id.
  const chat = createRoute({ getParentRoute: () => root, id: "_chat" });
  return createRouter({
    routeTree: root.addChildren([
      chat.addChildren([createRoute({ getParentRoute: () => chat, path: "/chief" })]),
      ...paths.map((routePath) => createRoute({ getParentRoute: () => root, path: routePath })),
    ]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
}

async function openSidebar(
  path: string,
  options: {
    readonly threads?: ReadonlyArray<ReturnType<typeof thread>>;
    readonly profiles?: ReadonlyArray<SidebarProfile>;
    readonly homeShell?: "live" | "cached";
  } = {},
) {
  // Offsets remembered by an earlier test are held until the page hides.
  window.dispatchEvent(new Event("pagehide"));
  localStorage.clear();
  setTheme("system");

  const { threads = [chat, job], profiles = [PERSONAL, WORK], homeShell = "live" } = options;
  // Not a primary connection, whose own settings would replace the seeded ones.
  const entry = (environmentId: EnvironmentId) => ({
    target: new RelayConnectionTarget({ environmentId, label: environmentId }),
    profile: Option.none(),
    enabled: true,
  });
  const shellOf = (environmentId: EnvironmentId, listed: typeof threads) =>
    AsyncResult.success({
      ...EMPTY_SHELL_STATE,
      snapshot: Option.some({
        schemaVersion: 1,
        snapshotSequence: 1,
        projects: [],
        threads: listed.flatMap((shell) =>
          shell.environmentId === environmentId ? [shell.source] : [],
        ),
        archivedThreads: [],
      }),
      status: homeShell,
    });
  const atoms: Array<Atom.Atom<unknown>> = [];
  const seed = <A,>(atom: Atom.Atom<A>, value: A) => {
    atoms.push(atom);
    return [atom, value, { skipInitialRun: true }] as const;
  };
  const registry = AtomRegistry.make({
    initialValues: [
      // No connection starts, so the values below are what the server last sent.
      seed(connectionAtomRuntime, AsyncResult.initial()),
      seed(
        environmentCatalog.catalogAtom,
        AsyncResult.success({
          isReady: true,
          entries: new Map([HOME, OFFICE].map((id) => [id, entry(id)])),
        }),
      ),
      seed(environmentShell.stateAtom(HOME), shellOf(HOME, threads)),
      seed(environmentShell.stateAtom(OFFICE), shellOf(OFFICE, threads)),
      seed(primaryServerSettingsAtom, { ...DEFAULT_SERVER_SETTINGS, sidebarProfiles: profiles }),
      // Chief's chat is HOME's `chat`, which belongs to the Personal workspace.
      seed(
        chiefSnapshotAtomFamily({ environmentId: HOME, input: {} }),
        AsyncResult.success({
          chiefThreadId: chat.id,
          profile: {
            on: true,
            createdAt: "2026-12-01T00:00:00.000Z",
            maySettings: true,
            notify: "questions",
          },
          cards: [],
          comingUp: [],
          done: [],
          finished: [],
          handedOn: [],
          memories: [],
        }) as never,
      ),
    ],
  });
  for (const atom of atoms) registry.mount(atom);

  const router = createTestRouter(path);
  await router.load();
  await using stack = new AsyncDisposableStack();
  stack.defer(() => registry.dispose());
  stack.use(
    await render(
      <RegistryContext value={registry}>
        <RouterProvider router={router} />
      </RegistryContext>,
      // The test needs a router that names the thread in its route.
      { router: false },
    ),
  );
  const app = stack.move();
  return {
    router,
    setThreads: (next: ReadonlyArray<ReturnType<typeof thread>>) =>
      act(() => {
        for (const id of [HOME, OFFICE]) {
          registry.ensureNode(environmentShell.stateAtom(id)).setInitialValue(shellOf(id, next));
        }
      }),
    open: (href: string) => act(() => router.navigate({ href })),
    [Symbol.asyncDispose]: () => app.disposeAsync(),
  };
}

const activeName = () => page.getByRole("status");
const switchWorkspace = (name: string) => userEvent.click(page.getByRole("button", { name }));
const themeId = () => getThemeSnapshot().theme;
const path = (router: { state: { location: { href: string } } }) => router.state.location.href;

describe("switching workspace", () => {
  it("restores the theme, the last page and the scroll offset of each workspace", async () => {
    await using app = await openSidebar("/home/chat");
    await expect.element(activeName()).toHaveTextContent("Personal");
    const list = page.getByTestId("list").element();
    list.scrollTop = 240;
    await vi.waitFor(() => expect(list.scrollTop).toBe(240));
    // The offset is read from the scroll event, which the browser sends with the next frame.
    await act(() => list.dispatchEvent(new Event("scroll")));
    window.dispatchEvent(new Event("pagehide"));
    expect(readActiveProfileState().places.personal?.scrollTop).toBe(240);

    await switchWorkspace("Work");
    await expect.element(activeName()).toHaveTextContent("Work");
    await vi.waitFor(() => expect(path(app.router)).toBe("/"));
    await vi.waitFor(() => expect(themeId()).toBe("ocean"));
    expect(list.scrollTop).toBe(0);
    await app.open("/office/job");

    await switchWorkspace("Personal");
    await vi.waitFor(() => expect(path(app.router)).toBe("/home/chat"));
    await vi.waitFor(() => expect(themeId()).toBe("t3-chat"));
    expect(list.scrollTop).toBe(240);

    await switchWorkspace("Work");
    await vi.waitFor(() => expect(path(app.router)).toBe("/office/job"));
  });

  it("returns to an unsent draft", async () => {
    await using app = await openSidebar("/draft/draft-1");
    await switchWorkspace("Work");
    await vi.waitFor(() => expect(path(app.router)).toBe("/"));
    await switchWorkspace("Personal");
    await vi.waitFor(() => expect(path(app.router)).toBe("/draft/draft-1"));
  });

  it.each([
    { last: "was deleted", threads: [job], homeShell: "live", expected: "/" },
    {
      last: "moved to another workspace",
      threads: [thread(HOME, "chat", ["profile:work"]), job],
      homeShell: "live",
      expected: "/",
    },
    { last: "has not loaded yet", threads: [job], homeShell: "cached", expected: "/home/chat" },
  ] as const)("opens $expected when the last chat $last", async (input) => {
    await using app = await openSidebar("/home/chat", { homeShell: input.homeShell });
    await switchWorkspace("Work");
    await app.open("/board");
    await app.setThreads(input.threads);

    await switchWorkspace("Personal");
    await vi.waitFor(() => expect(path(app.router)).toBe(input.expected));
    await expect.element(activeName()).toHaveTextContent("Personal");
  });

  it("does not come back to Settings, which opens over the page", async () => {
    await using app = await openSidebar("/home/chat");
    await app.open("/settings");
    await switchWorkspace("Work");
    await switchWorkspace("Personal");
    await vi.waitFor(() => expect(path(app.router)).toBe("/home/chat"));
  });
});

describe("opening a page", () => {
  it("follows a thread into its workspace without another navigation", async () => {
    await using app = await openSidebar("/home/chat");
    await expect.element(activeName()).toHaveTextContent("Personal");
    using navigate = vi.spyOn(app.router, "navigate");

    await act(() => app.router.history.push("/office/job"));
    await expect.element(activeName()).toHaveTextContent("Work");
    await vi.waitFor(() => expect(themeId()).toBe("ocean"));
    expect(path(app.router)).toBe("/office/job");
    expect(navigate).not.toHaveBeenCalled();

    await switchWorkspace("Personal");
    await vi.waitFor(() => expect(path(app.router)).toBe("/home/chat"));
  });

  it("keeps the workspace and theme when Chief's page opens", async () => {
    await using app = await openSidebar("/office/job");
    await expect.element(activeName()).toHaveTextContent("Work");
    await vi.waitFor(() => expect(themeId()).toBe("ocean"));

    await app.open("/chief");

    await vi.waitFor(() =>
      expect(readActiveProfileState().places.work?.route).toEqual({
        href: "/chief",
        threadKey: null,
      }),
    );
    await expect.element(activeName()).toHaveTextContent("Work");
    expect(themeId()).toBe("ocean");
  });

  it("follows a thread once its workspace is known", async () => {
    await using app = await openSidebar("/office/job", { threads: [chat] });
    await expect.element(activeName()).toHaveTextContent("Personal");
    await app.setThreads([chat, job]);
    await expect.element(activeName()).toHaveTextContent("Work");
    expect(readActiveProfileState().places).toEqual({
      work: { route: { href: "/office/job", threadKey: "office:job" }, scrollTop: 0 },
    });
  });

  it("follows the parent's workspace once a parent on another machine loads", async () => {
    await using app = await openSidebar("/home/chat", { threads: [delegated()] });
    await expect.element(activeName()).toHaveTextContent("Personal");
    await app.setThreads([delegated(), job]);
    await expect.element(activeName()).toHaveTextContent("Work");
    await vi.waitFor(() => expect(themeId()).toBe("ocean"));
    expect(readActiveProfileState().places.work?.route?.href).toBe("/home/chat");
  });

  it("stays when the open thread is moved while its parent is still loading", async () => {
    await using app = await openSidebar("/home/chat", { threads: [delegated()] });
    await app.setThreads([delegated(["profile:work"])]);
    await expect.element(activeName()).toHaveTextContent("Personal");
  });

  it("stays when a parent is moved after it has loaded", async () => {
    await using app = await openSidebar("/home/chat", { threads: [delegated()] });
    await app.setThreads([delegated(), thread(OFFICE, "job", ["profile:personal"])]);
    await app.setThreads([delegated(), job]);
    await expect.element(activeName()).toHaveTextContent("Personal");
  });

  it("stays in the workspace when the open thread moves out of it", async () => {
    await using app = await openSidebar("/home/chat");
    await expect.element(activeName()).toHaveTextContent("Personal");
    await app.setThreads([thread(HOME, "chat", ["profile:work"]), job]);
    await app.open("/home/chat?panel=diff");
    await expect.element(activeName()).toHaveTextContent("Personal");
  });

  it("keeps a new chat in the workspace it was started in until its tag arrives", async () => {
    await using app = await openSidebar("/office/job");
    await expect.element(activeName()).toHaveTextContent("Work");
    const draftId = DraftId.make("draft-1");
    await app.open(`/draft/${draftId}`);
    using _drafts = {
      [Symbol.dispose]: () => useComposerDraftStore.setState({ promotedDraftRedirects: {} }),
    };
    useComposerDraftStore.setState({
      promotedDraftRedirects: { [draftId]: { environmentId: HOME, threadId: chat.id } },
    });
    await app.open("/home/chat");
    await expect.element(activeName()).toHaveTextContent("Work");

    await app.setThreads([thread(HOME, "chat", ["profile:work"]), job]);
    expect(readActiveProfileState()).toMatchObject({
      activeId: "work",
      places: { work: { route: { href: "/home/chat", threadKey: "home:chat" } } },
    });
  });

  it("follows a switch made in another tab", async () => {
    await using _app = await openSidebar("/board");
    await expect.element(activeName()).toHaveTextContent("Personal");
    await act(() => {
      const newValue = JSON.stringify({ activeId: "work", places: {} });
      localStorage.setItem(ACTIVE_PROFILE_STORAGE_KEY, newValue);
      window.dispatchEvent(
        new StorageEvent("storage", { key: ACTIVE_PROFILE_STORAGE_KEY, newValue }),
      );
    });
    await expect.element(activeName()).toHaveTextContent("Work");
  });

  it("keeps another workspace's last page when another tab switches to it", async () => {
    await using app = await openSidebar("/board");
    const last = { route: { href: "/office/job", threadKey: "office:job" }, scrollTop: 0 };
    await act(() => {
      const newValue = JSON.stringify({ activeId: "work", places: { work: last } });
      localStorage.setItem(ACTIVE_PROFILE_STORAGE_KEY, newValue);
      window.dispatchEvent(
        new StorageEvent("storage", { key: ACTIVE_PROFILE_STORAGE_KEY, newValue }),
      );
    });
    await app.setThreads([chat, job, thread(HOME, "new")]);
    expect(readActiveProfileState().places.work).toEqual(last);
  });

  it("saves nothing while no workspace is set up", async () => {
    await using app = await openSidebar("/home/chat", { profiles: [] });
    await app.open("/office/job");
    await expect.element(activeName()).toHaveTextContent("No workspace");
    expect(localStorage.getItem(ACTIVE_PROFILE_STORAGE_KEY)).toBeNull();
  });
});

describe("switchTheme", () => {
  const reducedMotion = (matches: boolean) => {
    const real = window.matchMedia;
    return stubGlobal("matchMedia", (query: string) =>
      query === "(prefers-reduced-motion: reduce)" ? { matches } : real.call(window, query),
    );
  };

  it("cross-fades for 150 ms", async () => {
    setTheme("t3-chat");
    using _motion = reducedMotion(false);
    using start = vi.spyOn(document, "startViewTransition");
    switchTheme("ocean");
    const transition = start.mock.results[0]!.value as ViewTransition;
    await transition.ready;
    expect(themeId()).toBe("ocean");
    const durations = document
      .getAnimations()
      .flatMap(({ effect }) =>
        effect instanceof KeyframeEffect && effect.pseudoElement?.startsWith("::view-transition")
          ? [effect.getTiming().duration]
          : [],
      );
    expect(new Set(durations)).toEqual(new Set([150]));
    transition.skipTransition();
  });

  it("switches at once with reduced motion", () => {
    setTheme("t3-chat");
    using _motion = reducedMotion(true);
    using start = vi.spyOn(document, "startViewTransition");
    switchTheme("ocean");
    expect(themeId()).toBe("ocean");
    expect(start).not.toHaveBeenCalled();
  });

  it("switches at once in a browser without view transitions", () => {
    setTheme("t3-chat");
    using _motion = reducedMotion(false);
    using _api = shadow(document, "startViewTransition", undefined);
    switchTheme("ocean");
    expect(themeId()).toBe("ocean");
  });

  it("does not animate a theme that is already active", () => {
    setTheme("ocean");
    using _motion = reducedMotion(false);
    using start = vi.spyOn(document, "startViewTransition");
    switchTheme("ocean");
    expect(start).not.toHaveBeenCalled();
    expect(themeId()).toBe("ocean");
  });

  it.each([null, "a-theme-this-client-lacks"])("keeps the current theme for %s", (next) => {
    setTheme("grove");
    using _motion = reducedMotion(true);
    switchTheme(next);
    expect(themeId()).toBe("grove");
  });

  it("ends on the newest of two quick switches", async () => {
    setTheme("t3-chat");
    using _motion = reducedMotion(false);
    using start = vi.spyOn(document, "startViewTransition");
    switchTheme("ocean");
    switchTheme("t3-chat");
    await (start.mock.results[0]!.value as ViewTransition).updateCallbackDone;
    expect(themeId()).toBe("t3-chat");
  });
});

describe("moveThreadToProfile", () => {
  const tagged = thread(HOME, "chat", ["keep", "profile:personal", "profile:lab"]);
  const write = (tag: string, on: boolean) => ({
    environmentId: HOME,
    input: { threadId: tagged.id, tag, tagged: on },
  });

  it("sets the new workspace tag first, then removes only the other workspace tags", async () => {
    const setTag = vi.fn(async () => AsyncResult.success({ sequence: 1 }));
    await expect(moveThreadToProfile({ thread: tagged, profileId: "work", setTag })).resolves.toBe(
      true,
    );
    expect(setTag.mock.calls).toEqual([
      [write("profile:work", true)],
      [write("profile:personal", false)],
      [write("profile:lab", false)],
    ]);
  });

  it("reports a failed move when the newer tag that wins could not be removed", async () => {
    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);
    const held = thread(HOME, "chat", ["profile:work", "profile:personal"]);
    const setTag = vi.fn(async ({ input }: { input: { tagged: boolean } }) =>
      input.tagged
        ? AsyncResult.success({ sequence: 1 })
        : AsyncResult.failure(Cause.fail(new Error("The connection dropped."))),
    );
    await expect(moveThreadToProfile({ thread: held, profileId: "work", setTag })).resolves.toBe(
      false,
    );
    await expect.element(page.getByText("Failed to move thread")).toBeVisible();
  });

  it("reports a refused move and keeps the old tag", async () => {
    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);
    const setTag = vi.fn(async () =>
      AsyncResult.failure(Cause.fail(new Error("The server refused the tag."))),
    );
    await expect(moveThreadToProfile({ thread: tagged, profileId: "work", setTag })).resolves.toBe(
      false,
    );
    expect(setTag.mock.calls).toEqual([[write("profile:work", true)]]);
    await expect.element(page.getByText("Failed to move thread")).toBeVisible();
    await expect.element(page.getByText("The server refused the tag.")).toBeVisible();
  });
});

function shadow(target: object, name: string, value: unknown): Disposable {
  Object.defineProperty(target, name, { value, configurable: true });
  return { [Symbol.dispose]: () => void Reflect.deleteProperty(target, name) };
}
