import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ChiefCard } from "@t3tools/contracts/chief";
import {
  type CoordinatorSnapshot,
  type CoordinatorThreadRecord,
  CoordinatorError,
} from "@t3tools/contracts/coordinator";
import type { QuestionInboxState } from "@t3tools/contracts/questionInbox";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  type ClientSettings,
  DEFAULT_CLIENT_SETTINGS,
  type SidebarProfile,
} from "@t3tools/contracts/settings";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { useComposerDraftStore } from "~/composerDraftStore";

import { assistantCitationFromLocation } from "~/lib/assistantCitationNavigation";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { useThreadSelectionStore } from "~/threadSelectionStore";
import { useUiStateStore } from "~/uiStateStore";
import {
  addSecondEnvironment,
  answerRpc,
  dispatchedCommands,
  dropConnection,
  ENVIRONMENT_ID,
  type FakeThread,
  installFakeDriver,
  installFakeEnvironment,
  PROJECT_ID,
  rejectPendingCommand,
  threadWithHistory,
} from "../../../../test/fakeEnvironment";
import { THREAD_SIDEBAR_WIDTH_STORAGE_KEY } from "../../threadSidebarWidth";
import { ACTIVE_PROFILE_STORAGE_KEY } from "./activeProfile";
import { OPEN_SHELVES_KEY } from "./openShelves";

await installFakeDriver();
// The route loads ChatView lazily; importing it here keeps its first load out of the timeout.
await import("~/components/ChatView");
const { coordinatorSnapshotAtomFamily } = await import("~/rpc/coordinator");
const { chiefSnapshotAtomFamily } = await import("~/rpc/chief");
const { questionInboxEnvironment } = await import("~/state/questionInbox");
const { finishTestAfter, openApp } = await import("../../../../test/openApp");
const { coordinatorRowsAtom, OPEN_DRIVER_FOLDS_KEY } = await import("./useWorkspaceArrangement");
const { environmentCatalog } = await import("~/connection/catalog");
const { __setClientSettingsForTests, getClientSettings } = await import("~/hooks/useSettings");
const { getThemeSnapshot, setAppearanceMode, setTheme } = await import("~/hooks/useTheme");
const { coordinatorThreadIdsAtom, refreshCoordinatorFeed } =
  await import("../../coordinator/useCoordinator");
const { appAtomRegistry } = await import("~/rpc/atomRegistry");

type Shell = NonNullable<FakeThread["shell"]>;

const NOW = new Date(2026, 11, 14, 12, 50).getTime();
const MINUTE = 60_000;
const HOUR = 60;
const DAY = 24 * HOUR;
const at = (minutesAgo: number) => DateTime.makeUnsafe(NOW - minutesAgo * MINUTE);
const iso = (minutesAgo: number) => new Date(NOW - minutesAgo * MINUTE).toISOString();

const MACBOOK = EnvironmentId.make("environment-macbook");
const COORDINATOR = ThreadId.make("coordinator");
const PROJECTS = ["cc-plugins", "rucode", "homelab", "reviewdesk"].map((title) => ({
  id: ProjectId.make(title),
  title,
}));

const PERSONAL: SidebarProfile = {
  id: "personal",
  name: "Personal",
  icon: "house",
  iconColor: "violet",
  theme: null,
  environmentIds: [ENVIRONMENT_ID, MACBOOK],
  coordinatorEnvironmentId: ENVIRONMENT_ID,
};
const WORK: SidebarProfile = {
  id: "work",
  name: "Work",
  icon: "briefcase",
  iconColor: "teal",
  theme: null,
  environmentIds: [EnvironmentId.make("environment-work")],
  coordinatorEnvironmentId: null,
};

/** A thread whose last message and answer were `minutesAgo`. */
const chat = (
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
const withShell = (thread: FakeThread, extra: Shell): FakeThread => ({
  ...thread,
  shell: { ...thread.shell, ...extra },
});
const driver = (...args: Parameters<typeof chat>) =>
  withShell(chat(...args), { overseenByThreadId: COORDINATOR });

/** Recorded questions, as an agent asks them: the thread waits for an ordinary message. */
const asks = (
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
const running = (thread: FakeThread) =>
  withShell(thread, {
    status: "running",
    activeRunId: RunId.make(`${thread.id}-run-0`),
    latestRunCompletedAt: null,
  });
const snoozed = (thread: FakeThread, until: Date) =>
  withShell(thread, { snoozedAt: at(30), snoozedUntil: DateTime.makeUnsafe(until) });
const settled = (thread: FakeThread, minutesAgo: number) =>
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

const fact = <Value,>(value: Value) => ({
  value,
  source: "rucode-events" as const,
  observedAt: iso(0),
  budgetSeconds: null,
});
const record = (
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
const forPerson = (label: string, minutesAgo: number) => ({
  waitingOn: { kind: "person" as const, label, since: iso(minutesAgo) },
});

const snapshot = (threads: ReadonlyArray<CoordinatorThreadRecord>): CoordinatorSnapshot => ({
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

interface Scene {
  readonly threads: ReadonlyArray<FakeThread>;
  readonly records: ReadonlyArray<CoordinatorThreadRecord>;
}

const coordinator = asks(chat("coordinator", "Coordinator", "cc-plugins", 2), [
  "Merge the 1.5.0 release?",
  25,
]);
const scheduler = underCi(driver("scheduler", "Build airspace scheduler", "cc-plugins", 72), 14);
const sync = driver("sync", "Sync with upstream", "rucode", 22);
const groups = driver("groups", "Build sidebar thread groups", "rucode", 38);
const plant = driver("plant", "Ship planted-bug check", "cc-plugins", 50);
const spendChat = chat("spend", "Spend and friction ideas", "cc-plugins", 3);
const probe = chat("probe", "Livecheck flaky probe notes", "cc-plugins", 3 * HOUR);
const sort = chat("sort", "Port sidebar sort from T3", "rucode", 5 * HOUR);
const router = chat("router", "Router speed check", PROJECT_ID, 2 * DAY);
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
const plantRecord = record("plant", {
  step: "Install pending · MacBook",
  usd: 12.8,
});
const groupsRecord = record("groups", { usd: 3.1 });
const syncRecord = record("sync", forPerson("Renumber our migrations?", 22));
const docsRecord = record("docs", {
  waitingOn: { kind: "background-work", label: "Waiting on GitHub review", since: iso(90) },
});

const BACK: Scene = {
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
const ANSWERED: Scene = {
  threads: BACK.threads.map((thread) => (thread.id === scheduler.id ? scheduler : thread)),
  records: BACK.records.map((entry) =>
    entry.threadId === scheduler.id
      ? record("scheduler", { step: "2 of 5 parts merged", usd: 8.4 })
      : entry,
  ),
};

type FeedError = CoordinatorError | EnvironmentAuthorizationError;

async function openScene(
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
    readonly holdCommand?: (command: { readonly type: string }) => boolean;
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
      ...(options.holdCommand ? { holdCommand: options.holdCommand } : {}),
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

const tile = () => document.querySelector<HTMLElement>("[data-coordinator-row]");
const rowElements = () => [...document.querySelectorAll<HTMLElement>("[data-sidebar-row]")];
const idOf = (row: Element | null) =>
  row instanceof HTMLElement ? row.dataset.sidebarRow?.replace(/^environment-\w+:/, "") : undefined;
const listed = () => rowElements().map(idOf);
/** The pieces of text an element shows, without its project icon's letters and its hover action. */
const words = (element: Element | null | undefined) => {
  if (!element) return null;
  const copy = element.cloneNode(true) as Element;
  for (const hidden of copy.querySelectorAll(".sr-only")) hidden.remove();
  const walker = document.createTreeWalker(copy, NodeFilter.SHOW_TEXT);
  const parts: string[] = [];
  while (walker.nextNode()) parts.push(walker.currentNode.textContent!.trim());
  return parts.filter((part) => !["", "Settle", "CP", "HO", "MB", "RE"].includes(part));
};
const row = (id: string) => rowElements().find((element) => idOf(element) === id)!;
const rowWords = (id: string) => words(row(id));
/** The kind of ask a row or tile marks with an icon, or null. */
const askOn = (element: Element | null | undefined) =>
  element?.querySelector("[data-ask]")?.getAttribute("data-ask") ?? null;
const expectRows = (ids: ReadonlyArray<string>) => vi.waitFor(() => expect(listed()).toEqual(ids));
const button = (name: string | RegExp) => page.getByRole("button", { name });
const workspace = (name: string) =>
  page.getByRole("group", { name: "Workspace" }).getByRole("button", { name, exact: true });
const pills = (element: Element | null) =>
  [...(element?.querySelectorAll("[data-live-pill]") ?? [])].map((pill) => pill.textContent);

const QUIET = ["spend", "probe", "sort", "router"];
const SHELVES = ["shelf:working", "shelf:snoozed", "shelf:settled"];

const WIDTHS = [
  { width: 300, compact: false },
  { width: 248, compact: true },
];

it.each(WIDTHS)("Back after 2 hours, at $width px", async ({ width }) => {
  const scene = await openScene(BACK, { width });
  await using _scene = scene.disposal;
  await expectRows(["coordinator", ...QUIET, ...SHELVES]);
  await expect.element(workspace("Personal, 3 waiting")).toBeVisible();
  await expect.element(workspace("Work")).toBeVisible();
  expect(words(tile())).toEqual(["Coordinator", "4 drivers"]);
  expect(askOn(tile())).toBe("question");
  expect(rowWords("probe")).toEqual([
    "cc-plugins",
    "3h",
    "Livecheck flaky probe notes",
    "Render scenarios",
  ]);
  expect(rowWords("router")).toEqual([
    "MacBook · biruk",
    "2d",
    "Router speed check",
    "MacBook · biruk",
  ]);
  expect(SHELVES.map(rowWords)).toEqual([
    ["In progress", "3"],
    ["Snoozed", "3"],
    ["Settled", "51"],
  ]);
});

it.each(WIDTHS)("Answered, at $width px", async ({ width, compact }) => {
  const scene = await openScene(BACK, { width });
  await using _scene = scene.disposal;
  await expect.element(workspace("Personal, 3 waiting")).toBeVisible();
  const composer = page.getByRole("textbox").element();
  (composer as HTMLElement).focus();
  const path = scene.path();

  scene.publish(ANSWERED);
  await expect.element(workspace("Personal, 2 waiting")).toBeVisible();
  await expectRows(["coordinator", ...QUIET, ...SHELVES]);
  const fold = button("4 drivers");
  await expect.element(fold).toHaveAttribute("aria-expanded", "false");
  expect(document.activeElement).toBe(composer);
  expect(scene.path()).toBe(path);

  await fold.click();
  await vi.waitFor(() =>
    expect(rowWords("scheduler")).toEqual([
      "Build airspace scheduler",
      "2 of 5 parts merged",
      compact ? "CI" : "CI · 14m",
    ]),
  );
});

it.each(WIDTHS)("Live, one gate pill where a gate and CI both run, at $width px", async (at) => {
  const scene = await openScene(
    {
      ...BACK,
      records: [
        record("scheduler", { ...forPerson("2 or 4 cores per job?", 72), gate: true }),
        syncRecord,
        groupsRecord,
        plantRecord,
      ],
    },
    { width: at.width },
  );
  await using _scene = scene.disposal;
  await button("4 drivers").click();
  await vi.waitFor(() => expect(pills(row("scheduler"))).toEqual(["Gate"]));
  expect(pills(tile())).toEqual([]);
});

it.each([...WIDTHS, { width: 390, compact: false }])(
  "Coordinator open, at $width px",
  async ({ width, compact }) => {
    const phone = width === 390;
    using theme = new DisposableStack();
    const before = getThemeSnapshot();
    theme.defer(() => {
      setTheme(before.theme);
      setAppearanceMode(before.appearanceMode);
    });
    setTheme(phone ? "grove" : "t3-chat");
    setAppearanceMode(compact ? "dark" : "light");

    const scene = await openScene(BACK, phone ? { viewportWidth: width, height: 844 } : { width });
    await using _scene = scene.disposal;
    if (phone) await button("Toggle main sidebar").click();
    const fold = button("4 drivers");
    await fold.click();
    await expect.element(fold).toHaveAttribute("aria-expanded", "true");
    await expectRows(["coordinator", "sync", "scheduler", "groups", "plant", ...QUIET, ...SHELVES]);
    // A driver shows the icon that the other rows of its repository show.
    const iconOf = (id: string) =>
      row(id).querySelector("[data-slot=project-monogram]")?.textContent;
    expect(iconOf("sync")).toBeDefined();
    expect(iconOf("groups")).toBe(iconOf("sync"));
    expect(iconOf("scheduler")).toBeDefined();
    expect(iconOf("plant")).toBe(iconOf("scheduler"));
    expect(rowWords("groups")).toEqual([
      "Build sidebar thread groups",
      "Draft · idle 38m",
      ...(compact ? [] : ["~$3.10"]),
    ]);
    expect(rowWords("plant")).toEqual([
      "Ship planted-bug check",
      "Install pending · MacBook",
      ...(compact ? [] : ["~$12.80"]),
    ]);
    if (phone) {
      await page.elementLocator(row("plant")).click();
      await vi.waitFor(() => expect(scene.path()).toBe(`/${ENVIRONMENT_ID}/plant`));
      await expect.element(button("Toggle main sidebar")).toHaveAttribute("aria-pressed", "false");
    }
  },
);

it.each(WIDTHS)("Edit workspace, at $width px", async ({ width }) => {
  const scene = await openScene(BACK, { width });
  await using _scene = scene.disposal;
  await page.getByRole("button", { name: /^Personal/, pressed: true }).click();
  const editor = page.getByRole("dialog", { name: "Edit workspace" });
  await expect.element(editor.getByRole("textbox", { name: "Name" })).toHaveValue("Personal");
  for (const label of ["Icon", "Icon colour"]) {
    await expect.element(editor.getByRole("group", { name: label, exact: true })).toBeVisible();
  }
  for (const label of ["Theme", "Coordinator runs on"]) {
    await expect.element(editor.getByRole("combobox", { name: label })).toBeVisible();
  }
  await expect.element(editor.getByRole("button", { name: "Add machine" })).toBeVisible();
  await expectRows(["coordinator", ...QUIET, ...SHELVES]);
});

// Measured against each part, since an item clips whatever does not fit in it.
it.each([256, 240].flatMap((width) => [4, 5, 8].map((total) => ({ width, total }))))(
  "keeps the open workspace's icon whole, with no count, among $total at $width px",
  async ({ width, total }) => {
    const others = Array.from({ length: total - 2 }, (_, index) => ({
      ...WORK,
      id: `other-${index}`,
      name: `Other ${index}`,
    }));
    const scene = await openScene(BACK, { width, profiles: [PERSONAL, WORK, ...others] });
    await using _scene = scene.disposal;
    await expect.element(workspace("Personal, 3 waiting")).toBeVisible();
    const item = workspace("Personal, 3 waiting").element();
    const box = item.getBoundingClientRect();
    expect(item.querySelector("[data-slot=workspace-slot]")!.textContent).toBe("");
    const icon = item.querySelector("svg")!.getBoundingClientRect();
    expect(icon.width).toBeGreaterThan(0);
    expect(icon.left).toBeGreaterThanOrEqual(box.left - 0.5);
    expect(icon.right).toBeLessThanOrEqual(box.right + 0.5);
    const group = page.getByRole("group", { name: "Workspace" }).element().getBoundingClientRect();
    expect(box.right).toBeLessThanOrEqual(group.right + 0.5);
    expect(group.right).toBeLessThanOrEqual(width);
  },
);

const shepherd = driver("shepherd", "Shepherd review desk notifier", "reviewdesk", 47);
const WORK_SCENE: Scene = {
  threads: [
    chat("coordinator", "Coordinator", "reviewdesk", 47),
    shepherd,
    chat("copy", "Notifier copy review", "reviewdesk", 60),
    snoozed(
      chat("wdocs", "Review desk notifier docs", "reviewdesk", 90),
      new Date(2026, 11, 15, 9, 0),
    ),
    ...Array.from({ length: 12 }, (_, index) =>
      settled(
        chat(`old-${index}`, `Old thread ${index}`, "reviewdesk", (3 + index) * DAY),
        (3 + index) * DAY,
      ),
    ),
  ],
  records: [
    record("shepherd", { step: "2 approvals left", usd: 5.7, gate: true }),
    record("wdocs", {
      waitingOn: { kind: "background-work", label: "Waiting on GitLab review", since: iso(90) },
    }),
  ],
};

it.each<[string, ReadonlyArray<SidebarProfile>, boolean]>([
  ["no workspace is set up", [], false],
  ["workspaces are set up", [PERSONAL, WORK], true],
])(
  "tells the sidebar only what its rows show of a report when %s",
  async (_name, profiles, told) => {
    const scene = await openScene(BACK, { profiles });
    await using _scene = scene.disposal;
    const changed = vi.fn();
    using watch = new DisposableStack();
    watch.defer(appAtomRegistry.subscribe(coordinatorRowsAtom, changed));

    await scene.report({
      ...snapshot(
        BACK.records.map((entry) => ({ ...entry, title: "Renamed", lastHeardAt: iso(-1) })),
      ),
      generatedAt: iso(-1),
    });
    expect(changed).not.toHaveBeenCalled();

    await scene.report({
      ...snapshot(
        BACK.records.map((entry) =>
          entry.threadId === plant.id ? record("plant", forPerson("Keep the check?", 1)) : entry,
        ),
      ),
      generatedAt: iso(-2),
    });
    expect(changed).toHaveBeenCalledTimes(told ? 1 : 0);
  },
);

it("keeps a chosen coordinator, its question and its drivers on a login listed first elsewhere", async () => {
  const scene = await openScene(
    {
      threads: [coordinator, asks(sync, ["Renumber our migrations?", 22]), spendChat],
      records: [record("coordinator", { gate: true }), syncRecord],
    },
    {
      path: `/${ENVIRONMENT_ID}/coordinator`,
      profiles: [
        { ...PERSONAL, coordinatorEnvironmentId: null },
        { ...WORK, environmentIds: [ENVIRONMENT_ID], coordinatorEnvironmentId: ENVIRONMENT_ID },
      ],
    },
  );
  await using _scene = scene.disposal;
  await expect.element(workspace("Work, 2 waiting")).toHaveAttribute("aria-pressed", "true");
  await button("1 driver").click();
  await expectRows(["coordinator", "sync"]);
  expect(askOn(tile())).toBe("question");
});

const laptopCoordinator = chat("coordinator", "Laptop coordinator", PROJECT_ID, 4);
const askingLaptopCoordinator = asks(laptopCoordinator, ["Restart the laptop?", 40]);
const stayingRows = () => rowElements().filter((element) => !element.closest("[inert]"));
const expectRowKeys = (keys: ReadonlyArray<string>) =>
  vi.waitFor(() =>
    expect(stayingRows().map((element) => element.dataset.sidebarRow)).toEqual(keys),
  );
/** Until a login names its coordinator, that thread is listed like any other. */
const coordinatorsNamed = () =>
  vi.waitFor(() => expect(appAtomRegistry.get(coordinatorThreadIdsAtom).size).toBe(2));

it.each([
  {
    state: "a failed feed",
    error: new CoordinatorError({ reason: "store_failed", detail: "The store failed." }),
  },
  {
    state: "lost permission",
    error: new EnvironmentAuthorizationError({
      message: "Needs the read scope.",
      requiredScope: "orchestration:read",
    }),
  },
])("lists and counts asking coordinators nobody chose, also on $state", async ({ error }) => {
  const scene = await openScene(
    { threads: [coordinator, spendChat], records: [] },
    {
      profiles: [{ ...PERSONAL, coordinatorEnvironmentId: null }, WORK],
      macbook: [askingLaptopCoordinator],
      macbookHostsCoordinator: true,
      tile: "none",
    },
  );
  await using _scene = scene.disposal;
  const rows = [
    `${MACBOOK}:coordinator`,
    `${ENVIRONMENT_ID}:coordinator`,
    `${ENVIRONMENT_ID}:spend`,
  ];
  await coordinatorsNamed();
  await expectRowKeys(rows);
  await expect.element(workspace("Personal, 2 waiting")).toBeVisible();

  scene.failFeed(error);
  await vi.waitFor(() =>
    expect(appAtomRegistry.get(coordinatorRowsAtom).readableLogins.size).toBe(0),
  );
  await expectRowKeys(rows);
  await expect.element(workspace("Personal, 2 waiting")).toBeVisible();
});

it.each([
  {
    state: "asks",
    laptop: askingLaptopCoordinator,
    rows: ["coordinator", `${MACBOOK}:coordinator`, `${ENVIRONMENT_ID}:spend`],
    count: "Personal, 2 waiting",
  },
  {
    state: "needs nothing",
    laptop: laptopCoordinator,
    rows: ["coordinator", `${ENVIRONMENT_ID}:spend`],
    count: "Personal, 1 waiting",
  },
])(
  "keeps one row for each coordinator when a second one $state",
  async ({ laptop, rows, count }) => {
    const scene = await openScene(
      { threads: [coordinator, spendChat], records: [record("coordinator", { gate: true })] },
      { macbook: [laptop], macbookHostsCoordinator: true },
    );
    await using _scene = scene.disposal;
    await coordinatorsNamed();
    await expectRowKeys(rows);
    await expect.element(workspace(count)).toBeVisible();
    expect(askOn(tile())).toBe("question");
  },
);

it.each(WIDTHS)("Work, its contact lost, at $width px", async ({ width }) => {
  const failedDriver = driver("older", "Fix the notifier build", "reviewdesk", 72);
  const failedRecord = { ...record("older", {}), health: "failed" } as const;
  const work = {
    threads: [...WORK_SCENE.threads, failedDriver],
    records: [...WORK_SCENE.records, failedRecord],
  };
  const scene = await openScene(work, {
    width,
    path: `/${ENVIRONMENT_ID}/copy`,
    openShelves: ["snoozed"],
    profiles: [
      { ...WORK, environmentIds: [ENVIRONMENT_ID], coordinatorEnvironmentId: ENVIRONMENT_ID },
      { ...PERSONAL, environmentIds: [MACBOOK], coordinatorEnvironmentId: null },
    ],
  });
  await using _scene = scene.disposal;
  const rows = ["coordinator", "copy", "wdocs", "shelf:snoozed", "shelf:settled"];
  await expectRows(rows);
  await button("2 drivers").click();
  const expanded = ["coordinator", "older", "shepherd", ...rows.slice(1)];
  await expectRows(expanded);
  expect(rowWords("older")).toContain("Run failed");
  expect(pills(row("shepherd"))).toEqual(["Gate"]);
  // 12:03 in the viewer's time zone.
  vi.setSystemTime(NOW - 47 * MINUTE);
  using connection = await dropConnection();
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(async () => {
    connection.restore();
    await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, ENVIRONMENT_ID);
  });
  const time = formatDayAwareTimestamp(
    iso(47),
    DEFAULT_CLIENT_SETTINGS.timestampFormat,
    NOW - 47 * MINUTE,
  );
  await expect.element(workspace(`Work, last heard ${time}`)).toBeVisible();
  await vi.waitFor(() => expect(tile()!.dataset.coordinatorRow).toBe("lost"));
  await expectRows(expanded);
  expect(words(tile())?.slice(0, 2)).toEqual(["Coordinator", "2 drivers"]);
  expect(rowWords("older")).not.toContain("Run failed");
  for (const id of ["older", "shepherd"]) expect(pills(row(id))).toEqual([]);
  expect(rowWords("copy")).toContain("Notifier copy review");
  const copyRow = () => page.elementLocator(row("copy"));
  await vi.waitFor(() => expect(rowWords("copy")).toContain(time));
  await expect.element(copyRow()).toHaveAccessibleDescription(`as of ${time}`);
  expect(document.querySelector("[data-snooze-blocker]")?.textContent).toBe(
    "Waiting on GitLab review",
  );
  expect(rowWords("shelf:settled")).toEqual(["Settled", "12"]);

  connection.restore();
  await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, ENVIRONMENT_ID);
  await vi.waitFor(() => expect(tile()!.dataset.coordinatorRow).toBe("live"));
  await expect.element(workspace("Work")).toBeVisible();
  await vi.waitFor(() => expect(rowWords("copy")).not.toContain(time));
  await expect.element(copyRow()).not.toHaveAccessibleDescription(`as of ${time}`);
  scene.publish({
    threads: work.threads.map((thread) =>
      thread.id === shepherd.id ? asks(shepherd, ["Post it to the channel?", 1]) : thread,
    ),
    records: [failedRecord, record("shepherd", forPerson("Post it to the channel?", 1))],
  });
  await expect.element(workspace("Work")).toBeVisible();
  await vi.waitFor(() => expect(askOn(row("shepherd"))).toBe("question"));
  await expectRows(expanded);
});

const filler = Array.from({ length: 20 }, (_, index) =>
  chat(`filler-${index}`, `Filler ${index}`, "homelab", (3 + index) * DAY),
);
const viewport = () =>
  row("coordinator").closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
const topOf = (id: string) => row(id).getBoundingClientRect().top;

it("workspaces keep their switcher, coordinator, waiting rows and docked shelves", async () => {
  const scene = await openScene({ ...BACK, threads: [...BACK.threads, ...filler] });
  await using _scene = scene.disposal;
  await expectRows(["coordinator", ...QUIET, ...filler.map(({ id }) => id), ...SHELVES]);
  const held = ["coordinator", ...SHELVES];
  const tops = held.map(topOf);
  viewport().scrollTop = 700;
  await vi.waitFor(() => expect(viewport().scrollTop).toBe(700));
  expect(held.map(topOf)).toEqual(tops);
  for (const id of held) await expect.element(row(id)).toBeInViewport();
  await expect.element(row("spend")).not.toBeInViewport();
  // The list ends where the first shelf starts, so no row runs behind the shelves.
  expect(viewport().getBoundingClientRect().bottom).toBeLessThanOrEqual(topOf("shelf:working"));
  await expect.element(workspace("Personal, 3 waiting")).toBeInViewport();

  // Going back up, no row the keyboard reaches stops behind the pinned tile.
  row("filler-6").focus();
  const tileBottom = tile()!.getBoundingClientRect().bottom;
  for (const id of ["filler-5", "filler-4", "filler-3", "filler-2", "filler-1", "filler-0"]) {
    await userEvent.keyboard("{ArrowUp}");
    expect(idOf(document.activeElement)).toBe(id);
    expect(topOf(id)).toBeGreaterThanOrEqual(tileBottom);
  }
});

it("counts exactly the rows that ask, with everything folded", async () => {
  const approval = withShell(chat("deploy", "Deploy homelab", "homelab", 5), {
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("deploy-approval"),
      kind: "command",
      createdAt: at(5),
    },
  });
  const failed = withShell(chat("broken", "Broken nightly", "homelab", 9), {
    status: "failed",
    lastVisitedAt: at(20),
  });
  const scene = await openScene(
    { ...BACK, threads: [...BACK.threads, approval, failed] },
    { macbook: [asks(router, ["Which channel?", 40])] },
  );
  await using _scene = scene.disposal;
  // The coordinator, the three ordinary chats and two folded drivers ask.
  await vi.waitFor(() =>
    expect(listed().slice(0, 5)).toEqual(["coordinator", "router", "broken", "deploy", "spend"]),
  );
  await expect.element(workspace("Personal, 6 waiting")).toBeVisible();
});

it("shows a running coordinator with no drivers or question on one line", async () => {
  const scene = await openScene(
    {
      threads: [running(chat("coordinator", "Coordinator", "rucode", 2)), spendChat],
      records: [
        {
          ...record("coordinator", {}),
          status: fact({ threadStatus: "running", update: null, needs: "nothing" as const }),
        },
      ],
    },
    { macbook: [] },
  );
  await using _scene = scene.disposal;
  await expectRows(["coordinator", "spend"]);
  expect(words(tile())).toEqual(["Coordinator"]);
  expect(tile()?.querySelector("button")).toBeNull();
});

it.each(["arrives", "fails"] as const)(
  "keeps driver order while a refresh is pending, then %s",
  async (result) => {
    const unknown = { ...record("plant", {}), status: fact(null), run: fact(null) };
    const failed = { ...record("groups", {}), health: "failed" } as const;
    const scene = await openScene(
      {
        threads: [
          coordinator,
          groups,
          sync,
          {
            ...withShell(plant, { latestRunId: null, latestRunCompletedAt: null }),
            runs: [],
            items: [],
          },
          spendChat,
        ],
        records: [unknown, failed],
      },
      { macbook: [] },
    );
    await using _scene = scene.disposal;
    await button("3 drivers").click();
    const expanded = ["coordinator", "groups", "sync", "plant", "spend"];
    await expectRows(expanded);
    expect(rowWords("plant")).toEqual(["Ship planted-bug check"]);
    expect(pills(row("plant"))).toEqual([]);

    await scene.holdRefresh();
    await expectRows(expanded);
    if (result === "arrives") {
      const nextFailure = { ...record("sync", {}), health: "failed" } as const;
      await scene.report({ ...snapshot([unknown, nextFailure]), generatedAt: iso(-1) });
      await vi.waitFor(() => expect(rowWords("sync")).toContain("Run failed"));
      await button("3 drivers").click();
      await expectRows(["coordinator", "spend"]);
      await button("3 drivers").click();
      await expectRows(["coordinator", "sync", "groups", "plant", "spend"]);
    } else {
      scene.failFeed(new CoordinatorError({ reason: "store_failed", detail: "The store failed." }));
      await expect.element(button("3 drivers")).not.toBeInTheDocument();
    }
  },
);

it("keeps the open fold per workspace across an app restart", async () => {
  const quiet = [
    {
      ...driver("latest", "Round 4 — Fix scans", "rucode", 1, {
        latestRunId: null,
        latestRunCompletedAt: null,
      }),
      runs: [],
      items: [],
    },
    driver("waiting", "Waiting driver", "rucode", 10),
    withShell(driver("failed-driver", "Failed driver", "rucode", 20), { status: "failed" }),
  ];
  const scene = {
    threads: [
      chat("coordinator", "Coordinator", "rucode", 2),
      ...quiet,
      asks(chat("waiting-chat", "Waiting chat", "rucode", 4), ["Merge this?", 4]),
      spendChat,
    ],
    records: [record("waiting", forPerson("Review the build?", 10))],
  };
  const options = {
    retainDriverFolds: true,
    profiles: [
      { ...PERSONAL, environmentIds: [ENVIRONMENT_ID] },
      { ...WORK, environmentIds: [MACBOOK], coordinatorEnvironmentId: MACBOOK },
    ],
    macbook: [laptopCoordinator, driver("laptop-driver", "Laptop driver", "rucode", 8), router],
    macbookHostsCoordinator: true,
  };
  const folded = ["coordinator", "waiting-chat", "spend"];
  const expanded = ["coordinator", "failed-driver", "waiting", "latest", ...folded.slice(1)];
  {
    const first = await openScene(scene, options);
    await using _first = first.disposal;
    await expectRows(folded);
    await button("3 drivers").click();
    await expectRows(expanded);
    expect(rowWords("latest")).toEqual(["Fix scans"]);
    expect(pills(row("latest"))).toEqual([]);
    expect(localStorage.getItem(OPEN_DRIVER_FOLDS_KEY)).toBe(JSON.stringify([PERSONAL.id]));
  }
  const restarted = await openScene(scene, options);
  await using _restarted = restarted.disposal;
  await expectRows(expanded);
  await expect.element(button("3 drivers")).toHaveAttribute("aria-expanded", "true");

  await workspace("Work").click();
  await expect.element(button("1 driver")).toHaveAttribute("aria-expanded", "false");
  await expectRows(["coordinator", "router"]);
  await workspace("Personal, 1 waiting").click();
  await expectRows(expanded);

  await button("3 drivers").click();
  await expectRows(folded);
  expect(localStorage.getItem(OPEN_DRIVER_FOLDS_KEY)).toBe("[]");
});

const withChiefQuestions = (...held: ReadonlyArray<readonly [thread: string, key: string]>) =>
  held.map(([thread, key]) => ({ threadId: ThreadId.make(thread), key }));
const EVERY_QUESTION = withChiefQuestions(
  ["coordinator", "q0"],
  ["scheduler", "q0"],
  ["scheduler", "q1"],
  ["sync", "q0"],
);
const plantApproval = withShell(plant, {
  pendingRuntimeRequest: {
    id: RuntimeRequestId.make("plant-approval"),
    kind: "command",
    createdAt: at(5),
  },
});

it.each([
  {
    state: "holding every question",
    on: true,
    withChief: EVERY_QUESTION,
    approval: false,
    name: "Personal",
    tileAsks: false,
  },
  {
    state: "holding only the coordinator's",
    on: true,
    withChief: withChiefQuestions(["coordinator", "q0"]),
    approval: false,
    name: "Personal, 2 waiting",
    tileAsks: false,
  },
  {
    state: "holding every question but not a driver's approval",
    on: true,
    withChief: EVERY_QUESTION,
    approval: true,
    name: "Personal, 1 waiting",
    tileAsks: false,
  },
  {
    state: "holding nothing",
    on: true,
    withChief: [],
    approval: false,
    name: "Personal, 3 waiting",
    tileAsks: true,
  },
  {
    state: "switched off",
    on: false,
    withChief: EVERY_QUESTION,
    approval: false,
    name: "Personal, 3 waiting",
    tileAsks: true,
  },
])("hides only the questions Chief holds: $state", async (expected) => {
  using _chief = answerRpc(WS_METHODS.chiefSubscribe, () =>
    Stream.concat(
      Stream.make({
        chiefThreadId: ThreadId.make("chief"),
        profile: {
          on: expected.on,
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
      }),
      Stream.never,
    ),
  );
  using _inbox = answerRpc(WS_METHODS.questionInboxSubscribe, () =>
    Stream.concat(
      Stream.make({
        status: "ok",
        asOf: iso(0),
        chiefThreadId: ThreadId.make("chief"),
        questions: [],
        questionTotal: 0,
        parked: [],
        notCounted: { coordinator: 0, agents: 0 },
        ready: [],
        olderTotal: 0,
        lastRefusal: null,
        withChief: expected.withChief,
      } satisfies QuestionInboxState),
      Stream.never,
    ),
  );
  const threads = expected.approval
    ? BACK.threads.map((thread) => (thread.id === plant.id ? plantApproval : thread))
    : BACK.threads;
  const scene = await openScene(
    { ...BACK, threads },
    { settings: { chiefThreadId: ThreadId.make("chief") } },
  );
  await using _scene = scene.disposal;
  await expect
    .poll(() => page.getByRole("button", { name: /^Chief/ }).element().textContent)
    .toBe(expected.on ? "Chief" : "ChiefSwitched off");
  await expect.element(workspace(expected.name)).toBeVisible();
  await expect.poll(() => askOn(tile()) !== null).toBe(expected.tileAsks);
  await expect
    .element(page.getByRole("link", { name: /^(Needs you|Ready to try)/ }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: "More", exact: true }).click();
  await expect
    .element(page.getByRole("menuitem", { name: "Needs you", exact: true }))
    .toBeVisible();
});

it.each([
  { state: "on", on: true },
  { state: "switched off", on: false },
])("opens Chief's menu from its own row, $state", async ({ on }) => {
  const writes: unknown[] = [];
  using _write = answerRpc(WS_METHODS.serverUpdateSettings, (input: never) => {
    writes.push(input);
    // Only what was sent matters; an unanswered write would hold up the next case's.
    return Effect.die("not answered");
  });
  using _chief = answerRpc(WS_METHODS.chiefSubscribe, () =>
    Stream.concat(
      Stream.make({
        chiefThreadId: ThreadId.make("chief"),
        profile: {
          on,
          createdAt: "2026-12-01T00:00:00.000Z",
          maySettings: true,
          notify: "questions",
        },
        cards: [
          {
            id: "card-1",
            kind: "question",
            workspaceId: null,
            from: "Compare four models",
            short: "Raise the limit?",
            text: "Raise the limit?",
            why: "The limit is off.",
            options: [{ key: "yes", label: "Yes", means: [] }],
            otherwise: null,
            askAgainAt: "2099-01-01T00:00:00.000Z",
            irreversible: false,
            refs: [],
            askedAt: "2026-12-01T00:00:00.000Z",
            status: "open",
            laterUntil: null,
            answer: null,
            always: null,
            draft: null,
          } satisfies ChiefCard,
        ],
        comingUp: [],
        done: [],
        finished: [],
        handedOn: [],
        memories: [],
      }),
      Stream.never,
    ),
  );
  const scene = await openScene(
    { ...BACK, threads: [...BACK.threads, chat("chief", "Chief", "rucode", 5)] },
    { settings: { chiefThreadId: ThreadId.make("chief") } },
  );
  await using _scene = scene.disposal;
  // Chief's chat is listed again while it is off, so the name has to tell the row from the chat.
  const chiefRow = button(on ? /^Chief 1 question/ : /^Chief Switched off/);
  await chiefRow.click({ button: "right" });
  const switchOff = page.getByRole("menuitem", { name: "Switch off Chief" });
  const useAnother = page.getByRole("menuitem", { name: "Use another chat" });
  await expect.element(useAnother).toBeVisible();
  if (on) await expect.element(switchOff).toBeVisible();
  // The chat's own actions, such as archiving or deleting it, would break Chief from here.
  expect(
    page
      .getByRole("menuitem")
      .elements()
      .map((entry) => entry.textContent),
  ).toEqual(
    on ? ["Use another chat", "Switch off Chief", "Copy link"] : ["Use another chat", "Copy link"],
  );
  await useAnother.click();

  const chooser = page.getByRole("dialog", { name: "Use another chat" });
  await expect.element(chooser).toBeVisible();
  // Chief keeps its chat until another one is chosen.
  expect(writes).toEqual([]);
  // Which chooser is open outlives the sidebar, so the next case would find it still up.
  await userEvent.keyboard("{Escape}");
  await expect.element(chooser).not.toBeInTheDocument();
});

it("moves with the arrow keys through the tile, the rows and the shelves as drawn", async () => {
  const scene = await openScene(BACK, { openShelves: ["snoozed"] });
  await using _scene = scene.disposal;
  await button("4 drivers").click();
  const order = [
    "coordinator",
    "sync",
    "scheduler",
    "groups",
    "plant",
    ...QUIET,
    "shelf:working",
    "docs",
    "plan",
    "dns",
    "shelf:snoozed",
    "shelf:settled",
  ];
  await expectRows(order);
  const walk = async (key: string) => {
    const visited = [idOf(document.activeElement)];
    for (let step = 1; step < order.length; step += 1) {
      await userEvent.keyboard(key);
      visited.push(idOf(document.activeElement));
    }
    return visited;
  };
  row("coordinator").focus();
  expect(await walk("{ArrowDown}")).toEqual(order);
  expect(await walk("{ArrowUp}")).toEqual([...order].reverse());
  await userEvent.keyboard("{End}");
  expect(idOf(document.activeElement)).toBe("shelf:settled");
  await userEvent.keyboard("{Home}");
  expect(idOf(document.activeElement)).toBe("coordinator");
});

/** Settled with its pull request merged, which proves it finished. */
const finished = (id: string, title: string, minutesAgo: number): FakeThread => ({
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

it("says when a snoozed thread wakes, what it waits on, and what was proven finished today", async () => {
  const merged = finished("allow", "Livecheck allow-list", 60);
  const aside = settled(chat("aside", "Try a new font", "rucode", 70), 70);
  const scene = await openScene(
    {
      ...BACK,
      threads: [...BACK.threads.filter(({ id }) => id !== merged.id), merged, aside],
    },
    { openShelves: ["snoozed", "settled"], height: 1400 },
  );
  await using _scene = scene.disposal;
  await vi.waitFor(() => expect(rowWords("docs")).toEqual(["Livecheck docs pass", "6h"]));
  expect(rowWords("plan")).toEqual(["Plan airspace scheduler", "21h"]);
  expect(
    [...document.querySelectorAll("[data-snooze-blocker]")].map((blocker) => blocker.textContent),
  ).toEqual(["Waiting on GitHub review"]);

  const settledList = row("allow").closest("ul")!;
  expect(
    [...settledList.children]
      .slice(0, 6)
      .map((item) => idOf(item.querySelector("[data-sidebar-row]")) ?? item.textContent),
  ).toEqual(["Today", "allow", "Put away today", "aside", "Earlier", "release"]);
  expect(rowWords("settled:more")).toEqual(["Show 25 more"]);
  await userEvent.click(row("settled:more"));
  await vi.waitFor(() => expect(rowWords("settled:more")).toEqual(["Show 17 more"]));
});

it("selects a range of settled rows in the order their groups draw them", async () => {
  const scene = await openScene(
    {
      ...BACK,
      threads: [
        ...BACK.threads.filter(({ id }) => id !== "allow"),
        finished("allow", "Livecheck allow-list", 60),
        // Settled between the two finished ones, but drawn in the group after them.
        settled(chat("aside", "Try a new font", "rucode", 70), 70),
        finished("retry", "Retry flaky upload", 80),
      ],
    },
    { openShelves: ["settled"], height: 1400 },
  );
  await using _scene = scene.disposal;
  await vi.waitFor(() =>
    expect(
      listed()
        .slice(listed().indexOf("shelf:snoozed") + 1, -1)
        .slice(0, 3),
    ).toEqual(["allow", "retry", "aside"]),
  );
  await userEvent.click(row("allow"), { modifiers: ["ControlOrMeta"] });
  await userEvent.click(row("retry"), { modifiers: ["Shift"] });

  // The open chat joins a selection that starts beside it.
  expect(selected()).toEqual(["allow", "retry", "spend"]);
});

const selected = () =>
  [...useThreadSelectionStore.getState().selectedThreadKeys]
    .map((key) => key.replace(/^environment-\w+:/, ""))
    .sort();

/** Presses a row's hover action and drags to `y` before letting go, as a sweep over rows does. */
function sweep(id: string, action: string, y: number) {
  const button = row(id).querySelector<HTMLElement>(`button[aria-label="${action}"]`)!;
  const start = button.getBoundingClientRect();
  const x = start.x + start.width / 2;
  const pointer = (type: string, toY: number, buttons: number) =>
    new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      isPrimary: true,
      pointerId: 1,
      button: 0,
      buttons,
      clientX: x,
      clientY: toY,
    });
  button.dispatchEvent(pointer("pointerdown", start.y + start.height / 2, 1));
  document.dispatchEvent(pointer("pointermove", y, 1));
  return {
    release: () => {
      document.dispatchEvent(pointer("pointerup", y, 0));
      // A scripted release makes no click, so the sensor would swallow the next test's first one.
      document.dispatchEvent(pointer("pointerdown", y, 1));
    },
  };
}

const middleOf = (id: string) => {
  const bounds = row(id).getBoundingClientRect();
  return bounds.top + bounds.height / 2;
};
const sentTo = (type: string) =>
  dispatchedCommands()
    .flatMap((command) =>
      command.type === type && "threadId" in command ? [command.threadId as string] : [],
    )
    .sort();

it.each([
  {
    shelf: "settled",
    action: "Un-settle thread",
    command: "thread.unsettle",
    from: "release",
    to: "hook",
    swept: ["hook", "release"],
  },
  {
    shelf: "snoozed",
    action: "Wake thread now",
    command: "thread.unsnooze",
    from: "plan",
    to: "dns",
    swept: ["dns", "plan"],
  },
])("sweeps only the rows dragged over in the docked $shelf shelf", async (at) => {
  const scene = await openScene(BACK, { openShelves: [at.shelf], height: 1400 });
  await using _scene = scene.disposal;
  await vi.waitFor(() => expect(viewport().contains(row(at.to))).toBe(false));

  const press = sweep(at.from, at.action, middleOf(at.to));
  // The rows under a sweep, docked ones included, take no hover.
  await vi.waitFor(() => expect(getComputedStyle(row(at.to)).pointerEvents).toBe("none"));
  press.release();

  // Each command waits on its own device storage write, and the pressed row's leaves first.
  await vi.waitFor(() => expect(sentTo(at.command)).toContain(at.from));
  await vi.waitFor(() => expect(sentTo(at.command)).toEqual(at.swept));
});

it("stops a sweep at the last row a docked shelf shows", async () => {
  const scene = await openScene(BACK, { openShelves: ["settled"] });
  await using _scene = scene.disposal;
  await vi.waitFor(() => expect(viewport().contains(row("release"))).toBe(false));
  const shelf = row("release").closest("ul")!;
  const { bottom } = shelf.getBoundingClientRect();
  const threads = [...shelf.querySelectorAll<HTMLElement>("li[data-thread-item]")];
  const inView = threads.filter((item) => item.getBoundingClientRect().top < bottom);
  expect(inView.length).toBeLessThan(threads.length);
  // Every shown row from the pressed one down, and none that only scrolling would reach.
  const inSendOrder = inView
    .slice(inView.findIndex((item) => item.contains(row("release"))))
    .map((item) => item.dataset.threadItem!.replace(/^environment-\w+:/, ""));
  const expected = inSendOrder.toSorted();

  sweep("release", "Un-settle thread", bottom + 2000).release();

  // Each command waits on its own device storage write, so wait for each in the order they leave.
  for (const id of inSendOrder) {
    await vi.waitFor(() => expect(sentTo("thread.unsettle")).toContain(id));
  }
  await vi.waitFor(() => expect(sentTo("thread.unsettle")).toEqual(expected));
});

it("draws the shelves after the quiet rows where a short window cannot dock them", async () => {
  const scene = await openScene(BACK, { height: 420 });
  await using _scene = scene.disposal;
  await expectRows(["coordinator", ...QUIET, ...SHELVES]);
  await vi.waitFor(() => expect(viewport().contains(row("shelf:settled"))).toBe(true));
  await expect.element(row("shelf:settled")).not.toBeInViewport();
  row("coordinator").focus();
  await userEvent.keyboard("{End}");
  expect(idOf(document.activeElement)).toBe("shelf:settled");
  await expect.element(row("shelf:settled")).toBeInViewport();

  await page.viewport(1400, 900);
  await vi.waitFor(() => expect(viewport().contains(row("shelf:settled"))).toBe(false));
});

it("leaves the quiet rows and the scroll position alone when background work arrives", async () => {
  const threads = [...BACK.threads, ...filler];
  const scene = await openScene({ ...BACK, threads });
  await using _scene = scene.disposal;
  await vi.waitFor(() => expect(listed()).toContain("filler-19"));
  const before = listed();
  viewport().scrollTop = 700;
  await vi.waitFor(() => expect(viewport().scrollTop).toBe(700));
  await vi.waitFor(() => expect(row("filler-8").closest("li")!.getAnimations()).toEqual([]));
  const top = topOf("filler-8");

  // The agent, not the person, was last heard from, in the oldest thread of the list.
  const busy = chat("filler-19", "Filler 19, answered", "homelab", 22 * DAY, {
    updatedAt: at(0),
    latestRunStartedAt: at(1),
    latestRunCompletedAt: at(0),
  });
  scene.publish({
    ...BACK,
    threads: threads.map((thread) => (thread.id === busy.id ? busy : thread)),
  });
  await vi.waitFor(() => expect(rowWords("filler-19")).toContain("Filler 19, answered"));
  expect(listed()).toEqual(before);
  expect(viewport().scrollTop).toBe(700);
  expect(topOf("filler-8")).toBe(top);
});

it.each([
  { motion: "the row motion", reduced: false },
  { motion: "no motion while it is reduced", reduced: true },
])("moves an answered chat down with $motion, focus included", async ({ reduced }) => {
  await using stack = new AsyncDisposableStack();
  if (reduced) {
    stack.defer(async () => {
      await cdp().send("Emulation.setEmulatedMedia", { features: [] });
    });
    await cdp().send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
  }
  const question = asks(probe, ["Keep the old probe?", 4]);
  const scene = await openScene({
    ...BACK,
    threads: BACK.threads.map((thread) => (thread.id === probe.id ? question : thread)),
  });
  stack.use(scene.disposal);
  await expectRows(["coordinator", "probe", "spend", "sort", "router", ...SHELVES]);
  const element = row("probe");
  element.focus();
  const motion = () => element.closest("li")!.getAnimations();
  await vi.waitFor(() => expect(motion()).toEqual([]));

  scene.publish(BACK);
  // The motion starts with the move and lasts 150 ms, so it is read as soon as the order changes.
  await vi.waitFor(() => expect(listed().slice(0, 3)).toEqual(["coordinator", "spend", "probe"]), {
    interval: 5,
  });
  expect(motion()).toHaveLength(reduced ? 0 : 1);
  expect(row("probe")).toBe(element);
  expect(document.activeElement).toBe(element);
});

const maybeAsking = (tags: ReadonlyArray<string>): FakeThread => ({
  ...withShell(sort, {
    possibleQuestionAt: at(300),
    latestVisibleMessage: {
      id: MessageId.make("sort-assistant-0"),
      role: "assistant",
      updatedAt: at(300),
      text: "Sorted it.\n\nShould I port the tests too?",
    },
  }),
  tags,
});
const dismissedAt = (minutesAgo: number) => `question-dismissed:${iso(minutesAgo)}`;
const tagCommands = () =>
  dispatchedCommands().flatMap((command) =>
    command.type === "thread.tag.set" ? [[command.threadId, command.tag, command.tagged]] : [],
  );

/** Opens the row's menu from the keyboard, as the only way left to dismiss a possible question. */
async function dismissFromMenu(title: string) {
  const card = page.getByTestId("sidebar-row-card").filter({ hasText: title }).element();
  (card as HTMLElement).focus();
  await userEvent.keyboard("{Shift>}{F10}{/Shift}");
  await page.getByRole("menuitem", { name: "Dismiss question" }).click();
}

it("opens a chat at the message that asks when its row is clicked", async () => {
  const messageId = MessageId.make("coordinator-assistant-0");
  const asking = withShell(coordinator, {
    openQuestions: coordinator.shell!.openQuestions!.map((open) => ({ ...open, messageId })),
  });
  const scene = await openScene({
    threads: [asking, spendChat, maybeAsking([])],
    records: [],
  });
  await using _scene = scene.disposal;
  await expectRows(["coordinator", "sort", "spend", "router"]);

  await page.getByTestId("sidebar-row-card").filter({ hasText: "sort" }).click();
  await vi.waitFor(() => expect(scene.path()).toBe(`/${ENVIRONMENT_ID}/sort`));
  expect(scene.quoted()).toMatchObject({ threadId: "sort", messageId: "sort-assistant-0" });

  await userEvent.click(document.querySelector('[data-sidebar-row="coordinator"]')!);
  await vi.waitFor(() => expect(scene.path()).toBe(`/coordinator/${ENVIRONMENT_ID}`));
  expect(scene.quoted()).toMatchObject({ threadId: "coordinator", messageId });
});

it("dismisses a possible question for this answer only, and keeps one dismissal", async () => {
  const scene = await openScene({
    threads: [coordinator, spendChat, maybeAsking([dismissedAt(900), "keep-me", dismissedAt(800)])],
    records: [],
  });
  await using _scene = scene.disposal;
  await expectRows(["coordinator", "sort", "spend", "router"]);
  await expect.element(page.getByRole("img", { name: "May have a question" })).toBeVisible();
  await expect.element(workspace("Personal, 2 waiting")).toBeVisible();

  await dismissFromMenu("sort");
  await expectRows(["coordinator", "spend", "sort", "router"]);
  await expect.element(workspace("Personal, 1 waiting")).toBeVisible();
  await vi.waitFor(() =>
    expect(tagCommands()).toEqual([
      ["sort", dismissedAt(300), true],
      ["sort", dismissedAt(900), false],
      ["sort", dismissedAt(800), false],
    ]),
  );
});

it("keeps the question and the older dismissal when dismissing cannot be saved", async () => {
  const scene = await openScene(
    { threads: [coordinator, spendChat, maybeAsking([dismissedAt(900)])], records: [] },
    { holdCommand: ({ type }) => type === "thread.tag.set" },
  );
  await using _scene = scene.disposal;
  await expectRows(["coordinator", "sort", "spend", "router"]);
  await dismissFromMenu("sort");
  await vi.waitFor(() => rejectPendingCommand("The disk is full."));
  await expect.element(page.getByText("Failed to dismiss question")).toBeVisible();
  await expect.element(page.getByText("The disk is full.")).toBeVisible();
  await expectRows(["coordinator", "sort", "spend", "router"]);
  expect(tagCommands()).toEqual([["sort", dismissedAt(300), true]]);
});

it.each([
  {
    state: "no coordinator",
    error: new CoordinatorError({ reason: "not_configured", detail: "No coordinator." }),
    row: "absent",
  },
  {
    state: "a failed feed",
    error: new CoordinatorError({ reason: "store_failed", detail: "The store failed." }),
    row: "waiting",
  },
  {
    state: "lost permission",
    error: new EnvironmentAuthorizationError({
      message: "Needs the read scope.",
      requiredScope: "orchestration:read",
    }),
    row: "waiting",
  },
])("lists the drivers as threads labelled Driver on $state", async ({ error, row: shown }) => {
  const scene = await openScene(BACK);
  await using _scene = scene.disposal;
  await expect.element(button("4 drivers")).toBeVisible();
  scene.failFeed(error);
  await vi.waitFor(() => expect(tile()?.dataset.coordinatorRow ?? "absent").toBe(shown));
  await expect.element(button("4 drivers")).not.toBeInTheDocument();
  // A row that leaves stays behind as an inert copy while it animates out.
  const staying = (id: string) =>
    rowElements().find((element) => idOf(element) === id && !element.closest("[inert]"));
  await vi.waitFor(() => {
    for (const { id } of [scheduler, sync, groups, plant]) {
      expect(words(staying(id))?.slice(1, 3)).toEqual(["·", "Driver"]);
    }
  });
  // A driver asks its coordinator unless a record names the person, so only one thread asks here.
  await expect.element(workspace("Personal, 1 waiting")).toBeVisible();
  await vi.waitFor(() => {
    const asking = rowElements().filter(
      (element) =>
        !element.closest("[inert], [data-coordinator-pinned]") && askOn(element) !== null,
    );
    expect(asking.map(idOf)).toEqual(["coordinator"]);
  });
  if (shown === "waiting") {
    await userEvent.click(page.elementLocator(row("coordinator")));
    await vi.waitFor(() => expect(scene.path()).toBe(`/coordinator/${ENVIRONMENT_ID}`));
  }
});

it.each([
  {
    place: "a project folder",
    row: "sidebar-row-folder",
    group: undefined,
    options: { clientSettings: { boringSidebarEnabled: true } },
  },
  {
    place: "a thread group",
    row: "sidebar-row-outline",
    group: { id: "parts", name: "Parts" },
    options: { settings: { threadGroupsEnabled: true } },
  },
])("labels a driver inside $place without the coordinator", async ({ row, group, options }) => {
  const threads = group
    ? BACK.threads.map((thread) =>
        thread.id === groups.id || thread.id === plant.id ? withShell(thread, { group }) : thread,
      )
    : BACK.threads;
  const scene = await openScene({ ...BACK, threads }, options);
  await using _scene = scene.disposal;
  scene.failFeed(
    new EnvironmentAuthorizationError({
      message: "Needs the read scope.",
      requiredScope: "orchestration:read",
    }),
  );
  await vi.waitFor(() => {
    for (const { id } of [groups, plant]) {
      const element = rowElements().find(
        (candidate) => idOf(candidate) === id && !candidate.closest("[inert]"),
      );
      expect(element?.getAttribute("data-testid")).toBe(row);
      expect(words(element)).toContain("Driver");
    }
  });
});

it("keeps the folders for quiet threads in project-folder mode", async () => {
  const scene = await openScene(BACK, { clientSettings: { boringSidebarEnabled: true } });
  await using _scene = scene.disposal;
  const inFolders = () => {
    const folders: Record<string, Array<string | undefined>> = {};
    let open: string | null = null;
    for (const element of rowElements()) {
      const id = idOf(element);
      if (id?.startsWith("folder:")) folders[(open = words(element)![0]!)] = [];
      else if (id?.startsWith("shelf:")) open = null;
      else if (open !== null) folders[open]!.push(id);
    }
    return folders;
  };
  await vi.waitFor(() =>
    expect(inFolders()).toEqual({
      "cc-plugins": ["spend", "probe"],
      rucode: ["sort"],
      "MacBook · biruk": ["router"],
    }),
  );
  expect(listed()[0]).toBe("coordinator");
  expect(listed().slice(-3)).toEqual(SHELVES);
  await expect.element(workspace("Personal, 3 waiting")).toBeVisible();
});

it("keeps a group's heading for its quiet members and lifts out the one that asks", async () => {
  const group = { id: "probes", name: "Probe work" };
  const scene = await openScene(
    {
      ...BACK,
      threads: [
        ...BACK.threads.filter(({ id }) => id !== probe.id && id !== sort.id),
        withShell(probe, { group }),
        withShell(sort, { group }),
        asks(chat("asker", "Probe budget", "cc-plugins", 6, { group }), ["Raise the budget?", 6]),
      ],
    },
    { settings: { threadGroupsEnabled: true } },
  );
  await using _scene = scene.disposal;
  await expectRows([
    "coordinator",
    "asker",
    "spend",
    "group:active:probes",
    "probe",
    "sort",
    "router",
    ...SHELVES,
  ]);
});

it("does not sort rows by dragging, and still drops one into the composer", async () => {
  // Beside a pinned row, a sortable one would be pinned by the drop.
  const pinned = withShell(spendChat, { pinnedAt: at(3) });
  const scene = await openScene({
    ...BACK,
    threads: BACK.threads.map((thread) => (thread.id === pinned.id ? pinned : thread)),
  });
  await using _scene = scene.disposal;
  const order = ["coordinator", ...QUIET, ...SHELVES];
  await expectRows(order);
  await expect.element(page.getByText("Answer 0 for spend.")).toBeVisible();
  await userEvent.dragAndDrop(row("sort"), row("spend"), { steps: 12 });
  await expectRows(order);
  // Letting go over another row may open it, which marks it visited, and must do nothing else.
  expect(dispatchedCommands().filter(({ type }) => type !== "thread.visit")).toEqual([]);

  const composer = page.getByRole("textbox").element();
  await userEvent.dragAndDrop(row("probe"), composer, { steps: 12 });
  await expect
    .element(page.getByRole("link", { name: "Thread, Livecheck flaky probe notes" }))
    .toBeVisible();
  await expectRows(order);
});
