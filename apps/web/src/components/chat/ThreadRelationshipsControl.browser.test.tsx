import "~/index.css";
import {
  EnvironmentId,
  NodeId,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2ThreadFamily,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page } from "vite-plus/test/browser";

import "~/index.css";

const state = vi.hoisted(() => ({
  projection: null as unknown,
  commandSucceeds: false,
  relatedShells: [] as unknown[],
  remoteShells: new Map<string, { title: string; source?: OrchestrationV2ThreadShell }>(),
  connectedEnvironment: null as EnvironmentId | null,
  savedOfflineEnvironment: null as EnvironmentId | null,
  linkedEnvironments: new Map<EnvironmentId, string>(),
  remoteDrivers: [] as { environmentId: EnvironmentId; id: ThreadId; title: string }[],
  family: null as OrchestrationV2ThreadFamily | null,
  familyQuery: {},
  providers: new Map<EnvironmentId, ReadonlyArray<ServerProvider>>(),
  threadTitles: {} as Record<string, string>,
  threadTitlesLookup: "settled" as "settled" | "pending" | "failed",
  archivedThreads: [] as unknown[],
  titlesRead: null as ((value: unknown) => unknown) | null,
  hiddenKeys: new Set<string>(),
}));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((atom: unknown) =>
    atom === null
      ? { data: null, isSuccess: false, isPending: false }
      : atom === state.familyQuery || state.threadTitlesLookup === "settled"
        ? {
            data: atom === state.familyQuery ? state.family : state.threadTitles,
            isSuccess: true,
            isPending: false,
            error: null,
          }
        : {
            data: null,
            isSuccess: false,
            isPending: state.threadTitlesLookup === "pending",
            error: state.threadTitlesLookup === "failed" ? "Lookup failed" : null,
          }) as never,
}));

vi.mock(import("../../state/orchestration"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      threadFamily: () => state.familyQuery as never,
    },
  };
});

vi.mock(import("@effect/atom-react"), async (original) => ({
  ...(await original()),
  useAtomValue: (() => false) as never,
}));

vi.mock(import("../../state/entities"), () => ({
  useReopenedRemoteTasks: () => new Set(),
  useQuietThreadShell: ((ref: { environmentId: EnvironmentId; threadId: ThreadId } | null) =>
    ref ? (state.remoteShells.get(`${ref.environmentId}/${ref.threadId}`) ?? null) : null) as never,
  useQuietThreadShellSelector: ((
    ref: { environmentId: EnvironmentId; threadId: ThreadId } | null,
    select: (shell: { title: string } | null) => unknown,
  ) =>
    select(
      ref ? (state.remoteShells.get(`${ref.environmentId}/${ref.threadId}`) ?? null) : null,
    )) as never,
  useQuietThreadProjection: ((ref: unknown) =>
    ref === null ? null : { projection: state.projection }) as never,
  useThreadRelationshipShells: (() =>
    state.projection === null
      ? []
      : [(state.projection as { thread: unknown }).thread, ...state.relatedShells]) as never,
  useProjects: (() => []) as never,
  useRemoteDriverShells: (() => state.remoteDrivers) as never,
  useHiddenThreadKeys: (() => state.hiddenKeys) as never,
  useAnyEnvironmentHiding: (() => false) as never,
  useThreadHasSubagents: (() => false) as never,
}));
vi.mock(import("../../state/environments"), () => ({
  // The click rule reads the client setting, whose module asks for these.
  useEnvironments: (() => []) as never,
  usePrimaryEnvironment: (() => null) as never,
  useEnvironmentLabel: ((id: EnvironmentId | null) =>
    id !== null && (id === state.connectedEnvironment || id === state.savedOfflineEnvironment)
      ? "Linked machine"
      : null) as never,
  useEnvironmentConnected: ((id: EnvironmentId | null) =>
    id !== null && id === state.connectedEnvironment) as never,
  useEnvironmentProvidersIgnoringCheckedAt: () => state.providers,
}));
vi.mock(import("../../state/presentation"), async (original) => ({
  ...(await original()),
  useEnvironmentConnection: ((id: EnvironmentId | null) => ({
    connection:
      id !== null && id === state.savedOfflineEnvironment ? { phase: "disconnected" } : null,
  })) as never,
}));
vi.mock(import("../../state/peerLinks"), () => ({
  peerLinkEnvironment: { readThread: {} } as never,
  useLinkedEnvironments: (() => state.linkedEnvironments) as never,
}));
vi.mock(import("../../lib/archivedThreadsState"), () => ({
  useArchivedThreadSnapshots: (() => ({
    snapshots: [{ environmentId: "environment", snapshot: { threads: state.archivedThreads } }],
  })) as never,
}));
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: ((command: unknown) => async (value: unknown) => {
    if (command === threadTitlesRead && state.titlesRead !== null) return state.titlesRead(value);
    return state.commandSucceeds
      ? AsyncResult.success(undefined)
      : AsyncResult.failure(Cause.fail(new Error("Connection lost")));
  }) as never,
}));

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey } from "@t3tools/client-runtime/state/entities";

import { render } from "../../../test/render";
import { isMacPlatform } from "../../lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { threadTitlesRead } from "../../state/orchestration";
import { makeThreadProjectionFixture } from "../../test-fixtures";
import { ToastProvider } from "../ui/toast";
import { ThreadRelationshipsPanel } from "./ThreadRelationshipsControl";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("fork");

function setup() {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  state.commandSucceeds = false;
  state.relatedShells = [];
  state.remoteShells.clear();
  state.connectedEnvironment = null;
  state.savedOfflineEnvironment = null;
  state.linkedEnvironments.clear();
  state.remoteDrivers = [];
  state.family = null;
  state.providers = new Map();
  state.threadTitles = { source: "Source" };
  state.threadTitlesLookup = "settled";
  state.archivedThreads = [];
  state.titlesRead = null;
  state.hiddenKeys = new Set();
  state.projection = {
    thread: {
      id: threadId,
      title: "Fork",
      activeProviderThreadId: null,
      lineage: { parentThreadId: ThreadId.make("source"), relationshipToParent: "fork" },
      forkedFrom: null,
    },
    runs: [{ id: "run", ordinal: 1, status: "completed" }],
    subagents: [],
    contextTransfers: [],
    providerThreads: [],
    providerSessions: [{ id: "session", status: "ready" }],
  };
}

it.each([["merge", "Could not merge back"]])(
  "clears the previous %s error after a successful retry",
  async (action, title) => {
    setup();
    await using screen = await render(
      <ToastProvider timeout={0}>
        <ThreadRelationshipsPanel
          environmentId={environmentId}
          threadId={threadId}
          showLineage
          showSideChats
        />
      </ToastProvider>,
      { router: "/environment/fork" },
    );

    const runAction = async () => {
      if (action === "merge") {
        await screen.getByRole("button", { name: "Merge back to source conversation" }).click();
      } else {
        await screen.getByRole("button", { name: "More thread actions" }).click();
        await page.getByRole("menuitem", { name: "Disconnect agent session" }).click();
      }
    };

    await runAction();
    await expect.element(page.getByText(title, { exact: true })).toBeVisible();
    expect(screen.router?.state.location.pathname).toBe("/environment/fork");

    state.commandSucceeds = true;
    await runAction();

    await expect.element(page.getByText(title, { exact: true })).not.toBeInTheDocument();
    await vi.waitFor(() => {
      expect(screen.router?.state.location.pathname).toBe(
        action === "merge" ? "/environment/source" : "/environment/fork",
      );
    });
    if (action === "disconnect") {
      await expect
        .element(screen.getByRole("button", { name: "More thread actions" }))
        .toBeEnabled();
    }
  },
);

it("waits for the title lookup before showing a transfer whose thread has no shell", async () => {
  setup();
  const deletedSideChat = "deleted-side-chat";
  state.projection = {
    ...(state.projection as object),
    contextTransfers: [
      {
        sourceThreadId: threadId,
        targetThreadId: ThreadId.make(deletedSideChat),
        status: "completed",
      },
    ],
  };
  const panel = (
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats
    />
  );

  state.threadTitlesLookup = "pending";
  const pending = await render(panel);
  await expect.element(pending.getByText("source", { exact: true })).toBeVisible();
  expect(pending.container.textContent).not.toContain(deletedSideChat);
  await pending[Symbol.asyncDispose]();

  state.threadTitlesLookup = "failed";
  await using failed = await render(panel);
  await expect.element(failed.getByText(deletedSideChat, { exact: true })).toBeVisible();
});

it("opens an idle child beside the thread, and in its place with the modifier", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  const childId = ThreadId.make("omitted-child");
  const environmentId = EnvironmentId.make("local");
  state.projection = {
    ...projection,
    subagents: [
      {
        id: NodeId.make("agent"),
        threadId: projection.thread.id,
        runId: null,
        parentNodeId: NodeId.make("parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "codex",
        providerInstanceId: projection.thread.providerInstanceId,
        providerThreadId: null,
        childThreadId: childId,
        nativeTaskRef: null,
        prompt: "Inspect the change",
        title: "Idle child",
        model: null,
        status: "completed",
        result: null,
        startedAt: null,
        completedAt: projection.thread.updatedAt,
        updatedAt: projection.thread.updatedAt,
      },
    ],
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats
    />,
  );
  await screen.getByRole("button", { name: /Previous agents/ }).click();
  const child = screen.getByRole("button", { name: /Idle child/ });
  await expect.element(child).toBeEnabled();
  const panelRef = scopeThreadRef(environmentId, projection.thread.id);
  const panel = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, panelRef);
  await child.click();
  expect(panel()).toMatchObject({
    isOpen: true,
    activeSurfaceId: "thread:omitted-child",
    surfaces: [{ kind: "thread", threadId: childId }],
  });
  expect(screen.router?.state.location.pathname).toBe("/");
  // Idle children can be omitted from the shell; the route loads the child's own detail.
  await child.click({ modifiers: [isMacPlatform(navigator.platform) ? "Meta" : "Control"] });
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/local/omitted-child"),
  );
  expect(panel().surfaces).toHaveLength(1);
});

const renderLineage = () =>
  render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={false}
    />,
  );

it.each([
  ["handedOffFrom", "Handed off from"],
  ["handedOffTo", "Handed off to"],
] as const)("shows and opens a same-environment %s thread", async (field, label) => {
  setup();
  const linkedId = ThreadId.make("handoff-peer");
  const linked = {
    id: linkedId,
    title: "Current handoff title",
    lineage: { parentThreadId: null, sideChat: field === "handedOffFrom" },
    status: "completed",
  } as OrchestrationV2ThreadShell;
  state.remoteShells.set(`${environmentId}/${linkedId}`, { title: linked.title, source: linked });
  state.threadTitles[linkedId] = linked.title;
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    thread: {
      id: threadId,
      title: "Current thread",
      lineage: { parentThreadId: null },
      [field]: {
        environmentId,
        threadId: linkedId,
        title: "Stored handoff title",
        ...(field === "handedOffFrom" ? { file: "/handoffs/task.md" } : {}),
      },
    },
  };
  await using screen = await renderLineage();
  const row = screen.getByRole("button", { name: /Current handoff title/ });
  await expect.element(row.getByText(label, { exact: true })).toBeVisible();
  await row.click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe(`/${environmentId}/${linkedId}`),
  );
});

it.each([
  ["handedOffFrom", "Handed off from"],
  ["handedOffTo", "Handed off to"],
] as const)("shows the stored %s title when its environment cannot load", async (field, label) => {
  setup();
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    thread: {
      id: threadId,
      title: "Current thread",
      lineage: { parentThreadId: null },
      [field]: {
        environmentId: EnvironmentId.make("unavailable"),
        threadId: ThreadId.make("remote-thread"),
        title: "Stored remote title",
        ...(field === "handedOffFrom" ? { file: "/handoffs/task.md" } : {}),
      },
    },
  };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={threadId}
        showLineage
        showSideChats={false}
      />
    </ToastProvider>,
  );
  const row = screen.getByRole("button", { name: /Stored remote title/ });
  await expect.element(row.getByText(label, { exact: true })).toBeVisible();
  await row.click();
  await expect
    .element(
      page.getByText("Connect to the linked environment to open this thread", { exact: true }),
    )
    .toBeVisible();
});

it("shows the stored destination title when a local handoff is omitted from the shell", async () => {
  setup();
  state.projection = {
    ...(state.projection as Record<string, unknown>),
    thread: {
      id: threadId,
      title: "Current thread",
      lineage: { parentThreadId: null },
      handedOffTo: {
        environmentId,
        threadId: ThreadId.make("omitted-handoff"),
        title: "Omitted destination",
      },
    },
  };
  await using screen = await renderLineage();
  const row = screen.getByRole("button", { name: /Omitted destination/ });
  await expect.element(row.getByText("Handed off to", { exact: true })).toBeVisible();
});

it("lays a right-to-left parent thread title out right to left", async () => {
  setup();
  const parentTitle = "مراجعة صفحة الإعدادات قبل إطلاق النسخة الجديدة";
  state.threadTitles = { source: parentTitle };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats
    />,
  );
  const title = screen.getByText(parentTitle, { exact: true });
  await expect.element(title).toBeVisible();
  expect(title.element().getAttribute("dir")).toBe("rtl");
});

it("lays a right-to-left title out right to left in the Lineage row tooltip", async () => {
  setup();
  const parentTitle = "مراجعة صفحة الإعدادات قبل إطلاق النسخة الجديدة (v2)";
  state.threadTitles = { source: parentTitle };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats
    />,
  );
  await screen.getByText(parentTitle, { exact: true }).hover();
  const tooltipTitle = page.getByText(parentTitle, { exact: true }).last();
  await vi.waitFor(() => {
    expect(page.getByText(parentTitle, { exact: true }).all()).toHaveLength(2);
  });
  await expect.element(tooltipTitle).toBeVisible();
  expect(tooltipTitle.element().closest("button")).toBeNull();
  expect(tooltipTitle.element().getAttribute("dir")).toBe("rtl");
});

it("shows a queued follow-up to a linked-environment thread in that thread's one row", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  const remoteChild = {
    environmentId: EnvironmentId.make("linked"),
    threadId: ThreadId.make("remote-thread"),
    label: "Linked machine",
  };
  const task = (id: string, status: string, startedAt: string, completedAt: string | null) => ({
    id: NodeId.make(id),
    threadId: projection.thread.id,
    runId: null,
    parentNodeId: NodeId.make("parent"),
    origin: "app_owned",
    createdBy: "agent",
    driver: "claudeAgent",
    providerInstanceId: projection.thread.providerInstanceId,
    providerThreadId: null,
    childThreadId: null,
    remoteChild,
    nativeTaskRef: null,
    prompt: id,
    title: "Remote work",
    model: null,
    status,
    result: null,
    startedAt: DateTime.makeUnsafe(startedAt),
    completedAt: completedAt === null ? null : DateTime.makeUnsafe(completedAt),
    updatedAt: DateTime.makeUnsafe(startedAt),
  });
  state.remoteShells.set("linked/remote-thread", { title: "Remote work" });
  state.projection = {
    ...projection,
    subagents: [
      task("delegate", "completed", "2026-12-17T12:45:00.000Z", "2026-12-17T13:10:59.000Z"),
      task("follow-up-1", "running", "2026-12-17T13:11:37.000Z", null),
      task("follow-up-2", "pending", "2026-12-17T13:15:09.000Z", null),
    ],
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats
    />,
  );
  await expect.element(screen.getByText("Lineage · 1 running")).toBeVisible();
  // Previous agents stays collapsed, so every visible row is in the active group.
  expect(screen.getByRole("button", { name: /Remote work/ }).all()).toHaveLength(1);
});

it("formats subagent tooltip previews as plain text and hides completion placeholders", async () => {
  setup();
  const projection = makeThreadProjectionFixture();
  const completed = (id: string, title: string, result: string) => ({
    id: NodeId.make(id),
    threadId: projection.thread.id,
    runId: null,
    parentNodeId: NodeId.make("parent"),
    origin: "app_owned",
    createdBy: "agent",
    driver: "codex",
    providerInstanceId: projection.thread.providerInstanceId,
    providerThreadId: null,
    childThreadId: ThreadId.make(id),
    nativeTaskRef: null,
    prompt: title,
    title,
    model: null,
    status: "completed",
    result,
    startedAt: null,
    completedAt: projection.thread.updatedAt,
    updatedAt: projection.thread.updatedAt,
  });
  state.projection = {
    ...projection,
    subagents: [
      completed("md-child", "Markdown child", "## Heading\n**Result:** fixed `src/*.ts`"),
      completed("placeholder-child", "Placeholder child", "Child task ended with status completed"),
    ],
  };
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={projection.thread.id}
      showLineage
      showSideChats
    />,
  );
  await screen.getByRole("button", { name: /Previous agents/ }).click();

  const waitForTooltip = async (title: string) => {
    let text = "";
    await vi.waitFor(() => {
      const popup = document.querySelector("[data-slot='tooltip-popup']");
      expect(popup?.textContent).toContain(title);
      text = popup?.textContent ?? "";
    });
    return text;
  };

  await screen.getByRole("button", { name: /Markdown child/ }).hover();
  const markdownTooltip = await waitForTooltip("Markdown child");
  expect(markdownTooltip).toContain("Heading Result: fixed src/*.ts");
  expect(markdownTooltip).not.toContain("## Heading");
  expect(markdownTooltip).not.toContain("**Result:**");

  await screen.getByRole("button", { name: /Placeholder child/ }).hover();
  const placeholderTooltip = await waitForTooltip("Placeholder child");
  expect(placeholderTooltip).not.toContain("Child task ended with status completed");
});

const coordinatorId = ThreadId.make("coordinator");
const coordinatorKey = `${environmentId}/${coordinatorId}`;

function setupOverseen(thread: Record<string, unknown> = {}) {
  setup();
  const projection = state.projection as { thread: Record<string, unknown> };
  state.projection = {
    ...projection,
    thread: { ...projection.thread, overseenByThreadId: coordinatorId, ...thread },
  };
}

const loadCoordinator = () => state.remoteShells.set(coordinatorKey, { title: "Ship the release" });

const panel = (showSideChats = false) => (
  <ToastProvider timeout={0}>
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={threadId}
      showLineage
      showSideChats={showSideChats}
    />
  </ToastProvider>
);

const readingTitles = (result: unknown) => (value: unknown) => {
  expect(value).toEqual({ environmentId, input: { threadIds: [coordinatorId] } });
  return result;
};

it.each([
  ["a thread on this server", {}, "Source"],
  [
    "a thread on a linked environment",
    {
      lineage: { parentThreadId: null, relationshipToParent: null },
      delegatedFrom: { environmentId: "linked", threadId: "planner", title: "Linked planner" },
    },
    "Linked planner",
  ],
])(
  "puts the coordinator first in Lineage, above the row for %s that started the work",
  async (_name, thread, parentTitle) => {
    setupOverseen(thread);
    loadCoordinator();
    await using screen = await render(panel(), { router: "/environment/fork" });
    await expect.element(screen.getByText("Lineage", { exact: true })).toBeVisible();
    const rows = Array.from(screen.container.querySelectorAll("li"));
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toBe("Overseen by Ship the release");
    expect(rows[0]!.querySelector("svg.lucide-orbit")).not.toBeNull();
    expect(rows[1]!.textContent).toContain(parentTitle);
    await screen.getByRole("button", { name: "Overseen by Ship the release" }).click();
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe("/environment/coordinator"),
    );
  },
);

it("names the coordinator Coordinator until its thread loads, with no other relationship", async () => {
  setupOverseen({ lineage: { parentThreadId: null, relationshipToParent: null } });
  await using screen = await render(panel());
  await expect.element(screen.getByText("Lineage", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Overseen by Coordinator" }))
    .toBeVisible();
  loadCoordinator();
  // The panel is memoized, so change a prop to make it read the shell again.
  await screen.rerender(panel(true));
  await expect
    .element(screen.getByRole("button", { name: "Overseen by Ship the release" }))
    .toBeVisible();
  expect(screen.container.textContent).not.toContain("Overseen by Coordinator");
});

it.each([null, undefined])("shows no overseer row for an overseer of %s", async (overseer) => {
  setupOverseen({ overseenByThreadId: overseer });
  loadCoordinator();
  await using screen = await render(panel());
  await expect.element(screen.getByText("Source", { exact: true })).toBeVisible();
  expect(screen.container.textContent).not.toContain("Overseen by");
});

it("leaves a hidden coordinator out of Lineage", async () => {
  setupOverseen();
  loadCoordinator();
  state.hiddenKeys = new Set([threadKey({ environmentId, threadId: coordinatorId })]);
  await using screen = await render(panel());
  await expect.element(screen.getByText("Source", { exact: true })).toBeVisible();
  expect(screen.container.textContent).not.toContain("Overseen by");
});

it("opens a coordinator that exists but has no shell yet", async () => {
  setupOverseen();
  state.titlesRead = readingTitles(AsyncResult.success({ [coordinatorId]: "Ship the release" }));
  await using screen = await render(panel(), { router: "/environment/fork" });
  await screen.getByRole("button", { name: "Overseen by Coordinator" }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/environment/coordinator"),
  );
});

it.each([
  ["cannot be read", AsyncResult.failure(Cause.fail(new Error("Connection lost")))],
  ["is gone", AsyncResult.success({})],
])("keeps the row and says so when the coordinator's thread %s", async (_name, result) => {
  setupOverseen();
  state.titlesRead = readingTitles(result);
  await using screen = await render(panel(), { router: "/environment/fork" });
  const row = screen.getByRole("button", { name: "Overseen by Coordinator" });
  await row.click();
  await expect.element(page.getByText("Could not open the thread", { exact: true })).toBeVisible();
  await expect.element(row).toBeVisible();
  expect(screen.router?.state.location.pathname).toBe("/environment/fork");
});

it("reads a coordinator once and does not pull the user back after they move on", async () => {
  setupOverseen();
  const reply = Promise.withResolvers<unknown>();
  let reads = 0;
  state.titlesRead = (value) => {
    reads += 1;
    return readingTitles(reply.promise)(value);
  };
  await using screen = await render(panel(), { router: "/environment/fork" });
  const row = screen.getByRole("button", { name: "Overseen by Coordinator" });
  await row.click();
  await row.click();
  expect(reads).toBe(1);
  await screen.router!.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId, threadId: "elsewhere" },
  });
  reply.resolve(AsyncResult.success({ [coordinatorId]: "Ship the release" }));
  await reply.promise;
  expect(screen.router?.state.location.pathname).toBe("/environment/elsewhere");
});

const planningId = ThreadId.make("planning");
const driverId = ThreadId.make("driver");
const driverTitle = "Driving the ticket page update ".repeat(4).slice(0, 120);
const remoteEnvironmentId = EnvironmentId.make("remote");

function setupDriver(remote = false, connected = false) {
  setup();
  const fixture = makeThreadProjectionFixture();
  const planning = {
    ...fixture,
    thread: {
      ...fixture.thread,
      id: planningId,
      title: "Ticket page plan",
      activityRunStatus: "completed" as const,
      snoozedUntil: "2099-01-01T02:00:00Z",
    },
  };
  const driver = {
    ...fixture,
    thread: {
      ...fixture.thread,
      id: driverId,
      title: driverTitle,
      driverFor: {
        threadId: planningId,
        title: planning.thread.title,
        ...(remote ? { environmentId: remoteEnvironmentId } : {}),
      },
    },
  };
  state.connectedEnvironment = connected ? remoteEnvironmentId : null;
  return { driver, planning };
}

async function driverViewport(width: number, height: number): Promise<AsyncDisposable> {
  const previous = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(width, height);
  return { [Symbol.asyncDispose]: () => page.viewport(previous.width, previous.height) };
}

async function tapDriver(button: Element) {
  const { x, y, width, height } = button.getBoundingClientRect();
  const center = { x: x + width / 2, y: y + height / 2 };
  expect(height).toBeGreaterThanOrEqual(44);
  for (const offset of [-20, 20]) {
    expect(button.contains(document.elementFromPoint(center.x, center.y + offset))).toBe(true);
  }
  const session = cdp();
  await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [center] });
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

it.each([
  { width: 390, height: 844, wraps: true },
  { width: 1280, height: 800, wraps: false },
])(
  "displays the driver title correctly at $width pixels and opens it",
  async ({ width, height, wraps }) => {
    await using _viewport = await driverViewport(width, height);
    const { driver, planning } = setupDriver();
    state.projection = planning;
    state.relatedShells = [driver.thread];
    await using screen = await render(
      <div className="w-70 max-w-full">
        <ThreadRelationshipsPanel
          environmentId={environmentId}
          threadId={planningId}
          showLineage
          showSideChats={false}
        />
      </div>,
      { router: "/environment/planning" },
    );
    const row = screen.getByRole("button", { name: /Driving the ticket page update/ });
    await expect.element(row.getByText("Driver", { exact: true })).toBeVisible();
    const title = row.getByText(driverTitle, { exact: true }).element() as HTMLElement;
    expect(title.textContent).toBe(driverTitle);
    expect(title.scrollWidth > title.clientWidth).toBe(!wraps);
    expect(title.getBoundingClientRect().height > 16).toBe(wraps);
    if (wraps) {
      expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
      expect(title.getBoundingClientRect().right).toBeLessThanOrEqual(390);
      await tapDriver(row.element());
    } else {
      await row.click();
    }
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe("/environment/driver"),
    );
  },
);

it.each([
  { name: "local", remote: false, connected: false, path: "/environment/planning" },
  { name: "connected remote", remote: true, connected: true, path: "/remote/planning" },
  { name: "disconnected remote", remote: true, connected: false, path: "/environment/driver" },
])(
  "opens or explains a $name planning thread from its driver",
  async ({ remote, connected, path }) => {
    await using _viewport = await driverViewport(390, 844);
    const { driver, planning } = setupDriver(remote, connected);
    state.projection = driver;
    state.relatedShells = remote ? [] : [planning.thread];
    state.titlesRead = vi.fn((input: unknown) => {
      expect(input).toEqual({
        environmentId: remoteEnvironmentId,
        input: { threadIds: [planningId] },
      });
      return AsyncResult.success({ [planningId]: planning.thread.title });
    });
    await using screen = await render(
      <ToastProvider timeout={0}>
        <ThreadRelationshipsPanel
          environmentId={environmentId}
          threadId={driverId}
          showLineage
          showSideChats={false}
        />
      </ToastProvider>,
      { router: "/environment/driver" },
    );
    const row = screen.getByRole("button", { name: /^Driver for Ticket page plan/ });
    await expect
      .element(row.getByText("Driver for Ticket page plan", { exact: true }))
      .toBeVisible();
    expect(row.getByText("Done", { exact: true }).elements()).toEqual([]);
    await tapDriver(row.element());
    if (remote && !connected) {
      await expect
        .element(
          page.getByText("Connect to the linked environment to open this thread", { exact: true }),
        )
        .toBeVisible();
      expect(state.titlesRead).not.toHaveBeenCalled();
    }
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(path));
    if (connected) expect(state.titlesRead).toHaveBeenCalledTimes(1);
  },
);

it.each([true, false])(
  "opens or explains a remote driver from its plan when connected is %s",
  async (connected) => {
    await using _viewport = await driverViewport(390, 844);
    const { planning } = setupDriver(true, connected);
    state.projection = planning;
    state.remoteDrivers = [
      { environmentId: remoteEnvironmentId, id: driverId, title: driverTitle },
    ];
    if (!connected) state.savedOfflineEnvironment = remoteEnvironmentId;
    state.titlesRead = vi.fn((input: unknown) => {
      expect(input).toEqual({
        environmentId: remoteEnvironmentId,
        input: { threadIds: [driverId] },
      });
      return AsyncResult.success({ [driverId]: driverTitle });
    });
    await using screen = await render(
      <ToastProvider timeout={0}>
        <ThreadRelationshipsPanel
          environmentId={environmentId}
          threadId={planningId}
          showLineage
          showSideChats={false}
        />
      </ToastProvider>,
      { router: "/environment/planning" },
    );
    const row = screen.getByRole("button", { name: /Driving the ticket page update/ });
    await expect.element(row.getByText("Driver", { exact: true })).toBeVisible();
    await tapDriver(row.element());
    if (connected) {
      await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/remote/driver"));
      expect(state.titlesRead).toHaveBeenCalledTimes(1);
    } else {
      await expect
        .element(
          page.getByText("Connect to the linked environment to open this thread", { exact: true }),
        )
        .toBeVisible();
      expect(screen.router?.state.location.pathname).toBe("/environment/planning");
      expect(state.titlesRead).not.toHaveBeenCalled();
    }
  },
);

it("omits Lineage when its only relationship is a hidden remote driver", async () => {
  const { planning } = setupDriver(true, true);
  state.projection = planning;
  state.remoteDrivers = [{ environmentId: remoteEnvironmentId, id: driverId, title: driverTitle }];
  state.hiddenKeys = new Set([
    threadKey({ environmentId: remoteEnvironmentId, threadId: driverId }),
  ]);
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={planningId}
      showLineage
      showSideChats={false}
    />,
  );
  expect(screen.container.querySelector("[data-thread-relationships-panel]")).toBeNull();
});

it("opens a handoff through a peer link when the saved environment is disconnected", async () => {
  const { planning } = setupDriver(true);
  state.projection = {
    ...planning,
    thread: {
      ...planning.thread,
      handedOffTo: {
        environmentId: remoteEnvironmentId,
        threadId: driverId,
        title: "Handoff destination",
      },
    },
  };
  state.savedOfflineEnvironment = remoteEnvironmentId;
  state.linkedEnvironments.set(remoteEnvironmentId, "Linked machine");
  state.titlesRead = vi.fn();
  await using screen = await render(
    <ToastProvider timeout={0}>
      <ThreadRelationshipsPanel
        environmentId={environmentId}
        threadId={planningId}
        showLineage
        showSideChats={false}
      />
    </ToastProvider>,
    { router: "/environment/planning" },
  );
  await screen.getByRole("button", { name: /Handoff destination/ }).click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/linked/environment/remote/driver"),
  );
  expect(state.titlesRead).not.toHaveBeenCalled();
});

it.each([
  ["de", "Ausführender Thread für Ticket page plan"],
  ["zh", "“Ticket page plan”的执行线程"],
] as const)("names the planner from its driver in %s", async (locale, name) => {
  const { driver, planning } = setupDriver();
  state.projection = driver;
  state.relatedShells = [planning.thread];
  await using screen = await render(
    <ThreadRelationshipsPanel
      environmentId={environmentId}
      threadId={driverId}
      showLineage
      showSideChats={false}
    />,
    { locale },
  );
  await expect.element(screen.getByRole("button", { name, exact: true })).toBeVisible();
});
