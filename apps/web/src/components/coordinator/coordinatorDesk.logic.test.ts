import {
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
import { expect, it } from "vite-plus/test";
import { groupDesk } from "./coordinatorDesk.logic";

const now = new Date(2026, 11, 14, 13, 48);
const at = now.toISOString();
const midnight = new Date(2026, 11, 14).getTime();
const COORDINATOR = ThreadId.make("coordinator");
const fact = <A>(value: A, observedAt = at): Fact<A> => ({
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
const empty = {
  lineage: [],
  needsYou: [],
  decided: [],
  shipping: [],
  building: [],
  parked: [],
  done: [],
  reviewed: [],
};
const row = (
  thread: CoordinatorThreadRecord | RemoteThread,
  pullRequest: CoordinatorPullRequest | null = null,
  helpers: ReadonlyArray<CoordinatorThreadRecord> = [],
) => ({ thread, pullRequest, helpers });
const named = (id: string, over: Partial<CoordinatorThreadRecord> = {}) =>
  record({ threadId: ThreadId.make(id), title: id, ...over });
const helperOf = (id: string, parent: string, over: Partial<CoordinatorThreadRecord> = {}) =>
  named(id, {
    helper: { parentThreadId: ThreadId.make(parent), running: true },
    stage: noFact,
    ...over,
  });

it("ignores historical and resolved calls even with stale aggregate counts", () => {
  const waits = call("a", { repeats: 3 });
  const review = call("b", { status: "to-review" });
  const open = [
    review,
    call("past", { status: "approved" }),
    waits,
    call("log", { status: "logged" }),
    call("gone", { status: "superseded" }),
  ];
  expect(groupDesk(snapshot({ calls: { ...snapshot().calls, open } }), now)).toEqual({
    ...empty,
    needsYou: [waits],
    decided: [review],
  });
});
it("accepts an empty legacy snapshot", () => expect(groupDesk(snapshot(), now)).toEqual(empty));
it("retains the last of 50 calls and 100 active threads", () => {
  const open = Array.from({ length: 50 }, (_, i) => call(String(i)));
  const threads = Array.from({ length: 100 }, (_, i) =>
    record({ threadId: ThreadId.make(String(i)) }),
  );
  const result = groupDesk(snapshot({ threads, calls: { ...snapshot().calls, open } }), now);
  expect(result.needsYou).toEqual(open);
  expect(result.building).toEqual(threads.map((thread) => row(thread)));
});
it("ships all open requests before holds or merges including matching thread ids across servers", () => {
  const first = pullRequest({ number: 0 }),
    second = pullRequest({ number: 2 });
  const merged = pullRequest({ state: "merged", mergedAt: at });
  const local = record({
    hold: { until: new Date(now.getTime() + 1).toISOString(), reason: "wait", setBy: "person" },
    pullRequests: fact([first, merged, second]),
  });
  const peer = { ...remote, stage: null, pullRequests: [second, pullRequest({ state: "closed" })] };
  expect(groupDesk(snapshot({ threads: [local], remoteThreads: [peer] }), now)).toEqual({
    ...empty,
    shipping: [row(local, first), row(local, second), row(peer, second)],
  });
});
it("ships one thread row for an open request from a silent source", () => {
  const request = pullRequest({});
  const thread = record({ pullRequests: fact([request]) });
  expect(
    groupDesk(
      snapshot({
        threads: [thread],
        sources: [{ source: "rucode-events", state: "silent", lastHeardAt: at, budgetSeconds: 60 }],
      }),
      now,
    ),
  ).toEqual({
    ...empty,
    shipping: [row(thread)],
  });
});
it("ships one thread row for two open requests from a silent source", () => {
  const thread = record({
    pullRequests: fact([
      pullRequest({}),
      pullRequest({ number: 232, checks: "failing", url: "https://example.test/pull/232" }),
    ]),
  });
  expect(
    groupDesk(
      snapshot({
        threads: [thread],
        sources: [{ source: "rucode-events", state: "silent", lastHeardAt: at, budgetSeconds: 60 }],
      }),
      now,
    ),
  ).toEqual({
    ...empty,
    shipping: [row(thread)],
  });
});
it.each([
  "exploring",
  "planning",
  "building",
  "testing",
  "fixing",
  "in-review",
  "ready-to-merge",
  "shipping",
] as const)("builds %s without an open request", (stage) => {
  const thread = record({
    stage: fact({ stage, step: null, stageSource: "dispatch" }),
    pullRequests: fact([pullRequest({ state: "closed" })]),
  });
  expect(groupDesk(snapshot({ threads: [thread], remoteThreads: [remote] }), now)).toEqual({
    ...empty,
    building: [row(thread), row(remote)],
  });
});
it.each(["paused", "blocked"] as const)("parks %s here and on peers", (stage) => {
  const thread = record({ stage: fact({ stage, step: null, stageSource: "dispatch" }) });
  const peer = { ...remote, stage };
  expect(groupDesk(snapshot({ threads: [thread], remoteThreads: [peer] }), now)).toEqual({
    ...empty,
    parked: [row(thread), row(peer)],
  });
});
it.each([
  [1, "parked"],
  [0, "building"],
  [-1, "building"],
] as const)("checks holds at now plus %i ms", (offset, key) => {
  const thread = record({
    hold: {
      until: new Date(now.getTime() + offset).toISOString(),
      reason: "wait",
      setBy: "person",
    },
  });
  expect(groupDesk(snapshot({ threads: [thread] }), now)).toEqual({
    ...empty,
    [key]: [row(thread)],
  });
});
it.each([
  [-1, false],
  [0, true],
  [1, true],
] as const)("uses local midnight for runs finished at offset %i", (offset, today) => {
  const date = new Date(midnight + offset).toISOString();
  const reported = named("reported", {
    stage: fact({ stage: "done", step: null, stageSource: "coordinator" }, date),
  });
  const settled = named("settled", { settledAt: date });
  const peer = { ...remote, stage: "done" as const, reportedAt: date };
  expect(groupDesk(snapshot({ threads: [reported, settled], remoteThreads: [peer] }), now)).toEqual(
    {
      ...empty,
      done: today ? [row(reported), row(settled), row(peer)] : [],
    },
  );
});
it("dates a settled run by when it settled, not by its stage", () => {
  const settled = named("settled", {
    settledAt: new Date(midnight - 1).toISOString(),
    stage: fact({ stage: "done", step: null, stageSource: "coordinator" }, at),
  });
  expect(groupDesk(snapshot({ threads: [settled] }), now)).toEqual(empty);
});
it("lists a run that finished today under Done today only, even with an open pull request", () => {
  const closed = named("closed", { settledAt: at, pullRequests: fact([pullRequest({})]) });
  expect(groupDesk(snapshot({ threads: [closed] }), now)).toEqual({
    ...empty,
    done: [row(closed)],
  });
});
it("never lists a helper or a released thread under Done today", () => {
  const released = named("released", { settledAt: at });
  expect(
    groupDesk(
      snapshot({
        threads: [
          helperOf("helper", "gone", { settledAt: at }),
          { ...released, link: { ...released.link, releasedAt: at } },
        ],
      }),
      now,
    ),
  ).toEqual(empty);
});
it("keeps a run whose dispatch part merged building", () => {
  const thread = record({ stage: fact({ stage: "done", step: null, stageSource: "dispatch" }) });
  expect(groupDesk(snapshot({ threads: [thread] }), now)).toEqual({
    ...empty,
    building: [row(thread)],
  });
});
it.each([
  new Date(midnight - 1).toISOString(),
  new Date(midnight).toISOString(),
  at,
  null,
  "invalid",
] as const)("keeps a live run with a pull request merged at %s in its live group", (mergedAt) => {
  const prs = [pullRequest({ state: "merged", mergedAt })];
  const thread = record({ pullRequests: fact(prs) });
  const held = named("held", {
    pullRequests: fact(prs),
    hold: { until: new Date(now.getTime() + 1).toISOString(), reason: "wait", setBy: "person" },
  });
  const peer = { ...remote, pullRequests: prs };
  expect(groupDesk(snapshot({ threads: [thread, held], remoteThreads: [peer] }), now)).toEqual({
    ...empty,
    building: [row(thread), row(peer)],
    parked: [row(held)],
  });
});
it("shows a run's helpers on its first open pull request only", () => {
  const first = pullRequest({ number: 1 });
  const second = pullRequest({ number: 2 });
  const run = named("run", { pullRequests: fact([first, second]) });
  const helper = helperOf("helper", "run");
  expect(groupDesk(snapshot({ threads: [run, helper] }), now)).toEqual({
    ...empty,
    shipping: [row(run, first, [helper]), row(run, second)],
  });
});
it("keeps a run's helpers on its one row while its pull requests are unknown", () => {
  const run = named("run", { pullRequests: fact([pullRequest({}), pullRequest({ number: 2 })]) });
  const helper = helperOf("helper", "run");
  expect(
    groupDesk(
      snapshot({
        threads: [run, helper],
        sources: [{ source: "rucode-events", state: "silent", lastHeardAt: at, budgetSeconds: 60 }],
      }),
      now,
    ),
  ).toEqual({ ...empty, shipping: [row(run, null, [helper])] });
});
it.each([
  ["done", "coordinator", "done"],
  ["blocked", "dispatch", "parked"],
] as const)("keeps a lapsed %s stage from %s in %s", (stage, stageSource, group) => {
  const thread = record({
    stage: {
      ...fact({ stage, step: null, stageSource }, new Date(midnight).toISOString()),
      budgetSeconds: 60,
    },
  });
  expect(groupDesk(snapshot({ threads: [thread] }), now)).toEqual({
    ...empty,
    [group]: [row(thread)],
  });
});
it("lists a run that settled after the clock last ticked, up to the snapshot's time", () => {
  const generatedAt = new Date(now.getTime() + 20_000).toISOString();
  const settled = named("settled", { settledAt: generatedAt });
  const peer = { ...remote, stage: "done" as const, reportedAt: generatedAt };
  expect(
    groupDesk(snapshot({ generatedAt, threads: [settled], remoteThreads: [peer] }), now),
  ).toEqual({ ...empty, done: [row(settled), row(peer)] });
});

const driver = (id: string, over: Partial<CoordinatorThreadRecord> = {}) =>
  named(id, { run: fact(runView), ...over });

it("moves supervised drivers out of Shipping and Building into Lineage, once each", () => {
  const request = pullRequest({ number: 1 });
  const building = driver("building");
  const shipping = driver("shipping", {
    pullRequests: fact([request, pullRequest({ state: "merged", mergedAt: at })]),
    hold: { until: new Date(now.getTime() + 1).toISOString(), reason: "wait", setBy: "person" },
  });
  const several = driver("several", {
    pullRequests: fact([pullRequest({ number: 2 }), pullRequest({ number: 3 })]),
  });
  const helper = helperOf("helper", "several");
  const plainShipping = named("plain-shipping", { pullRequests: fact([request]) });
  const plainBuilding = named("plain-building");
  const peer = { ...remote, pullRequests: [request] };
  expect(
    groupDesk(
      snapshot({
        threads: [building, shipping, several, helper, plainShipping, plainBuilding],
        remoteThreads: [peer, remote],
      }),
      now,
    ),
  ).toEqual({
    ...empty,
    lineage: [row(building), row(shipping, request), row(several, null, [helper])],
    shipping: [row(plainShipping, request), row(peer, request)],
    building: [row(plainBuilding), row(remote)],
  });
});
it("lists a driver with an open request from a silent source without the request", () => {
  const thread = driver("silent", { pullRequests: fact([pullRequest({})]) });
  expect(
    groupDesk(
      snapshot({
        threads: [thread],
        sources: [{ source: "rucode-events", state: "silent", lastHeardAt: at, budgetSeconds: 60 }],
      }),
      now,
    ),
  ).toEqual({ ...empty, lineage: [row(thread)] });
});
it.each([
  [
    "paused",
    { stage: fact({ stage: "paused" as const, step: null, stageSource: "dispatch" as const }) },
    "parked",
  ],
  [
    "blocked",
    { stage: fact({ stage: "blocked" as const, step: null, stageSource: "dispatch" as const }) },
    "parked",
  ],
  [
    "held",
    {
      hold: { until: new Date(now.getTime() + 1).toISOString(), reason: "wait", setBy: "person" },
    },
    "parked",
  ],
  ["settled today", { settledAt: at }, "done"],
] as const)("leaves a %s driver in its group", (_name, over, group) => {
  const thread = driver("still", over);
  expect(groupDesk(snapshot({ threads: [thread] }), now)).toEqual({
    ...empty,
    [group]: [row(thread)],
  });
});
