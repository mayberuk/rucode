import "~/index.css";

import {
  EnvironmentId,
  type CoordinatorSnapshot,
  type EnvironmentMachineKind,
  type HostResourcesSnapshot,
  type HostView,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render, type Screen } from "../../../test/render";
import { HiddenThreadContext } from "../chat/backgroundThread";
import type { CoordinatorFeed } from "../coordinator/useCoordinator";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarMachineLines } from "./SidebarMachineLines";

const GiB = 1024 ** 3;
const AT = "2026-12-14T12:00:00.000Z";
const NOW = new Date("2026-12-14T12:00:10.000Z");

const devbox = EnvironmentId.make("devbox");
const laptop = EnvironmentId.make("laptop");

const state = vi.hoisted(() => ({
  connected: [] as Array<string>,
  labels: new Map<string, string>(),
  machines: new Map<string, string>(),
  feeds: new Map<string, unknown>(),
  feedRequests: [] as Array<string | null>,
  now: new Date(0),
  resources: new Map<string, unknown>(),
  tokens: new Map<string, symbol>(),
  polled: [] as Array<string>,
}));

vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useConnectedEnvironmentIds: () => state.connected,
  useEnvironmentIdentities: () =>
    state.connected.map((environmentId) => ({
      environmentId,
      label: state.labels.get(environmentId) ?? environmentId,
    })),
  useEnvironmentMachines: () => state.machines,
}));
vi.mock("../coordinator/useCoordinator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../coordinator/useCoordinator")>()),
  useCoordinatorFeed: (environmentId: string | null) => {
    state.feedRequests.push(environmentId);
    return environmentId === null
      ? { kind: "loading" }
      : (state.feeds.get(environmentId) ?? { kind: "loading" });
  },
  useCoordinatorNow: () => state.now,
}));
vi.mock("../../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/server")>();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      liveHostResources: ({ environmentId }: { environmentId: string }) => {
        state.polled.push(environmentId);
        const token = state.tokens.get(environmentId) ?? Symbol(environmentId);
        state.tokens.set(environmentId, token);
        return token;
      },
    },
  };
});
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, select?: (value: unknown) => unknown) => {
      for (const [environmentId, token] of state.tokens) {
        if (token === atom) {
          return state.resources.get(environmentId) ?? { _tag: "Initial", waiting: true };
        }
      }
      return (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, select);
    },
  };
});

const hostView = (overrides: Partial<HostView> = {}): HostView => ({
  host: "devbox",
  platform: "linux",
  cores: {
    total: 32,
    busy: 18,
    perCore: Array.from({ length: 32 }, (_, index) => (index < 18 ? 0.5 : 0.1)),
  },
  memory: { totalBytes: 60 * GiB, usedBytes: 41 * GiB, agentsBytes: 33 * GiB },
  disk: { usedFraction: 0.4 },
  load1: 1,
  jobs: [],
  groups: null,
  ...overrides,
});

const settledFeed = (kind: "live" | "lost", host: HostView): CoordinatorFeed => ({
  kind,
  snapshot: {
    host: { value: host, source: "host", observedAt: AT, budgetSeconds: null },
    sources: [],
  } as unknown as CoordinatorSnapshot,
  receivedAt: NOW,
});

const liveFeed = (host: HostView) => settledFeed("live", host);
const lostFeed = (host: HostView) => settledFeed("lost", host);

const sample = (overrides: Partial<HostResourcesSnapshot> = {}): HostResourcesSnapshot => ({
  sampledAt: NOW.getTime(),
  cpuUtilization: 0.5,
  cpuCount: 8,
  totalMemoryBytes: 16 * GiB,
  availableMemoryBytes: 6 * GiB,
  ...overrides,
});

function setup(
  environments: ReadonlyArray<readonly [EnvironmentId, string, EnvironmentMachineKind?]>,
) {
  state.connected = environments.map(([environmentId]) => environmentId);
  state.labels = new Map(environments.map(([environmentId, label]) => [environmentId, label]));
  state.machines = new Map(
    environments.flatMap(([environmentId, , kind]) =>
      kind === undefined ? [] : [[environmentId, kind] as const],
    ),
  );
  state.feeds = new Map();
  state.feedRequests = [];
  state.resources = new Map();
  state.tokens = new Map();
  state.polled = [];
  state.now = NOW;
}

// The memoised list does not see the test's plain state change, so a new `revision` remounts it.
const lines = (hidden = false, revision = 0) => (
  <SidebarProvider>
    <HiddenThreadContext value={hidden}>
      <div style={{ width: 256 }}>
        <SidebarMachineLines key={revision} />
      </div>
    </HiddenThreadContext>
  </SidebarProvider>
);

const load = (screen: Screen, environmentId: string) =>
  screen.container.querySelector(`[data-machine-line="${environmentId}"] [data-machine-load]`);
const lineOf = (screen: Screen, environmentId: string) =>
  screen.container.querySelector(`[data-machine-line="${environmentId}"]`);
const toneOf = (screen: Screen, environmentId: string) =>
  Array.from(
    load(screen, environmentId)?.querySelectorAll<HTMLElement>("[data-tone]") ?? [],
    (span) => span.dataset.tone,
  );
const gaugeCount = (screen: Screen, environmentId: string) =>
  load(screen, environmentId)?.querySelectorAll("svg").length;

describe("SidebarMachineLines", () => {
  it("draws one line per connected environment with busy over threads and used memory", async () => {
    setup([
      [devbox, "devbox", "server"],
      [laptop, "laptop", "laptop"],
    ]);
    state.feeds.set(devbox, liveFeed(hostView()));
    state.feeds.set(
      laptop,
      liveFeed(
        hostView({
          host: "laptop",
          platform: "darwin",
          cores: { total: 10, busy: 3, perCore: [] },
          memory: { totalBytes: 16 * GiB, usedBytes: 12 * GiB, agentsBytes: null },
        }),
      ),
    );
    await using screen = await render(lines());

    expect(screen.container.querySelectorAll("[data-machine-line]")).toHaveLength(2);
    expect(load(screen, devbox)?.textContent).toBe("18/32 · 41 GB");
    expect(load(screen, laptop)?.textContent).toBe("3/10 · 12 GB");
    expect(lineOf(screen, devbox)?.textContent).toContain("devbox");
    expect(lineOf(screen, laptop)?.textContent).toContain("laptop");
    expect(lineOf(screen, devbox)?.querySelector("svg")).not.toBeNull();
    await expect
      .element(page.getByRole("button", { name: "devbox, 18 of 32 threads, 41 of 60 GB memory" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "laptop, 3 of 10 threads, 12 of 16 GB memory" }))
      .toBeVisible();
  });

  it("tints the laptop's memory at 75% warning and leaves its threads and the devbox quiet", async () => {
    setup([
      [devbox, "devbox"],
      [laptop, "laptop"],
    ]);
    state.feeds.set(devbox, liveFeed(hostView()));
    state.feeds.set(
      laptop,
      liveFeed(
        hostView({
          cores: { total: 10, busy: 3, perCore: [] },
          memory: { totalBytes: 16 * GiB, usedBytes: 12 * GiB, agentsBytes: null },
        }),
      ),
    );
    await using screen = await render(lines());

    expect(toneOf(screen, laptop)).toEqual(["normal", "warning"]);
    expect(toneOf(screen, devbox)).toEqual(["normal", "normal"]);
    expect(gaugeCount(screen, laptop)).toBe(1);
    expect(gaugeCount(screen, devbox)).toBe(0);
  });

  it("tones threads and memory separately and goes critical at 90%", async () => {
    setup([[devbox, "devbox"]]);
    state.feeds.set(
      devbox,
      liveFeed(
        hostView({
          cores: { total: 10, busy: 9, perCore: [] },
          memory: { totalBytes: 10 * GiB, usedBytes: 7 * GiB, agentsBytes: null },
        }),
      ),
    );
    await using screen = await render(lines());

    expect(toneOf(screen, devbox)).toEqual(["critical", "warning"]);
    expect(gaugeCount(screen, devbox)).toBe(2);
  });

  it("opens the card on hover with the core grid, memory split and per-login rows", async () => {
    setup([[devbox, "devbox"]]);
    state.feeds.set(
      devbox,
      liveFeed(
        hostView({
          cores: {
            total: 32,
            busy: 18,
            perCore: Array.from({ length: 32 }, (_, index) =>
              index < 2 ? 0.96 : index < 18 ? 0.5 : 0.1,
            ),
          },
          groups: {
            kind: "login",
            rows: [
              { label: "biruk", threads: 15, memoryBytes: 30 * GiB },
              { label: "runner", threads: 0, memoryBytes: null },
            ],
          },
        }),
      ),
    );
    await using _screen = await render(lines());

    await userEvent.hover(page.getByRole("button", { name: /^devbox, / }));

    await expect.element(page.getByText("Cores")).toBeVisible();
    const card = page.getByText("Cores").element().closest("[data-machine-card]");
    expect(card).not.toBeNull();
    await expect.element(page.getByText("Linux · 32 threads · 60 GB")).toBeVisible();
    await expect.element(page.getByText("18 of 32 busy")).toBeVisible();
    expect(card?.querySelectorAll("[data-core-cell]")).toHaveLength(32);
    expect(card?.querySelectorAll("[data-core-cell][data-hot]")).toHaveLength(2);
    await userEvent.hover(page.elementLocator(card!.querySelector("[data-core-cell]")!));
    await expect.element(page.getByText("96%")).toBeVisible();
    await expect.element(page.getByText("41 of 60 GB")).toBeVisible();
    const memory = card?.querySelector("[data-machine-card-memory]")?.textContent;
    expect(memory).toContain("Agents33 GB");
    expect(memory).toContain("Other8 GB");
    expect(memory).toContain("Free19 GB");
    const groups = card?.querySelector("[data-machine-card-groups]");
    expect(groups?.textContent).toContain("By login");
    const rows = Array.from(groups?.querySelectorAll("[data-group-row]") ?? [], (row) =>
      Array.from(row.children, (cell) => cell.textContent),
    );
    expect(rows).toEqual([
      ["BI", "biruk", "15 threads", "30 GB"],
      ["RU", "runner", "idle", ""],
    ]);
  });

  it("opens the same card on keyboard focus and names several agent accounts", async () => {
    setup([[devbox, "devbox"]]);
    state.feeds.set(
      devbox,
      liveFeed(
        hostView({
          groups: {
            kind: "account",
            rows: [{ label: "claude max", threads: 1, memoryBytes: 2 * GiB }],
          },
        }),
      ),
    );
    await using screen = await render(lines());

    await userEvent.tab();

    await expect.element(page.getByText("By agent account")).toBeVisible();
    const row = document.querySelector("[data-group-row]");
    expect(Array.from(row?.children ?? [], (cell) => cell.textContent)).toEqual([
      "CM",
      "claude max",
      "1 thread",
      "2 GB",
    ]);
    expect(screen.container.querySelector("[data-machine-line]")).not.toBeNull();
  });

  it("explains the grouping in a tooltip on the group label", async () => {
    setup([[devbox, "devbox"]]);
    state.feeds.set(
      devbox,
      liveFeed(
        hostView({
          groups: { kind: "login", rows: [{ label: "biruk", threads: 1, memoryBytes: null }] },
        }),
      ),
    );
    await using _screen = await render(lines());

    await userEvent.hover(page.getByRole("button", { name: /^devbox, / }));
    await userEvent.hover(page.getByText("By login"));

    await expect
      .element(page.getByText("Several logins on this machine, so grouped by login"))
      .toBeVisible();
  });

  it("draws two memory parts, and no group section, when the host reports no agent share or groups", async () => {
    setup([[devbox, "devbox"]]);
    state.feeds.set(
      devbox,
      liveFeed(
        hostView({ memory: { totalBytes: 60 * GiB, usedBytes: 41 * GiB, agentsBytes: null } }),
      ),
    );
    await using _screen = await render(lines());

    await userEvent.hover(page.getByRole("button", { name: /^devbox, / }));

    await expect.element(page.getByText("Cores")).toBeVisible();
    const memory = document.querySelector("[data-machine-card-memory]")?.textContent;
    expect(memory).toContain("Used41 GB");
    expect(memory).toContain("Free19 GB");
    expect(memory).not.toContain("Agents");
    expect(document.querySelector("[data-machine-card-groups]")).toBeNull();
  });

  it("falls back to the host poll without a coordinator, and its card has no grid or groups", async () => {
    setup([[laptop, "laptop"]]);
    state.feeds.set(laptop, { kind: "unavailable", reason: "not-supported" });
    state.resources.set(laptop, { _tag: "Success", value: sample(), waiting: false });
    await using screen = await render(lines());

    expect(load(screen, laptop)?.textContent).toBe("4/8 · 10 GB");
    await userEvent.hover(page.getByRole("button", { name: /^laptop, / }));

    await expect.element(page.getByText("8 threads · 16 GB")).toBeVisible();
    await expect.element(page.getByText("Memory")).toBeVisible();
    expect(document.querySelector("[data-machine-card-cores]")).toBeNull();
    expect(document.querySelector("[data-core-cell]")).toBeNull();
    expect(document.querySelector("[data-machine-card-groups]")).toBeNull();
    const memory = document.querySelector("[data-machine-card-memory]")?.textContent;
    expect(memory).toContain("Used10 GB");
    expect(memory).toContain("Free6 GB");
  });

  it("does not poll host resources while the coordinator feed supplies the line", async () => {
    setup([[devbox, "devbox"]]);
    state.feeds.set(devbox, liveFeed(hostView()));
    await using _screen = await render(lines());

    expect(state.polled).toEqual([]);
  });

  it("shows since instead of the last numbers when the feed is lost", async () => {
    setup([[devbox, "devbox"]]);
    state.feeds.set(devbox, lostFeed(hostView()));
    await using screen = await render(lines());

    expect(load(screen, devbox)).toBeNull();
    expect(lineOf(screen, devbox)?.textContent).toContain("devbox");
    expect(lineOf(screen, devbox)?.querySelector("[data-unknown-since]")?.textContent).toMatch(
      /^since \S/,
    );
    expect(lineOf(screen, devbox)?.textContent).not.toContain("18");
  });

  it("keeps the last host-poll line for 45 seconds and then shows since", async () => {
    setup([[laptop, "laptop"]]);
    state.feeds.set(laptop, { kind: "unavailable", reason: "not-supported" });
    state.resources.set(laptop, { _tag: "Success", value: sample(), waiting: false });
    state.now = new Date(NOW.getTime() + 45_000);
    await using screen = await render(lines());
    expect(load(screen, laptop)?.textContent).toBe("4/8 · 10 GB");

    state.now = new Date(NOW.getTime() + 45_001);
    await screen.rerender(lines(false, 1));

    expect(load(screen, laptop)).toBeNull();
    expect(lineOf(screen, laptop)?.querySelector("[data-unknown-since]")).not.toBeNull();
  });

  it("says unreachable when the host poll fails and recovers on the next good sample", async () => {
    setup([[laptop, "laptop"]]);
    state.feeds.set(laptop, { kind: "unavailable", reason: "not-supported" });
    state.resources.set(laptop, { _tag: "Failure", cause: new Error("timeout"), waiting: false });
    await using screen = await render(lines());

    await expect.element(page.getByText("unreachable")).toBeVisible();
    expect(load(screen, laptop)).toBeNull();

    state.resources.set(laptop, { _tag: "Success", value: sample(), waiting: false });
    await screen.rerender(lines(false, 1));

    expect(load(screen, laptop)?.textContent).toBe("4/8 · 10 GB");
    expect(screen.container.textContent).not.toContain("unreachable");
  });

  it("shows the name and a skeleton while the first sample loads, then settles to numbers", async () => {
    setup([[laptop, "laptop"]]);
    state.feeds.set(laptop, { kind: "unavailable", reason: "not-supported" });
    await using screen = await render(lines());

    expect(lineOf(screen, laptop)?.textContent).toBe("laptop");
    expect(lineOf(screen, laptop)?.querySelector('[data-slot="skeleton"]')).not.toBeNull();
    expect(load(screen, laptop)).toBeNull();

    state.resources.set(laptop, { _tag: "Success", value: sample(), waiting: false });
    await screen.rerender(lines(false, 1));

    expect(lineOf(screen, laptop)?.querySelector('[data-slot="skeleton"]')).toBeNull();
    expect(load(screen, laptop)?.textContent).toBe("4/8 · 10 GB");
  });

  it("shows the name and a skeleton while the coordinator feed loads", async () => {
    setup([[devbox, "devbox"]]);
    await using screen = await render(lines());

    expect(lineOf(screen, devbox)?.textContent).toBe("devbox");
    expect(lineOf(screen, devbox)?.querySelector('[data-slot="skeleton"]')).not.toBeNull();
  });

  it("says unreachable when the coordinator feed failed", async () => {
    setup([[devbox, "devbox"]]);
    state.feeds.set(devbox, { kind: "failed", detail: "boom", retry: () => {} });
    await using _screen = await render(lines());

    await expect.element(page.getByText("unreachable")).toBeVisible();
  });

  it("draws one line for a single environment", async () => {
    setup([[devbox, "devbox"]]);
    state.feeds.set(devbox, liveFeed(hostView()));
    await using screen = await render(lines());

    expect(screen.container.querySelectorAll("[data-machine-line]")).toHaveLength(1);
  });

  it("draws nothing when no environment is connected", async () => {
    setup([]);
    await using screen = await render(lines());

    expect(screen.container.querySelector("[data-machine-lines]")).toBeNull();
    expect(screen.container.querySelector("[data-machine-line]")).toBeNull();
  });

  it("asks for neither the feed nor the host poll while the thread is hidden", async () => {
    setup([[laptop, "laptop"]]);
    state.feeds.set(laptop, { kind: "unavailable", reason: "not-supported" });
    await using _screen = await render(lines(true));

    expect(state.feedRequests.length).toBeGreaterThan(0);
    expect(state.feedRequests.every((requested) => requested === null)).toBe(true);
    expect(state.polled).toEqual([]);
  });
});
