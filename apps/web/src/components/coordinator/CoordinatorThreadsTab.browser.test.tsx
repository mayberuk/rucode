import "~/index.css";

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CoordinatorError,
  EnvironmentId,
  ProjectId,
  ThreadId,
  type CoordinatorPullRequest,
  type CoordinatorSnapshot,
  type CoordinatorSource,
  type CoordinatorThreadRecord,
  type DispatchRunView,
  type Fact,
  type HostView,
} from "@t3tools/contracts";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { useComposerDraftStore } from "~/composerDraftStore";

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
const GiB = 1024 ** 3;

const state = vi.hoisted(() => ({
  feed: { kind: "loading" } as unknown,
  release: (() => Promise.resolve()) as unknown,
}));

vi.mock("./useCoordinator", () => ({
  useCoordinatorFeed: () => state.feed,
  useCoordinatorNow: () => new Date(new Date(2026, 11, 14, 13, 48).toISOString()),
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
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => state.release }));

const fact = <A,>(
  value: A | null,
  source: CoordinatorSource = "rucode-events",
  observedAt = local(13, 47),
  budgetSeconds: number | null = null,
): Fact<A> => ({ value, source, observedAt, budgetSeconds });
const stale = <A,>(value: A, observedAt: string): Fact<A> =>
  fact(value, "dispatch-feed", observedAt, 60);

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
const detail = (screen: Screen, id: string, label: string) => {
  const term = Array.from(rowOf(screen, id).querySelectorAll("dt")).find(
    (dt) => dt.textContent === label,
  );
  return term?.nextElementSibling ?? null;
};
const detailLabels = (screen: Screen, id: string) =>
  Array.from(rowOf(screen, id).querySelectorAll("dt"), (dt) => dt.textContent);
// A programmatic focus only matches :focus-visible, and so only opens a tooltip, after a key press.
const focusLikeKeyboard = async (element: HTMLElement | null | undefined) => {
  await userEvent.keyboard("{Shift}");
  element?.focus();
};
const expand = (title: string) => page.getByRole("button", { name: title, exact: true }).click();
describe("Desk stage", () => {
  it("dims a stale row's title and shows the no-word value with a signal icon", async () => {
    await using screen = await renderTab(
      live(
        snapshot([
          thread("thread-stale", "Gateway review", { health: "stale", lastHeardAt: local(13, 2) }),
          thread("thread-fresh", "Dispatch wave 2"),
        ]),
      ),
    );

    const staleRow = rowOf(screen, "thread-stale");
    expect(staleRow).toHaveAttribute("data-stale");
    expect(page.getByRole("button", { name: "Gateway review", exact: true }).element()).toHaveClass(
      "text-foreground/60",
    );
    expect(
      staleRow.querySelector("[data-row-value]")?.querySelector(".lucide-signal-zero"),
    ).not.toBeNull();
    expect(staleRow.querySelector("[data-row-value]")?.textContent).toBe("46m");

    expect(rowOf(screen, "thread-fresh")).not.toHaveAttribute("data-stale");
    expect(
      page.getByRole("button", { name: "Dispatch wave 2", exact: true }).element(),
    ).toHaveClass("text-foreground/85");
  });

  it("keeps the track on its recorded stage and shows a claimed done as a Done? chip", async () => {
    await using screen = await renderTab(
      live(
        snapshot([
          thread("thread-a", "Audit fixes", {
            stage: fact({ stage: "testing", step: null, stageSource: "dispatch" }),
            stageClaim: {
              stage: "done",
              by: "status-tool",
              at: local(13, 40),
              missing: "done-needs-evidence",
            },
          }),
        ]),
      ),
    );

    const row = rowOf(screen, "thread-a");
    await expect.element(page.getByRole("img", { name: "Testing, stage 3 of 6" })).toBeVisible();
    expect(row.querySelector("[data-stage-label]")).toMatchTextContent("Testing");
    const chip = row.querySelector<HTMLElement>('[data-stage-claim="done"]');
    expect(chip).toMatchTextContent("Done? no merge");

    await focusLikeKeyboard(chip);
    await expect
      .element(
        page.getByText(
          "Reported done at 13:40 by the thread's status; no merged branch or pull request yet",
        ),
      )
      .toBeVisible();
  });

  it("shows a claimed ready to merge by the coordinator as a Ready? chip with no pass", async () => {
    await using screen = await renderTab(
      live(
        snapshot([
          thread("thread-a", "Audit fixes", {
            stage: fact({ stage: "in-review", step: null, stageSource: "dispatch" }),
            stageClaim: {
              stage: "ready-to-merge",
              by: "coordinator",
              at: local(13, 41),
              missing: "passed-needs-evidence",
            },
          }),
        ]),
      ),
    );

    await expect.element(page.getByRole("img", { name: "In review, stage 4 of 6" })).toBeVisible();
    const chip = rowOf(screen, "thread-a").querySelector<HTMLElement>(
      '[data-stage-claim="ready-to-merge"]',
    );
    expect(chip).toMatchTextContent("Ready? no pass");
    await focusLikeKeyboard(chip);
    await expect
      .element(
        page.getByText(
          "Reported ready to merge at 13:41 by the coordinator; no passed gate or checks yet",
        ),
      )
      .toBeVisible();
  });

  it("shows no claim chip without a claim", async () => {
    await using screen = await renderTab(live(snapshot([thread("thread-a", "Audit fixes")])));

    expect(rowOf(screen, "thread-a").querySelector("[data-stage-claim]")).toBeNull();
  });

  it("draws a stage past its budget hollow and shows since a time instead of its name", async () => {
    await using screen = await renderTab(
      live(
        snapshot([
          thread("thread-a", "Audit fixes", {
            stage: stale({ stage: "testing", step: null, stageSource: "dispatch" }, local(13, 2)),
          }),
        ]),
      ),
    );

    const row = rowOf(screen, "thread-a");
    expect(row.querySelector("[data-stage-track]")).toHaveAttribute("data-stage-track", "unknown");
    expect(
      Array.from(row.querySelectorAll<HTMLElement>("[data-fill]"), (s) => s.dataset.fill),
    ).toEqual(["hollow", "hollow", "hollow", "hollow", "hollow", "hollow"]);
    expect(row.querySelector("[data-stage-label]")).toBeNull();
    expect(row).toMatchTextContent("since 13:02");
    expect(row).not.toMatchTextContent("Testing");
  });
});

describe("Desk thread expanded row", () => {
  const run: DispatchRunView = {
    run: "run-1",
    part: "part-1",
    initiative: null,
    wave: 2,
    dir: "/work/reviewdesk",
    role: "wave-run",
    state: "open",
    phases: { total: 5, passed: 3, failed: 0 },
    lastRowAt: local(13, 40),
    everySeconds: 60,
    outcome: null,
    gate: null,
    openDecisions: [],
    resolvedDecisions: [
      {
        id: "d1",
        kind: "scope",
        state: "answered",
        chosenBy: "person",
        chosenVia: null,
        at: local(10, 0),
      },
      {
        id: "d2",
        kind: "naming",
        state: "defaulted",
        chosenBy: "default",
        chosenVia: null,
        at: local(11, 0),
      },
      {
        id: "d3",
        kind: "retry",
        state: "answered",
        chosenBy: "delegate",
        chosenVia: "delegate:thread-coordinator",
        at: local(13, 40),
      },
      {
        id: "d4",
        kind: "split",
        state: "answered",
        chosenBy: "delegate",
        chosenVia: "delegate:thread-other",
        at: local(12, 0),
      },
      {
        id: "d5",
        kind: "order",
        state: "superseded",
        chosenBy: "person",
        chosenVia: null,
        at: local(9, 0),
      },
    ],
    silenceConfirmed: null,
  };
  const rich = thread("thread-rich", "Recall installer", {
    waitingOn: fact({ kind: "person", label: "Approve the base", since: local(9, 12) }),
    provider: fact({ providerKind: "codex", model: "gpt-5.5" }),
    spend: fact({
      usd: 64,
      ceilingUsd: 230,
      ceilingSource: "status-tool",
      driverUsd: 50,
      helpersUsd: 14,
      unpricedTurns: 0,
    }),
    progress: fact([{ kind: "fixes", done: 3, total: 5 }]),
    helpers: fact({ claude: 1, codex: 2 }),
    run: fact(run, "dispatch-feed"),
    status: fact(
      { threadStatus: "running", update: "Fixing the flaky retry test", needs: "nothing" },
      "status-tool",
    ),
    nextExpected: fact({ label: "Installed", dueAt: local(16, 0), basis: "reported" }),
    lastHeardAt: local(13, 2),
  });

  it("shows project, why yours, driver, spend, progress, helpers, decisions, status, last heard and next expected", async () => {
    await using screen = await renderTab(live(snapshot([rich])));

    await expand("Recall installer");

    expect(detailLabels(screen, "thread-rich")).toEqual([
      "Project",
      "Why yours",
      "Driver",
      "Spend",
      "Progress",
      "Helpers running",
      "Decisions",
      "Status",
      "Last heard",
      "Next expected",
    ]);
    expect(detail(screen, "thread-rich", "Project")?.textContent).toBe("reviewdesk");
    expect(detail(screen, "thread-rich", "Why yours")?.textContent).toBe("Approve the base");
    expect(detail(screen, "thread-rich", "Driver")).toMatchTextContent("gpt-5.5");
    expect(detail(screen, "thread-rich", "Spend")?.textContent).toBe("$64 of $230");
    expect(detail(screen, "thread-rich", "Status")?.textContent).toBe(
      "Fixing the flaky retry test",
    );
    expect(detail(screen, "thread-rich", "Last heard")?.textContent).toBe("13:02");
    expect(detail(screen, "thread-rich", "Next expected")?.textContent).toBe(
      "Installed · by 16:00",
    );
  });

  it("shows the spend split between driver and helpers in the spend tooltip", async () => {
    await using screen = await renderTab(live(snapshot([rich])));
    await expand("Recall installer");

    await focusLikeKeyboard(
      detail(screen, "thread-rich", "Spend")?.querySelector<HTMLElement>("[data-spend]"),
    );

    await expect.element(page.getByText("Driver $50 · helpers $14")).toBeVisible();
  });

  it("shows spend without a ceiling as its amount alone", async () => {
    await using screen = await renderTab(live(snapshot([thread("thread-a", "Plain spend")])));
    await expand("Plain spend");

    expect(detail(screen, "thread-a", "Spend")?.textContent).toBe("$10");
  });

  it("shows progress of five or fewer as pips with 3 of 5", async () => {
    await using screen = await renderTab(live(snapshot([rich])));
    await expand("Recall installer");

    const progress = detail(screen, "thread-rich", "Progress");
    expect(progress?.textContent).toBe("3 of 5 fixes");
    expect(
      Array.from(
        progress?.querySelectorAll<HTMLElement>("[data-pip]") ?? [],
        (pip) => pip.dataset.pip,
      ),
    ).toEqual(["on", "on", "on", "off", "off"]);
    expect(progress?.querySelectorAll("[data-cell]")).toHaveLength(0);
  });

  it.each([
    [8, "pip"],
    [9, "cell"],
  ] as const)("draws a total of %i as %s marks", async (total, mark) => {
    await using screen = await renderTab(
      live(
        snapshot([
          thread("thread-a", "Worker pool", {
            progress: fact([{ kind: "workers", done: 2, total }]),
          }),
        ]),
      ),
    );
    await expand("Worker pool");

    const progress = detail(screen, "thread-a", "Progress");
    expect(progress?.textContent).toBe(`2 of ${total} workers`);
    expect(progress?.querySelectorAll(`[data-${mark}]`)).toHaveLength(total);
    expect(progress?.querySelectorAll(`[data-${mark}="on"]`)).toHaveLength(2);
  });

  it("shows one monogram per helper with the counts by provider", async () => {
    await using screen = await renderTab(live(snapshot([rich])));
    await expand("Recall installer");

    const helpers = detail(screen, "thread-rich", "Helpers running");
    expect(
      Array.from(
        helpers?.querySelectorAll<HTMLElement>("[data-monogram]") ?? [],
        (monogram) => monogram.dataset.monogram,
      ),
    ).toEqual(["X", "X", "C"]);
    expect(helpers).toMatchTextContent("2 Codex, 1 Claude");
  });

  it("shows the newest three resolved decisions with who chose each, then the rest as a count", async () => {
    await using screen = await renderTab(live(snapshot([rich])));
    await expand("Recall installer");

    const decisions = detail(screen, "thread-rich", "Decisions");
    expect(
      Array.from(decisions?.querySelectorAll<HTMLElement>("[data-decision]") ?? [], (chip) => [
        chip.dataset.decision,
        chip.dataset.chooser,
        chip.textContent,
      ]),
    ).toEqual([
      ["d3", "coordinator", "retry"],
      ["d4", "agent", "split"],
      ["d2", "default", "naming"],
    ]);
    expect(decisions).toMatchTextContent("+2");

    await focusLikeKeyboard(decisions?.querySelector<HTMLElement>('[data-decision="d3"]'));
    await expect.element(page.getByText("Answered by the coordinator at 13:40")).toBeVisible();
  });

  it.each([
    [
      "Driver",
      { provider: stale({ providerKind: "codex", model: "gpt-5.5" }, local(13, 2)) },
      "since 13:02",
    ],
    ["Helpers running", { helpers: stale({ claude: 1, codex: 2 }, local(13, 3)) }, "since 13:03"],
    [
      "Progress",
      { progress: stale([{ kind: "fixes" as const, done: 3, total: 5 }], local(13, 4)) },
      "since 13:04",
    ],
  ] as const)("shows %s past its budget as since a time", async (label, overrides, since) => {
    await using screen = await renderTab(
      live(snapshot([thread("thread-a", "Silent sources", overrides)])),
    );
    await expand("Silent sources");

    const value = detail(screen, "thread-a", label);
    expect(value?.querySelector("[data-unknown-since]")).toMatchTextContent(since);
    expect(value).not.toMatchTextContent(/gpt-5\.5|Codex|of 5/);
  });

  it("collapses again on Enter", async () => {
    await using screen = await renderTab(live(snapshot([rich])));
    const title = page.getByRole("button", { name: "Recall installer", exact: true });

    await title.click();
    expect(rowOf(screen, "thread-rich").querySelector("dl")).not.toBeNull();
    await expect.element(title).toHaveAttribute("aria-expanded", "true");

    await userEvent.keyboard("{Enter}");
    await expect.element(title).toHaveAttribute("aria-expanded", "false");
    expect(rowOf(screen, "thread-rich").querySelector("dl")).toBeNull();
  });
});

describe("Desk thread pull requests", () => {
  const pullRequest = (
    number: number,
    state: CoordinatorPullRequest["state"],
    checks: CoordinatorPullRequest["checks"] = "unknown",
  ): CoordinatorPullRequest => ({
    number,
    title: `Change ${number}`,
    repository: "biruk/reviewdesk",
    state,
    checks,
    url: `https://example.test/pull/${number}`,
  });

  it("draws a pull request whose url is not http or https as plain text, not a link", async () => {
    await using screen = await renderTab(
      live(
        snapshot([
          thread("thread-a", "Session store", {
            pullRequests: fact([
              { ...pullRequest(7, "open", "passing"), url: "javascript:alert(1)" },
              pullRequest(8, "open", "passing"),
            ]),
          }),
        ]),
      ),
    );

    const unsafe = screen.container.querySelector<HTMLElement>('[data-pull-request="7"]')!;
    expect(unsafe.tagName).toBe("SPAN");
    expect(unsafe.hasAttribute("href")).toBe(false);
    expect(unsafe.textContent).toContain("Change 7");
    const safe = screen.container.querySelector<HTMLElement>('[data-pull-request="8"]')!;
    expect(safe.tagName).toBe("A");
    expect(safe.getAttribute("href")).toBe("https://example.test/pull/8");
    expect(rowOf(screen, "thread-a").querySelector('a[href^="javascript"]')).toBeNull();
  });

  it.each([
    ["passing", "Checks passed"],
    ["failing", "Checks failed"],
    ["pending", "Checks pending"],
    ["unknown", "Checks unknown"],
  ] as const)("renders only the %s status with no waiting party", async (checks, label) => {
    await using screen = await renderTab(
      live(
        snapshot([
          thread("local", "Worker", { pullRequests: fact([pullRequest(7, "open", checks)]) }),
        ]),
      ),
    );
    const node = rowOf(screen, "local");
    expect(node.querySelector("[data-row-value]")?.textContent).toBe(label);
    expect(node.querySelector("[data-stage-track]")?.getAttribute("aria-label")).toBe(
      "Building, stage 2 of 6",
    );
  });
  it("shows a single dated wait ahead of checks and truncates every open PR title", async () => {
    const title = "Very long title ".repeat(10);
    await using screen = await renderTab(
      live(
        snapshot([
          thread("local", "Worker", {
            waitingOn: fact({ kind: "person", label: "Rishi", since: local(4, 48) }),
            pullRequests: fact([
              { ...pullRequest(7, "open", "failing"), title },
              pullRequest(8, "open"),
              pullRequest(9, "closed"),
            ]),
          }),
        ]),
      ),
    );
    const rows = Array.from(screen.container.querySelectorAll("[data-thread-row]"));
    expect(rows.map((row) => row.querySelector("[data-row-value]")?.textContent)).toEqual([
      "waits on Rishi · 9h",
      "waits on Rishi · 9h",
    ]);
    expect(rows.map((row) => row.querySelector("[data-pull-request]")?.textContent)).toEqual([
      "#7" + title,
      "#8Change 8",
    ]);
    expect(getComputedStyle(screen.getByText(title.trim()).element()).textOverflow).toBe(
      "ellipsis",
    );
    expect(screen.container.textContent).not.toContain("failed");
  });
  it("shows the remote stage with a live wait or the last report time after expiry", async () => {
    const peer = {
      environmentId: EnvironmentId.make("laptop"),
      environmentLabel: "Laptop",
      question: null,
      spendUsd: null,
    };
    await using screen = await renderTab(
      live(
        snapshot([], {
          remoteThreads: [
            {
              ...peer,
              threadId: ThreadId.make("peer"),
              title: "Remote",
              stage: "in-review",
              waitingOn: "Rishi",
              reportedAt: local(13, 30),
              pullRequests: [
                {
                  ...pullRequest(403, "open"),
                  url: "https://gitlab.example.test/group/repo/-/merge_requests/403",
                },
              ],
            },
            {
              ...peer,
              threadId: ThreadId.make("held"),
              title: "Waiting for review",
              stage: "blocked",
              waitingOn: null,
              reportedAt: local(13, 18),
              pullRequests: [],
            },
          ],
        }),
      ),
    );
    const node = rowOf(screen, "peer");
    expect(node.querySelector("[data-pull-request]")?.textContent).toBe("!403Change 403");
    expect(node.querySelector("[data-row-value]")?.textContent).toBe("waits on Rishi");
    expect(node.textContent).toContain("Laptop");
    expect(node.querySelector("[data-stage-track]")?.getAttribute("aria-label")).toMatch(
      /^In review,/,
    );
    await screen.getByRole("button", { name: /Parked/ }).click();
    const held = rowOf(screen, "held");
    expect(held.querySelector("[data-stage-label]")?.textContent).toBe("Blocked");
    await expect.element(page.elementLocator(held).getByText("since 13:18")).toBeVisible();
  });
  it("hides an expired wait instead of falling through to passing checks", async () => {
    await using screen = await renderTab(
      live(
        snapshot([
          thread("local", "Worker", {
            waitingOn: stale({ kind: "person", label: "Rishi", since: local(4, 48) }, local(13, 2)),
            pullRequests: fact([pullRequest(7, "open", "passing")]),
          }),
        ]),
      ),
    );
    expect(rowOf(screen, "local").querySelector("[data-row-value]")?.textContent).toBe(
      "since 13:02",
    );
  });
  it("shows unknown for the stage, PR and expanded driver during a disconnect", async () => {
    await using screen = await renderTab(
      lost(
        snapshot([
          thread("local", "Worker", {
            pullRequests: fact([pullRequest(7, "open", "passing")]),
            provider: fact(
              { providerKind: "codex", model: "gpt-5.5" },
              "rucode-events",
              local(13, 32),
            ),
            stageClaim: {
              stage: "done",
              by: "status-tool",
              at: local(13, 40),
              missing: "done-needs-evidence",
            },
          }),
        ]),
      ),
    );
    expect(
      rowOf(screen, "local").querySelector("[data-stage-track]")?.getAttribute("data-stage-track"),
    ).toBe("unknown");
    expect(rowOf(screen, "local").textContent).not.toMatch(/Change 7|passed|Building/);
    expect(rowOf(screen, "local").textContent).toContain("since 13:47");
    expect(rowOf(screen, "local").querySelector("[data-stage-claim]")).toBeNull();
    await expand("Worker");
    expect(detail(screen, "local", "Driver")?.textContent).toBe("since 13:32");
    expect(screen.container).not.toMatchTextContent("gpt-5.5");
  });
});
describe("Desk thread actions", () => {
  it("asks about a thread by adding it to the coordinator thread's composer draft", async () => {
    const addThreadContexts = vi
      .spyOn(useComposerDraftStore.getState(), "addThreadContexts")
      .mockImplementation(() => {});
    using _restore = { [Symbol.dispose]: () => addThreadContexts.mockRestore() };
    await using _screen = await renderTab(live(snapshot([thread("thread-a", "Duet front door")])));

    await page.getByRole("button", { name: "Duet front door", exact: true }).hover();
    await page.getByRole("button", { name: "Ask about Duet front door" }).click();

    expect(addThreadContexts).toHaveBeenCalledTimes(1);
    expect(addThreadContexts).toHaveBeenCalledWith(
      scopeThreadRef(ENV, COORDINATOR),
      [threadContextRecord(scopeThreadRef(ENV, ThreadId.make("thread-a")), "Duet front door")],
      { insertAtCaret: false },
    );
  });

  it("offers no ask button when the snapshot names no coordinator thread", async () => {
    await using screen = await renderTab(
      live(snapshot([thread("thread-a", "Duet front door")], { coordinatorThreadId: null })),
    );

    await page.getByRole("button", { name: "Duet front door", exact: true }).hover();
    await expect.element(page.getByRole("button", { name: "Open Duet front door" })).toBeVisible();
    expect(screen.container.querySelector('[aria-label="Ask about Duet front door"]')).toBeNull();
  });

  it("opens the thread", async () => {
    await using screen = await renderTab(live(snapshot([thread("thread-a", "Duet front door")])));

    await page.getByRole("button", { name: "Duet front door", exact: true }).hover();
    await page.getByRole("button", { name: "Open Duet front door" }).click();

    await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(`/${ENV}/thread-a`));
  });
});
describe("Desk thread stop coordinating", () => {
  const personLinked = (generatedAt = local(13, 47)) =>
    snapshot(
      [
        thread("thread-a", "Duet front door", {
          link: {
            threadId: ThreadId.make("thread-a"),
            overseerThreadId: COORDINATOR,
            reason: "marked-by-person",
            createdAt: local(9, 0),
            createdBy: "person",
            releasedAt: null,
          },
        }),
      ],
      { generatedAt },
    );

  it("disables Stop coordinating for a read-only client and says why", async () => {
    const release = vi.fn(() => Promise.resolve(AsyncResult.success({})));
    state.feed = live(personLinked());
    state.release = release;
    await using _screen = await render(
      <CoordinatorReadOnlyProvider value>
        <Threads />
      </CoordinatorReadOnlyProvider>,
    );
    await expand("Duet front door");

    const stop = page.getByRole("button", { name: "Stop coordinating" });
    await expect.element(stop).toBeDisabled();
    await userEvent.hover(stop.element().parentElement!);
    await expect.element(page.getByText("Read-only access")).toBeVisible();
    expect(release).not.toHaveBeenCalled();
  });

  it.each(["auto", "coordinator"] as const)(
    "offers no Stop coordinating for a link created by %s",
    async (createdBy) => {
      await using _screen = await renderTab(
        live(
          snapshot([
            thread("thread-a", "Duet front door", {
              link: {
                threadId: ThreadId.make("thread-a"),
                overseerThreadId: COORDINATOR,
                reason: "dispatch-driver",
                createdAt: local(9, 0),
                createdBy,
                releasedAt: null,
              },
            }),
          ]),
        ),
      );
      await expand("Duet front door");

      await expect
        .element(page.getByRole("button", { name: "Stop coordinating" }))
        .not.toBeInTheDocument();
    },
  );

  it("keeps thread details reachable while shipping", async () => {
    const data = personLinked();
    await using screen = await renderTab(
      live({
        ...data,
        threads: [
          {
            ...data.threads[0]!,
            pullRequests: fact([
              {
                number: 3,
                title: "Fix",
                repository: "rucode",
                state: "open",
                checks: "pending",
                url: "https://example.test/pull/3",
              },
            ]),
          },
        ],
      }),
    );
    await screen.getByRole("link", { name: /Fix/ }).hover();
    await screen.getByRole("button", { name: "Details for Duet front door" }).click();
    await expect.element(screen.getByRole("button", { name: "Stop coordinating" })).toBeEnabled();
  });

  it("releases the thread on Stop coordinating", async () => {
    await using screen = await renderTab(live(personLinked()));
    await expand("Duet front door");

    await page.getByRole("button", { name: "Stop coordinating" }).click();

    await vi.waitFor(() => expect(state.release).toHaveBeenCalledTimes(1));
    expect(state.release).toHaveBeenCalledWith({
      environmentId: ENV,
      input: { threadId: ThreadId.make("thread-a") },
    });
    expect(screen.container.querySelector("[data-release-status]")).toBeNull();
  });

  it("keeps the row and shows the server detail when the release fails", async () => {
    const release = vi.fn(() =>
      Promise.resolve(
        AsyncResult.failure(
          Cause.fail(new CoordinatorError({ reason: "store_failed", detail: "disk is full" })),
        ),
      ),
    );
    await using screen = await renderTab(live(personLinked()), release);
    await expand("Duet front door");

    await page.getByRole("button", { name: "Stop coordinating" }).click();

    await expect.element(page.getByRole("alert")).toMatchTextContent(/disk is full/);
    expect(
      rowOf(screen, "thread-a").querySelector('[data-release-status="failed"]'),
    ).not.toBeNull();
  });

  const overdue = async (screen: Screen) => {
    const stop = page.getByRole("button", { name: "Stop coordinating" }).element() as HTMLElement;
    using _timers = fakeTimers();
    await act(() => stop.click());
    await act(() => vi.advanceTimersByTime(RELEASE_UNCONFIRMED_AFTER_MS - 1));
    expect(screen.container.querySelector("[data-release-status]")).toBeNull();
    await act(() => vi.advanceTimersByTime(1));
  };

  it("shows Not confirmed with Retry once the reply is overdue, and Retry releases again", async () => {
    await using screen = await renderTab(
      live(personLinked()),
      vi.fn(() => new Promise(() => {})),
    );
    await expand("Duet front door");

    await overdue(screen);

    await expect.element(page.getByText("Not confirmed")).toBeVisible();
    await page.getByRole("button", { name: "Retry" }).click();
    expect(state.release).toHaveBeenCalledTimes(2);
    expect(state.release).toHaveBeenLastCalledWith({
      environmentId: ENV,
      input: { threadId: ThreadId.make("thread-a") },
    });
    expect(screen.container.querySelector("[data-release-status]")).toBeNull();
  });

  it("keeps Not confirmed until the next snapshot settles it", async () => {
    await using screen = await renderTab(
      live(personLinked()),
      vi.fn(() => new Promise(() => {})),
    );
    await expand("Duet front door");
    await overdue(screen);
    await expect.element(page.getByText("Not confirmed")).toBeVisible();

    await screen.rerender(<Threads />);
    await expect.element(page.getByText("Not confirmed")).toBeVisible();

    state.feed = live(personLinked(local(13, 48)));
    await screen.rerender(<Threads />);

    expect(screen.container.querySelector("[data-release-status]")).toBeNull();
    expect(rowOf(screen, "thread-a")).not.toBeNull();
  });
});

it("keeps the silent wait's observation time after the server drops its value", async () => {
  await using screen = await renderTab(
    live(
      snapshot(
        [
          thread("local", "Worker", {
            waitingOn: fact(null, "status-tool", local(13, 2)),
            pullRequests: fact([
              {
                title: "Checks",
                number: 1,
                url: "https://example.test/pull/1",
                state: "open",
                repository: "example",
                checks: "passing",
              },
            ]),
          }),
        ],
        {
          sources: [
            { source: "status-tool", state: "silent", lastHeardAt: null, budgetSeconds: 60 },
          ],
        },
      ),
    ),
  );
  expect(rowOf(screen, "local").querySelector("[data-row-value]")?.textContent).toBe("since 13:02");
});
