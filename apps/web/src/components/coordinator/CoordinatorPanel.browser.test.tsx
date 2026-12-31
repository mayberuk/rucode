import "~/index.css";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  createRootRoute,
  createRoute,
  createRouter,
  createMemoryHistory,
  RouterProvider,
} from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { render } from "../../../test/render";
import { Route as chatRoute } from "../../routes/_chat";
import { Route as coordinatorRoute } from "../../routes/_chat.coordinator.$environmentId";
import { useThreadRouteRef, useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { FreshSessionRow } from "../chat/V2LifecycleRow";
import {
  getAppModalReturnThreadTarget,
  startMainAppLocationTracking,
} from "../sidebar/mainAppLocation";
import { CoordinatorPanel } from "./CoordinatorPanel";

const env = EnvironmentId.make("alpha");
const threadId = ThreadId.make("hidden");
const threadRef = { environmentId: env, threadId };
const feed = vi.hoisted(() => vi.fn());
vi.mock("./useCoordinator", () => ({ useCoordinatorFeed: (id: string | null) => feed(id) }));
vi.mock("../../rpc/coordinator", async (original) => ({
  ...(await original<typeof import("../../rpc/coordinator")>()),
  coordinatorSnapshotAtomFamily: () => routeSnapshot,
}));
vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));
vi.mock("../promptLinks/ThreadLinkPrompt", () => ({ ThreadLinkPrompt: () => null }));
vi.mock("../ThreadRouteView", () => ({
  ThreadRouteView: ({ target }: { target: unknown }) => {
    const palette = useThreadRouteTarget();
    const diff = useThreadRouteRef();
    return <output>{JSON.stringify({ target, palette, diff })}</output>;
  },
}));
function setup(result: unknown, standalone = false) {
  feed.mockReset().mockImplementation((id: string | null) => {
    if (standalone && id === null) return { kind: "loading" };
    expect(id).toBe(env);
    return result;
  });
}
const started = new Date(2026, 11, 14, 3, 15).toISOString();
const snapshot = {
  coordinatorThreadId: threadId,
  profile: { name: "Personal" },
  session: { threadId, sessionStartedAt: started, carriedOverItems: 14 },
};
const live = { kind: "live", snapshot, receivedAt: new Date(started) };
const routeSnapshot = Atom.make<
  AsyncResult.AsyncResult<{ coordinatorThreadId: ThreadId; profile: { name: string } | null }>
>(AsyncResult.initial());
function pageRouter() {
  const root = createRootRoute();
  const chat = createRoute({
    getParentRoute: () => root,
    id: "_chat",
    component: chatRoute.options.component!,
  });
  const page = createRoute({
    getParentRoute: () => chat,
    path: "/coordinator/$environmentId",
    component: coordinatorRoute.options.component!,
  });
  return createRouter({
    routeTree: root.addChildren([chat.addChildren([page])]),
    history: createMemoryHistory({ initialEntries: ["/coordinator/alpha"] }),
    disableGlobalCatchBoundary: true,
  });
}
it("opens one backing chat as the active palette and diff target", async () => {
  setup(live);
  using scope = new DisposableStack();
  scope.defer(appAtomRegistry.mount(routeSnapshot));
  scope.defer(() => appAtomRegistry.set(routeSnapshot, AsyncResult.initial()));
  appAtomRegistry.set(routeSnapshot, AsyncResult.success(snapshot));
  const router = pageRouter();
  await router.load();
  // The routed layout must receive the real coordinator params.
  await using screen = await render(
    <AppAtomRegistryProvider>
      <RouterProvider router={router} />
    </AppAtomRegistryProvider>,
    { router: false },
  );
  const target = { kind: "server", threadRef };
  expect(screen.container.querySelectorAll("output")).toHaveLength(1);
  expect(screen.container.textContent).toBe(
    JSON.stringify({ target, palette: target, diff: threadRef }),
  );
});
it("remembers the coordinator thread for modals when its snapshot arrives after navigation", async () => {
  appAtomRegistry.set(routeSnapshot, AsyncResult.initial());
  const router = pageRouter();
  await router.load();
  using scope = new DisposableStack();
  scope.defer(() => appAtomRegistry.set(routeSnapshot, AsyncResult.initial()));
  scope.defer(startMainAppLocationTracking(router));

  expect(getAppModalReturnThreadTarget()).toBeNull();
  appAtomRegistry.set(routeSnapshot, AsyncResult.success(snapshot));
  expect(getAppModalReturnThreadTarget()).toEqual({ kind: "server", threadRef });

  appAtomRegistry.set(routeSnapshot, AsyncResult.success({ ...snapshot, profile: null }));
  expect(getAppModalReturnThreadTarget()).toBeNull();
});
it("routes a login without a profile to settings even if a thread id lingers", async () => {
  setup({ ...live, snapshot: { ...snapshot, profile: null } });
  const router = pageRouter();
  await router.load();
  // The routed layout must receive the real coordinator params.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect.element(screen.getByText("No coordinator on this login")).toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: /Settings/ }))
    .toHaveAttribute("href", "/settings/coordinators?environment=alpha");
  expect(screen.container.querySelector("output")).toBeNull();
});
it("keeps all six loading rows until a live snapshot arrives", async () => {
  setup({ kind: "loading" });
  await using screen = await render(<CoordinatorPanel environmentId={env} />);
  expect(screen.container.querySelectorAll("[data-skeleton-row]")).toHaveLength(6);
  expect(screen.container.querySelector("a,output,button")).toBeNull();
  setup(live, true);
  await screen.rerender(<CoordinatorPanel environmentId={env} />);
  expect(screen.container.querySelectorAll("[data-skeleton-row]")).toHaveLength(0);
  expect(screen.container.querySelector("output")?.textContent).toContain(
    '"target":{"kind":"server","threadRef":{"environmentId":"alpha","threadId":"hidden"}}',
  );
});
it.each([
  ["not-configured", "The coordinator is not running here"],
  ["not-supported", "This server has no coordinator"],
  ["no-permission", "You do not have permission to see the coordinator"],
  ["failed", "Disk full"],
])("replaces loading with %s and retries the correct feed", async (reason, text) => {
  setup({ kind: "loading" });
  await using screen = await render(<CoordinatorPanel environmentId={env} />);
  const retry = vi.fn();
  setup(
    reason === "failed"
      ? { kind: "failed", detail: text, retry }
      : { kind: "unavailable", reason, retry },
  );
  await screen.rerender(<CoordinatorPanel environmentId={env} />);
  expect(screen.container.querySelectorAll("[data-skeleton-row],a,output")).toHaveLength(0);
  await expect.element(screen.getByText(text)).toBeVisible();
  await screen.getByRole("button", { name: "Retry" }).click();
  expect(retry).toHaveBeenCalledExactlyOnceWith();
});
it.each([
  [started, 14, "Fresh session · 03:15 · 14 items carried over"],
  [started, 0, "Fresh session · 03:15 · 0 items carried over"],
  [started, null, "Fresh session · 03:15"],
  [new Date(2026, 11, 13, 23, 59).toISOString(), 14, "Fresh session · 23:59"],
] as const)(
  "labels boundary %s with only its own carry count %s",
  async (createdAt, carriedOverItems, label) => {
    setup({
      ...live,
      snapshot: { ...snapshot, session: { ...snapshot.session, carriedOverItems } },
    });
    await using screen = await render(
      <FreshSessionRow threadRef={threadRef} createdAt={createdAt} timestampFormat="24-hour" />,
    );
    expect(screen.container.textContent).toBe(label);
  },
);
it("keeps the original divider on a different thread", async () => {
  setup(live);
  await using screen = await render(
    <FreshSessionRow
      threadRef={{ ...threadRef, threadId: ThreadId.make("worker") }}
      createdAt={started}
      timestampFormat="24-hour"
    />,
  );
  expect(screen.container.textContent).toBe("New session");
});
