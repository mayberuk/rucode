import "~/index.css";

import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorError,
  type CoordinatorSnapshot,
  type CoordinatorSource,
  type CoordinatorThreadRecord,
  type DispatchRunView,
  type Fact,
} from "@t3tools/contracts/coordinator";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render as renderAt, type Screen } from "../../../test/render";
import { RELEASE_UNCONFIRMED_AFTER_MS } from "./CoordinatorThreadRow";
import { CoordinatorReadOnlyProvider } from "./coordinatorReadOnly";
import type { CoordinatorFeed } from "./coordinatorView.logic";
import { CoordinatorDesk } from "./CoordinatorDesk";
import { useCoordinatorFeed } from "./useCoordinator";
vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScopeDenied: () => false,
}));
function Threads() {
  const feed = useCoordinatorFeed(ENV);
  if (feed.kind !== "live" && feed.kind !== "lost") throw new Error("Missing snapshot");
  return <CoordinatorDesk feed={feed} environmentId={ENV} />;
}

const local = (hours: number, minutes: number) =>
  new Date(2026, 11, 14, hours, minutes).toISOString();
const NOW = new Date(local(13, 48));

// Pinned so day-aware timestamps do not read "yesterday at" once the real date passes the fixtures' day.
const render: typeof renderAt = (ui, options) => {
  vi.setSystemTime(NOW);
  return renderAt(ui, options);
};
const ENV = EnvironmentId.make("environment-devbox");
const COORDINATOR = ThreadId.make("thread-coordinator");

const state = vi.hoisted(() => ({
  feed: { kind: "loading" } as unknown,
  release: (() => Promise.resolve()) as unknown,
  oversee: (() => Promise.resolve()) as unknown,
}));

vi.mock("../chief/useChief", () => ({ useChiefOn: () => false }));
vi.mock("./useCoordinator", () => ({
  useCoordinatorFeed: () => state.feed,
  useCoordinatorNow: () => new Date(new Date(2026, 11, 14, 13, 48).toISOString()),
}));
vi.mock("~/hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/hooks/useSettings")>()),
  usePrimarySettings: (select: (settings: { timestampFormat: "24-hour" }) => unknown) =>
    select({ timestampFormat: "24-hour" }),
}));
vi.mock("../../rpc/coordinator", () => ({
  decideCoordinatorCall: { tag: "decide" },
  askCoordinatorWhy: { tag: "ask" },
  releaseThread: { tag: "release" },
  overseeThread: { tag: "oversee" },
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: { tag: string }) =>
    command.tag === "oversee" ? state.oversee : state.release,
}));

const fact = <A,>(
  value: A | null,
  source: CoordinatorSource = "rucode-events",
  observedAt = local(13, 47),
  budgetSeconds: number | null = null,
): Fact<A> => ({ value, source, observedAt, budgetSeconds });

function thread(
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
    spend: fact({
      usd: 10,
      ceilingUsd: null,
      ceilingSource: null,
      driverUsd: 10,
      helpersUsd: 0,
      unpricedTurns: 0,
    }),
    run: fact(null, "dispatch-feed"),
    progress: fact([]),
    pullRequests: fact([]),
    stageClaim: null,
    hold: null,
    lastHeardAt: local(13, 40),
    ...overrides,
  };
}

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
    host: empty,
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

const renderTab = (
  feed: CoordinatorFeed,
  release: unknown = vi.fn(() => Promise.resolve(AsyncResult.success({}))),
) => {
  state.feed = feed;
  state.release = release;
  return render(<Threads />);
};

const rowOf = (screen: Screen, id: string) => {
  const row = screen.container.querySelector<HTMLElement>(`[data-thread-row="${id}"]`);
  if (row === null) throw new Error(`no row ${id}`);
  return row;
};
const rowIds = (screen: Screen) =>
  Array.from(screen.container.querySelectorAll("[data-thread-row]"), (row) =>
    row.getAttribute("data-thread-row"),
  );
const header = (screen: Screen, id: string) => rowOf(screen, id).querySelector("button")!;
const fill = (row: HTMLElement) =>
  row.querySelector<HTMLElement>('[data-slot="left-bar-fill"]')!.style.width;
const mark = (row: HTMLElement) =>
  row.querySelector('[data-slot="left-bar-mark"]')!.getAttribute("data-mark");
const track = (row: HTMLElement) => row.querySelector('[data-slot="left-bar-track"]');
const expand = (screen: Screen, id: string) => act(() => header(screen, id).click());

const plan = (
  over: Partial<NonNullable<CoordinatorThreadRecord["budget"]>> = {},
): NonNullable<CoordinatorThreadRecord["budget"]> => ({
  highMinutes: 540,
  highUsd: 300,
  activeMinutes: 360,
  spentUsd: 100,
  finishedShare: 0.25,
  ...over,
});

const run = (passed: number, total: number): DispatchRunView => ({
  run: "run-1",
  part: "part-1",
  initiative: null,
  wave: 1,
  dir: "/runs/run-1",
  role: "wave-run",
  state: "open",
  phases: { total, passed, failed: 0 },
  lastRowAt: local(13, 47),
  everySeconds: 60,
  outcome: null,
  gate: null,
  openDecisions: [],
  resolvedDecisions: [],
  silenceConfirmed: null,
});

const one = (over: Partial<CoordinatorThreadRecord> = {}) =>
  snapshot([thread("thread-a", "Answer comments", over)]);

describe("Desk driver plan", () => {
  it("shows the name, what is left as a bar and the planned hours", async () => {
    await using screen = await renderTab(live(one({ budget: plan() })));
    const row = rowOf(screen, "thread-a");

    expect(row.textContent).toContain("Answer comments");
    expect(row.textContent).toContain("of 9 hrs");
    expect(Number.parseFloat(fill(row))).toBeCloseTo(100 / 3, 1);
    expect(mark(row)).toBe("75");
    expect(row.textContent).not.toContain("over");
    expect(header(screen, "thread-a").getAttribute("aria-expanded")).toBe("false");
  });

  it("opens to show time, dollars and what it does now", async () => {
    await using screen = await renderTab(
      live(
        one({
          budget: plan(),
          status: fact(
            {
              threadStatus: "running",
              update: "Tests failed twice, trying again",
              needs: "nothing",
            },
            "dispatch-feed",
          ),
        }),
      ),
    );
    expect(screen.container.textContent).not.toContain("Tests failed twice");
    await expand(screen, "thread-a");

    const row = rowOf(screen, "thread-a");
    expect(row.textContent).toContain("Tests failed twice, trying again");
    expect(row.textContent).toContain("Time3 hrs leftplan 9 hrs");
    expect(row.textContent).toContain("Cost$200 leftplan $300");
  });

  it.each([
    ["time", plan({ activeMinutes: 660 }), "2 hrs over", "of 9 hrs"],
    ["money", plan({ spentUsd: 321 }), "$21 over", "of $300"],
  ] as const)("draws a red bar with the overrun when past the planned %s", async (...args) => {
    const [, budget, over, of] = args;
    await using screen = await renderTab(live(one({ budget })));
    const row = rowOf(screen, "thread-a");

    expect(row.textContent).toContain(over);
    expect(row.textContent).toContain(of);
    expect(track(row)!.classList.contains("bg-destructive/15")).toBe(true);
  });

  it("shows how long a driver without a plan has run, and no bar", async () => {
    await using screen = await renderTab(
      live(one({ budget: plan({ highMinutes: null, highUsd: null, activeMinutes: 180 }) })),
    );
    const row = rowOf(screen, "thread-a");

    expect(row.textContent).toContain("3 hrs");
    expect(track(row)).toBeNull();
    await expand(screen, "thread-a");
    expect(row.textContent).toContain("Running for 3 hrs");
    expect(row.textContent).toContain("$100 spent");
    expect(track(row)).toBeNull();
  });

  it("shows which drivers are still finishing a step while stopping", async () => {
    const hold = {
      until: "9999-12-31T23:59:59.000Z",
      reason: "Paused by the coordinator switch.",
      setBy: "coordinator",
    } as const;
    const threads = [
      thread("busy", "Redesign the extension", { run: fact(run(2, 8), "dispatch-feed") }),
      thread("done", "Redesign the desk", { run: fact(run(4, 8), "dispatch-feed"), hold }),
      thread("single", "Answer comments"),
      thread("asking", "Fix labels", {
        waitingOn: fact({ kind: "person", label: "Pick a schema", since: local(13, 0) }),
      }),
    ];
    await using screen = await renderTab(live(snapshot(threads, { runState: "stopping" })));
    const stateOf = (id: string) =>
      rowOf(screen, id).querySelector("[data-driver-state]")?.textContent ?? null;

    expect(stateOf("busy")).toBe("Stopping after part 3 of 8");
    expect(stateOf("done")).toBe("Stopped on part 5 of 8");
    expect(stateOf("single")).toBe("Stopping after this step");
    expect(stateOf("asking")).toBeNull();
    expect(
      Array.from(screen.container.querySelectorAll("[data-finishing]"), (row) =>
        row.getAttribute("data-thread-row"),
      ),
    ).toEqual(expect.arrayContaining(["busy", "single"]));
    expect(screen.container.querySelectorAll("[data-finishing]")).toHaveLength(2);

    state.feed = live(snapshot(threads, { runState: "off" }));
    await screen.rerender(<Threads />);
    expect(stateOf("busy")).toBe("Stopped on part 3 of 8");
    expect(stateOf("single")).toBe("Stopped");
    expect(screen.container.querySelector("[data-finishing]")).toBeNull();
  });

  it("keeps a silent wait's observation time instead of its old words", async () => {
    await using screen = await renderTab(
      live(
        snapshot(
          [thread("local", "Worker", { waitingOn: fact(null, "status-tool", local(13, 2)) })],
          {
            sources: [
              { source: "status-tool", state: "silent", lastHeardAt: null, budgetSeconds: 60 },
            ],
          },
        ),
      ),
    );
    await expand(screen, "local");
    expect(rowOf(screen, "local").querySelector("[data-driver-now]")?.textContent).toBe(
      "since 13:02",
    );
  });
});

describe("Desk driver stage", () => {
  const unreported = { status: fact<never>(null, "status-tool", local(9, 0)) };
  const nowLine = (screen: Screen) =>
    rowOf(screen, "thread-a").querySelector("[data-driver-now]")?.textContent;

  it("shows the stage of a driver that never reported a status", async () => {
    await using screen = await renderTab(live(one(unreported)));
    await expand(screen, "thread-a");
    expect(nowLine(screen)).toBe("Building");
  });

  it("shows the stage once a report that needed nothing is past its time limit", async () => {
    await using screen = await renderTab(
      live(one({ ...unreported, waitingOn: fact<never>(null, "status-tool", local(12, 0), 2700) })),
    );
    await expand(screen, "thread-a");
    expect(nowLine(screen)).toBe("Building");
  });

  it("says since when only once the stage is unknown too", async () => {
    await using screen = await renderTab(
      live(one({ ...unreported, stage: fact<never>(null, "dispatch-feed", local(9, 0)) })),
    );
    await expand(screen, "thread-a");
    expect(nowLine(screen)).toBe("since 09:00");
  });
});

describe("Desk driver actions", () => {
  const released = () => vi.fn(() => Promise.resolve(AsyncResult.success({})));
  const input = { environmentId: ENV, input: { threadId: ThreadId.make("thread-a") } };
  const move = () => page.getByRole("button", { name: "Move to my chats" });

  it("opens the thread's chat", async () => {
    await using screen = await renderTab(live(one()));
    await expand(screen, "thread-a");
    await page.getByRole("button", { name: "Open chat" }).click();
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe("/environment-devbox/thread-a"),
    );
  });

  it("moves a driver to my chats, and Undo gives it back", async () => {
    const release = released();
    const oversee = vi.fn(() => Promise.resolve(AsyncResult.success({})));
    state.oversee = oversee;
    await using screen = await renderTab(live(one()), release);
    await expand(screen, "thread-a");

    await move().click();

    expect(release).toHaveBeenCalledExactlyOnceWith(input);
    await expect.element(page.getByText("In your chats, still working")).toBeVisible();
    expect(rowIds(screen)).toEqual([]);

    await page.getByRole("button", { name: "Undo" }).click();

    expect(oversee).toHaveBeenCalledExactlyOnceWith(input);
    await expect.element(page.getByText("In your chats, still working")).not.toBeInTheDocument();
    expect(rowIds(screen)).toEqual(["thread-a"]);
  });

  const unknown = () => AsyncResult.failure(Cause.die(new Error("socket closed")));
  const relinked = () => {
    const { link } = thread("thread-a", "Answer comments");
    return live(
      snapshot(
        [
          thread("thread-a", "Answer comments", {
            link: { ...link, reason: "marked-by-person", createdAt: local(13, 48) },
          }),
        ],
        { generatedAt: local(13, 48) },
      ),
    );
  };
  const movedThenUndo = async (screen: Screen, oversee: () => Promise<unknown>) => {
    state.oversee = oversee;
    await expand(screen, "thread-a");
    await move().click();
    await expect.element(page.getByText("In your chats, still working")).toBeVisible();
    await page.getByRole("button", { name: "Undo" }).click();
  };

  it.each([
    ["lost", () => Promise.resolve(unknown())],
    ["late", () => new Promise(() => {})],
  ])("lists a driver again once a snapshot has it, though Undo's reply is %s", async (_, reply) => {
    await using screen = await renderTab(live(one()));
    await movedThenUndo(screen, reply);

    state.feed = relinked();
    await screen.rerender(<Threads />);

    expect(rowIds(screen)).toEqual(["thread-a"]);
    expect(screen.container.textContent).not.toContain("In your chats");
  });

  it("says Not confirmed for a lost Undo reply until the next snapshot", async () => {
    await using screen = await renderTab(live(one()));
    await movedThenUndo(screen, () => Promise.resolve(unknown()));
    await expect.element(page.getByText("Not confirmed")).toBeVisible();
    expect(screen.container.querySelector('[role="alert"]')).toBeNull();

    state.feed = live(snapshot([], { generatedAt: local(13, 48) }));
    await screen.rerender(<Threads />);

    expect(screen.container.textContent).not.toContain("Not confirmed");
    await expect.element(page.getByRole("button", { name: "Undo" })).toBeEnabled();
  });

  it("frees Undo again once its reply is overdue", async () => {
    await using screen = await renderTab(live(one()));
    state.oversee = () => new Promise(() => {});
    await expand(screen, "thread-a");
    await move().click();
    const undo = page.getByRole("button", { name: "Undo" });
    await expect.element(undo).toBeVisible();
    {
      using _timers = fakeTimers();
      await act(() => (undo.element() as HTMLElement).click());
      await act(() => vi.advanceTimersByTime(RELEASE_UNCONFIRMED_AFTER_MS));
    }
    await expect.element(page.getByText("Not confirmed")).toBeVisible();
    await expect.element(undo).toBeEnabled();
  });

  it("leaves the driver in place and shows the reason when the move fails", async () => {
    const release = vi.fn(() =>
      Promise.resolve(
        AsyncResult.failure(
          Cause.fail(new CoordinatorError({ reason: "store_failed", detail: "disk is full" })),
        ),
      ),
    );
    await using screen = await renderTab(live(one()), release);
    await expand(screen, "thread-a");

    await move().click();

    await expect.element(page.getByRole("alert")).toMatchTextContent(/disk is full/);
    expect(rowIds(screen)).toEqual(["thread-a"]);
    expect(screen.container.textContent).not.toContain("In your chats");
  });

  it("says Not confirmed, not a failure, when the move's reply is lost", async () => {
    await using screen = await renderTab(
      live(one()),
      vi.fn(() => Promise.resolve(AsyncResult.failure(Cause.die(new Error("socket closed"))))),
    );
    await expand(screen, "thread-a");

    await move().click();

    await expect.element(page.getByText("Not confirmed")).toBeVisible();
    expect(screen.container.querySelector('[role="alert"]')).toBeNull();
    expect(rowIds(screen)).toEqual(["thread-a"]);
  });

  it("keeps the last values and disables the move while the server is offline", async () => {
    const release = released();
    await using screen = await renderTab(lost(one({ budget: plan() })), release);

    await expect.element(page.getByText("Drivers at 13:47")).toBeVisible();
    expect(rowOf(screen, "thread-a").textContent).toContain("of 9 hrs");
    expect(screen.container.querySelector("[data-today-spend]")!.textContent).toBe(
      "$31 of $50 today",
    );
    await expand(screen, "thread-a");
    expect(rowOf(screen, "thread-a").textContent).toContain("Time3 hrs leftplan 9 hrs");
    await expect.element(move()).toBeDisabled();
    await userEvent.hover(move().element().parentElement!);
    await expect.element(page.getByText("Reconnecting")).toBeVisible();
    expect(release).not.toHaveBeenCalled();
  });

  it("disables the move for a read-only client and says why", async () => {
    const release = released();
    state.feed = live(one());
    state.release = release;
    await using screen = await render(
      <CoordinatorReadOnlyProvider value>
        <Threads />
      </CoordinatorReadOnlyProvider>,
    );
    await expand(screen, "thread-a");

    await expect.element(move()).toBeDisabled();
    await userEvent.hover(move().element().parentElement!);
    await expect.element(page.getByText("Read-only access")).toBeVisible();
    expect(release).not.toHaveBeenCalled();
  });

  const overdue = async (screen: Screen) => {
    const button = move().element() as HTMLElement;
    using _timers = fakeTimers();
    await act(() => button.click());
    await act(() => vi.advanceTimersByTime(RELEASE_UNCONFIRMED_AFTER_MS - 1));
    expect(screen.container.textContent).not.toContain("Not confirmed");
    await act(() => vi.advanceTimersByTime(1));
  };

  it("shows Not confirmed with Retry once the reply is overdue, and Retry moves again", async () => {
    const release = vi.fn(() => new Promise(() => {}));
    await using screen = await renderTab(live(one()), release);
    await expand(screen, "thread-a");

    await overdue(screen);

    await expect.element(page.getByText("Not confirmed")).toBeVisible();
    await page.getByRole("button", { name: "Retry" }).click();
    expect(release).toHaveBeenCalledTimes(2);
    expect(release).toHaveBeenLastCalledWith(input);
    expect(screen.container.textContent).not.toContain("Not confirmed");
  });

  it("settles an unknown outcome from the next snapshot", async () => {
    await using screen = await renderTab(
      live(one()),
      vi.fn(() => new Promise(() => {})),
    );
    await expand(screen, "thread-a");
    await overdue(screen);
    await expect.element(page.getByText("Not confirmed")).toBeVisible();

    await screen.rerender(<Threads />);
    await expect.element(page.getByText("Not confirmed")).toBeVisible();

    state.feed = live(
      snapshot([thread("thread-a", "Answer comments")], { generatedAt: local(13, 48) }),
    );
    await screen.rerender(<Threads />);

    expect(screen.container.textContent).not.toContain("Not confirmed");
    expect(rowIds(screen)).toEqual(["thread-a"]);
  });
});
