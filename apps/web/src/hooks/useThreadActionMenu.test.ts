import { AuthOrchestrationOperateScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ThreadActionMenuId } from "../components/threadActionMenu.logic";
import { registerSettleAndAdvance, registerSnoozeAndAdvance } from "../settleAndAdvance";
import { useThreadActionMenu } from "./useThreadActionMenu";
import * as Cause from "effect/Cause";


function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

const state = vi.hoisted(() => ({
  granted: new Set<string>(),
  effects: [] as string[],
  latestRun: null as { readonly status: string; readonly completedAt: string | null } | null,
  completed: deferred<void>(),
  instructionDialogs: [] as unknown[],
  primary: "primary" as string | null,
  feed: { kind: "loading" } as unknown,
  feedLookups: [] as Array<string | null>,
  commandCalls: [] as Array<{ command: string; value: unknown }>,
  settingsGranted: new Set<string>(),
  isClaude: false,
  chiefThreadId: null as string | null,
  previousChief: null as { archivedAt: string | null; deletedAt: string | null } | null,
  choosers: [] as string[],
  commandResult: null as unknown,
  commandOptions: [] as unknown[],
  latestUserMessageAt: "2026-12-20T10:00:00.000Z" as string | null,
  recapOpens: [] as unknown[],
  toasts: [] as Array<{ type: string; title: string; description?: string }>,
  show: vi.fn<
    (
      items: ReadonlyArray<ContextMenuItem<ThreadActionMenuId>>,
      position: { x: number; y: number },
    ) => Promise<ThreadActionMenuId | null>
  >(),
}));

function recordEffect(action: string) {
  state.effects.push(action);
  state.completed.resolve();
}

vi.mock("../components/chat/instruction/InstructionDialogHost", () => ({
  openInstructionDialog: (target: unknown) => {
    state.instructionDialogs.push(target);
    recordEffect("send-instruction");
  },
}));
vi.mock("./useContinueInTerminal", () => ({ useContinueInTerminal: () => vi.fn() }));
vi.mock("../pluginCards/live/liveAtoms", () => ({ readThreadCliSession: () => null }));
vi.mock("../components/cliSession.logic", () => ({ isClaudeThread: () => state.isClaude }));
vi.mock("../components/customSnoozeDialogStore", () => ({
  requestCustomSnooze: async () => ({ snoozedUntil: "2099-01-02T00:00:00Z" }),
}));
vi.mock("../components/ThreadGroupDialog", () => ({
  joinableGroups: () => [],
  openThreadGroupDialog: vi.fn(),
  ungrouped: vi.fn(),
  useSetThreadGroups: () => vi.fn(),
}));
vi.mock("react", () => ({
  useCallback: (callback: unknown) => callback,
  useMemo: (factory: () => unknown) => factory(),
}));
vi.mock("../threadPopoutActions", () => ({ popOutThread: vi.fn() }));
vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({ navigate: async () => recordEffect("project-settings") }),
}));
vi.mock("../state/session", () => ({
  readEnvironmentScope: (environmentId: string, scope: string) =>
    (scope === AuthOrchestrationOperateScope && state.granted.has(environmentId)) ||
    (scope === AuthSettingsWriteScope && state.settingsGranted.has(environmentId)),
  readEnvironmentScopeDenied: (environmentId: string) => !state.granted.has(environmentId),
}));
vi.mock("../state/entities", () => ({
  readEnvironmentServerConfigLoaded: () => true,
  readEnvironmentSupportsAutoSettleOptOut: () => true,
  readThreadShell: (ref: { threadId: string }) =>
    ref.threadId === "previous"
      ? state.previousChief
      : {
          id: "thread",
          environmentId: "secondary",
          projectId: "project",
          title: "Thread",
          branch: "main",
          worktreePath: null,
          lineage: { relationshipToParent: null },
          runtime: null,
          latestRun: state.latestRun,
          latestUserMessageAt: state.latestUserMessageAt,
          // The server never fills this in shell rows; see ProjectionStore.
          source: { latestVisibleMessage: null },
        },
  readProjects: () => [{ id: "project", environmentId: "secondary" }],
}));
vi.mock("../state/threadWorkspace", () => ({
  openThreadWorkspaceDialog: () => recordEffect("move-workspace"),
  canMoveThreadWorkspace: ({ environmentId }: { environmentId: string }) =>
    state.granted.has(environmentId),
}));
vi.mock("../state/threadHandoff", () => ({
  openThreadHandoffDialog: () => {},
  readCanMoveThreads: () => false,
}));
vi.mock("../state/environments", () => ({
  usePrimaryEnvironmentId: () => state.primary,
  readEnvironmentProviders: () => [],
  readEnvironment: (environmentId: string) =>
    environmentId === "secondary"
      ? { serverConfig: { settings: { chiefThreadId: state.chiefThreadId } } }
      : null,
}));
vi.mock("../state/server", () => ({
  serverEnvironment: { updateSettings: { label: "update-settings" } },
}));
vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useGT: () => (text: string) => text, useMessages: () => gt.mSource };
});
vi.mock("../state/threads", () => ({ threadEnvironment: { updateMetadata: "metadata" } }));
vi.mock("../state/linkAddress", () => ({ readLinkOrigin: () => "https://app.t3.codes" }));
vi.mock("../rpc/chief", () => ({
  readChiefSwitchedOff: () => false,
  updateChief: "update-chief",
}));
vi.mock("../components/chief/ChiefChooserDialog", () => ({
  openChiefChooser: (environmentId: string) => void state.choosers.push(environmentId),
}));
vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: "app-registry" }));
vi.mock("../state/threadRecap", () => ({
  openThreadRecap: (...args: unknown[]) => {
    state.recapOpens.push(args);
    recordEffect("recap");
  },
}));
vi.mock("../components/coordinator/useCoordinator", () => ({
  useCoordinatorThreadIds: () => new Map(),
  useCoordinatorFeed: (environmentId: string | null) => {
    state.feedLookups.push(environmentId);
    return state.feed;
  },
}));
vi.mock("../rpc/coordinator", () => ({
  overseeThread: { label: "oversee" },
  releaseThread: { label: "release" },
}));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand:
    (command: { label?: string } | undefined, options?: unknown) => async (value: unknown) => {
      if (command?.label === undefined) {
        recordEffect("metadata");
        return AsyncResult.success(undefined);
      }
      state.commandCalls.push({ command: command.label, value });
      state.commandOptions.push(options);
      recordEffect(`command:${command.label}`);
      return state.commandResult;
    },
}));
vi.mock("../localApi", () => ({
  readLocalApi: () => ({
    contextMenu: { show: state.show, close: () => {} },
    dialogs: {
      confirm: async () => {
        recordEffect("confirm");
        return false;
      },
    },
  }),
}));
vi.mock("@t3tools/client-runtime/state/project-grouping", () => ({
  deriveLogicalProjectKeyFromSettings: () => "project",
  derivePhysicalProjectKey: () => "project",
  selectProjectGroupingSettings: () => ({}),
}));
vi.mock("../sidebarProjectGrouping", () => ({
  buildPhysicalToLogicalProjectKeyMap: () => new Map(),
}));
vi.mock("../uiStateStore", () => ({
  useUiStateStore: (select: (store: unknown) => unknown) =>
    select({
      markThreadUnread: () => recordEffect("mark-unread"),
    }),
}));
vi.mock("../components/ui/toast", () => ({
  stackedThreadToast: (toast: unknown) => toast,
  toastManager: {
    add: (toast: { type: string; title: string; description?: string }) => {
      state.toasts.push(toast);
      state.completed.resolve();
    },
    close: () => {},
  },
}));
vi.mock("../components/Sidebar.snooze", () => ({
  resolveSnoozePresets: () => [
    { id: "hour", label: "In 1 hour", whenLabel: "3 PM", snoozedUntil: "2099-01-01T00:00:00Z" },
  ],
  pickSnoozePreset: (presets: ReadonlyArray<{ readonly id: string }>, id: string) =>
    presets.find((preset) => preset.id === id),
  snoozeWakeDescription: () => "later",
}));
vi.mock("./useCopyToClipboard", () => ({
  useCopyToClipboard: () => ({ copyToClipboard: () => recordEffect("copy") }),
}));
vi.mock("./useHandleNewThread", () => ({
  useNewThreadHandler: () => async () => recordEffect("draft"),
}));
vi.mock("./useSettings", () => ({
  useClientSettings: (select: (settings: unknown) => unknown) =>
    select({
      confirmThreadDelete: true,
      confirmThreadArchive: true,
      timestampFormat: "12-hour",
    }),
}));
vi.mock("./useThreadActions", () => ({
  canTurnThreadIntoProject: () => false,
  useThreadActions: () =>
    Object.fromEntries(
      [
        "markThreadUnread",
        "settleThread",
        "unsettleThread",
        "snoozeThread",
        "unsnoozeThread",
        "pinThread",
        "confirmAndUnpinThread",
        "archiveThread",
        "deleteThread",
      ].map((action) => [
        action,
        async () => {
          recordEffect(action === "markThreadUnread" ? "mark-unread" : action);
          return AsyncResult.success(undefined);
        },
      ]),
    ),
}));


const target = {
  environmentId: EnvironmentId.make("secondary"),
  threadId: ThreadId.make("thread"),
};
const position = { x: 10, y: 20 };
const createMenu = (options: { readonly onFind?: (threadRef: typeof target) => void } = {}) =>
  useThreadActionMenu({
    threadRef: target,
    projectCwd: "/project",
    onStartRename: () => recordEffect("rename"),
    onFind: options.onFind,
    canShareWithGuest: false,
  });

beforeEach(() => {
  state.granted = new Set(["primary"]);
  state.settingsGranted = new Set();
  state.isClaude = false;
  state.chiefThreadId = null;
  state.choosers = [];
  state.previousChief = null;
  state.effects = [];
  state.latestRun = null;
  state.instructionDialogs = [];
  state.primary = "primary";
  state.feed = { kind: "loading" };
  state.feedLookups = [];
  state.commandCalls = [];
  state.commandOptions = [];
  state.latestUserMessageAt = "2026-12-20T10:00:00.000Z";
  state.recapOpens = [];
  state.commandResult = AsyncResult.success(undefined);
  state.toasts = [];
  state.completed = deferred<void>();
  state.show.mockReset().mockResolvedValue(null);
});

describe("thread menu permissions", () => {
  it.each(["delete"] as const)("%s rechecks after the menu closes", async (action) => {
    state.granted.add("secondary");
    const choice = deferred<ThreadActionMenuId | null>();
    state.show.mockReturnValue(choice.promise);
    createMenu().openMenu(position);
    state.granted.delete("secondary");
    choice.resolve(action);
    await state.completed.promise;
    expect(state.effects).toEqual([]);
  });
});

describe("thread menu with no thread", () => {
  it.each(["primary", null] as const)("reads no menu with primary %s", (primary) => {
    state.primary = primary;
    const menu = useThreadActionMenu({
      threadRef: null,
      projectCwd: null,
      canShareWithGuest: false,
    });
    expect(menu.readMenu()).toBeNull();
  });
});

describe("thread menu Recap", () => {
  const recapItem = () => state.show.mock.calls[0]![0].find((item) => item.id === "recap") ?? null;

  it("is enabled once the thread has a message and disabled before it has one", () => {
    state.granted.add("secondary");
    createMenu().openMenu(position);
    expect(recapItem()).toMatchObject({ label: "Recap", icon: "scroll-text" });
    expect(recapItem()?.disabled).toBeFalsy();

    state.show.mockClear();
    state.latestUserMessageAt = null;
    createMenu().openMenu(position);
    expect(recapItem()?.disabled).toBe(true);
  });

  it("opens the card for this thread", async () => {
    state.granted.add("secondary");
    state.show.mockResolvedValue("recap");
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.recapOpens).toStrictEqual([["app-registry", target]]);
  });

  it("opens nothing when operate was revoked while the menu was open", async () => {
    state.granted.add("secondary");
    const choice = deferred<ThreadActionMenuId | null>();
    state.show.mockReturnValue(choice.promise);
    createMenu().openMenu(position);
    state.granted.delete("secondary");
    choice.resolve("recap");
    await state.completed.promise;
    expect(state.recapOpens).toEqual([]);
  });
});

describe("thread menu Send instruction", () => {
  const ids = () => state.show.mock.calls[0]![0].map((item) => item.id);

  it("is offered with operate permission and left out without it", () => {
    state.granted.add("secondary");
    createMenu().openMenu(position);
    expect(ids()).toContain("send-instruction");

    state.show.mockClear();
    state.granted.delete("secondary");
    createMenu().openMenu(position);
    expect(ids()).not.toContain("send-instruction");
  });

  it("opens the dialog for the thread, with no run", async () => {
    state.granted.add("secondary");
    state.show.mockResolvedValue("send-instruction");
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.instructionDialogs).toStrictEqual([
      { environmentId: "secondary", threadId: "thread", threadTitle: "Thread" },
    ]);
    expect(state.effects).toEqual(["send-instruction"]);
  });

  it("opens nothing when operate was revoked while the menu was open", async () => {
    state.granted.add("secondary");
    const choice = deferred<ThreadActionMenuId | null>();
    state.show.mockReturnValue(choice.promise);
    createMenu().openMenu(position);
    state.granted.delete("secondary");
    choice.resolve("send-instruction");
    await state.completed.promise;
    expect(state.instructionDialogs).toEqual([]);
  });

  it("runs from the palette's menu reader the same way", async () => {
    state.granted.add("secondary");
    const menu = createMenu().readMenu();
    expect(menu?.items.map((item) => item.id)).toContain("send-instruction");
    await menu?.run("send-instruction");
    expect(state.instructionDialogs).toHaveLength(1);
  });
});

describe("thread menu coordinator actions", () => {
  const ids = () => state.show.mock.calls[0]![0].map((item) => item.id);
  const coordinatorIds = () => ids().filter((id) => !!COORDINATOR_ACTIONS[id]);
  const COORDINATOR_ACTIONS: Record<string, true> = {
    "coordinate-thread": true,
    "stop-coordinating": true,
    "make-coordinator": true,
    "stop-being-coordinator": true,
  };
  const snapshot = (
    coordinatorThreadId: string | null,
    threads: ReadonlyArray<{ threadId: string; releasedAt: string | null }> = [],
  ) => ({
    kind: "live",
    receivedAt: new Date("2026-08-07T12:00:00Z"),
    snapshot: {
      coordinatorThreadId,
      threads: threads.map(({ threadId, releasedAt }) => ({ threadId, link: { releasedAt } })),
    },
  });

  it("asks for the feed of the thread's own environment", () => {
    createMenu();
    expect(state.feedLookups).toEqual(["secondary"]);
    state.feedLookups = [];
    useThreadActionMenu({ threadRef: null, projectCwd: null, canShareWithGuest: false });
    expect(state.feedLookups).toEqual([null]);
  });

  it("offers Coordinate this on an uncoordinated thread", () => {
    state.granted.add("secondary");
    state.feed = snapshot("planner", [{ threadId: "someone-else", releasedAt: null }]);
    createMenu().openMenu(position);
    expect(coordinatorIds()).toEqual(["coordinate-thread"]);
  });

  it("offers Stop coordinating once the thread is coordinated", () => {
    state.granted.add("secondary");
    state.feed = snapshot("planner", [{ threadId: "thread", releasedAt: null }]);
    createMenu().openMenu(position);
    expect(coordinatorIds()).toEqual(["stop-coordinating"]);
  });

  it("offers no coordinator action on its own thread", () => {
    state.granted.add("secondary");
    state.feed = snapshot("thread");
    createMenu().openMenu(position);
    expect(coordinatorIds()).toEqual([]);
  });

  it.each([
    ["still loading", { kind: "loading" }],
    ["not supported by the server", { kind: "unavailable", reason: "not-supported" }],
    ["lost", { ...snapshot(null), kind: "lost" }],
  ])("offers no coordinator action while the coordinator is %s", (_name, feed) => {
    state.granted.add("secondary");
    state.feed = feed;
    createMenu().openMenu(position);
    expect(coordinatorIds()).toEqual([]);
  });

  it("offers no coordinator action without operate permission", () => {
    state.feed = snapshot("planner");
    createMenu().openMenu(position);
    expect(coordinatorIds()).toEqual([]);
  });

  it.each([
    ["coordinate-thread", "oversee", { environmentId: "secondary", input: { threadId: "thread" } }],
    ["stop-coordinating", "release", { environmentId: "secondary", input: { threadId: "thread" } }],
  ] as const)(
    "choosing %s sends %s once, for this thread, and reports nothing",
    async (id, command, value) => {
      state.granted.add("secondary");
      await createMenu().readMenu()?.run(id);
      expect(state.commandCalls).toEqual([{ command, value }]);
      expect(state.effects).toEqual([`command:${command}`]);
      expect(state.toasts).toEqual([]);
    },
  );

  it.each([
    ["coordinate-thread", "Failed to coordinate thread"],
    ["stop-coordinating", "Failed to stop coordinating thread"],
  ] as const)(
    "choosing %s reports a failure through the thread action toast",
    async (id, title) => {
      state.granted.add("secondary");
      state.commandResult = AsyncResult.failure(Cause.fail(new Error("coordinator is busy")));
      await createMenu().readMenu()?.run(id);
      expect(state.commandCalls).toHaveLength(1);
      expect(state.commandOptions).toEqual([{ reportFailure: false }]);
      expect(state.toasts).toEqual([{ type: "error", title, description: "coordinator is busy" }]);
    },
  );

  it("stays quiet when the command was interrupted", async () => {
    state.granted.add("secondary");
    state.commandResult = AsyncResult.failure(Cause.interrupt());
    await createMenu().readMenu()?.run("coordinate-thread");
    expect(state.commandCalls).toHaveLength(1);
    expect(state.toasts).toEqual([]);
  });

  it("sends nothing when operate was revoked while the menu was open", async () => {
    state.granted.add("secondary");
    const choice = deferred<ThreadActionMenuId | null>();
    state.show.mockReturnValue(choice.promise);
    createMenu().openMenu(position);
    state.granted.delete("secondary");
    choice.resolve("coordinate-thread");
    await state.completed.promise;
    expect(state.commandCalls).toEqual([]);
    expect(state.toasts.map((toast) => toast.title)).toEqual(["Thread action unavailable"]);
  });

  it("runs from the palette's menu reader the same way", async () => {
    state.granted.add("secondary");
    state.feed = snapshot("planner");
    const menu = createMenu().readMenu();
    expect(menu?.items.map((item) => item.id)).toContain("coordinate-thread");
    await menu?.run("coordinate-thread");
    expect(state.commandCalls).toEqual([
      { command: "oversee", value: { environmentId: "secondary", input: { threadId: "thread" } } },
    ]);
  });
});

describe("thread menu settle", () => {
  it("settles through the sidebar so it can move to the next thread", async () => {
    state.granted.add("secondary");
    const settled: unknown[] = [];
    const unregister = registerSettleAndAdvance((threadRef) => {
      settled.push(threadRef);
      recordEffect("settle-and-advance");
    });
    state.show.mockResolvedValue("settle");
    createMenu().openMenu(position);
    await state.completed.promise;
    unregister();
    expect(state.effects).toEqual(["settle-and-advance"]);
    expect(settled).toEqual([target]);
  });

  it("settles in place when no sidebar is mounted", async () => {
    state.granted.add("secondary");
    state.show.mockResolvedValue("settle");
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.effects).toEqual(["settleThread"]);
  });
});

describe("thread menu snooze", () => {
  it.each([
    ["snooze:hour", "2099-01-01T00:00:00Z"],
    ["snooze:custom", "2099-01-02T00:00:00Z"],
  ] as const)(
    "%s snoozes through the sidebar so it can move to the next thread",
    async (action, snoozedUntil) => {
      state.granted.add("secondary");
      const snoozed: unknown[] = [];
      const unregister = registerSnoozeAndAdvance((threadRef, choice) => {
        snoozed.push([threadRef, choice.snoozedUntil]);
        recordEffect("snooze-and-advance");
      });
      state.show.mockResolvedValue(action);
      createMenu().openMenu(position);
      await state.completed.promise;
      unregister();
      expect(state.effects).toEqual(["snooze-and-advance"]);
      expect(snoozed).toEqual([[target, snoozedUntil]]);
    },
  );

  it("snoozes in place when no sidebar is mounted", async () => {
    state.granted.add("secondary");
    state.show.mockResolvedValue("snooze:hour");
    createMenu().openMenu(position);
    await state.completed.promise;
    expect(state.effects).toEqual(["snoozeThread"]);
  });
});

describe("thread menu Chief actions", () => {
  const offeredIds = () =>
    (state.show.mock.calls[0]![0] as ReadonlyArray<{ id: string }>)
      .map((item) => item.id)
      .filter((id) => id.endsWith("-chief"));
  const written = (chiefThreadId: string | null) => ({
    command: "update-settings",
    value: { environmentId: "secondary", input: { patch: { chiefThreadId } } },
  });
  const choose = async (action: ThreadActionMenuId) => {
    const shown = deferred<void>();
    state.show.mockImplementation(async () => {
      shown.resolve();
      return action;
    });
    createMenu().openMenu(position);
    await shown.promise;
    // The menu's runner and the settings write are promises that settle without timers.
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  };

  beforeEach(() => {
    state.granted.add("secondary");
    state.settingsGranted.add("secondary");
    state.isClaude = true;
    state.feed = { kind: "unavailable", reason: "not-configured" };
  });

  it("does not offer Make this Chief on another agent's thread", () => {
    state.isClaude = false;
    createMenu().openMenu(position);
    expect(offeredIds()).toEqual([]);
  });

  it.each([
    ["is still loading", { kind: "loading" }],
    ["failed", { kind: "failed", detail: "boom", retry: () => {} }],
    ["was lost", { kind: "lost", snapshot: { coordinatorThreadId: "planner", threads: [] } }],
  ])("does not offer Make this Chief while the coordinator feed %s", (_name, feed) => {
    state.feed = feed;
    createMenu().openMenu(position);
    expect(offeredIds()).toEqual([]);
  });

  it("makes the first Chief without offering Undo", async () => {
    await choose("make-chief");

    expect(offeredIds()).toEqual(["make-chief"]);
    expect(state.commandCalls).toEqual([written("thread")]);
    expect(state.toasts).toEqual([]);
  });

  it("replaces Chief and puts the last one back on Undo", async () => {
    state.chiefThreadId = "previous";
    state.previousChief = { archivedAt: null, deletedAt: null };

    await choose("make-chief");

    expect(state.commandCalls).toEqual([written("thread")]);
    expect(state.toasts).toHaveLength(1);
    const toast = state.toasts[0] as unknown as {
      type: string;
      actionProps: { children: string; onClick: () => void };
    };
    expect(toast.type).toBe("success");
    expect(toast.actionProps.children).toBe("Undo");
    toast.actionProps.onClick();
    expect(state.commandCalls).toEqual([written("thread"), written("previous")]);
  });

  it.each([
    { name: "deleted", previousChief: null },
    { name: "archived", previousChief: { archivedAt: "2026-12-01T00:00:00Z", deletedAt: null } },
  ])("counts a $name Chief as none", async ({ previousChief }) => {
    state.chiefThreadId = "previous";
    state.previousChief = previousChief;

    await choose("make-chief");

    expect(state.commandCalls).toEqual([written("thread")]);
    expect(state.toasts).toEqual([]);
  });

  it("opens the chooser for another chat and leaves Chief as it is", async () => {
    state.chiefThreadId = "thread";

    await choose("change-chief");

    expect(offeredIds()).toEqual(["change-chief", "switch-off-chief"]);
    expect(state.choosers).toEqual(["secondary"]);
    expect(state.commandCalls).toEqual([]);
  });

  it("offers neither without the settings permission, even with operate", async () => {
    state.granted.add("secondary");
    state.settingsGranted.clear();

    createMenu().openMenu(position);
    await Promise.resolve();

    expect(offeredIds()).toEqual([]);
  });

  it("writes nothing when the permission is lost while the menu is open", async () => {
    const choice = deferred<ThreadActionMenuId | null>();
    state.show.mockReturnValue(choice.promise);
    createMenu().openMenu(position);
    state.settingsGranted.clear();
    choice.resolve("make-chief");
    await state.completed.promise;

    expect(state.commandCalls).toEqual([]);
    expect(state.toasts).toMatchObject([{ type: "error", title: "Couldn't change Chief" }]);
  });

  it("says so when the write fails", async () => {
    state.commandResult = AsyncResult.failure(Cause.fail(new Error("offline")));

    await choose("make-chief");

    expect(state.toasts).toMatchObject([
      { type: "error", title: "Couldn't change Chief", description: "offline" },
    ]);
  });
});
