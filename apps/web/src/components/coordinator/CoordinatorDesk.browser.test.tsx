import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorCallId,
  type CoordinatorCall,
  type CoordinatorSnapshot,
  type CoordinatorThreadRecord,
  type Fact,
} from "@t3tools/contracts/coordinator";
import { expect, it, vi } from "vite-plus/test";
import "~/index.css";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { render } from "../../../test/render";
import { decideCoordinatorCall } from "../../rpc/coordinator";
import { CoordinatorDesk } from "./CoordinatorDesk";
import { CoordinatorPanel } from "./CoordinatorPanel";

const now = new Date(2026, 11, 14, 13, 48);
const at = now.toISOString();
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
const chief = vi.hoisted(() => ({ on: false }));
vi.mock("../chief/useChief", () => ({ useChiefOn: () => chief.on }));

const profile = {
  name: "Personal",
  scope: { patterns: [], unmatched: true },
  model: "model",
  providerInstanceId: "instance",
  dailyBudgetUsd: 150,
  createdAt: at,
};
const spend = { day: "2026-12-14", usd: 24, dailyBudgetUsd: 45, calls: 4, unpricedTurns: 0 };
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
const calls = { ...snapshot().calls, open: [call("decision", { repeats: 3 })] };
const sections = (node: HTMLElement) =>
  Array.from(
    node.querySelectorAll('section[aria-label="Desk"] section'),
    (section) =>
      section.getAttribute("aria-label") ??
      document.getElementById(section.getAttribute("aria-labelledby")!)!.textContent,
  );
it("shows Drivers, Done without asking and today's spend with a link to settings", async () => {
  await using screen = await render(desk({ threads: [record({ title: "Answer comments" })] }));
  expect(sections(screen.container)).toEqual(["Drivers", "Done without asking", "Today"]);
  await expect.element(screen.getByText("$24 of $150 today")).toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Settings" }))
    .toHaveAttribute("href", "/settings/coordinators?environment=desk");
  expect(screen.container.querySelectorAll("a")).toHaveLength(1);
});

it("says No drivers and keeps the other two parts", async () => {
  await using screen = await render(desk());
  await expect.element(screen.getByText("No drivers")).toBeVisible();
  expect(sections(screen.container)).toEqual(["Drivers", "Done without asking", "Today"]);
  await expect.element(screen.getByText("$24 of $150 today")).toBeVisible();
});

const forwarded = { ...calls, open: [call("decision", { waitsForChief: true })] };

it("puts the open question first while no Chief is on, a forwarded one too", async () => {
  await using screen = await render(desk({ calls: forwarded }));
  expect(sections(screen.container)).toEqual([
    "Needs you",
    "Drivers",
    "Done without asking",
    "Today",
  ]);
  await expect.element(screen.getByText("Question decision?")).toBeVisible();
});

it("with a Chief on, leaves out only the question that was forwarded to it", async () => {
  using scope = new DisposableStack();
  scope.defer(() => (chief.on = false));
  chief.on = true;
  await using screen = await render(desk({ calls }));
  await expect.element(screen.getByRole("button", { name: "Approve" })).toBeVisible();

  await screen.rerender(desk({ calls: forwarded }));
  expect(sections(screen.container)).toEqual(["Drivers", "Done without asking", "Today"]);
  expect(screen.container.textContent).not.toContain("Question decision?");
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

it.each(["silent", "failed"] as const)(
  "replaces a %s spend reading with its observation time",
  async (state) => {
    vi.setSystemTime(now);
    const observedAt = new Date(2026, 11, 14, 4, 2).toISOString();
    await using screen = await render(
      desk({
        sources: [{ source: "rucode-events", state, lastHeardAt: at, budgetSeconds: 30 }],
        spend: fact(spend, observedAt),
      }),
    );
    const today = screen.container.querySelector("[data-today-spend]")!;
    expect(today.textContent).not.toContain("$24");
    expect(today.querySelector("[data-unknown-since]")!.textContent).toMatch(/since 0?4:02/);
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
    expect(screen.container.querySelector('section[aria-label="Desk"]')).toBeNull();
  },
);
