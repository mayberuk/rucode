import "~/index.css";

import {
  EnvironmentId,
  ThreadId,
  type CoordinatorSnapshot,
  type CoordinatorSource,
  type DelegateRegistration,
  type Fact,
  type HostView,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render as renderAt, type Screen } from "../../../test/render";
import { CoordinatorPanel } from "./CoordinatorPanel";
import type { CoordinatorFeed } from "./coordinatorView.logic";
import type { CoordinatorTab } from "./useCoordinator";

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
const GiB = 1024 ** 3;

const state = vi.hoisted(() => ({
  feed: { kind: "loading" } as unknown,
  tab: "threads" as string,
  navigate: undefined as unknown,
  readOnly: false,
  listeners: new Set<() => void>(),
}));

vi.mock("./useCoordinator", async () => {
  const { useState, useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    state.listeners.add(listener);
    return () => state.listeners.delete(listener);
  };
  return {
    useCoordinatorFeed: () => useSyncExternalStore(subscribe, () => state.feed),
    useCoordinatorNow: () => new Date(new Date(2026, 11, 14, 13, 48).toISOString()),
    useCoordinatorPanelTab: () => useState(state.tab),
  };
});
vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useNavigate: () => state.navigate,
}));
vi.mock("~/state/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/state/session")>()),
  useEnvironmentScopeDenied: () => state.readOnly,
}));
vi.mock("~/hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/hooks/useSettings")>()),
  usePrimarySettings: (select: (settings: { timestampFormat: "24-hour" }) => unknown) =>
    select({ timestampFormat: "24-hour" }),
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));

const fact = <A,>(
  value: A | null,
  source: CoordinatorSource = "rucode-events",
  observedAt = local(13, 47),
  budgetSeconds: number | null = null,
): Fact<A> => ({ value, source, observedAt, budgetSeconds });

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

const registered: DelegateRegistration = {
  state: "registered",
  threadId: COORDINATOR,
  reason: null,
};

function snapshot(overrides: Partial<CoordinatorSnapshot> = {}): CoordinatorSnapshot {
  return {
    generatedAt: local(13, 47),
    coordinatorThreadId: COORDINATOR,
    sources: [],
    threads: [],
    calls: {
      open: [],
      reviewedToday: [],
      implementationToday: [],
      counts: { waitsForYou: 0, toReview: 0 },
    },
    rules: [],
    cacheWindow: fact(null),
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
    modelMix: fact(null),
    flags: { open: 0, latest: [] },
    lastWake: null,
    delegate: fact(registered, "dispatch-feed"),
    ...overrides,
  };
}

const withCounts = (waitsForYou: number, toReview: number) =>
  snapshot({
    calls: {
      open: [],
      reviewedToday: [],
      implementationToday: [],
      counts: { waitsForYou, toReview },
    },
  });
const withDelegate = (delegate: DelegateRegistration) =>
  snapshot({ delegate: fact(delegate, "dispatch-feed", local(13, 46), 600) });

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

const publish = (feed: CoordinatorFeed) =>
  act(() => {
    state.feed = feed;
    state.listeners.forEach((listener) => listener());
  });

const renderPanel = (
  feed: CoordinatorFeed,
  {
    tab = "threads",
    density,
  }: { tab?: CoordinatorTab; density?: "full" | "compact" | "essential" } = {},
) => {
  state.feed = feed;
  state.tab = tab;
  state.navigate = vi.fn();
  state.readOnly = false;
  return render(<CoordinatorPanel environmentId={ENV} {...(density ? { density } : {})} />);
};

const tabs = (screen: Screen) =>
  Array.from(screen.container.querySelectorAll<HTMLElement>("[role=tab]"));
const tabNamed = (screen: Screen, id: string) => {
  const found = tabs(screen).find((tab) => tab.dataset.coordinatorTab === id);
  if (found === undefined) throw new Error(`no tab ${id}`);
  return found;
};
const selectedTab = (screen: Screen) =>
  tabs(screen)
    .filter((tab) => tab.getAttribute("aria-selected") === "true")
    .map((tab) => tab.dataset.coordinatorTab);
const strip = (screen: Screen) =>
  screen.container.querySelector<HTMLElement>("[data-coordinator-strip]");
const unknowns = (screen: Screen) =>
  Array.from(
    strip(screen)?.querySelectorAll<HTMLElement>("[data-unknown-since]") ?? [],
    (element) => element.textContent,
  );
// A programmatic focus only matches :focus-visible, and so only opens a tooltip, after a key press.
const focusLikeKeyboard = async (element: HTMLElement | null | undefined) => {
  await userEvent.keyboard("{Shift}");
  element?.focus();
};

describe("CoordinatorPanel tab strip", () => {
  it("lists Threads, Calls, Rules and What I may do in that order, Threads first selected", async () => {
    await using screen = await renderPanel(live(snapshot()));

    expect(tabs(screen).map((tab) => tab.textContent)).toEqual([
      "Threads",
      "Calls",
      "Rules",
      "What I may do",
    ]);
    expect(selectedTab(screen)).toEqual(["threads"]);
    expect(screen.container.querySelector("[role=tablist]")).not.toBeNull();
    await expect.element(page.getByRole("button", { name: "Open board" })).toBeVisible();
  });

  it("shows the tab you click and links the tabpanel to it", async () => {
    await using screen = await renderPanel(live(snapshot()));

    await expect.element(page.getByText("Nothing to oversee yet")).toBeVisible();

    await page.getByRole("tab", { name: "Rules" }).click();
    expect(selectedTab(screen)).toEqual(["rules"]);
    await expect.element(page.getByText("No rules")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Nothing to oversee yet");

    await page.getByRole("tab", { name: "Calls" }).click();
    expect(selectedTab(screen)).toEqual(["calls"]);
    await expect.element(page.getByText("Nothing to review")).toBeVisible();

    await page.getByRole("tab", { name: "What I may do" }).click();
    expect(selectedTab(screen)).toEqual(["grant"]);
    await expect.element(page.getByText("Nothing granted yet")).toBeVisible();

    const panel = screen.container.querySelector<HTMLElement>("[role=tabpanel]");
    expect(panel?.getAttribute("aria-labelledby")).toBe(tabNamed(screen, "grant").id);
    expect(tabNamed(screen, "grant").getAttribute("aria-controls")).toBe(panel?.id);
  });

  it("moves between tabs with the arrow keys, wrapping at both ends, and with Home and End", async () => {
    await using screen = await renderPanel(live(snapshot()));

    tabNamed(screen, "threads").focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(selectedTab(screen)).toEqual(["calls"]);
    expect(document.activeElement).toBe(tabNamed(screen, "calls"));

    await userEvent.keyboard("{ArrowLeft}");
    expect(selectedTab(screen)).toEqual(["threads"]);
    await userEvent.keyboard("{ArrowLeft}");
    expect(selectedTab(screen)).toEqual(["grant"]);
    expect(document.activeElement).toBe(tabNamed(screen, "grant"));

    await userEvent.keyboard("{ArrowRight}");
    expect(selectedTab(screen)).toEqual(["threads"]);

    await userEvent.keyboard("{End}");
    expect(selectedTab(screen)).toEqual(["grant"]);
    await userEvent.keyboard("{Home}");
    expect(selectedTab(screen)).toEqual(["threads"]);
    expect(document.activeElement).toBe(tabNamed(screen, "threads"));
  });

  it("keeps only the selected tab in the tab order", async () => {
    await using screen = await renderPanel(live(snapshot()), { tab: "rules" });

    expect(tabs(screen).map((tab) => [tab.dataset.coordinatorTab, tab.tabIndex])).toEqual([
      ["threads", -1],
      ["calls", -1],
      ["rules", 0],
      ["grant", -1],
    ]);
  });

  it("opens the board for this environment from the board button", async () => {
    await using screen = await renderPanel(live(snapshot()));

    await page.getByRole("button", { name: "Open board" }).click();

    expect(state.navigate).toHaveBeenCalledTimes(1);
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/coordinator/board",
      search: { environment: ENV },
    });
    void screen;
  });
});

describe("CoordinatorPanel calls badge", () => {
  it("counts waiting and to-review calls and marks a wait with a warning dot", async () => {
    await using screen = await renderPanel(live(withCounts(2, 1)));

    const badge = tabNamed(screen, "calls").querySelector("[data-calls-badge]");
    expect(badge?.textContent).toContain("3");
    expect(badge?.querySelector("[data-calls-badge-dot]")).not.toBeNull();
  });

  it("shows the count without a dot when nothing waits for the person", async () => {
    await using screen = await renderPanel(live(withCounts(0, 2)));

    const badge = tabNamed(screen, "calls").querySelector("[data-calls-badge]");
    expect(badge?.textContent).toBe("2");
    expect(badge?.querySelector("[data-calls-badge-dot]")).toBeNull();
  });

  it("shows a single waiting call", async () => {
    await using screen = await renderPanel(live(withCounts(1, 0)));

    const badge = tabNamed(screen, "calls").querySelector("[data-calls-badge]");
    expect(badge?.textContent).toContain("1");
    expect(badge?.querySelector("[data-calls-badge-dot]")).not.toBeNull();
  });

  it("hides the badge at zero", async () => {
    await using screen = await renderPanel(live(withCounts(0, 0)));

    expect(tabNamed(screen, "calls").querySelector("[data-calls-badge]")).toBeNull();
    expect(tabNamed(screen, "calls").textContent).toBe("Calls");
  });

  it("hides the badge when the feed is lost, because the count is no longer known", async () => {
    await using screen = await renderPanel(lost(withCounts(2, 1)));

    expect(tabNamed(screen, "calls").querySelector("[data-calls-badge]")).toBeNull();
  });
});

describe("CoordinatorPanel delegate chip", () => {
  const chip = (screen: Screen) =>
    screen.container.querySelector<HTMLElement>("[data-delegate-chip]");

  it("reads delegate, muted, when registered", async () => {
    await using screen = await renderPanel(
      live(withDelegate({ state: "registered", threadId: COORDINATOR, reason: null })),
    );

    expect(chip(screen)?.dataset.delegateChip).toBe("registered");
    expect(chip(screen)?.textContent).toBe("delegate");
    expect(chip(screen)?.className).not.toContain("warning");
  });

  it("warns with not delegate and explains in its tooltip, with the recorded reason", async () => {
    await using screen = await renderPanel(
      live(
        withDelegate({
          state: "not-registered",
          threadId: null,
          reason: "dispatch registered another thread",
        }),
      ),
    );

    expect(chip(screen)?.dataset.delegateChip).toBe("not-registered");
    expect(chip(screen)?.textContent).toBe("not delegate");
    expect(chip(screen)?.className).toContain("text-warning-foreground");

    await focusLikeKeyboard(chip(screen));
    await expect
      .element(page.getByText("Dispatch decisions that need a person wait for you"))
      .toBeVisible();
    await expect.element(page.getByText("dispatch registered another thread")).toBeVisible();
  });

  it("shows no reason line when none was recorded", async () => {
    await using screen = await renderPanel(
      live(withDelegate({ state: "not-registered", threadId: null, reason: null })),
    );

    await focusLikeKeyboard(chip(screen));
    await expect
      .element(page.getByText("Dispatch decisions that need a person wait for you"))
      .toBeVisible();
    const popup = document.querySelector("[data-slot=tooltip-popup]");
    expect(popup?.querySelectorAll("span")).toHaveLength(1);
  });

  it("hides the chip when dispatch has no coordinator to register", async () => {
    await using screen = await renderPanel(
      live(withDelegate({ state: "no-coordinator", threadId: null, reason: null })),
    );

    expect(chip(screen)).toBeNull();
    expect(unknowns(screen)).toEqual([]);
  });

  it("reads unknown since the observation when the delegate fact is stale", async () => {
    await using screen = await renderPanel(
      live(
        snapshot({
          delegate: fact(registered, "dispatch-feed", local(13, 2), 60),
        }),
      ),
    );

    expect(chip(screen)).toBeNull();
    expect(unknowns(screen)).toEqual(["since 13:02"]);
  });
});

describe("CoordinatorPanel density", () => {
  it.each(["compact", "essential"] as const)(
    "%s shows the Threads tab alone, with no strip, whatever tab was chosen",
    async (density) => {
      await using screen = await renderPanel(live(withCounts(2, 1)), { tab: "calls", density });

      expect(strip(screen)).toBeNull();
      expect(screen.container.querySelector("[role=tablist]")).toBeNull();
      expect(screen.container.querySelector("[data-calls-badge]")).toBeNull();
      await expect.element(page.getByText("Nothing to oversee yet")).toBeVisible();
      expect(screen.container.textContent).not.toContain("Nothing to review");
    },
  );

  it("full shows the strip and the chosen tab", async () => {
    await using screen = await renderPanel(live(snapshot()), { tab: "calls", density: "full" });

    expect(strip(screen)).not.toBeNull();
    await expect.element(page.getByText("Nothing to review")).toBeVisible();
  });
});

describe("CoordinatorPanel states", () => {
  it("says the coordinator is not running when the server has none configured", async () => {
    await using screen = await renderPanel({ kind: "unavailable", reason: "not-configured" });

    await expect.element(page.getByText("The coordinator is not running here")).toBeVisible();
    expect(strip(screen)).toBeNull();
  });

  it("says the server has no coordinator when it cannot serve one", async () => {
    await using screen = await renderPanel({ kind: "unavailable", reason: "not-supported" });

    await expect.element(page.getByText("This server has no coordinator")).toBeVisible();
    expect(strip(screen)).toBeNull();
  });

  it("says when the person may not see the coordinator", async () => {
    await using screen = await renderPanel({ kind: "unavailable", reason: "no-permission" });

    await expect
      .element(page.getByText("You do not have permission to see the coordinator"))
      .toBeVisible();
    expect(strip(screen)).toBeNull();
  });

  it("says No coordinator set, with a hint, when the snapshot names no coordinator thread", async () => {
    await using screen = await renderPanel(live(snapshot({ coordinatorThreadId: null })));

    await expect.element(page.getByText("No coordinator set")).toBeVisible();
    await expect.element(page.getByText(/Make coordinator/)).toBeVisible();
    expect(strip(screen)).toBeNull();
  });

  it("shows the error with Retry, and recovers when the retry brings a snapshot", async () => {
    const retry = vi.fn(() => void publish(live(snapshot())));
    await using screen = await renderPanel({
      kind: "failed",
      detail: "The socket closed before the snapshot arrived",
      retry,
    });

    await expect
      .element(page.getByText("The socket closed before the snapshot arrived"))
      .toBeVisible();
    expect(strip(screen)).toBeNull();

    await page.getByRole("button", { name: "Retry" }).click();
    expect(retry).toHaveBeenCalledTimes(1);

    await expect.element(page.getByText("Nothing to oversee yet")).toBeVisible();
    expect(strip(screen)).not.toBeNull();
    expect(screen.container.textContent).not.toContain("The socket closed");
  });

  it("keeps the panel when the feed is lost and reads every fact as unknown since it was observed", async () => {
    await using screen = await renderPanel(lost(snapshot()));

    expect(tabs(screen)).toHaveLength(4);
    await expect.element(page.getByText("Nothing to oversee yet")).toBeVisible();
    // Delegate and feed were both last observed at 13:47.
    expect(unknowns(screen)).toEqual(["since 13:47", "since 13:47"]);
    expect(screen.container.querySelector("[data-delegate-chip]")).toBeNull();
    const hostLine = screen.container.querySelector("[data-coordinator-host-line]");
    expect(hostLine?.querySelector("[data-unknown-since]")?.textContent).toBe("since 13:47");
    expect(hostLine?.querySelector("[data-host-meter]")).toBeNull();
  });

  it("puts the lost chip at the strip's end, after the delegate fact", async () => {
    await using screen = await renderPanel(
      lost(
        snapshot({
          generatedAt: local(13, 30),
          delegate: fact(registered, "dispatch-feed", local(13, 10), 600),
        }),
      ),
    );

    expect(unknowns(screen)).toEqual(["since 13:10", "since 13:30"]);
  });

  it("shows the active tab's skeleton while loading, then its content when the snapshot arrives", async () => {
    await using screen = await renderPanel({ kind: "loading" });

    expect(tabs(screen)).toHaveLength(4);
    expect(screen.container.querySelector("[data-skeleton-row]")).not.toBeNull();
    expect(screen.container.textContent).not.toContain("Nothing to oversee yet");
    expect(screen.container.querySelector("[data-delegate-chip]")).toBeNull();
    expect(screen.container.querySelector("[data-calls-badge]")).toBeNull();

    await publish(live(snapshot()));

    await expect.element(page.getByText("Nothing to oversee yet")).toBeVisible();
    expect(screen.container.querySelector("[data-skeleton-row]")).toBeNull();
  });

  it.each([
    ["calls", "[data-calls-loading]"],
    ["rules", "[data-skeleton-row]"],
    ["grant", "[data-skeleton-row]"],
  ] as const)("shows the %s tab's own skeleton while loading", async (tab, selector) => {
    await using screen = await renderPanel({ kind: "loading" }, { tab });

    expect(screen.container.querySelector(selector)).not.toBeNull();
  });
});

describe("CoordinatorPanel empty states", () => {
  it.each([
    ["threads", "Nothing to oversee yet"],
    ["calls", "Nothing to review"],
    ["rules", "No rules"],
    ["grant", "Nothing granted yet"],
  ] as const)("shows the %s tab's empty state under the strip", async (tab, text) => {
    await using screen = await renderPanel(live(snapshot()), { tab });

    await expect.element(page.getByText(text)).toBeVisible();
    const panel = screen.container.querySelector("[role=tabpanel]");
    expect(panel?.textContent).toContain(text);
    expect(strip(screen)?.nextElementSibling).toBe(panel);
  });
});

describe("CoordinatorPanel body", () => {
  it("keeps the tab strip outside a capped, scrolling body that the card leaves out of its density", async () => {
    await using screen = await renderPanel(live(snapshot()));

    const body = screen.container.querySelector<HTMLElement>("[data-coordinator-panel-body]");
    expect(body).not.toBeNull();
    expect(body?.getAttribute("role")).toBe("tabpanel");
    expect(body?.contains(strip(screen))).toBe(false);
    const style = getComputedStyle(body!);
    expect(style.overflowY).toBe("auto");
    expect(style.maxHeight).not.toBe("none");
    expect(tabs(screen)).toHaveLength(4);
  });
});

describe("CoordinatorPanel read-only access", () => {
  it("passes a client without the operate scope down to the write controls", async () => {
    await using screen = await renderPanel(live(snapshot()), { tab: "rules" });
    await expect.element(page.getByRole("textbox", { name: "Add order" })).toBeEnabled();
    await screen[Symbol.asyncDispose]();

    state.feed = live(snapshot());
    state.tab = "rules";
    state.navigate = vi.fn();
    state.readOnly = true;
    await using readOnly = await render(<CoordinatorPanel environmentId={ENV} />);

    await expect.element(page.getByRole("textbox", { name: "Add order" })).toBeDisabled();
    await expect.element(page.getByRole("button", { name: "Add order" })).toBeDisabled();
    expect(readOnly.container.querySelector("[role=tablist]")).not.toBeNull();
  });
});
