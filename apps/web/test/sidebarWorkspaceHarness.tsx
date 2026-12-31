import type { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  CoordinatorSnapshot,
  CoordinatorThreadRecord,
  CoordinatorError,
} from "@t3tools/contracts/coordinator";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ClientSettings, SidebarProfile } from "@t3tools/contracts/settings";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { useComposerDraftStore } from "~/composerDraftStore";
import { assistantCitationFromLocation } from "~/lib/assistantCitationNavigation";
import { useThreadSelectionStore } from "~/threadSelectionStore";
import { useUiStateStore } from "~/uiStateStore";
import {
  addSecondEnvironment,
  answerRpc,
  ENVIRONMENT_ID,
  type FakeThread,
  installFakeDriver,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
} from "./fakeEnvironment";
import { THREAD_SIDEBAR_WIDTH_STORAGE_KEY } from "~/components/threadSidebarWidth";
import { ACTIVE_PROFILE_STORAGE_KEY } from "~/components/sidebar/profiles/activeProfile";
import { OPEN_SHELVES_KEY } from "~/components/sidebar/profiles/openShelves";

await installFakeDriver();
const [
  { coordinatorSnapshotAtomFamily },
  { chiefSnapshotAtomFamily },
  { questionInboxEnvironment },
  { finishTestAfter, openApp },
  { OPEN_DRIVER_FOLDS_KEY },
  { __setClientSettingsForTests, getClientSettings },
  { refreshCoordinatorFeed },
  { appAtomRegistry },
] = await Promise.all([
  import("~/rpc/coordinator"),
  import("~/rpc/chief"),
  import("~/state/questionInbox"),
  import("./openApp"),
  import("~/components/sidebar/profiles/useWorkspaceArrangement"),
  import("~/hooks/useSettings"),
  import("~/components/coordinator/useCoordinator"),
  import("~/rpc/atomRegistry"),
  // The route loads ChatView lazily, and its first load can outlast a test's time limit.
  import("~/components/ChatView"),
]);

type Shell = NonNullable<FakeThread["shell"]>;

export const NOW = new Date(2026, 11, 14, 12, 50).getTime();
export const MINUTE = 60_000;
const HOUR = 60;
export const DAY = 24 * HOUR;
export const at = (minutesAgo: number) => DateTime.makeUnsafe(NOW - minutesAgo * MINUTE);
export const iso = (minutesAgo: number) => new Date(NOW - minutesAgo * MINUTE).toISOString();

export const MACBOOK = EnvironmentId.make("environment-macbook");
const COORDINATOR = ThreadId.make("coordinator");
const PROJECTS = ["cc-plugins", "rucode", "homelab", "reviewdesk"].map((title) => ({
  id: ProjectId.make(title),
  title,
}));

export const PERSONAL: SidebarProfile = {
  id: "personal",
  name: "Personal",
  icon: "house",
  iconColor: "violet",
  theme: null,
  environmentIds: [ENVIRONMENT_ID, MACBOOK],
  coordinatorEnvironmentId: ENVIRONMENT_ID,
};
export const WORK: SidebarProfile = {
  id: "work",
  name: "Work",
  icon: "briefcase",
  iconColor: "teal",
  theme: null,
  environmentIds: [EnvironmentId.make("environment-work")],
  coordinatorEnvironmentId: null,
};

/** A thread whose last message and answer were `minutesAgo`. */
export const chat = (
  id: string,
  title: string,
  project: string,
  minutesAgo: number,
  shell: Shell = {},
): FakeThread => ({
  ...threadWithHistory(id, 1),
  title,
  shell: {
    projectId: ProjectId.make(project),
    createdAt: at(minutesAgo),
    updatedAt: at(minutesAgo),
    latestUserMessageAt: at(minutesAgo),
    latestRunRequestedAt: at(minutesAgo),
    latestRunStartedAt: at(minutesAgo),
    latestRunCompletedAt: at(minutesAgo),
    lastVisitedAt: at(0),
    ...shell,
  },
});
export const withShell = (thread: FakeThread, extra: Shell): FakeThread => ({
  ...thread,
  shell: { ...thread.shell, ...extra },
});
export const driver = (...args: Parameters<typeof chat>) =>
  withShell(chat(...args), { overseenByThreadId: COORDINATOR });

/** Recorded questions, as an agent asks them: the thread waits for an ordinary message. */
export const asks = (
  thread: FakeThread,
  ...questions: ReadonlyArray<readonly [summary: string, minutesAgo: number]>
) =>
  withShell(thread, {
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make(`question:${thread.id}:1`),
      kind: "user_input",
      createdAt: at(Math.max(...questions.map(([, minutesAgo]) => minutesAgo))),
    },
    openQuestions: questions.map(([summary, minutesAgo], index) => ({
      key: `q${index}`,
      summary,
      text: summary,
      kind: "needs-your-call" as const,
      firstAskedAt: at(minutesAgo),
    })),
  });
export const running = (thread: FakeThread) =>
  withShell(thread, {
    status: "running",
    activeRunId: RunId.make(`${thread.id}-run-0`),
    latestRunCompletedAt: null,
  });
export const snoozed = (thread: FakeThread, until: Date) =>
  withShell(thread, { snoozedAt: at(30), snoozedUntil: DateTime.makeUnsafe(until) });
export const settled = (thread: FakeThread, minutesAgo: number) =>
  withShell(thread, { settledOverride: "settled", settledAt: at(minutesAgo) });
const underCi = (thread: FakeThread, minutesAgo: number): FakeThread => ({
  ...thread,
  pullRequests: [
    {
      host: "github.com",
      repository: "biruk/cc-plugins",
      number: 214,
      url: "https://github.com/biruk/cc-plugins/pull/214",
      source: "agent",
      linkedAt: iso(minutesAgo),
      snapshot: null,
      stack: null,
      watch: {
        startedAt: iso(minutesAgo),
        headSha: null,
        failedChecks: [],
        passed: false,
        passedChecks: [],
        remarksThrough: iso(minutesAgo),
        remarkIds: [],
        conflicting: false,
        wakes: 0,
        checksPending: true,
      },
    } satisfies ThreadPullRequestLink,
  ],
});

export const fact = <Value,>(value: Value) => ({
  value,
  source: "rucode-events" as const,
  observedAt: iso(0),
  budgetSeconds: null,
});
export const record = (
  id: string,
  known: Partial<{
    waitingOn: NonNullable<CoordinatorThreadRecord["waitingOn"]["value"]>;
    step: string;
    gate: true;
    usd: number;
  }>,
): CoordinatorThreadRecord => ({
  threadId: ThreadId.make(id),
  projectId: ProjectId.make("cc-plugins"),
  title: id,
  link: {
    threadId: ThreadId.make(id),
    overseerThreadId: COORDINATOR,
    reason: "dispatch-driver",
    createdAt: iso(DAY),
    createdBy: "auto",
    releasedAt: null,
  },
  provider: fact({ providerKind: "codex", model: null }),
  helpers: fact({ claude: 0, codex: 0 }),
  status: fact({ threadStatus: "completed", update: null, needs: "nothing" as const }),
  stage: fact({ stage: "building", step: known.step ?? null, stageSource: "dispatch" }),
  health: "ok",
  group: "on-track",
  waitingOn: fact(known.waitingOn ?? null),
  nextExpected: fact(null),
  spend: fact(
    known.usd === undefined
      ? null
      : {
          usd: known.usd,
          ceilingUsd: null,
          ceilingSource: null,
          driverUsd: known.usd,
          helpersUsd: 0,
          unpricedTurns: 1,
        },
  ),
  run: fact(
    known.gate
      ? {
          run: "gate-1",
          part: "release",
          initiative: null,
          wave: 1,
          dir: "/workspace/cc-plugins",
          role: "gate",
          state: "open",
          phases: { total: 38, passed: 31, failed: 0 },
          lastRowAt: iso(0),
          everySeconds: 60,
          outcome: null,
          gate: null,
          openDecisions: [],
          resolvedDecisions: [],
          silenceConfirmed: null,
        }
      : null,
  ),
  progress: fact([]),
  pullRequests: fact([]),
  stageClaim: null,
  hold: null,
  lastHeardAt: iso(0),
});
export const forPerson = (label: string, minutesAgo: number) => ({
  waitingOn: { kind: "person" as const, label, since: iso(minutesAgo) },
});

export const snapshot = (threads: ReadonlyArray<CoordinatorThreadRecord>): CoordinatorSnapshot => ({
  generatedAt: iso(0),
  coordinatorThreadId: COORDINATOR,
  profile: null,
  sources: [],
  threads,
  calls: {
    open: [],
    reviewedToday: [],
    implementationToday: [],
    counts: { waitsForYou: 0, toReview: 0 },
  },
  rules: [],
  cacheWindow: { ...fact(null), source: "host" },
  nextBatchAt: null,
  pendingBatch: 0,
  watches: [],
  grant: [],
  standingOrders: [],
  host: { ...fact(null), source: "host" },
  spend: { ...fact(null), source: "coordinator" },
  modelMix: { ...fact(null), source: "coordinator" },
  flags: { open: 0, latest: [] },
  lastWake: null,
  delegate: { ...fact(null), source: "coordinator" },
});

export interface Scene {
  readonly threads: ReadonlyArray<FakeThread>;
  readonly records: ReadonlyArray<CoordinatorThreadRecord>;
}

export const coordinator = asks(chat("coordinator", "Coordinator", "cc-plugins", 2), [
  "Merge the 1.5.0 release?",
  25,
]);
export const scheduler = underCi(
  driver("scheduler", "Build airspace scheduler", "cc-plugins", 72),
  14,
);
export const sync = driver("sync", "Sync with upstream", "rucode", 22);
export const groups = driver("groups", "Build sidebar thread groups", "rucode", 38);
export const plant = driver("plant", "Ship planted-bug check", "cc-plugins", 50);
export const spendChat = chat("spend", "Spend and friction ideas", "cc-plugins", 3);
export const probe = chat("probe", "Livecheck flaky probe notes", "cc-plugins", 3 * HOUR);
export const sort = chat("sort", "Port sidebar sort from T3", "rucode", 5 * HOUR);
export const router = chat("router", "Router speed check", PROJECT_ID, 2 * DAY);
const SHELVED = [
  running(chat("gemini", "Try Gemini on diff review", "cc-plugins", 4)),
  running(chat("recall", "Recall index audit", "cc-plugins", 11)),
  running(chat("dotfiles", "Dotfiles cleanup", "rucode", 1)),
  snoozed(chat("docs", "Livecheck docs pass", "cc-plugins", 90), new Date(2026, 11, 14, 18, 0)),
  snoozed(chat("plan", "Plan airspace scheduler", "cc-plugins", 95), new Date(2026, 11, 15, 9, 0)),
  snoozed(chat("dns", "Homelab DNS move", "homelab", 99), new Date(2026, 11, 16, 9, 0)),
  settled(chat("allow", "Livecheck allow-list", "cc-plugins", 60), 60),
  settled(chat("release", "Release dispatch 1.4.4", "cc-plugins", DAY), DAY),
  settled(chat("hook", "Fix recall deploy hook", "cc-plugins", 2 * DAY), 2 * DAY),
  ...Array.from({ length: 48 }, (_, index) =>
    settled(
      chat(`old-${index}`, `Old thread ${index}`, "cc-plugins", (4 + index) * DAY),
      (4 + index) * DAY,
    ),
  ),
];
export const plantRecord = record("plant", {
  step: "Install pending · MacBook",
  usd: 12.8,
});
export const groupsRecord = record("groups", { usd: 3.1 });
export const syncRecord = record("sync", forPerson("Renumber our migrations?", 22));
const docsRecord = record("docs", {
  waitingOn: { kind: "background-work", label: "Waiting on GitHub review", since: iso(90) },
});

export const BACK: Scene = {
  threads: [
    coordinator,
    asks(scheduler, ["Fuzz suite nightly?", 48], ["2 or 4 cores per job?", 72]),
    asks(sync, ["Renumber our migrations?", 22]),
    groups,
    plant,
    spendChat,
    probe,
    sort,
    ...SHELVED,
  ],
  records: [
    record("coordinator", { gate: true }),
    record("scheduler", { ...forPerson("2 or 4 cores per job?", 72), usd: 8.4 }),
    syncRecord,
    groupsRecord,
    plantRecord,
    docsRecord,
  ],
};
/** The person answered the scheduler's two questions, so it is back at work under the coordinator. */
export const ANSWERED: Scene = {
  threads: BACK.threads.map((thread) => (thread.id === scheduler.id ? scheduler : thread)),
  records: BACK.records.map((entry) =>
    entry.threadId === scheduler.id
      ? record("scheduler", { step: "2 of 5 parts merged", usd: 8.4 })
      : entry,
  ),
};

type FeedError = CoordinatorError | EnvironmentAuthorizationError;

export async function openScene(
  scene: Scene,
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly path?: string;
    readonly profiles?: ReadonlyArray<SidebarProfile>;
    readonly macbook?: ReadonlyArray<FakeThread>;
    /** The second login also reports the thread called `coordinator` as its coordinator. */
    readonly macbookHostsCoordinator?: boolean;
    readonly retainDriverFolds?: boolean;
    readonly openShelves?: ReadonlyArray<string>;
    readonly viewportWidth?: number;
    readonly holdCommand?: (command: OrchestrationV2Command) => boolean;
    readonly observeCommand?: (command: OrchestrationV2Command) => void;
    readonly settings?: Record<string, unknown>;
    readonly clientSettings?: Partial<ClientSettings>;
    readonly tile?: string;
  } = {},
) {
  await using stack = new AsyncDisposableStack();
  finishTestAfter(stack);
  stack.defer(() => {
    vi.useRealTimers();
  });
  vi.setSystemTime(NOW);
  localStorage.removeItem(ACTIVE_PROFILE_STORAGE_KEY);
  if (!options.retainDriverFolds) localStorage.removeItem(OPEN_DRIVER_FOLDS_KEY);
  localStorage.setItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY, String(options.width ?? 300));
  localStorage.setItem(OPEN_SHELVES_KEY, JSON.stringify(options.openShelves ?? []));
  stack.defer(() => {
    if (!options.retainDriverFolds) localStorage.removeItem(OPEN_DRIVER_FOLDS_KEY);
    localStorage.removeItem(THREAD_SIDEBAR_WIDTH_STORAGE_KEY);
    localStorage.removeItem(OPEN_SHELVES_KEY);
  });
  const drafts = useComposerDraftStore.getState();
  stack.defer(() => {
    useComposerDraftStore.setState(drafts, true);
  });
  const uiState = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(uiState));
  useUiStateStore.setState({ sidebarExcludedEnvironmentIds: [], sidebarProjectScopeKeys: [] });
  stack.defer(() => useThreadSelectionStore.getState().clearSelection());

  const subscribers = new Set<Queue.Queue<CoordinatorSnapshot, FeedError>>();
  let records = scene.records;
  let nextSubscription: (() => void) | undefined;
  const subscribeFeed = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const queue = yield* Queue.unbounded<CoordinatorSnapshot, FeedError>();
        subscribers.add(queue);
        if (nextSubscription === undefined) {
          yield* Queue.offer(queue, snapshot(records));
        } else {
          const started = nextSubscription;
          nextSubscription = undefined;
          started();
        }
        yield* Effect.addFinalizer(() => Effect.sync(() => subscribers.delete(queue)));
        return Stream.fromQueue(queue);
      }),
    );
  stack.use(answerRpc(WS_METHODS.coordinatorSubscribe, subscribeFeed));
  const install = (threads: ReadonlyArray<FakeThread>) =>
    installFakeEnvironment(threads, {
      acceptCommands: true,
      applyTagCommands: true,
      extraProjects: PROJECTS,
      settings: { sidebarProfiles: options.profiles ?? [PERSONAL, WORK], ...options.settings },
      holdCommand: (command) => {
        options.observeCommand?.(command);
        return options.holdCommand?.(command) ?? false;
      },
    });
  stack.use(install(scene.threads));
  stack.use(
    await addSecondEnvironment(options.macbook ?? [router], {
      environmentId: MACBOOK,
      label: "MacBook · biruk",
      ...(options.macbookHostsCoordinator
        ? { answers: { [WS_METHODS.coordinatorSubscribe]: subscribeFeed } }
        : {}),
    }),
  );
  await page.viewport(options.viewportWidth ?? 1400, options.height ?? 900);
  // Subscriptions outlive a test, and would still hold the last one's snapshot.
  appAtomRegistry.refresh(chiefSnapshotAtomFamily({ environmentId: ENVIRONMENT_ID, input: {} }));
  appAtomRegistry.refresh(
    questionInboxEnvironment.stateAtomFamily({ environmentId: ENVIRONMENT_ID, input: {} }),
  );
  refreshCoordinatorFeed(ENVIRONMENT_ID);
  if (options.macbookHostsCoordinator) refreshCoordinatorFeed(MACBOOK);
  const app = stack.use(
    await openApp(options.path ?? `/${ENVIRONMENT_ID}/spend`, () => {
      if (options.clientSettings) {
        __setClientSettingsForTests({ ...getClientSettings(), ...options.clientSettings });
      }
    }),
  );
  // With no workspace the pinned row stands in for the tile, and names its state in its own words.
  const shown = options.profiles?.length === 0 ? "runs" : (options.tile ?? "live");
  await vi.waitFor(() => expect(tile()?.dataset.coordinatorRow ?? "none").toBe(shown));
  return {
    disposal: stack.move(),
    holdRefresh: () => {
      const subscribed = Promise.withResolvers<void>();
      nextSubscription = subscribed.resolve;
      refreshCoordinatorFeed(ENVIRONMENT_ID);
      return subscribed.promise;
    },
    failFeed: (error: FeedError) => {
      for (const queue of subscribers) Queue.failCauseUnsafe(queue, Cause.fail(error));
    },
    path: () => app.router.state.location.pathname,
    quoted: () => assistantCitationFromLocation(app.router.state.location.href),
    /** Sends a new report and waits until the client holds it. */
    report: async (next: CoordinatorSnapshot) => {
      const feed = coordinatorSnapshotAtomFamily({ environmentId: ENVIRONMENT_ID, input: {} });
      for (const queue of subscribers) Queue.offerUnsafe(queue, next);
      await vi.waitFor(() => {
        const held = appAtomRegistry.get(feed);
        expect(held._tag === "Success" && held.value.generatedAt).toBe(next.generatedAt);
      });
    },
    publish: (next: Scene) => {
      records = next.records;
      install(next.threads);
      for (const queue of subscribers) Queue.offerUnsafe(queue, snapshot(records));
    },
  };
}

export const tile = () => document.querySelector<HTMLElement>("[data-coordinator-row]");
export const rowElements = () => [...document.querySelectorAll<HTMLElement>("[data-sidebar-row]")];
export const idOf = (row: Element | null) =>
  row instanceof HTMLElement ? row.dataset.sidebarRow?.replace(/^environment-\w+:/, "") : undefined;
export const listed = () => rowElements().map(idOf);
/** The pieces of text an element shows, without its project icon's letters and its hover action. */
export const words = (element: Element | null | undefined) => {
  if (!element) return null;
  const copy = element.cloneNode(true) as Element;
  for (const hidden of copy.querySelectorAll(".sr-only")) hidden.remove();
  const walker = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  while (walker.nextNode()) parts.push(walker.currentNode.textContent!.trim());
  return parts.filter((part) => !["", "Settle", "CP", "HO", "MB", "RE"].includes(part));
};
export const row = (id: string) => rowElements().find((element) => idOf(element) === id)!;
export const rowWords = (id: string) => words(row(id));
/** The kind of ask a row or tile marks with an icon, or null. */
export const askOn = (element: Element | null | undefined) =>
  element?.querySelector("[data-ask]")?.getAttribute("data-ask") ?? null;
export const expectRows = (ids: ReadonlyArray<string>) =>
  vi.waitFor(() => expect(listed()).toEqual(ids));
export const button = (name: string | RegExp) => page.getByRole("button", { name });
export const workspace = (name: string) =>
  page.getByRole("group", { name: "Workspace" }).getByRole("button", { name, exact: true });
export const pills = (element: Element | null) =>
  [...(element?.querySelectorAll("[data-live-pill]") ?? [])].map((pill) => pill.textContent);

export const QUIET = ["spend", "probe", "sort", "router"];
export const SHELVES = ["shelf:working", "shelf:snoozed", "shelf:settled"];

export const laptopCoordinator = chat("coordinator", "Laptop coordinator", PROJECT_ID, 4);

export const viewport = () =>
  row("coordinator").closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;

/** Settled with its pull request merged, which proves it finished. */
export const finished = (id: string, title: string, minutesAgo: number): FakeThread => ({
  ...settled(chat(id, title, "cc-plugins", minutesAgo), minutesAgo),
  pullRequests: [
    {
      ...underCi(scheduler, 14).pullRequests![0]!,
      watch: undefined,
      snapshot: {
        state: "merged",
        title,
        headBranch: id,
        baseBranch: "main",
        isDraft: false,
        updatedAt: iso(minutesAgo),
        syncedAt: iso(minutesAgo),
      },
    },
  ],
});

export function observeUnsettleCommands() {
  const received = new Map<string, () => void>();
  return {
    receive: (command: OrchestrationV2Command) => {
      if (command.type === "thread.unsettle") received.get(command.threadId)?.();
    },
    waitFor: (threadId: string) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      received.set(threadId, resolve);
      return promise;
    },
  };
}

export async function trackUnsettleCommands() {
  const { threadEnvironment } = await import("~/state/threads");
  const run = threadEnvironment.unsettle.run;
  const pending: Promise<void>[] = [];
  const spy = vi.spyOn(threadEnvironment.unsettle, "run").mockImplementation((...args) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    pending.push(promise);
    return run(...args).pipe(Effect.ensuring(Effect.sync(resolve)));
  });
  return {
    // An extra row can still be waiting on the outbox when the last expected command arrives.
    drain: () => Promise.all(pending),
    [Symbol.dispose]: () => spy.mockRestore(),
  };
}
