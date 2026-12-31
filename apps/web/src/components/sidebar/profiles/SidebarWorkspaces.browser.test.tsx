import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  EnvironmentId,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { QuestionInboxState } from "@t3tools/contracts/questionInbox";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { DEFAULT_CLIENT_SETTINGS, type SidebarProfile } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { formatDayAwareTimestamp } from "~/timestampFormat";
import { useUiStateStore } from "~/uiStateStore";
import {
  addSecondEnvironment,
  answerRpc,
  dispatchedCommands,
  dropConnection,
  ENVIRONMENT_ID,
  PROJECT_ID,
  type FakeThread,
  installFakeDriver,
  installFakeEnvironment,
  rejectPendingCommand,
  threadWithHistory,
} from "../../../../test/fakeEnvironment";
import { ACTIVE_PROFILE_STORAGE_KEY } from "./activeProfile";

await installFakeDriver();
const { finishTestAfter, openApp } = await import("../../../../test/openApp");
const { environmentCatalog } = await import("~/connection/catalog");
const { appAtomRegistry } = await import("~/rpc/atomRegistry");
const { environmentPresentations } = await import("~/state/presentation");
const { getThemeSnapshot, setTheme } = await import("~/hooks/useTheme");

const WORK_LOGIN = EnvironmentId.make("environment-work");
const PERSONAL: SidebarProfile = {
  id: "personal",
  name: "Personal",
  icon: "house",
  iconColor: "violet",
  theme: null,
  environmentIds: [ENVIRONMENT_ID],
  coordinatorEnvironmentId: null,
};
const WORK: SidebarProfile = {
  id: "work",
  name: "Work",
  icon: "briefcase",
  iconColor: "blue",
  theme: null,
  environmentIds: [WORK_LOGIN],
  coordinatorEnvironmentId: null,
};

const plain = (name: string, shell: FakeThread["shell"] = {}): FakeThread => ({
  ...threadWithHistory(name, 1),
  title: name,
  shell,
});
const asking = (name: string, shell: FakeThread["shell"] = {}): FakeThread =>
  plain(name, {
    ...shell,
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make(`${name}-request`),
      kind: "user_input",
      createdAt: DateTime.makeUnsafe("2026-03-17T19:12:28.000Z"),
    },
  });
const drivenBy = (name: string, coordinator: string): FakeThread =>
  plain(name, { overseenByThreadId: ThreadId.make(coordinator) });

const homeRow = (name: string) => `${ENVIRONMENT_ID}:${name}`;
const workRow = (name: string) => `${WORK_LOGIN}:${name}`;

const noQuestions: QuestionInboxState = {
  status: "ok",
  asOf: "2026-03-17T19:12:28.000Z",
  chiefThreadId: null,
  questions: [],
  questionTotal: 0,
  parked: [],
  notCounted: { coordinator: 0, agents: 0 },
  ready: [],
  olderTotal: 0,
  lastRefusal: null,
};
const sendNoQuestions = () => Stream.concat(Stream.succeed(noQuestions), Stream.never);

const listedRows = () =>
  [...document.querySelectorAll<HTMLElement>("[data-sidebar-row]")]
    .map((row) => row.dataset.sidebarRow)
    .sort();
const expectRows = (rows: ReadonlyArray<string>) =>
  vi.waitFor(() => expect(listedRows()).toEqual([...rows].sort()));

const workspace = (name: string) =>
  page.getByRole("group", { name: "Workspace" }).getByRole("button", { name, exact: true });

async function openWorkspaces(
  options: {
    readonly home?: ReadonlyArray<FakeThread>;
    readonly work?: ReadonlyArray<FakeThread>;
    readonly profiles?: ReadonlyArray<SidebarProfile>;
    readonly environment?: Parameters<typeof installFakeEnvironment>[1];
    readonly second?: Partial<Parameters<typeof addSecondEnvironment>[1]>;
    readonly path?: string;
    readonly beforeOpen?: () => void;
  } = {},
) {
  await using stack = new AsyncDisposableStack();
  finishTestAfter(stack);
  localStorage.removeItem(ACTIVE_PROFILE_STORAGE_KEY);
  const uiState = useUiStateStore.getState();
  stack.defer(() => useUiStateStore.setState(uiState));
  useUiStateStore.setState({ sidebarExcludedEnvironmentIds: [], sidebarProjectScopeKeys: [] });
  const home = options.home ?? [plain("home-notes"), asking("home-question")];
  const work = options.work ?? [
    plain("work-audit"),
    asking("work-question"),
    drivenBy("work-driver", "work-lead"),
  ];
  stack.use(
    installFakeEnvironment(home, {
      acceptCommands: true,
      applyTagCommands: true,
      settings: { sidebarProfiles: options.profiles ?? [PERSONAL, WORK] },
      ...options.environment,
    }),
  );
  const second = stack.use(
    await addSecondEnvironment(work, {
      environmentId: WORK_LOGIN,
      label: "work",
      ...options.second,
    }),
  );
  options.beforeOpen?.();
  await page.viewport(1400, 900);
  stack.use(await openApp(options.path ?? `/${ENVIRONMENT_ID}/${home[0]!.id}`));
  return { app: stack.move(), second };
}

it("lists both logins in one list and draws no switcher while no workspace is set up", async () => {
  using _questions = answerRpc(WS_METHODS.questionInboxSubscribe, sendNoQuestions);
  const { app } = await openWorkspaces({
    profiles: [],
    second: { answers: { [WS_METHODS.questionInboxSubscribe]: sendNoQuestions } },
  });
  await using _app = app;
  await expectRows([
    homeRow("home-notes"),
    homeRow("home-question"),
    // Work's coordinator cannot be read here, so a plain heading holds the thread it runs.
    `coordinated:${WORK_LOGIN}`,
    workRow("work-audit"),
    workRow("work-question"),
  ]);
  await expect.element(page.getByRole("group", { name: "Workspace" })).not.toBeInTheDocument();
});

it("lists only the open workspace's threads, with every workspace's count on the switcher", async () => {
  const { app } = await openWorkspaces();
  await using _app = app;
  await expect.element(workspace("Personal, 1 waiting")).toHaveAttribute("aria-pressed", "true");
  await expect.element(workspace("Work, 1 waiting")).toHaveAttribute("aria-pressed", "false");
  await expectRows([homeRow("home-notes"), homeRow("home-question")]);

  await workspace("Work, 1 waiting").click();
  await expectRows([workRow("work-audit"), workRow("work-driver"), workRow("work-question")]);
  await expect.element(workspace("Work, 1 waiting")).toHaveAttribute("aria-pressed", "true");
  await expect.element(workspace("Personal, 1 waiting")).toBeVisible();
});

it("keeps every count through a project filter, a machine filter and a search", async () => {
  const other = ProjectId.make("project-other");
  const { app } = await openWorkspaces({
    environment: {
      acceptCommands: true,
      extraProjects: [{ id: other, title: "other" }],
      settings: { sidebarProfiles: [PERSONAL, WORK] },
    },
    home: [plain("home-elsewhere", { projectId: other }), asking("home-question")],
  });
  await using _app = app;
  await expectRows([homeRow("home-elsewhere"), homeRow("home-question")]);
  const expectCounts = async () => {
    await expect.element(workspace("Personal, 1 waiting")).toBeVisible();
    await expect.element(workspace("Work, 1 waiting")).toBeVisible();
  };

  await page.getByLabelText("Projects", { exact: true }).click();
  await page.getByRole("option", { name: "other" }).click();
  await expectRows([homeRow("home-elsewhere")]);
  await expectCounts();

  useUiStateStore.setState({
    sidebarExcludedEnvironmentIds: [ENVIRONMENT_ID, WORK_LOGIN],
    sidebarProjectScopeKeys: [],
  });
  await expectRows([]);
  await expectCounts();

  await userEvent.fill(page.getByRole("combobox", { name: "Search threads" }), "nothing like it");
  await expectCounts();
});

it("searches the open workspace, drivers included, and nothing outside it", async () => {
  const { app } = await openWorkspaces({
    home: [plain("home-billing")],
    work: [plain("work-billing"), drivenBy("work-billing-driver", "work-lead")],
  });
  await using _app = app;
  await workspace("Work").click();
  await expectRows([workRow("work-billing"), workRow("work-billing-driver")]);

  await userEvent.fill(page.getByRole("combobox", { name: "Search threads" }), "billing");
  const results = page.getByRole("listbox", { name: "Thread search results" }).getByRole("option");
  await expect.element(results).toHaveLength(2);
  await expect.element(results.filter({ hasText: "work-billing-driver" })).toBeVisible();
  await expect.element(results.filter({ hasText: "home-billing" })).not.toBeInTheDocument();
});

it("keeps a moved chat in its workspace and files its new thread there", async () => {
  const { app } = await openWorkspaces({
    home: [plain("home-notes"), plain("home-arrived")],
    work: [
      plain("work-left", {
        tags: ["profile:work"],
        handoff: {
          state: "departed",
          handoffId: "handoff-1",
          environmentId: ENVIRONMENT_ID,
          label: "home",
          threadId: ThreadId.make("home-arrived"),
        },
      }),
    ],
  });
  await using _app = app;
  await workspace("Work").click();
  await expectRows([homeRow("home-arrived")]);
  await vi.waitFor(() =>
    expect(dispatchedCommands().filter(({ type }) => type === "thread.tag.set")).toMatchObject([
      { threadId: "home-arrived", tag: "profile:work", tagged: true },
    ]),
  );
});

const tagCommands = () => dispatchedCommands().filter(({ type }) => type === "thread.tag.set");
const movedFromWork = (tags: ReadonlyArray<string>) =>
  plain("work-left", {
    tags,
    handoff: {
      state: "departed",
      handoffId: "handoff-1",
      environmentId: ENVIRONMENT_ID,
      label: "home",
      threadId: ThreadId.make("home-arrived"),
    },
  });

it("logs a failed workspace tag and writes it again after the login reconnects", async () => {
  using warn = vi.spyOn(console, "warn");
  const { app } = await openWorkspaces({
    home: [plain("home-notes"), plain("home-arrived")],
    work: [movedFromWork(["profile:work"])],
    environment: {
      acceptCommands: true,
      applyTagCommands: true,
      holdCommand: ({ type }) => type === "thread.tag.set",
      settings: { sidebarProfiles: [PERSONAL, WORK] },
    },
  });
  await using _app = app;
  await vi.waitFor(() => rejectPendingCommand("The disk is full."));
  await vi.waitFor(() =>
    expect(
      warn.mock.calls.filter(([text]) => String(text).includes("[atom-command]")),
    ).toHaveLength(1),
  );
  await workspace("Work").click();
  await expectRows([homeRow("home-arrived")]);
  expect(tagCommands()).toHaveLength(1);

  using offline = await dropConnection();
  const phase = environmentPresentations.connectionPhaseAtom(ENVIRONMENT_ID);
  await vi.waitFor(() => expect(appAtomRegistry.get(phase)).not.toBe("connected"));
  offline.restore();
  await runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, ENVIRONMENT_ID);
  await vi.waitFor(() => expect(tagCommands()).toHaveLength(2));
});

it("writes a workspace tag once the session that allows it has loaded", async () => {
  const login = EnvironmentId.make("environment-late-session");
  let answerSession = () => {};
  const answered = new Promise<void>((resolve) => (answerSession = resolve));
  const { app, second } = await openWorkspaces({
    profiles: [PERSONAL, { ...WORK, environmentIds: [login] }],
    home: [
      // Opened first: the second environment never answers the visit of an open thread there.
      plain("home-notes"),
      plain("home-left", {
        tags: ["profile:personal"],
        handoff: {
          state: "departed",
          handoffId: "handoff-1",
          environmentId: login,
          label: "work",
          threadId: ThreadId.make("work-arrived"),
        },
      }),
    ],
    work: [plain("work-arrived")],
    second: { environmentId: login },
    beforeOpen: () => {
      const served = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input), location.href);
        if (url.host === "second.test" && url.pathname === "/api/auth/session") await answered;
        return served(input, init);
      };
    },
  });
  await using _app = app;
  await expectRows([homeRow("home-notes"), `${login}:work-arrived`]);
  const written = () => second.dispatched.filter(({ type }) => type === "thread.tag.set");
  expect(written()).toEqual([]);

  answerSession();
  await vi.waitFor(() =>
    expect(written()).toMatchObject([
      { threadId: "work-arrived", tag: "profile:personal", tagged: true },
    ]),
  );
});

async function pickMove(row: string, target: string) {
  await page.getByTestId("sidebar-row-card").filter({ hasText: row }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move to workspace" }).click();
  await page.getByRole("menuitem", { name: target, exact: true }).click();
}

it("moves a thread to another workspace and updates both counts", async () => {
  const { app } = await openWorkspaces();
  await using _app = app;
  await pickMove("home-question", "Work");
  await expectRows([homeRow("home-notes")]);
  await expect.element(workspace("Personal")).toBeVisible();
  await expect.element(workspace("Work, 2 waiting")).toBeVisible();
  expect(dispatchedCommands().filter(({ type }) => type === "thread.tag.set")).toMatchObject([
    { threadId: "home-question", tag: "profile:work", tagged: true },
  ]);

  await workspace("Work, 2 waiting").click();
  await expectRows([
    homeRow("home-question"),
    workRow("work-audit"),
    workRow("work-driver"),
    workRow("work-question"),
  ]);
});

it("leaves the thread where it was and says so when the move cannot be saved", async () => {
  const { app } = await openWorkspaces({
    environment: {
      acceptCommands: true,
      applyTagCommands: true,
      holdCommand: ({ type }) => type === "thread.tag.set",
      settings: { sidebarProfiles: [PERSONAL, WORK] },
    },
  });
  await using _app = app;
  await pickMove("home-question", "Work");
  await vi.waitFor(() => rejectPendingCommand("The disk is full."));
  await expect.element(page.getByText("Failed to move thread")).toBeVisible();
  await expectRows([homeRow("home-notes"), homeRow("home-question")]);
  await expect.element(workspace("Personal, 1 waiting")).toBeVisible();
  await expect.element(workspace("Work, 1 waiting")).toBeVisible();
});

it("offers neither the move nor a dismissal where this client may only read", async () => {
  const readOnly = EnvironmentId.make("environment-read-only");
  const { app, second } = await openWorkspaces({
    profiles: [PERSONAL, { ...WORK, environmentIds: [readOnly] }],
    work: [
      plain("work-audit"),
      plain("work-maybe", {
        latestRunCompletedAt: DateTime.makeUnsafe("2026-03-17T19:12:28.000Z"),
        possibleQuestionAt: DateTime.makeUnsafe("2026-03-17T19:12:28.000Z"),
      }),
    ],
    second: { environmentId: readOnly, scopes: [AuthOrchestrationReadScope] },
  });
  await using _app = app;
  await workspace("Work, 1 waiting").click();
  await expectRows(["work-audit", "work-maybe"].map((name) => `${readOnly}:${name}`));
  await expect.element(page.getByRole("img", { name: "May have a question" })).toBeVisible();
  await page
    .getByTestId("sidebar-row-card")
    .filter({ hasText: "work-audit" })
    .click({ button: "right" });
  await expect
    .element(page.getByRole("menuitem", { name: "Move to workspace" }))
    .toHaveAttribute("aria-disabled", "true");
  expect(second.dispatched).toEqual([]);
});

it("shows loading rows until the open workspace's threads arrive", async () => {
  const { app, second } = await openWorkspaces({ second: { holdThreads: true } });
  await using _app = app;
  await workspace("Work").click();
  await expect.element(page.getByRole("status", { name: "Loading threads" })).toBeVisible();
  await expect.element(page.getByText("No threads yet")).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("menuitem", { name: "Dismiss question" }))
    .not.toBeInTheDocument();

  second.sendThreads();
  await expectRows([workRow("work-audit"), workRow("work-driver"), workRow("work-question")]);
  await expect
    .element(page.getByRole("status", { name: "Loading threads" }))
    .not.toBeInTheDocument();
  await expect.element(workspace("Work, 1 waiting")).toBeVisible();
});

it("says so and offers to try again when the open workspace's threads cannot load", async () => {
  const { app, second } = await openWorkspaces({ second: { holdThreads: true } });
  await using _app = app;
  await workspace("Work").click();
  await expect.element(page.getByRole("status", { name: "Loading threads" })).toBeVisible();
  second.drop();
  await expect.element(page.getByText("Couldn't load this workspace's threads")).toBeVisible();

  second.allowReconnect();
  second.sendThreads();
  await page.getByRole("button", { name: "Try again" }).click();
  await expectRows([workRow("work-audit"), workRow("work-driver"), workRow("work-question")]);
});

it("says an empty workspace has no threads yet and offers a new one", async () => {
  const { app } = await openWorkspaces({ work: [] });
  await using _app = app;
  await workspace("Work").click();
  await expect
    .element(page.getByRole("status").filter({ hasText: "No threads yet" }))
    .toBeVisible();
  await expect.element(page.getByRole("button", { name: /\d+ drivers?$/ })).not.toBeInTheDocument();
  await page.getByRole("button", { name: "New thread" }).filter({ hasText: "New thread" }).click();
  await expect.element(page.getByRole("dialog")).toBeVisible();
});

it("lists a thread continued in another workspace only where it continues", async () => {
  const { app } = await openWorkspaces({
    home: [
      plain("home-notes"),
      plain("home-moved", {
        handoff: {
          state: "departed",
          handoffId: "handoff-1",
          label: "work",
          environmentId: WORK_LOGIN,
          threadId: ThreadId.make("work-moved"),
        },
      }),
    ],
    work: [plain("work-moved", { tags: ["profile:work"] })],
  });
  await using _app = app;
  await expectRows([homeRow("home-notes")]);

  await workspace("Work").click();
  await expectRows([workRow("work-moved")]);
});

it("says an empty workspace has no threads yet beside another login's unsent draft", async () => {
  using drafts = new DisposableStack();
  const before = useComposerDraftStore.getState();
  drafts.defer(() => useComposerDraftStore.setState(before, true));
  const draftId = DraftId.make("home-draft");
  before.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
    threadId: ThreadId.make("home-draft-thread"),
    createdAt: "2026-03-17T19:12:28.000Z",
  });
  before.setPrompt(draftId, "Unsent at home");
  const { app } = await openWorkspaces({ work: [] });
  await using _app = app;
  const empty = page.getByRole("status").filter({ hasText: "No threads yet" });
  await expect.element(page.getByText("Unsent at home")).toBeVisible();
  await expect.element(empty).not.toBeInTheDocument();

  await workspace("Work").click();
  await expect.element(empty).toBeVisible();
  await expect.element(page.getByText("Unsent at home")).toBeVisible();
});

const switchWorkLogin = (enabled: boolean) =>
  runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, {
    environmentId: WORK_LOGIN,
    enabled,
  });

it("keeps a lost login's threads and count with the time, while the other login stays live", async () => {
  const lostAt = "2026-12-24T12:00:00.000Z";
  const changedAt = "2026-12-24T09:00:00.000Z";
  using clock = new DisposableStack();
  clock.defer(() => vi.useRealTimers());
  vi.setSystemTime(lostAt);
  const { app, second } = await openWorkspaces({
    work: [
      plain("work-audit", { updatedAt: DateTime.makeUnsafe(changedAt) }),
      asking("work-question"),
      asking("work-snoozed", {
        snoozedAt: DateTime.makeUnsafe("2026-12-24T11:00:00.000Z"),
        snoozedUntil: DateTime.makeUnsafe("2026-12-24T12:30:00.000Z"),
      }),
    ],
  });
  await using _app = app;
  const rows = [workRow("work-audit"), workRow("work-question"), "shelf:snoozed"];
  await workspace("Work, 1 waiting").click();
  await expectRows(rows);

  second.drop();
  const time = formatDayAwareTimestamp(
    lostAt,
    DEFAULT_CLIENT_SETTINGS.timestampFormat,
    Date.parse(lostAt),
  );
  await expect.element(workspace(`Work, last heard ${time}, 1 waiting then`)).toBeVisible();
  await expect.element(workspace("Personal, 1 waiting")).toBeVisible();
  await expectRows(rows);

  // The snooze has ended by now, but nobody has heard from its login since.
  vi.setSystemTime("2026-12-24T12:45:00.000Z");
  await workspace("Personal, 1 waiting").click();
  await pickMove("home-question", "Work");
  await expect.element(workspace("Personal")).toBeVisible();
  await expect.element(workspace(`Work, last heard ${time}, 2 waiting then`)).toBeVisible();

  // Switched off, its threads are neither listed nor counted; only the moved one is left.
  await switchWorkLogin(false);
  await expect.element(workspace("Work, 1 waiting")).toBeVisible();

  // Switched back on and still unreachable, only the cache knows it, as of its newest change.
  await switchWorkLogin(true);
  const cachedTime = formatDayAwareTimestamp(
    changedAt,
    DEFAULT_CLIENT_SETTINGS.timestampFormat,
    Date.parse(lostAt),
  );
  await expect.element(workspace(`Work, last heard ${cachedTime}, 2 waiting then`)).toBeVisible();
});

it("leaves an older settled count with the login's own workspace when a thread moves", async () => {
  const settled = {
    settledOverride: "settled" as const,
    settledAt: DateTime.makeUnsafe("2026-03-17T19:12:28.000Z"),
  };
  const { app } = await openWorkspaces({
    home: [plain("home-notes"), plain("home-done", settled)],
    work: [plain("work-audit"), { ...plain("work-filed"), tags: ["profile:personal"] }],
    second: {
      olderSettled: {
        before: "2026-01-01T00:00:00.000Z",
        asOfSequence: 1,
        counts: [{ projectId: PROJECT_ID, count: 5 }],
      },
    },
  });
  await using _app = app;
  const shelfText = () => document.querySelector('[data-sidebar-row="shelf:settled"]')?.textContent;
  await expectRows([homeRow("home-notes"), workRow("work-filed"), "shelf:settled"]);
  await vi.waitFor(() => expect(shelfText()).toBe("Settled1"));

  await workspace("Work").click();
  await vi.waitFor(() => expect(shelfText()).toBe("Settled5"));
});

it("takes the theme of the workspace a changed list opens by itself", async () => {
  using theme = new DisposableStack();
  const before = getThemeSnapshot().theme;
  theme.defer(() => setTheme(before));
  setTheme("t3-chat");
  const personal = { ...PERSONAL, theme: "t3-chat" };
  const work = { ...WORK, theme: "ocean" };
  const home = [plain("home-notes")];
  const { app } = await openWorkspaces({ home, profiles: [personal, work] });
  await using _app = app;
  await expect.element(workspace("Personal")).toHaveAttribute("aria-pressed", "true");

  // Made default before anything was switched.
  using _reordered = installFakeEnvironment(home, {
    settings: { sidebarProfiles: [work, personal] },
  });
  await vi.waitFor(() => expect(getThemeSnapshot().theme).toBe("ocean"));

  // The open workspace is removed.
  using _removed = installFakeEnvironment(home, { settings: { sidebarProfiles: [personal] } });
  await vi.waitFor(() => expect(getThemeSnapshot().theme).toBe("t3-chat"));
});

it("puts the list back where the workspace left it", async () => {
  const { app } = await openWorkspaces({
    home: Array.from({ length: 40 }, (_, index) => plain(`home-${index}`)),
  });
  await using _app = app;
  await vi.waitFor(() => expect(listedRows()).toHaveLength(40));
  const viewport = document
    .querySelector("[data-sidebar-row]")!
    .closest('[data-slot="scroll-area-viewport"]')!;
  viewport.scrollTop = 600;
  await vi.waitFor(() => expect(viewport.scrollTop).toBe(600));
  await workspace("Work, 1 waiting").click();
  await expectRows([workRow("work-audit"), workRow("work-driver"), workRow("work-question")]);
  await workspace("Personal").click();
  await vi.waitFor(() => expect(listedRows()).toHaveLength(40));
  await vi.waitFor(() => expect(viewport.scrollTop).toBe(600));
});
