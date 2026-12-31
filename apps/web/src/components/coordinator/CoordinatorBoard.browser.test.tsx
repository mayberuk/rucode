import "~/index.css";

import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorError,
  type BoardRow,
  type BoardSegment,
  type CoordinatorBoard as CoordinatorBoardData,
  type CoordinatorSnapshot,
  type CoordinatorSource,
  type CoordinatorThreadRecord,
  type Fact,
  type HostView,
  type Spend,
} from "@t3tools/contracts/coordinator";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useSyncExternalStore } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render as renderAt, type Screen } from "../../../test/render";
import { CoordinatorBoard } from "./CoordinatorBoard";
import { BOARD_REQUEST_UNCONFIRMED_AFTER_MS } from "./coordinatorBoard.logic";
import type { CoordinatorFeed, CoordinatorHome } from "./coordinatorView.logic";

const local = (hours: number, minutes: number) =>
  new Date(2026, 11, 14, hours, minutes).toISOString();
const NOW = new Date(local(13, 48));

// Pinned so day-aware timestamps do not read "yesterday at" once the real date passes the fixtures' day.
const render: typeof renderAt = (ui, options) => {
  vi.setSystemTime(NOW);
  return renderAt(ui, options);
};
const ENV = EnvironmentId.make("environment-devbox");
const OTHER = EnvironmentId.make("environment-laptop");
const COORDINATOR = ThreadId.make("thread-coordinator");
const GiB = 1024 ** 3;

const state = vi.hoisted(() => ({
  feed: { kind: "loading" } as unknown,
  home: null as unknown,
  connected: [] as unknown[],
  load: (() => new Promise(() => {})) as unknown,
  feedFor: [] as unknown[],
  nowFor: [] as unknown[],
  listeners: new Set<() => void>(),
}));

vi.mock("./useCoordinator", () => ({
  useCoordinatorFeed: (environmentId: unknown) => {
    state.feedFor.push(environmentId);
    return useSyncExternalStore(
      (listener) => {
        state.listeners.add(listener);
        return () => state.listeners.delete(listener);
      },
      () => state.feed,
    );
  },
  useCoordinatorNow: (environmentId: unknown) => {
    state.nowFor.push(environmentId);
    return new Date(new Date(2026, 11, 14, 13, 48).toISOString());
  },
  useCoordinatorHome: () => state.home,
}));
vi.mock("~/hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/hooks/useSettings")>()),
  usePrimarySettings: (select: (settings: { timestampFormat: "24-hour" }) => unknown) =>
    select({ timestampFormat: "24-hour" }),
}));
vi.mock("~/state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/entities")>()),
  useProject: (ref: { projectId: string } | null) =>
    ref?.projectId === "project-reviewdesk" ? { title: "reviewdesk" } : null,
}));
vi.mock("~/state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/environments")>()),
  useConnectedEnvironmentIds: () => state.connected,
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => state.load }));

const fact = <A,>(
  value: A | null,
  source: CoordinatorSource = "rucode-events",
  observedAt = local(13, 47),
  budgetSeconds: number | null = null,
): Fact<A> => ({ value, source, observedAt, budgetSeconds });
const stale = <A,>(value: A, observedAt: string): Fact<A> =>
  fact(value, "dispatch-feed", observedAt, 60);

const spendOf = (usd: number, ceilingUsd: number | null): Spend => ({
  usd,
  ceilingUsd,
  ceilingSource: ceilingUsd === null ? null : "status-tool",
  driverUsd: usd,
  helpersUsd: 0,
  unpricedTurns: 0,
});

function record(
  id: string,
  title: string,
  overrides: Partial<CoordinatorThreadRecord> = {},
): CoordinatorThreadRecord {
  const threadId = ThreadId.make(id);
  return {
    threadId,
    projectId: ProjectId.make("project-reviewdesk"),
    title,
    link: {
      threadId,
      overseerThreadId: COORDINATOR,
      reason: "dispatch-driver",
      createdAt: local(9, 0),
      createdBy: "auto",
      releasedAt: null,
    },
    provider: fact({ providerKind: "codex", model: "gpt-5.5" }),
    helpers: fact({ claude: 0, codex: 0 }),
    status: fact({ threadStatus: "running", update: null, needs: "nothing" }, "dispatch-feed"),
    stage: fact({ stage: "building", step: null, stageSource: "dispatch" }, "dispatch-feed"),
    health: "ok",
    group: "on-track",
    waitingOn: fact(null),
    nextExpected: fact(null),
    spend: fact(spendOf(10, null)),
    run: fact(null, "dispatch-feed"),
    progress: fact([]),
    pullRequests: fact([]),
    stageClaim: null,
    hold: null,
    lastHeardAt: local(13, 40),
    ...overrides,
  };
}

const hostView: HostView = {
  host: "devbox",
  platform: "linux",
  cores: { total: 32, busy: 18, perCore: [] },
  memory: { totalBytes: 60 * GiB, usedBytes: 41 * GiB, agentsBytes: null },
  disk: { usedFraction: 0.5 },
  load1: null,
  jobs: [],
  groups: null,
};

function snapshot(
  threads: ReadonlyArray<CoordinatorThreadRecord>,
  overrides: Partial<CoordinatorSnapshot> = {},
): CoordinatorSnapshot {
  const empty = fact(null);
  return {
    generatedAt: local(13, 47),
    coordinatorThreadId: COORDINATOR,
    sources: [],
    threads,
    calls: {
      open: [],
      reviewedToday: [],
      implementationToday: [],
      counts: { waitsForYou: 0, toReview: 0 },
    },
    rules: [],
    cacheWindow: empty,
    nextBatchAt: null,
    pendingBatch: 0,
    watches: [],
    grant: [],
    standingOrders: [],
    host: fact(hostView, "host"),
    spend: fact(
      { day: "2026-12-14", usd: 31, dailyBudgetUsd: 50, calls: 3, unpricedTurns: 0 },
      "usage-pricing",
    ),
    modelMix: empty,
    flags: { open: 0, latest: [] },
    lastWake: null,
    delegate: empty,
    ...overrides,
  };
}

const live = (snap: CoordinatorSnapshot): CoordinatorFeed => ({
  kind: "live",
  snapshot: snap,
  receivedAt: NOW,
});
const lost = (snap: CoordinatorSnapshot): CoordinatorFeed => ({
  kind: "lost",
  snapshot: snap,
  receivedAt: NOW,
});

const segment = (
  kind: BoardSegment["kind"],
  from: string,
  to: string | null,
  stage: BoardSegment["stage"] = null,
): BoardSegment => ({ kind, stage: kind === "stage" ? stage : null, from, to });

function boardRow(
  id: string,
  title: string,
  group: BoardRow["group"],
  segments: ReadonlyArray<BoardSegment>,
  overrides: Partial<BoardRow> = {},
): BoardRow {
  return {
    threadId: ThreadId.make(id),
    title,
    projectId: ProjectId.make("project-reviewdesk"),
    group,
    segments,
    due: null,
    spend: fact(spendOf(10, null)),
    ...overrides,
  };
}

const NEEDS = boardRow(
  "thread-needs",
  "Fix the login redirect",
  "needs-you",
  [
    segment("stage", local(8, 0), local(13, 0), "building"),
    segment("waiting-person", local(13, 0), null),
  ],
  {
    due: { at: local(14, 20), label: "Review window closes" },
    spend: fact(spendOf(64, 230)),
  },
);
const SLOW = boardRow(
  "thread-slow",
  "Migrate the exports",
  "on-track",
  [
    segment("stage", local(10, 0), local(13, 0), "testing"),
    segment("no-signal", local(13, 0), null),
  ],
  { spend: fact(spendOf(200, 230)) },
);
const PLAN = boardRow(
  "thread-plan",
  "Draft the rollout",
  "on-track",
  [
    segment("stage", local(12, 0), local(13, 30), "planning"),
    segment("expected", local(13, 48), local(14, 30)),
  ],
  { spend: stale(spendOf(20, 100), local(13, 2)) },
);
const HOLD = boardRow("thread-hold", "Wait for design", "paused", [
  segment("stage", local(8, 0), local(11, 0), "planning"),
  segment("paused", local(11, 0), null),
]);
const ORPHAN = boardRow("thread-orphan", "Spike the importer", "on-track", [
  segment("stage", local(13, 40), null, "building"),
]);
const ROWS = [NEEDS, SLOW, PLAN, HOLD, ORPHAN];

const RECORDS = [
  record("thread-needs", "Fix the login redirect", {
    group: "needs-you",
    waitingOn: fact({ kind: "person", label: "Approve the base", since: local(13, 0) }),
  }),
  record("thread-slow", "Migrate the exports", {
    health: "stale",
    lastHeardAt: local(13, 10),
  }),
  record("thread-plan", "Draft the rollout"),
  record("thread-hold", "Wait for design", { group: "paused" }),
];

const boardOf = (
  rows: ReadonlyArray<BoardRow> = ROWS,
  now = local(13, 48),
): CoordinatorBoardData => ({ rows, now });
const never = () => vi.fn(() => new Promise(() => {}));
const answer = (board: CoordinatorBoardData = boardOf()) =>
  vi.fn(() => Promise.resolve(AsyncResult.success(board)));

const renderBoard = async (
  feed: CoordinatorFeed,
  load: unknown = answer(),
  options: {
    search?: string;
    connected?: ReadonlyArray<EnvironmentId>;
    home?: CoordinatorHome | null;
  } = {},
) => {
  state.feedFor = [];
  state.nowFor = [];
  await page.viewport(1280, 900);
  state.feed = feed;
  state.load = load;
  state.connected = [...(options.connected ?? [ENV])];
  state.home =
    options.home === undefined
      ? { environmentId: ENV, coordinatorThreadId: COORDINATOR, feed }
      : options.home;
  return render(<CoordinatorBoard searchEnvironment={options.search} />);
};

const setFeed = (feed: CoordinatorFeed) =>
  act(() => {
    state.feed = feed;
    state.listeners.forEach((listener) => listener());
  });

const element = (screen: Screen, selector: string) => {
  const found = screen.container.querySelector<HTMLElement>(selector);
  if (found === null) throw new Error(`nothing matches ${selector}`);
  return found;
};
const rowOf = (screen: Screen, id: string) => element(screen, `[data-board-row="${id}"]`);
const segmentsOf = (screen: Screen, id: string) =>
  Array.from(rowOf(screen, id).querySelectorAll<HTMLElement>("[data-board-segment]"));
const segmentOf = (screen: Screen, id: string, kind: BoardSegment["kind"]) => {
  const found = segmentsOf(screen, id).find((el) => el.dataset.boardSegment === kind);
  if (found === undefined) throw new Error(`no ${kind} segment in ${id}`);
  return found;
};
const spendOfRow = (screen: Screen, id: string) =>
  rowOf(screen, id).querySelector<HTMLElement>("[data-board-spend], [data-unknown-since]");
const rowIds = (screen: Screen) =>
  Array.from(screen.container.querySelectorAll("[data-board-row]"), (el) =>
    el.getAttribute("data-board-row"),
  );
const sinceChip = (screen: Screen) => screen.container.querySelector("[data-board-since]");
const ready = () => expect.element(page.getByText("Fix the login redirect")).toBeVisible();

describe("CoordinatorBoard rows and groups", () => {
  it("lists the rows under the Threads tab's groups, empty groups left out", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    const groups = Array.from(screen.container.querySelectorAll("[data-board-group]"), (group) => [
      group.querySelector("h3")?.textContent,
      Array.from(group.querySelectorAll("[data-board-row]"), (row) =>
        row.getAttribute("data-board-row"),
      ),
    ]);
    expect(groups).toEqual([
      ["Needs you1", ["thread-needs"]],
      ["On track3", ["thread-slow", "thread-plan", "thread-orphan"]],
      ["Paused1", ["thread-hold"]],
    ]);
  });

  it("puts the attention dot on Needs you only", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    const dotted = Array.from(
      screen.container.querySelectorAll("[data-board-group]"),
      (group) => group.querySelector("[data-attention-dot]") !== null,
    );
    expect(dotted).toEqual([true, false, false]);
  });

  it("shows the title with its project beneath", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    expect(rowOf(screen, "thread-needs").textContent).toContain("Fix the login redirect");
    expect(rowOf(screen, "thread-needs").textContent).toContain("reviewdesk");
  });

  it("reads the board for the environment since six hours ago", async () => {
    const load = answer();
    await using _screen = await renderBoard(live(snapshot(RECORDS)), load);
    await ready();

    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith({ environmentId: ENV, input: { since: local(7, 48) } });
    expect(state.nowFor).toContain(ENV);
  });

  it("draws hourly ticks, and a now line tagged with the time", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    expect(
      Array.from(
        screen.container.querySelectorAll("[data-board-tick]"),
        (tick) => tick.textContent,
      ),
    ).toEqual(["08", "09", "10", "11", "12", "13", "14"]);
    const tag = element(screen, "[data-board-now-tag]");
    expect(tag.textContent).toBe("13:48");
    expect(parseFloat(tag.style.left)).toBeCloseTo((6 / 7) * 100, 3);
    expect(parseFloat(element(screen, "[data-board-now]").style.left)).toBeCloseTo(
      (6 / 7) * 100,
      3,
    );
  });

  it("stretches the axis to a due time later than an hour from now", async () => {
    const late = boardRow("thread-late", "Ship the notes", "on-track", [], {
      due: { at: local(16, 0), label: "Release" },
    });
    await using screen = await renderBoard(live(snapshot(RECORDS)), answer(boardOf([NEEDS, late])));
    await ready();

    const ticks = Array.from(
      screen.container.querySelectorAll("[data-board-tick]"),
      (tick) => tick.textContent,
    );
    expect(ticks.at(-1)).toBe("16");
    expect(element(screen, '[data-board-due="16:00"]').style.left).toBe("100%");
  });

  it("closes the board with the host line", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    expect(screen.container.querySelector("[data-coordinator-host-line]")).not.toBeNull();
  });

  it("has a breadcrumb of Coordinator and Board, and a back button to the coordinator thread", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    expect(element(screen, '[aria-label="Coordinator board breadcrumb"]').textContent).toBe(
      "Coordinator/Board",
    );
    await page.getByRole("button", { name: "Back to the coordinator" }).click();
    expect(screen.router?.state.location.pathname).toBe("/environment-devbox/thread-coordinator");
  });
});

describe("CoordinatorBoard flags and dimming", () => {
  it("flags a needs-you row with what it waits on", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    const flag = element(screen, '[data-board-flag="needs-you"]');
    expect(rowOf(screen, "thread-needs").contains(flag)).toBe(true);
    expect(flag.getAttribute("aria-label")).toBe("Approve the base");
  });

  it("flags a stale row with when it was last heard and dims it", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    const flag = rowOf(screen, "thread-slow").querySelector('[data-board-flag="stale"]');
    expect(flag?.getAttribute("aria-label")).toBe("Last heard 13:10 · dispatch not answering");
    expect(rowOf(screen, "thread-slow").hasAttribute("data-stale")).toBe(true);
    const title = (id: string) =>
      getComputedStyle(rowOf(screen, id).querySelector("span > span") as Element).color;
    expect(title("thread-slow")).not.toBe(title("thread-plan"));
  });

  it("leaves a healthy on-track row without a flag or dimming", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    expect(rowOf(screen, "thread-plan").querySelector("[data-board-flag]")).toBeNull();
    expect(rowOf(screen, "thread-plan").hasAttribute("data-stale")).toBe(false);
    expect(rowOf(screen, "thread-hold").querySelector("[data-board-flag]")).toBeNull();
  });

  it("shows a row whose thread has no snapshot record, unflagged and not dimmed", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    const orphan = rowOf(screen, "thread-orphan");
    expect(orphan.textContent).toContain("Spike the importer");
    expect(orphan.querySelector("[data-board-flag]")).toBeNull();
    expect(orphan.hasAttribute("data-stale")).toBe(false);
    expect(segmentsOf(screen, "thread-orphan")).toHaveLength(1);
  });

  it("marks every row with a record stale while the feed is lost, except one already waiting on you", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();
    await setFeed(lost(snapshot(RECORDS)));

    expect(
      Array.from(screen.container.querySelectorAll("[data-board-flag]"), (flag) =>
        flag.getAttribute("data-board-flag"),
      ),
    ).toEqual(["needs-you", "stale", "stale", "stale"]);
    expect(rowOf(screen, "thread-orphan").querySelector("[data-board-flag]")).toBeNull();
  });
});

describe("CoordinatorBoard segments", () => {
  it("draws segments in the lane in the order the row lists them, by kind", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    expect(segmentsOf(screen, "thread-needs").map((el) => el.dataset.boardSegment)).toEqual([
      "stage",
      "waiting-person",
    ]);
    expect(segmentsOf(screen, "thread-slow").map((el) => el.dataset.boardSegment)).toEqual([
      "stage",
      "no-signal",
    ]);
    expect(segmentsOf(screen, "thread-plan").map((el) => el.dataset.boardSegment)).toEqual([
      "stage",
      "expected",
    ]);
    expect(segmentsOf(screen, "thread-hold").map((el) => el.dataset.boardSegment)).toEqual([
      "stage",
      "paused",
    ]);
  });

  it("names a segment and its span in its tooltip, an open one ending at now", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    const label = (id: string, kind: BoardSegment["kind"]) =>
      segmentOf(screen, id, kind).getAttribute("aria-label");
    expect(label("thread-needs", "stage")).toBe("Building · 08:00–13:00");
    expect(label("thread-needs", "waiting-person")).toBe("Waiting on you · 13:00–13:48");
    expect(label("thread-slow", "no-signal")).toBe("No signal · 13:00–13:48");
    expect(label("thread-plan", "expected")).toBe("Expected · 13:48–14:30");
    expect(label("thread-hold", "paused")).toBe("Paused · 11:00–13:48");
  });

  it("opens the same text as a tooltip on hover", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    await userEvent.hover(segmentOf(screen, "thread-needs", "stage"));

    await expect.element(page.getByText("Building · 08:00–13:00")).toBeVisible();
  });

  it("places a segment by its times on the axis", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    const stage = segmentOf(screen, "thread-needs", "stage");
    expect(parseFloat(stage.style.left)).toBeCloseTo((12 / 420) * 100, 3);
    expect(parseFloat(stage.style.width)).toBeCloseTo((300 / 420) * 100, 3);
    const open = segmentOf(screen, "thread-needs", "waiting-person");
    expect(parseFloat(open.style.width)).toBeCloseTo((48 / 420) * 100, 3);
  });

  it("shows a stage's name only where the segment is wide enough for it", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    await expect.element(page.getByText("Building", { exact: true })).toBeVisible();
    expect(segmentOf(screen, "thread-needs", "stage").textContent).toBe("Building");
    expect(segmentOf(screen, "thread-orphan", "stage").textContent).toBe("");
    expect(segmentOf(screen, "thread-needs", "waiting-person").textContent).toBe("");
  });

  it("shades a stage by its place on the track", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    expect(segmentOf(screen, "thread-hold", "stage").dataset.stageShade).toBe("0");
    expect(segmentOf(screen, "thread-needs", "stage").dataset.stageShade).toBe("1");
    expect(segmentOf(screen, "thread-slow", "stage").dataset.stageShade).toBe("2");
    const fill = (id: string) => getComputedStyle(segmentOf(screen, id, "stage")).backgroundColor;
    expect(new Set([fill("thread-hold"), fill("thread-needs"), fill("thread-slow")]).size).toBe(3);
  });

  it("gives each non-stage kind its own look", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    const look = (id: string, kind: BoardSegment["kind"]) => {
      const style = getComputedStyle(segmentOf(screen, id, kind));
      return {
        border: style.borderTopStyle,
        color: style.borderTopColor,
        hatched: style.backgroundImage.includes("repeating-linear-gradient"),
        filled: style.backgroundColor !== "rgba(0, 0, 0, 0)",
      };
    };
    const expected = look("thread-plan", "expected");
    const waiting = look("thread-needs", "waiting-person");
    const noSignal = look("thread-slow", "no-signal");
    const paused = look("thread-hold", "paused");

    expect([expected.border, noSignal.border, paused.border]).toEqual([
      "dashed",
      "dashed",
      "dashed",
    ]);
    expect([expected.hatched, noSignal.hatched, paused.hatched]).toEqual([false, false, false]);
    expect(expected.filled || noSignal.filled || paused.filled).toBe(false);
    expect(waiting.border).not.toBe("dashed");
    expect(waiting.hatched).toBe(true);
    expect(new Set([expected.color, noSignal.color, paused.color]).size).toBe(3);
  });
});

describe("CoordinatorBoard due marks", () => {
  it("draws a diamond at the due time with its label as the tooltip", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    const diamond = element(screen, '[data-board-due="14:20"]');
    expect(rowOf(screen, "thread-needs").contains(diamond)).toBe(true);
    expect(diamond.getAttribute("aria-label")).toBe("Review window closes");
    expect(parseFloat(diamond.style.left)).toBeCloseTo((392 / 420) * 100, 3);
    expect(element(screen, "[data-board-due-time]").textContent).toBe("14:20");
    expect(screen.container.querySelectorAll("[data-board-due]")).toHaveLength(1);
  });

  it("lets a keyboard user reach each segment and the due mark, each named with its times", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    const marks = Array.from(
      screen.container.querySelectorAll<HTMLElement>("[data-board-segment], [data-board-due]"),
    );
    expect(marks.length).toBeGreaterThan(1);
    for (const mark of marks) {
      expect(mark.tabIndex).toBe(0);
      expect(mark.getAttribute("role")).toBe("img");
    }
    for (const segment of segmentsOf(screen, "thread-needs")) {
      expect(segment.getAttribute("aria-label")).toMatch(/ · \d{2}:\d{2}–\d{2}:\d{2}$/);
    }
  });
});

describe("CoordinatorBoard spend", () => {
  it("shows a budget bar and spend against the ceiling", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    const cell = spendOfRow(screen, "thread-needs");
    expect(cell?.textContent).toBe("$64 / $230");
    expect(cell?.dataset.tone).toBe("normal");
    expect(cell?.querySelector<HTMLElement>("[data-spend-fill]")?.style.width).toBe("28%");
    expect(
      cell?.querySelector<HTMLElement>("[data-spend-fill]")?.parentElement?.getBoundingClientRect()
        .width,
    ).toBe(40);
  });

  it("warns from 85% of the ceiling", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    const cell = spendOfRow(screen, "thread-slow");
    expect(cell?.textContent).toBe("$200 / $230");
    expect(cell?.dataset.tone).toBe("warning");
    expect(cell?.querySelector<HTMLElement>("[data-spend-fill]")?.style.width).toBe("87%");
  });

  it("shows a dash without a ceiling", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    const cell = spendOfRow(screen, "thread-orphan");
    expect(cell?.textContent).toBe("—");
    expect(cell?.getAttribute("data-board-spend")).toBe("none");
    expect(cell?.querySelector("[data-spend-fill]")).toBeNull();
  });

  it("shows since when the spend fact has gone quiet", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    const cell = spendOfRow(screen, "thread-plan");
    expect(cell?.hasAttribute("data-unknown-since")).toBe(true);
    expect(cell?.textContent).toBe("since 13:02");
  });

  it("states the share of the ceiling in the tooltip", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();

    await userEvent.hover(spendOfRow(screen, "thread-needs") as HTMLElement);

    await expect.element(page.getByText("Spend 28% of the $230 ceiling")).toBeVisible();
  });

  it("shows the spend column at a wide width and hides it below 960 pixels", async () => {
    await using screen = await renderBoard(live(snapshot(RECORDS)));
    await ready();
    const column = () => spendOfRow(screen, "thread-needs")?.parentElement as HTMLElement;
    expect(getComputedStyle(column()).display).not.toBe("none");

    await page.viewport(900, 900);

    await expect.poll(() => getComputedStyle(column()).display).toBe("none");
  });
});

describe("CoordinatorBoard loading, empty and failure", () => {
  it("shows eight skeleton rows while the feed loads", async () => {
    await using screen = await renderBoard({ kind: "loading" });

    expect(screen.container.querySelectorAll("[data-skeleton-row]")).toHaveLength(8);
    expect(rowIds(screen)).toEqual([]);
  });

  it("shows eight skeleton rows while the board is requested, then the rows", async () => {
    let resolve: (value: unknown) => void = () => {};
    const load = vi.fn(() => new Promise((done) => (resolve = done)));
    await using screen = await renderBoard(live(snapshot(RECORDS)), load);

    expect(screen.container.querySelectorAll("[data-skeleton-row]")).toHaveLength(8);
    await act(() => resolve(AsyncResult.success(boardOf())));

    expect(screen.container.querySelectorAll("[data-skeleton-row]")).toHaveLength(0);
    expect(rowIds(screen)).toEqual([
      "thread-needs",
      "thread-slow",
      "thread-plan",
      "thread-orphan",
      "thread-hold",
    ]);
  });

  it("says there is nothing to oversee when the board has no rows", async () => {
    await using screen = await renderBoard(live(snapshot([])), answer(boardOf([])));

    await expect.element(page.getByText("Nothing to oversee yet")).toBeVisible();
    expect(rowIds(screen)).toEqual([]);
    expect(screen.container.querySelectorAll("[data-skeleton-row]")).toHaveLength(0);
  });

  it("shows the error with Retry when the request fails, and the rows after a successful retry", async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce(
        AsyncResult.failure(
          Cause.fail(new CoordinatorError({ reason: "store_failed", detail: "disk is full" })),
        ),
      )
      .mockResolvedValueOnce(AsyncResult.success(boardOf()));
    await using screen = await renderBoard(live(snapshot(RECORDS)), load);

    await expect.element(page.getByRole("alert")).toMatchTextContent(/disk is full/);
    expect(rowIds(screen)).toEqual([]);
    expect(load).toHaveBeenCalledTimes(1);

    await page.getByRole("button", { name: "Retry" }).click();

    await ready();
    expect(load).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenLastCalledWith({ environmentId: ENV, input: { since: local(7, 48) } });
    expect(screen.container.querySelector('[role="alert"]')).toBeNull();
    expect(rowIds(screen)).toHaveLength(5);
  });
});

describe("CoordinatorBoard without a coordinator", () => {
  const SETTINGS_HREF = `/settings/coordinators?environment=${ENV}`;

  it("says so, with a way back, when the server has no coordinator support", async () => {
    const load = answer();
    await using screen = await renderBoard({ kind: "unavailable", reason: "not-configured" }, load);

    await expect.element(page.getByText("No coordinator on this machine")).toBeVisible();
    expect(screen.container.querySelector(`a[href="${SETTINGS_HREF}"]`)?.textContent).toBe(
      "Settings › Coordinators",
    );
    expect(load).not.toHaveBeenCalled();
    expect(rowIds(screen)).toEqual([]);
  });

  it("says so when the snapshot names no coordinator thread", async () => {
    const load = answer();
    await using screen = await renderBoard(live(snapshot([], { coordinatorThreadId: null })), load);

    await expect.element(page.getByText("No coordinator on this machine")).toBeVisible();
    expect(screen.container.querySelector(`a[href="${SETTINGS_HREF}"]`)).not.toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  it("says so when no connected environment has one", async () => {
    await using screen = await renderBoard({ kind: "loading" }, answer(), { home: null });

    await expect.element(page.getByText("No coordinator on this machine")).toBeVisible();
    expect(screen.container.querySelector("[data-skeleton-row]")).toBeNull();
  });
});

describe("CoordinatorBoard environment", () => {
  it("reads the searched environment while it is connected", async () => {
    const load = answer();
    const home: CoordinatorHome = {
      environmentId: OTHER,
      coordinatorThreadId: COORDINATOR,
      feed: { kind: "loading" },
    };
    await using _screen = await renderBoard(live(snapshot(RECORDS)), load, {
      search: "environment-devbox",
      connected: [ENV, OTHER],
      home,
    });
    await ready();

    expect(load).toHaveBeenCalledWith({ environmentId: ENV, input: { since: local(7, 48) } });
    expect(new Set(state.feedFor)).toEqual(new Set([ENV]));
    expect(new Set(state.nowFor)).toEqual(new Set([ENV]));
  });

  it("falls back to the coordinator's home when the searched environment is not connected", async () => {
    const load = answer();
    const home: CoordinatorHome = {
      environmentId: OTHER,
      coordinatorThreadId: COORDINATOR,
      feed: { kind: "loading" },
    };
    await using _screen = await renderBoard(live(snapshot(RECORDS)), load, {
      search: "environment-gone",
      connected: [ENV, OTHER],
      home,
    });
    await ready();

    expect(load).toHaveBeenCalledWith({ environmentId: OTHER, input: { since: local(7, 48) } });
    expect(new Set(state.feedFor)).toEqual(new Set([OTHER]));
  });

  it("uses the coordinator's home when nothing is searched", async () => {
    const load = answer();
    const home: CoordinatorHome = {
      environmentId: OTHER,
      coordinatorThreadId: COORDINATOR,
      feed: { kind: "loading" },
    };
    await using _screen = await renderBoard(live(snapshot(RECORDS)), load, {
      connected: [ENV, OTHER],
      home,
    });
    await ready();

    expect(load).toHaveBeenCalledWith({ environmentId: OTHER, input: { since: local(7, 48) } });
  });
});

describe("CoordinatorBoard refresh", () => {
  it("reads again for a new snapshot, but at most once every 30 seconds", async () => {
    const load = answer();
    await using _screen = await renderBoard(live(snapshot(RECORDS)), load);
    await ready();
    using _timers = fakeTimers();

    await setFeed(live(snapshot(RECORDS, { generatedAt: local(13, 48) })));
    expect(load).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTime(20_000));
    expect(load).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTime(10_000));

    expect(load).toHaveBeenCalledTimes(2);
  });

  it("does not read again for a snapshot with the same generation time", async () => {
    const load = answer();
    await using _screen = await renderBoard(live(snapshot(RECORDS)), load);
    await ready();
    using _timers = fakeTimers();

    await setFeed(live(snapshot(RECORDS)));
    await act(() => vi.advanceTimersByTime(60_000));

    expect(load).toHaveBeenCalledTimes(1);
  });

  it("keeps the rows with a since chip when the feed is lost, and stops reading", async () => {
    const load = answer();
    await using screen = await renderBoard(live(snapshot(RECORDS)), load);
    await ready();
    expect(sinceChip(screen)).toBeNull();
    using _timers = fakeTimers();

    await setFeed(lost(snapshot(RECORDS, { generatedAt: local(13, 49) })));
    await act(() => vi.advanceTimersByTime(120_000));

    expect(sinceChip(screen)?.textContent).toBe("since 13:48");
    expect(rowIds(screen)).toHaveLength(5);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("shows an error with Retry instead of skeletons when the feed is lost before any board arrived", async () => {
    const load = never();
    await using screen = await renderBoard(lost(snapshot(RECORDS)), load);

    await expect.element(page.getByRole("alert")).toMatchTextContent(/No answer from the server/);
    expect(screen.container.querySelector("[data-skeleton-row]")).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });

  it("reads again once the feed is back", async () => {
    const load = answer();
    await using screen = await renderBoard(live(snapshot(RECORDS)), load);
    await ready();
    using _timers = fakeTimers();
    await setFeed(lost(snapshot(RECORDS)));
    await act(() => vi.advanceTimersByTime(60_000));
    expect(load).toHaveBeenCalledTimes(1);

    await setFeed(live(snapshot(RECORDS, { generatedAt: local(13, 49) })));
    await act(() => vi.advanceTimersByTime(30_000));

    expect(load).toHaveBeenCalledTimes(2);
    expect(sinceChip(screen)).toBeNull();
  });

  it("keeps the previous rows marked since the last board when a reply never arrives, and reads again on the next snapshot", async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce(AsyncResult.success(boardOf(ROWS, local(13, 45))))
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce(AsyncResult.success(boardOf(ROWS, local(13, 50))));
    await using screen = await renderBoard(live(snapshot(RECORDS)), load);
    await ready();
    using _timers = fakeTimers();

    await setFeed(live(snapshot(RECORDS, { generatedAt: local(13, 48) })));
    await act(() => vi.advanceTimersByTime(30_000));
    expect(load).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTime(BOARD_REQUEST_UNCONFIRMED_AFTER_MS - 1_000));
    expect(sinceChip(screen)).toBeNull();
    await act(() => vi.advanceTimersByTime(1_000));

    expect(sinceChip(screen)?.textContent).toBe("since 13:45");
    expect(rowIds(screen)).toHaveLength(5);
    expect(screen.container.querySelector("[data-skeleton-row]")).toBeNull();

    await setFeed(live(snapshot(RECORDS, { generatedAt: local(13, 49) })));
    await act(() => vi.advanceTimersByTime(30_000));

    expect(load).toHaveBeenCalledTimes(3);
    expect(sinceChip(screen)).toBeNull();
    expect(rowIds(screen)).toHaveLength(5);
  });

  it("keeps the rows above an error when a later read fails", async () => {
    const load = vi
      .fn()
      .mockResolvedValueOnce(AsyncResult.success(boardOf(ROWS, local(13, 45))))
      .mockResolvedValueOnce(
        AsyncResult.failure(
          Cause.fail(new CoordinatorError({ reason: "store_failed", detail: "disk is full" })),
        ),
      );
    await using screen = await renderBoard(live(snapshot(RECORDS)), load);
    await ready();
    using _timers = fakeTimers();

    await setFeed(live(snapshot(RECORDS, { generatedAt: local(13, 48) })));
    await act(() => vi.advanceTimersByTime(30_000));

    expect(screen.container.querySelector('[role="alert"]')?.textContent ?? "").toContain(
      "disk is full",
    );
    expect(sinceChip(screen)?.textContent).toBe("since 13:45");
    expect(rowIds(screen)).toHaveLength(5);
  });
});
