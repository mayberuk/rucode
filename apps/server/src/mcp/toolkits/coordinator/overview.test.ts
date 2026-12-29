import { expect, it } from "@effect/vitest";
import {
  CoordinatorCallId,
  ProjectId,
  ThreadId,
  type CoordinatorCall,
  type CoordinatorSnapshot,
  type CoordinatorThreadRecord,
  type PieceFacts,
  type PieceWaits,
} from "@t3tools/contracts";

import { makeOverview, makeOverviewDetail } from "./overview.ts";

const asOf = "2026-12-29T18:00:00.000Z";
const fact = <T>(
  value: T,
  observedAt = asOf,
  source: CoordinatorThreadRecord["stage"]["source"] = "rucode-events",
) => ({ value, source, observedAt, budgetSeconds: null });

const chat = (
  id: string,
  fields: Partial<CoordinatorThreadRecord> = {},
): CoordinatorThreadRecord => {
  const threadId = ThreadId.make(id);
  return {
    threadId,
    projectId: ProjectId.make("project"),
    title: id,
    link: {
      threadId,
      overseerThreadId: ThreadId.make("coordinator"),
      reason: "marked-by-person",
      createdAt: asOf,
      createdBy: "coordinator",
      releasedAt: null,
    },
    provider: fact(null),
    helpers: fact(null),
    status: fact(null),
    stage: fact(null),
    health: "ok",
    group: "on-track",
    waitingOn: fact(null),
    nextExpected: fact(null),
    spend: fact(null),
    run: fact(null),
    progress: fact([]),
    pullRequests: fact([]),
    stageClaim: null,
    hold: null,
    lastHeardAt: null,
    ...fields,
  };
};

const call = (
  id: number,
  question: string,
  threadId = ThreadId.make("worker"),
): CoordinatorCall => ({
  id: CoordinatorCallId.make(`call_${id}`),
  createdAt: asOf,
  threadId,
  class: "direction",
  status: "waits-for-you",
  question,
  options: [
    { key: "yes", label: "Yes" },
    { key: "no", label: "No" },
  ],
  recommended: "yes",
  chosen: null,
  why: [],
  rejected: [],
  reverse: { reversible: true, how: "Revert the change", cost: "low", undoEstimate: null },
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
});

const snapshot = (
  threads: CoordinatorSnapshot["threads"],
  open: CoordinatorSnapshot["calls"]["open"] = [],
): CoordinatorSnapshot => ({
  generatedAt: asOf,
  coordinatorThreadId: ThreadId.make("coordinator"),
  sources: [],
  threads,
  calls: {
    open,
    reviewedToday: [],
    implementationToday: [],
    counts: { waitsForYou: open.length, toReview: 0 },
  },
  rules: [],
  cacheWindow: fact(null),
  nextBatchAt: null,
  pendingBatch: 0,
  watches: [],
  grant: [],
  standingOrders: [],
  host: fact(null),
  spend: fact(null),
  modelMix: fact(null),
  flags: { open: 0, latest: [] },
  lastWake: null,
  delegate: fact(null),
});

it("fits the serialised overview with 100 chats and 50 calls and counts whole omitted lines", () => {
  const fill = (length: number) => '"\\\n文\u0000'.repeat(length).slice(0, length);
  const question = fill(280);
  const threads = Array.from({ length: 100 }, (_, i) =>
    chat(`worker-${i}`, {
      title: fill(300),
      health: "failed",
      stage: fact(
        { stage: "testing", step: fill(120), stageSource: "status-tool" },
        asOf,
        "status-tool",
      ),
      status: fact(
        { threadStatus: fill(200), update: fill(200), needs: "review" },
        asOf,
        "status-tool",
      ),
      waitingOn: fact({ kind: "dispatch-gate", label: fill(120), since: asOf }),
      hold: { reason: fill(200), until: asOf, setBy: "coordinator" },
      pullRequests: fact([
        {
          number: 1,
          repository: fill(300),
          title: fill(300),
          url: fill(2000),
          state: "open",
          checks: "failing",
        },
      ]),
      spend: fact({
        usd: 20,
        ceilingUsd: 25,
        ceilingSource: "coordinator",
        driverUsd: 20,
        helpersUsd: 0,
        unpricedTurns: 0,
      }),
      lastHeardAt: asOf,
    }),
  );
  const calls = Array.from({ length: 50 }, (_, i) => ({
    ...call(i, question, ThreadId.make(`worker-${i}-${fill(240)}`)),
    id: CoordinatorCallId.make(`call_${i}_${fill(240)}`),
  }));
  const data = {
    ...snapshot(threads, calls),
    sources: Array.from({ length: 16 }, () => ({
      source: "dispatch-cli" as const,
      state: "failed" as const,
      lastHeardAt: null,
      budgetSeconds: 0,
      detail: fill(200),
    })),
  };
  const answer = makeOverview()(data, [], { failed: [], initiatives: [], waits: [] });
  expect(Object.keys(answer)).toEqual(["asOf", "problems", "calls", "pieces", "chats", "more"]);
  expect(JSON.stringify(answer).length).toBeLessThanOrEqual(12_000);
  expect(answer.problems.lines).toHaveLength(15);
  expect(answer.problems.leftOut).toBe(201);
  expect(answer.problems.lines.every((line) => line.length <= 200)).toBe(true);
  expect(answer.calls.lines.map(({ id }) => id)).toEqual(
    calls.slice(0, answer.calls.lines.length).map(({ id }) => id),
  );
  expect(answer.calls.lines.length).toBeLessThan(10);
  expect(answer.calls.lines.length).toBeGreaterThan(0);
  expect(answer.calls.leftOut).toBe(50 - answer.calls.lines.length);
  expect(answer.calls.lines[0]?.question.length).toBeLessThanOrEqual(120);
  expect(
    answer.chats.lines.every(
      (line, index) =>
        line.startsWith(`worker-${index} `) &&
        line.length <= 200 &&
        !/[\r\n\u2028\u2029]/u.test(line),
    ),
  ).toBe(true);
  expect(answer.chats.leftOut).toBe(100 - answer.chats.lines.length);
});

it("puts a failed chat first and drops a typed stage at 24 hours", () => {
  const older = chat("healthy", {
    stage: fact(
      { stage: "testing", step: "old step", stageSource: "status-tool" },
      "2026-12-28T17:00:00.000Z",
    ),
    status: fact(
      { threadStatus: "old status", update: null, needs: "nothing" },
      "2026-12-28T17:00:00.000Z",
      "status-tool",
    ),
  });
  const newer = chat("failed", {
    health: "failed",
    stage: fact(
      { stage: "building", step: "new step", stageSource: "coordinator" },
      "2026-12-28T19:00:00.000Z",
    ),
    stageClaim: {
      stage: "ready-to-merge",
      by: "status-tool",
      at: "2026-12-28T19:00:00.000Z",
      missing: "passed-needs-evidence",
    },
  });
  const boundary = chat("boundary", {
    stage: fact(
      { stage: "shipping", step: null, stageSource: "coordinator" },
      "2026-12-28T18:00:00.000Z",
    ),
  });
  const answer = makeOverview()(snapshot([older, newer, boundary]), [], {
    failed: [{ source: "feed", why: "file unreadable" }],
    initiatives: [],
    waits: [],
  });
  expect(answer.problems.lines).toEqual([
    "Can't read feed: file unreadable",
    "Failed chat failed: failed",
  ]);
  expect(answer.chats.lines[0]).toContain("building (23h)");
  expect(answer.chats.lines[0]).toContain("new step");
  expect(answer.chats.lines[0]).toContain("ready-to-merge unproven");
  expect(answer.chats.lines.slice(1)).toEqual(["healthy healthy | ok", "boundary boundary | ok"]);
});

it("keeps run state, checks, spend and last-heard time on a busy chat's line", () => {
  const worker = chat("df60ece2-58b6-47f5-8846-e0b87e9401dd", {
    title: "Build and review the nightly invoice export",
    stage: fact({
      stage: "testing",
      stageSource: "status-tool",
      step: "Browser checks on desktop",
    }),
    status: fact(
      { threadStatus: "running", update: "Running local checks for the export", needs: "nothing" },
      asOf,
      "status-tool",
    ),
    waitingOn: fact({ kind: "dispatch-gate", label: "Browser integration check", since: asOf }),
    run: fact({
      run: "run-1",
      part: "export",
      initiative: "invoices",
      wave: 1,
      dir: "/tmp/export",
      role: "gate",
      state: "open",
      phases: { total: 1, passed: 0, failed: 0 },
      lastRowAt: asOf,
      everySeconds: 30,
      outcome: null,
      gate: null,
      openDecisions: [],
      resolvedDecisions: [],
      silenceConfirmed: null,
    }),
    pullRequests: fact([
      {
        number: 4,
        title: "Invoice export",
        repository: "acme/app",
        state: "open",
        checks: "pending",
        url: "https://example.com/4",
      },
    ]),
    spend: fact({
      usd: 2,
      ceilingUsd: 10,
      ceilingSource: "coordinator",
      driverUsd: 2,
      helpersUsd: 0,
      unpricedTurns: 0,
    }),
    lastHeardAt: asOf,
  });
  const answer = makeOverview()(snapshot([worker]), [], { failed: [], initiatives: [], waits: [] });
  expect(answer.chats.lines).toEqual([
    "df60ece2-58b6-47f5-8846-e0b87e9401dd Build and... | ok | testing (0m) Browse... | running (0m) | waits on Browser i... | dispatch open | PR #4 open pending | $2.00/$10.00 planned | heard 18:00Z",
  ]);
});

it("marks changed chats first on the next read and describes a fresh comparison after restart", () => {
  const read = makeOverview();
  const work = { failed: [], initiatives: [], waits: [] };
  const first = snapshot([chat("one"), chat("two")]);
  expect(read(first, [], work).chats).toEqual({
    lines: ["one one | ok", "two two | ok"],
    leftOut: 0,
    comparison: "No previous overview in memory.",
  });
  const updated = { ...first, threads: [chat("one"), chat("two", { health: "attention" })] };
  expect(read(updated, [], work).chats.lines).toEqual([
    "changed two two | attention",
    "one one | ok",
  ]);
  expect(read(updated, [], work).chats.lines).toEqual(["one one | ok", "two two | attention"]);
  expect(makeOverview()(updated, [], work).chats.comparison).toBe(
    "No previous overview in memory.",
  );
});

it("lists unfinished pieces with recorded facts, waits and checks, and counts the rest", () => {
  const worker = ThreadId.make("worker");
  const piece: PieceFacts = {
    part: "export",
    title: "Export invoices",
    stage: 2,
    status: "approved",
    repo: "acme/app",
    repoFound: true,
    dependsOn: [],
    planned: true,
    agreed: null,
    startedAt: null,
    ranAt: null,
    finished: null,
    recorded: { at: "2026-12-29T10:00:00.000Z", what: "gate passed" },
    request: {
      url: "https://example.com/42",
      state: "open",
      checks: "passing",
      head: null,
      syncedAt: asOf,
    },
    marks: { built: { state: "yes" }, merged: { state: "no" }, released: { state: "no" } },
  };
  const wait: PieceWaits = {
    initiative: "invoices",
    part: "export",
    firstSetAt: "2026-12-29T16:00:00.000Z",
    waits: [
      {
        reason: "other-person",
        setBy: worker,
        setAt: "2026-12-29T16:00:00.000Z",
        person: "Sam",
        until: "2026-12-30T10:00:00.000Z",
        nextCheckAt: "2026-12-29T19:00:00.000Z",
      },
    ],
  };
  const data = {
    ...snapshot(Array.from({ length: 31 }, (_, index) => chat(`worker-${index}`))),
    spend: fact({ day: "2026-12-29", usd: 8, dailyBudgetUsd: 10, calls: 0, unpricedTurns: 0 }),
  };
  const reading = {
    failed: [],
    waits: [wait],
    initiatives: [
      {
        slug: "invoices",
        title: "Invoices",
        closed: false,
        paused: "no" as const,
        lastEventAt: asOf,
        pieces: [
          piece,
          {
            ...piece,
            part: "merged",
            finished: { at: asOf, reason: "merged" as const, by: "ledger" as const },
          },
          ...Array.from({ length: 15 }, (_, index) => ({
            ...piece,
            part: `other-${index}`,
            recorded: null,
            request: null,
          })),
        ],
      },
    ],
  };
  const answer = makeOverview()(
    data,
    [{ initiative: "invoices", part: "export", since: asOf, driverThreadId: worker }],
    reading,
  );
  expect(answer.problems).toEqual({
    lines: [
      "Not started: invoices/export since 18:00Z (chat worker)",
      "The coordinator is near its spending limit ($8.00 of $10.00).",
    ],
    leftOut: 0,
  });
  expect(answer.pieces).toEqual({
    lines: [
      "invoices/export stage 2 approved | last 10:00Z gate passed | other-person (Sam) until 19:00Z | PR open passing https://example.com/42",
      ...Array.from({ length: 14 }, (_, index) => `invoices/other-${index} stage 2 approved`),
    ],
    leftOut: 1,
  });
  expect(answer.chats.lines).toHaveLength(30);
  expect(answer.chats.leftOut).toBe(1);
});

it("returns the complete chat record and all parts without cutting their contents", () => {
  const worker = chat("lookup", { title: '"\\\n文👋'.repeat(6500) });
  const data = { ...snapshot([worker]), threadTotal: 1 };
  const work = { failed: [], initiatives: [], waits: [] };
  const detailOf = makeOverviewDetail();
  const readPages = (input: Parameters<typeof detailOf>[3]) => {
    let text = "";
    let page = 1;
    let more: boolean;
    do {
      const changed = { ...data, generatedAt: "2026-12-29T18:01:00.000Z", threads: [] };
      const answer = detailOf(page === 1 ? data : changed, [], work, { ...input, page });
      if (typeof answer === "string") throw new Error(answer);
      expect(JSON.stringify(answer).length).toBeLessThanOrEqual(12_000);
      expect(answer.page).toBe(page++);
      expect(answer.asOf).toBe(asOf);
      text += answer.text;
      more = answer.hasMore;
    } while (more);
    return JSON.parse(text);
  };
  expect(readPages({ threadId: worker.threadId })).toEqual(worker);
  expect(readPages({ part: "whole" })).toEqual({ snapshot: data, notStarted: [], work });
  expect(readPages({ part: "chats" })).toEqual({ threads: data.threads, threadTotal: 1 });
  expect(detailOf(data, [], work, { threadId: ThreadId.make("unknown") })).toBe(
    "No chat unknown in this coordinator's overview.",
  );
});
