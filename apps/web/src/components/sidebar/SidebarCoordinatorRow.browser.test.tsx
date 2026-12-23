import "~/index.css";

import {
  EnvironmentId,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  ProviderInstanceId,
  type CoordinatorProfile,
  type CoordinatorSnapshot,
  type CoordinatorThreadRecord,
  type Fact,
} from "@t3tools/contracts";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import * as DateTime from "effect/DateTime";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { makeThreadFixture } from "../../test-fixtures";
import { act, render as renderAt, type Screen } from "../../../test/render";
import type { CoordinatorFeed } from "../coordinator/coordinatorView.logic";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { coordinatorHomes } from "./coordinatorHomes.logic";
import {
  SidebarCoordinatedMark,
  SidebarCoordinatedStatus,
  SidebarCoordinatorRow,
} from "./SidebarCoordinatorRow";

const local = (hours: number, minutes: number) =>
  new Date(2026, 11, 14, hours, minutes).toISOString();

// Pinned so day-aware timestamps do not read "yesterday at" once the real date passes the fixtures' day.
const render: typeof renderAt = (ui, options) => {
  vi.setSystemTime(new Date(local(13, 48)));
  return renderAt(ui, options);
};
const ENV = EnvironmentId.make("environment-devbox");
const OTHER_ENV = EnvironmentId.make("environment-laptop");
const COORDINATOR = ThreadId.make("thread-coordinator");

const state = vi.hoisted(() => ({
  home: null as unknown,
  tab: "threads" as string,
  setTab: (_tab: string) => {},
  coordinatorShell: null as unknown,
  version: 0,
  listeners: new Set<() => void>(),
}));

/** The real hooks are subscriptions; these re-render their readers when a test publishes. */
function publish(change: () => void) {
  change();
  state.version += 1;
  for (const listener of state.listeners) listener();
}

vi.mock("../coordinator/useCoordinator", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  };
  return {
    useCoordinatorHome: () => {
      useSyncExternalStore(subscribe, () => state.version);
      return state.home;
    },
    useCoordinatorHomes: () => {
      useSyncExternalStore(subscribe, () => state.version);
      const home = state.home as ReturnType<typeof homeOf> | null;
      if (home === null) return [];
      const { environmentId, feed, threadId, profile } = home;
      return coordinatorHomes([{ environmentId, feed, remembered: { threadId, profile } }]).map(
        (entry) => ({ ...entry, feed }),
      );
    },
    useCoordinatorNow: () => new Date(new Date(2026, 11, 14, 13, 48).toISOString()),
    useCoordinatorFeed: () => ({ kind: "loading" }),
    useCoordinatorPanelTab: () => [state.tab, (tab: string) => state.setTab(tab)],
  };
});
vi.mock("~/hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/hooks/useSettings")>()),
  usePrimarySettings: (select: (settings: { timestampFormat: "24-hour" }) => unknown) =>
    select({ timestampFormat: "24-hour" }),
}));
vi.mock("~/state/entities", async (importOriginal) => {
  const { useSyncExternalStore } = await import("react");
  return {
    ...(await importOriginal<typeof import("~/state/entities")>()),
    useQuietThreadShell: () => {
      useSyncExternalStore(
        (listener) => {
          state.listeners.add(listener);
          return () => state.listeners.delete(listener);
        },
        () => state.version,
      );
      return state.coordinatorShell;
    },
    useProject: (ref: { projectId: string } | null) =>
      ref === null
        ? null
        : {
            id: ref.projectId,
            environmentId: "environment-devbox",
            title: ref.projectId,
            workspaceRoot: `/work/${ref.projectId}`,
            projectIcon: { kind: "emoji", emoji: "🛰️" },
          },
  };
});

const fact = <A,>(value: A | null, over: Partial<Fact<A>> = {}): Fact<A> => ({
  value,
  source: "rucode-events",
  observedAt: local(13, 47),
  budgetSeconds: null,
  ...over,
});

function thread(
  id: string,
  overrides: Partial<CoordinatorThreadRecord> = {},
): CoordinatorThreadRecord {
  const threadId = ThreadId.make(id);
  return {
    threadId,
    projectId: ProjectId.make("cc-plugins"),
    title: `Title ${id}`,
    link: {
      threadId,
      overseerThreadId: COORDINATOR,
      reason: "dispatch-driver",
      createdAt: local(9, 0),
      createdBy: "auto",
      releasedAt: null,
    },
    provider: fact({ providerKind: "codex", model: null }),
    helpers: fact({ claude: 0, codex: 0 }),
    status: fact({ threadStatus: "running", update: null, needs: "nothing" }),
    stage: fact({ stage: "building", step: "part 2 of 4", stageSource: "dispatch" }),
    health: "ok",
    group: "on-track",
    waitingOn: fact(null),
    nextExpected: fact(null),
    spend: fact({
      usd: 1,
      ceilingUsd: null,
      ceilingSource: null,
      driverUsd: 1,
      helpersUsd: 0,
      unpricedTurns: 0,
    }),
    run: fact(null),
    progress: fact([]),
    pullRequests: fact([]),
    stageClaim: null,
    hold: null,
    lastHeardAt: local(13, 40),
    ...overrides,
  };
}

const NEEDS = thread("duet", {
  group: "needs-you",
  waitingOn: fact({ kind: "person", label: "Your merge", since: local(13, 18) }),
  lastHeardAt: local(13, 45),
  stage: fact({ stage: "ready-to-merge", step: "your call", stageSource: "dispatch" }),
});
const STALE = thread("gateway", {
  health: "stale",
  group: "watching",
  lastHeardAt: local(13, 1),
  stage: fact({ stage: "in-review", step: "round 2", stageSource: "dispatch" }),
});
const PAUSED = thread("slack", {
  group: "paused",
  hold: { until: local(18, 0), reason: "Evening", setBy: "person" },
  lastHeardAt: local(12, 0),
});
const PROGRESS = thread("airspace", {
  progress: fact([{ kind: "phases", done: 3, total: 5 }]),
  lastHeardAt: local(13, 46),
});
const DUE = thread("recall", {
  nextExpected: fact({ label: "Status check", dueAt: local(14, 45), basis: "coordinator" }),
  lastHeardAt: local(13, 30),
});
const NINE = [
  NEEDS,
  STALE,
  PAUSED,
  PROGRESS,
  DUE,
  thread("audit", { lastHeardAt: local(13, 10) }),
  thread("ssh", { lastHeardAt: local(13, 20) }),
  thread("review", { lastHeardAt: local(13, 25) }),
  thread("dispatch", { lastHeardAt: local(13, 5) }),
];

function snapshot(
  threads: ReadonlyArray<CoordinatorThreadRecord>,
  counts = { waitsForYou: 1, toReview: 1 },
): CoordinatorSnapshot {
  return {
    generatedAt: local(13, 47),
    coordinatorThreadId: COORDINATOR,
    sources: [],
    threads,
    calls: { open: [], reviewedToday: [], implementationToday: [], counts },
  } as unknown as CoordinatorSnapshot;
}

const live = (snap: CoordinatorSnapshot): CoordinatorFeed => ({
  kind: "live",
  snapshot: snap,
  receivedAt: new Date(local(13, 47)),
});
const lost = (snap: CoordinatorSnapshot) => ({
  kind: "lost" as const,
  snapshot: snap,
  receivedAt: new Date(local(13, 47)),
  lostSince: new Date(local(13, 48)),
});
const homeOf = (feed: CoordinatorFeed, environmentId = ENV) => ({
  environmentId,
  coordinatorThreadId: COORDINATOR,
  threadId: COORDINATOR,
  feedKind: feed.kind,
  profile: "snapshot" in feed ? (feed.snapshot.profile ?? null) : null,
  feed,
});

const workingShell = makeThreadFixture({
  environmentId: ENV,
  id: COORDINATOR,
  title: "Coordinator",
  modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "Opus" },
  runtime: {
    status: "running",
    activeRunId: RunId.make("run-active"),
    providerInstanceId: ProviderInstanceId.make("claude"),
    providerName: "claude",
    lastError: null,
    updatedAt: local(13, 47),
  },
  latestRun: {
    runId: RunId.make("run-active"),
    status: "running",
    requestedAt: local(13, 40),
    startedAt: local(13, 40),
    completedAt: null,
    assistantMessageId: null,
  },
});
const idleShell = makeThreadFixture({
  environmentId: ENV,
  id: COORDINATOR,
  title: "Coordinator",
  modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "Opus" },
});

/** The shell as a server sends it while one of the coordinator's call cards is open. */
const withOpenCard = (shell: typeof idleShell, status = shell.source.status) =>
  presentThreadShell(ENV, {
    ...shell.source,
    status,
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("question:call-1:1"),
      kind: "user_input",
      createdAt: DateTime.makeUnsafe(local(13, 45)),
      blocking: false,
      callCardsOnly: true,
    },
  });

function arrange(feed: CoordinatorFeed | null, shell: unknown = idleShell) {
  state.home = feed === null ? null : homeOf(feed);
  state.coordinatorShell = shell;
  state.tab = "threads";
  const setTab = vi.fn();
  state.setTab = setTab;
  return { setTab };
}

const coordinatorRow = (screen: Screen) => {
  const row = screen.container.querySelector<HTMLElement>("[data-sidebar-row='coordinator']");
  if (row === null) throw new Error("no coordinator row");
  return row;
};
const marks = (screen: Screen) =>
  Array.from(
    screen.container.querySelectorAll<HTMLElement>("[data-run-mark]"),
    (mark) => mark.dataset.runMark,
  );
const card = () => document.querySelector<HTMLElement>("[data-coordinator-card]");
const cardRowIds = () =>
  Array.from(
    card()?.querySelectorAll<HTMLElement>("[data-card-row], [role='separator']") ?? [],
    (row) => row.dataset.cardRow ?? "separator",
  );
const cardRow = (id: string) => card()?.querySelector<HTMLElement>(`[data-card-row="${id}"]`);

async function openCard(screen: Screen) {
  await userEvent.hover(coordinatorRow(screen));
  await vi.waitFor(() => expect(card()).not.toBeNull());
}

describe("SidebarCoordinatorRow", () => {
  it("renders nothing while no environment names a coordinator", async () => {
    arrange(null);
    await using screen = await render(<SidebarCoordinatorRow />);
    expect(screen.container.querySelector("[data-coordinator-pinned]")).toBeNull();
  });

  it("shows the coordinator's own failed turn in place of the run marks", async () => {
    arrange(live(snapshot(NINE)), {
      ...idleShell,
      runtime: { ...workingShell.runtime, status: "failed" },
    });
    await using screen = await render(<SidebarCoordinatorRow />);

    expect(coordinatorRow(screen).getAttribute("aria-label")).toContain(", Failed");
    expect(screen.container.querySelector("[data-coordinator-status]")?.textContent).toBe("Failed");
    expect(marks(screen)).toEqual([]);
  });

  it("keeps the calls badge beside a failed turn, which an open card does not hide", async () => {
    arrange(live(snapshot(NINE)), withOpenCard(workingShell, "failed"));
    await using screen = await render(<SidebarCoordinatorRow />);

    expect(screen.container.querySelector("[data-coordinator-status]")?.textContent).toBe("Failed");
    expect(screen.container.querySelector("[data-calls-badge]")?.textContent).toBe("1");
  });

  it("pins the coordinator with a mark per run, the run count and the calls that need the person", async () => {
    arrange(live(snapshot(NINE)));
    await using screen = await render(<SidebarCoordinatorRow />);
    const row = coordinatorRow(screen);

    expect(row.getAttribute("aria-label")).toBe(
      "Coordinator, pinned, 9 runs, 1 needs you, 1 stale, 1 call needs you",
    );
    expect(row.tabIndex).toBe(0);
    expect(row.textContent).toContain("Coordinator");
    expect(marks(screen)).toEqual([
      "needs-you",
      "stale",
      "paused",
      "normal",
      "normal",
      "normal",
      "normal",
      "normal",
      "normal",
    ]);
    expect(screen.container.querySelector("[data-run-count]")?.textContent).toBe("9");
    expect(screen.container.querySelector("[data-run-overflow]")).toBeNull();
    expect(screen.container.querySelector("[data-calls-badge]")?.textContent).toBe("1");
    expect(getComputedStyle(document.querySelector("ul[data-coordinator-pinned]")!).position).toBe(
      "sticky",
    );
  });

  it("draws needs-you solid, stale and paused as outlines and normal runs dim", async () => {
    arrange(live(snapshot(NINE)));
    await using screen = await render(<SidebarCoordinatorRow />);
    const style = (kind: string) =>
      getComputedStyle(screen.container.querySelector(`[data-run-mark="${kind}"]`)!);
    const transparent = (color: string) => color === "rgba(0, 0, 0, 0)" || color === "transparent";

    expect(transparent(style("needs-you").backgroundColor)).toBe(false);
    expect(transparent(style("normal").backgroundColor)).toBe(false);
    expect(transparent(style("stale").backgroundColor)).toBe(true);
    expect(style("stale").boxShadow).not.toBe("none");
    expect(transparent(style("paused").backgroundColor)).toBe(true);
    expect(style("paused").boxShadow).not.toBe("none");
    expect(style("needs-you").width).toBe("6px");
    expect(style("needs-you").height).toBe("10px");
  });

  it("names each kind of run in the marks' tooltip", async () => {
    arrange(live(snapshot(NINE)));
    await using screen = await render(<SidebarCoordinatorRow />);
    await userEvent.hover(screen.container.querySelector<HTMLElement>("[data-run-marks]")!);
    await expect
      .element(page.getByText("9 runs · 1 needs you · 1 stale · 1 paused", { exact: true }))
      .toBeVisible();
  });

  it("says the badge's calls need the person, and shows no badge for calls to review", async () => {
    arrange(live(snapshot(NINE, { waitsForYou: 2, toReview: 3 })));
    await using screen = await render(<SidebarCoordinatorRow />);
    const badge = screen.container.querySelector<HTMLElement>("[data-calls-badge]");
    expect(badge?.textContent).toBe("2");
    await userEvent.hover(badge!);
    await expect
      .element(page.getByText("2 of the coordinator's calls need you", { exact: true }))
      .toBeVisible();

    await act(() =>
      publish(() => {
        state.home = homeOf(live(snapshot(NINE, { waitsForYou: 0, toReview: 3 })));
      }),
    );
    expect(screen.container.querySelector("[data-calls-badge]")).toBeNull();
    expect(coordinatorRow(screen).getAttribute("aria-label")).toBe(
      "Coordinator, pinned, 9 runs, 1 needs you, 1 stale, 0 calls need you",
    );
  });

  it("draws 16 bars and +N past 16 runs", async () => {
    const threads = Array.from({ length: 18 }, (_, index) => thread(`run-${index}`));
    arrange(live(snapshot(threads)));
    await using screen = await render(<SidebarCoordinatorRow />);
    expect(marks(screen)).toHaveLength(16);
    expect(screen.container.querySelector("[data-run-overflow]")?.textContent).toBe("+2");
    expect(screen.container.querySelector("[data-run-count]")?.textContent).toBe("18");
  });

  it("reads Nothing to oversee with no marks, still counts its calls, and says so in the card", async () => {
    arrange(live(snapshot([], { waitsForYou: 1, toReview: 0 })));
    await using screen = await render(<SidebarCoordinatorRow />);
    const row = coordinatorRow(screen);
    expect(row.textContent).toBe("Coordinator1");
    expect(row.getAttribute("aria-label")).toBe(
      "Coordinator, pinned, nothing to oversee, 1 call needs you",
    );
    expect(marks(screen)).toEqual([]);
    expect(screen.container.querySelector("[data-calls-badge]")?.textContent).toBe("1");

    await openCard(screen);
    expect(card()?.textContent).toContain(
      "Nothing to oversee yet. Threads you hand to the coordinator are listed here.",
    );
    expect(card()?.querySelector("[data-card-row]")).toBeNull();
  });

  it("shows the glyph and name with no marks while loading, then the marks once a snapshot arrives", async () => {
    arrange({ kind: "loading" });
    await using screen = await render(<SidebarCoordinatorRow />);
    const row = coordinatorRow(screen);
    expect(row.getAttribute("aria-label")).toBe("Coordinator, pinned");
    expect(row.querySelector("[data-coordinator-glyph]")).not.toBeNull();
    expect(row.textContent).toContain("Coordinator");
    expect(marks(screen)).toEqual([]);
    expect(screen.container.querySelector("[data-calls-badge]")).toBeNull();

    await act(() =>
      publish(() => {
        state.home = homeOf(live(snapshot([thread("first")])));
      }),
    );
    expect(marks(screen)).toEqual(["normal"]);
  });

  it("removes a remembered row and shows no error when loading fails", async () => {
    arrange({ kind: "loading" });
    await using screen = await render(<SidebarCoordinatorRow />);
    expect(coordinatorRow(screen).getAttribute("aria-label")).toBe("Coordinator, pinned");

    await act(() =>
      publish(() => {
        state.home = homeOf({ kind: "failed", detail: "socket closed", retry: vi.fn() });
      }),
    );
    expect(screen.container.querySelector("[data-coordinator-pinned]")).toBeNull();
    expect(screen.container.textContent).not.toContain("unreachable");
    expect(card()).toBeNull();
  });

  it("dims the row with the loss time and makes the card's values unknown", async () => {
    arrange(lost(snapshot(NINE)));
    await using screen = await render(<SidebarCoordinatorRow />);
    const row = coordinatorRow(screen);
    expect(row.getAttribute("aria-label")).toBe("Coordinator, pinned, unknown since 13:48");
    expect(row.querySelector("[data-coordinator-lost]")?.textContent).toBe("since 13:48");
    expect(Number(getComputedStyle(row).opacity)).toBeLessThan(1);
    expect(marks(screen)).toEqual([]);
    expect(screen.container.querySelector("[data-calls-badge]")).toBeNull();
    expect(coordinatorRow(screen).getAttribute("aria-label")).not.toContain("to review");

    await openCard(screen);
    expect(card()!.querySelector("[data-calls-badge]")).toBeNull();
    expect(card()!.textContent).not.toContain("9 runs");
    expect(card()!.textContent).toContain("Review");
    const rows = card()!.querySelectorAll("[data-card-row]");
    expect(rows).toHaveLength(9);
    for (const entry of rows) {
      expect(entry.querySelector("[data-unknown-since]")?.textContent).toBe("since 13:47");
      expect(entry.querySelector("[data-stage-track]")?.getAttribute("data-stage-track")).toBe(
        "unknown",
      );
    }
  });

  it("shows the profile name and opens that environment's coordinator on click and Enter", async () => {
    const profile: CoordinatorProfile = {
      name: "Work",
      scope: { patterns: [], unmatched: true },
      providerInstanceId: "codex",
      model: "gpt-6",
      dailyBudgetUsd: 10,
      createdAt: local(13, 47),
    };
    arrange(live({ ...snapshot(NINE), profile }));
    await using screen = await render(<SidebarCoordinatorRow />);
    expect(coordinatorRow(screen).getAttribute("aria-label")).toBe(
      "Work, pinned, 9 runs, 1 needs you, 1 stale, 1 call needs you",
    );
    await userEvent.click(coordinatorRow(screen));
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe(`/coordinator/${ENV}`),
    );

    await screen.router!.navigate({ to: "/" });
    coordinatorRow(screen).focus();
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe(`/coordinator/${ENV}`),
    );
  });
});

describe("SidebarCoordinatorRow glyph", () => {
  it("turns the glyph while the coordinator works, paused off screen, and keeps it still otherwise", async () => {
    arrange(live(snapshot(NINE)), withOpenCard(workingShell));
    await using screen = await render(<SidebarCoordinatorRow />);
    const glyph = screen.container.querySelector<SVGElement>("[data-coordinator-glyph]")!;
    expect(glyph.dataset.coordinatorGlyph).toBe("working");
    expect(glyph.classList.contains("motion-reduce:animate-status-pulse")).toBe(true);
    expect(getComputedStyle(glyph).animationName).toBe("coordinator-turn");
    await vi.waitFor(() =>
      expect(glyph.style.getPropertyValue("--visible-animation-state")).toBe("running"),
    );
    expect(getComputedStyle(glyph).animationPlayState).toBe("running");
    glyph.style.setProperty("--visible-animation-state", "paused");
    expect(getComputedStyle(glyph).animationPlayState).toBe("paused");

    await act(() =>
      publish(() => {
        state.coordinatorShell = idleShell;
      }),
    );
    const still = screen.container.querySelector<SVGElement>("[data-coordinator-glyph]")!;
    expect(still.dataset.coordinatorGlyph).toBe("still");
    expect(getComputedStyle(still).animationName).toBe("none");
  });
});

describe("SidebarCoordinatorCard", () => {
  it("opens on hover with the model, run count, stage key and runs in order", async () => {
    arrange(live(snapshot(NINE)));
    await using screen = await render(<SidebarCoordinatorRow />);
    await openCard(screen);

    expect(card()?.textContent).toContain("Opus · 9 runs");
    const key = card()!.querySelector<HTMLElement>("[data-stage-key]")!;
    expect(key.textContent).toBe("PlanShip");
    await userEvent.hover(key);
    await expect
      .element(
        page.getByText("Stages: Planning, Building, Testing, In review, Ready to merge, Shipping", {
          exact: true,
        }),
      )
      .toBeVisible();
    expect(cardRowIds()).toEqual([
      "duet",
      "gateway",
      "separator",
      "airspace",
      "recall",
      "review",
      "ssh",
      "audit",
      "dispatch",
      "slack",
    ]);
  });

  it("shows one datum per run under its title", async () => {
    arrange(live(snapshot(NINE)));
    await using screen = await render(<SidebarCoordinatorRow />);
    await openCard(screen);

    const datum = (id: string) => cardRow(id)?.querySelector<HTMLElement>("[data-datum]");
    expect(datum("duet")?.dataset.datum).toBe("waiting");
    expect(datum("duet")?.textContent).toBe("Your merge30m");
    expect(datum("gateway")?.dataset.datum).toBe("no-word");
    expect(datum("gateway")?.textContent).toBe("47m");
    expect(datum("airspace")?.dataset.datum).toBe("progress");
    expect(datum("airspace")?.textContent).toBe("3/5");
    expect(
      Array.from(
        datum("airspace")!.querySelectorAll<HTMLElement>("[data-pip]"),
        (pip) => pip.dataset.pip,
      ),
    ).toEqual(["on", "on", "on", "off", "off"]);
    expect(datum("slack")?.dataset.datum).toBe("hold");
    expect(datum("slack")?.textContent).toBe("18:00");
    expect(datum("recall")?.dataset.datum).toBe("due");
    expect(datum("recall")?.textContent).toBe("~14:45");
    expect(datum("audit")).toBeNull();
    for (const id of ["duet", "gateway"]) {
      expect(datum(id)?.classList.contains("text-warning-foreground")).toBe(true);
    }
  });

  it("counts open runs only and folds each helper into its run's row, with a helper's wait", async () => {
    const helper = (id: string, parent: string, over: Partial<CoordinatorThreadRecord> = {}) =>
      thread(id, {
        helper: { parentThreadId: ThreadId.make(parent), running: true },
        stage: fact(null),
        health: "stale",
        ...over,
      });
    arrange(
      live(
        snapshot([
          ...NINE,
          thread("closed", { settledAt: local(9, 0) }),
          helper("fixer", "audit"),
          helper("asker", "ssh", {
            group: "needs-you",
            waitingOn: fact({ kind: "person", label: "Pick a schema", since: local(13, 30) }),
          }),
        ]),
      ),
    );
    await using screen = await render(<SidebarCoordinatorRow />);
    expect(screen.container.querySelector("[data-run-count]")?.textContent).toBe("9");
    expect(marks(screen)).toEqual([
      "needs-you",
      "needs-you",
      "stale",
      "paused",
      "normal",
      "normal",
      "normal",
      "normal",
      "normal",
    ]);

    await openCard(screen);
    expect(card()?.textContent).toContain("Opus · 9 runs");
    expect(cardRowIds()).toEqual([
      "duet",
      "ssh",
      "gateway",
      "separator",
      "airspace",
      "recall",
      "review",
      "audit",
      "dispatch",
      "slack",
    ]);
    expect(cardRow("audit")?.querySelector("[data-card-helpers]")?.textContent).toBe("1 helper");
    expect(cardRow("ssh")?.querySelector("[data-datum]")?.textContent).toBe("Pick a schema18m");
    expect(cardRow("duet")?.querySelector("[data-card-helpers]")).toBeNull();
  });

  it("scrolls the card's rows past about ten, keeping its header and Review in view", async () => {
    arrange(
      live(
        snapshot(
          Array.from({ length: 16 }, (_, index) =>
            thread(`run-${index}`, { lastHeardAt: local(13, index) }),
          ),
        ),
      ),
    );
    await using screen = await render(<SidebarCoordinatorRow />);
    await openCard(screen);
    const viewport = card()!.querySelector<HTMLElement>("[data-slot='scroll-area-viewport']")!;
    await vi.waitFor(() => expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight));
    const rowHeight = cardRow("run-0")!.getBoundingClientRect().height;
    expect(viewport.clientHeight / rowHeight).toBeGreaterThan(9);
    expect(viewport.clientHeight / rowHeight).toBeLessThan(12);
    await expect.element(page.getByRole("button", { name: "Review", exact: true })).toBeVisible();
    await expect.element(card()!.querySelector<HTMLElement>("[data-stage-key]")!).toBeVisible();
  });

  it("shows what a run's current step means when its stage track is hovered", async () => {
    arrange(live(snapshot(NINE)));
    await using screen = await render(<SidebarCoordinatorRow />);
    await openCard(screen);

    const row = cardRow("gateway")!;
    const description = row.querySelector<HTMLElement>("[data-stage-description]")!;
    expect(description.textContent).toBe("In review · round 2");
    await vi.waitFor(() => expect(getComputedStyle(description).opacity).toBe("0"));
    await userEvent.hover(row.querySelector<HTMLElement>("[data-stage-track]")!);
    await vi.waitFor(() => expect(getComputedStyle(description).opacity).toBe("1"));
  });

  it("opens when the row takes keyboard focus", async () => {
    arrange(live(snapshot(NINE)));
    await using screen = await render(<SidebarCoordinatorRow />);
    await userEvent.keyboard("{Shift}");
    coordinatorRow(screen).focus();
    await vi.waitFor(() => expect(card()).not.toBeNull());
    expect(cardRowIds()[0]).toBe("duet");
  });

  it("opens the coordinator desk from Review without selecting a tab", async () => {
    const { setTab } = arrange(live(snapshot(NINE)));
    await using screen = await render(<SidebarCoordinatorRow />);
    await openCard(screen);
    expect(card()?.querySelector("[data-calls-badge]")?.textContent).toBe("1");

    await page.getByRole("button", { name: "Review", exact: true }).click();
    expect(setTab).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(screen.router?.state.location.pathname).toBe(`/coordinator/${ENV}`),
    );
  });

  it("opens a run's thread from its row", async () => {
    arrange(live(snapshot(NINE)));
    await using screen = await render(<SidebarCoordinatorRow />);
    await openCard(screen);
    await page.getByRole("button", { name: "Title airspace", exact: true }).click();
    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(`/${ENV}/airspace`));
  });
});

describe("coordinated thread rows", () => {
  const ui = (threadId: string, environmentId = ENV) => (
    <SharedTooltipProvider>
      <span data-testid="row">
        <SidebarCoordinatedMark environmentId={environmentId} threadId={ThreadId.make(threadId)} />
        <SidebarCoordinatedStatus
          environmentId={environmentId}
          threadId={ThreadId.make(threadId)}
          fallback={<span data-testid="time">5m</span>}
        />
      </span>
    </SharedTooltipProvider>
  );
  const mark = (screen: Screen) =>
    screen.container.querySelector<HTMLElement>("[data-coordinated-mark]");

  it("marks a coordinated thread with a muted orbit and keeps its time", async () => {
    arrange(live(snapshot(NINE)));
    await using screen = await render(ui("audit"));
    expect(mark(screen)?.dataset.coordinatedMark).toBe("normal");
    expect(mark(screen)?.getAttribute("aria-label")).toBe("Overseen by the coordinator");
    expect(mark(screen)?.classList.contains("text-warning-foreground")).toBe(false);
    expect(screen.getByTestId("time").element().textContent).toBe("5m");
    await userEvent.hover(mark(screen)!);
    await expect
      .element(page.getByText("Overseen by the coordinator", { exact: true }).last())
      .toBeVisible();
  });

  it.each(["duet", "gateway"])("tints the mark warning when %s needs a look", async (id) => {
    arrange(live(snapshot(NINE)));
    await using screen = await render(ui(id));
    expect(mark(screen)?.dataset.coordinatedMark).toBe("warning");
    expect(mark(screen)?.getAttribute("aria-label")).toBe(
      "Overseen by the coordinator, needs attention",
    );
    expect(mark(screen)?.classList.contains("text-warning-foreground")).toBe(true);
  });

  it("shows how long a silent coordinated thread has been quiet in place of its time", async () => {
    arrange(live(snapshot(NINE)));
    await using screen = await render(ui("gateway"));
    const silent = screen.container.querySelector<HTMLElement>("[data-coordinated-stale]")!;
    expect(silent.textContent).toBe("47m");
    expect(silent.classList.contains("text-warning-foreground")).toBe(true);
    expect(screen.container.querySelector("[data-testid='time']")).toBeNull();
    await userEvent.hover(silent);
    await expect.element(page.getByText("No word since 13:01", { exact: true })).toBeVisible();
  });

  it("leaves a needs-you thread's time in place", async () => {
    arrange(live(snapshot(NINE)));
    await using screen = await render(ui("duet"));
    expect(screen.container.querySelector("[data-coordinated-stale]")).toBeNull();
    expect(screen.getByTestId("time").element().textContent).toBe("5m");
  });

  it.each([
    ["a thread the coordinator does not oversee", "unknown-thread", ENV],
    ["a thread on another environment", "audit", OTHER_ENV],
  ])("draws nothing for %s", async (_, id, environmentId) => {
    arrange(live(snapshot(NINE)));
    await using screen = await render(ui(id, environmentId));
    expect(mark(screen)).toBeNull();
    expect(screen.getByTestId("time").element().textContent).toBe("5m");
  });

  it("draws nothing before the first snapshot, and nothing for a released thread", async () => {
    arrange({ kind: "loading" });
    await using screen = await render(ui("audit"));
    expect(mark(screen)).toBeNull();

    const released = thread("audit");
    await act(() =>
      publish(() => {
        state.home = homeOf(
          live(snapshot([{ ...released, link: { ...released.link, releasedAt: local(13, 0) } }])),
        );
      }),
    );
    expect(mark(screen)).toBeNull();
  });

  it("marks every coordinated row silent once the feed is lost", async () => {
    arrange(lost(snapshot(NINE)));
    await using screen = await render(ui("audit"));
    expect(mark(screen)?.dataset.coordinatedMark).toBe("warning");
    expect(screen.container.querySelector("[data-coordinated-stale]")?.textContent).toBe("38m");
  });
});
