import type { HostView } from "@t3tools/contracts/coordinator";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { describe, expect, it } from "vite-plus/test";

import {
  badgeInitials,
  coreCells,
  formatGb,
  lineTones,
  memoryParts,
  numbersFromHost,
  numbersFromResources,
  platformName,
  readResources,
  resolveMachine,
  RESOURCES_BUDGET_MS,
  type MachineNumbers,
} from "./machineLine.logic";

const GB = 1024 ** 3;

const numbers = (overrides: Partial<MachineNumbers>): MachineNumbers => ({
  busy: 0,
  threads: 100,
  usedBytes: 0,
  totalBytes: 100,
  ...overrides,
});

const sample = (overrides: Partial<HostResourcesSnapshot> = {}): HostResourcesSnapshot => ({
  sampledAt: Date.parse("2026-12-14T12:00:00.000Z"),
  cpuUtilization: 0.5,
  cpuCount: 32,
  availableMemoryBytes: 19 * GB,
  totalMemoryBytes: 60 * GB,
  ...overrides,
});

describe("lineTones", () => {
  it.each([
    [69, "normal"],
    [70, "warning"],
    [89, "warning"],
    [90, "critical"],
  ] as const)("tones %i of 100 busy threads %s", (busy, tone) => {
    expect(lineTones(numbers({ busy })).busy).toBe(tone);
  });

  it.each([
    [69, "normal"],
    [70, "warning"],
    [89, "warning"],
    [90, "critical"],
  ] as const)("tones %i of 100 bytes of memory %s", (usedBytes, tone) => {
    expect(lineTones(numbers({ usedBytes })).memory).toBe(tone);
  });

  it("tones the two numbers separately", () => {
    expect(lineTones(numbers({ busy: 10, usedBytes: 75 }))).toEqual({
      busy: "normal",
      memory: "warning",
    });
    expect(lineTones(numbers({ busy: 95, usedBytes: 10 }))).toEqual({
      busy: "critical",
      memory: "normal",
    });
  });

  it("leaves a missing CPU reading and an empty machine untoned", () => {
    expect(lineTones(numbers({ busy: null, threads: 32 })).busy).toBe("normal");
    expect(lineTones(numbers({ threads: 0, busy: 5, totalBytes: 0, usedBytes: 5 }))).toEqual({
      busy: "normal",
      memory: "normal",
    });
  });
});

describe("numbersFromHost", () => {
  it("rounds the busy threads and keeps the memory in bytes", () => {
    const host = {
      cores: { total: 32, busy: 17.6, perCore: [] },
      memory: { totalBytes: 60 * GB, usedBytes: 41 * GB, agentsBytes: null },
    } as unknown as HostView;
    expect(numbersFromHost(host)).toEqual({
      busy: 18,
      threads: 32,
      usedBytes: 41 * GB,
      totalBytes: 60 * GB,
    });
  });
});

describe("numbersFromResources", () => {
  it("takes busy threads as utilization of the thread count and used memory as total minus available", () => {
    expect(numbersFromResources(sample({ cpuUtilization: 0.5625 }))).toEqual({
      busy: 18,
      threads: 32,
      usedBytes: 41 * GB,
      totalBytes: 60 * GB,
    });
  });

  it("has no busy count without a CPU reading", () => {
    expect(numbersFromResources(sample({ cpuUtilization: null })).busy).toBeNull();
  });

  it("never reports negative used memory", () => {
    expect(
      numbersFromResources(sample({ availableMemoryBytes: 61 * GB, totalMemoryBytes: 60 * GB }))
        .usedBytes,
    ).toBe(0);
  });
});

describe("readResources", () => {
  const sampledAt = Date.parse("2026-12-14T12:00:00.000Z");

  it("is known up to and including 45 seconds after the sample", () => {
    const reading = readResources(sample(), new Date(sampledAt + RESOURCES_BUDGET_MS));
    expect(RESOURCES_BUDGET_MS).toBe(45_000);
    expect(reading.kind).toBe("known");
  });

  it("is unknown since the sample time one millisecond past the budget", () => {
    expect(readResources(sample(), new Date(sampledAt + 45_001))).toEqual({
      kind: "unknown",
      since: "2026-12-14T12:00:00.000Z",
    });
  });
});

describe("resolveMachine", () => {
  const now = new Date("2026-12-14T12:00:02.000Z");

  it("keeps loading when the coordinator has published but the sampler has yet to run", () => {
    expect(
      resolveMachine(
        {
          kind: "live",
          snapshot: {
            host: {
              value: null,
              source: "referee",
              observedAt: "2026-12-14T12:00:00.000Z",
              budgetSeconds: null,
            },
            sources: [],
          },
        },
        AsyncResult.initial(),
        now,
      ),
    ).toEqual({ kind: "loading" });
  });

  it("shows unreachable for a first poll failure", () => {
    expect(
      resolveMachine({ kind: "unavailable" }, AsyncResult.fail(new Error("timeout")), now),
    ).toEqual({ kind: "unreachable" });
  });

  it("uses the sample timestamp when a host poll fails after a good reading", () => {
    const failure = AsyncResult.fail(new Error("timeout"), {
      previousSuccess: Option.some(AsyncResult.success(sample(), { timestamp: now.getTime() })),
    });
    expect(resolveMachine({ kind: "unavailable" }, failure, now)).toEqual({
      kind: "unknown",
      source: "host",
      since: "2026-12-14T12:00:00.000Z",
    });
  });

  it("keeps the last good timestamp and identifies the source that just failed", () => {
    expect(
      resolveMachine(
        {
          kind: "live",
          snapshot: {
            host: {
              value: null,
              source: "referee",
              observedAt: "2026-12-14T12:00:02.000Z",
              budgetSeconds: 30,
            },
            sources: [],
          },
        },
        AsyncResult.initial(),
        now,
        "2026-12-14T12:00:00.000Z",
      ),
    ).toEqual({
      kind: "unknown",
      source: "referee",
      since: "2026-12-14T12:00:00.000Z",
    });
  });
});

describe("formatGb", () => {
  it.each([
    [41 * GB, "41"],
    [10 * GB, "10"],
    [4.5 * GB, "4.5"],
    [6 * GB, "6"],
    [0, "0"],
  ])("formats %d bytes as %s", (bytes, text) => {
    expect(formatGb(bytes)).toBe(text);
  });
});

describe("platformName", () => {
  it("names the platforms the server reports and passes others through", () => {
    expect(platformName("linux")).toBe("Linux");
    expect(platformName("darwin")).toBe("macOS");
    expect(platformName("win32")).toBe("Windows");
    expect(platformName("freebsd")).toBe("freebsd");
  });
});

describe("coreCells", () => {
  it("marks cells at 95% or more hot and not those just under", () => {
    expect(coreCells([0.94, 0.95, 1]).map((cell) => cell.hot)).toEqual([false, true, true]);
  });

  it("gives each cell its percentage and an opacity that rises with use", () => {
    const cells = coreCells([0, 0.5, 1]);
    expect(cells.map((cell) => cell.percent)).toEqual([0, 50, 100]);
    expect(cells[0]!.opacity).toBeGreaterThan(0);
    expect(cells[0]!.opacity).toBeLessThan(cells[1]!.opacity);
    expect(cells[1]!.opacity).toBeLessThan(cells[2]!.opacity);
  });

  it("is empty for no cores", () => {
    expect(coreCells([])).toEqual([]);
  });
});

describe("memoryParts", () => {
  it("splits used memory into agents and other, then free", () => {
    expect(memoryParts({ totalBytes: 60 * GB, usedBytes: 41 * GB, agentsBytes: 33 * GB })).toEqual([
      { kind: "agents", bytes: 33 * GB, fraction: 33 / 60 },
      { kind: "other", bytes: 8 * GB, fraction: 8 / 60 },
      { kind: "free", bytes: 19 * GB, fraction: 19 / 60 },
    ]);
  });

  it("has only used and free when agents' share is unknown", () => {
    expect(memoryParts({ totalBytes: 60 * GB, usedBytes: 41 * GB, agentsBytes: null })).toEqual([
      { kind: "used", bytes: 41 * GB, fraction: 41 / 60 },
      { kind: "free", bytes: 19 * GB, fraction: 19 / 60 },
    ]);
  });

  it("caps agents at what is used so the parts never exceed the total", () => {
    const parts = memoryParts({ totalBytes: 10 * GB, usedBytes: 4 * GB, agentsBytes: 9 * GB });
    expect(parts.map((part) => part.bytes)).toEqual([4 * GB, 0, 6 * GB]);
  });

  it("has zero-width parts on a machine reporting no memory", () => {
    expect(
      memoryParts({ totalBytes: 0, usedBytes: 0, agentsBytes: null }).map((part) => part.fraction),
    ).toEqual([0, 0]);
  });
});

describe("badgeInitials", () => {
  it.each([
    ["biruk", "BI"],
    ["runner", "RU"],
    ["Northwind Studio", "NS"],
    ["second@example.com", "SE"],
    ["x", "X"],
    ["", ""],
  ])("badges %j as %j", (label, initials) => {
    expect(badgeInitials(label)).toBe(initials);
  });
});
