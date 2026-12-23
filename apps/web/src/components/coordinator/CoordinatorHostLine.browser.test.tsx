import "~/index.css";

import {
  ThreadId,
  type CoordinatorSnapshot,
  type CoordinatorSource,
  type CoordinatorSpend,
  type Fact,
  type HostJob,
  type HostView,
  type ModelMix,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render as renderAt, type Screen } from "../../../test/render";
import { CoordinatorHostLine } from "./CoordinatorHostLine";
import type { SettledFeed } from "./coordinatorView.logic";

vi.mock("~/hooks/useSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/hooks/useSettings")>()),
  usePrimarySettings: (select: (settings: { timestampFormat: "24-hour" }) => unknown) =>
    select({ timestampFormat: "24-hour" }),
}));

const local = (hours: number, minutes: number) =>
  new Date(2026, 11, 14, hours, minutes).toISOString();
const NOW = new Date(local(13, 48));

// Pinned so day-aware timestamps do not read "yesterday at" once the real date passes the fixtures' day.
const render: typeof renderAt = (ui, options) => {
  vi.setSystemTime(NOW);
  return renderAt(ui, options);
};
const GiB = 1024 ** 3;

const fact = <A,>(
  value: A | null,
  source: CoordinatorSource,
  observedAt = local(13, 47),
  budgetSeconds: number | null = null,
): Fact<A> => ({ value, source, observedAt, budgetSeconds });

const job = (overrides: Partial<HostJob> & Pick<HostJob, "id" | "label">): HostJob => ({
  kind: "test-run",
  threadId: null,
  requestedByCoordinator: false,
  startedAt: local(13, 0),
  share: { cpus: null, memoryBytes: null, workers: null },
  use: { cpus: null, memoryBytes: null },
  shareUsed: null,
  ...overrides,
});

const hostView = (overrides: Partial<HostView> = {}): HostView => ({
  host: "devbox",
  platform: "linux",
  cores: { total: 32, busy: 18, perCore: [] },
  memory: { totalBytes: 60 * GiB, usedBytes: 41 * GiB, agentsBytes: null },
  disk: { usedFraction: 0.5 },
  load1: null,
  jobs: [],
  groups: null,
  ...overrides,
});

const spend = (usd: number, dailyBudgetUsd: number): CoordinatorSpend => ({
  day: "2026-12-14",
  usd,
  dailyBudgetUsd,
  calls: 4,
  unpricedTurns: 0,
});

const mix = (overrides: Partial<ModelMix> = {}): ModelMix => ({
  window: "24h",
  claude: 59,
  codex: 41,
  other: 0,
  codexShare: 0.41,
  target: { codexShare: 0.5, tolerance: 0.1 },
  ...overrides,
});

const jobSource = (detail?: string): CoordinatorSnapshot["sources"][number] => ({
  source: "referee",
  state: detail === undefined ? "live" : "failed",
  lastHeardAt: detail === undefined ? local(13, 47) : null,
  budgetSeconds: 3600,
  ...(detail === undefined ? {} : { detail }),
});

function feedOf(
  {
    host = fact(hostView(), "host"),
    coordinatorSpend = fact(spend(31, 50), "usage-pricing"),
    modelMix = fact(mix(), "rucode-events"),
  }: {
    host?: Fact<HostView>;
    coordinatorSpend?: Fact<CoordinatorSpend>;
    modelMix?: Fact<ModelMix>;
  } = {},
  kind: SettledFeed["kind"] = "live",
  sources: CoordinatorSnapshot["sources"] = [jobSource()],
): SettledFeed {
  const empty = fact(null, "rucode-events");
  const snapshot: CoordinatorSnapshot = {
    generatedAt: local(13, 47),
    coordinatorThreadId: ThreadId.make("thread-coordinator"),
    sources,
    threads: [],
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
    host,
    spend: coordinatorSpend,
    modelMix,
    flags: { open: 0, latest: [] },
    lastWake: null,
    delegate: empty,
  };
  return { kind, snapshot, receivedAt: NOW };
}

const meter = (screen: Screen, name: string) => {
  const element = screen.container.querySelector<HTMLElement>(`[data-host-meter="${name}"]`);
  if (element === null) throw new Error(`no ${name} meter`);
  return element;
};

describe("CoordinatorHostLine", () => {
  it("shows load, memory, disk and the coordinator's spend, each with its number", async () => {
    await using screen = await render(
      <CoordinatorHostLine
        feed={feedOf({ host: fact(hostView({ disk: { usedFraction: 0.81 } }), "host") })}
        now={NOW}
      />,
    );

    expect(meter(screen, "load")).toMatchTextContent("load 18/32");
    expect(meter(screen, "memory")).toMatchTextContent("mem 41/60G");
    expect(meter(screen, "disk")).toMatchTextContent("disk 81%");
    const coordinatorSpend = screen.container.querySelector("[data-coordinator-spend]");
    expect(coordinatorSpend).toMatchTextContent("$31 / $50");
    expect(coordinatorSpend).toHaveAttribute("data-tone", "normal");
  });

  it.each([
    [69, "normal"],
    [70, "warning"],
    [89, "warning"],
    [90, "critical"],
  ] as const)("tones load at %i of 100 cores busy as %s", async (busy, tone) => {
    await using screen = await render(
      <CoordinatorHostLine
        feed={feedOf({
          host: fact(hostView({ cores: { total: 100, busy, perCore: [] } }), "host"),
        })}
        now={NOW}
      />,
    );

    expect(meter(screen, "load")).toMatchTextContent(`load ${busy}/100`);
    expect(meter(screen, "load")).toHaveAttribute("data-tone", tone);
    const value = meter(screen, "load").lastElementChild;
    expect(value).toHaveClass(
      {
        normal: "text-foreground/80",
        warning: "text-warning-foreground",
        critical: "text-error-foreground",
      }[tone],
    );
  });

  it.each([
    [41, "normal"],
    [42, "warning"],
    [54, "critical"],
  ] as const)("tones memory at %i of 60 GiB used as %s", async (usedGiB, tone) => {
    await using screen = await render(
      <CoordinatorHostLine
        feed={feedOf({
          host: fact(
            hostView({
              memory: { totalBytes: 60 * GiB, usedBytes: usedGiB * GiB, agentsBytes: null },
            }),
            "host",
          ),
        })}
        now={NOW}
      />,
    );

    expect(meter(screen, "memory")).toMatchTextContent(`mem ${usedGiB}/60G`);
    expect(meter(screen, "memory")).toHaveAttribute("data-tone", tone);
  });

  it.each([
    [84, "normal"],
    [85, "warning"],
  ] as const)("tones the coordinator's spend at $%i of $100 as %s", async (usd, tone) => {
    await using screen = await render(
      <CoordinatorHostLine
        feed={feedOf({ coordinatorSpend: fact(spend(usd, 100), "usage-pricing") })}
        now={NOW}
      />,
    );

    const coordinatorSpend = screen.container.querySelector("[data-coordinator-spend]");
    expect(coordinatorSpend).toMatchTextContent(`$${usd} / $100`);
    expect(coordinatorSpend).toHaveAttribute("data-tone", tone);
  });

  it("shows since a time instead of the meters when the host fact is unknown", async () => {
    await using screen = await render(
      <CoordinatorHostLine
        feed={feedOf({ host: fact<HostView>(null, "host", local(13, 2)) })}
        now={NOW}
      />,
    );

    await expect.element(page.getByText("since 13:02")).toBeVisible();
    expect(screen.container.querySelectorAll("[data-host-meter]")).toHaveLength(0);
    expect(screen.container).not.toMatchTextContent("load");
  });

  it("shows since a time instead of the meters when the host fact is past its budget", async () => {
    await using screen = await render(
      <CoordinatorHostLine
        feed={feedOf({ host: fact(hostView(), "host", local(13, 2), 60) })}
        now={NOW}
      />,
    );

    await expect.element(page.getByText("since 13:02")).toBeVisible();
    expect(screen.container.querySelectorAll("[data-host-meter]")).toHaveLength(0);
    expect(screen.container).not.toMatchTextContent("18/32");
  });

  it("shows since a time for the host and the spend when the feed is lost", async () => {
    await using screen = await render(
      <CoordinatorHostLine
        feed={feedOf(
          {
            host: fact(hostView(), "host", local(13, 2)),
            coordinatorSpend: fact(spend(31, 50), "usage-pricing", local(13, 5)),
          },
          "lost",
        )}
        now={NOW}
      />,
    );

    await expect.element(page.getByText("since 13:02")).toBeVisible();
    await expect.element(page.getByText("since 13:05")).toBeVisible();
    expect(screen.container).not.toMatchTextContent("18/32");
    expect(screen.container).not.toMatchTextContent("$31");
  });

  it("expands to a jobs table with each job's share and how much of it is used", async () => {
    const host = hostView({
      jobs: [
        job({
          id: "job-review",
          label: "Review Desk first-day test run",
          share: { cpus: null, memoryBytes: null, workers: 28 },
          shareUsed: 0.5,
          requestedByCoordinator: true,
        }),
        job({
          id: "job-dispatch",
          label: "Self-running dispatch, wave 2",
          share: { cpus: 6, memoryBytes: null, workers: null },
          shareUsed: 0.85,
        }),
        job({ id: "job-idle", label: "airspace review", shareUsed: null }),
      ],
    });
    await using screen = await render(
      <CoordinatorHostLine feed={feedOf({ host: fact(host, "host") })} now={NOW} />,
    );

    await page.getByRole("button", { name: /devbox/ }).click();

    const rows = Array.from(
      screen.container.querySelectorAll<HTMLTableRowElement>("[data-host-job]"),
      (row) => Array.from(row.cells, (cell) => cell.textContent),
    );
    expect(rows).toEqual([
      ["Review Desk first-day test run", "28 workers", "50%"],
      ["Self-running dispatch, wave 2", "6 cores", "85%"],
      ["airspace review", "–", "–"],
    ]);
    const requested = screen.container.querySelector('[data-host-job="job-review"]');
    expect(requested?.querySelector('[aria-label="Requested by the coordinator"]')).not.toBeNull();
    const notRequested = screen.container.querySelector('[data-host-job="job-dispatch"]');
    expect(notRequested?.querySelector('[aria-label="Requested by the coordinator"]')).toBeNull();
  });

  it("says no jobs are running when the job list was read and is empty", async () => {
    await using screen = await render(<CoordinatorHostLine feed={feedOf()} now={NOW} />);

    await page.getByRole("button", { name: /devbox/ }).click();

    await expect.element(page.getByText("No jobs running")).toBeVisible();
    expect(screen.container).not.toMatchTextContent("Job list unavailable");
  });

  it("says why the job list is unavailable and keeps the machine meters", async () => {
    await using screen = await render(
      <CoordinatorHostLine
        feed={feedOf({}, "live", [jobSource("Airspace serves another login")])}
        now={NOW}
      />,
    );

    await page.getByRole("button", { name: /devbox/ }).click();

    await expect
      .element(page.getByText("Job list unavailable: Airspace serves another login"))
      .toBeVisible();
    expect(screen.container).not.toMatchTextContent("No jobs running");
    expect(screen.container.querySelectorAll("[data-host-meter]")).toHaveLength(3);
  });

  it("does not call the list empty when the server never read one", async () => {
    await using screen = await render(
      <CoordinatorHostLine feed={feedOf({}, "live", [])} now={NOW} />,
    );

    await page.getByRole("button", { name: /devbox/ }).click();

    await expect.element(page.getByText("Job list unavailable")).toBeVisible();
    expect(screen.container).not.toMatchTextContent("No jobs running");
  });

  it("expands to the model mix with the Codex share and its routing target", async () => {
    await using screen = await render(<CoordinatorHostLine feed={feedOf()} now={NOW} />);

    await page.getByRole("button", { name: /devbox/ }).click();

    await expect.element(page.getByText("Codex 41% · target 50%")).toBeVisible();
    const tick = screen.container.querySelector<HTMLElement>("[data-model-mix-target]");
    expect(tick?.style.left).toBe("50%");
  });

  it("shows the Codex share alone when no routing target is set", async () => {
    await using _screen = await render(
      <CoordinatorHostLine
        feed={feedOf({ modelMix: fact(mix({ target: null }), "rucode-events") })}
        now={NOW}
      />,
    );

    await page.getByRole("button", { name: /devbox/ }).click();

    await expect.element(page.getByText("Codex 41%", { exact: true })).toBeVisible();
  });
});
