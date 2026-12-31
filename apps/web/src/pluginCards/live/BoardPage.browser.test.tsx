import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  PluginCardError,
  type PluginBranchPlan,
  type PluginDispatchSummary,
  type PluginInitiativeBoard,
  type PluginInitiativePart,
  type PluginInitiativeWave,
  type PluginLiveState,
} from "@t3tools/contracts/pluginCards";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { RouterProvider } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { createContext, use } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { Badge } from "~/components/ui/badge";
import * as editorPreferences from "~/editorPreferences";
import * as pluginCardsRpc from "~/rpc/pluginCards";
import * as environments from "~/state/environments";
import { act, clickWithFakeTimers, fakeTimers, render } from "../../../test/render";
import { InitiativeBoard } from "./board/InitiativeBoard";
import { PartSheet } from "./board/PartSheet";
import * as liveAtoms from "./liveAtoms";
import type { InitiativeBoardView } from "./liveAtoms";
import {
  BoardEnvironments,
  ConnectedEnvironments,
  allowBoardActions,
  asOf,
  board,
  boardRouter,
  boardState,
  captureEdits,
  connectOnly,
  daysAgo,
  decision,
  environmentId,
  freshRegistry,
  labelEnvironments,
  liveInitiative,
  loadingEnvironment,
  minutesAgo,
  now,
  part,
  pinClock,
  placement,
  readyEnvironment,
  secondEnvironmentId,
  wave,
} from "../../../test/boardPageHarness";

import "~/index.css";

vi.mock(import("./liveAtoms"), { spy: true });
vi.mock(import("~/rpc/pluginCards"), { spy: true });
vi.mock(import("~/editorPreferences"), { spy: true });
vi.mock(import("~/state/environments"), { spy: true });

const mrUrl = "https://example.test/acme/app/-/merge_requests/12";

const SummaryBoardView = createContext<InitiativeBoardView>({
  status: "loading",
  board: null,
  needsYou: [],
});

function screenFor(view = board()) {
  return <InitiativeBoard environmentId={environmentId} view={view} now={now} />;
}

const dispatchSummary = {
  generatedAt: "2026-11-21T09:02:00Z",
  hub: { machine: "devbox", account: "operator" },
  isHub: true,
  attention: [
    {
      level: "urgent",
      kind: "needs-you",
      text: "Approve rollout",
      machine: "devbox",
      account: null,
    },
  ],
  allowance: [],
  pauseCandidates: [],
  counts: { needsYou: 1, openPairs: 2, running: 3, queued: 4 },
  machines: [],
} satisfies PluginDispatchSummary;

it("adds the summary above the lanes when the first connected live-state snapshot arrives", async () => {
  const devbox = EnvironmentId.make("summary-stream");
  using _connected = connectOnly(devbox);
  using _registry = freshRegistry();
  const source = Atom.make<AsyncResult.AsyncResult<PluginLiveState, never>>(AsyncResult.initial());
  using _liveState = vi.spyOn(pluginCardsRpc, "pluginLiveStateAtomFamily").mockReturnValue(source);
  const router = boardRouter("/board");
  await using screen = await render(
    <RegistryContext value={_registry.registry}>
      <RouterProvider router={router} />
    </RegistryContext>,
    { router: false },
  );
  const section = screen.getByRole("region", { name: "Dispatch summary" });
  await vi.waitFor(() => {
    expect(screen.container.querySelector('[aria-busy="true"]')).toBeVisible();
  });
  expect(section.elements()).toHaveLength(0);

  const live = readyEnvironment(devbox, [liveInitiative("rollout", "Rollout")], {
    summary: {
      ...dispatchSummary,
      allowance: [
        {
          accountUuid: "team",
          organizationName: "Team",
          usedPercentage: 76,
          resetsAt: null,
          forecast: "runs-out",
          runsOutAt: "2026-11-21T16:00:00Z",
          warning: "early",
          hoursLeft: 4,
        },
      ],
      pauseCandidates: [
        {
          machine: "devbox",
          account: "operator",
          initiative: "rollout",
          usdPerHour: 12.5,
          command: "dp status rollout",
        },
      ],
    },
  }).state;
  if (live === null) throw new Error("The ready fixture must publish live state");
  await act(() => _registry.registry.set(source, AsyncResult.success(live)));
  await expect.element(section.getByText("Approve rollout", { exact: true })).toBeVisible();
  expect(section.getByText("Team · 76% used", { exact: true }).element()).toBeVisible();
  expect(section.getByText("dp status rollout", { exact: true }).element()).toBeVisible();
  expect(
    section.getByText("1 waiting on you · 3 running · 4 queued", { exact: true }).element(),
  ).toBeVisible();
  const lane = screen.getByRole("region", { name: "Now" }).element();
  expect(section.element().compareDocumentPosition(lane) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
});

it("uses the hub over a newer cache and skips the cache label", async () => {
  using _connected = connectOnly(environmentId, secondEnvironmentId);
  using _labels = labelEnvironments();
  const cachedSummary = {
    ...dispatchSummary,
    isHub: false,
    generatedAt: asOf,
    attention: [{ ...dispatchSummary.attention[0]!, text: "Newer cached question" }],
  };
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(secondEnvironmentId, [], { summary: cachedSummary }),
      readyEnvironment(environmentId, [], { summary: dispatchSummary }),
    ]);
  const router = boardRouter("/board");
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const section = screen.getByRole("region", { name: "Dispatch summary" });
  await expect.element(section.getByText("Approve rollout", { exact: true })).toBeVisible();
  expect(section.getByText("Newer cached question").elements()).toHaveLength(0);
  expect(section.getByText(/^Cached copy from/).elements()).toHaveLength(0);
});

it("labels the newest connected cache with its Board environment name", async () => {
  const disconnected = EnvironmentId.make("offline-hub");
  using _connected = connectOnly(environmentId, secondEnvironmentId);
  using _labels = labelEnvironments();
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(secondEnvironmentId, [], {
      summary: {
        ...dispatchSummary,
        isHub: false,
        generatedAt: asOf,
        attention: [{ ...dispatchSummary.attention[0]!, text: "Latest cached question" }],
      },
    }),
    readyEnvironment(environmentId, [], { summary: { ...dispatchSummary, isHub: false } }),
    readyEnvironment(disconnected, [], { summary: dispatchSummary }),
  ]);
  const router = boardRouter("/board");
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const section = screen.getByRole("region", { name: "Dispatch summary" });
  await expect.element(section.getByText("Latest cached question", { exact: true })).toBeVisible();
  expect(
    section.getByText("Cached copy from MacBook Pro", { exact: true }).element(),
  ).toBeVisible();
  expect(section.getByText("Approve rollout").elements()).toHaveLength(0);
});

it.each(["missing", "incompatible"] as const)(
  "omits the summary and preserves the existing notice with Dispatch %s",
  async (status) => {
    using _connected = connectOnly(environmentId);
    using _labels = labelEnvironments();
    using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
      readyEnvironment(environmentId, [], {
        dispatch: {
          checkedAt: asOf,
          dp: { status, path: null, version: null, minimumVersion: "1.0.0", detail: null },
          tmux: { available: false, version: null, reason: null },
          claude: { found: false, version: null },
          messaging: { usable: false, reason: null },
          steering: { available: false, reason: null },
        },
      }),
    ]);
    const router = boardRouter("/board");
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await expect.element(screen.getByText("Nothing on the board yet")).toBeVisible();
    expect(screen.getByRole("region", { name: "Dispatch summary" }).elements()).toHaveLength(0);
    expect(
      screen
        .getByText("Dispatch isn't installed on devbox, so nothing from it shows here.", {
          exact: true,
        })
        .elements(),
    ).toHaveLength(status === "missing" ? 1 : 0);
  },
);

it("keeps the last summary's age through a failed read and removes it when the server drops it", async () => {
  using _clock = pinClock();
  using _connected = connectOnly(environmentId);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockImplementation(() => use(BoardEnvironments));
  const router = boardRouter("/board");
  const live = (state: Partial<PluginLiveState>) => (
    <BoardEnvironments value={[readyEnvironment(environmentId, [], state)]}>
      <RouterProvider router={router} />
    </BoardEnvironments>
  );
  await using screen = await render(live({ summary: dispatchSummary }), { router: false });
  const section = screen.getByRole("region", { name: "Dispatch summary" });
  const updated = section.getByText("Updated 3m ago", { exact: true });
  await expect.element(updated).toBeVisible();

  await screen.rerender(live({ asOf: now, summary: dispatchSummary }));
  await expect.element(updated).toBeVisible();
  expect(section.getByText("Approve rollout", { exact: true }).element()).toBeVisible();

  await screen.rerender(live({ asOf: now }));
  await expect.element(section).not.toBeInTheDocument();
});

it("opens the initiative named by the details link, even when another initiative is open", async () => {
  const beta = liveInitiative("beta", "Beta");
  using _thread = vi.spyOn(liveAtoms, "useThreadInitiative").mockReturnValue(beta);
  using _connected = vi
    .spyOn(environments, "useConnectedEnvironmentIds")
    .mockReturnValue([environmentId, secondEnvironmentId]);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")]),
      readyEnvironment(secondEnvironmentId, [beta]),
    ]);
  using subscription = vi
    .spyOn(liveAtoms, "useInitiativeBoard")
    .mockReturnValue(board({ slug: "beta", title: "Beta" }));
  const router = boardRouter("/details");
  // The default fixture router lacks the board route and its search validator.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  const link = screen.getByRole("link", { name: "Beta" });
  await expect.element(link).toHaveAttribute("href", "/board?environmentId=env-b&slug=beta");
  await link.click();
  await expect.element(screen.getByRole("heading", { level: 1, name: "Beta" })).toBeVisible();
  expect(subscription).toHaveBeenCalledWith(secondEnvironmentId, "beta");
  await expect
    .element(screen.getByRole("link", { name: "Board" }))
    .toHaveAttribute("href", "/board");
});

it("explains a disconnected environment and opens the named board when it reconnects", async () => {
  using _connected = vi
    .spyOn(environments, "useConnectedEnvironmentIds")
    .mockImplementation(() => use(ConnectedEnvironments));
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([loadingEnvironment(environmentId)]);
  using subscription = vi.spyOn(liveAtoms, "useInitiativeBoard").mockReturnValue(board());
  const router = boardRouter("/board?environmentId=env-b&slug=alpha");
  // This fixture supplies the board route.
  await using screen = await render(
    <ConnectedEnvironments value={[environmentId]}>
      <RouterProvider router={router} />
    </ConnectedEnvironments>,
    { router: false },
  );
  await expect
    .element(screen.getByText("This initiative's environment isn't connected"))
    .toBeVisible();
  await expect
    .element(screen.getByText("It opens when that environment reconnects."))
    .toBeVisible();
  expect(subscription).not.toHaveBeenCalled();
  await screen.rerender(
    <ConnectedEnvironments value={[environmentId, secondEnvironmentId]}>
      <RouterProvider router={router} />
    </ConnectedEnvironments>,
  );
  await expect.element(screen.getByRole("heading", { level: 1, name: "Alpha" })).toBeVisible();
  expect(subscription).toHaveBeenCalledWith(secondEnvironmentId, "alpha");
});

it.each(["/board?environmentId=env-a&slug=missing", "/board?slug=missing"])(
  "settles an unreadable named board at %s and clears its search via the fallback link",
  async (path) => {
    using _connected = vi
      .spyOn(environments, "useConnectedEnvironmentIds")
      .mockReturnValue([environmentId]);
    using _list = vi
      .spyOn(liveAtoms, "useBoardEnvironments")
      .mockReturnValue([readyEnvironment(environmentId, [])]);
    using subscription = vi.spyOn(liveAtoms, "useInitiativeBoard").mockReturnValue({
      status: "unavailable",
      board: null,
      needsYou: [],
    });
    const router = boardRouter(path);
    // This fixture supplies the board route.
    await using screen = await render(<RouterProvider router={router} />, { router: false });
    await expect.element(screen.getByText("Can't read this initiative right now")).toBeVisible();
    expect(subscription).toHaveBeenCalledWith(environmentId, "missing");
    const all = screen.getByRole("link", { name: "All initiatives" });
    await expect.element(all).toHaveAttribute("href", "/board");
    await all.click();
    await expect
      .element(screen.getByText("Nothing on the board yet", { exact: true }))
      .toBeVisible();
  },
);

it("settles an unresolved slug on a multi-environment board without opening an unrelated initiative", async () => {
  using _connected = vi
    .spyOn(environments, "useConnectedEnvironmentIds")
    .mockReturnValue([environmentId, secondEnvironmentId]);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")]),
      readyEnvironment(secondEnvironmentId, []),
    ]);
  using subscription = vi.spyOn(liveAtoms, "useInitiativeBoard").mockReturnValue(board());
  const router = boardRouter("/board?slug=missing");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect.element(screen.getByText("Initiative not found")).toBeVisible();
  await expect
    .element(
      screen.getByText("No open initiative with this name was found on a connected environment."),
    )
    .toBeVisible();
  await expect
    .element(screen.getByText("The board refreshes when the server reconnects."))
    .not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("link", { name: "All initiatives" }))
    .toHaveAttribute("href", "/board");
  expect(subscription).not.toHaveBeenCalled();
});

it("says the server did not return the board when its environment is connected", async () => {
  using _connected = connectOnly(environmentId);
  const unreadable: InitiativeBoardView = { status: "unavailable", board: null, needsYou: [] };
  await using screen = await render(screenFor(unreadable));
  await expect.element(screen.getByText("Can't read this initiative right now")).toBeVisible();
  await expect
    .element(screen.getByText("The server didn't return this initiative's board."))
    .toBeVisible();
  await expect
    .element(screen.getByText("The board refreshes when the server reconnects."))
    .not.toBeInTheDocument();
});

it("promises a refresh on reconnect only while the environment is disconnected", async () => {
  using _connected = connectOnly(secondEnvironmentId);
  const unreadable: InitiativeBoardView = { status: "unavailable", board: null, needsYou: [] };
  await using screen = await render(screenFor(unreadable));
  await expect.element(screen.getByText("Can't read this initiative right now")).toBeVisible();
  await expect
    .element(screen.getByText("The board refreshes when the server reconnects."))
    .toBeVisible();
});

it("shows the initiative's title once on its page, under a heading", async () => {
  using _connected = vi
    .spyOn(environments, "useConnectedEnvironmentIds")
    .mockReturnValue([environmentId, secondEnvironmentId]);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([readyEnvironment(secondEnvironmentId, [liveInitiative("alpha", "Alpha")])]);
  using _subscription = vi.spyOn(liveAtoms, "useInitiativeBoard").mockReturnValue(board());
  const router = boardRouter("/board?environmentId=env-b&slug=alpha");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect.element(screen.getByRole("heading", { level: 1, name: "Alpha" })).toBeVisible();
  expect(screen.getByText("Alpha", { exact: true }).elements()).toHaveLength(1);
});

function setupSummaryPage() {
  const stack = new DisposableStack();
  stack.use(pinClock());
  stack.use(
    vi
      .spyOn(environments, "useConnectedEnvironmentIds")
      .mockImplementation(() => use(ConnectedEnvironments)),
  );
  stack.use(
    vi
      .spyOn(liveAtoms, "useBoardEnvironments")
      .mockReturnValue([readyEnvironment(secondEnvironmentId, [liveInitiative("alpha", "Alpha")])]),
  );
  stack.use(
    vi.spyOn(liveAtoms, "useInitiativeBoard").mockImplementation(() => use(SummaryBoardView)),
  );
  const router = boardRouter("/board?environmentId=env-b&slug=alpha");
  return {
    ui: (view: InitiativeBoardView, connected = true) => (
      <ConnectedEnvironments value={connected ? [secondEnvironmentId] : []}>
        <SummaryBoardView value={view}>
          <RouterProvider router={router} />
        </SummaryBoardView>
      </ConnectedEnvironments>
    ),
    [Symbol.dispose]: () => stack.dispose(),
  };
}

it("puts one segment per part and the matching legend above Needs you and the existing waves", async () => {
  using env = setupSummaryPage();
  const waiting = decision({ part: "part-b" });
  const view = board({
    waves: [
      wave(1, "Account access", "done", [part("part-a", { status: "merged" })], {
        partsSettled: 1,
      }),
      wave(
        2,
        "Payment retries",
        "active",
        [
          part("part-b", { wave: 2, status: "running" }),
          part("part-c", { wave: 2, status: "mr-open" }),
        ],
        { partsSettled: 1 },
      ),
      wave(3, "Receipt history", "waiting", [part("part-d", { wave: 3 })]),
      wave(4, "Release", "waiting", []),
    ],
    parts: { settled: 2, total: 4 },
    spend: { usd: 84, state: "estimated", ceilingUsd: null },
    needsYou: [waiting],
  });
  // This fixture supplies the board route.
  await using screen = await render(env.ui({ ...view, needsYou: [waiting] }), { router: false });
  await expect
    .element(screen.getByRole("heading", { level: 2, name: "Waiting for the next wave to open." }))
    .toBeVisible();
  await expect
    .element(
      screen.getByText("Wave 2 of 4 · 1 of 4 merged · ~$84.00 · started 5m ago · updated 1m ago", {
        exact: true,
      }),
    )
    .toBeVisible();
  const bar = screen.getByRole("img", {
    name: "4 parts: 1 merged, 1 in review, 1 waiting on you, 1 not started",
  });
  await expect.element(bar).toBeVisible();
  const segments = [...bar.element().children];
  expect(segments).toHaveLength(4);
  for (const [index, color] of [
    "bg-success",
    "bg-info/40",
    "bg-warning",
    "bg-muted-foreground/22",
  ].entries()) {
    expect(segments[index]).toHaveClass("h-1.5", color);
  }
  for (const [label, icon, tone] of [
    ["1 merged", "circle-check", "text-success-foreground"],
    ["1 in review", "git-pull-request-arrow", "text-info-foreground"],
    ["1 waiting on you", "signpost", "text-warning-foreground"],
    ["1 not started", "circle", "text-muted-foreground"],
  ] as const) {
    const legend = screen.getByText(label, { exact: true });
    await expect.element(legend).toBeVisible();
    expect(legend.element().querySelector(`svg.lucide-${icon}`)).toHaveClass(tone);
  }
  const needsYou = screen.getByRole("region", { name: "Needs you" }).element();
  const activeWave = screen
    .getByRole("button", {
      name: "Stage 2 in the initiative · Payment retries · in progress 1 of 2 settled",
    })
    .element();
  expect(bar.element().compareDocumentPosition(needsYou) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  expect(needsYou.compareDocumentPosition(activeWave) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
    Node.DOCUMENT_POSITION_FOLLOWING,
  );
  expect(activeWave).toHaveAttribute("aria-expanded", "true");
});

it("counts duplicate in-progress parts and gate-passed parts in their own buckets", async () => {
  const view = board({
    waves: [
      wave(1, "Checkout", "active", [
        part("part-a", { status: "gating" }),
        part("part-b", { status: "gate-pass" }),
        part("part-c", { status: "gate-fail" }),
        part("part-d", { status: "running" }),
      ]),
    ],
  });
  await using screen = await render(screenFor(view));
  const bar = screen.getByRole("img", { name: "4 parts: 1 in review, 3 in progress" });
  await expect.element(bar).toBeVisible();
  expect([...bar.element().children].map((element) => element.className)).toEqual([
    expect.stringContaining("bg-info/40"),
    expect.stringMatching(/\bbg-info$/),
    expect.stringMatching(/\bbg-info$/),
    expect.stringMatching(/\bbg-info$/),
  ]);
  expect(
    screen
      .getByText("3 in progress", { exact: true })
      .element()
      .querySelector("svg.lucide-circle-dashed"),
  ).toHaveClass("text-info-foreground");
});

it.each([
  {
    spend: { usd: 0, state: "exact", ceilingUsd: null },
    asOf: now,
    expected: "0 of 0 merged · $0.00 · updated just now",
  },
  {
    spend: { usd: 84, state: "unknown", ceilingUsd: null },
    asOf: "invalid",
    expected: "0 of 0 merged · Spend unknown",
  },
] as const)(
  "omits absent wave and start metadata and handles $expected",
  async ({ spend, asOf, expected }) => {
    await using screen = await render(
      screenFor(
        board({ waves: [], parts: { settled: 0, total: 0 }, startedAt: null, spend, asOf }),
      ),
    );
    await expect.element(screen.getByText(expected, { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("img", { name: /parts/ })).not.toBeInTheDocument();
    await expect.element(screen.getByText("No branches yet")).toBeVisible();
  },
);

function summaryProvider(driver: string, model: ServerProvider["models"][number]): ServerProvider {
  return {
    driver: ProviderDriverKind.make(driver),
    instanceId: ProviderInstanceId.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: asOf,
    models: [model],
    slashCommands: [],
    skills: [],
  };
}

it("groups running agents by catalog model and describes each seat and part on focus or hover", async () => {
  using env = setupSummaryPage();
  using _catalog = vi.spyOn(environments, "useEnvironmentProviders").mockReturnValue(
    new Map([
      [
        secondEnvironmentId,
        [
          summaryProvider("claudeAgent", {
            slug: "opus-stable",
            aliases: ["claude-opus-5-5"],
            name: "Claude Opus Current",
            shortName: "Opus 5.5",
            isCustom: false,
            capabilities: null,
          }),
          summaryProvider("codex", {
            slug: "gpt-6.2-sol",
            name: "GPT-6.2 Sol",
            shortName: "6.2 Sol",
            isCustom: false,
            capabilities: null,
          }),
        ],
      ],
    ]),
  );
  const view = board({
    agents: {
      soFar: null,
      running: [
        { engine: "claude", model: "claude-opus-5-5", role: "driver", part: null },
        { engine: "claude", model: "claude-opus-5-5", role: "executor", part: "part-a" },
        { engine: "codex", model: "gpt-6.2-sol", role: "supervisor", part: null },
        { engine: "another", model: "other-model", role: "reviewer", part: "part-b" },
      ],
    },
    waves: [
      wave(2, "Checkout", "active", [
        part("part-a", { title: "Checkout retries" }),
        part("part-b", { title: "Receipt history" }),
      ]),
    ],
  });
  // This fixture supplies the board route.
  await using screen = await render(env.ui(view), { router: false });
  await expect.element(screen.getByText("Running now", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Opus 5.5", { exact: true })).toBeVisible();
  const triggerFor = (name: string) =>
    screen
      .getByText(name, { exact: true })
      .element()
      .closest<HTMLElement>('[data-slot="tooltip-trigger"]')!;
  const opus = triggerFor("Opus 5.5");
  const sol = triggerFor("GPT-6.2 Sol");
  const other = triggerFor("Other Model");
  expect(opus.textContent).toMatch(/^Opus 5\.5\s*×2$/);
  expect(sol.textContent).toBe("GPT-6.2 Sol");
  expect(other.textContent).toBe("Other Model");
  expect(opus.querySelector('svg[viewBox="0 0 256 257"]')).toHaveClass("size-3.5");
  expect(sol.querySelector('svg[viewBox="100 100 411 411"]')).toHaveClass("size-3.5");
  expect(other.querySelector("svg")).toBeNull();
  expect(opus.parentElement?.parentElement?.textContent).toMatch(
    /×2\s*·\s*GPT-6\.2 Sol\s*·\s*Other Model/,
  );
  (screen.getByRole("link", { name: "Board", exact: true }).element() as HTMLElement).focus();
  await userEvent.tab();
  expect(opus).toHaveFocus();
  const tooltip = page.getByRole("tooltip", { includeHidden: true });
  await expect.element(tooltip.getByText("Agent", { exact: true })).toBeVisible();
  await expect
    .element(tooltip.getByText("Executor on Checkout retries", { exact: true }))
    .toBeVisible();
  expect(opus).toHaveAccessibleDescription("Agent Executor on Checkout retries");
  opus.blur();
  await page.elementLocator(sol).hover();
  await expect.element(tooltip.getByText("Agent", { exact: true })).toBeVisible();
  await page.elementLocator(other).hover();
  await expect
    .element(tooltip.getByText("Reviewer on Receipt history", { exact: true }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /runs (so far|seen)/ }))
    .not.toBeInTheDocument();
});

it.each([
  { complete: true, label: "5 runs so far" },
  { complete: false, label: "5 runs seen" },
])("opens $label with scaled model bars and the count's coverage", async ({ complete, label }) => {
  using env = setupSummaryPage();
  const view = board({
    agents: {
      running: [],
      soFar: {
        runs: 5,
        complete,
        byModel: [
          { engine: "codex", model: null, runs: 1, roles: [{ role: "judge", runs: 1 }] },
          {
            engine: "claude",
            model: "claude-opus-5-5",
            runs: 2,
            roles: [
              { role: "executor", runs: 1 },
              { role: "fixer", runs: 1 },
            ],
          },
          {
            engine: "codex",
            model: "gpt-6.2-sol",
            runs: 2,
            roles: [{ role: "reviewer", runs: 2 }],
          },
        ],
      },
    },
  });
  // This fixture supplies the board route.
  await using screen = await render(env.ui(view), { router: false });
  await screen.getByRole("button", { name: label, exact: true }).click();
  const popup = page.getByRole("dialog", { name: "Agent runs so far" });
  await expect.element(popup.getByText("5", { exact: true })).toBeVisible();
  const rows = [...popup.element().querySelectorAll('[data-slot="tooltip-trigger"]')];
  expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
    "Opus 5.5: 2 runs",
    "GPT-6.2 Sol: 2 runs",
    "Model not recorded: 1 run",
  ]);
  expect(rows.map((row) => row.querySelector("[style*=width]")?.getAttribute("style"))).toEqual([
    expect.stringContaining("100%"),
    expect.stringContaining("100%"),
    expect.stringContaining("50%"),
  ]);
  await expect
    .element(popup.getByText("Counts every executor, reviewer, fixer and judge run."))
    .toBeVisible();
  const removedNote = popup.getByText("Runs from removed worktrees aren't counted.");
  if (complete) await expect.element(removedNote).not.toBeInTheDocument();
  else await expect.element(removedNote).toBeVisible();
  await popup.getByLabelText("Opus 5.5: 2 runs").hover();
  await expect.element(page.getByText("executor 1 · fixer 1", { exact: true })).toBeVisible();
});

it("shows no running agents and opens zero runs without inventing tally rows", async () => {
  await using screen = await render(
    screenFor(board({ agents: { running: [], soFar: { runs: 0, complete: true, byModel: [] } } })),
  );
  await expect.element(screen.getByText("Nothing running now", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Running now", { exact: true })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "0 runs so far", exact: true }).click();
  const popup = page.getByRole("dialog", { name: "Agent runs so far" });
  await expect.element(popup.getByText("0", { exact: true })).toBeVisible();
  expect(popup.element().querySelectorAll('[data-slot="tooltip-trigger"]')).toHaveLength(0);
});

it("keeps the parts summary when the board omits agent counts", async () => {
  await using screen = await render(screenFor());
  await expect
    .element(screen.getByRole("img", { name: "3 parts: 1 merged, 1 in progress, 1 not started" }))
    .toBeVisible();
  await expect.element(screen.getByText(/Running now/i)).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: /runs (so far|seen)/ }))
    .not.toBeInTheDocument();
});

it("shows the skeleton before a snapshot and the unavailable link when an initial read fails", async () => {
  using env = setupSummaryPage();
  // This fixture supplies the board route.
  await using screen = await render(env.ui({ status: "loading", board: null, needsYou: [] }), {
    router: false,
  });
  const bar = screen.getByRole("img", { name: /parts:/ });
  const busy = () => screen.container.querySelector('[aria-busy="true"]');
  await vi.waitFor(() => expect(busy()).toBeVisible());
  expect(busy()?.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(3);
  await expect.element(bar).not.toBeInTheDocument();
  await screen.rerender(env.ui({ status: "unavailable", board: null, needsYou: [] }));
  await expect.element(screen.getByText("Can't read this initiative right now")).toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "All initiatives" }))
    .toHaveAttribute("href", "/board");
  expect(busy()).toBeNull();
  await expect.element(bar).not.toBeInTheDocument();
  await screen.rerender(env.ui(board()));
  await expect.element(bar).toHaveAccessibleName("3 parts: 1 merged, 1 in progress, 1 not started");
});

it("keeps the route's last summary during a disconnect and replaces it after a fresh update", async () => {
  using env = setupSummaryPage();
  const initial = board({ agents: { running: [], soFar: null } });
  // This fixture supplies the board route.
  await using screen = await render(env.ui({ status: "loading", board: null, needsYou: [] }), {
    router: false,
  });
  const previous = screen.getByText(
    "Wave 2 of 3 · 1 of 3 merged · $8.00 · started 5m ago · updated 1m ago",
    { exact: true },
  );
  const paused = screen.getByText("Updates paused: showing the board as of 1m ago");
  await expect.element(previous).not.toBeInTheDocument();
  await screen.rerender(env.ui(initial));
  await expect.element(previous).toBeVisible();
  await screen.rerender(env.ui(initial, false));
  await expect.element(previous).toBeVisible();
  await expect.element(paused).toBeVisible();
  await expect.element(screen.getByText("Nothing running now")).toBeVisible();
  await screen.rerender(env.ui(initial));
  await expect.element(paused).toBeVisible();
  const fresh = board({
    currentWave: 3,
    asOf: now,
    spend: { usd: 9, state: "exact", ceilingUsd: null },
  });
  await screen.rerender(env.ui(fresh));
  await expect
    .element(
      screen.getByText("Wave 3 of 3 · 1 of 3 merged · $9.00 · started 5m ago · updated just now", {
        exact: true,
      }),
    )
    .toBeVisible();
  await expect.element(previous).not.toBeInTheDocument();
  await expect.element(paused).not.toBeInTheDocument();
});

it.each([
  [{ kind: "closed" }, "This initiative is closed."],
  [{ kind: "failing", part: "part-a", failedChecks: 0 }, "Account access failed its gate."],
  [
    { kind: "failing", part: "part-a", failedChecks: 1 },
    "Account access failed its gate with one failing check.",
  ],
  [
    { kind: "failing", part: "part-a", failedChecks: 2 },
    "Account access failed its gate with 2 failing checks.",
  ],
  [{ kind: "gating", part: "part-a" }, "Account access is running its gate."],
  [
    { kind: "running", part: "part-a", phase: { index: 2, total: 3 }, nextPart: "part-b" },
    "Account access is on phase 2 of 3. Payment retries is next.",
  ],
  [{ kind: "running", part: "part-a", phase: null, nextPart: null }, "Account access is running."],
  [{ kind: "waiting", nextPart: "part-a" }, "Waiting to start Account access."],
  [{ kind: "waiting", nextPart: null }, "Waiting for the next wave to open."],
  [{ kind: "done" }, "Every part is settled."],
] satisfies ReadonlyArray<readonly [PluginInitiativeBoard["headline"], string]>)(
  "renders the headline as %j and %s",
  async (headline, sentence) => {
    await using screen = await render(
      screenFor(
        board({
          headline,
          waves: [
            wave(1, "Account access", "active", [
              part("part-a", { title: "Account access" }),
              part("part-b", { title: "Payment retries" }),
            ]),
          ],
        }),
      ),
    );
    await expect.element(screen.getByText(sentence, { exact: true })).toBeVisible();
  },
);

it("settles loading on a ready board, then keeps rows during a failure and clears the note on recovery", async () => {
  await page.viewport(1000, 700);
  await using screen = await render(screenFor({ status: "loading", board: null, needsYou: [] }));
  const busy = () => screen.container.querySelector('[aria-busy="true"]');
  expect(busy()).toBeVisible();
  expect(busy()?.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(3);
  await screen.rerender(screenFor());
  expect(busy()).toBeNull();
  const row = screen.getByRole("group", { name: "part-b, Running" });
  await expect.element(row).toBeVisible();
  await screen.rerender(screenFor(board({}, "unavailable")));
  await expect.element(row).toBeVisible();
  const paused = screen.getByText("Updates paused: showing the board as of 1m ago");
  await expect.element(paused).toBeVisible();
  await screen.rerender(screenFor());
  await expect.element(paused).not.toBeInTheDocument();
  await expect.element(row).toBeVisible();
});

it("replaces the initial placeholders with recovery instructions if no board arrived", async () => {
  await using screen = await render(screenFor({ status: "loading", board: null, needsYou: [] }));
  await screen.rerender(screenFor({ status: "unavailable", board: null, needsYou: [] }));
  await expect.element(screen.getByText("Can't read this initiative right now")).toBeVisible();
  await expect
    .element(screen.getByText("The board refreshes when the server reconnects."))
    .toBeVisible();
  expect(screen.container.querySelector('[aria-busy="true"]')).toBeNull();
});

it("shows the empty board under its slug heading when its title and waves are absent", async () => {
  using _connected = vi
    .spyOn(environments, "useConnectedEnvironmentIds")
    .mockReturnValue([environmentId, secondEnvironmentId]);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([readyEnvironment(secondEnvironmentId, [liveInitiative("alpha", null)])]);
  using _subscription = vi.spyOn(liveAtoms, "useInitiativeBoard").mockReturnValue(
    board({
      title: null,
      startedAt: null,
      waves: [],
      parts: { settled: 0, total: 0 },
      spend: { state: "unknown", usd: null, ceilingUsd: null },
    }),
  );
  const router = boardRouter("/board?environmentId=env-b&slug=alpha");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect.element(screen.getByRole("heading", { level: 1, name: "alpha" })).toBeVisible();
  expect(screen.getByText("alpha", { exact: true }).elements()).toHaveLength(1);
  await expect.element(screen.getByText("No branches yet")).toBeVisible();
  await expect.element(screen.getByText(/^0 of 0 merged · Spend unknown · updated /)).toBeVisible();
  expect(screen.container.textContent).not.toContain("Wave ");
  expect(screen.container.textContent).not.toContain("Running now");
});

it("opens waves by state until the user toggles each wave independently", async () => {
  await page.viewport(1000, 700);
  const first = wave(1, "Account access", "done", [part("part-a")], { partsSettled: 1 });
  const second = wave(2, "Payment retries", "active", [part("part-b")], { moreParts: 2 });
  const third = wave(3, "Receipt history", "waiting", [part("part-c")]);
  const content = (state: PluginInitiativeWave["state"]) =>
    screenFor(board({ waves: [first, second, { ...third, state }] }));
  await using screen = await render(content("waiting"));
  const done = screen.getByRole("button", {
    name: /Stage 1 in the initiative · Account access · done 1 of 1 settled/,
  });
  const active = screen.getByRole("button", {
    name: /Stage 2 in the initiative · Payment retries and 2 more branches · in progress/,
  });
  const next = screen.getByRole("button", { name: /^Stage 3 in the initiative · Receipt history/ });
  await expect.element(done).toHaveAttribute("aria-expanded", "false");
  await expect.element(active).toHaveAttribute("aria-expanded", "true");
  await expect.element(next).toHaveAttribute("aria-expanded", "false");
  await expect
    .element(next)
    .toHaveAccessibleName(/Stage 3 in the initiative · Receipt history · waits on Payment retries/);
  await expect.element(screen.getByText("part-b", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("part-a", { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByText("part-c", { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByText(/wave 0/i)).not.toBeInTheDocument();

  await screen.rerender(content("active"));
  await expect.element(next).toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("part-c", { exact: true })).toBeVisible();
  await screen.rerender(content("waiting"));
  await expect.element(next).toHaveAttribute("aria-expanded", "false");

  await next.click();
  await expect.element(next).toHaveAttribute("aria-expanded", "true");
  await active.click();
  await expect.element(active).toHaveAttribute("aria-expanded", "false");
  await screen.rerender(content("done"));
  await expect.element(next).toHaveAttribute("aria-expanded", "true");
  await expect.element(active).toHaveAttribute("aria-expanded", "false");
});

it("names a first waiting wave without inventing a predecessor", async () => {
  await using screen = await render(
    screenFor(board({ waves: [wave(1, "Account access", "waiting", [])] })),
  );
  await expect
    .element(
      screen.getByRole("button", {
        name: "Stage 1 in the initiative · Account access · waiting 0 of 0 settled",
      }),
    )
    .toHaveAttribute("aria-expanded", "false");
});

it("renders phase segments, MR links, cost and age from the part snapshot", async () => {
  await page.viewport(1000, 700);
  const current = part("part-a", {
    status: "running",
    phases: [
      { id: "phase-a", name: "Account access", state: "done", attempt: 1 },
      { id: "phase-b", name: "Payment retries", state: "running", attempt: 1 },
      { id: "phase-c", name: "Receipt history", state: "pending", attempt: null },
    ],
    mergeRequest: { ref: "acme/app!12", number: 12, url: mrUrl },
    cost: { usd: 1.25, state: "estimated" },
    lastEventAt: "2026-11-21T09:03:00Z",
  });
  await using screen = await render(
    screenFor(
      board({
        waves: [wave(1, "Payment retries", "active", [current, part("part-b")])],
      }),
    ),
  );
  await expect.element(screen.getByText("Running · task 2 of 3", { exact: true })).toBeVisible();
  const progress = screen.getByRole("img", { name: "1 of 3 tasks done" });
  await expect.element(progress.getByText("1/3", { exact: true })).toBeVisible();
  expect(
    Array.from(
      progress.element().querySelectorAll('span[class*="transition-colors"]'),
      (segment) => segment.className,
    ),
  ).toEqual([
    expect.stringContaining("bg-foreground/60"),
    expect.stringContaining("bg-info"),
    expect.stringContaining("bg-muted-foreground/22"),
  ]);
  const link = screen.getByRole("link", { name: "!12" });
  await expect.element(link).toHaveAttribute("href", mrUrl);
  await expect.element(link).toHaveAttribute("target", "_blank");
  await expect.element(link).toHaveAttribute("rel", "noreferrer");
  await expect.element(screen.getByText("~$1.25 · 2m", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Not split", { exact: true })).not.toBeInTheDocument();
});

it.each([
  [0, null, "Gate failed"],
  [1, 1, "One gate check failing"],
  [2, 2, "2 gate checks failing · attempt 2"],
] as const)(
  "words a gate failure with %i failed checks and attempt %s",
  async (count, attempt, status) => {
    await page.viewport(1000, 700);
    const failed = part("part-a", {
      status: "gate-fail",
      phases: [{ id: "phase-a", name: "Account access", state: "done", attempt }],
      gate: {
        state: "failed",
        at: asOf,
        checks: [
          ...Array.from({ length: count }, (_, index) => ({
            id: `check-${index}`,
            state: "fail" as const,
            summary: "Payment retries",
          })),
          { id: "check-pass", state: "pass", summary: "Account access" },
        ],
      },
    });
    await using screen = await render(
      screenFor(board({ waves: [wave(1, "Account access", "active", [failed])] })),
    );
    await expect.element(screen.getByText(status, { exact: true })).toBeVisible();
    await expect.element(screen.getByText("MR after gate", { exact: true })).toBeVisible();
  },
);

it.each([
  ["planned", "Planned", "circle"],
  ["briefed", "Briefed", "file-text"],
  ["specced", "Plan written", "circle-dot-dashed"],
  ["queued", "Up next", "clock"],
  ["running", "Running", "circle-dashed"],
  ["gating", "Running the gate", "shield-ellipsis"],
  ["gate-fail", "Gate failed", "circle-alert"],
  ["gate-pass", "Gate passed", "shield-check"],
  ["mr-open", "MR open", "git-pull-request-arrow"],
  ["merged", "Merged", "circle-check"],
] satisfies ReadonlyArray<readonly [PluginInitiativePart["status"], string, string]>)(
  "prints the %s status text and icon",
  async (status, label, iconName) => {
    await page.viewport(1000, 700);
    const row = part("part-a", { status });
    await using screen = await render(
      screenFor(board({ waves: [wave(1, "Account access", "active", [row])] })),
    );
    const group = screen.getByRole("group", { name: `part-a, ${label}` });
    expect(group.element().querySelector(`svg.lucide-${iconName}`)).toBeVisible();
    expect(group.getByText(label, { exact: true }).element()).toBeVisible();
  },
);

it.each([
  ["a failed gate", { status: "gate-fail" }, "Gate failed"],
  [
    "a failed phase",
    {
      status: "running",
      phases: [{ id: "phase-a", name: "Account access", state: "failed", attempt: 1 }],
    },
    "Running · task 1 of 1 failed",
  ],
] satisfies ReadonlyArray<readonly [string, Partial<PluginInitiativePart>, string]>)(
  "shows %s as an error badge carrying the status words",
  async (_name, overrides, label) => {
    await page.viewport(1000, 700);
    await using screen = await render(
      screenFor(
        board({ waves: [wave(1, "Account access", "active", [part("part-a", overrides)])] }),
      ),
    );
    const badge = screen
      .getByRole("group", { name: `part-a, ${label}` })
      .getByText(label, { exact: true });
    await expect.element(badge).toBeVisible();
    const element = badge.element().closest('[data-slot="badge"]');
    expect(element).not.toBeNull();
    expect(element).toHaveClass("text-destructive-foreground");
  },
);

it.each(["planned", "running", "merged"] as const)(
  "shows a %s part with no failure as plain text, not a badge",
  async (status) => {
    await page.viewport(1000, 700);
    await using screen = await render(
      screenFor(
        board({
          waves: [
            wave(1, "Account access", "active", [
              part("part-a", {
                status,
                phases: [{ id: "phase-a", name: "Account access", state: "done", attempt: 1 }],
              }),
            ]),
          ],
        }),
      ),
    );
    const group = screen.getByRole("group", { name: /^part-a, / });
    await expect.element(group).toBeVisible();
    expect(group.element().querySelector('[data-slot="badge"]')).toBeNull();
  },
);

it("keeps a ref-only MR as text and shows a positive cost without an event age", async () => {
  await page.viewport(1000, 700);
  const row = part("part-a", {
    status: "mr-open",
    mergeRequest: { ref: "acme/app!12", number: null, url: null },
    cost: { usd: 2, state: "incomplete" },
  });
  await using screen = await render(
    screenFor(board({ waves: [wave(1, "Account access", "active", [row])] })),
  );
  await expect.element(screen.getByText("acme/app!12", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("link", { name: "acme/app!12" })).not.toBeInTheDocument();
  await expect.element(screen.getByText("$2.00+", { exact: true })).toBeVisible();
});

it("re-enters the icon and tint for status changes only, including a return to the first status", async () => {
  const content = (status: PluginInitiativePart["status"], lastEventAt: string | null = null) =>
    screenFor(
      board({
        waves: [wave(1, "Account access", "active", [part("part-a", { status, lastEventAt })])],
      }),
    );
  await using screen = await render(content("running"));
  const initialRow = screen.getByRole("group", { name: "part-a, Running" });
  const initialIcon = initialRow.element().querySelector("svg");
  const tintSelector = '[class*="starting:opacity-100"]';
  expect(initialRow.element().querySelector(tintSelector)).toBeNull();

  await screen.rerender(content("gating"));
  const gatingRow = screen.getByRole("group", { name: "part-a, Running the gate" });
  const icon = gatingRow.element().querySelector("svg");
  const tint = gatingRow.element().querySelector(tintSelector);
  expect(icon).not.toBe(initialIcon);
  expect(icon).toHaveClass("motion-safe:starting:opacity-0", "motion-safe:starting:scale-50");
  expect(icon && getComputedStyle(icon).transitionDuration).toBe("0.15s");
  expect(tint && getComputedStyle(tint).transitionDuration).toBe("1s");

  await screen.rerender(content("gating", asOf));
  expect(gatingRow.element().querySelector("svg")).toBe(icon);
  expect(gatingRow.element().querySelector(tintSelector)).toBe(tint);

  await screen.rerender(content("running", asOf));
  expect(initialRow.element().querySelector("svg")).not.toBe(icon);
  const returnedTint = initialRow.element().querySelector(tintSelector);
  expect(returnedTint).toBeInstanceOf(HTMLSpanElement);
  expect(returnedTint).not.toBe(tint);
});

it("changes the status icon without a transition or tint when reduced motion is preferred", async () => {
  const content = (status: PluginInitiativePart["status"]) =>
    screenFor(
      board({ waves: [wave(1, "Account access", "active", [part("part-a", { status })])] }),
    );
  await using screen = await render(content("queued"));
  const session = cdp();
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  await using _preference = {
    [Symbol.asyncDispose]: async () => {
      await session.send("Emulation.setEmulatedMedia", { features: [] });
    },
  };
  expect(matchMedia("(prefers-reduced-motion: reduce)").matches).toBe(true);
  await screen.rerender(content("merged"));
  const row = screen.getByRole("group", { name: "part-a, Merged" }).element();
  const icon = row.querySelector("svg.lucide-circle-check");
  const tint = row.querySelector('[class*="starting:opacity-100"]');
  expect(icon).toBeVisible();
  expect(icon && getComputedStyle(icon).transitionProperty).toBe("none");
  expect(icon && getComputedStyle(icon).opacity).toBe("1");
  expect(tint && getComputedStyle(tint).display).toBe("none");
});

function partDetails(overrides: Partial<PluginInitiativePart> = {}) {
  return part("part-a", {
    title: "Checkout retries",
    repo: "acme",
    wave: 2,
    status: "running",
    branch: "checkout-retries",
    mergeRequest: { ref: "acme/app!12", number: 12, url: mrUrl },
    startedAt: "2026-11-21T09:00:00Z",
    lastEventAt: "2026-11-21T09:03:00Z",
    cost: { usd: 1.25, state: "estimated" },
    phases: [
      { id: "phase-a", name: "Account access", state: "done", attempt: 1 },
      { id: "phase-b", name: "Phase 2 — Payment retries", state: "running", attempt: 2 },
      { id: "phase-c", name: "Receipt history", state: "stale", attempt: null },
      { id: "phase-d", name: "Order history", state: "stale", attempt: null },
      { id: "phase-e", name: "Receipt emails", state: "pending", attempt: null },
      { id: "phase-f", name: "Order emails", state: "failed", attempt: 0 },
    ],
    gate: {
      state: "failed",
      at: asOf,
      checks: [
        { id: "typecheck", state: "pass", summary: "Types match" },
        { id: "tests", state: "fail", summary: "One retry timed out" },
      ],
    },
    ...overrides,
  });
}

function sheetBoard(
  parts: ReadonlyArray<PluginInitiativePart>,
  status: InitiativeBoardView["status"] = "ready",
) {
  return screenFor(board({ waves: [wave(2, "Checkout", "active", parts)] }, status));
}

it("opens the selected branch on Progress with tasks, attempts and gate check summaries", async () => {
  using _permission = mockBranchPlanPermission(true);
  await using screen = await render(sheetBoard([part("part-b"), partDetails()]));
  const row = screen.getByRole("button", {
    name: "Checkout retries, Running · task 2 of 6 · task 6 failed. Open details",
    exact: true,
  });
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await expect.element(dialog).not.toBeInTheDocument();
  await row.click();
  await expect
    .element(dialog)
    .toHaveAccessibleDescription(
      "Branch in Stage 2 of the initiative · acme · Running · task 2 of 6 · task 6 failed",
    );
  const tabs = dialog.getByRole("tablist", { name: "Branch details" });
  await expect
    .element(tabs.getByRole("tab", { name: "Progress" }))
    .toHaveAttribute("aria-selected", "true");
  await expect
    .element(tabs.getByRole("tab", { name: "Plan" }))
    .toHaveAttribute("aria-selected", "false");
  await expect.element(dialog.getByText("checkout-retries", { exact: true })).toBeVisible();
  await expect.element(dialog.getByRole("button", { name: "Copy branch name" })).toBeVisible();
  const footer = dialog.element().querySelector('[data-slot="sheet-footer"]');
  expect(
    Array.from(footer?.querySelectorAll("a,button") ?? [], (action) => action.textContent),
  ).toEqual(["Open MR"]);
  for (const [label, value] of [
    ["Started", "5m ago"],
    ["Last activity", "2m ago"],
    ["Cost", "~$1.25"],
  ] as const) {
    const term = dialog.getByText(label, { exact: true });
    await expect.element(term).toBeVisible();
    expect(term.element().nextElementSibling?.textContent).toBe(value);
  }
  for (const [label, href] of [
    ["!12", mrUrl],
    ["Open MR", mrUrl],
  ] as const) {
    const link = dialog.getByRole("link", { name: label, exact: true });
    await expect.element(link).toHaveAttribute("href", href);
    await expect.element(link).toHaveAttribute("target", "_blank");
    await expect.element(link).toHaveAttribute("rel", "noreferrer");
  }
  await expect.element(dialog.getByText("Tasks · 1 of 6 done", { exact: true })).toBeVisible();
  for (const [phase, state] of [
    ["Account access", "Done · attempt 1"],
    ["Payment retries", "Running · attempt 2"],
    ["Receipt history", "Next"],
    ["Order history", "Stale"],
    ["Receipt emails", "Pending"],
    ["Order emails", "Failed · attempt 0"],
  ] as const) {
    await expect.element(dialog.getByText(phase, { exact: true })).toBeVisible();
    expect(dialog.getByText(phase, { exact: true }).element().nextElementSibling?.textContent).toBe(
      state,
    );
  }
  await expect.element(dialog.getByText("Gate · failed · 1m ago", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("No check details yet")).not.toBeInTheDocument();
  for (const [check, summary, state, icon] of [
    ["typecheck", "Types match", "Passed", "circle-check"],
    ["tests", "One retry timed out", "Failed", "circle-x"],
  ] as const) {
    await expect.element(dialog.getByText(summary, { exact: true })).toBeVisible();
    const label = dialog.getByText(check, { exact: true }).element();
    expect(label.nextElementSibling).toHaveTextContent(summary);
    const stateIcon = dialog.getByRole("img", { name: state, exact: true });
    await expect.element(stateIcon).toHaveClass(`lucide-${icon}`);
    expect(label.parentElement?.previousElementSibling).toBe(stateIcon.element());
  }
});

const planFile = {
  state: "written",
  path: "/checkout/.claude/plans/retries.md",
  markdown: [
    "## Objective",
    "Keep retries safe after reconnecting.",
    "## Phases",
    "```xml",
    '<task id="phase-b" wave="2">',
    "<name>Restore checkout</name>",
    "</task>",
    "```",
  ].join("\n"),
} as const;

function mockBranchPlanPermission(allowed: boolean) {
  return vi
    .spyOn(pluginCardsRpc.readPluginBranchPlan, "permissionAtom")
    .mockReturnValue(Atom.make(allowed));
}

function mockBranchPlanReads() {
  const permission = mockBranchPlanPermission(true);
  const pending: Array<PromiseWithResolvers<Effect.Effect<PluginBranchPlan, PluginCardError>>> = [];
  const read = vi
    .spyOn(pluginCardsRpc.readPluginBranchPlan, "run")
    .mockImplementation((_registry, request) => {
      expect(request).toEqual({ environmentId, input: { slug: "alpha", part: "part-a" } });
      const response = Promise.withResolvers<Effect.Effect<PluginBranchPlan, PluginCardError>>();
      pending.push(response);
      return Effect.flatten(Effect.promise(() => response.promise));
    });
  return {
    read,
    permission,
    async respond(index: number, value: Effect.Effect<PluginBranchPlan, PluginCardError>) {
      await vi.waitFor(() => expect(pending).toHaveLength(index + 1));
      await act(() => pending[index]!.resolve(value));
    },
  };
}

it("reads a written plan on demand once and shows its task's live status", async () => {
  const { read, respond, permission } = mockBranchPlanReads();
  using _read = read;
  using _permission = permission;
  await using screen = await render(sheetBoard([partDetails()]));
  const row = screen.getByRole("button", { name: /^Checkout retries, .*Open details$/ });
  await row.click();
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await expect.element(dialog.getByRole("tabpanel", { name: "Progress" })).toBeVisible();
  expect(read).not.toHaveBeenCalled();

  await dialog.getByRole("tab", { name: "Plan" }).click();
  const loading = dialog.getByRole("status", { name: "Loading the plan" });
  await expect.element(loading).toBeVisible();
  await expect.element(loading).toHaveAttribute("aria-busy", "true");

  await dialog.getByRole("button", { name: "Close" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await row.click();
  await dialog.getByRole("tab", { name: "Plan" }).click();
  await expect.element(loading).toBeVisible();
  await respond(0, Effect.succeed(planFile));
  const panel = dialog.getByRole("tabpanel", { name: "Plan" });
  await expect.element(panel.getByText("Keep retries safe after reconnecting.")).toBeVisible();
  await expect
    .element(panel.getByRole("heading", { name: "Step 2 · 1 task · 0 of 1 done" }))
    .toBeVisible();
  await expect
    .element(panel.getByRole("button", { name: /Restore checkout Running/ }))
    .toBeVisible();
  await expect.element(loading).not.toBeInTheDocument();

  await dialog.getByRole("tab", { name: "Progress" }).click();
  await dialog.getByRole("tab", { name: "Plan" }).click();
  await expect.element(panel.getByText("Keep retries safe after reconnecting.")).toBeVisible();
  expect(read).toHaveBeenCalledOnce();

  await dialog.getByRole("button", { name: "Close" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await row.click();
  await dialog.getByRole("tab", { name: "Plan" }).click();
  await respond(1, Effect.succeed(planFile));
  await expect.element(panel.getByText("Keep retries safe after reconnecting.")).toBeVisible();
  expect(read).toHaveBeenCalledTimes(2);
});

it("starts on the opener's tab and resets for the next branch, including a prose-only plan", async () => {
  const { read, respond, permission } = mockBranchPlanReads();
  using _read = read;
  using _permission = permission;
  const first = partDetails({ phases: [] });
  const second = part("part-b", { title: "Order history" });
  const stage = wave(2, "Checkout", "active", [first, second]);
  const snapshot = board({ waves: [stage] }).board!;
  const sheet = (row: PluginInitiativePart, initialTab?: "plan") => (
    <PartSheet
      part={row}
      wave={stage}
      board={snapshot}
      environmentId={environmentId}
      now={now}
      open
      onOpenChange={() => {}}
      {...(initialTab ? { initialTab } : {})}
    />
  );
  await using screen = await render(sheet(first, "plan"));
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await expect
    .element(dialog.getByRole("tab", { name: "Plan" }))
    .toHaveAttribute("aria-selected", "true");
  await respond(
    0,
    Effect.succeed({ ...planFile, markdown: "## Objective\nKeep the checkout reliable." }),
  );
  await expect.element(dialog.getByText("Keep the checkout reliable.")).toBeVisible();
  await expect.element(dialog.getByText("No tasks in this plan")).toBeVisible();

  await screen.rerender(sheet(second));
  const next = page.getByRole("dialog", { name: "Order history" });
  await expect
    .element(next.getByRole("tab", { name: "Progress" }))
    .toHaveAttribute("aria-selected", "true");
  await expect.element(next.getByText("Keep the checkout reliable.")).not.toBeInTheDocument();
  expect(read).toHaveBeenCalledOnce();
});

it("opens Progress without reading the plan when filesystem access is denied", async () => {
  using _permission = mockBranchPlanPermission(false);
  using read = vi
    .spyOn(pluginCardsRpc.readPluginBranchPlan, "run")
    .mockReturnValue(Effect.succeed(planFile));
  const row = partDetails();
  const stage = wave(2, "Checkout", "active", [row]);
  await using _screen = await render(
    <PartSheet
      part={row}
      wave={stage}
      board={board({ waves: [stage] }).board!}
      environmentId={environmentId}
      now={now}
      initialTab="plan"
      open
      onOpenChange={() => {}}
    />,
  );

  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await expect.element(dialog).toBeVisible();
  await expect.element(dialog.getByRole("tab", { name: "Plan" })).not.toBeInTheDocument();
  await expect.element(dialog.getByRole("tab", { name: "Progress", selected: true })).toBeVisible();
  await expect.element(dialog.getByRole("tabpanel", { name: "Progress" })).toBeVisible();
  expect(dialog.getByRole("tabpanel", { includeHidden: true }).elements()).toHaveLength(1);
  expect(read).not.toHaveBeenCalled();
});

it.each(["planned", "briefed", "backlog"] as const)(
  "shows the drafting state for a %s branch and updates when its plan is written",
  async (state) => {
    const { read, respond, permission } = mockBranchPlanReads();
    using _read = read;
    using _permission = permission;
    const backlog = state === "backlog";
    const row = partDetails({
      status: backlog ? "planned" : state,
      wave: 4,
      repo: "checkout",
      ...(backlog
        ? {
            backlog: {
              outcome: "Restore checkout",
              dependsOn: ["retry-api", "ledger"],
              interfaces: [],
            },
          }
        : {}),
    });
    const content = (branch: PluginInitiativePart, written: number) =>
      screenFor(
        board({
          waves: [
            wave(4, "Checkout", "active", [branch], {
              stage: {
                state: "drafting",
                plans: { written, total: 3 },
                needsPerson: false,
                approval: null,
              },
            }),
          ],
        }),
      );
    await using screen = await render(content(row, 2));
    await screen.getByRole("button", { name: /^Checkout retries, .*Open details$/ }).click();
    const dialog = page.getByRole("dialog", { name: "Checkout retries" });
    await dialog.getByRole("tab", { name: "Plan" }).click();
    await respond(0, Effect.succeed({ state: "drafting" }));
    await expect
      .element(
        dialog.getByRole("heading", {
          name: backlog
            ? "The plan for this branch in the initiative is drafted while Stage 3 finishes"
            : "The plan for this branch in the initiative is being drafted",
        }),
      )
      .toBeVisible();
    await expect.element(dialog.getByText("Stage 4 plans · 2 of 3 written")).toBeVisible();
    await expect
      .element(dialog.getByRole("status", { name: "Loading the plan" }))
      .not.toBeInTheDocument();
    if (backlog) {
      await expect.element(dialog.getByRole("heading", { name: "Backlog entry" })).toBeVisible();
      for (const [label, value] of [
        ["Outcome", "Restore checkout"],
        ["Depends on", "retry-api · ledger"],
        ["Repository", "checkout"],
      ] as const) {
        const term = dialog.getByText(label, { exact: true });
        expect(term.element().nextElementSibling?.textContent).toBe(value);
      }
    } else {
      await expect
        .element(dialog.getByRole("heading", { name: "Backlog entry" }))
        .not.toBeInTheDocument();
    }
    const { backlog: _backlog, ...written } = row;
    await screen.rerender(content({ ...written, status: "specced" }, 3));
    await respond(1, Effect.succeed(planFile));
    await expect
      .element(dialog)
      .toHaveAccessibleDescription(
        "Branch in Stage 4 of the initiative · checkout · Plan written · 6 tasks",
      );
    await expect
      .element(
        dialog
          .getByRole("tabpanel", { name: "Plan" })
          .getByText("Keep retries safe after reconnecting."),
      )
      .toBeVisible();
    expect(read).toHaveBeenCalledTimes(2);
  },
);

it("requests the plan again when an opened wave's queued branch gets its plan written", async () => {
  const { read, respond, permission } = mockBranchPlanReads();
  using _read = read;
  using _permission = permission;
  const content = (branch: PluginInitiativePart) =>
    screenFor(board({ waves: [wave(4, "Checkout", "active", [branch])] }));
  const queued = partDetails({ status: "queued", wave: 4, repo: "checkout" });
  await using screen = await render(content(queued));
  await screen.getByRole("button", { name: /^Checkout retries, .*Open details$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await dialog.getByRole("tab", { name: "Plan" }).click();
  await respond(0, Effect.succeed({ state: "drafting" }));
  await expect
    .element(
      dialog.getByRole("heading", {
        name: "The plan for this branch in the initiative is being drafted",
      }),
    )
    .toBeVisible();

  await screen.rerender(content({ ...queued, plan: { tasks: 6, steps: 3, risky: 0 } }));
  await respond(1, Effect.succeed(planFile));
  await expect
    .element(
      dialog
        .getByRole("tabpanel", { name: "Plan" })
        .getByText("Keep retries safe after reconnecting."),
    )
    .toBeVisible();
  expect(read).toHaveBeenCalledTimes(2);
});

it.each([
  [
    "missing file",
    Effect.succeed({
      state: "missing",
      path: planFile.path,
      cause: "No such file or directory",
    } as const),
    "No such file or directory",
    planFile.path,
  ],
  [
    "rejected read",
    Effect.fail(new PluginCardError({ reason: "source-failed", detail: "Connection lost" })),
    "The plugin data for this card could not be read. Connection lost",
    null,
  ],
] as const)(
  "shows Retry after a %s and recovers with one more read",
  async (_name, response, cause, path) => {
    const { read, respond, permission } = mockBranchPlanReads();
    using _read = read;
    using _permission = permission;
    const openEditor = vi.fn<ReturnType<typeof editorPreferences.useOpenInPreferredEditor>>(
      async (folder) => {
        expect(folder).toBe("/checkout/.claude/plans/");
        return AsyncResult.success("vscode");
      },
    );
    using _editor = vi
      .spyOn(editorPreferences, "useOpenInPreferredEditor")
      .mockImplementation((targetEnvironment) => {
        expect(targetEnvironment).toBe(environmentId);
        return openEditor;
      });
    await using screen = await render(sheetBoard([partDetails()]));
    await screen.getByRole("button", { name: /^Checkout retries, .*Open details$/ }).click();
    const dialog = page.getByRole("dialog", { name: "Checkout retries" });
    await dialog.getByRole("tab", { name: "Plan" }).click();
    await respond(0, response);
    await expect
      .element(dialog.getByRole("heading", { name: "The plan for this branch can't be read" }))
      .toBeVisible();
    await expect.element(dialog.getByText(cause, { exact: true })).toBeVisible();
    await expect
      .element(dialog.getByRole("status", { name: "Loading the plan" }))
      .not.toBeInTheDocument();
    const openFolder = dialog.getByRole("button", { name: "Open folder" });
    if (path === null) {
      await expect.element(openFolder).not.toBeInTheDocument();
    } else {
      await expect
        .element(dialog.getByText(path, { exact: true }))
        .toHaveAttribute("tabindex", "0");
      await openFolder.click();
      expect(openEditor).toHaveBeenCalledExactlyOnceWith("/checkout/.claude/plans/");
    }
    await dialog.getByRole("button", { name: "Retry" }).click();
    await respond(1, Effect.succeed(planFile));
    await expect.element(dialog.getByText("Keep retries safe after reconnecting.")).toBeVisible();
    expect(read).toHaveBeenCalledTimes(2);
  },
);

it("waits 15 seconds for the plan and retries a timed-out request", async () => {
  const { read, respond, permission } = mockBranchPlanReads();
  using _read = read;
  using _permission = permission;
  await using screen = await render(sheetBoard([partDetails()]));
  await screen.getByRole("button", { name: /^Checkout retries, .*Open details$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  using _timers = fakeTimers();
  await clickWithFakeTimers(dialog.getByRole("tab", { name: "Plan" }));
  const loading = dialog.getByRole("status", { name: "Loading the plan" });
  expect(loading.element()).toHaveAttribute("aria-busy", "true");
  expect(read).toHaveBeenCalledOnce();
  await act(() => vi.advanceTimersByTimeAsync(14_999));
  expect(loading.element()).toBeVisible();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(
    dialog.getByRole("heading", { name: "The plan for this branch can't be read" }).element(),
  ).toBeVisible();
  expect(dialog.getByText("The plan request timed out.", { exact: true }).element()).toBeVisible();
  expect(loading.elements()).toHaveLength(0);
  await clickWithFakeTimers(dialog.getByRole("button", { name: "Retry" }));
  await respond(1, Effect.succeed(planFile));
  expect(dialog.getByText("Keep retries safe after reconnecting.").element()).toBeVisible();
  expect(read).toHaveBeenCalledTimes(2);
});

it("closes the sheet and returns focus to its row on Escape and on Close", async () => {
  await using screen = await render(sheetBoard([part("part-b"), partDetails()]));
  const row = screen.getByRole("button", { name: /^Checkout retries, .*\. Open details$/ });
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await row.click();
  await expect.element(dialog.getByRole("button", { name: "Copy branch name" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(row).toHaveFocus();

  await userEvent.keyboard("{Enter}");
  await expect.element(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await expect.element(row).toHaveFocus();
});

it("copies the displayed branch from the sheet", async () => {
  await using screen = await render(sheetBoard([partDetails({ mergeRequest: null })]));
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await screen.getByRole("button", { name: /^Checkout retries, .*\. Open details$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await dialog.getByRole("button", { name: "Copy branch name" }).click();
  await expect.element(dialog.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(write.mock.calls).toEqual([["checkout-retries"]]);
  await expect.element(dialog.getByRole("link", { name: "Open MR" })).not.toBeInTheDocument();
});

it("offers Open MR without a branch and uses the ref when the request has no number", async () => {
  const row = partDetails({
    branch: null,
    mergeRequest: { ref: "acme/app!12", number: null, url: mrUrl },
  });
  await using screen = await render(sheetBoard([row]));
  await screen.getByRole("button", { name: /^Checkout retries, .*\. Open details$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await expect
    .element(dialog.getByRole("link", { name: "acme/app!12" }))
    .toHaveAttribute("href", mrUrl);
  await expect
    .element(dialog.getByRole("link", { name: "Open MR" }))
    .toHaveAttribute("href", mrUrl);
  await expect
    .element(dialog.getByRole("button", { name: "Copy branch name" }))
    .not.toBeInTheDocument();
});

it("opens from the row surface and keeps the row's MR link independently clickable", async () => {
  await page.viewport(1000, 700);
  await using screen = await render(sheetBoard([partDetails()]));
  const link = screen.getByRole("link", { name: "!12" });
  const clicked = vi.fn((event: Event) => event.preventDefault());
  link.element().addEventListener("click", clicked, { once: true });
  await link.click();
  expect(clicked).toHaveBeenCalledOnce();
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await expect.element(dialog).not.toBeInTheDocument();

  await screen.getByRole("group", { name: /^Checkout retries, Running · task 2 of 6/ }).click();
  await expect.element(dialog).toBeVisible();
});

it("updates the open sheet with the selected part and closes it when that part leaves", async () => {
  await using screen = await render(sheetBoard([partDetails(), part("part-b")]));
  await screen.getByRole("button", { name: /^Checkout retries, .*\. Open details$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await expect.element(dialog).toBeVisible();
  const failed = partDetails({ status: "gate-fail", wave: 3, branch: "checkout-retries-v2" });
  await screen.rerender(screenFor(board({ waves: [wave(3, "Payments", "active", [failed])] })));
  await expect
    .element(dialog)
    .toHaveAccessibleDescription(
      "Branch in Stage 3 of the initiative · acme · One gate check failing · attempt 2",
    );
  await expect.element(dialog.getByText("checkout-retries-v2", { exact: true })).toBeVisible();
  await expect
    .element(dialog.getByText("checkout-retries", { exact: true }))
    .not.toBeInTheDocument();

  await screen.rerender(sheetBoard([part("part-b")]));
  await expect.element(dialog).not.toBeInTheDocument();
  await screen.rerender(sheetBoard([partDetails(), part("part-b")]));
  await expect.element(dialog).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "part-b, Planned. Open details" }).click();
  await expect.element(page.getByRole("dialog", { name: "part-b" })).toBeVisible();
});

it("explains what is still missing for an unsplit planned part without empty sections or actions", async () => {
  await using screen = await render(
    sheetBoard([part("part-a", { title: "", cost: { usd: 0, state: "exact" } })]),
  );
  await screen.getByRole("button", { name: "part-a, Planned. Open details" }).click();
  const dialog = page.getByRole("dialog", { name: "part-a" });
  await expect
    .element(dialog)
    .toHaveAccessibleDescription("Branch in Stage 2 of the initiative · Planned");
  for (const label of [
    "Branch and merge request come when the work starts",
    "Not started",
    "No activity yet",
    "Nothing spent yet",
  ]) {
    await expect.element(dialog.getByText(label, { exact: true })).toBeVisible();
  }
  await expect.element(dialog.getByText(/^Tasks ·/)).not.toBeInTheDocument();
  await expect.element(dialog.getByText(/^Gate ·/)).not.toBeInTheDocument();
  await expect
    .element(dialog.getByRole("button", { name: "Copy branch name" }))
    .not.toBeInTheDocument();
  await expect.element(dialog.getByRole("link", { name: "Open MR" })).not.toBeInTheDocument();
  await expect.element(dialog.getByRole("button", { name: "Close" })).toBeVisible();
  expect(dialog.element().querySelector('[data-slot="sheet-footer"]')).toBeNull();
});

it.each([
  [
    "gate-pass part without an MR URL",
    "gate-pass",
    null,
    "Branch and merge request come when the work starts",
  ],
  [
    "mr-open part without an MR URL",
    "mr-open",
    { ref: "acme/app!12", number: 12, url: null },
    "!12",
  ],
  [
    "mr-open part without an MR record",
    "mr-open",
    null,
    "Branch and merge request come when the work starts",
  ],
  [
    "merged part without an MR URL",
    "merged",
    null,
    "Branch and merge request come when the work starts",
  ],
] satisfies ReadonlyArray<
  readonly [string, PluginInitiativePart["status"], PluginInitiativePart["mergeRequest"], string]
>)("shows the MR detail for a %s", async (_scenario, status, mergeRequest, label) => {
  await using screen = await render(sheetBoard([part("part-a", { status, mergeRequest })]));
  await screen.getByRole("button", { name: /^part-a, .*\. Open details$/ }).click();
  const dialog = page.getByRole("dialog", { name: "part-a" });
  await expect.element(dialog.getByText(label, { exact: true })).toBeVisible();
  await expect.element(dialog.getByRole("link")).not.toBeInTheDocument();
});

it("uses missing-time labels for invalid timestamps carried by a snapshot", async () => {
  const row = part("part-a", {
    startedAt: "invalid",
    lastEventAt: "",
    gate: { state: "passed", at: "invalid", checks: [] },
  });
  await using screen = await render(sheetBoard([row]));
  await screen.getByRole("button", { name: "part-a, Planned. Open details" }).click();
  const dialog = page.getByRole("dialog", { name: "part-a" });
  await expect.element(dialog.getByText("Not started", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("No activity yet", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("Gate · passed", { exact: true })).toBeVisible();
});

it("keeps the open sheet on the last snapshot while updates are paused and refreshes on recovery", async () => {
  const row = partDetails();
  await using screen = await render(sheetBoard([row]));
  await screen.getByRole("button", { name: /^Checkout retries, .*\. Open details$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await expect.element(dialog).toBeVisible();
  await screen.rerender(sheetBoard([row], "unavailable"));
  const paused = screen.getByText("Updates paused: showing the board as of 1m ago");
  await expect.element(paused).toBeVisible();
  await expect.element(dialog.getByText("checkout-retries", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("One retry timed out", { exact: true })).toBeVisible();

  await screen.rerender(sheetBoard([{ ...row, branch: "checkout-retries-v2" }]));
  await expect.element(paused).not.toBeInTheDocument();
  await expect.element(dialog.getByText("checkout-retries-v2", { exact: true })).toBeVisible();
});

it("offers no row to open while a board is loading, even with a previous snapshot", async () => {
  await using screen = await render(sheetBoard([partDetails()], "loading"));
  const row = screen.getByRole("button", { name: /Open details$/ });
  await expect.element(row).not.toBeInTheDocument();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await screen.rerender(sheetBoard([partDetails()]));
  await row.click();
  await expect.element(page.getByRole("dialog", { name: "Checkout retries" })).toBeVisible();
  await screen.rerender(sheetBoard([partDetails()], "loading"));
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  await expect.element(row).not.toBeInTheDocument();
});

it.each([
  ["running", now, "Gate · running · just now"],
  ["passed", null, "Gate · passed"],
  ["failed", asOf, "Gate · failed · 1m ago"],
] as const)("shows a %s gate with no check details", async (state, at, label) => {
  const row = part("part-a", { gate: { state, at, checks: [] } });
  await using screen = await render(sheetBoard([row]));
  await screen.getByRole("button", { name: "part-a, Planned. Open details" }).click();
  const dialog = page.getByRole("dialog", { name: "part-a" });
  await expect.element(dialog.getByText(label, { exact: true })).toBeVisible();
  await expect.element(dialog.getByText("No check details yet", { exact: true })).toBeVisible();
  await expect.element(dialog.getByText(/^Tasks ·/)).not.toBeInTheDocument();
  await expect.element(dialog.getByRole("list")).not.toBeInTheDocument();
});

it("opens the sheet without a transition under reduced motion", async () => {
  await using screen = await render(sheetBoard([partDetails()]));
  const session = cdp();
  await session.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-motion", value: "reduce" }],
  });
  await using _preference = {
    [Symbol.asyncDispose]: async () => {
      await session.send("Emulation.setEmulatedMedia", { features: [] });
    },
  };
  await screen.getByRole("button", { name: /^Checkout retries, .*\. Open details$/ }).click();
  const dialog = page.getByRole("dialog", { name: "Checkout retries" });
  await expect.element(dialog).toBeVisible();
  expect(getComputedStyle(dialog.element()).transitionProperty).toBe("none");
});

const classTokens = (className: string) => className.split(/\s+/);

const badgeTokens = (variant: "default" | "error" | "success" | "warning" | "secondary") =>
  classTokens(
    (
      /class="([^"]*)"/.exec(renderToStaticMarkup(<Badge variant={variant} />))?.[1] ?? ""
    ).replaceAll("&amp;", "&"),
  );

const defaultBadgeTokens = new Set(badgeTokens("default"));

function isBadge(element: Element | null, variant: "error" | "success" | "warning" | "secondary") {
  if (element === null || element.getAttribute("data-slot") !== "badge") return false;
  const own = new Set(classTokens(element.getAttribute("class") ?? ""));
  return badgeTokens(variant)
    .filter((token) => !defaultBadgeTokens.has(token))
    .every((token) => own.has(token));
}

const badgeWithText = (root: Element, text: string) =>
  Array.from(root.querySelectorAll('[data-slot="badge"]')).find(
    (badge) => badge.textContent?.trim() === text,
  ) ?? null;

it("shows a gate failure as an error badge", async () => {
  const failing = wave(1, "Account access", "active", [part("part-a", { status: "gate-fail" })]);
  await using screen = await render(screenFor(board({ waves: [failing] })));
  await expect.element(screen.getByText("Gate failed")).toBeVisible();
  expect(isBadge(badgeWithText(screen.container, "Gate failed"), "error")).toBe(true);
});

const failedThenRunning = [
  { id: "phase-a", name: "Schema", state: "failed", attempt: 2 },
  { id: "phase-b", name: "Parser", state: "done", attempt: null },
  { id: "phase-c", name: "Watcher", state: "running", attempt: null },
] as const satisfies PluginInitiativePart["phases"];

it("names the running phase in the part row and the recomputed headline when an earlier phase failed", async () => {
  await page.viewport(1000, 700);
  const running = part("part-a", {
    title: "Retry checkout",
    status: "running",
    phases: failedThenRunning,
  });
  await using screen = await render(
    screenFor(
      board({
        waves: [wave(1, "Payment retries", "active", [running])],
        headline: { kind: "needs-you", decisions: 1, part: "part-a" },
      }),
    ),
  );
  await expect
    .element(screen.getByText("Retry checkout is on phase 3 of 3.", { exact: true }))
    .toBeVisible();
  await expect.element(screen.getByText(/^Running · task 3 of 3/, { exact: false })).toBeVisible();
  await expect.element(screen.getByText(/Running · task 1 of 3/)).not.toBeInTheDocument();
});

it("shows the running step and total steps on the branch row", async () => {
  await page.viewport(1000, 700);
  const running = part("part-a", {
    status: "running",
    phases: [
      { id: "phase-a", name: "Schema", state: "done", attempt: null, step: 1 },
      { id: "phase-b", name: "Parser", state: "running", attempt: null, step: 2 },
      { id: "phase-c", name: "Publish", state: "pending", attempt: null, step: 4 },
    ],
  });
  await using screen = await render(
    screenFor(board({ waves: [wave(1, "Payment retries", "active", [running])] })),
  );
  await expect.element(screen.getByText("Running · step 2 of 4", { exact: true })).toBeVisible();
});

it("uses the first unfinished task when step numbers and running tasks are absent", async () => {
  await page.viewport(1000, 700);
  const running = part("part-a", {
    status: "running",
    phases: [
      { id: "phase-a", name: "Schema", state: "done", attempt: null },
      { id: "phase-b", name: "Parser", state: "pending", attempt: null },
      { id: "phase-c", name: "Publish", state: "pending", attempt: null },
    ],
  });
  await using screen = await render(
    screenFor(board({ waves: [wave(1, "Payment retries", "active", [running])] })),
  );
  await expect.element(screen.getByText("Running · task 2 of 3", { exact: true })).toBeVisible();
});

it("says a running part's earlier phase failed, in visible text and in its accessible name, at mobile width", async () => {
  await page.viewport(390, 844);
  try {
    const running = part("part-a", {
      title: "Retry checkout",
      status: "running",
      phases: failedThenRunning,
    });
    await using screen = await render(
      screenFor(board({ waves: [wave(1, "Payment retries", "active", [running])] })),
    );
    const row = screen.getByRole("group", { name: /^Retry checkout, .*failed/ });
    await expect.element(row).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /^Retry checkout, .*failed.*Open details$/ }))
      .toBeVisible();
    await expect.element(row.getByText("Failed", { exact: true })).toBeVisible();
  } finally {
    await page.viewport(1000, 700);
  }
});

it("says a running part's earlier phase failed in the status text at desktop width", async () => {
  await page.viewport(1000, 700);
  const running = part("part-a", {
    title: "Retry checkout",
    status: "running",
    phases: failedThenRunning,
  });
  await using screen = await render(
    screenFor(board({ waves: [wave(1, "Payment retries", "active", [running])] })),
  );
  await expect
    .element(screen.getByText("Running · task 3 of 3 · task 1 failed", { exact: true }))
    .toBeVisible();
  expect(
    isBadge(badgeWithText(screen.container, "Running · task 3 of 3 · task 1 failed"), "error"),
  ).toBe(true);
});

it("says a running part is on its failed phase when no phase is running", async () => {
  await page.viewport(1000, 700);
  const stuck = part("part-a", {
    status: "running",
    phases: [
      { id: "phase-a", name: "Schema", state: "done", attempt: null },
      { id: "phase-b", name: "Parser", state: "failed", attempt: 2 },
    ],
  });
  await using screen = await render(
    screenFor(board({ waves: [wave(1, "Payment retries", "active", [stuck])] })),
  );
  await expect
    .element(screen.getByText("Running · task 2 of 2 failed", { exact: true }))
    .toBeVisible();
});

it("offers no review view on the empty page", async () => {
  using _connected = connectOnly(environmentId);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([readyEnvironment(environmentId, [])]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect.element(screen.getByText("Nothing on the board yet", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Review open initiatives" }))
    .not.toBeInTheDocument();
});

it("offers the review view while an open initiative exists", async () => {
  using _connected = connectOnly(environmentId);
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")])]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect
    .element(screen.getByRole("link", { name: "Review open initiatives" }))
    .toHaveAttribute("href", "/board?view=review");
});

it("lists open initiatives that are not on the board in the review view", async () => {
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  using _list = vi
    .spyOn(liveAtoms, "useBoardEnvironments")
    .mockReturnValue([
      readyEnvironment(
        environmentId,
        [liveInitiative("alpha", "Alpha"), liveInitiative("bravo", "Bravo")],
        { board: boardState([placement("alpha", "now", 0)]) },
      ),
    ]);
  const router = boardRouter("/board?view=review");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect.element(screen.getByRole("row", { name: /Alpha/ })).toBeVisible();
  await expect.element(screen.getByRole("row", { name: /Bravo/ })).toBeVisible();
});

it("adds an open initiative that is not on the board, listing every connected environment's newest first", async () => {
  using _clock = pinClock();
  using _connected = connectOnly(environmentId, secondEnvironmentId);
  using _labels = labelEnvironments();
  using _permissions = allowBoardActions();
  using edits = captureEdits();
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(
      environmentId,
      [
        { ...liveInitiative("alpha", "Alpha"), lastLedgerEventAt: minutesAgo(5) },
        { ...liveInitiative("bravo", "Bravo"), lastLedgerEventAt: daysAgo(3) },
        { ...liveInitiative("charlie", "Charlie"), lastLedgerEventAt: minutesAgo(60) },
        { ...liveInitiative("delta", "Delta"), closed: true, lastLedgerEventAt: minutesAgo(1) },
      ],
      { board: boardState([placement("alpha", "next", 0)]) },
    ),
    readyEnvironment(
      secondEnvironmentId,
      [
        {
          ...liveInitiative("echo", "Echo"),
          parts: [],
          lastLedgerEventAt: minutesAgo(120),
        },
      ],
      { board: boardState([]) },
    ),
  ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  using fresh = freshRegistry();
  await using screen = await render(
    <RegistryContext.Provider value={fresh.registry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
    { router: false },
  );
  await screen.getByRole("button", { name: "Add initiative" }).click();
  const dialog = page.getByRole("dialog", { name: "Add initiative" });
  await expect.element(dialog).toBeVisible();
  await expect
    .element(dialog.getByPlaceholder("Add an open initiative to the board…"))
    .toBeVisible();
  await expect.element(dialog.getByText("Open, not on the board")).toBeVisible();
  await expect.element(dialog.getByText("Add to Next")).toBeVisible();
  const options = () =>
    dialog
      .getByRole("option")
      .elements()
      .map((option) => option.textContent);
  await vi.waitFor(() => {
    expect(options()).toEqual([
      "Charliedevbox · 1 of 2 merged1h ago",
      "EchoMacBook Pro · No parts yet2h ago",
      "Bravodevbox · 1 of 2 merged3d ago",
    ]);
  });

  await dialog.getByRole("option", { name: /Charlie/ }).click();
  await expect.element(dialog).not.toBeInTheDocument();
  await vi.waitFor(() => {
    expect(edits.sent).toEqual([
      { environmentId, input: { edit: { kind: "add", slug: "charlie" }, expectedRevision: 3 } },
    ]);
  });
});

it("shows the empty board with its Add initiative button and no lanes when nothing is on the board", async () => {
  using _connected = connectOnly(environmentId);
  using _permissions = allowBoardActions();
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")], {
      board: boardState([]),
    }),
  ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  using fresh = freshRegistry();
  await using screen = await render(
    <RegistryContext.Provider value={fresh.registry}>
      <RouterProvider router={router} />
    </RegistryContext.Provider>,
    { router: false },
  );
  await expect.element(screen.getByText("Nothing on the board yet", { exact: true })).toBeVisible();
  await expect
    .element(
      screen.getByText(
        "A card appears when a chat starts planning an initiative, or when you add one.",
      ),
    )
    .toBeVisible();
  for (const name of ["Parked", "Later", "Next", "Now", "Done"]) {
    await expect.element(screen.getByRole("region", { name })).not.toBeInTheDocument();
  }
  const add = screen.getByRole("button", { name: "Add initiative" }).elements();
  expect(add).toHaveLength(2);
  expect(getComputedStyle(add[1]!).backgroundColor).not.toBe(
    getComputedStyle(add[0]!).backgroundColor,
  );
  await userEvent.click(add[1]!);
  const dialog = page.getByRole("dialog", { name: "Add initiative" });
  await expect.element(dialog.getByRole("option", { name: /Alpha/ })).toBeVisible();
});

it("shows each environment's notice above the lanes, keeps its cards, and turns moving off while its placements are unreadable", async () => {
  using _clock = pinClock();
  using _connected = connectOnly(environmentId, secondEnvironmentId);
  using _labels = labelEnvironments();
  using _permissions = allowBoardActions();
  using _list = vi.spyOn(liveAtoms, "useBoardEnvironments").mockReturnValue([
    readyEnvironment(environmentId, [liveInitiative("alpha", "Alpha")], {
      board: boardState([placement("alpha", "next", 0)], { unreadable: "bad json" }),
    }),
    readyEnvironment(secondEnvironmentId, [liveInitiative("bravo", "Bravo")], {
      readFailure: { at: asOf, detail: "dp exited 1" },
      readAt: minutesAgo(3),
    }),
  ]);
  const router = boardRouter("/board");
  // This fixture supplies the board route.
  await using screen = await render(<RouterProvider router={router} />, { router: false });
  await expect
    .element(
      screen.getByText(
        "Can't read the board placements on devbox, so moving and closing are off there: bad json",
      ),
    )
    .toBeVisible();
  await expect
    .element(screen.getByText("Couldn't read dispatch on MacBook Pro. Last read 3 min ago."))
    .toBeVisible();
  await expect.element(screen.getByRole("link", { name: /Alpha/ })).toBeVisible();
  await expect.element(screen.getByRole("link", { name: /Bravo/ })).toBeVisible();

  await screen.getByRole("button", { name: "Actions for Alpha" }).click();
  await expect
    .element(page.getByRole("menuitem", { name: "Move to" }))
    .toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");
  await screen.getByRole("button", { name: "Actions for Bravo" }).click();
  await expect
    .element(page.getByRole("menuitem", { name: "Move to" }))
    .not.toHaveAttribute("aria-disabled", "true");
});
