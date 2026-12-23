import {
  CoordinatorError,
  EnvironmentId,
  ThreadId,
  type CoordinatorPullRequest,
  type CoordinatorSnapshot,
  type CoordinatorStage,
  type CoordinatorThreadRecord,
  type DelegateRegistration,
  type DispatchRunView,
  type Fact,
  type SourceHealth,
  type Spend,
  type StageValue,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { RpcClientError } from "effect/rpc";
import { mFallback } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  chooseCoordinatorHome,
  classifyCoordinatorFailure,
  coordinatorRunMark,
  coordinatorRuns,
  delegateChip,
  groupThreadRecords,
  loadTone,
  resolvedDecisionChips,
  RULE_LABELS,
  runMark,
  runStageLabel,
  serverNow,
  showFact,
  spendTone,
  stageClaimChip,
  stageTrackModel,
  threadRowValue,
  waitDatum,
  type CoordinatorFeed,
  type SettledFeed,
  type ShownFact,
} from "./coordinatorView.logic";

const toServerClock = vi.hoisted(() => vi.fn());
vi.mock("@t3tools/client-runtime/clock", () => ({ toServerClock }));

const NOW = new Date("2026-12-14T12:00:00.000Z");
const ENV = EnvironmentId.make("environment-1");
const OTHER_ENV = EnvironmentId.make("environment-2");
const COORDINATOR = ThreadId.make("thread-coordinator");
const WORKER = ThreadId.make("thread-worker");

it("labels the agent-message rule Agent messages", () => {
  expect(mFallback(RULE_LABELS["agent-message"])).toBe("Agent messages");
});

const secondsAgo = (seconds: number): string =>
  new Date(NOW.getTime() - seconds * 1000).toISOString();
const secondsAhead = (seconds: number): string => secondsAgo(-seconds);

const fact = <A>(value: A, over: Partial<Fact<A>> = {}): Fact<A> => ({
  value,
  source: "rucode-events",
  observedAt: secondsAgo(10),
  budgetSeconds: 60,
  ...over,
});
const noFact: Fact<never> = {
  value: null,
  source: "rucode-events",
  observedAt: secondsAgo(10),
  budgetSeconds: 60,
};

const liveSource = (source: SourceHealth["source"]): SourceHealth => ({
  source,
  state: "live",
  lastHeardAt: secondsAgo(5),
  budgetSeconds: 60,
});

const spend = (usd: number, ceilingUsd: number | null): Spend => ({
  usd,
  ceilingUsd,
  ceilingSource: null,
  driverUsd: usd,
  helpersUsd: 0,
  unpricedTurns: 0,
});

const record = (over: Partial<CoordinatorThreadRecord> = {}): CoordinatorThreadRecord => ({
  threadId: WORKER,
  projectId: "project-1" as CoordinatorThreadRecord["projectId"],
  title: "Worker",
  link: {
    threadId: WORKER,
    overseerThreadId: COORDINATOR,
    reason: "launched-by-coordinator",
    createdAt: secondsAgo(3600),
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
  spend: fact(spend(1, null)),
  run: noFact,
  progress: fact([]),
  pullRequests: fact([]),
  stageClaim: null,
  hold: null,
  lastHeardAt: secondsAgo(20),
  ...over,
});

const snapshot = (over: Partial<CoordinatorSnapshot> = {}): CoordinatorSnapshot => ({
  generatedAt: secondsAgo(0),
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

const live = (over: Partial<CoordinatorSnapshot> = {}): SettledFeed => ({
  kind: "live",
  snapshot: snapshot(over),
  receivedAt: NOW,
});
const lost = (over: Partial<CoordinatorSnapshot> = {}): SettledFeed => ({
  kind: "lost",
  snapshot: snapshot(over),
  receivedAt: NOW,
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

describe("classifyCoordinatorFailure", () => {
  it("names a server with no coordinator configured", () => {
    const cause = Cause.fail(new CoordinatorError({ reason: "not_configured", detail: "off" }));
    expect(classifyCoordinatorFailure(cause)).toBe("not-configured");
  });

  it("keeps every other coordinator error a plain failure", () => {
    const cause = Cause.fail(new CoordinatorError({ reason: "store_failed", detail: "disk" }));
    expect(classifyCoordinatorFailure(cause)).toBe("failed");
  });

  it("reads the unknown-request-tag defect for the subscribe method as an older server", () => {
    expect(
      classifyCoordinatorFailure(Cause.die("Unknown request tag: coordinator.subscribe")),
    ).toBe("not-supported");
  });

  it("does not take an unknown tag for a different method as an older server", () => {
    expect(classifyCoordinatorFailure(Cause.die("Unknown request tag: coordinator.getBoard"))).toBe(
      "failed",
    );
  });

  it("keeps a dropped socket a plain failure", () => {
    const cause = Cause.fail(
      new RpcClientError.RpcClientError({
        reason: new RpcClientError.RpcClientDefect({
          message: "socket closed",
          cause: new Error("socket closed"),
        }),
      }),
    );
    expect(classifyCoordinatorFailure(cause)).toBe("failed");
  });
});

describe("serverNow", () => {
  it("keeps a fact known when the client clock runs ahead of the server's", () => {
    toServerClock.mockImplementation((environmentId: string, clientMs: number) => {
      if (environmentId !== ENV) throw new Error(`unexpected environment ${environmentId}`);
      return clientMs - 120_000;
    });
    const clientMs = NOW.getTime() + 120_000;

    const now = serverNow(ENV, clientMs);

    expect(now.toISOString()).toBe(NOW.toISOString());
    const observedTwentySecondsAgo = fact("v", { observedAt: secondsAgo(20), budgetSeconds: 60 });
    expect(showFact(observedTwentySecondsAgo, live(), now).kind).toBe("known");
    expect(showFact(observedTwentySecondsAgo, live(), new Date(clientMs)).kind).toBe("unknown");
  });
});

describe("showFact", () => {
  it("shows a fresh fact from a live feed with its observation time", () => {
    const observedAt = secondsAgo(10);
    expect(showFact(fact("v", { observedAt }), live(), NOW)).toEqual({
      kind: "known",
      value: "v",
      observedAt,
    });
  });

  it("drops a fact past its own budget and names its source", () => {
    const observedAt = secondsAgo(61);
    expect(
      showFact(fact("v", { observedAt, budgetSeconds: 60, source: "status-tool" }), live(), NOW),
    ).toEqual({ kind: "unknown", since: observedAt, source: "status-tool" });
  });

  it("drops a fact whose source failed even when the fact itself is fresh", () => {
    const observedAt = secondsAgo(1);
    const feed = live({
      sources: [{ ...liveSource("dispatch-feed"), state: "failed" }],
    });
    expect(showFact(fact("v", { observedAt, source: "dispatch-feed" }), feed, NOW)).toEqual({
      kind: "unknown",
      since: observedAt,
      source: "dispatch-feed",
    });
  });

  it("drops every fact backed by a source once the feed is lost", () => {
    const observedAt = secondsAgo(1);
    const feed = lost({ sources: [liveSource("dispatch-feed")] });
    expect(showFact(fact("v", { observedAt, source: "dispatch-feed" }), feed, NOW)).toEqual({
      kind: "unknown",
      since: observedAt,
      source: "dispatch-feed",
    });
    expect(
      showFact(
        fact("v", { observedAt, source: "dispatch-feed" }),
        live({ sources: feed.snapshot.sources }),
        NOW,
      ).kind,
    ).toBe("known");
  });
});

describe("showFact on a lost feed", () => {
  it("drops a fact whose source the snapshot does not report on", () => {
    const observedAt = secondsAgo(1);
    const unlisted = fact("v", { observedAt, source: "coordinator" });

    expect(showFact(unlisted, live({ sources: [] }), NOW).kind).toBe("known");
    expect(showFact(unlisted, lost({ sources: [] }), NOW)).toEqual({
      kind: "unknown",
      since: observedAt,
      source: "coordinator",
    });
  });
});

describe("chooseCoordinatorHome", () => {
  const loading: CoordinatorFeed = { kind: "loading" };
  const failed: CoordinatorFeed = { kind: "failed", detail: "boom", retry: () => {} };
  const unavailable: CoordinatorFeed = { kind: "unavailable", reason: "not-supported" };

  it("makes an environment home when its live snapshot names a coordinator thread, and remembers it", () => {
    const feed = live();
    const result = chooseCoordinatorHome([{ environmentId: ENV, feed }], new Map());
    expect(result.home).toEqual({ environmentId: ENV, coordinatorThreadId: COORDINATOR, feed });
    expect([...result.remembered]).toEqual([[ENV, COORDINATOR]]);
  });

  it("keeps a remembered environment home while its feed is loading", () => {
    const result = chooseCoordinatorHome(
      [{ environmentId: ENV, feed: loading }],
      new Map([[ENV, COORDINATOR]]),
    );
    expect(result.home).toEqual({
      environmentId: ENV,
      coordinatorThreadId: COORDINATOR,
      feed: loading,
    });
    expect([...result.remembered]).toEqual([[ENV, COORDINATOR]]);
  });

  it("keeps a remembered environment home while its feed has failed", () => {
    const result = chooseCoordinatorHome(
      [{ environmentId: ENV, feed: failed }],
      new Map([[ENV, COORDINATOR]]),
    );
    expect(result.home?.feed).toBe(failed);
    expect(result.home?.coordinatorThreadId).toBe(COORDINATOR);
  });

  it("keeps a remembered environment home while its feed is lost", () => {
    const feed = lost();
    const result = chooseCoordinatorHome(
      [{ environmentId: ENV, feed }],
      new Map([[ENV, COORDINATOR]]),
    );
    expect(result.home).toEqual({ environmentId: ENV, coordinatorThreadId: COORDINATOR, feed });
  });

  it("keeps an environment home as lost after it drops out of the connected list", () => {
    const first = chooseCoordinatorHome([{ environmentId: ENV, feed: live() }], new Map());
    const retained = lost();

    const second = chooseCoordinatorHome(
      [{ environmentId: ENV, feed: retained }],
      first.remembered,
    );

    expect(second.home).toEqual({
      environmentId: ENV,
      coordinatorThreadId: COORDINATOR,
      feed: retained,
    });
    expect(second.home?.feed.kind).toBe("lost");
    expect([...second.remembered]).toEqual([[ENV, COORDINATOR]]);
  });

  it("follows the thread id a lost snapshot names over the remembered one", () => {
    const renamed = ThreadId.make("thread-new-coordinator");
    const result = chooseCoordinatorHome(
      [{ environmentId: ENV, feed: lost({ coordinatorThreadId: renamed }) }],
      new Map([[ENV, COORDINATOR]]),
    );
    expect(result.home?.coordinatorThreadId).toBe(renamed);
    expect([...result.remembered]).toEqual([[ENV, renamed]]);
  });

  it("drops a remembered environment when a live snapshot names no coordinator", () => {
    const result = chooseCoordinatorHome(
      [{ environmentId: ENV, feed: live({ coordinatorThreadId: null }) }],
      new Map([[ENV, COORDINATOR]]),
    );
    expect(result.home).toBeNull();
    expect([...result.remembered]).toEqual([]);
  });

  it("drops a remembered environment whose feed is unavailable", () => {
    const result = chooseCoordinatorHome(
      [{ environmentId: ENV, feed: unavailable }],
      new Map([[ENV, COORDINATOR]]),
    );
    expect(result.home).toBeNull();
    expect([...result.remembered]).toEqual([]);
  });

  it("does not make an environment home while it is loading or failed and was never seen", () => {
    const result = chooseCoordinatorHome(
      [
        { environmentId: ENV, feed: loading },
        { environmentId: OTHER_ENV, feed: failed },
      ],
      new Map(),
    );
    expect(result.home).toBeNull();
    expect([...result.remembered]).toEqual([]);
  });

  it("keeps the remembered thread of an environment that is not connected right now", () => {
    const result = chooseCoordinatorHome(
      [{ environmentId: ENV, feed: live() }],
      new Map([[OTHER_ENV, WORKER]]),
    );
    expect(result.home?.environmentId).toBe(ENV);
    expect([...result.remembered]).toEqual([
      [OTHER_ENV, WORKER],
      [ENV, COORDINATOR],
    ]);
  });

  it("picks the environment that has a coordinator among several, leaving the input map untouched", () => {
    const remembered = new Map<EnvironmentId, ThreadId>();
    const feed = live();
    const result = chooseCoordinatorHome(
      [
        { environmentId: OTHER_ENV, feed: unavailable },
        { environmentId: ENV, feed },
      ],
      remembered,
    );
    expect(result.home?.environmentId).toBe(ENV);
    expect(remembered.size).toBe(0);
  });
});

describe("loadTone", () => {
  it.each([
    [69, "normal"],
    [70, "warning"],
    [89, "warning"],
    [90, "critical"],
  ] as const)("reads %i of 100 as %s", (used, tone) => {
    expect(loadTone(used, 100)).toBe(tone);
  });

  it("stays normal when there is no total to measure against", () => {
    expect(loadTone(5, 0)).toBe("normal");
    expect(loadTone(5, -1)).toBe("normal");
  });
});

describe("spendTone", () => {
  it("warns from 85% of the ceiling", () => {
    expect(spendTone(spend(84, 100))).toBe("normal");
    expect(spendTone(spend(85, 100))).toBe("warning");
  });

  it("never warns without a ceiling", () => {
    expect(spendTone(spend(500, null))).toBe("normal");
  });
});

describe("threadRowValue", () => {
  const feed = live();

  it("shows spend first when it is at 85% of its ceiling, ahead of a person waiting", () => {
    const row = record({
      spend: fact(spend(85, 100)),
      waitingOn: fact({ kind: "person" as const, label: "You", since: secondsAgo(300) }),
    });
    expect(threadRowValue(row, feed, NOW)).toEqual({ kind: "spend", usd: 85, ceilingUsd: 100 });
  });

  it("does not show spend below 85% or without a ceiling", () => {
    expect(threadRowValue(record({ spend: fact(spend(84, 100)) }), feed, NOW)).toEqual({
      kind: "none",
    });
    expect(threadRowValue(record({ spend: fact(spend(500, null)) }), feed, NOW)).toEqual({
      kind: "none",
    });
  });

  it("does not show a spend the feed can no longer vouch for", () => {
    const stale = record({ spend: fact(spend(95, 100), { observedAt: secondsAgo(120) }) });
    expect(threadRowValue(stale, feed, NOW).kind).not.toBe("spend");
  });

  it("shows waiting on you with the time the wait began, ahead of a stale thread", () => {
    const since = secondsAgo(300);
    const row = record({
      health: "stale",
      waitingOn: fact({ kind: "person" as const, label: "You", since }),
    });
    expect(threadRowValue(row, feed, NOW)).toEqual({ kind: "waiting-on-you", since });
  });

  it("does not show waiting on you for a wait on something other than the person", () => {
    const row = record({
      waitingOn: fact({ kind: "dispatch-gate" as const, label: "Gate", since: secondsAgo(300) }),
    });
    expect(threadRowValue(row, feed, NOW)).toEqual({ kind: "none" });
  });

  it("shows no word since the last time the thread was heard from when health is stale", () => {
    const lastHeardAt = secondsAgo(900);
    expect(threadRowValue(record({ health: "stale", lastHeardAt }), feed, NOW)).toEqual({
      kind: "no-word",
      since: lastHeardAt,
    });
  });

  it("shows no word since the status went unknown when the thread was never heard from", () => {
    const observedAt = secondsAgo(500);
    const row = record({
      lastHeardAt: null,
      status: fact(
        { threadStatus: "running", update: null, needs: "nothing" as const },
        { observedAt, budgetSeconds: 60 },
      ),
    });
    expect(threadRowValue(row, feed, NOW)).toEqual({ kind: "no-word", since: observedAt });
  });

  it("shows no word since the unknown status began when health is fine but the status is unknown", () => {
    const lastHeardAt = secondsAgo(40);
    const row = record({ status: noFact, lastHeardAt });
    expect(threadRowValue(row, feed, NOW)).toEqual({ kind: "no-word", since: lastHeardAt });
  });

  it("shows an active hold's end ahead of the next expected event", () => {
    const until = secondsAhead(3600);
    const row = record({
      hold: { until, reason: "usage window", setBy: "person" },
      nextExpected: fact({ label: "Review", dueAt: secondsAhead(60), basis: "measured" as const }),
    });
    expect(threadRowValue(row, feed, NOW)).toEqual({ kind: "until", at: until });
  });

  it("ignores a hold that has already ended", () => {
    const row = record({ hold: { until: secondsAgo(1), reason: "usage window", setBy: "person" } });
    expect(threadRowValue(row, feed, NOW)).toEqual({ kind: "none" });
  });

  it("shows the next expected event as an estimate only when the coordinator set it", () => {
    const dueAt = secondsAhead(600);
    const due = (basis: "coordinator" | "measured") =>
      threadRowValue(record({ nextExpected: fact({ label: "Review", dueAt, basis }) }), feed, NOW);
    expect(due("coordinator")).toEqual({ kind: "due", at: dueAt, estimate: true });
    expect(due("measured")).toEqual({ kind: "due", at: dueAt, estimate: false });
  });

  it("shows green checks for an open pull request whose checks pass", () => {
    const row = record({ pullRequests: fact([pullRequest({ number: 231 })]) });
    expect(threadRowValue(row, feed, NOW)).toEqual({ kind: "checks-green", pullRequest: 231 });
  });

  it.each([
    ["merged", pullRequest({ state: "merged" })],
    ["failing", pullRequest({ checks: "failing" })],
    ["unknown-check", pullRequest({ checks: "unknown" })],
  ] as const)("shows no green checks for a %s pull request", (_name, pr) => {
    expect(threadRowValue(record({ pullRequests: fact([pr]) }), feed, NOW)).toEqual({
      kind: "none",
    });
  });

  it("shows no green checks when the pull request fact itself is unknown", () => {
    const row = record({
      pullRequests: fact([pullRequest({})], { observedAt: secondsAgo(500), budgetSeconds: 60 }),
    });
    expect(threadRowValue(row, feed, NOW)).toEqual({ kind: "none" });
  });

  it("shows nothing for a thread that is simply on track", () => {
    expect(threadRowValue(record(), feed, NOW)).toEqual({ kind: "none" });
  });

  describe("no word and hold ahead of due and green checks", () => {
    const dueAt = secondsAhead(600);
    const nextExpected = fact({ label: "Review", dueAt, basis: "measured" as const });
    const greenPullRequests = fact([pullRequest({ number: 231 })]);

    it("shows no word, not the due time or green checks, for a stale thread", () => {
      const lastHeardAt = secondsAgo(900);
      const row = record({
        health: "stale",
        lastHeardAt,
        nextExpected,
        pullRequests: greenPullRequests,
      });
      expect(threadRowValue(row, feed, NOW)).toEqual({ kind: "no-word", since: lastHeardAt });
    });

    it("shows no word, not the due time, for a thread whose status is unknown", () => {
      const lastHeardAt = secondsAgo(40);
      const row = record({ status: noFact, lastHeardAt, nextExpected });
      expect(threadRowValue(row, feed, NOW)).toEqual({ kind: "no-word", since: lastHeardAt });
    });

    it("shows the hold's end, not the due time or green checks", () => {
      const until = secondsAhead(3600);
      const row = record({
        hold: { until, reason: "usage window", setBy: "person" },
        nextExpected,
        pullRequests: greenPullRequests,
      });
      expect(threadRowValue(row, feed, NOW)).toEqual({ kind: "until", at: until });
    });

    it("shows the hold's end, not green checks, when nothing is due", () => {
      const until = secondsAhead(3600);
      const row = record({
        hold: { until, reason: "usage window", setBy: "person" },
        pullRequests: greenPullRequests,
      });
      expect(threadRowValue(row, feed, NOW)).toEqual({ kind: "until", at: until });
    });

    it("falls to the due time once the hold has ended", () => {
      const row = record({
        hold: { until: secondsAgo(1), reason: "usage window", setBy: "person" },
        nextExpected,
        pullRequests: greenPullRequests,
      });
      expect(threadRowValue(row, feed, NOW)).toEqual({ kind: "due", at: dueAt, estimate: false });
    });

    it("shows the due time ahead of green checks on a healthy thread", () => {
      const row = record({ nextExpected, pullRequests: greenPullRequests });
      expect(threadRowValue(row, feed, NOW)).toEqual({ kind: "due", at: dueAt, estimate: false });
    });
  });
});

describe("runMark", () => {
  const feed = live();

  it("marks a thread that needs you first, even when it is also stale", () => {
    expect(runMark(record({ group: "needs-you", health: "stale" }), feed, NOW)).toBe("needs-you");
  });

  it("marks a thread stale when its health is stale", () => {
    expect(runMark(record({ health: "stale" }), feed, NOW)).toBe("stale");
  });

  it("marks a thread stale when its stage is unknown", () => {
    expect(runMark(record({ stage: noFact }), feed, NOW)).toBe("stale");
  });

  it("marks a thread stale when its status is unknown", () => {
    expect(runMark(record({ status: noFact }), feed, NOW)).toBe("stale");
  });

  it("marks a stale paused thread stale rather than paused", () => {
    expect(runMark(record({ group: "paused", health: "stale" }), feed, NOW)).toBe("stale");
  });

  it("marks a paused thread paused", () => {
    expect(runMark(record({ group: "paused" }), feed, NOW)).toBe("paused");
  });

  it("marks everything else normal", () => {
    expect(runMark(record(), feed, NOW)).toBe("normal");
  });

  it("never marks a helper stale for the stage it does not report", () => {
    const quiet = helperOf("helper", "parent", { health: "stale", status: noFact });
    expect(runMark(quiet, feed, NOW)).toBe("normal");
    expect(runMark({ ...quiet, group: "paused" }, feed, NOW)).toBe("paused");
    expect(runMark({ ...quiet, group: "needs-you" }, feed, NOW)).toBe("needs-you");
  });

  it("marks a helper stale once the feed is lost", () => {
    expect(runMark(helperOf("helper", "parent"), lost(), NOW)).toBe("stale");
  });
});

const threadRecord = (id: string, over: Partial<CoordinatorThreadRecord> = {}) => {
  const threadId = ThreadId.make(id);
  return record({ threadId, title: id, link: { ...record().link, threadId }, ...over });
};
function helperOf(id: string, parent: string, over: Partial<CoordinatorThreadRecord> = {}) {
  return threadRecord(id, {
    helper: { parentThreadId: ThreadId.make(parent), running: true },
    stage: noFact,
    ...over,
  });
}
const closed = { settledAt: secondsAgo(60) };

describe("coordinatorRuns", () => {
  it("leaves out released, settled, archived and finished threads, but keeps a dispatch done", () => {
    const open = threadRecord("open");
    const dispatchDone = threadRecord("dispatch-done", {
      stage: fact({ stage: "done" as const, step: null, stageSource: "dispatch" as const }),
    });
    const released = threadRecord("released");
    expect(
      coordinatorRuns([
        open,
        { ...released, link: { ...released.link, releasedAt: secondsAgo(5) } },
        threadRecord("settled", closed),
        threadRecord("reported-done", {
          stage: fact({ stage: "done" as const, step: null, stageSource: "status-tool" as const }),
        }),
        dispatchDone,
      ]),
    ).toEqual([
      { record: open, helpers: [] },
      { record: dispatchDone, helpers: [] },
    ]);
  });

  it("folds live helpers under their run, a helper's helper too, and drops a finished helper", () => {
    const run = threadRecord("run");
    const child = helperOf("child", "run");
    const grandchild = helperOf("grandchild", "child");
    expect(
      coordinatorRuns([grandchild, run, helperOf("done", "run", closed), child, threadRecord("b")]),
    ).toEqual([
      { record: run, helpers: [grandchild, child] },
      { record: threadRecord("b"), helpers: [] },
    ]);
  });

  it("folds a helper under its grandparent when its parent closed", () => {
    const run = threadRecord("run");
    const helper = helperOf("helper", "parent");
    expect(coordinatorRuns([helperOf("parent", "run", closed), helper, run])).toEqual([
      { record: run, helpers: [helper] },
    ]);
  });

  it("gives a helper its own row when no live run is above it", () => {
    const coordinatorStarted = helperOf("evidence", COORDINATOR);
    const orphan = helperOf("orphan", "parent");
    expect(coordinatorRuns([coordinatorStarted, threadRecord("parent", closed), orphan])).toEqual([
      { record: coordinatorStarted, helpers: [] },
      { record: orphan, helpers: [] },
    ]);
  });

  it("ends a parent cycle with every live thread in it still listed", () => {
    const a = helperOf("a", "b");
    const b = helperOf("b", "a");
    const below = helperOf("below", "p");
    expect(
      coordinatorRuns([a, b, helperOf("p", "q", closed), helperOf("q", "p", closed), below]),
    ).toEqual([
      { record: a, helpers: [] },
      { record: b, helpers: [] },
      { record: below, helpers: [] },
    ]);
  });
});

describe("coordinatorRunMark", () => {
  const feed = live();
  const waiting = helperOf("asks", "run", { group: "needs-you" });

  it("reads needs-you when a folded helper needs the person", () => {
    expect(coordinatorRunMark({ record: threadRecord("run"), helpers: [waiting] }, feed, NOW)).toBe(
      "needs-you",
    );
    expect(
      coordinatorRunMark(
        { record: threadRecord("run", { health: "stale" }), helpers: [waiting] },
        feed,
        NOW,
      ),
    ).toBe("needs-you");
  });

  it("keeps the run's own mark when its helpers need nothing", () => {
    const quiet = helperOf("quiet", "run", { health: "stale" });
    expect(
      coordinatorRunMark(
        { record: threadRecord("run", { group: "paused" }), helpers: [quiet] },
        feed,
        NOW,
      ),
    ).toBe("paused");
    expect(
      coordinatorRunMark(
        { record: threadRecord("run", { health: "stale" }), helpers: [quiet] },
        feed,
        NOW,
      ),
    ).toBe("stale");
  });
});

describe("waitDatum", () => {
  const asking = (label: string) =>
    record({
      group: "needs-you",
      waitingOn: fact({ kind: "person" as const, label, since: secondsAgo(90) }),
    });

  it("leaves out the server's generic question label and keeps a specific one", () => {
    expect(waitDatum(asking("question"), live(), NOW)).toEqual({
      kind: "waiting",
      label: null,
      since: secondsAgo(90),
    });
    expect(waitDatum(asking("decision: schema"), live(), NOW)).toEqual({
      kind: "waiting",
      label: "decision: schema",
      since: secondsAgo(90),
    });
  });
});

describe("runStageLabel", () => {
  const merged = record({
    stage: fact({ stage: "done" as const, step: null, stageSource: "dispatch" as const }),
  });

  it("reads Part merged while the run is open, and Done once it finished", () => {
    expect(mFallback(runStageLabel(merged, "done"))).toBe("Part merged");
    expect(mFallback(runStageLabel({ ...merged, settledAt: secondsAgo(5) }, "done"))).toBe("Done");
    expect(mFallback(runStageLabel(record(), "building"))).toBe("Building");
  });
});

describe("stageClaimChip", () => {
  it("carries the claim a source made without evidence", () => {
    const at = secondsAgo(30);
    const chip = stageClaimChip(
      record({
        stageClaim: { stage: "done", by: "status-tool", at, missing: "done-needs-evidence" },
      }),
    );
    expect(chip).toEqual({
      stage: "done",
      by: "status-tool",
      at,
      missing: "done-needs-evidence",
    });
  });

  it("has no chip without a claim", () => {
    expect(stageClaimChip(record())).toBeNull();
  });
});

describe("resolvedDecisionChips", () => {
  const at = secondsAgo(60);
  const run = (
    decisions: ReadonlyArray<{
      id: string;
      chosenBy: string;
      chosenVia: string | null;
      state?: "answered" | "defaulted" | "superseded";
    }>,
  ): DispatchRunView => ({
    run: "run-1",
    part: "part-1",
    initiative: null,
    wave: 1,
    dir: "/runs/1",
    role: "wave-run",
    state: "open",
    phases: { total: 3, passed: 1, failed: 0 },
    lastRowAt: at,
    everySeconds: 60,
    outcome: null,
    gate: null,
    openDecisions: [],
    resolvedDecisions: decisions.map((decision) => ({
      id: decision.id,
      kind: "scope",
      state: decision.state ?? ("answered" as const),
      chosenBy: decision.chosenBy,
      chosenVia: decision.chosenVia,
      at,
    })),
    silenceConfirmed: null,
  });
  const known = (value: DispatchRunView | null) =>
    ({ kind: "known", value, observedAt: at }) as const;
  const choosers = (decisions: Parameters<typeof run>[0], coordinator = COORDINATOR) =>
    resolvedDecisionChips(known(run(decisions)), coordinator).map((chip) => [
      chip.id,
      chip.chooser,
    ]);

  it("names the coordinator, the person, a delegate and a default as who chose", () => {
    expect(
      choosers([
        { id: "a", chosenBy: "coordinator", chosenVia: null },
        { id: "b", chosenBy: "person", chosenVia: null },
        { id: "c", chosenBy: "delegate", chosenVia: `delegate:${COORDINATOR}` },
        { id: "d", chosenBy: "delegate", chosenVia: "delegate:thread-someone-else" },
        { id: "e", chosenBy: "referee", chosenVia: null },
        { id: "f", chosenBy: "", chosenVia: null },
      ]),
    ).toEqual([
      ["a", "coordinator"],
      ["b", "person"],
      ["c", "coordinator"],
      ["d", "agent"],
      ["e", "default"],
      ["f", "default"],
    ]);
  });

  it("does not credit a delegate choice to a coordinator that does not exist", () => {
    expect(
      resolvedDecisionChips(
        known(run([{ id: "a", chosenBy: "delegate", chosenVia: "delegate:null" }])),
        null,
      ).map((chip) => chip.chooser),
    ).toEqual(["agent"]);
  });

  it("carries the decision's id, kind, state and time", () => {
    expect(
      resolvedDecisionChips(
        known(run([{ id: "a", chosenBy: "person", chosenVia: null }])),
        COORDINATOR,
      ),
    ).toEqual([{ id: "a", kind: "scope", state: "answered", chooser: "person", at }]);
  });

  it("carries a defaulted decision's state and shows its chooser as a default", () => {
    expect(
      resolvedDecisionChips(
        known(run([{ id: "a", chosenBy: "referee", chosenVia: null, state: "defaulted" }])),
        COORDINATOR,
      ),
    ).toEqual([{ id: "a", kind: "scope", state: "defaulted", chooser: "default", at }]);
  });

  it("shows no chips for an unknown run fact or a thread with no run", () => {
    expect(
      resolvedDecisionChips({ kind: "unknown", since: at, source: "dispatch-feed" }, COORDINATOR),
    ).toEqual([]);
    expect(resolvedDecisionChips(known(null), COORDINATOR)).toEqual([]);
  });
});

describe("delegateChip", () => {
  const delegate = (value: DelegateRegistration, over: Partial<Fact<DelegateRegistration>> = {}) =>
    live({ delegate: fact(value, { source: "coordinator", budgetSeconds: 600, ...over }) });

  it("reports a registered delegate with its thread", () => {
    expect(
      delegateChip(delegate({ state: "registered", threadId: COORDINATOR, reason: null }), NOW),
    ).toEqual({ kind: "registered", reason: null });
  });

  it("reports a delegate that is not registered with the reason", () => {
    expect(
      delegateChip(delegate({ state: "not-registered", threadId: null, reason: "no token" }), NOW),
    ).toEqual({ kind: "not-registered", reason: "no token" });
  });

  it("reports no coordinator", () => {
    expect(
      delegateChip(delegate({ state: "no-coordinator", threadId: null, reason: null }), NOW),
    ).toEqual({ kind: "no-coordinator", reason: null });
  });

  it("goes unknown once the registration is past its 600 second budget", () => {
    const observedAt = secondsAgo(601);
    expect(
      delegateChip(
        delegate({ state: "registered", threadId: COORDINATOR, reason: null }, { observedAt }),
        NOW,
      ),
    ).toEqual({ kind: "unknown", since: observedAt, source: "coordinator" });
  });

  it("stays known at the end of its budget", () => {
    expect(
      delegateChip(
        delegate(
          { state: "registered", threadId: COORDINATOR, reason: null },
          { observedAt: secondsAgo(600) },
        ),
        NOW,
      ).kind,
    ).toBe("registered");
  });
});

describe("stageTrackModel", () => {
  const knownStage = (value: StageValue): ShownFact<StageValue> => ({
    kind: "known",
    value,
    observedAt: secondsAgo(5),
  });
  const modelFor = (stage: CoordinatorStage, step: string | null = null) =>
    stageTrackModel(knownStage({ stage, step, stageSource: "dispatch" }));

  it("draws a building thread with one past segment, the current one, and the rest future", () => {
    expect(modelFor("building")).toEqual({
      segments: ["past", "current", "future", "future", "future", "future"],
      overlay: null,
      stage: "building",
      step: null,
      unknownSince: null,
    });
  });

  it("draws blocked as the first segment current with the blocked overlay", () => {
    expect(modelFor("blocked")).toMatchObject({
      segments: ["current", "future", "future", "future", "future", "future"],
      overlay: "blocked",
      stage: "blocked",
    });
  });

  it("draws fixing as the testing segment current with the fixing overlay", () => {
    expect(modelFor("fixing")).toMatchObject({
      segments: ["past", "past", "current", "future", "future", "future"],
      overlay: "fixing",
      stage: "fixing",
    });
  });

  it("draws paused with its first segment hollow", () => {
    expect(modelFor("paused")).toMatchObject({
      segments: ["hollow", "future", "future", "future", "future", "future"],
      overlay: "paused",
    });
  });

  it("draws done as six past segments", () => {
    expect(modelFor("done")).toMatchObject({
      segments: ["past", "past", "past", "past", "past", "past"],
      overlay: "done",
    });
  });

  it("draws an unknown stage as six hollow segments and keeps the time", () => {
    const since = secondsAgo(900);
    expect(stageTrackModel({ kind: "unknown", since, source: "dispatch-feed" })).toEqual({
      segments: ["hollow", "hollow", "hollow", "hollow", "hollow", "hollow"],
      overlay: null,
      stage: null,
      step: null,
      unknownSince: since,
    });
  });

  it("carries the stage and step of a known stage", () => {
    expect(modelFor("testing", "wave 2 · 3 of 5 phases")).toEqual({
      segments: ["past", "past", "current", "future", "future", "future"],
      overlay: null,
      stage: "testing",
      step: "wave 2 · 3 of 5 phases",
      unknownSince: null,
    });
  });
});

describe("groupThreadRecords", () => {
  it("groups by the server's group in heading order and leaves empty groups out", () => {
    const done = record({ threadId: ThreadId.make("t-done"), group: "done" });
    const needs = record({ threadId: ThreadId.make("t-needs"), group: "needs-you" });
    const trackA = record({ threadId: ThreadId.make("t-a"), group: "on-track" });
    const trackB = record({ threadId: ThreadId.make("t-b"), group: "on-track" });

    expect(groupThreadRecords([done, trackA, needs, trackB])).toEqual([
      { group: "needs-you", records: [needs] },
      { group: "on-track", records: [trackA, trackB] },
      { group: "done", records: [done] },
    ]);
  });

  it("gives an empty grouping for an empty snapshot", () => {
    expect(groupThreadRecords(snapshot().threads)).toEqual([]);
  });
});

it.each([
  [60000, "known"],
  [60001, "unknown"],
] as const)("checks freshness after %i ms", (age, kind) => {
  const observedAt = new Date(NOW.getTime() - age).toISOString();
  expect(showFact(fact("current", { observedAt }), live(), NOW)).toEqual(
    kind === "known"
      ? { kind: "known", observedAt, value: "current" }
      : { kind: "unknown", since: observedAt, source: "rucode-events" },
  );
});
