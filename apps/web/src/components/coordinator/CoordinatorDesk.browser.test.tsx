import {
  AuthOrchestrationOperateScope,
  CoordinatorCallId,
  EnvironmentId,
  ThreadId,
  type CoordinatorCall,
  type CoordinatorSnapshot,
  type CoordinatorThreadRecord,
  type CoordinatorPullRequest,
  type DispatchRunView,
  type Fact,
  type RemoteThread,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import "~/index.css";
import { AsyncResult } from "effect/reactivity";
import { render } from "../../../test/render";
import { decideCoordinatorCall } from "../../rpc/coordinator";
import { CoordinatorDesk } from "./CoordinatorDesk";
import { CoordinatorPanel } from "./CoordinatorPanel";

const now = new Date(2026, 11, 14, 13, 48);
const at = now.toISOString();
const midnight = new Date(2026, 11, 14).getTime();
const COORDINATOR = ThreadId.make("coordinator");
const fact = <A,>(value: A, observedAt = at): Fact<A> => ({
  value,
  observedAt,
  source: "rucode-events",
  budgetSeconds: null,
});
const noFact: Fact<never> = {
  value: null,
  source: "rucode-events",
  observedAt: at,
  budgetSeconds: 60,
};

const snapshot = (over: Partial<CoordinatorSnapshot> = {}): CoordinatorSnapshot => ({
  generatedAt: at,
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
  cacheWindow: noFact,
  nextBatchAt: null,
  pendingBatch: 0,
  watches: [],
  grant: [],
  standingOrders: [],
  host: noFact,
  spend: noFact,
  modelMix: noFact,
  flags: { open: 0, latest: [] },
  lastWake: null,
  delegate: noFact,
  ...over,
});

const call = (suffix: string, over: Partial<CoordinatorCall> = {}): CoordinatorCall => ({
  id: CoordinatorCallId.make(`call_${suffix}`),
  createdAt: at,
  threadId: null,
  class: "direction",
  status: "waits-for-you",
  question: `Question ${suffix}?`,
  options: [
    { key: "shared-db", label: "Shared DB" },
    { key: "docker", label: "Docker" },
  ],
  recommended: "shared-db",
  chosen: null,
  why: [
    { text: "Reason one", source: { kind: "repo", ref: "src/db.ts", label: "db.ts" } },
    { text: "Reason two", source: { kind: "memory", ref: "mem-1", label: "Test infra note" } },
  ],
  rejected: [{ option: "docker", text: "Slower to start" }],
  reverse: {
    reversible: true,
    how: "Flip the env var",
    cost: "Re-run 14 jobs",
    undoEstimate: "5 min",
  },
  evidence: [],
  evidenceNote: "none",
  grantEntryId: null,
  outsideGrant: false,
  comparison: null,
  actedAt: null,
  reviewedAt: null,
  previousStatus: null,
  askWhy: [],
  dispatchDecision: null,
  helperThreadId: null,
  ...over,
});

const pullRequest = (over: Partial<CoordinatorPullRequest>): CoordinatorPullRequest => ({
  number: 231,
  title: "Foundation",
  repository: "rucode",
  state: "open",
  checks: "passing",
  url: "https://example.test/pull/231",
  ...over,
});

const record = (over: Partial<CoordinatorThreadRecord> = {}): CoordinatorThreadRecord => ({
  threadId: ThreadId.make("local"),
  projectId: "project-1" as CoordinatorThreadRecord["projectId"],
  title: "Worker",
  link: {
    threadId: ThreadId.make("local"),
    overseerThreadId: COORDINATOR,
    reason: "launched-by-coordinator",
    createdAt: at,
    createdBy: "auto",
    releasedAt: null,
  },
  provider: noFact,
  helpers: noFact,
  status: fact({ threadStatus: "running", update: null, needs: "nothing" as const }),
  stage: fact({ stage: "building" as const, step: null, stageSource: "dispatch" as const }),
  health: "ok",
  group: "on-track",
  waitingOn: noFact,
  nextExpected: noFact,
  spend: noFact,
  run: noFact,
  progress: fact([]),
  pullRequests: fact([]),
  stageClaim: null,
  hold: null,
  lastHeardAt: at,
  ...over,
});

const remote: RemoteThread = {
  environmentId: EnvironmentId.make("peer"),
  environmentLabel: "Work",
  threadId: ThreadId.make("local"),
  title: "Remote job",
  stage: "planning",
  waitingOn: null,
  question: null,
  pullRequests: [],
  spendUsd: null,
  reportedAt: at,
};
const runView: DispatchRunView = {
  run: "run-1",
  part: "part-1",
  initiative: null,
  wave: 1,
  dir: "/runs/run-1",
  role: "wave-run",
  state: "open",
  phases: { total: 2, passed: 1, failed: 0 },
  lastRowAt: at,
  everySeconds: 60,
  outcome: null,
  gate: null,
  openDecisions: [],
  resolvedDecisions: [],
  silenceConfirmed: null,
};
const env = EnvironmentId.make("desk");
const rpc = vi.hoisted(() => ({ decide: vi.fn(), feed: vi.fn() }));
vi.mock("./useCoordinator", () => ({
  useCoordinatorFeed: (id: string) => rpc.feed(id),
  useCoordinatorNow: (id: string) => {
    expect(id).toBe("desk");
    return new Date(2026, 11, 14, 13, 48);
  },
}));
vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScopeDenied: (id: string, scope: string) => {
    expect([id, scope]).toEqual([env, AuthOrchestrationOperateScope]);
    return false;
  },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => async (value: unknown) => {
    expect(command).toBe(decideCoordinatorCall);
    return rpc.decide(value);
  },
}));
const profile = {
  name: "Personal",
  scope: { patterns: [], unmatched: true },
  model: "model",
  providerInstanceId: "instance",
  dailyBudgetUsd: 60,
  createdAt: at,
};
const spend = { day: "2026-12-14", usd: 38, dailyBudgetUsd: 45, calls: 4, unpricedTurns: 0 };
const desk = (over: Partial<CoordinatorSnapshot> = {}) => (
  <CoordinatorDesk
    environmentId={env}
    feed={{
      kind: "live",
      snapshot: snapshot({ profile, spend: fact(spend), ...over }),
      receivedAt: now,
    }}
  />
);
const headers = (node: HTMLElement) =>
  Array.from(node.querySelectorAll("h3"), (h) => h.textContent);
const calls = {
  ...snapshot().calls,
  open: [
    call("decision", { repeats: 3 }),
    call("review", { status: "to-review", chosen: "docker" }),
  ],
};

it("lists a supervised driver under Lineage, and shows no Lineage heading without one", async () => {
  const thread = record({ title: "Build scheduler", pullRequests: fact([pullRequest({})]) });
  await using screen = await render(desk({ threads: [{ ...thread, run: fact(runView) }] }));
  expect(headers(screen.container)).toEqual(["Lineage1"]);
  expect(screen.container.querySelectorAll("[data-thread-row]")).toHaveLength(1);
  expect(screen.container.querySelector('[data-pull-request="231"]')).not.toBeNull();
  expect(screen.container.textContent).not.toContain("Nothing to coordinate");
  await screen.rerender(desk({ threads: [thread] }));
  expect(headers(screen.container)).toEqual(["Shipping1"]);
});
it("renders all seven counts and expands the three folded groups", async () => {
  const done = { ...remote, stage: "done" as const };
  await using screen = await render(
    desk({
      calls,
      threads: [
        record({ threadId: ThreadId.make("ship"), pullRequests: fact([pullRequest({})]) }),
        record(),
        record({ threadId: ThreadId.make("driver"), run: fact(runView) }),
        record({
          title: "Held",
          threadId: ThreadId.make("park"),
          hold: {
            until: new Date(midnight + 86400000).toISOString(),
            setBy: "person",
            reason: "Window",
          },
        }),
      ],
      remoteThreads: [done, { ...remote, threadId: ThreadId.make("second") }],
    }),
  );
  expect(headers(screen.container)).toEqual([
    "Lineage1",
    "Needs you1",
    "Decided for you1",
    "Shipping1",
    "Building2",
    "Parked1",
    "Done today1",
  ]);
  expect(screen.container.querySelector('[role="tablist"]')).toBeNull();
  for (const label of ["Decided for you", "Parked", "Done today"]) {
    const toggle = screen.getByRole("button", { name: new RegExp(label) });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  }
  await expect.element(screen.getByText("Held")).toBeVisible();
  await expect.element(screen.getByText("Question review?")).toBeVisible();
  expect(screen.getByText("Remote job").all()).toHaveLength(2);
});
it("folds helpers under their run, opens them on demand, and opens a waiting helper's list", async () => {
  const today = (hours: number, minutes: number) =>
    new Date(2026, 11, 14, hours, minutes).toISOString();
  const named = (id: string, over: Partial<CoordinatorThreadRecord> = {}) =>
    record({
      threadId: ThreadId.make(id),
      title: `Title ${id}`,
      link: { ...record().link, threadId: ThreadId.make(id), createdAt: today(13, 2) },
      ...over,
    });
  const helperOf = (id: string, parent: string, over: Partial<CoordinatorThreadRecord> = {}) =>
    named(id, {
      helper: { parentThreadId: ThreadId.make(parent), running: true },
      stage: noFact,
      health: "stale",
      ...over,
    });
  const fixerThread = helperOf("fixer", "quiet");
  const threads = [
    named("quiet"),
    fixerThread,
    named("asking", {
      waitingOn: fact({ kind: "person", label: "question", since: today(13, 40) }),
    }),
    helperOf("asker", "asking", {
      group: "needs-you",
      waitingOn: fact({ kind: "person", label: "Pick a schema", since: today(13, 30) }),
    }),
    helperOf("orphan", "gone", {
      helper: { parentThreadId: ThreadId.make("gone"), running: false },
      lastHeardAt: today(8, 48),
    }),
    named("closed", { settledAt: today(9, 0) }),
    helperOf("solo", "gone", {
      group: "needs-you",
      waitingOn: fact({ kind: "person", label: "question", since: today(13, 40) }),
    }),
  ];
  await using screen = await render(desk({ threads }));
  expect(headers(screen.container)).toEqual(["Building4", "Done today1"]);
  const row = (id: string) =>
    screen.container.querySelector<HTMLElement>(`[data-thread-row="${id}"]`)!;
  const toggle = (id: string) => row(id).querySelector<HTMLElement>("[data-helpers-toggle]");
  const helperRow = (id: string) =>
    document.querySelector<HTMLElement>(`[data-helper-row="${id}"]`);

  const orphan = row("orphan");
  expect(toggle("orphan")).toBeNull();
  expect(orphan.querySelector("[data-helper-state]")?.textContent).toBe("Idle");
  expect(orphan.textContent).toContain("5h 0m");
  expect(orphan.querySelector("[data-unknown-since]")).toBeNull();
  expect(orphan.querySelector("[data-row-value]")?.textContent).toBe("");

  const solo = row("solo");
  const soloWait = solo.querySelector<HTMLElement>("[data-helper-state='waiting']")!;
  expect(soloWait.textContent).toBe("Needs you8m");
  expect(soloWait.className).toContain("text-warning-foreground");
  expect(soloWait.querySelector("svg")).not.toBeNull();
  expect(solo.querySelector("[data-row-value]")?.textContent).toBe("");

  const waiting = toggle("asking")!;
  expect(waiting.textContent).toBe("1 helper");
  expect(waiting.getAttribute("aria-expanded")).toBe("true");
  const asker = helperRow("asker")!;
  expect(document.getElementById(waiting.getAttribute("aria-controls")!)?.contains(asker)).toBe(
    true,
  );
  const wait = asker.querySelector<HTMLElement>("[data-helper-state='waiting']")!;
  expect(wait.textContent).toBe("Pick a schema18m");
  expect(wait.className).toContain("text-warning-foreground");

  const quiet = toggle("quiet")!;
  expect(quiet.tagName).toBe("BUTTON");
  expect(quiet.textContent).toBe("1 helper");
  expect(quiet.getAttribute("aria-expanded")).toBe("false");
  expect(helperRow("fixer")).toBeNull();
  await quiet.click();
  await expect.element(quiet).toHaveAttribute("aria-expanded", "true");
  const fixer = helperRow("fixer")!;
  expect(document.getElementById(quiet.getAttribute("aria-controls")!)?.contains(fixer)).toBe(true);
  expect(fixer.textContent).toContain("Title fixer");
  expect(fixer.querySelector("[data-helper-state]")?.textContent).toBe("Working");
  expect(fixer.textContent).toContain("46m");
  const fixerTitle = screen.getByText("Title fixer", { exact: true });
  await quiet.click();
  await expect.element(quiet).toHaveAttribute("aria-expanded", "false");
  await expect.element(fixerTitle).not.toBeInTheDocument();

  await screen.rerender(
    desk({
      threads: threads.map((thread) =>
        thread === fixerThread
          ? {
              ...thread,
              group: "needs-you",
              waitingOn: fact({ kind: "person", label: "Pick an approach", since: today(13, 40) }),
            }
          : thread,
      ),
    }),
  );
  await expect.element(quiet).toHaveAttribute("aria-expanded", "true");
  await expect.element(quiet).toHaveAccessibleName("Needs you 1 helper");
  await expect.element(fixerTitle).toBeVisible();

  await quiet.click();
  await expect.element(quiet).toHaveAttribute("aria-expanded", "false");
  await expect.element(quiet).toHaveAccessibleName("Needs you 1 helper");
  await expect.element(fixerTitle).not.toBeInTheDocument();

  await quiet.click();
  await screen.rerender(desk({ threads }));
  await expect.element(quiet).toHaveAccessibleName("1 helper");
  await expect.element(quiet).toHaveAttribute("aria-expanded", "true");
  await expect.element(waiting).toHaveAttribute("aria-expanded", "true");

  await screen.rerender(
    desk({
      threads: threads.map((thread) =>
        thread.threadId === "asker" ? helperOf("asker", "asking") : thread,
      ),
    }),
  );
  await expect.element(waiting).toHaveAccessibleName("1 helper");
  await expect.element(waiting).toHaveAttribute("aria-expanded", "true");

  expect(row("asking").querySelector("[data-row-value]")?.textContent).toBe("Needs you · 8m");
  await screen.getByRole("button", { name: "Title asking", exact: true }).click();
  await vi.waitFor(() =>
    expect(
      Array.from(row("asking").querySelectorAll("dt")).find((dt) => dt.textContent === "Why yours")
        ?.nextElementSibling?.textContent,
    ).toBe("Needs you"),
  );

  await userEvent.keyboard("{Shift}");
  const title = fixerTitle.element() as HTMLElement;
  title.focus();
  await vi.waitFor(() =>
    expect(document.querySelector('[data-slot="tooltip-popup"]')?.textContent).toBe("Title fixer"),
  );
  // The open tooltip repeats the title, so the locator would match twice.
  await userEvent.hover(title);
  await screen.getByRole("button", { name: "Open Title fixer", exact: true }).click();
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe(`/${env}/fixer`));
});
it("hides empty groups and clears the last call when a new snapshot settles it", async () => {
  await using screen = await render(
    desk({ calls: { ...calls, open: [call("once", { repeats: 1 })] } }),
  );
  expect(headers(screen.container)).toEqual(["Needs you1"]);
  expect(screen.container.textContent).not.toContain("×1");
  await screen.rerender(desk());
  expect(headers(screen.container)).toEqual([]);
  await expect.element(screen.getByText("Nothing to coordinate")).toBeVisible();
  expect(screen.container.textContent).not.toContain("Question once?");
});
it("shows the repeat count, toggles sourced reasons and approves the marked option", async () => {
  rpc.decide.mockReset().mockImplementation((arg: unknown) => {
    expect(arg).toEqual({
      environmentId: env,
      input: { callId: "call_decision", decision: { action: "approve", option: "shared-db" } },
    });
    return AsyncResult.success({
      call: call("decision", { status: "approved", chosen: "shared-db" }),
    });
  });
  await using screen = await render(desk({ calls }));
  await expect.element(screen.getByText("×3")).toBeVisible();
  expect(getComputedStyle(screen.getByText("Question decision?").element()).fontSize).toBe("14px");
  const choices = screen.getByRole("radio").all();
  expect(choices.map((c) => c.element().textContent)).toEqual(["Shared DB", "Docker"]);
  expect(choices[0]!.element().querySelector('[aria-label="Recommended"]')).not.toBeNull();
  const why = screen.getByRole("button", { name: "Why", exact: true });
  expect(screen.container.textContent).not.toContain("Reason one");
  await why.click();
  for (const text of ["Reason one", "db.ts", "Reason two", "Test infra note"])
    expect(screen.container.textContent).toContain(text);
  await why.click();
  expect(screen.container.textContent).not.toContain("Reason two");
  expect(rpc.decide).not.toHaveBeenCalled();
  await screen.getByRole("button", { name: "Approve" }).click();
  expect(rpc.decide).toHaveBeenCalledTimes(1);
});
it.each([
  [0, "$0", 0],
  [38, "$38", 38],
  [60, "$60", 60],
  [61.25, "$61.25", 60],
] as const)("shows $%s against the profile budget and caps the fill", async (usd, label, fill) => {
  await using screen = await render(desk({ spend: fact({ ...spend, usd }) }));
  await expect.element(screen.getByText(label + " of $60")).toBeVisible();
  const meter = screen.getByRole("meter");
  await expect.element(meter).toHaveAttribute("aria-valuenow", String(fill));
  await expect.element(meter).toHaveAttribute("aria-valuemax", "60");
});
it("links to settings and this environment's board", async () => {
  await using screen = await render(desk());
  expect(
    Array.from(screen.container.querySelectorAll("a"), (a) => [
      a.textContent,
      a.getAttribute("href"),
    ]),
  ).toEqual([
    ["Rules", "/settings/coordinators?environment=desk"],
    ["Permissions", "/settings/coordinators?environment=desk#coordinator-permissions"],
    ["Board", "/coordinator/board?environment=desk"],
  ]);
});
it.each(["silent", "failed"] as const)(
  "replaces %s spend, PR, stage and wait values with their observation times",
  async (state) => {
    vi.setSystemTime(now);
    const observedAt = new Date(2026, 11, 14, 4, 2).toISOString();
    const unavailable = <A,>(value: A) => fact(value, observedAt);
    await using screen = await render(
      desk({
        sources: [{ source: "rucode-events", state, lastHeardAt: at, budgetSeconds: 30 }],
        spend: unavailable(spend),
        threads: [
          record({
            stage: unavailable({ stage: "testing", step: null, stageSource: "dispatch" }),
            pullRequests: unavailable([pullRequest({})]),
            waitingOn: unavailable({ kind: "person", label: "Rishi", since: at }),
          }),
        ],
      }),
    );
    expect(screen.container.textContent).not.toMatch(/Rishi|Foundation|Testing|231|\$38/);
    expect(screen.container.querySelector('[role="meter"]')).toBeNull();
    const unknown = screen.container.querySelectorAll("[data-unknown-since]");
    expect(unknown.length).toBeGreaterThanOrEqual(2);
    for (const chip of unknown) expect(chip.textContent).toMatch(/since 0?4:02/);
  },
);
it.each([null, undefined])(
  "offers settings for a login with profile %s and no backing thread",
  async (profileValue) => {
    rpc.feed.mockImplementation((id: string) => {
      expect(id).toBe(env);
      return {
        kind: "live",
        snapshot: snapshot({
          coordinatorThreadId: null,
          ...(profileValue === null ? { profile: null } : {}),
        }),
        receivedAt: now,
      };
    });
    await using screen = await render(<CoordinatorPanel environmentId={env} />, {
      router: "/coordinator/desk",
    });
    await expect.element(screen.getByText("No coordinator on this login")).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: /Settings/ }))
      .toHaveAttribute("href", "/settings/coordinators?environment=desk");
    expect(headers(screen.container)).toEqual([]);
  },
);
