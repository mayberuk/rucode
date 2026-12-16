import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import {
  CoordinatorError,
  EnvironmentId,
  ThreadId,
  type CoordinatorProfile,
  type CoordinatorSnapshot,
  type ServerProvider,
  type StandingOrder,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { Atom, AsyncResult, AtomRegistry } from "effect/reactivity";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render, type Screen } from "../../../test/render";
import type { EnvironmentPresentation } from "~/state/environments";
import { localEnvironmentIdAtom } from "~/state/primaryEnvironment";
import type { CoordinatorFeed } from "../coordinator/coordinatorView.logic";
import { CoordinatorsSettings } from "./CoordinatorsSettings";
import { Route } from "../../routes/_chat.settings.coordinators";

const harness = vi.hoisted(() => ({
  environments: [] as Array<EnvironmentPresentation>,
  isReady: true,
  providers: new Map<EnvironmentId, ReadonlyArray<ServerProvider>>(),
  feeds: new Map<string, CoordinatorFeed>(),
  loading: { kind: "loading" } as CoordinatorFeed,
  listeners: new Set<() => void>(),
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
  ruleCommand: vi.fn(),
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
  const subscribe = (listener: () => void) => {
    harness.listeners.add(listener);
    return () => harness.listeners.delete(listener);
  };
  return {
    useCoordinatorFeed: (id: string | null) =>
      useSyncExternalStore(subscribe, () => harness.feeds.get(id ?? "") ?? harness.loading),
    useCoordinatorNow: () => harness.now,
    refreshCoordinatorFeed: harness.refresh,
  };
});

vi.mock("../../rpc/coordinator", () => ({
  createCoordinator: harness.create,
  updateCoordinator: harness.update,
  startCoordinatorFresh: harness.startFresh,
  removeCoordinator: harness.remove,
  setCoordinatorRuleEffect: harness.ruleCommand,
  snoozeCoordinatorRule: harness.ruleCommand,
  removeCoordinatorWatch: harness.ruleCommand,
  upsertCoordinatorStandingOrder: harness.ruleCommand,
  retireCoordinatorStandingOrder: harness.ruleCommand,
  upsertCoordinatorGrantEntry: harness.ruleCommand,
}));

vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => command,
}));

vi.mock("./MachinesSettings", () => ({ MachinesSettings: () => null }));

const PERSONAL = EnvironmentId.make("environment-personal");
const WORK = EnvironmentId.make("environment-work");
const NOW = new Date(2026, 11, 16, 12, 0);
const GENERATED_AT = NOW.toISOString();

const accepted = (value: unknown = undefined) => AsyncResult.success(value);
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

const withProfile = (profile: CoordinatorProfile, spentUsd = 38) =>
  live({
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
}: {
  environments?: Array<EnvironmentPresentation>;
  feeds?: Array<readonly [EnvironmentId, CoordinatorFeed]>;
  isReady?: boolean;
} = {}) {
  harness.environments = environments;
  harness.isReady = isReady;
  harness.now = NOW;
  harness.providers = new Map(environments.map(({ environmentId }) => [environmentId, PROVIDERS]));
  harness.feeds = new Map(feeds);
  harness.listeners.clear();
  const registry = AtomRegistry.make({ initialValues: [[localEnvironmentIdAtom, PERSONAL]] });
  return {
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
const rowOf = (screen: Screen, environmentId: EnvironmentId) => {
  const row = screen.container.querySelector(`[data-coordinator-row="${environmentId}"]`);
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
    it("shows a profile's name, machine · login, model, scope chips and today's spend against its budget", async () => {
      using arranged = arrange();
      await using screen = await render(arranged.ui);

      const row = rowOf(screen, PERSONAL);
      await expect.element(row.getByText("Personal", { exact: true })).toBeVisible();
      await expect.element(row.getByText("devbox · biruk · Opus 5.5")).toBeVisible();
      expect(listItems("Scope")).toEqual(["github.com/mayberuk/*", "anything unmatched"]);
      const meter = row.getByRole("meter", { name: "Today's spend" });
      await expect.element(meter).toHaveAttribute("aria-valuenow", "38");
      await expect.element(meter).toHaveAttribute("aria-valuemax", "60");
      await expect.element(row.getByText("$38 of $60 today")).toBeVisible();
      for (const action of ["Edit", "Start fresh", "Remove"]) {
        await expect.element(row.getByRole("button", { name: action, exact: true })).toBeEnabled();
      }
    });

    it("offers Create on an environment without a coordinator", async () => {
      using arranged = arrange();
      await using screen = await render(arranged.ui);

      const row = rowOf(screen, WORK);
      await expect.element(row.getByText("No coordinator")).toBeVisible();
      await expect.element(row.getByText("devbox · work")).toBeVisible();
      await expect.element(row.getByRole("button", { name: "Create" })).toBeEnabled();
      expect(row.getByRole("button", { name: "Remove" }).elements()).toHaveLength(0);
    });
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
      await using screen = await render(arranged.ui);

      await userEvent.click(rowOf(screen, WORK).getByRole("button", { name: "Create" }));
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
      const row = rowOf(screen, WORK);
      await expect.element(row.getByText("Work", { exact: true })).toBeVisible();
      await expect.element(row.getByText("devbox · work · GPT-6 mini")).toBeVisible();
      expect(harness.refresh).not.toHaveBeenCalled();
    });

    it("defaults to the first provider's default model with anything unmatched on", async () => {
      using arranged = arrange();
      harness.create.mockResolvedValue(accepted());
      await using screen = await render(arranged.ui);

      await userEvent.click(rowOf(screen, WORK).getByRole("button", { name: "Create" }));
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
      await using screen = await render(arranged.ui);

      await userEvent.click(rowOf(screen, WORK).getByRole("button", { name: "Create" }));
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
      await using screen = await render(arranged.ui);

      await userEvent.click(rowOf(screen, WORK).getByRole("button", { name: "Create" }));
      const dialog = await fillCreateDialog();
      await userEvent.click(dialog.getByRole("button", { name: "Create", exact: true }));

      await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
      expect(harness.refresh).toHaveBeenCalledExactlyOnceWith(WORK);
    });

    it("will not create without a name or with a budget of zero", async () => {
      using arranged = arrange();
      await using screen = await render(arranged.ui);

      await userEvent.click(rowOf(screen, WORK).getByRole("button", { name: "Create" }));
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
      await using screen = await render(arranged.ui);

      await userEvent.click(rowOf(screen, WORK).getByRole("button", { name: "Create" }));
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
    it("opens with the profile's values, offers no provider or model, and saves name, scope and budget", async () => {
      using arranged = arrange();
      harness.update.mockResolvedValue(accepted(PERSONAL_PROFILE));
      await using screen = await render(arranged.ui);

      await userEvent.click(rowOf(screen, PERSONAL).getByRole("button", { name: "Edit" }));
      const dialog = page.getByRole("dialog");
      await expect.element(dialog.getByRole("heading", { name: "Edit Personal" })).toBeVisible();
      await expect.element(dialog.getByLabelText("Name", { exact: true })).toHaveValue("Personal");
      await expect.element(dialog.getByLabelText("Daily budget (USD)")).toHaveValue(60);
      expect(dialog.getByRole("combobox").elements()).toHaveLength(0);
      await dialog.getByLabelText("Daily budget (USD)").fill("80");
      await userEvent.click(dialog.getByRole("button", { name: "Save" }));

      expect(harness.update).toHaveBeenCalledExactlyOnceWith({
        environmentId: PERSONAL,
        input: {
          name: "Personal",
          scope: { patterns: ["github.com/mayberuk/*"], unmatched: true },
          dailyBudgetUsd: 80,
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
      await using screen = await render(arranged.ui);

      await userEvent.click(rowOf(screen, PERSONAL).getByRole("button", { name: "Remove" }));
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
        "Permissions and rules stay. You can create a coordinator here again.",
      ]);
      expect(harness.remove).not.toHaveBeenCalled();
      await userEvent.click(dialog.getByRole("button", { name: "Remove" }));

      expect(harness.remove).toHaveBeenCalledExactlyOnceWith({
        environmentId: PERSONAL,
        input: {},
      });
      await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
      const row = rowOf(screen, PERSONAL);
      await expect.element(row.getByText("No coordinator")).toBeVisible();
      await expect.element(row.getByRole("button", { name: "Create" })).toBeEnabled();
    });

    it("sends nothing when the confirmation is cancelled", async () => {
      using arranged = arrange();
      await using screen = await render(arranged.ui);

      await userEvent.click(rowOf(screen, PERSONAL).getByRole("button", { name: "Remove" }));
      await userEvent.click(page.getByRole("alertdialog").getByRole("button", { name: "Cancel" }));

      await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
      expect(harness.remove).not.toHaveBeenCalled();
      await expect
        .element(rowOf(screen, PERSONAL).getByText("Personal", { exact: true }))
        .toBeVisible();
    });

    it("keeps the confirmation open with the error when remove fails", async () => {
      using arranged = arrange();
      harness.remove.mockResolvedValue(refused("The coordinator run is still active."));
      await using screen = await render(arranged.ui);

      await userEvent.click(rowOf(screen, PERSONAL).getByRole("button", { name: "Remove" }));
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
      await using screen = await render(arranged.ui);

      await userEvent.click(rowOf(screen, PERSONAL).getByRole("button", { name: "Remove" }));
      await userEvent.click(page.getByRole("alertdialog").getByRole("button", { name: "Remove" }));

      await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
      expect(harness.refresh).toHaveBeenCalledExactlyOnceWith(PERSONAL);
      await expect.element(rowOf(screen, PERSONAL).getByText("No coordinator")).toBeVisible();
    });
  });

  describe("starting a coordinator fresh", () => {
    it("confirms in one line, calls start fresh and keeps the row", async () => {
      using arranged = arrange();
      harness.startFresh.mockResolvedValue(accepted({ threadId: "thread-Personal" }));
      await using screen = await render(arranged.ui);

      await userEvent.click(rowOf(screen, PERSONAL).getByRole("button", { name: "Start fresh" }));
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
      await expect
        .element(rowOf(screen, PERSONAL).getByText("Personal", { exact: true }))
        .toBeVisible();
      expect(rowOf(screen, PERSONAL).getByRole("alert").elements()).toHaveLength(0);
    });

    it("shows the refusal on the row when start fresh fails", async () => {
      using arranged = arrange();
      harness.startFresh.mockResolvedValue(refused("The coordinator thread is missing."));
      await using screen = await render(arranged.ui);

      await userEvent.click(rowOf(screen, PERSONAL).getByRole("button", { name: "Start fresh" }));
      await userEvent.click(
        page.getByRole("alertdialog").getByRole("button", { name: "Start fresh" }),
      );

      await expect
        .element(rowOf(screen, PERSONAL).getByRole("alert"))
        .toHaveTextContent("The coordinator thread is missing.");
      expect(harness.refresh).not.toHaveBeenCalled();
    });

    it("re-reads the feed when the start fresh reply is lost", async () => {
      using arranged = arrange();
      harness.startFresh.mockResolvedValue(lostReply);
      await using screen = await render(arranged.ui);

      await userEvent.click(rowOf(screen, PERSONAL).getByRole("button", { name: "Start fresh" }));
      await userEvent.click(
        page.getByRole("alertdialog").getByRole("button", { name: "Start fresh" }),
      );

      await expect.element(page.getByRole("alertdialog")).not.toBeInTheDocument();
      expect(harness.refresh).toHaveBeenCalledExactlyOnceWith(PERSONAL);
      expect(rowOf(screen, PERSONAL).getByRole("alert").elements()).toHaveLength(0);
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
      const row = rowOf(screen, PERSONAL);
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
      await using screen = await render(arranged.ui);

      const row = rowOf(screen, PERSONAL);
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
      expect(page.getByRole("heading", { name: "Rules" }).elements()).toHaveLength(0);
    });
  });

  describe("rules and permissions", () => {
    it("shows the local environment's rules first and switches to another environment's", async () => {
      using arranged = arrange({
        feeds: [
          [
            PERSONAL,
            live({
              coordinatorThreadId: ThreadId.make("thread-Personal"),
              profile: PERSONAL_PROFILE,
              standingOrders: [order("Personal order")],
            }),
          ],
          [WORK, live({ standingOrders: [order("Work order")] })],
        ],
      });
      await using _screen = await render(arranged.ui);

      await expect.element(page.getByRole("heading", { level: 2, name: "Rules" })).toBeVisible();
      await expect
        .element(page.getByRole("heading", { level: 2, name: "Permissions" }))
        .toBeVisible();
      await expect.element(page.getByText("Personal order")).toBeVisible();
      expect(page.getByText("Work order").elements()).toHaveLength(0);

      await userEvent.click(page.getByRole("combobox", { name: "Environment" }));
      await userEvent.click(page.getByRole("option", { name: "devbox · work" }));

      await expect.element(page.getByText("Work order")).toBeVisible();
      expect(page.getByText("Personal order").elements()).toHaveLength(0);
    });

    it("opens on the linked environment's permissions, and a later link or the picker moves it", async () => {
      using arranged = arrange({
        feeds: [
          [PERSONAL, live({ standingOrders: [order("Personal order")] })],
          [WORK, live({ standingOrders: [order("Work order")] })],
        ],
      });
      // The real route options: they keep the server across the section hash being cleared.
      const root = createRootRoute();
      const router = createRouter({
        routeTree: root.addChildren([
          createRoute({
            getParentRoute: () => root,
            path: "/settings/coordinators",
            validateSearch: Route.options.validateSearch!,
            search: Route.options.search!,
            component: () => arranged.ui,
          }),
        ]),
        history: createMemoryHistory({
          initialEntries: [`/settings/coordinators?environment=${WORK}#coordinator-permissions`],
        }),
      });
      await using _screen = await render(<RouterProvider router={router} />, { router: false });

      await expect.element(page.getByText("Work order")).toBeVisible();
      await vi.waitFor(() => expect(document.activeElement?.id).toBe("coordinator-permissions"));
      await vi.waitFor(() => expect(router.state.location.hash).toBe(""));
      expect(router.state.location.search).toEqual({ environment: WORK });

      await act(() => router.navigate({ to: ".", search: { environment: PERSONAL } as never }));
      await expect.element(page.getByText("Personal order")).toBeVisible();

      await userEvent.click(page.getByRole("combobox", { name: "Environment" }));
      await userEvent.click(page.getByRole("option", { name: "devbox · work" }));
      await expect.element(page.getByText("Work order")).toBeVisible();
    });

    it("shows no other environment's permissions when the linked one is not connected", async () => {
      using arranged = arrange();
      await using _screen = await render(arranged.ui, {
        router: "/settings/coordinators?environment=environment-gone",
      });

      await expect.element(page.getByRole("combobox", { name: "Environment" })).toBeVisible();
      expect(page.getByRole("heading", { name: "Permissions" }).elements()).toHaveLength(0);
    });
  });
});
