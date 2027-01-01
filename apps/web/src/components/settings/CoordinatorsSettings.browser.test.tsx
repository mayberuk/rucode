import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ChiefError, type ChiefMemory, type ChiefProfile } from "@t3tools/contracts/chief";
import {
  CoordinatorError,
  type CoordinatorProfile,
  type CoordinatorSnapshot,
  type GrantAction,
  type GrantEntry,
  type StandingOrder,
} from "@t3tools/contracts/coordinator";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import type { EnvironmentPresentation } from "~/state/environments";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import type { CoordinatorFeed } from "../coordinator/coordinatorView.logic";
import { CoordinatorsSettings } from "./CoordinatorsSettings";

const harness = vi.hoisted(() => ({
  environments: [] as Array<EnvironmentPresentation>,
  isReady: true,
  providers: new Map<EnvironmentId, ReadonlyArray<ServerProvider>>(),
  feeds: new Map<string, CoordinatorFeed>(),
  loading: { kind: "loading" } as CoordinatorFeed,
  listeners: new Set<() => void>(),
  subscribe(listener: () => void) {
    harness.listeners.add(listener);
    return () => harness.listeners.delete(listener);
  },
  publishChief(chief: unknown) {
    this.chief = chief;
    for (const listener of this.listeners) listener();
  },
  publish(id: string, feed: CoordinatorFeed) {
    this.feeds.set(id, feed);
    for (const listener of this.listeners) listener();
  },
  now: new Date(0),
  refresh: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  startFresh: vi.fn(),
  remove: vi.fn(),
  switchOn: vi.fn(),
  grant: vi.fn(),
  upsertOrder: vi.fn(),
  retire: vi.fn(),
  updateChief: vi.fn(),
  remember: vi.fn(),
  forget: vi.fn(),
  writeSettings: vi.fn(),
  chief: null as unknown,
  homes: [] as Array<unknown>,
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    environments: harness.environments,
    isReady: harness.isReady,
    networkStatus: "online",
    presentationById: new Map(),
  }),
  useEnvironmentProviders: () => harness.providers,
}));

vi.mock("~/state/primaryEnvironment", async (original) => ({
  ...(await original<typeof import("~/state/primaryEnvironment")>()),
  localEnvironmentIdAtom: Atom.make<EnvironmentId | null>(null),
}));

vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScopeDenied: () => false,
}));

vi.mock("../coordinator/useCoordinator", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    useCoordinatorFeed: (id: string | null) =>
      useSyncExternalStore(harness.subscribe, () => harness.feeds.get(id ?? "") ?? harness.loading),
    useCoordinatorHomes: () => harness.homes,
    useCoordinatorNow: () => harness.now,
    refreshCoordinatorFeed: harness.refresh,
  };
});

vi.mock("../../rpc/coordinator", () => ({
  createCoordinator: harness.create,
  updateCoordinator: harness.update,
  startCoordinatorFresh: harness.startFresh,
  removeCoordinator: harness.remove,
  switchCoordinator: harness.switchOn,
  upsertCoordinatorStandingOrder: harness.upsertOrder,
  retireCoordinatorStandingOrder: harness.retire,
  upsertCoordinatorGrantEntry: harness.grant,
}));

vi.mock("../../rpc/chief", async () => {
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(true);
  return {
    updateChief: Object.assign(harness.updateChief, { permissionAtom: () => allowed }),
    rememberForChief: harness.remember,
    forgetChiefMemory: harness.forget,
  };
});

vi.mock("../chief/useChief", async () => {
  const { useSyncExternalStore } = await import("react");
  return { useChief: () => useSyncExternalStore(harness.subscribe, () => harness.chief) };
});

vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      updateSettings: harness.writeSettings as never,
    },
  };
});

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => command,
}));

vi.mock("./MachinesSettings", () => ({ MachinesSettings: () => null }));

const PERSONAL = EnvironmentId.make("environment-personal");
const WORK = EnvironmentId.make("environment-work");
const NOW = new Date(2026, 11, 16, 12, 0);
const GENERATED_AT = NOW.toISOString();

const accepted = (value?: unknown) => AsyncResult.success(value);
const refused = (detail: string) =>
  AsyncResult.failure(Cause.fail(new CoordinatorError({ reason: "store_failed", detail })));
const lostReply = AsyncResult.failure(Cause.interrupt());

const PERSONAL_PROFILE: CoordinatorProfile = {
  name: "Personal",
  scope: { patterns: ["github.com/mayberuk/*"], unmatched: true },
  providerInstanceId: "claudeAgent",
  model: "claude-opus-5-5",
  dailyBudgetUsd: 60,
  createdAt: "2026-12-15T09:00:00.000Z",
};

const PROVIDERS = [
  {
    instanceId: "claudeAgent",
    driver: "claudeAgent",
    displayName: "Claude",
    enabled: true,
    status: "ready",
    models: [
      { slug: "claude-haiku-5-5", name: "Haiku 5.5", isDefault: true, isCustom: false },
      { slug: "claude-opus-5-5", name: "Opus 5.5", isCustom: false },
    ],
  },
  {
    instanceId: "codex",
    driver: "codex",
    displayName: "Codex",
    enabled: true,
    status: "ready",
    models: [
      { slug: "gpt-6", name: "GPT-6", isDefault: true, isCustom: false },
      { slug: "gpt-6-mini", name: "GPT-6 mini", isCustom: false },
    ],
  },
] as unknown as ReadonlyArray<ServerProvider>;

const order = (text: string): StandingOrder => ({
  id: `order_${text}` as StandingOrder["id"],
  text,
  scope: { kind: "all-overseen" },
  createdAt: GENERATED_AT,
  createdBy: "person",
  retiredAt: null,
});

const snapshot = (over: Partial<CoordinatorSnapshot> = {}): CoordinatorSnapshot => ({
  generatedAt: GENERATED_AT,
  coordinatorThreadId: null,
  profile: null,
  sources: [],
  threads: [],
  calls: {
    open: [],
    reviewedToday: [],
    implementationToday: [],
    counts: { waitsForYou: 0, toReview: 0 },
  },
  rules: [],
  cacheWindow: { value: null, source: "coordinator", observedAt: GENERATED_AT, budgetSeconds: 60 },
  nextBatchAt: null,
  pendingBatch: 0,
  watches: [],
  grant: [],
  standingOrders: [],
  host: { value: null, source: "host", observedAt: GENERATED_AT, budgetSeconds: 60 },
  spend: { value: null, source: "host", observedAt: GENERATED_AT, budgetSeconds: 60 },
  modelMix: { value: null, source: "host", observedAt: GENERATED_AT, budgetSeconds: 60 },
  flags: { open: 0, latest: [] },
  lastWake: null,
  delegate: { value: null, source: "host", observedAt: GENERATED_AT, budgetSeconds: 60 },
  ...over,
});

const live = (over: Partial<CoordinatorSnapshot> = {}): CoordinatorFeed => ({
  kind: "live",
  snapshot: snapshot(over),
  receivedAt: NOW,
});

const entry = (
  action: GrantAction,
  enabled: boolean,
  limits: GrantEntry["limits"] = {},
): GrantEntry => ({
  id: `grant_${action}` as GrantEntry["id"],
  section: "without-asking",
  action,
  label: action,
  words: "as said",
  saidOn: "2026-12-12",
  limits,
  enabled,
  updatedAt: GENERATED_AT,
  retiredAt: null,
  usedToday: 0,
});

const withProfile = (
  profile: CoordinatorProfile,
  spentUsd = 38,
  over: Partial<CoordinatorSnapshot> = {},
) =>
  live({
    runState: "on",
    coordinatorThreadId: ThreadId.make(`thread-${profile.name}`),
    profile,
    spend: {
      value: {
        day: "2026-12-16",
        usd: spentUsd,
        dailyBudgetUsd: profile.dailyBudgetUsd,
        calls: 4,
        unpricedTurns: 0,
      },
      source: "coordinator",
      observedAt: GENERATED_AT,
      budgetSeconds: 600,
    },
    ...over,
  });

const environment = (
  environmentId: EnvironmentId,
  login: string,
  phase = "connected",
): EnvironmentPresentation =>
  ({
    environmentId,
    label: `Saved ${login}`,
    displayUrl: null,
    entry: { enabled: true },
    serverConfig: {
      environment: {
        platform: { os: "linux", machine: "server" },
        host: { machineKey: "machine", machineLabel: "devbox" },
      },
      host: { login },
      settings: {
        phoneQuietHoursEnabled: true,
        phoneQuietHoursFrom: "22:00",
        phoneQuietHoursTo: "07:00",
      },
    },
    connection: { phase },
  }) as unknown as EnvironmentPresentation;

function arrange({
  environments = [environment(PERSONAL, "biruk"), environment(WORK, "work")],
  feeds = [
    [PERSONAL, withProfile(PERSONAL_PROFILE)],
    [WORK, live()],
  ],
  isReady = true,
  chief = {},
  homes = [],
}: {
  environments?: Array<EnvironmentPresentation>;
  feeds?: Array<readonly [EnvironmentId, CoordinatorFeed]>;
  isReady?: boolean;
  chief?: {
    connected?: boolean;
    memories?: ReadonlyArray<ChiefMemory>;
    notify?: "questions" | "questions-and-ready";
    promises?: ChiefProfile["promises"];
    listRunsOn?: string;
    environmentId?: EnvironmentId;
  } | null;
  homes?: ReadonlyArray<EnvironmentId>;
} = {}) {
  harness.homes = homes.map((environmentId) => ({
    environmentId,
    profile: null,
    feed: { kind: "loading" },
  }));
  const chiefState = {
    status: "ready",
    chief:
      chief === null
        ? null
        : {
            environmentId: chief.environmentId ?? PERSONAL,
            threadId: ThreadId.make("thread-chief"),
            connected: chief.connected ?? true,
            profile: {
              on: true,
              createdAt: GENERATED_AT,
              maySettings: true,
              notify: chief.notify ?? "questions",
              ...(chief.promises === undefined ? {} : { promises: chief.promises }),
            },
          },
    snapshot: { memories: chief?.memories ?? [], listRunsOn: chief?.listRunsOn },
  };
  harness.chief = chiefState;
  harness.environments = environments;
  harness.isReady = isReady;
  harness.now = NOW;
  harness.providers = new Map(environments.map(({ environmentId }) => [environmentId, PROVIDERS]));
  harness.feeds = new Map(feeds);
  harness.listeners.clear();
  const registry = AtomRegistry.make({ initialValues: [[localEnvironmentIdAtom, PERSONAL]] });
  return {
    chiefState,
    ui: (
      <RegistryContext.Provider value={registry}>
        <CoordinatorsSettings />
      </RegistryContext.Provider>
    ),
    [Symbol.dispose]() {
      vi.resetAllMocks();
    },
  };
}

const within = (element: Element) => page.elementLocator(element);
const rowOf = (environmentId: EnvironmentId) => {
  const row = document.querySelector(`[data-coordinator-row="${environmentId}"]`);
  if (row === null) throw new Error(`no row for ${environmentId}`);
  return within(row);
};
const listItems = (name: string) =>
  page
    .getByRole("list", { name })
    .getByRole("listitem")
    .elements()
    .map((item) => item.textContent);

async function fillCreateDialog({
  name = "Work",
  budget = "40",
}: { name?: string; budget?: string } = {}) {
  const dialog = page.getByRole("dialog");
  await expect.element(dialog.getByRole("heading", { name: "Create a coordinator" })).toBeVisible();
  await dialog.getByLabelText("Name", { exact: true }).fill(name);
  await dialog.getByLabelText("Daily budget (USD)").fill(budget);
  return dialog;
}

async function addPattern(pattern: string) {
  await page.getByRole("textbox", { name: "Scope pattern" }).fill(pattern);
  await userEvent.click(page.getByRole("button", { name: "Add", exact: true }));
}

describe("CoordinatorsSettings", () => {
  describe("the coordinator rows", () => {
    it("shows a profile's name, machine · login, model, scope chips and daily limit", async () => {
      using arranged = arrange();
      await using _screen = await render(arranged.ui);

      const row = rowOf(PERSONAL);
      await expect.element(row.getByText("Personal", { exact: true })).toBeVisible();
      await expect.element(row.getByText("devbox · biruk · Opus 5.5")).toBeVisible();
      expect(listItems("Scope")).toEqual(["github.com/mayberuk/*", "anything unmatched"]);
      await expect
        .element(row.getByRole("textbox", { name: "Daily limit in dollars" }))
        .toHaveValue("$60");
      for (const action of ["Edit", "Start fresh", "Remove…"]) {
        await expect.element(row.getByRole("button", { name: action, exact: true })).toBeEnabled();
      }
    });

    it("offers Create on an environment without a coordinator", async () => {
      using arranged = arrange();
      await using _screen = await render(arranged.ui);

      const row = rowOf(WORK);
      await expect.element(row.getByText("No coordinator")).toBeVisible();
      await expect.element(row.getByText("devbox · work")).toBeVisible();
      await expect.element(row.getByRole("button", { name: "Create" })).toBeEnabled();
      expect(row.getByRole("button", { name: "Remove…" }).elements()).toHaveLength(0);
    });
  });

  it.each([
    { width: 390, place: "above" },
    { width: 1280, place: "beside" },
  ])("shows where it runs $place its buttons in a $width px window", async ({ width, place }) => {
    using arranged = arrange();
    const { innerWidth, innerHeight } = window;
    await page.viewport(width, 844);
    try {
      await using _screen = await render(arranged.ui);
      const row = rowOf(PERSONAL);
      const value = row.getByText("devbox · biruk · Opus 5.5");
      await expect.element(value).toBeVisible();
      const text = value.element();
      const edit = row.getByRole("button", { name: "Edit" }).element().getBoundingClientRect();

      expect(text.scrollWidth).toBeLessThanOrEqual(text.clientWidth);
      if (place === "above") {
        expect(edit.top).toBeGreaterThanOrEqual(text.getBoundingClientRect().bottom);
      } else {
        expect(edit.left).toBeGreaterThanOrEqual(text.getBoundingClientRect().right);
      }
    } finally {
      await page.viewport(innerWidth, innerHeight);
    }
  });

  describe("creating a coordinator", () => {
    it("calls create with the chosen name, scope, provider, model and budget and shows the new row", async () => {
      using arranged = arrange();
      harness.create.mockImplementation(async () => {
        harness.publish(
          WORK,
          withProfile({
            name: "Work",
            scope: { patterns: ["gitlab.sezzle.com/*", "MOBILE-*"], unmatched: false },
            providerInstanceId: "codex",
            model: "gpt-6-mini",
            dailyBudgetUsd: 40,
            createdAt: GENERATED_AT,
          }),
        );
        return accepted();
      });
      await using _screen = await render(arranged.ui);

      await userEvent.click(rowOf(WORK).getByRole("button", { name: "Create" }));
      await fillCreateDialog({ name: "  Work  " });
      await userEvent.click(page.getByRole("combobox", { name: "Provider" }));
      await userEvent.click(page.getByRole("option", { name: "Codex" }));
      await userEvent.click(page.getByRole("combobox", { name: "Model" }));
      await userEvent.click(page.getByRole("option", { name: "GPT-6 mini" }));
      await addPattern("gitlab.sezzle.com/*");
      await addPattern("MOBILE-*");
      await userEvent.click(page.getByRole("switch", { name: "Anything unmatched" }));
      await userEvent.click(page.getByRole("button", { name: "Create", exact: true }).last());

      expect(harness.create).toHaveBeenCalledExactlyOnceWith({
        environmentId: WORK,
        input: {
          name: "Work",
          scope: { patterns: ["gitlab.sezzle.com/*", "MOBILE-*"], unmatched: false },
          providerInstanceId: "codex",
          model: "gpt-6-mini",
          dailyBudgetUsd: 40,
        },
      });
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      const row = rowOf(WORK);
      await expect.element(row.getByText("Work", { exact: true })).toBeVisible();
      await expect.element(row.getByText("devbox · work · GPT-6 mini")).toBeVisible();
      expect(harness.refresh).not.toHaveBeenCalled();
    });

    it("defaults to the first provider's default model with anything unmatched on", async () => {
      using arranged = arrange();
      harness.create.mockResolvedValue(accepted());
      await using _screen = await render(arranged.ui);

      await userEvent.click(rowOf(WORK).getByRole("button", { name: "Create" }));
      await fillCreateDialog();
      await userEvent.click(page.getByRole("button", { name: "Create", exact: true }).last());

      expect(harness.create).toHaveBeenCalledExactlyOnceWith({
        environmentId: WORK,
        input: {
          name: "Work",
          scope: { patterns: [], unmatched: true },
          providerInstanceId: "claudeAgent",
          model: "claude-haiku-5-5",
          dailyBudgetUsd: 40,
        },
      });
    });

    it("keeps the dialog open with the server's error and the typed values when create fails", async () => {
      using arranged = arrange();
      harness.create.mockResolvedValue(refused("A coordinator already exists on this login."));
      await using _screen = await render(arranged.ui);

      await userEvent.click(rowOf(WORK).getByRole("button", { name: "Create" }));
      const dialog = await fillCreateDialog();
      await userEvent.click(dialog.getByRole("button", { name: "Create", exact: true }));

      await expect
        .element(dialog.getByRole("alert"))
        .toHaveTextContent("A coordinator already exists on this login.");
      await expect.element(dialog.getByLabelText("Name", { exact: true })).toHaveValue("Work");
      await expect
        .element(dialog.getByRole("button", { name: "Create", exact: true }))
        .toBeEnabled();
      expect(harness.refresh).not.toHaveBeenCalled();
    });

    it("re-reads the feed and closes when the create reply is lost", async () => {
      using arranged = arrange();
      harness.create.mockResolvedValue(lostReply);
      await using _screen = await render(arranged.ui);

      await userEvent.click(rowOf(WORK).getByRole("button", { name: "Create" }));
      const dialog = await fillCreateDialog();
      await userEvent.click(dialog.getByRole("button", { name: "Create", exact: true }));

      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      expect(harness.refresh).toHaveBeenCalledExactlyOnceWith(WORK);
    });

    it("will not create without a name or with a budget of zero", async () => {
      using arranged = arrange();
      await using _screen = await render(arranged.ui);

      await userEvent.click(rowOf(WORK).getByRole("button", { name: "Create" }));
      const dialog = await fillCreateDialog({ name: "   ", budget: "10" });
      const create = dialog.getByRole("button", { name: "Create", exact: true });
      await expect.element(create).toBeDisabled();
      await dialog.getByLabelText("Name", { exact: true }).fill("Work");
      await dialog.getByLabelText("Daily budget (USD)").fill("0");
      await expect.element(create).toBeDisabled();
      await dialog.getByLabelText("Daily budget (USD)").fill("0.5");
      await expect.element(create).toBeEnabled();
      expect(harness.create).not.toHaveBeenCalled();
    });
  });

  describe("scope chips", () => {
    it("adds patterns, removes one by its chip, refuses a malformed one and sends what is left", async () => {
      using arranged = arrange();
      harness.create.mockResolvedValue(accepted());
      await using _screen = await render(arranged.ui);

      await userEvent.click(rowOf(WORK).getByRole("button", { name: "Create" }));
      await fillCreateDialog();
      await addPattern("github.com/mayberuk/*");
      await page.getByRole("textbox", { name: "Scope pattern" }).fill("MOBILE-*");
      await userEvent.keyboard("{Enter}");
      expect(listItems("Scope patterns")).toEqual(["github.com/mayberuk/*", "MOBILE-*"]);

      await userEvent.click(page.getByRole("button", { name: "Remove github.com/mayberuk/*" }));
      expect(listItems("Scope patterns")).toEqual(["MOBILE-*"]);

      await addPattern("not a pattern");
      await expect
        .element(page.getByRole("dialog").getByRole("alert"))
        .toHaveTextContent(
          "Use a repository like github.com/owner/* or a ticket key like MOBILE-*.",
        );
      expect(listItems("Scope patterns")).toEqual(["MOBILE-*"]);

      await userEvent.click(page.getByRole("button", { name: "Create", exact: true }).last());
      expect(harness.create.mock.calls[0]?.[0].input.scope).toEqual({
        patterns: ["MOBILE-*"],
        unmatched: true,
      });
    });
  });

  describe("editing a coordinator", () => {
    it("opens with the profile's values, offers no provider, model or limit, and saves name and scope", async () => {
      using arranged = arrange();
      harness.update.mockResolvedValue(accepted(PERSONAL_PROFILE));
      await using _screen = await render(arranged.ui);

      await userEvent.click(rowOf(PERSONAL).getByRole("button", { name: "Edit" }));
      const dialog = page.getByRole("dialog");
      await expect.element(dialog.getByRole("heading", { name: "Edit Personal" })).toBeVisible();
      await expect.element(dialog.getByLabelText("Name", { exact: true })).toHaveValue("Personal");
      expect(dialog.getByRole("combobox").elements()).toHaveLength(0);
      expect(dialog.getByLabelText("Daily budget (USD)").elements()).toHaveLength(0);
      await dialog.getByLabelText("Name", { exact: true }).fill("Home");
      await userEvent.click(dialog.getByRole("button", { name: "Save" }));

      expect(harness.update).toHaveBeenCalledExactlyOnceWith({
        environmentId: PERSONAL,
        input: {
          name: "Home",
          scope: { patterns: ["github.com/mayberuk/*"], unmatched: true },
        },
      });
      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
    });
  });

  describe("removing a coordinator", () => {
    it("says what happens, removes after confirming and then offers Create on that row", async () => {
      using arranged = arrange();
      harness.remove.mockImplementation(async () => {
        harness.publish(PERSONAL, live());
        return accepted({ released: 3, supersededCalls: 1 });
      });
      await using _screen = await render(arranged.ui);

      await userEvent.click(rowOf(PERSONAL).getByRole("button", { name: "Remove…" }));
      const dialog = page.getByRole("alertdialog");
      await expect.element(dialog.getByRole("heading", { name: "Remove Personal?" })).toBeVisible();
      expect(
        dialog
          .getByRole("listitem")
          .elements()
          .map((item) => item.textContent),
      ).toEqual([
        "Its threads are released and its open calls close.",
        "Its chat moves to Settled.",
        "Permissions and what it remembers stay. You can create a coordinator here again.",
      ]);
      expect(harness.remove).not.toHaveBeenCalled();
      await userEvent.click(dialog.getByRole("button", { name: "Remove" }));

      expect(harness.remove).toHaveBeenCalledExactlyOnceWith({
        environmentId: PERSONAL,
        input: {},
      });
      await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
      const row = rowOf(PERSONAL);
      await expect.element(row.getByText("No coordinator")).toBeVisible();
      await expect.element(row.getByRole("button", { name: "Create" })).toBeEnabled();
    });

    it("sends nothing when the confirmation is cancelled", async () => {
      using arranged = arrange();
      await using _screen = await render(arranged.ui);

      await userEvent.click(rowOf(PERSONAL).getByRole("button", { name: "Remove…" }));
      await userEvent.click(page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }));

      await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
      expect(harness.remove).not.toHaveBeenCalled();
      await expect.element(rowOf(PERSONAL).getByText("Personal", { exact: true })).toBeVisible();
    });

    it("keeps the confirmation open with the error when remove fails", async () => {
      using arranged = arrange();
      harness.remove.mockResolvedValue(refused("The coordinator run is still active."));
      await using _screen = await render(arranged.ui);

      await userEvent.click(rowOf(PERSONAL).getByRole("button", { name: "Remove…" }));
      const dialog = page.getByRole("alertdialog");
      await userEvent.click(dialog.getByRole("button", { name: "Remove" }));

      await expect
        .element(dialog.getByRole("alert"))
        .toHaveTextContent("The coordinator run is still active.");
      await expect.element(dialog.getByRole("button", { name: "Remove" })).toBeEnabled();
      expect(harness.refresh).not.toHaveBeenCalled();
    });

    it("re-reads the feed and shows the row as it now is when the remove reply is lost", async () => {
      using arranged = arrange();
      harness.remove.mockResolvedValue(lostReply);
      harness.refresh.mockImplementation((id: EnvironmentId) => harness.publish(id, live()));
      await using _screen = await render(arranged.ui);

      await userEvent.click(rowOf(PERSONAL).getByRole("button", { name: "Remove…" }));
      await userEvent.click(page.getByRole("alertdialog").getByRole("button", { name: "Remove" }));

      await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
      expect(harness.refresh).toHaveBeenCalledExactlyOnceWith(PERSONAL);
      await expect.element(rowOf(PERSONAL).getByText("No coordinator")).toBeVisible();
    });
  });

  describe("starting a coordinator fresh", () => {
    it("confirms in one line, calls start fresh and keeps the row", async () => {
      using arranged = arrange();
      harness.startFresh.mockResolvedValue(accepted({ threadId: "thread-Personal" }));
      await using _screen = await render(arranged.ui);

      await userEvent.click(rowOf(PERSONAL).getByRole("button", { name: "Start fresh" }));
      const dialog = page.getByRole("alertdialog");
      await expect
        .element(dialog.getByRole("heading", { name: "Start Personal fresh?" }))
        .toBeVisible();
      expect(harness.startFresh).not.toHaveBeenCalled();
      await userEvent.click(dialog.getByRole("button", { name: "Start fresh" }));

      expect(harness.startFresh).toHaveBeenCalledExactlyOnceWith({
        environmentId: PERSONAL,
        input: {},
      });
      await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
      await expect.element(rowOf(PERSONAL).getByText("Personal", { exact: true })).toBeVisible();
      expect(rowOf(PERSONAL).getByRole("alert").elements()).toHaveLength(0);
    });

    it("shows the refusal on the row when start fresh fails", async () => {
      using arranged = arrange();
      harness.startFresh.mockResolvedValue(refused("The coordinator thread is missing."));
      await using _screen = await render(arranged.ui);

      await userEvent.click(rowOf(PERSONAL).getByRole("button", { name: "Start fresh" }));
      await userEvent.click(
        page.getByRole("alertdialog").getByRole("button", { name: "Start fresh" }),
      );

      await expect
        .element(rowOf(PERSONAL).getByRole("alert"))
        .toHaveTextContent("The coordinator thread is missing.");
      expect(harness.refresh).not.toHaveBeenCalled();
    });

    it("re-reads the feed when the start fresh reply is lost", async () => {
      using arranged = arrange();
      harness.startFresh.mockResolvedValue(lostReply);
      await using _screen = await render(arranged.ui);

      await userEvent.click(rowOf(PERSONAL).getByRole("button", { name: "Start fresh" }));
      await userEvent.click(
        page.getByRole("alertdialog").getByRole("button", { name: "Start fresh" }),
      );

      await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
      expect(harness.refresh).toHaveBeenCalledExactlyOnceWith(PERSONAL);
      expect(rowOf(PERSONAL).getByRole("alert").elements()).toHaveLength(0);
    });
  });

  describe("loading and failure", () => {
    it("shows skeleton rows while the feeds load, then the reason with Retry when one fails", async () => {
      const retry = vi.fn();
      using arranged = arrange({
        feeds: [
          [PERSONAL, { kind: "loading" }],
          [WORK, { kind: "loading" }],
        ],
      });
      await using screen = await render(arranged.ui);

      expect(screen.container.querySelectorAll("#coordinators [data-skeleton-row]")).toHaveLength(
        2,
      );
      expect(screen.container.querySelectorAll("[data-coordinator-row]")).toHaveLength(0);

      await act(() => {
        harness.publish(PERSONAL, { kind: "failed", detail: "Socket closed", retry });
        harness.publish(WORK, live());
      });

      expect(screen.container.querySelectorAll("#coordinators [data-skeleton-row]")).toHaveLength(
        0,
      );
      const row = rowOf(PERSONAL);
      await expect.element(row.getByRole("alert")).toHaveTextContent("Socket closed");
      await userEvent.click(row.getByRole("button", { name: "Retry" }));
      expect(retry).toHaveBeenCalledOnce();
    });

    it("shows a skeleton row until the environment list is ready and for an environment still connecting", async () => {
      using arranged = arrange({
        environments: [environment(PERSONAL, "biruk", "connecting")],
        feeds: [],
        isReady: false,
      });
      await using screen = await render(arranged.ui);

      expect(screen.container.querySelectorAll("#coordinators [data-skeleton-row]")).toHaveLength(
        1,
      );
      expect(page.getByText("No server connected").elements()).toHaveLength(0);
    });

    it("says why the coordinator feed is unavailable and offers Retry", async () => {
      const retry = vi.fn();
      using arranged = arrange({
        environments: [environment(PERSONAL, "biruk")],
        feeds: [[PERSONAL, { kind: "unavailable", reason: "not-supported", retry }]],
      });
      await using _screen = await render(arranged.ui);

      const row = rowOf(PERSONAL);
      await expect
        .element(row.getByRole("alert"))
        .toHaveTextContent("This server has no coordinator.");
      await userEvent.click(row.getByRole("button", { name: "Retry" }));
      expect(retry).toHaveBeenCalledOnce();
    });

    it("shows the connect-a-server hint instead of rows when no server is connected", async () => {
      using arranged = arrange({
        environments: [environment(PERSONAL, "biruk", "offline")],
        feeds: [],
      });
      await using screen = await render(arranged.ui);

      await expect.element(page.getByText("No server connected")).toBeVisible();
      await expect
        .element(page.getByRole("link", { name: "Connect a server" }))
        .toHaveAttribute("href", "/settings/connections");
      expect(screen.container.querySelectorAll("[data-coordinator-row]")).toHaveLength(0);
    });
  });

  describe("the page", () => {
    it("shows Chief first and then each workspace's coordinator", async () => {
      using arranged = arrange();
      await using _screen = await render(arranged.ui);

      await expect.element(page.getByRole("heading", { level: 2, name: "Chief" })).toBeVisible();
      expect(
        page
          .getByRole("heading", { level: 2 })
          .elements()
          .map((heading) => heading.textContent),
      ).toEqual(["Chief", "Watcher", "Personal", "Coordinator"]);
      for (const name of [
        "Use Chief",
        "Hold agents' messages",
        "May change settings and connections",
        "Coordinate this workspace",
        "Start and stop its own drivers",
        "Answer its drivers' questions",
        "Open draft pull requests",
        "Merge when checks pass",
        "Go 25% over a plan's cost",
        "Restart RuCode and stop stuck jobs",
      ]) {
        await expect.element(page.getByRole("switch", { name })).toBeInTheDocument();
      }
      await expect
        .element(
          page.getByText(
            "Secrets, posts in your name, making a repository public, merges anywhere else",
          ),
        )
        .toBeVisible();
    });

    it("offers to set Chief up when there is none", async () => {
      using arranged = arrange({ chief: null });
      await using _screen = await render(arranged.ui);

      await expect
        .element(page.getByRole("link", { name: "Set up" }))
        .toHaveAttribute("href", "/chief");
      expect(page.getByRole("switch", { name: "Use Chief" }).elements()).toHaveLength(0);
      expect(page.getByRole("heading", { name: "List of promises" }).elements()).toHaveLength(0);
    });
  });

  describe("Chief", () => {
    it("saves each switch at once and keeps the pressed position", async () => {
      using arranged = arrange();
      harness.updateChief.mockResolvedValue(accepted());
      await using _screen = await render(arranged.ui);

      const may = page.getByRole("switch", { name: "May change settings and connections" });
      await userEvent.click(may);

      expect(harness.updateChief).toHaveBeenCalledExactlyOnceWith({
        environmentId: PERSONAL,
        input: { maySettings: false },
      });
      await expect.element(may).not.toBeChecked();
    });

    it("returns a switch to where it was, with the reason, when saving fails", async () => {
      using arranged = arrange();
      harness.updateChief.mockResolvedValue(refused("Chief could not be saved."));
      await using _screen = await render(arranged.ui);

      const use = page.getByRole("switch", { name: "Use Chief" });
      await userEvent.click(use);

      await expect.element(page.getByRole("alert")).toHaveTextContent("Chief could not be saved.");
      await expect.element(use).toBeChecked();
    });

    it("defaults to holding messages, restores the switch after a refusal, and can retry on a phone", async () => {
      using arranged = arrange();
      harness.updateChief
        .mockResolvedValueOnce(refused("Could not save message delivery."))
        .mockResolvedValueOnce(accepted());
      const { innerWidth, innerHeight } = window;
      await page.viewport(390, 844);
      try {
        await using _screen = await render(arranged.ui);
        const hold = page.getByRole("switch", { name: "Hold agents' messages" });
        await expect.element(hold).toBeChecked();
        await expect
          .element(
            page.getByText(
              "Delivered together every 5 minutes. Updates that need nothing from you stay folded.",
            ),
          )
          .toBeVisible();

        await userEvent.click(hold);
        await expect
          .element(page.getByRole("alert"))
          .toHaveTextContent("Could not save message delivery.");
        await expect.element(hold).toBeChecked();

        await userEvent.click(hold);
        await expect.element(hold).not.toBeChecked();
        expect(harness.updateChief.mock.calls).toEqual([
          [{ environmentId: PERSONAL, input: { quiet: false } }],
          [{ environmentId: PERSONAL, input: { quiet: false } }],
        ]);
      } finally {
        await page.viewport(innerWidth, innerHeight);
      }
    });

    describe("the list of promises", () => {
      const choice = () => page.getByRole("combobox", { name: "List of promises" });
      const option = (name: string) => page.getByRole("option", { name, exact: true });
      const description = "In a trial it answers when you ask. Its warnings are only logged.";

      it.each([
        ["Off", "off", "on", "On"],
        ["Trial", "trial", "off", "Off"],
        ["On", "on", "trial", "Trial"],
      ] as const)(
        "saves %s on Chief's server and reads it after reload",
        async (label, mode, previous, previousLabel) => {
          using arranged = arrange({ chief: { promises: previous, environmentId: WORK } });
          const { chiefState } = arranged;
          const savedChief = chiefState.chief!;
          harness.updateChief.mockImplementation(async (request: unknown) => {
            expect(request).toEqual({ environmentId: WORK, input: { promises: mode } });
            const profile = { ...savedChief.profile, promises: mode };
            harness.chief = { ...chiefState, chief: { ...savedChief, profile } };
            return accepted(profile);
          });

          {
            await using _screen = await render(arranged.ui);
            await expect.element(choice()).toHaveTextContent(previousLabel);
            await userEvent.click(choice());
            await expect.element(option("Off")).toBeVisible();
            expect(
              page
                .getByRole("option")
                .elements()
                .map((item) => item.textContent?.trim()),
            ).toEqual(["Off", "Trial", "On"]);
            await userEvent.click(option(label));
            await expect.element(choice()).toHaveTextContent(label);
          }

          await using _reloaded = await render(arranged.ui);
          await expect.element(choice()).toHaveTextContent(label);
          expect(harness.updateChief).toHaveBeenCalledTimes(1);
        },
      );

      it("is disabled while Chief loads and defaults to Trial if no choice was stored", async () => {
        using arranged = arrange();
        harness.chief = { status: "loading" };
        await using screen = await render(arranged.ui);
        await expect.element(choice()).toBeDisabled();
        await expect.element(choice()).toHaveTextContent("Loading…");

        await act(() => harness.publishChief(arranged.chiefState));
        await expect.element(choice()).toBeEnabled();
        await expect.element(choice()).toHaveTextContent("Trial");
        await expect.element(screen.getByText(description, { exact: true })).toBeVisible();
        const hold = screen.getByRole("heading", { name: "Hold agents' messages" }).element();
        const row = choice().element().closest('[data-slot="settings-row"]');
        expect(hold.closest('[data-slot="settings-row"]')?.nextElementSibling).toBe(row);
        expect(harness.updateChief).not.toHaveBeenCalled();
      });

      it("shows the server running the list and keeps the choice usable at phone width", async () => {
        const listRunsOn =
          "devbox · sharedworkspacecoordinatorbackupforremotedevelopmentandtesting";
        const notice = `The list runs on ${listRunsOn}. This choice does nothing here.`;
        using arranged = arrange({ chief: { promises: "off", listRunsOn } });
        const { innerWidth, innerHeight } = window;
        await page.viewport(390, 844);
        try {
          await using screen = await render(arranged.ui);
          const details = screen.getByText(notice, { exact: true });
          await expect.element(details).toBeVisible();
          const text = details.element().closest("p")!;
          expect(text.scrollWidth).toBeLessThanOrEqual(text.clientWidth);
          expect(screen.getByText(description, { exact: true }).elements()).toHaveLength(0);
          await expect.element(choice()).toBeEnabled();
          await expect.element(choice()).toHaveTextContent("Off");
          await userEvent.click(choice());
          await expect.element(option("On")).toBeVisible();
        } finally {
          await page.viewport(innerWidth, innerHeight);
        }
      });

      it("restores the stored choice with an inline error and allows a retry", async () => {
        using arranged = arrange({ chief: { promises: "off" } });
        const refusal = "Chief could not save the list setting.";
        const request = { environmentId: PERSONAL, input: { promises: "on" } };
        harness.updateChief
          .mockImplementationOnce(async (input: unknown) => {
            expect(input).toEqual(request);
            return AsyncResult.failure(
              Cause.fail(new ChiefError({ reason: "store-failed", detail: refusal })),
            );
          })
          .mockImplementationOnce(async (input: unknown) => {
            expect(input).toEqual(request);
            return accepted();
          });
        await using _screen = await render(arranged.ui);
        await userEvent.click(choice());
        await userEvent.click(option("On"));

        const row = within(choice().element().closest('[data-slot="settings-row"]')!);
        const error = row.getByRole("alert");
        await expect.element(error).toHaveTextContent(refusal);
        await expect.element(choice()).toHaveTextContent("Off");
        await expect.element(choice()).toBeEnabled();

        await userEvent.click(choice());
        await userEvent.click(option("On"));
        await expect.element(choice()).toHaveTextContent("On");
        await expect.element(error).not.toBeInTheDocument();
        expect(harness.updateChief.mock.calls).toEqual([[request], [request]]);
      });

      it("keeps an unknown save disabled until a fresh profile arrives on reconnect", async () => {
        using arranged = arrange({ chief: { promises: "off" } });
        const { chiefState } = arranged;
        const savedChief = chiefState.chief!;
        harness.updateChief.mockImplementation(async (input: unknown) => {
          expect(input).toEqual({ environmentId: PERSONAL, input: { promises: "on" } });
          return lostReply;
        });
        await using screen = await render(arranged.ui);
        await userEvent.click(choice());
        await userEvent.click(option("On"));
        await expect.element(choice()).toBeDisabled();
        await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();

        await act(() =>
          harness.publishChief({ ...chiefState, chief: { ...savedChief, connected: false } }),
        );
        await expect.element(choice()).toBeDisabled();

        await act(() => harness.publishChief(chiefState));
        await expect.element(choice()).toBeDisabled();

        await act(() =>
          harness.publishChief({
            ...chiefState,
            chief: { ...savedChief, profile: { ...savedChief.profile } },
          }),
        );
        await expect.element(choice()).toBeEnabled();
        await expect.element(choice()).toHaveTextContent("Off");
        expect(harness.updateChief).toHaveBeenCalledTimes(1);
      });
    });

    it("saves when it notifies", async () => {
      using arranged = arrange();
      harness.updateChief.mockResolvedValue(accepted());
      await using _screen = await render(arranged.ui);

      await userEvent.click(page.getByRole("combobox", { name: "Notifications" }));
      await userEvent.click(page.getByRole("option", { name: "Never" }));

      expect(harness.updateChief).toHaveBeenCalledExactlyOnceWith({
        environmentId: PERSONAL,
        input: { notify: "never" },
      });
    });

    it.each([1280, 280])(
      "shows the whole notification choice in a %ipx window, however long it is",
      async (width) => {
        using arranged = arrange({ chief: { notify: "questions-and-ready" } });
        const { innerWidth, innerHeight } = window;
        await page.viewport(width, 844);
        try {
          await using _screen = await render(arranged.ui);
          const choice = page.getByText("For questions and ready work", { exact: true });
          await expect.element(choice).toBeVisible();
          const value = choice.element();
          expect(value.scrollWidth).toBeLessThanOrEqual(value.clientWidth);

          value.textContent = "For questions, and for finished work that is ready for you to try";
          expect(value.scrollWidth).toBeLessThanOrEqual(value.clientWidth);
        } finally {
          await page.viewport(innerWidth, innerHeight);
        }
      },
    );

    it.each([
      [
        "11 PM to 8 AM",
        {
          phoneQuietHoursEnabled: true,
          phoneQuietHoursFrom: "23:00",
          phoneQuietHoursTo: "08:00",
        },
      ],
      ["Off", { phoneQuietHoursEnabled: false }],
    ])("writes quiet hours %s to Chief's server", async (option, patch) => {
      using arranged = arrange();
      harness.writeSettings.mockResolvedValue(accepted());
      await using _screen = await render(arranged.ui);

      const hours = page.getByRole("combobox", { name: "Quiet hours" });
      await expect.element(hours).toHaveTextContent("10 PM to 7 AM");
      await userEvent.click(hours);
      await userEvent.click(page.getByRole("option", { name: option }));

      expect(harness.writeSettings).toHaveBeenCalledExactlyOnceWith({
        environmentId: PERSONAL,
        input: { patch },
      });
    });

    it("disables its switches and keeps its values while its server is offline", async () => {
      using arranged = arrange({ chief: { connected: false } });
      await using _screen = await render(arranged.ui);

      for (const name of [
        "Use Chief",
        "Hold agents' messages",
        "May change settings and connections",
      ]) {
        const control = page.getByRole("switch", { name });
        await expect.element(control).toBeChecked();
        await expect.element(control).toBeDisabled();
      }
      const promises = page.getByRole("combobox", { name: "List of promises" });
      await expect.element(promises).toHaveTextContent("Trial");
      await expect.element(promises).toBeDisabled();
    });
  });

  describe("turning a coordinator off and on", () => {
    it("sends the switch at once", async () => {
      using arranged = arrange();
      harness.switchOn.mockResolvedValue(accepted());
      await using _screen = await render(arranged.ui);

      const coordinate = page.getByRole("switch", { name: "Coordinate this workspace" });
      await userEvent.click(coordinate);

      expect(harness.switchOn).toHaveBeenCalledExactlyOnceWith({
        environmentId: PERSONAL,
        input: { on: false },
      });
      await expect.element(coordinate).not.toBeChecked();
    });

    it("shows the next snapshot's value when the outcome is unknown", async () => {
      using arranged = arrange();
      harness.switchOn.mockResolvedValue(lostReply);
      await using _screen = await render(arranged.ui);

      const coordinate = page.getByRole("switch", { name: "Coordinate this workspace" });
      await userEvent.click(coordinate);
      expect(harness.refresh).toHaveBeenCalledExactlyOnceWith(PERSONAL);
      expect(page.getByRole("alert").elements()).toHaveLength(0);

      await act(() => {
        harness.publish(PERSONAL, withProfile(PERSONAL_PROFILE));
      });

      await expect.element(coordinate).toBeChecked();
      await expect.element(coordinate).toBeEnabled();
    });
  });

  describe("what it may do without asking", () => {
    const press = async (name: string) => {
      await userEvent.click(page.getByRole("switch", { name }));
    };
    const sent = () =>
      harness.grant.mock.calls.map(([call]) => [call.input.action, call.input.enabled]);
    const arrangeGrant = (grant: ReadonlyArray<GrantEntry>) => {
      const arranged = arrange({
        feeds: [[PERSONAL, withProfile(PERSONAL_PROFILE, 38, { grant })]],
        environments: [environment(PERSONAL, "biruk")],
      });
      harness.grant.mockResolvedValue(accepted());
      return arranged;
    };

    it("names the release while merging is off, and turns both back on", async () => {
      using arranged = arrangeGrant([
        entry("merge", false, { repositories: ["github.com/mayberuk/cc-plugins"] }),
        entry("publish", false, { repositories: ["github.com/mayberuk/rucode"] }),
      ]);
      await using _screen = await render(arranged.ui);

      await expect.element(page.getByText("cc-plugins · also releases rucode")).toBeVisible();
      await press("Merge when checks pass");

      expect(sent()).toEqual([
        ["merge", true],
        ["publish", true],
      ]);
    });

    it("turns releasing off together with merging", async () => {
      using arranged = arrangeGrant([
        entry("merge", true, { repositories: ["github.com/mayberuk/cc-plugins"] }),
        entry("publish", true, { repositories: ["github.com/mayberuk/rucode"] }),
      ]);
      await using _screen = await render(arranged.ui);

      await expect.element(page.getByText("cc-plugins · also releases rucode")).toBeVisible();
      await press("Merge when checks pass");

      expect(sent()).toEqual([
        ["merge", false],
        ["publish", false],
      ]);
    });

    it("covers both restarting and stopping stuck jobs with their one switch", async () => {
      using arranged = arrangeGrant([
        entry("restart-rucode", false),
        entry("stop-process", false),
        entry("start-driver", false),
      ]);
      await using _screen = await render(arranged.ui);

      await press("Restart RuCode and stop stuck jobs");

      expect(sent()).toEqual([
        ["restart-rucode", true],
        ["stop-process", true],
      ]);
    });

    it("sends the entry unchanged but for the switch, and goes back with the reason if refused", async () => {
      using arranged = arrangeGrant([entry("start-driver", true)]);
      harness.grant.mockResolvedValue(refused("Only you can change the grant."));
      await using _screen = await render(arranged.ui);

      await press("Start and stop its own drivers");

      expect(harness.grant).toHaveBeenCalledExactlyOnceWith({
        environmentId: PERSONAL,
        input: {
          id: "grant_start-driver",
          section: "without-asking",
          action: "start-driver",
          label: "start-driver",
          words: "as said",
          saidOn: "2026-12-12",
          limits: {},
          enabled: false,
        },
      });
      await expect
        .element(page.getByRole("alert"))
        .toHaveTextContent("Only you can change the grant.");
      await expect
        .element(page.getByRole("switch", { name: "Start and stop its own drivers" }))
        .toBeChecked();
    });
  });

  describe("the daily limit", () => {
    const limit = () => page.getByRole("textbox", { name: "Daily limit in dollars" });

    it("says an old limit does not stop work, and leaving its box sends nothing", async () => {
      using arranged = arrange();
      await using _screen = await render(arranged.ui);

      await expect.element(page.getByText("$60 a day, not stopping work")).toBeVisible();
      await userEvent.click(limit());
      await userEvent.tab();

      expect(harness.update).not.toHaveBeenCalled();
    });

    it("saves an old limit as it is, then reads as today's use", async () => {
      using arranged = arrange();
      harness.update.mockImplementation(async () => {
        harness.publish(PERSONAL, withProfile({ ...PERSONAL_PROFILE, limitStops: true }));
        return accepted();
      });
      await using _screen = await render(arranged.ui);

      await userEvent.click(page.getByRole("button", { name: "Save", exact: true }));

      expect(harness.update).toHaveBeenCalledExactlyOnceWith({
        environmentId: PERSONAL,
        input: { dailyBudgetUsd: 60 },
      });
      await expect.element(page.getByText("$38 used today")).toBeVisible();
      expect(page.getByText("$60 a day, not stopping work").elements()).toHaveLength(0);
    });

    it("saves a new amount on Enter and keeps the old one with the reason if refused", async () => {
      using arranged = arrange({
        feeds: [[PERSONAL, withProfile({ ...PERSONAL_PROFILE, limitStops: true })]],
      });
      harness.update.mockResolvedValue(refused("The limit was not saved."));
      await using _screen = await render(arranged.ui);

      await limit().fill("150");
      await userEvent.keyboard("{Enter}");

      expect(harness.update).toHaveBeenCalledExactlyOnceWith({
        environmentId: PERSONAL,
        input: { dailyBudgetUsd: 150 },
      });
      await expect.element(page.getByRole("alert")).toHaveTextContent("The limit was not saved.");
      await expect.element(limit()).toHaveValue("$60");
    });

    it("ignores zero", async () => {
      using arranged = arrange();
      await using _screen = await render(arranged.ui);

      await limit().fill("0");
      await userEvent.keyboard("{Enter}");

      expect(harness.update).not.toHaveBeenCalled();
      await expect.element(limit()).toHaveValue("$60");
    });
  });

  describe("what they remember", () => {
    const remembering = (standingOrders: ReadonlyArray<StandingOrder>) =>
      arrange({
        environments: [environment(PERSONAL, "biruk")],
        feeds: [[PERSONAL, withProfile(PERSONAL_PROFILE, 38, { standingOrders })]],
      });
    const coordinator = () => rowOf(PERSONAL);

    it("shows only Add when nothing is remembered", async () => {
      using arranged = remembering([]);
      await using _screen = await render(arranged.ui);

      await expect.element(coordinator().getByRole("button", { name: "Add" })).toBeVisible();
      expect(page.getByRole("list", { name: "Remembered" }).elements()).toHaveLength(0);
      expect(page.getByRole("button", { name: "Forget" }).elements()).toHaveLength(0);
    });

    it("forgets a coordinator's order and brings the same one back with Undo", async () => {
      using arranged = remembering([order("Ask in one message")]);
      harness.retire.mockImplementation(async () => {
        harness.publish(PERSONAL, withProfile(PERSONAL_PROFILE));
        return accepted();
      });
      harness.upsertOrder.mockResolvedValue(accepted());
      await using _screen = await render(arranged.ui);

      await userEvent.click(coordinator().getByRole("button", { name: "Forget" }));

      expect(harness.retire).toHaveBeenCalledExactlyOnceWith({
        environmentId: PERSONAL,
        input: { id: "order_Ask in one message" },
      });
      await expect.element(coordinator().getByRole("button", { name: "Undo" })).toBeVisible();
      await userEvent.click(coordinator().getByRole("button", { name: "Undo" }));

      expect(harness.upsertOrder).toHaveBeenCalledExactlyOnceWith({
        environmentId: PERSONAL,
        input: {
          id: "order_Ask in one message",
          text: "Ask in one message",
          scope: { kind: "all-overseen" },
        },
      });
    });

    it("adds what was typed", async () => {
      using arranged = remembering([]);
      harness.upsertOrder.mockResolvedValue(accepted());
      await using _screen = await render(arranged.ui);

      await userEvent.click(coordinator().getByRole("button", { name: "Add" }));
      await page.getByRole("textbox", { name: "Something to remember" }).fill("  Use helpers  ");
      await userEvent.keyboard("{Enter}");

      expect(harness.upsertOrder).toHaveBeenCalledExactlyOnceWith({
        environmentId: PERSONAL,
        input: { text: "Use helpers", scope: { kind: "all-overseen" } },
      });
    });

    it("forgets one of Chief's memories and remembers it again for the same workspace", async () => {
      using arranged = arrange({
        chief: {
          memories: [
            {
              id: "memory-1",
              text: "No messages at night",
              at: GENERATED_AT,
              workspaceId: WORK,
              always: false,
            },
          ],
        },
      });
      harness.forget.mockResolvedValue(accepted());
      harness.remember.mockResolvedValue(accepted());
      await using _screen = await render(arranged.ui);

      await expect.element(page.getByText("Only in devbox · work")).toBeVisible();
      await userEvent.click(page.getByRole("button", { name: "Forget" }));
      expect(harness.forget).toHaveBeenCalledExactlyOnceWith({
        environmentId: PERSONAL,
        input: { memoryId: "memory-1" },
      });
      await userEvent.click(page.getByRole("button", { name: "Undo" }));

      expect(harness.remember).toHaveBeenCalledExactlyOnceWith({
        environmentId: PERSONAL,
        input: { text: "No messages at night", workspaceId: WORK },
      });
    });

    it.each([
      { width: 390, place: "under" },
      { width: 1280, place: "beside" },
    ])("puts the date $place the text in a $width px window", async ({ width, place }) => {
      const text =
        "Tidepool ships on Wednesdays, so never start anything risky there on a Tuesday.";
      using arranged = remembering([{ ...order(text), createdAt: "2026-03-04T12:00:00.000Z" }]);
      const { innerWidth, innerHeight } = window;
      await page.viewport(width, 844);
      try {
        await using _screen = await render(arranged.ui);
        await expect.element(page.getByText(text)).toBeVisible();
        const words = page.getByText(text).element().getBoundingClientRect();
        const date = page.getByText("Mar 4", { exact: true }).element().getBoundingClientRect();
        const list = page.getByRole("list", { name: "Remembered" }).element();

        if (place === "under") {
          expect(date.top).toBeGreaterThanOrEqual(words.bottom);
          expect(words.width).toBeCloseTo(list.clientWidth, 0);
        } else {
          expect(date.left).toBeGreaterThanOrEqual(words.right);
          expect(date.top).toBeLessThan(words.bottom);
        }
      } finally {
        await page.viewport(innerWidth, innerHeight);
      }
    });
  });

  describe("an offline server", () => {
    it("shows its last values and disables its switches", async () => {
      const lost = withProfile(PERSONAL_PROFILE, 38, { grant: [entry("start-driver", true)] });
      using arranged = arrange({
        environments: [environment(PERSONAL, "biruk", "offline")],
        feeds: [[PERSONAL, { ...lost, kind: "lost" } as CoordinatorFeed]],
        homes: [PERSONAL],
      });
      await using _screen = await render(arranged.ui);

      for (const name of ["Coordinate this workspace", "Start and stop its own drivers"]) {
        const control = page.getByRole("switch", { name });
        await expect.element(control).toBeChecked();
        await expect.element(control).toBeDisabled();
      }
      await expect
        .element(page.getByRole("textbox", { name: "Daily limit in dollars" }))
        .toBeDisabled();
    });
  });
});
