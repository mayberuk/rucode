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
import { CoordinatorThreadsTab } from "./CoordinatorThreadsTab";
import type { CoordinatorFeed } from "./coordinatorView.logic";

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
  return render(<CoordinatorThreadsTab environmentId={ENV} />);
};

const rowOf = (screen: Screen, id: string) => {
  const row = screen.container.querySelector<HTMLElement>(`[data-thread-row="${id}"]`);
  if (row === null) throw new Error(`no row ${id}`);
  return row;
};
const valueOf = (screen: Screen, id: string) =>
  rowOf(screen, id).querySelector<HTMLElement>("[data-row-value]");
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

describe("CoordinatorThreadsTab grouping", () => {
  const records = [
    thread("thread-done", "Tests cleanup", {
      group: "done",
      stage: fact({ stage: "done", step: null, stageSource: "dispatch" }),
    }),
    thread("thread-slack", "Slack sync", {
      group: "paused",
      hold: { until: local(19, 30), reason: "Waits for the window", setBy: "person" },
    }),
    thread("thread-on-track", "Dispatch wave 2", { group: "on-track" }),
    thread("thread-paused-early", "Recall measurement", {
      group: "paused",
      hold: { until: local(18, 0), reason: "Claude limit resets", setBy: "coordinator" },
    }),
    thread("thread-watching", "Gateway review", { group: "watching" }),
    thread("thread-needs", "Duet front door", { group: "needs-you" }),
  ];

  it("lists groups as Needs you, Watching, On track, Paused, Done with their counts", async () => {
    await using screen = await renderTab(live(snapshot(records)));

    const groups = Array.from(
      screen.container.querySelectorAll<HTMLElement>("[data-thread-group]"),
      (group) => group.dataset.threadGroup,
    );
    expect(groups).toEqual(["needs-you", "watching", "on-track", "paused", "done"]);
    const headings = Array.from(
      screen.container.querySelectorAll<HTMLElement>(
        "[data-thread-group] > h3, [data-thread-group] > button",
      ),
      (heading) => heading.textContent,
    );
    expect(headings).toEqual([
      "Needs you1",
      "Watching1",
      "On track1",
      "Paused2until 18:00",
      "Done1",
    ]);
  });

  it("marks only the Needs you group with an attention dot", async () => {
    await using screen = await renderTab(live(snapshot(records)));

    const dots = Array.from(
      screen.container.querySelectorAll("[data-attention-dot]"),
      (dot) => dot.closest<HTMLElement>("[data-thread-group]")?.dataset.threadGroup,
    );
    expect(dots).toEqual(["needs-you"]);
  });

  it("keeps Paused and Done collapsed until their header is opened", async () => {
    await using screen = await renderTab(live(snapshot(records)));

    const shown = () =>
      Array.from(
        screen.container.querySelectorAll<HTMLElement>("[data-thread-row]"),
        (row) => row.dataset.threadRow,
      );
    expect(shown()).toEqual(["thread-needs", "thread-watching", "thread-on-track"]);

    await page.getByRole("button", { name: /^Paused/ }).click();
    await expect.element(page.getByText("Slack sync")).toBeVisible();
    expect(shown()).toEqual([
      "thread-needs",
      "thread-watching",
      "thread-on-track",
      "thread-slack",
      "thread-paused-early",
    ]);

    await page.getByRole("button", { name: /^Done/ }).click();
    await expect.element(page.getByText("Tests cleanup")).toBeVisible();
  });

  it("gives every row its title, a stage track and a stage label", async () => {
    await using screen = await renderTab(live(snapshot(records.slice(2, 3))));

    const row = rowOf(screen, "thread-on-track");
    await expect
      .element(page.getByRole("button", { name: "Dispatch wave 2", exact: true }))
      .toBeVisible();
    expect(row.querySelectorAll("[data-stage-track]")).toHaveLength(1);
    expect(row.querySelector("[data-stage-label]")).toMatchTextContent("Building");
  });
});

describe("CoordinatorThreadsTab row value", () => {
  const spend = {
    usd: 221,
    ceilingUsd: 250,
    ceilingSource: "coordinator",
    driverUsd: 200,
    helpersUsd: 21,
    unpricedTurns: 0,
  } as const;
  const openPullRequest: CoordinatorPullRequest = {
    number: 218,
    title: "Dec 9 audit fixes",
    repository: "biruk/reviewdesk",
    state: "open",
    checks: "passing",
    url: "https://example.test/pull/218",
  };

  it.each([
    {
      kind: "spend",
      overrides: { spend: fact(spend) },
      text: "$221 / $250",
      tooltip: "Spend 88% of the $250 ceiling",
      warning: true,
    },
    {
      kind: "waiting-on-you",
      overrides: {
        waitingOn: fact({ kind: "person", label: "Approve the base", since: local(9, 12) }),
      },
      text: "4h 36m",
      tooltip: "Waiting on you since 09:12",
      warning: true,
    },
    {
      kind: "no-word",
      overrides: { health: "stale", lastHeardAt: local(13, 2) },
      text: "46m",
      tooltip: "Last heard 13:02 · dispatch not answering",
      warning: true,
    },
    {
      kind: "until",
      overrides: { hold: { until: local(18, 0), reason: "Claude limit resets", setBy: "person" } },
      text: "until 18:00",
      tooltip: "Claude limit resets",
      warning: false,
    },
    {
      kind: "due",
      overrides: {
        nextExpected: fact({ label: "Test run due", dueAt: local(14, 20), basis: "measured" }),
      },
      text: "by 14:20",
      tooltip: "Test run due",
      warning: false,
    },
    {
      kind: "estimated due",
      overrides: {
        nextExpected: fact({
          label: "Done about then",
          dueAt: local(14, 45),
          basis: "coordinator",
        }),
      },
      text: "~14:45",
      tooltip: "Done about then",
      warning: false,
    },
    {
      kind: "checks-green",
      overrides: { pullRequests: fact([openPullRequest]) },
      text: "checks green",
      tooltip: "Pull request #218 has every check passing",
      warning: false,
    },
  ] satisfies ReadonlyArray<{
    kind: string;
    overrides: Partial<CoordinatorThreadRecord>;
    text: string;
    tooltip: string;
    warning: boolean;
  }>)("shows the $kind value as $text", async ({ overrides, text, tooltip, warning }) => {
    await using screen = await renderTab(
      live(snapshot([thread("thread-a", "Review Desk first-day", overrides)])),
    );

    const value = valueOf(screen, "thread-a");
    expect(value?.textContent).toBe(text);
    if (warning) expect(value).toHaveClass("text-warning-foreground");
    else expect(value).not.toHaveClass("text-warning-foreground");

    await page.getByRole("button", { name: "Review Desk first-day", exact: true }).hover();
    await expect.element(page.getByText(tooltip, { exact: true })).toBeVisible();
  });

  it("shows no value when nothing applies", async () => {
    await using screen = await renderTab(live(snapshot([thread("thread-a", "Quiet thread")])));

    expect(valueOf(screen, "thread-a")?.textContent).toBe("");
  });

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
    expect(valueOf(screen, "thread-stale")?.querySelector(".lucide-signal-zero")).not.toBeNull();
    expect(valueOf(screen, "thread-stale")?.textContent).toBe("46m");

    expect(rowOf(screen, "thread-fresh")).not.toHaveAttribute("data-stale");
    expect(
      page.getByRole("button", { name: "Dispatch wave 2", exact: true }).element(),
    ).toHaveClass("text-foreground/80");
  });
});

describe("CoordinatorThreadsTab stage", () => {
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
          "Reported done at 13:40 by the thread's status; no merged part or pull request yet",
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

describe("CoordinatorThreadsTab expanded row", () => {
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
      "Helpers",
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

    const helpers = detail(screen, "thread-rich", "Helpers");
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
    ["Helpers", { helpers: stale({ claude: 1, codex: 2 }, local(13, 3)) }, "since 13:03"],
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

describe("CoordinatorThreadsTab pull requests", () => {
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

    const unsafe = rowOf(screen, "thread-a").querySelector<HTMLElement>('[data-pull-request="7"]')!;
    expect(unsafe.tagName).toBe("SPAN");
    expect(unsafe.hasAttribute("href")).toBe(false);
    expect(unsafe.textContent).toContain("Change 7");
    const safe = rowOf(screen, "thread-a").querySelector<HTMLElement>('[data-pull-request="8"]')!;
    expect(safe.tagName).toBe("A");
    expect(safe.getAttribute("href")).toBe("https://example.test/pull/8");
    expect(rowOf(screen, "thread-a").querySelector('a[href^="javascript"]')).toBeNull();
  });

  it("shows each pull request as a linked chip, with checks only on the open one", async () => {
    await using screen = await renderTab(
      live(
        snapshot([
          thread("thread-a", "Session store", {
            pullRequests: fact([
              pullRequest(212, "open", "passing"),
              pullRequest(200, "merged", "passing"),
              pullRequest(199, "closed", "failing"),
            ]),
          }),
        ]),
      ),
    );

    const chips = Array.from(
      rowOf(screen, "thread-a").querySelectorAll<HTMLAnchorElement>("[data-pull-request]"),
      (chip) => ({
        number: chip.dataset.pullRequest,
        state: chip.dataset.state,
        href: chip.getAttribute("href"),
        text: chip.textContent,
        checks: chip.querySelector("[role=img]")?.getAttribute("aria-label") ?? null,
        muted: chip.classList.contains("text-muted-foreground"),
      }),
    );
    expect(chips).toEqual([
      {
        number: "212",
        state: "open",
        href: "https://example.test/pull/212",
        text: "#212Change 212",
        checks: "Checks passing",
        muted: false,
      },
      {
        number: "200",
        state: "merged",
        href: "https://example.test/pull/200",
        text: "#200Change 200",
        checks: null,
        muted: true,
      },
      {
        number: "199",
        state: "closed",
        href: "https://example.test/pull/199",
        text: "#199Change 199",
        checks: null,
        muted: true,
      },
    ]);
  });

  it.each([
    ["failing", "Checks failing"],
    ["pending", "Checks running"],
    ["unknown", "Checks unknown"],
  ] as const)("marks open checks %s as %s", async (checks, label) => {
    await using screen = await renderTab(
      live(
        snapshot([
          thread("thread-a", "Session store", {
            pullRequests: fact([pullRequest(212, "open", checks)]),
          }),
        ]),
      ),
    );

    expect(
      rowOf(screen, "thread-a").querySelector("[data-pull-request] [role=img]"),
    ).toHaveAttribute("aria-label", label);
  });

  it("shows one since chip in place of the list when the pull request fact is unknown", async () => {
    await using screen = await renderTab(
      live(
        snapshot([
          thread("thread-a", "Session store", {
            pullRequests: stale([pullRequest(212, "open", "passing")], local(13, 2)),
          }),
        ]),
      ),
    );

    const row = rowOf(screen, "thread-a");
    expect(row.querySelectorAll("[data-pull-requests=unknown] [data-unknown-since]")).toHaveLength(
      1,
    );
    expect(row.querySelector("[data-pull-requests=unknown]")).toMatchTextContent("since 13:02");
    expect(row.querySelectorAll("[data-pull-request]")).toHaveLength(0);
  });
});

describe("CoordinatorThreadsTab states", () => {
  it("shows six skeleton rows and no host line while loading, then settles to the rows", async () => {
    await using screen = await renderTab({ kind: "loading" });

    expect(screen.container.querySelectorAll("[data-skeleton-row]")).toHaveLength(6);
    expect(screen.container.querySelector("[data-coordinator-host-line]")).toBeNull();

    state.feed = live(snapshot([thread("thread-a", "Dispatch wave 2")]));
    await screen.rerender(<CoordinatorThreadsTab environmentId={ENV} />);

    expect(screen.container.querySelectorAll("[data-skeleton-row]")).toHaveLength(0);
    await expect
      .element(page.getByRole("button", { name: "Dispatch wave 2", exact: true }))
      .toBeVisible();
    expect(screen.container.querySelector("[data-coordinator-host-line]")).not.toBeNull();
  });

  it("settles from loading to the empty state when the first snapshot has no threads", async () => {
    await using screen = await renderTab({ kind: "loading" });

    state.feed = live(snapshot([]));
    await screen.rerender(<CoordinatorThreadsTab environmentId={ENV} />);

    expect(screen.container.querySelectorAll("[data-skeleton-row]")).toHaveLength(0);
    await expect.element(page.getByText("Nothing to oversee yet")).toBeVisible();
  });

  it("shows the empty state and no calm line when there are no overseen threads", async () => {
    await using screen = await renderTab(live(snapshot([])));

    await expect.element(page.getByText("Nothing to oversee yet")).toBeVisible();
    expect(screen.container.querySelector("[data-calm-line]")).toBeNull();
    expect(screen.container.querySelectorAll("[data-thread-row]")).toHaveLength(0);
  });

  it("shows the calm line with the on-track count when nothing needs you or is watched", async () => {
    await using screen = await renderTab(
      live(
        snapshot([
          thread("thread-a", "Dispatch wave 2"),
          thread("thread-b", "Recall installer"),
          thread("thread-c", "Slack sync", { group: "paused" }),
        ]),
      ),
    );

    expect(screen.container.querySelector("[data-calm-line]")).toMatchTextContent(
      "Nothing needs you· 2 on track",
    );
  });

  it.each(["needs-you", "watching"] as const)(
    "shows no calm line while a thread is in %s",
    async (group) => {
      await using screen = await renderTab(
        live(
          snapshot([
            thread("thread-a", "Dispatch wave 2"),
            thread("thread-b", "Gateway", { group }),
          ]),
        ),
      );

      expect(screen.container.querySelector("[data-calm-line]")).toBeNull();
    },
  );

  it("keeps rows on a lost feed but turns every stage hollow and every value unknown", async () => {
    await using screen = await renderTab(
      lost(
        snapshot([
          thread("thread-a", "Dispatch wave 2", {
            stage: fact(
              { stage: "building", step: null, stageSource: "dispatch" },
              "dispatch-feed",
              local(13, 30),
            ),
            lastHeardAt: local(13, 20),
          }),
          thread("thread-b", "Recall installer", {
            stage: fact(
              { stage: "testing", step: null, stageSource: "dispatch" },
              "dispatch-feed",
              local(13, 31),
            ),
            provider: fact(
              { providerKind: "codex", model: "gpt-5.5" },
              "rucode-events",
              local(13, 32),
            ),
            lastHeardAt: local(13, 20),
          }),
        ]),
      ),
    );

    expect(
      Array.from(
        screen.container.querySelectorAll<HTMLElement>("[data-stage-track]"),
        (track) => track.dataset.stageTrack,
      ),
    ).toEqual(["unknown", "unknown"]);
    expect(
      Array.from(
        screen.container.querySelectorAll<HTMLElement>("[data-fill]"),
        (s) => s.dataset.fill,
      ),
    ).toEqual(Array.from({ length: 12 }, () => "hollow"));
    expect(rowOf(screen, "thread-a")).toMatchTextContent("since 13:30");
    expect(rowOf(screen, "thread-b")).toMatchTextContent("since 13:31");
    expect(screen.container).not.toMatchTextContent(/Building|Testing/);
    expect(valueOf(screen, "thread-a")?.textContent).toBe("28m");

    await expand("Recall installer");
    expect(detail(screen, "thread-b", "Driver")?.textContent).toBe("since 13:32");
    expect(screen.container).not.toMatchTextContent("gpt-5.5");
  });
});

describe("CoordinatorThreadsTab actions", () => {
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

  it("hides the row value while the row is hovered", async () => {
    await using screen = await renderTab(
      live(
        snapshot([
          thread("thread-a", "Duet front door", {
            hold: { until: local(18, 0), reason: "Window resets", setBy: "person" },
          }),
        ]),
      ),
    );

    await expect.element(valueOf(screen, "thread-a")!).toBeVisible();
    await page.getByRole("button", { name: "Duet front door", exact: true }).hover();
    await expect.element(valueOf(screen, "thread-a")!).not.toBeVisible();
  });
});

describe("CoordinatorThreadsTab stop coordinating", () => {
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
        <CoordinatorThreadsTab environmentId={ENV} />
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

    await screen.rerender(<CoordinatorThreadsTab environmentId={ENV} />);
    await expect.element(page.getByText("Not confirmed")).toBeVisible();

    state.feed = live(personLinked(local(13, 48)));
    await screen.rerender(<CoordinatorThreadsTab environmentId={ENV} />);

    expect(screen.container.querySelector("[data-release-status]")).toBeNull();
    expect(rowOf(screen, "thread-a")).not.toBeNull();
  });
});
