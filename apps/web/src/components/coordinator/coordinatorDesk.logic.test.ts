import {
  CoordinatorCallId,
  EnvironmentId,
  ThreadId,
  type CoordinatorCall,
  type CoordinatorSnapshot,
  type CoordinatorThreadRecord,
  type CoordinatorPullRequest,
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
const empty = {
  needsYou: [],
  decided: [],
  shipping: [],
  building: [],
  parked: [],
  done: [],
  reviewed: [],
};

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
  expect(result.building).toEqual(threads.map((thread) => ({ thread, pullRequest: null })));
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
    shipping: [
      { thread: local, pullRequest: first },
      { thread: local, pullRequest: second },
      { thread: peer, pullRequest: second },
    ],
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
    shipping: [{ thread, pullRequest: null }],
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
    shipping: [{ thread, pullRequest: null }],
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
    building: [
      { thread, pullRequest: null },
      { thread: remote, pullRequest: null },
    ],
  });
});
it.each(["paused", "blocked"] as const)("parks %s here and on peers", (stage) => {
  const thread = record({ stage: fact({ stage, step: null, stageSource: "dispatch" }) });
  const peer = { ...remote, stage };
  expect(groupDesk(snapshot({ threads: [thread], remoteThreads: [peer] }), now)).toEqual({
    ...empty,
    parked: [
      { thread, pullRequest: null },
      { thread: peer, pullRequest: null },
    ],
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
    [key]: [{ thread, pullRequest: null }],
  });
});
it.each([
  [-1, false],
  [0, true],
  [1, true],
] as const)("uses local midnight for done stages at offset %i", (offset, today) => {
  const date = new Date(midnight + offset).toISOString();
  const thread = record({
    stage: fact({ stage: "done", step: null, stageSource: "dispatch" }, date),
  });
  const peer = { ...remote, stage: "done" as const, reportedAt: date };
  expect(groupDesk(snapshot({ threads: [thread], remoteThreads: [peer] }), now)).toEqual({
    ...empty,
    done: today
      ? [
          { thread, pullRequest: null },
          { thread: peer, pullRequest: null },
        ]
      : [],
  });
});
it.each([
  [new Date(midnight - 1).toISOString(), false],
  [new Date(midnight).toISOString(), true],
  [at, true],
  [null, false],
  ["invalid", false],
] as const)("uses the merge time %s instead of report time", (mergedAt, today) => {
  const prs = [pullRequest({ state: "merged", mergedAt })];
  const thread = record({ pullRequests: fact(prs) });
  const peer = { ...remote, pullRequests: prs };
  expect(groupDesk(snapshot({ threads: [thread], remoteThreads: [peer] }), now)).toEqual({
    ...empty,
    [today ? "done" : "building"]: [
      { thread, pullRequest: null },
      { thread: peer, pullRequest: null },
    ],
  });
});
it.each([
  ["done", "done"],
  ["blocked", "parked"],
] as const)("keeps a lapsed %s stage in %s", (stage, group) => {
  const thread = record({
    stage: {
      ...fact({ stage, step: null, stageSource: "dispatch" }, new Date(midnight).toISOString()),
      budgetSeconds: 60,
    },
  });
  expect(groupDesk(snapshot({ threads: [thread] }), now)).toEqual({
    ...empty,
    [group]: [{ thread, pullRequest: null }],
  });
});
