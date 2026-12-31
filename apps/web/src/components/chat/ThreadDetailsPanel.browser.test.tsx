import "~/index.css";
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { AuthSourceControlWriteScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { VcsRef } from "@t3tools/contracts/git";
import { ThreadIssueLink } from "@t3tools/contracts/issue";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render, act } from "../../../test/render";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { vcsEnvironment } from "../../state/vcs";
import { useThreadRepositoryPinsStore } from "../../threadRepositoryPinsStore";
import { useRightPanelStore } from "../../rightPanelStore";
import { GitActionsControl } from "../GitActionsControl";
import { PopoverCreateHandle } from "../ui/popover";
import { toastManager } from "../ui/toast";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsPanel } from "./ThreadDetailsPanel";
import { ThreadDetailsContext, type ThreadDetailsUsageInput } from "./ThreadDetailsUsage";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import type { CoordinatorProfile } from "@t3tools/contracts/coordinator";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { PluginCardError, type PluginLiveInitiative, type PluginLiveState } from "@t3tools/contracts/pluginCards";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { collectProviderUsageLimits } from "@t3tools/shared/usageLimits";
import { syncPoolBooks } from "@t3tools/client-runtime/state/accountPools";
import { emptyPoolBook } from "@t3tools/shared/accountPoolBook";
import { AtomRegistry } from "effect/reactivity";
import { useLayoutEffect } from "react";
import { accountPools } from "../../state/accountPools";
import { __resetClientSettingsPersistenceForTests, __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import appCss from "../../index.css?inline";
import { ThreadDetailsItemsRow } from "../settings/ThreadDetailsItemsRow";


const decodeIssueLink = Schema.decodeUnknownSync(ThreadIssueLink);
const SCRATCH_ROOT = "/home/user/.t3/scratch";

<<<<<<< ours
const state = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  return {
    workspaceRoot: "",
    folder: "",
    pullRequests: [] as unknown[],
    issues: [] as unknown[],
    configLoaded: true,
    configAtom: null as unknown,
    hasServerThread: true,
    statusAtom: null as unknown,
    refsAtom: null as unknown,
    usageNow: "",
    connectionPhase: "connected",
    relationshipShells: [] as OrchestrationV2ThreadShell[],
    coordinatorHome: null as {
      environmentId: string;
      coordinatorThreadId: string;
      profile?: CoordinatorProfile | null;
    } | null,
    refresh: vi.fn(),
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    publish() {
      for (const listener of listeners) listener();
    },
  };
});

vi.mock(import("~/hooks/useNowMinute"), async () => {
  const { useSyncExternalStore } = await import("react");
  return { useNowMinute: () => useSyncExternalStore(state.subscribe, () => state.usageNow) };
});

// Its gauges need a live host sample; this file asks only whether the panel shows the block.
vi.mock(import("./ThreadDetailsMachineLoad"), () => ({
  ThreadDetailsMachineLoad: () => <p>Machine load gauges</p>,
}));

vi.mock(import("~/rpc/chief"), async (original) => {
  const { AsyncResult: Result, Atom: Atoms } = await import("effect/reactivity");
  const chief = Atoms.make(
    Result.success({
      chiefThreadId: "thread",
      profile: null,
      cards: [],
      comingUp: [],
      finished: [],
      handedOn: [],
      memories: [],
      done: [
        {
          id: "done-1",
          at: "2026-12-20T09:00:00.000Z",
          title: "Filed the restart bug",
          why: "You asked for it",
          from: null,
          to: null,
          environmentId: "chief-server",
          undo: "none",
        },
      ],
    }),
  );
  return { ...(await original()), chiefSnapshotAtomFamily: (() => chief) as never };
});

vi.mock(import("../coordinator/useCoordinator"), async (original) => ({
  ...(await original()),
  useCoordinatorFeed: ((id: EnvironmentId) => {
    if (state.coordinatorHome) expect(id).toBe(threadRef.environmentId);
    return {
      kind: "live",
      snapshot: {
        sources: [],
        threads: [],
        calls: { open: [], reviewedToday: [], implementationToday: [] },
        remoteThreads: Array.from({ length: 24 }, (_, n) => ({
          threadId: ThreadId.make("remote-" + n),
          environmentId: EnvironmentId.make("remote"),
          environmentLabel: "Laptop",
          title:
            "A very long title that needs to stay on a single line even at the default desk width",
          stage: "building",
          reportedAt: "2026-12-14T12:00:00.000Z",
          waitingOn: null,
          pullRequests: [],
        })),
        spend: {
          source: "usage-pricing",
          value: { usd: 38, dailyBudgetUsd: 60 },
          budgetSeconds: null,
          observedAt: "2026-12-14T12:00:00.000Z",
        },
        coordinatorThreadId:
          state.coordinatorHome?.environmentId === id
            ? state.coordinatorHome.coordinatorThreadId
            : null,
        profile: state.coordinatorHome?.profile,
      },
    };
  }) as never,
  useCoordinatorHome: () => null,
||||||| base
const state = vi.hoisted(() => ({
  workspaceRoot: "",
  folder: "",
  pullRequests: [] as unknown[],
  issues: [] as unknown[],
  configLoaded: true,
  configAtom: null as unknown,
  hasServerThread: true,
  statusAtom: null as unknown,
  refsAtom: null as unknown,
=======
const state = vi.hoisted(() => ({
  workspaceRoot: "",
  folder: "",
  pullRequests: [] as unknown[],
  issues: [] as unknown[],
  configLoaded: true,
  configAtom: null as unknown,
  hasServerThread: true,
  trackedFolders: [] as string[],
  statusAtom: null as unknown,
  refsAtom: null as unknown,
  commitHook: Promise.withResolvers<{ createdBranch?: string }>(),
>>>>>>> theirs
}));

vi.mock(import("~/state/environments"), async (importOriginal) => {
  const { useSyncExternalStore } = await import("react");
  return {
    ...(await importOriginal()),
    useEnvironment: ((environmentId: EnvironmentId | null) => ({
      environmentId,
      label: "Remote devbox",
      connection: { phase: useSyncExternalStore(state.subscribe, () => state.connectionPhase) },
    })) as typeof import("~/state/environments").useEnvironment,
  };
});

vi.mock(import("~/state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => state.configAtom) as never,
      providersValueAtom: (() => providersAtom) as never,
      refreshProviders: {
        ...actual.serverEnvironment.refreshProviders,
        run: (_registry, command) =>
          Effect.sync(() => {
            state.refresh(command);
            return { providers: [] };
          }),
      } satisfies typeof actual.serverEnvironment.refreshProviders,
    },
  };
});

vi.mock(import("~/rpc/pluginCards"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    pluginLiveStateAtomFamily: (request) =>
      request.environmentId === threadRef.environmentId
        ? initiativeSource
        : actual.pluginLiveStateAtomFamily(request),
  };
});

// The read of t3.json is a cache: a re-read is the only way to see what is on disk now.
const t3File = vi.hoisted(() => ({
  disk: "",
  cached: "",
  listeners: new Set<() => void>(),
}));

vi.mock(import("~/components/files/projectFilesQueryState"), async (importOriginal) => {
  const actual = await importOriginal();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    useProjectFileQuery: ((_environmentId: unknown, _cwd: string, relativePath: string | null) => {
      const contents = useSyncExternalStore(
        (listener) => {
          t3File.listeners.add(listener);
          return () => t3File.listeners.delete(listener);
        },
        () => t3File.cached,
      );
      const refresh = () => {
        t3File.cached = t3File.disk;
        for (const listener of t3File.listeners) listener();
      };
      const data =
        relativePath === "t3.json" && contents !== ""
          ? { relativePath, contents, byteLength: contents.length, truncated: false }
          : null;
      return {
        data,
        error: null,
        isPending: false,
        readError: null,
        isNotFile: false,
        isFile: data !== null,
        refresh,
      };
    }) as never,
  };
});

vi.mock(import("~/state/entities"), async (importOriginal) => {
  const threadShell = (ref: unknown) =>
    ref === null || !state.hasServerThread
      ? null
      : {
          id: "thread",
          environmentId: "environment",
          projectId: "project",
          worktreePath: state.folder,
          branch: null,
          runtime: null,
          pullRequests: state.pullRequests,
          issues: state.issues,
        };
  return {
    ...(await importOriginal()),
    useProject: ((ref: unknown) =>
      ref === null
        ? null
        : {
            id: "project",
            environmentId: "environment",
            title: state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain",
            workspaceRoot: state.workspaceRoot,
            scripts: [],
            trackedFolders: state.trackedFolders,
          }) as never,
    useProjects: (() => []) as never,
    useQuietThreadShell: threadShell as never,
    useThreadRelationshipShells: () => state.relationshipShells,
    readThreadShell: threadShell as never,
    useThreadIssueLinks: (() => state.issues) as never,
    useServerConfigs: (() =>
      new Map(
        state.configLoaded
          ? [
              [
                EnvironmentId.make("environment"),
                {
                  scratchWorkspaceRoot: SCRATCH_ROOT,
                  environment: { capabilities: { pullRequests: true } },
                },
              ],
            ]
          : [],
      )) as never,
    useServerConfigEnvironmentIds: () =>
      new Set(state.configLoaded ? [EnvironmentId.make("environment")] : []),
  };
});
vi.mock(import("~/state/session"), async (importOriginal) => {
  const actual = await importOriginal();
  const session = Atom.make(
    AsyncResult.success({
      authenticated: true,
      scopes: [AuthSourceControlWriteScope],
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: ["one-time-token"],
        sessionMethods: ["bearer-access-token"],
        sessionCookieName: "t3_session",
      },
    } as const satisfies AuthSessionState),
  );
  return {
    ...actual,
    environmentSession: {
      ...actual.environmentSession,
      sessionStateAtom: (() => session) as never,
    },
    useEnvironmentScope: (_environmentId, scope) => scope === AuthSourceControlWriteScope,
    readEnvironmentScope: (_environmentId, scope) => scope === AuthSourceControlWriteScope,
  };
});
// Neither folder is a repository by default, which is what the server reports for both.
vi.mock(import("~/state/vcs"), async (importOriginal) => {
  const actual = await importOriginal();
  const notARepo = Atom.make(
    AsyncResult.success({
      isRepo: false,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      pr: null,
    }),
  );
  return {
    ...actual,
    vcsEnvironment: {
      ...actual.vcsEnvironment,
      status: vi.fn(() => state.statusAtom ?? notARepo) as never,
      listRefs: (() => state.refsAtom) as never,
      refreshLocalStatusForPicker: {
        ...actual.vcsEnvironment.refreshLocalStatusForPicker,
        run: () => Effect.void,
      } as never,
      switchRef: {
        ...actual.vcsEnvironment.switchRef,
        run: (_registry: unknown, target: { input: { refName: string } }) =>
          Effect.succeed({ refName: target.input.refName }),
      } as never,
    },
    // Every commit waits for the hook, which rejects it.
    vcsActionManager: {
      ...actual.vcsActionManager,
      runStackedAction: () => ({
        label: "commit",
        run: (_registry, input) =>
          Effect.promise(() => state.commitHook.promise).pipe(
            Effect.tap((created) =>
              Effect.sync(() =>
                input.onProgress?.({
                  actionId: input.actionId,
                  cwd: state.folder,
                  action: input.action,
                  kind: "action_failed",
                  phase: "commit",
                  message: "Rejected by hook",
                  ...created,
                }),
              ),
            ),
            Effect.andThen(Effect.fail("Rejected by hook")),
          ),
      }),
    },
  };
});


const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
type InitiativeResult = AsyncResult.AsyncResult<PluginLiveState, PluginCardError>;
const initiativeSource = Atom.make<InitiativeResult>(AsyncResult.initial(true));
const providersAtom = Atom.make<ReadonlyArray<ServerProvider>>([]).pipe(Atom.keepAlive);
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function setup(input: {
  workspaceRoot: string;
  folder: string;
  pullRequests?: ThreadPullRequestLink[];
  issues?: ThreadIssueLink[];
  configLoaded?: boolean;
  hasServerThread?: boolean;
  repo?: { currentBranch: string; refs: readonly VcsRef[] };
  workingTree?: { insertions: number; deletions: number; files?: readonly string[] };
  draftId?: DraftId;
}) {
  state.configLoaded = input.configLoaded ?? true;
  if (state.configAtom === null) {
    state.configAtom = Atom.make<unknown>(undefined);
  }
  appAtomRegistry.set(
    state.configAtom as Atom.Writable<unknown>,
    state.configLoaded
      ? {
          scratchWorkspaceRoot: SCRATCH_ROOT,
          environment: { capabilities: { pullRequests: true } },
          settings: {},
        }
      : undefined,
  );
  state.workspaceRoot = input.workspaceRoot;
  state.folder = input.folder;
  state.trackedFolders = [];
  state.pullRequests = input.pullRequests ?? [];
  state.issues = input.issues ?? [];
  state.hasServerThread = input.hasServerThread ?? true;
  state.relationshipShells = [];
  state.coordinatorHome = null;
  state.statusAtom = input.repo
    ? Atom.make(
        AsyncResult.success({
          isRepo: true,
          hasPrimaryRemote: true,
          isDefaultRef: false,
          refName: input.repo.currentBranch,
          hasWorkingTreeChanges: input.workingTree !== undefined,
          workingTree: {
            rootPath: input.workspaceRoot,
            files: (input.workingTree?.files ?? []).map((path) => ({
              path,
              insertions: 1,
              deletions: 0,
            })),
            insertions: input.workingTree?.insertions ?? 0,
            deletions: input.workingTree?.deletions ?? 0,
          },
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          aheadOfDefaultCount: 0,
          pr: null,
        }),
      )
    : null;
  state.refsAtom = input.repo
    ? Atom.make(
        AsyncResult.success({
          refs: input.repo.refs,
          isRepo: true,
          hasPrimaryRemote: true,
          nextCursor: null,
          totalCount: input.repo.refs.length,
        }),
      )
    : null;
  state.commitHook = Promise.withResolvers();
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    openChanges: vi.fn(),
    [Symbol.dispose]: () => {
      if (input.draftId) useComposerDraftStore.getState().clearDraftThread(input.draftId);
      anchor.remove();
    },
  };
}

const machines = (["This Mac", "Server"] as const).map((label, index) => ({
  environmentId: EnvironmentId.make(index === 0 ? "environment" : "other"),
  projectId: ProjectId.make("project"),
  label,
  isPrimary: index === 0,
  machine: "server" as const,
}));

type PanelUsage = ThreadDetailsUsageInput & { readonly providers: ReadonlyArray<ServerProvider> };

const emptyUsage: PanelUsage = {
  providerInstanceId: null,
  model: null,
  providers: [],
  sources: [],
  contextWindow: null,
};

function Panel({
  fixture,
  usage = emptyUsage,
  environmentId = threadRef.environmentId,
  registry = appAtomRegistry,
  panelHeight = placement.height,
  draftId,
  draftEnvMode,
  worktreePath,
  isGitRepo = false,
  offersWorkspaceModes = false,
  forceNewWorktree = false,
  onMachines = false,
  withScripts = false,
}: {
  fixture: ReturnType<typeof setup>;
  usage?: PanelUsage;
  registry?: AtomRegistry.AtomRegistry;
  environmentId?: EnvironmentId;
  panelHeight?: number;
  draftId?: DraftId;
  /** Renders an unsent draft in this mode instead of a started thread. */
  draftEnvMode?: "local" | "worktree";
  worktreePath?: string | null;
  isGitRepo?: boolean;
  offersWorkspaceModes?: boolean;
  forceNewWorktree?: boolean;
  onMachines?: boolean;
  withScripts?: boolean;
}) {
  const { providers, ...limits } = usage;
  // The panel reads providers from the server, not from its usage input.
  useLayoutEffect(() => registry.set(providersAtom, providers), [registry, providers]);
  const noop = () => {};
  const scriptResult = async () => ({ ok: true }) as never;
  return (
    <RegistryContext.Provider value={registry}>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          measureDetailsCard: noop,
          detailsCardTopInset: 0,
          preferredDetailsCard: placement,
          detailsCardPlacement: { ...placement, height: panelHeight },
        }}
      >
        <ThreadDetailsPanel
          anchor={fixture.anchor}
          handle={fixture.handle}
          environmentId={environmentId}
          threadId={threadRef.threadId}
          projectId={ProjectId.make("project")}
          {...(draftId ? { draftId } : {})}
          composerDraftTarget={draftId ?? threadRef}
          worktreePath={
            worktreePath !== undefined
              ? worktreePath
              : draftEnvMode === undefined
                ? state.folder
                : null
          }
          isServerThread={draftEnvMode === undefined}
          activeProjectName={state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain"}
          activeProjectScripts={withScripts ? [] : undefined}
          preferredScriptId={null}
          keybindings={[]}
          availableEditors={[]}
          showOpenInPicker={false}
          openInShortcutEnabled={false}
          gitCwd={state.folder}
          workspaceMutationId={null}
          isGitRepo={isGitRepo}
          offersWorkspaceModes={offersWorkspaceModes}
          forceNewWorktree={forceNewWorktree}
          envLocked={draftEnvMode === undefined}
          availableEnvironments={onMachines ? machines : []}
          {...(onMachines ? { onEnvironmentChange: noop } : {})}
          onEnvModeChange={noop}
          envMode={draftEnvMode ?? "local"}
          startFromOrigin={false}
          onStartFromOriginChange={noop}
          onComposerFocusRequest={noop}
          onOpenChanges={fixture.openChanges}
          onRunProjectScript={noop}
          onAddProjectScript={scriptResult}
          onUpdateProjectScript={scriptResult}
          onDeleteProjectScript={scriptResult}
          usage={limits}
          taskList={null}
        />
      </ChatCanvasContext>
    </RegistryContext.Provider>
  );
}

const sessionReset = new Date(2026, 10, 20, 14, 14).toISOString();
const weeklyReset = new Date(2026, 10, 24, 9).toISOString();
const liveReading: ServerProviderUsageLimits = {
  checkedAt: new Date(2026, 10, 20, 12).toISOString(),
  windows: [
    {
      id: "session",
      kind: "session",
      label: "Session",
      usedPercent: 42,
      resetsAt: sessionReset,
      windowDurationMins: 300,
    },
    {
      id: "weekly",
      kind: "weekly",
      label: "Weekly",
      usedPercent: 18,
      resetsAt: weeklyReset,
      windowDurationMins: 10080,
    },
    { id: "opus", kind: "weekly", label: "Weekly · Opus", usedPercent: 100 },
  ],
};

const claude: ServerProvider = {
  instanceId: ProviderInstanceId.make("claude-work"),
  driver: ProviderDriverKind.make("claudeAgent"),
  displayName: "Work account",
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated", label: "Max" },
  checkedAt: liveReading.checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
};

function usageReading(usageLimits?: ServerProviderUsageLimits): PanelUsage {
  return {
    ...emptyUsage,
    providerInstanceId: claude.instanceId,
    providers: [{ ...claude, ...(usageLimits ? { usageLimits } : {}) }],
  };
}

function setupUsage(settings: Partial<typeof DEFAULT_CLIENT_SETTINGS> = {}) {
  state.usageNow = liveReading.checkedAt.slice(0, 16);
  state.connectionPhase = "connected";
  state.refresh.mockClear();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    timestampFormat: "24-hour",
    ...settings,
  });
  const fixture = setup({ workspaceRoot: "/work/plain", folder: "/work/plain" });
  const stylesheet = document.createElement("style");
  stylesheet.textContent = appCss;
  document.head.append(stylesheet);
  return {
    ...fixture,
    [Symbol.dispose]() {
      stylesheet.remove();
      fixture[Symbol.dispose]();
      __resetClientSettingsPersistenceForTests();
    },
  };
}

/** Ids of the blocks the card shows, top to bottom. */
const shownBlockIds = () =>
  [...document.querySelectorAll<HTMLElement>("[data-thread-details-block-id]")]
    .filter((block) => block.getClientRects().length > 0)
    .map((block) => block.dataset.threadDetailsBlockId);

const usageTrigger = () => page.getByRole("button", { name: /Claude usage/ });
// The meter is a movable block, so its drag grip takes the tab stop before it.
async function tabToUsageTrigger() {
  const grip = page.getByRole("button", { name: "Move Usage meter" });
  (grip.element() as HTMLElement).focus();
  await userEvent.tab();
  await expect.element(usageTrigger()).toHaveFocus();
}
const usagePopover = () => page.getByRole("dialog", { name: "Claude usage" });

it.each(["focus", "hover", "click"] as const)(
  "shows header windows and opens every usage row on %s",
  async (interaction) => {
    using fixture = setupUsage();
    await using _screen = await render(
      <Panel fixture={fixture} usage={usageReading(liveReading)} />,
    );
    const trigger = usageTrigger();
    for (const text of ["5h", "58% left", "2h", "7d", "82% left", "Tue"]) {
      await expect.element(trigger.getByText(text, { exact: true })).toBeVisible();
    }
    const rail = trigger.getByTestId("usage-meter-fill").elements()[0]?.parentElement;
    const track = rail?.parentElement;
    const tick = rail?.nextElementSibling;
    expect(track?.getBoundingClientRect()).toMatchObject({ width: 32, height: 12 });
    expect(rail?.getBoundingClientRect().height).toBe(4);
    expect(rail?.style.clipPath).toMatch(/^polygon\(/);
    expect(tick?.getBoundingClientRect().width).toBe(1.5);
    expect(tick!.getBoundingClientRect().left - track!.getBoundingClientRect().left).toBeCloseTo(
      13.55,
      1,
    );
    await expect.element(trigger.getByText("0% left", { exact: true })).not.toBeInTheDocument();
    await expect
      .element(trigger)
      .toHaveAccessibleName(
        /Work account.*Max.*58% left.*Under pace.*14:14.*82% left.*Under pace.*9:00/i,
      );
    await expect.element(usagePopover()).not.toBeInTheDocument();

    if (interaction === "focus") await tabToUsageTrigger();
    if (interaction === "hover") await trigger.hover();
    if (interaction === "click") await trigger.click();

    const popup = usagePopover();
    for (const text of [
      "Remote devbox · Claude · Work account · Max",
      "Session · 5 hours",
      "58% left",
      "Resets 14:14 · in 2h 14m",
      "Weekly · 7 days",
      "82% left",
      "Weekly · Opus",
      "0% left",
      "The line is where even spending would be.",
    ]) {
      await expect.element(popup.getByText(text, { exact: true })).toBeVisible();
    }
    expect(popup.getByText("Under pace", { exact: true }).elements()).toHaveLength(2);
    await expect.element(popup.getByText(/Resets .*9:00 · in 3d 21h/)).toBeVisible();
    const popupTracks = popup
      .getByTestId("usage-meter-fill")
      .elements()
      .map((fill) => fill.parentElement?.parentElement);
    expect(
      popupTracks.map((element) => (element ? getComputedStyle(element).height : null)),
    ).toEqual(["16px", "16px", "16px"]);
    expect(popupTracks[2]?.children).toHaveLength(1);
  },
);

it.each([
  [112, "compact"],
  [48, "essential"],
] as const)(
  "keeps the usage meter visible in %i px of panel space",
  async (panelHeight, density) => {
    using fixture = setupUsage({ threadDetailsItems: { gitActions: true, machineLoad: false } });
    await using _screen = await render(
      <Panel fixture={fixture} usage={usageReading(liveReading)} panelHeight={panelHeight} />,
    );
    await expect
      .element(page.getByRole("region", { name: "Thread details" }))
      .toHaveAttribute("data-density", density);
    const trigger = usageTrigger();
    await expect.element(trigger.getByText("58% left", { exact: true })).toBeVisible();
  },
);

it("uses the model-filtered account selection in the usage meter", async () => {
  using fixture = setupUsage();
  const endpoint = "http://127.0.0.1:8317";
  const model = "claude-opus-5-5";
  const workEmail = "work@example.com";
  const usage: PanelUsage = {
    ...usageReading(liveReading),
    model,
    providers: [
      {
        ...claude,
        auth: { ...claude.auth, type: "customEndpoint", endpoint, email: workEmail },
        usageLimits: liveReading,
      },
    ],
    sources: [
      {
        id: UsageLimitSourceId.make("proxy"),
        kind: "cliproxy",
        label: "Proxy",
        origin: endpoint,
        checkedAt: liveReading.checkedAt,
        accounts: [
          {
            id: "work",
            driver: claude.driver,
            email: workEmail,
            models: ["claude-sonnet-5"],
            usageLimits: liveReading,
          },
          {
            id: "opus",
            driver: claude.driver,
            models: [model],
            usageLimits: liveReading,
          },
        ],
      },
    ],
  };
  const { providers, sources } = usage;
  const now = Date.parse(liveReading.checkedAt);
  expect(
    collectProviderUsageLimits(claude.instanceId, providers, sources, now, model)?.accounts.map(
      (account) => account.id,
    ),
  ).toEqual(["proxy:opus"]);
  expect(
    collectProviderUsageLimits(claude.instanceId, providers, sources, now, null)?.accounts.map(
      (account) => account.id,
    ),
  ).toEqual(["claude-work", "proxy:opus"]);

  await using screen = await render(<Panel fixture={fixture} usage={{ ...usage, model: null }} />);
  await tabToUsageTrigger();
  const popup = usagePopover();
  await expect
    .element(popup.getByText("Remote devbox · Claude · Work account · Max"))
    .toBeVisible();

  await screen.rerender(<Panel fixture={fixture} usage={usage} />);
  await expect
    .element(popup.getByText("Remote devbox · Work account · Max", { exact: true }))
    .toBeVisible();
  await expect.element(usageTrigger().getByText("58% left", { exact: true })).toBeVisible();
});

it("shows the limits of the account picked or pinned in a new chat", async () => {
  using usageFixture = setupUsage();
  const draftId = DraftId.make("account-draft");
  const environmentId = threadRef.environmentId;
  const spare: ServerProvider = {
    ...claude,
    instanceId: ProviderInstanceId.make("claude-spare"),
    displayName: "Spare account",
    usageLimits: {
      ...liveReading,
      windows: [{ ...liveReading.windows[0]!, usedPercent: 70 }],
    },
  };
  const spareKey = AccountKey.make("claude:spare");
  const book = {
    ...emptyPoolBook(),
    instances: [claude, spare].map((provider) => ({
      accountKey: provider === spare ? spareKey : AccountKey.make("claude:work"),
      instanceId: provider.instanceId,
      environmentId,
      poolId: AccountPoolKey.make("work"),
      sharesLoginOf: null,
      stamp: { at: 1, by: environmentId },
    })),
  };
  const registry = AtomRegistry.make({
    initialValues: [
      [
        accountPools.fleetAtom,
        syncPoolBooks([{ environmentId, snapshot: { state: "ready", book, conversion: null } }]),
        { skipInitialRun: true },
      ],
    ],
  });
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  registry.mount(accountPools.fleetAtom);
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scopeProjectRef(environmentId, ProjectId.make("project")), draftId);
  using _draft = { [Symbol.dispose]: () => store.clearDraftThread(draftId) };
  const usage = usageReading(liveReading);

  await using _screen = await render(
    <Panel
      fixture={usageFixture}
      registry={registry}
      draftId={draftId}
      draftEnvMode="local"
      usage={{ ...usage, providers: [...usage.providers, spare] }}
    />,
  );
  const shows = (text: string) =>
    expect.element(usageTrigger().getByText(text, { exact: true })).toBeVisible();
  await shows("58% left");

  act(() =>
    store.setDraftAccountChoice(draftId, { choice: { _tag: "picked", accountKey: spareKey } }),
  );
  await shows("30% left");

  act(() => store.setDraftAccountChoice(draftId, { choice: { _tag: "automatic" } }));
  await shows("58% left");

  act(() =>
    store.setDraftAccountChoice(draftId, { choice: { _tag: "pinned", accountKey: spareKey } }),
  );
  await shows("30% left");
});

it("keeps the usage fill and pace tick aligned in a right-to-left panel", async () => {
  using fixture = setupUsage();
  await using _screen = await render(
    <div dir="rtl">
      <Panel fixture={fixture} usage={usageReading(liveReading)} />
    </div>,
  );
  const trigger = usageTrigger();
  await expect.element(trigger.getByText("58% left", { exact: true })).toBeVisible();
  const [fill] = trigger.getByTestId("usage-meter-fill").elements();
  const rail = fill!.parentElement!;
  expect(fill!.getBoundingClientRect().left).toBe(rail.getBoundingClientRect().left);
  expect(fill!.getBoundingClientRect().width).toBeCloseTo(18.56, 1);
});

it("shows one monthly chip and names the default account by its provider label", async () => {
  using fixture = setupUsage();
  const instanceId = ProviderInstanceId.make("claudeAgent");
  await using _screen = await render(
    <Panel
      fixture={fixture}
      usage={{
        ...emptyUsage,
        providerInstanceId: instanceId,
        providers: [
          {
            ...claude,
            instanceId,
            displayName: " ",
            usageLimits: {
              ...liveReading,
              windows: [
                {
                  id: "monthly",
                  kind: "monthly",
                  label: "Monthly",
                  usedPercent: 7,
                  windowDurationMins: 43_200,
                },
              ],
            },
          },
        ],
      }}
    />,
  );
  const trigger = usageTrigger();
  await expect.element(trigger.getByText("30d", { exact: true })).toBeVisible();
  await expect.element(trigger.getByText("93% left", { exact: true })).toBeVisible();
  expect(trigger.getByTestId("usage-meter-fill").elements()).toHaveLength(1);
  expect(trigger.element()).toHaveAccessibleName(
    "Claude usage. Claude · Max. Monthly · 30 days, 93% left, Pace unavailable, Reset time unavailable",
  );
});

it("shows amounts, fills and the pace line as used when usage consumed is on", async () => {
  using fixture = setupUsage({ usageLimitsShowUsed: true });
  await using _screen = await render(<Panel fixture={fixture} usage={usageReading(liveReading)} />);
  const trigger = usageTrigger();
  await expect.element(trigger.getByText("42% used", { exact: true })).toBeVisible();
  await expect.element(trigger.getByText(/left/)).not.toBeInTheDocument();
  const fill = trigger.getByTestId("usage-meter-fill").elements()[0] as HTMLElement;
  expect(fill.style.width).toBe("42%");
  const track = fill.parentElement!.parentElement!;
  expect(
    fill.parentElement!.nextElementSibling!.getBoundingClientRect().left -
      track.getBoundingClientRect().left,
  ).toBeCloseTo(16.95, 1);
});

it.each([
  [0, "bg-foreground"],
  [79, "bg-foreground"],
  [80, "bg-warning"],
  [89, "bg-warning"],
  [90, "bg-error"],
  [100, "bg-error"],
] as const)("uses the correct fill for %i percent used", async (usedPercent, color) => {
  using fixture = setupUsage();
  const limits = { ...liveReading, windows: [{ ...liveReading.windows[0]!, usedPercent }] };
  await using _screen = await render(<Panel fixture={fixture} usage={usageReading(limits)} />);
  const trigger = usageTrigger();
  await expect
    .element(trigger.getByText(`${100 - usedPercent}% left`, { exact: true }))
    .toBeVisible();
  await expect.element(trigger.getByTestId("usage-meter-fill")).toHaveClass(color);
  expect((trigger.getByTestId("usage-meter-fill").element() as HTMLElement).style.width).toBe(
    `${100 - usedPercent}%`,
  );
  await expect.element(trigger.getByText("7d", { exact: true })).not.toBeInTheDocument();
});

it("shows no meter during provider loading or for a provider with no limits", async () => {
  using fixture = setupUsage();
  const loading = { ...emptyUsage, providerInstanceId: claude.instanceId };
  await using screen = await render(<Panel fixture={fixture} usage={loading} />);
  const workspace = page.getByRole("region", { name: "Workspace" });
  await expect.element(workspace).toBeVisible();
  await expect.element(usageTrigger()).not.toBeInTheDocument();

  await screen.rerender(<Panel fixture={fixture} usage={usageReading()} />);
  await expect.element(workspace).toBeVisible();
  await expect.element(usageTrigger()).not.toBeInTheDocument();

  await screen.rerender(<Panel fixture={fixture} usage={usageReading(liveReading)} />);
  await expect.element(usageTrigger().getByText("58% left", { exact: true })).toBeVisible();
});

it.each([
  [undefined, "No limits reported."],
  [{ reason: "unsupported" }, "This account has no subscription limits."],
  [{ reason: "probeFailed", message: "Provider did not respond." }, "Provider did not respond."],
  [{ reason: "probeFailed" }, "Could not read limits."],
] satisfies [ServerProviderUsageLimits["unavailable"], string][])(
  "shows the unavailable reading %j and recovers on the next reading",
  async (unavailable, notice) => {
    using fixture = setupUsage();
    const limits = { ...liveReading, windows: unavailable ? liveReading.windows : [], unavailable };
    await using screen = await render(<Panel fixture={fixture} usage={usageReading(limits)} />);
    const trigger = usageTrigger();
    await expect.element(trigger.getByText("Usage unavailable", { exact: true })).toBeVisible();
    await expect.element(trigger.getByText("58% left", { exact: true })).not.toBeInTheDocument();
    await tabToUsageTrigger();
    await expect.element(usagePopover().getByText(notice, { exact: true })).toBeVisible();
    await screen.rerender(<Panel fixture={fixture} usage={usageReading(liveReading)} />);
    await expect.element(trigger.getByText("58% left", { exact: true })).toBeVisible();
    await expect.element(usagePopover().getByText(notice, { exact: true })).not.toBeInTheDocument();
  },
);

it.each([
  ["disconnect", "Reconnecting to Remote devbox… Showing the last known usage."],
  ["reset", "This window has reset. Waiting for the next reading."],
] as const)("mutes the last reading after %s and restores the live tone", async (cause, notice) => {
  using fixture = setupUsage();
  const session = { ...liveReading.windows[0]!, usedPercent: 90 };
  const usage = usageReading({ ...liveReading, windows: [session] });
  await using screen = await render(<Panel fixture={fixture} usage={usage} />);
  const trigger = usageTrigger();
  const fill = trigger.getByTestId("usage-meter-fill");
  await expect.element(fill).toHaveClass("bg-error");

  if (cause === "reset") {
    await act(() => {
      state.usageNow = sessionReset.slice(0, 16);
      state.publish();
    });
    await expect.element(fill).toHaveClass("bg-error");
    await expect.element(trigger.getByText("0m", { exact: true })).toBeVisible();
  }

  await act(() => {
    if (cause === "disconnect") state.connectionPhase = "reconnecting";
    if (cause === "reset")
      state.usageNow = new Date(2026, 10, 20, 14, 15).toISOString().slice(0, 16);
    state.publish();
  });
  await expect.element(trigger.getByText("10% left", { exact: true })).toBeVisible();
  await expect.element(fill).toHaveClass("bg-muted-foreground");
  await expect.element(fill).not.toHaveClass("bg-error");
  await tabToUsageTrigger();
  await expect.element(usagePopover().getByText(notice, { exact: true })).toBeVisible();

  if (cause === "disconnect") {
    await act(() => {
      state.connectionPhase = "connected";
      state.publish();
    });
  } else {
    const updated = { ...session, resetsAt: new Date(2026, 10, 20, 18).toISOString() };
    await screen.rerender(
      <Panel fixture={fixture} usage={usageReading({ ...liveReading, windows: [updated] })} />,
    );
  }
  await expect.element(fill).toHaveClass("bg-error");
  await expect.element(usagePopover().getByText(notice, { exact: true })).not.toBeInTheDocument();
});

it("refreshes the thread environment when opened and throttles a repeated open", async () => {
  using fixture = setupUsage();
  const environmentId = EnvironmentId.make("usage-refresh-test");
  await using screen = await render(
    <>
      <Panel fixture={fixture} environmentId={environmentId} usage={usageReading(liveReading)} />
      <button type="button">Outside the details panel</button>
    </>,
  );
  const trigger = usageTrigger();
  const open = () => act(() => (trigger.element() as HTMLElement).click());
  const dismiss = () => screen.getByRole("button", { name: "Outside the details panel" }).click();
  const command = { environmentId, input: {} };
  const openedAt = Date.parse(liveReading.checkedAt);
  using now = vi.spyOn(Date, "now").mockReturnValue(openedAt);
  expect(state.refresh).not.toHaveBeenCalled();
  await open();
  await expect.element(usagePopover()).toBeVisible();
  expect(state.refresh.mock.calls).toEqual([[command]]);
  await dismiss();
  await expect.element(usagePopover()).not.toBeInTheDocument();
  now.mockReturnValue(openedAt + 299_999);
  await open();
  await expect.element(usagePopover()).toBeVisible();
  expect(state.refresh.mock.calls).toEqual([[command]]);
  await dismiss();
  await expect.element(usagePopover()).not.toBeInTheDocument();
  now.mockReturnValue(openedAt + 300_000);
  await open();
  await expect.element(usagePopover()).toBeVisible();
  expect(state.refresh.mock.calls).toEqual([[command], [command]]);
});

it("hides the usage meter from thread details and restores it from Settings", async () => {
  using fixture = setupUsage();
  await using screen = await render(
    <>
      <Panel fixture={fixture} usage={usageReading(liveReading)} />
      <ThreadDetailsItemsRow />
    </>,
  );
  const trigger = usageTrigger();
  await expect.element(trigger).toBeVisible();
  await userEvent.click(trigger, { button: "right" });
  const item = page.getByRole("menuitemcheckbox", { name: "Usage meter" });
  await item.click();
  await expect.element(trigger).not.toBeInTheDocument();
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  await userEvent.keyboard("{Escape}");

  const settings = screen.getByRole("button", { name: /^Thread details: / });
  (settings.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await item.click();
  await expect.element(trigger.getByText("58% left", { exact: true })).toBeVisible();
});

const alpha: PluginLiveInitiative = {
  slug: "alpha",
  title: "Alpha",
  closed: false,
  wave: { current: 1, total: 2, partsSettled: 1, partsTotal: 3 },
  settled: { count: 2, total: 4 },
  running: 1,
  openDecisions: 0,
  spend: { usd: null, state: "unknown" },
  orchestratorThreadId: threadRef.threadId,
  asOf: "2026-11-20T12:00:00.000Z",
  parts: [],
};

const initiativeSnapshot = (...initiatives: PluginLiveInitiative[]) =>
  AsyncResult.success({
    asOf: alpha.asOf,
    initiatives,
    children: [],
    decisions: [],
    waitingThreadIds: [],
  } satisfies PluginLiveState);

function setupInitiative(
  initial: InitiativeResult = AsyncResult.initial(true),
  settings: Partial<typeof DEFAULT_CLIENT_SETTINGS> = {},
) {
  state.connectionPhase = "connected";
  state.usageNow = "2026-11-20T12:05";
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, ...settings });
  const fixture = setup({ workspaceRoot: "/work/plain", folder: "/work/plain" });
  const registry = AtomRegistry.make();
  registry.set(initiativeSource, initial);
  const configAtom = state.configAtom as Atom.Writable<unknown>;
  registry.set(configAtom, appAtomRegistry.get(configAtom));
  state.relationshipShells = [
    {
      id: threadRef.threadId,
      title: "Thread",
      lineage: {
        rootThreadId: threadRef.threadId,
        parentThreadId: null,
        relationshipToParent: null,
      },
      forkedFrom: null,
      delegatedFrom: {
        environmentId: EnvironmentId.make("parent-environment"),
        threadId: ThreadId.make("parent-thread"),
        title: "Parent thread",
      },
    } as Partial<OrchestrationV2ThreadShell> as OrchestrationV2ThreadShell,
  ];
  const stylesheet = document.createElement("style");
  stylesheet.textContent = appCss;
  document.head.append(stylesheet);
  return {
    panel: (usage?: PanelUsage, environmentId = threadRef.environmentId) => (
      <Panel
        fixture={fixture}
        usage={usage ?? emptyUsage}
        environmentId={environmentId}
        registry={registry}
        panelHeight={700}
      />
    ),
    deliver: (result: InitiativeResult) => act(() => registry.set(initiativeSource, result)),
    [Symbol.dispose]() {
      registry.dispose();
      stylesheet.remove();
      fixture[Symbol.dispose]();
      __resetClientSettingsPersistenceForTests();
    },
  };
}

const machineLoadShown = () => shownBlockIds().includes("machineLoad");

const machineLoadThreads = [
  ["a thread", threadRef.environmentId],
  ["a thread in another environment", EnvironmentId.make("other")],
] as const;

it.each(machineLoadThreads)("shows Machine load by default on %s", async (_name, environmentId) => {
  using fixture = setupInitiative();
  await using _screen = await render(fixture.panel(undefined, environmentId));
  await expect.element(page.getByText("Machine load gauges")).toBeVisible();
  expect(machineLoadShown()).toBe(true);
});

it.each(machineLoadThreads)(
  "keeps Machine load hidden on %s when the saved choice is off",
  async (_name, environmentId) => {
    using fixture = setupInitiative(undefined, { threadDetailsItems: { machineLoad: false } });
    await using _screen = await render(fixture.panel(undefined, environmentId));
    await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
    expect(machineLoadShown()).toBe(false);
    await expect.element(page.getByText("Machine load gauges")).not.toBeInTheDocument();
  },
);

it("stores turning Machine load off and clears the saved choice when restored from Settings", async () => {
  using fixture = setupInitiative();
  await using screen = await render(
    <>
      {fixture.panel()}
      <ThreadDetailsItemsRow />
    </>,
  );
  const gauges = page.getByText("Machine load gauges");
  await expect.element(gauges).toBeVisible();
  await userEvent.click(gauges, { button: "right" });
  const item = page.getByRole("menuitemcheckbox", { name: "Machine load" });
  await expect.element(item).toBeChecked();
  await item.click();
  await expect.element(gauges).not.toBeInTheDocument();
  expect(getClientSettings().threadDetailsItems.machineLoad).toBe(false);
  await userEvent.keyboard("{Escape}");

  const settings = screen.getByRole("button", { name: /^Thread details: / });
  (settings.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(item).not.toBeChecked();
  await item.click();
  await expect.element(gauges).toBeVisible();
  expect(getClientSettings().threadDetailsItems).not.toHaveProperty("machineLoad");
});

const initiativeRegion = () => page.getByRole("region", { name: "Initiative" });

it("shows the thread's initiative as the block after Lineage and side chats", async () => {
  using fixture = setupInitiative(initiativeSnapshot(alpha), {
    threadDetailsItems: { usage: true },
  });
  await using _screen = await render(fixture.panel(usageReading(liveReading)));
  await expect.element(initiativeRegion()).toBeVisible();
  await expect.element(initiativeRegion().getByRole("link", { name: "Alpha" })).toBeVisible();
  await expect.element(initiativeRegion().getByText("Agents", { exact: true })).toBeVisible();
  const ids = shownBlockIds();
  const ordered = ["workspace", "relationships", "initiative", "usage", "usageMeter"];
  expect(ids.filter((id) => id !== undefined && ordered.includes(id))).toEqual(ordered);
  expect(ids.indexOf("initiative")).toBe(ids.indexOf("relationships") + 1);
  expect(ids[ids.indexOf("usage") + 1]).toBe("usageMeter");
});

it("puts the initiative block where the saved block order puts it", async () => {
  using fixture = setupInitiative(initiativeSnapshot(alpha), {
    threadDetailsOrder: ["relationships", "initiative", "workspace"],
  });
  await using _screen = await render(fixture.panel());
  await expect.element(initiativeRegion()).toBeVisible();
  expect(
    shownBlockIds().filter(
      (id) => id === "initiative" || id === "workspace" || id === "relationships",
    ),
  ).toEqual(["relationships", "initiative", "workspace"]);
});

it("omits the initiative block when the item is turned off", async () => {
  using fixture = setupInitiative(initiativeSnapshot(alpha), {
    threadDetailsItems: { initiative: false },
  });
  await using _screen = await render(fixture.panel());
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  await expect.element(initiativeRegion()).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Move Initiative" }))
    .not.toBeInTheDocument();
});

it("shows nothing for the initiative until its read settles, then shows it", async () => {
  using fixture = setupInitiative();
  await using _screen = await render(fixture.panel());
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  await expect.element(initiativeRegion()).not.toBeInTheDocument();
  expect(shownBlockIds()).not.toContain("initiative");

  await fixture.deliver(initiativeSnapshot(alpha));
  await expect.element(initiativeRegion().getByRole("link", { name: "Alpha" })).toBeVisible();
  expect(shownBlockIds()).toContain("initiative");
});

it("removes the initiative block when the thread no longer has one, keeping the other blocks", async () => {
  using fixture = setupInitiative(initiativeSnapshot(alpha));
  await using _screen = await render(fixture.panel());
  await expect.element(initiativeRegion()).toBeVisible();

  await fixture.deliver(initiativeSnapshot());
  await expect.element(initiativeRegion()).not.toBeInTheDocument();
  expect(shownBlockIds()).not.toContain("initiative");
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
});

it("keeps other blocks usable when the first initiative read fails and recovers on success", async () => {
  using fixture = setupInitiative();
  await using _screen = await render(fixture.panel());
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();

  await fixture.deliver(AsyncResult.fail(new PluginCardError({ reason: "source-failed" })));
  await expect.element(initiativeRegion()).not.toBeInTheDocument();
  expect(shownBlockIds()).not.toContain("initiative");
  await expect.element(page.getByRole("button", { name: /Parent thread/ })).toBeEnabled();

  await fixture.deliver(initiativeSnapshot(alpha));
  await expect.element(initiativeRegion().getByRole("link", { name: "Alpha" })).toBeVisible();
});

it("keeps the last shown initiative while the connection is down", async () => {
  using fixture = setupInitiative(initiativeSnapshot(alpha));
  await using _screen = await render(fixture.panel());
  await expect.element(initiativeRegion()).toBeVisible();

  await fixture.deliver(AsyncResult.fail(new PluginCardError({ reason: "unavailable" })));
  await expect.element(initiativeRegion().getByRole("link", { name: "Alpha" })).toBeVisible();

  await fixture.deliver(initiativeSnapshot());
  await expect.element(initiativeRegion()).not.toBeInTheDocument();
});

it("updates the draft base branch instead of checking out a previous worktree when forceNewWorktree is set", async () => {
  const worktreePath = "/work/repo/.t3/worktrees/prev";
  const draftId = DraftId.make("multi-model-draft");
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: worktreePath,
    hasServerThread: false,
    repo: {
      currentBranch: "t3/previous",
      refs: [
        { name: "t3/previous", current: true, isDefault: false, worktreePath },
        { name: "feature", current: false, isDefault: false, worktreePath: null },
        { name: "main", current: false, isDefault: true, worktreePath: "/work/repo" },
      ],
    },
    draftId,
  });
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(
    scopeProjectRef(threadRef.environmentId, ProjectId.make("project")),
    draftId,
  );
  store.setDraftThreadContext(draftId, {
    branch: "t3/previous",
    worktreePath,
    envMode: "worktree",
  });

  await using _screen = await render(
    <Panel
      fixture={fixture}
      draftId={draftId}
      draftEnvMode="worktree"
      worktreePath={worktreePath}
      isGitRepo
      offersWorkspaceModes
      forceNewWorktree
    />,
  );

  const branchTrigger = page.getByRole("combobox", { name: /^Branch:/ });
  await expect.element(branchTrigger).toHaveAccessibleName("Branch: From t3/previous");
  await branchTrigger.click();
  await page.getByRole("option", { name: "feature", exact: true }).click();

  await expect.element(branchTrigger).toHaveAccessibleName("Branch: From feature");
  expect(useComposerDraftStore.getState().getDraftSession(draftId)).toMatchObject({
    branch: "feature",
    worktreePath: null,
    envMode: "worktree",
  });
});

it("opens uncommitted changes from a pinned checkout under a plain folder", async () => {
  using fixture = setup({
    workspaceRoot: "/work",
    folder: "/work",
    repo: { currentBranch: "five-circuits", refs: [] },
    workingTree: { insertions: 84, deletions: 2, files: ["viewer.c"] },
  });
  const repositoryPath = "/work/tracks";
  const status = vi.mocked(vcsEnvironment.status).mockClear();
  state.trackedFolders = ["/work/main", repositoryPath];
  const pins = useThreadRepositoryPinsStore.getState();
  pins.pin(threadRef, { repositoryPath, name: "tracks" });
  try {
    await using _screen = await render(<Panel fixture={fixture} worktreePath={null} />);
    const row = page.getByRole("group", { name: "Repository tracks" });
    await row.getByRole("button", { name: "tracks five-circuits", exact: true }).click();
    const changes = row.getByRole("button", { name: /^Changes/ });
    await expect.element(changes).toHaveAccessibleName(/84 additions, 2 deletions/);
    expect(
      status.mock.calls.some(
        ([{ input }]) => input.cwd === repositoryPath && input.includeRemote !== false,
      ),
    ).toBe(false);
    await changes.click();
    expect(fixture.openChanges).toHaveBeenCalledWith(repositoryPath, "unstaged");
  } finally {
    pins.unpin(threadRef, repositoryPath);
  }
});

it("names the Changes row's line counts in words for screen readers", async () => {
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    repo: {
      currentBranch: "feature",
      refs: [{ name: "feature", current: true, isDefault: false, worktreePath: "/work/repo" }],
    },
    workingTree: { insertions: 9_999, deletions: 10_000 },
  });

  await using _screen = await render(<Panel fixture={fixture} isGitRepo />);

  const changes = page.getByRole("button", { name: /^Changes/ });
  await expect.element(changes.getByText("+9,999")).toBeVisible();
  await expect.element(changes.getByText("-10k")).toBeVisible();
  await expect.element(changes).toHaveAccessibleName(/9,?999 additions, 10,?000 deletions/);
});

it("keeps the message and left-out files of a commit that fails after you left the folder", async () => {
  const folder = "/work/failed-commit";
  const open = (currentBranch: string) =>
    setup({
      workspaceRoot: folder,
      folder,
      repo: { currentBranch, refs: [] },
      workingTree: { insertions: 2, deletions: 0, files: ["now.txt", "later.txt"] },
    });
  const openCommitDialog = async () => {
    await page.getByRole("button", { name: "Git action options" }).click();
    await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
  };
  const gitActions = (
    <RegistryContext.Provider value={appAtomRegistry}>
      <GitActionsControl
        target={{ key: folder, cwd: folder, name: "repo" }}
        threadRef={threadRef}
      />
    </RegistryContext.Provider>
  );
  const message = page.getByPlaceholder("Leave empty to auto-generate");

  using _before = open("feature");
  await using screen = await render(gitActions);
  await openCommitDialog();
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await page.getByRole("checkbox", { name: "Include later.txt" }).click();
  await message.fill("Explain the change");
  await page.getByRole("button", { name: "Commit on new branch", exact: true }).click();
  await expect.element(message).not.toBeInTheDocument();

  using toast = vi.spyOn(toastManager, "add");
  const { commitHook } = state;
  await screen.unmount();
  commitHook.resolve({ createdBranch: "new" });
  await vi.waitFor(() => expect(toast).toHaveBeenCalled());

  using _after = open("new");
  await using _returned = await render(gitActions);
  await openCommitDialog();
  await expect.element(message).toHaveValue("Explain the change");
  await expect.element(page.getByText("Excluded", { exact: true })).toBeInTheDocument();

  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect.element(message).not.toBeInTheDocument();
  await openCommitDialog();
  await expect.element(message).toHaveValue("");
});

const otherEnvironment = EnvironmentId.make("other");
const coordinatorHomes = [
  ["is the coordinator thread", threadRef.environmentId, threadRef.threadId, true],
  ["is not the coordinator thread", threadRef.environmentId, ThreadId.make("other-thread"), false],
  ["has the coordinator's id in another environment", otherEnvironment, threadRef.threadId, false],
  ["has no coordinator set", null, null, false],
  [
    "matches the coordinator id with a null profile",
    threadRef.environmentId,
    threadRef.threadId,
    false,
    null,
  ],
] as const;

const coordinatorPanel = () => page.getByRole("region", { name: "Desk" });

it.each(coordinatorHomes)(
  "shows the desk alone only when the thread %s",
  async (_name, homeEnvironment, homeThread, shown, profile?: CoordinatorProfile | null) => {
    using fixture = setupInitiative();
    state.coordinatorHome =
      homeEnvironment && homeThread
        ? {
            environmentId: homeEnvironment,
            coordinatorThreadId: homeThread,
            ...(profile === undefined ? {} : { profile }),
          }
        : null;

    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      threadDetailsItems: { coordinator: false },
    });
    await using screen = await render(fixture.panel());
    if (shown) {
      await expect.element(coordinatorPanel()).toBeVisible();
      expect(shownBlockIds()).toEqual([]);
      const card = screen.container.querySelector("[data-thread-details-card]")!;
      expect(card.querySelectorAll("[data-thread-row]")).toHaveLength(24);
      const viewport = card.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
      expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
      expect(viewport.scrollWidth).toBe(viewport.clientWidth);
      expect(viewport.getBoundingClientRect().bottom).toBeLessThanOrEqual(
        card.getBoundingClientRect().bottom,
      );
      expect(viewport.contains(card.querySelector("[data-today-spend]"))).toBe(true);
      expect(card.querySelectorAll('[data-slot="scroll-area-viewport"]')).toHaveLength(1);
    } else {
      await vi.waitFor(() => {
        expect(coordinatorPanel().query()).not.toBeInTheDocument();
        expect(page.getByRole("region", { name: "Workspace" }).query()).toBeVisible();
      });
    }
  },
);
it("shows Chief's panel in the details slot of Chief's chat", async () => {
  await page.viewport(1400, 900);
  using fixture = setup({ workspaceRoot: "/work/plain", folder: "/work/plain" });
  const config = state.configAtom as Atom.Writable<unknown>;
  const plain = appAtomRegistry.get(config) as Record<string, unknown>;
  appAtomRegistry.set(config, { ...plain, settings: { chiefThreadId: threadRef.threadId } });
  await using _screen = await render(<Panel fixture={fixture} />);

  await expect.element(page.getByRole("button", { name: /^Done for you/ })).toBeVisible();
  expect(shownBlockIds()).toEqual([]);

  appAtomRegistry.set(config, plain);
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: /^Done for you/ })).not.toBeInTheDocument();
});

it("lists a linked issue when the project root is not a repository", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    issues: [
      decodeIssueLink({
        tracker: "jira",
        host: "example.atlassian.net",
        scope: "PROJ",
        key: "PROJ-7",
        projectId: "project",
        url: "https://example.atlassian.net/browse/PROJ-7",
        source: "agent",
        linkedAt: "2026-12-10T00:00:00.000Z",
        displayKey: "PROJ-7",
        title: "Linked from a plain folder",
      }),
    ],
  });

  await using _screen = await render(<Panel fixture={fixture} />);

  await expect
    .element(page.getByRole("link", { name: "Issue PROJ-7: Linked from a plain folder" }))
    .toBeInTheDocument();
});

it("gives screen readers the context row's details in its name, on an element with a role", async () => {
  await using _screen = await render(
    <ThreadDetailsContext
      usage={{
        usedTokens: 91_325,
        maxTokens: 1_000_000,
        usedPercentage: 9.1325,
        remainingTokens: 908_675,
        remainingPercentage: 90.8675,
        inputTokens: 91_273,
        cachedInputTokens: 90_810,
        outputTokens: 52,
        autoCompactThreshold: 967_000,
        updatedAt: "2026-12-24T00:00:00.000Z",
      }}
    />,
  );

  const row = page.getByLabelText(/^Context: 9% used/);
  // NVDA browse mode ignores the name of an element without a role.
  await expect.element(row).toHaveAttribute("role");
  await expect.element(row).toHaveAccessibleName(/cached.*output.*compact/i);
});
