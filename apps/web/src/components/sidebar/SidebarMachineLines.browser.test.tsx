import "~/index.css";

import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { CoordinatorSnapshot, HostView } from "@t3tools/contracts/coordinator";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import {
  CALM_HOST_PRESSURE,
  type HostPressure,
  type HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { deadlineStore } from "@t3tools/client-runtime/clock";
import { Profiler } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render, type Screen } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { HiddenThreadContext } from "../chat/backgroundThread";
import type { CoordinatorFeed } from "../coordinator/useCoordinator";
import { Sidebar, SidebarContent, SidebarProvider, SidebarTrigger } from "../ui/sidebar";
import { SidebarChromeFooter, SidebarChromeHeader } from "./SidebarChrome";
import { SidebarMachineLines, useSidebarMachines } from "./SidebarMachineLines";

const GiB = 1024 ** 3;
const AT = "2026-12-14T12:00:00.000Z";
const NOW = new Date("2026-12-14T12:00:10.000Z");

const devbox = EnvironmentId.make("devbox");
const laptop = EnvironmentId.make("laptop");
const work = EnvironmentId.make("work");
const dev = EnvironmentId.make("dev");

const state = vi.hoisted(() => ({
  connected: [] as Array<string>,
  labels: new Map<string, string>(),
  machines: new Map<string, string>(),
  configs: new Map<
    string,
    { host?: { machineKey: string; machineLabel: string }; login?: string; devServer?: boolean }
  >(),
  pressures: new Map<EnvironmentId, HostPressure>(),
  feeds: new Map<string, unknown>(),
  feedRequests: [] as Array<string | null>,
  now: new Date(0),
  ticks: new Set<() => void>(),
  resources: new Map<string, unknown>(),
  polled: [] as Array<string>,
}));

const revisionAtom = Atom.make(0);
const refreshReadings = () =>
  act(() => appAtomRegistry.set(revisionAtom, appAtomRegistry.get(revisionAtom) + 1));

vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  useEnvironments: () => ({ environments: [] }),
  useConnectedEnvironmentIds: () => state.connected,
  useEnvironmentIdentities: () =>
    state.connected.map((environmentId) => ({
      environmentId,
      label: state.labels.get(environmentId) ?? environmentId,
    })),
  useEnvironmentMachines: () => state.machines,
}));
vi.mock("../../state/presentation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/presentation")>();
  return {
    ...actual,
    environmentHostPressureAtom: Atom.make((get) => {
      get(revisionAtom);
      return new Map(state.pressures);
    }),
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom: Atom.make((get) => {
        get(revisionAtom);
        return new Map(
          [...state.configs].map(([id, config]) => [
            id,
            {
              serverConfig: {
                environment: { host: config.host, devServer: config.devServer },
                host: { login: config.login },
              },
            },
          ]),
        );
      }),
    },
  };
});
vi.mock("@t3tools/client-runtime/clock", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/clock")>()),
  deadlineAfter: (delay: number) => state.now.getTime() + delay,
  secondTick: {
    subscribe: (tick: () => void) => {
      state.ticks.add(tick);
      return () => state.ticks.delete(tick);
    },
    getSnapshot: () => state.now.getTime(),
  },
}));
function checkInput(environmentId: string, input: object) {
  expect(state.connected).toContain(environmentId);
  expect(input).toEqual({});
}

vi.mock("../../rpc/coordinator", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../rpc/coordinator")>();
  const feedAtom = Atom.family((environmentId: string) =>
    Atom.make((get) => {
      get(revisionAtom);
      state.feedRequests.push(environmentId);
      const feed = state.feeds.get(environmentId) as CoordinatorFeed | undefined;
      switch (feed?.kind) {
        case "live":
          return AsyncResult.success(feed.snapshot);
        case "lost":
          return AsyncResult.fail(new Error("timeout"), {
            previousSuccess: Option.some(AsyncResult.success(feed.snapshot)),
          });
        case "unavailable":
          return AsyncResult.failure(Cause.die("Unknown request tag: coordinator.subscribe"));
        case "failed":
          return AsyncResult.fail(new Error("timeout"));
        default:
          return AsyncResult.initial(true);
      }
    }),
  );
  return {
    ...actual,
    coordinatorSnapshotAtomFamily: ({
      environmentId,
      input,
    }: {
      environmentId: string;
      input: object;
    }) => {
      checkInput(environmentId, input);
      return feedAtom(environmentId);
    },
  };
});
vi.mock("../../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/server")>();
  const resourceAtom = Atom.family((environmentId: string) =>
    Atom.make((get) => {
      get(revisionAtom);
      state.polled.push(environmentId);
      return state.resources.get(environmentId) ?? AsyncResult.initial(true);
    }),
  );
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      liveHostResources: ({ environmentId, input }: { environmentId: string; input: object }) => {
        checkInput(environmentId, input);
        return resourceAtom(environmentId);
      },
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
  state.configs = new Map();
  state.pressures = new Map();
  state.feedRequests = [];
  state.resources = new Map();
  state.polled = [];
  state.now = NOW;
}

function MachineLinesFixture() {
  const { machines } = useSidebarMachines();
  return <SidebarMachineLines machines={machines} />;
}

const lines = (hidden = false, footer = false) => (
  <AppAtomRegistryProvider>
    <SidebarProvider>
      <HiddenThreadContext value={hidden}>
        <div className="flex h-svh w-64 flex-col justify-end">
          {footer ? <SidebarChromeFooter /> : <MachineLinesFixture />}
        </div>
      </HiddenThreadContext>
    </SidebarProvider>
  </AppAtomRegistryProvider>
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

const machinesToggle = (screen: Screen) => screen.getByRole("button", { name: /^Machines/ });
const machineList = (screen: Screen) => screen.container.querySelector("[data-machine-lines]");
const loginLines = (screen: Screen) =>
  Array.from(screen.container.querySelectorAll("[data-machine-login]"), (row) => [
    row.textContent,
    row.getAttribute("data-tone"),
  ]);
const indicator = (screen: Screen) =>
  machinesToggle(screen)
    .element()
    .parentElement?.querySelector("[data-testid=sidebar-utility-indicator]");
const storageKey = "t3code:sidebar-machines-open";

function machinePreference(stored: string | null = null) {
  const previous = localStorage.getItem(storageKey);
  if (stored === null) localStorage.removeItem(storageKey);
  else localStorage.setItem(storageKey, stored);
  return {
    [Symbol.dispose]() {
      if (previous === null) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, previous);
    },
  };
}

function linkedLogins() {
  setup([
    [devbox, "Personal"],
    [work, "Work"],
  ]);
  const host = { machineKey: "same-host", machineLabel: "devbox" };
  state.configs.set(devbox, { host, login: "biruk" });
  state.configs.set(work, { host, login: "work" });
}

describe("Machines footer", () => {
  it("starts closed, opens above its icon, and closes on the next click", async () => {
    using _preference = machinePreference();
    setup([[devbox, "devbox"]]);
    state.feeds.set(devbox, liveFeed(hostView()));
    await using screen = await render(lines(false, true));

    const toggle = machinesToggle(screen);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    expect(machineList(screen)).toBeNull();
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    expect(load(screen, devbox)?.textContent).toBe("18/32 · 41 GB");
    expect(machineList(screen)!.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      toggle.element().getBoundingClientRect().top,
    );
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    expect(machineList(screen)).toBeNull();
  });

  it("keeps the toggle reachable when the machine list and card overflow a short window", async () => {
    using _preference = machinePreference();
    setup([
      [devbox, "devbox"],
      ...Array.from({ length: 7 }, (_, index) => {
        const name = `host-${index}`;
        return [EnvironmentId.make(name), name] as const;
      }),
    ]);
    state.feeds.set(
      devbox,
      liveFeed(
        hostView({
          groups: {
            kind: "login",
            rows: Array.from({ length: 5 }, (_, index) => ({
              label: `login-${index}`,
              threads: 3,
              memoryBytes: 4 * GiB,
            })),
          },
        }),
      ),
    );
    const { innerWidth, innerHeight } = window;
    await page.viewport(400, 290);
    try {
      await using screen = await render(
        <AppAtomRegistryProvider>
          <SidebarProvider>
            <Sidebar>
              <div className="flex min-h-0 flex-1 flex-col">
                <SidebarChromeHeader isElectron={false} />
                <SidebarContent fixedHeader={<div className="h-12" />} />
                <SidebarChromeFooter />
              </div>
            </Sidebar>
            <SidebarTrigger aria-label="Open sidebar" />
          </SidebarProvider>
        </AppAtomRegistryProvider>,
      );
      await screen.getByRole("button", { name: "Open sidebar" }).click();
      const toggle = page.getByRole("button", { name: /^Machines/ });
      await expect.element(toggle).toBeVisible();
      const closedTop = toggle.element().getBoundingClientRect().top;
      await toggle.click();
      await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
      expect(toggle.element().getBoundingClientRect().top).toBe(closedTop);
      const list = document.querySelector<HTMLElement>("[data-machine-lines]")!;
      expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);

      await userEvent.hover(page.getByRole("button", { name: /^devbox, / }));
      const preview = page.getByText("Cores");
      await expect.element(preview).toBeVisible();
      const popup = preview.element().closest("[data-slot=preview-card-popup]")!;
      expect(popup.scrollHeight).toBeGreaterThan(popup.clientHeight);
      await toggle.click();
      await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
      expect(document.querySelector("[data-machine-lines]")).toBeNull();
    } finally {
      await page.viewport(innerWidth, innerHeight);
    }
  });

  it("does not re-render the closed or open footer on a clock tick", async () => {
    using _preference = machinePreference();
    setup([[devbox, "devbox"]]);
    state.feeds.set(devbox, liveFeed(hostView()));
    const commits = vi.fn();
    await using screen = await render(
      <Profiler id="footer" onRender={commits}>
        {lines(false, true)}
      </Profiler>,
    );
    const tick = async () => {
      commits.mockClear();
      await act(() => {
        state.now = new Date(state.now.getTime() + 1000);
        for (const notify of state.ticks) notify();
      });
      expect(commits).not.toHaveBeenCalled();
    };
    await tick();
    await machinesToggle(screen).click();
    expect(load(screen, devbox)).not.toBeNull();
    await tick();
  });

  it("preserves either toggle state when a fresh footer mounts", async () => {
    using _preference = machinePreference();
    setup([[devbox, "devbox"]]);
    state.feeds.set(devbox, liveFeed(hostView()));
    {
      await using screen = await render(lines(false, true));
      await machinesToggle(screen).click();
      expect(localStorage.getItem(storageKey)).toBe("true");
    }
    {
      await using screen = await render(lines(false, true));
      await expect.element(machinesToggle(screen)).toHaveAttribute("aria-expanded", "true");
      expect(load(screen, devbox)?.textContent).toBe("18/32 · 41 GB");
      await machinesToggle(screen).click();
      expect(localStorage.getItem(storageKey)).toBe("false");
    }
    await using screen = await render(lines(false, true));
    await expect.element(machinesToggle(screen)).toHaveAttribute("aria-expanded", "false");
    expect(machineList(screen)).toBeNull();
  });

  it("recovers from a malformed saved preference with a working toggle", async () => {
    using _preference = machinePreference("invalid JSON");
    setup([]);
    await using screen = await render(lines(false, true));
    await expect.element(machinesToggle(screen)).toHaveAttribute("aria-expanded", "false");
    await machinesToggle(screen).click();
    expect(localStorage.getItem(storageKey)).toBe("true");
  });

  it("keeps the toggle working with no connected environments", async () => {
    using _preference = machinePreference();
    setup([]);
    await using screen = await render(lines(false, true));
    const toggle = machinesToggle(screen);
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    expect(machineList(screen)).toBeNull();
    expect(indicator(screen)).toBeNull();
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  });

  it.each([
    ["warning", 42],
    ["critical", 54],
  ] as const)(
    "shows the dot while closed for %s machine load and clears it on recovery",
    async (_tone, usedGb) => {
      using _preference = machinePreference();
      setup([[devbox, "devbox"]]);
      state.feeds.set(
        devbox,
        liveFeed(
          hostView({
            memory: { totalBytes: 60 * GiB, usedBytes: usedGb * GiB, agentsBytes: null },
          }),
        ),
      );
      await using screen = await render(lines(false, true));
      await expect.element(machinesToggle(screen)).toHaveAttribute("aria-expanded", "false");
      expect(indicator(screen)).not.toBeNull();
      expect(machineList(screen)).toBeNull();
      state.feeds.set(devbox, liveFeed(hostView()));
      await refreshReadings();
      expect(indicator(screen)).toBeNull();
    },
  );

  it("shows a login-only warning while closed and clears it when that login recovers", async () => {
    using _preference = machinePreference();
    linkedLogins();
    state.feeds.set(devbox, liveFeed(hostView()));
    state.pressures.set(work, { ...CALM_HOST_PRESSURE, memory: "elevated" });
    await using screen = await render(lines(false, true));
    await expect.element(machinesToggle(screen)).toHaveAttribute("aria-expanded", "false");
    expect(indicator(screen)).not.toBeNull();
    expect(machineList(screen)).toBeNull();
    state.pressures.set(work, CALM_HOST_PRESSURE);
    await refreshReadings();
    expect(indicator(screen)).toBeNull();
  });
});

describe("SidebarMachineLines", () => {
  it("draws both logins with their own usage under one machine and skips dev servers", async () => {
    linkedLogins();
    state.connected.push(dev);
    state.configs.set(dev, {
      host: { machineKey: "same-host", machineLabel: "devbox" },
      login: "developer",
      devServer: true,
    });
    state.feeds.set(
      devbox,
      liveFeed(
        hostView({
          groups: {
            kind: "login",
            rows: [
              { label: "work", threads: 4, memoryBytes: 19 * GiB },
              { label: "biruk", threads: 8, memoryBytes: 22 * GiB },
            ],
          },
        }),
      ),
    );
    state.pressures.set(work, { ...CALM_HOST_PRESSURE, memory: "elevated" });
    await using screen = await render(lines());
    expect(screen.container.querySelectorAll("[data-machine-line]")).toHaveLength(1);
    expect(lineOf(screen, devbox)?.textContent).toBe("devbox18/32 · 41 GB");
    expect(loginLines(screen)).toEqual([
      ["biruk8 threads · 22 GB", "normal"],
      ["work4 threads · 19 GB", "warning"],
    ]);
    expect(state.feedRequests).not.toContain(dev);
  });

  it("keeps login usage blank when only host totals are available", async () => {
    linkedLogins();
    state.feeds.set(devbox, liveFeed(hostView({ platform: "darwin" })));
    await using screen = await render(lines());
    expect(lineOf(screen, devbox)?.textContent).toBe("devbox18/32 · 41 GB");
    expect(loginLines(screen)).toEqual([
      ["biruk", "normal"],
      ["work", "normal"],
    ]);
  });

  it("keeps usage blank when an environment label matches a sampled login whose identity is missing", async () => {
    linkedLogins();
    state.labels.set(work, "runner");
    state.configs.set(work, { host: { machineKey: "same-host", machineLabel: "devbox" } });
    state.feeds.set(
      devbox,
      liveFeed(
        hostView({
          groups: {
            kind: "login",
            rows: [
              { label: "biruk", threads: 1, memoryBytes: 3 * GiB },
              { label: "runner", threads: 2, memoryBytes: 4 * GiB },
            ],
          },
        }),
      ),
    );
    await using screen = await render(lines());
    expect(loginLines(screen)).toEqual([
      ["biruk1 thread · 3 GB", "normal"],
      ["runner", "normal"],
    ]);
  });

  it("shows measured zero usage but does not borrow a number from an agent account", async () => {
    linkedLogins();
    state.feeds.set(
      devbox,
      liveFeed(
        hostView({
          groups: { kind: "account", rows: [{ label: "biruk", threads: 5, memoryBytes: 3 * GiB }] },
        }),
      ),
    );
    await using screen = await render(lines());
    expect(loginLines(screen)).toEqual([
      ["biruk", "normal"],
      ["work", "normal"],
    ]);
    state.feeds.set(
      devbox,
      liveFeed(
        hostView({
          groups: { kind: "login", rows: [{ label: "biruk", threads: 0, memoryBytes: 0 }] },
        }),
      ),
    );
    await refreshReadings();
    expect(loginLines(screen)).toEqual([
      ["biruk0 threads · 0 GB", "normal"],
      ["work", "normal"],
    ]);
  });

  it("uses a sibling's fresh machine reading while the first login is unreachable", async () => {
    linkedLogins();
    state.feeds.set(devbox, { kind: "failed", detail: "timeout", retry: () => {} });
    state.feeds.set(work, liveFeed(hostView()));
    await using screen = await render(lines());
    expect(screen.container.querySelectorAll("[data-machine-line]")).toHaveLength(1);
    expect(load(screen, devbox)?.textContent).toBe("18/32 · 41 GB");
  });

  it("shows no rows or pressure for a dev-server-only connection", async () => {
    setup([[dev, "Dev"]]);
    state.configs.set(dev, { devServer: true });
    state.pressures.set(dev, { ...CALM_HOST_PRESSURE, cpu: "severe" });
    await using screen = await render(lines(false, true));
    await machinesToggle(screen).click();
    expect(machineList(screen)).toBeNull();
    expect(indicator(screen)).toBeNull();
    expect(state.feedRequests).toEqual([]);
  });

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
    using _clock = vi.spyOn(Date, "now").mockImplementation(() => state.now.getTime());
    await using screen = await render(lines());
    const expiry = deadlineStore(NOW.getTime() + 45_001);
    expect(load(screen, laptop)?.textContent).toBe("4/8 · 10 GB");

    state.now = new Date(NOW.getTime() + 45_001);
    await act(() => expiry.refresh());

    expect(load(screen, laptop)).toBeNull();
    expect(lineOf(screen, laptop)?.querySelector("[data-unknown-since]")).not.toBeNull();
  });

  it("says unreachable when the host poll fails and recovers on the next good sample", async () => {
    setup([[laptop, "laptop"]]);
    state.feeds.set(laptop, { kind: "unavailable", reason: "not-supported" });
    state.resources.set(laptop, AsyncResult.fail(new Error("timeout")));
    await using screen = await render(lines());

    await expect.element(page.getByText("unreachable")).toBeVisible();
    expect(load(screen, laptop)).toBeNull();

    state.resources.set(laptop, { _tag: "Success", value: sample(), waiting: false });
    await refreshReadings();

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
    await refreshReadings();

    expect(lineOf(screen, laptop)?.querySelector('[data-slot="skeleton"]')).toBeNull();
    expect(load(screen, laptop)?.textContent).toBe("4/8 · 10 GB");
  });

  it("replaces a loading row with unreachable on the first failed host poll", async () => {
    setup([[laptop, "laptop"]]);
    state.feeds.set(laptop, { kind: "unavailable", reason: "not-supported" });
    await using screen = await render(lines());
    expect(lineOf(screen, laptop)?.querySelector('[data-slot="skeleton"]')).not.toBeNull();

    state.resources.set(laptop, AsyncResult.fail(new Error("timeout")));
    await refreshReadings();
    expect(lineOf(screen, laptop)?.textContent).toBe("laptopunreachable");
    expect(lineOf(screen, laptop)?.querySelector('[data-slot="skeleton"]')).toBeNull();
  });

  it("replaces a loading row with unknown since an already stale first reading", async () => {
    setup([[laptop, "laptop"]]);
    state.feeds.set(laptop, { kind: "unavailable", reason: "not-supported" });
    await using screen = await render(lines());
    expect(lineOf(screen, laptop)?.querySelector('[data-slot="skeleton"]')).not.toBeNull();

    state.resources.set(laptop, AsyncResult.success(sample({ sampledAt: NOW.getTime() - 46_000 })));
    await refreshReadings();
    expect(lineOf(screen, laptop)?.querySelector('[data-slot="skeleton"]')).toBeNull();
    expect(lineOf(screen, laptop)?.querySelector("[data-unknown-since]")).not.toBeNull();
    expect(load(screen, laptop)).toBeNull();
  });

  it("uses the last good observation time when the next coordinator snapshot has a failed reading", async () => {
    setup([[devbox, "devbox"]]);
    const good = liveFeed(hostView());
    state.feeds.set(devbox, good);
    await using screen = await render(lines());
    expect(load(screen, devbox)?.textContent).toBe("18/32 · 41 GB");

    if (good.kind !== "live") throw new Error("Expected a live test snapshot");
    state.feeds.set(devbox, {
      ...good,
      snapshot: {
        ...good.snapshot,
        host: {
          value: null,
          source: "referee",
          observedAt: "2026-12-14T15:00:00.000Z",
          budgetSeconds: 30,
        },
      },
    });
    await refreshReadings();
    expect(lineOf(screen, devbox)?.querySelector("[data-unknown-since]")).not.toBeNull();
    expect(load(screen, devbox)).toBeNull();
    expect(lineOf(screen, devbox)?.textContent).not.toContain("3:00");
    expect(lineOf(screen, devbox)?.textContent).not.toContain("15:00");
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

    expect(state.feedRequests).toEqual([]);
    expect(state.polled).toEqual([]);
  });
});
