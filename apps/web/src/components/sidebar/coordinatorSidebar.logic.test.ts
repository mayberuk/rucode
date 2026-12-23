import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type CoordinatorSnapshot,
  type CoordinatorThreadRecord,
  type Fact,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import type { CoordinatorFeed, SettledFeed } from "../coordinator/coordinatorView.logic";
import {
  RUN_MARKS_SHOWN,
  callsBadgeTooltip,
  callsNeedingYou,
  coordinatedMark,
  coordinatorCardDatum,
  coordinatorCardRows,
  coordinatorRowLabel,
  overseenCount,
  runMarkSummary,
  runMarksTooltip,
} from "./coordinatorSidebar.logic";

vi.mock("@t3tools/client-runtime/clock", () => ({ toServerClock: vi.fn() }));

const NOW = new Date("2026-12-14T12:00:00.000Z");
const ENV = EnvironmentId.make("environment-1");
const COORDINATOR = ThreadId.make("thread-coordinator");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();
const ahead = (minutes: number) => ago(-minutes);

const fact = <A>(value: A | null, over: Partial<Fact<A>> = {}): Fact<A> => ({
  value,
  source: "rucode-events",
  observedAt: ago(1),
  budgetSeconds: null,
  ...over,
});

function record(
  id: string,
  overrides: Partial<CoordinatorThreadRecord> = {},
): CoordinatorThreadRecord {
  const threadId = ThreadId.make(id);
  return {
    threadId,
    projectId: ProjectId.make("project"),
    title: id,
    link: {
      threadId,
      overseerThreadId: COORDINATOR,
      reason: "dispatch-driver",
      createdAt: ago(120),
      createdBy: "auto",
      releasedAt: null,
    },
    provider: fact({ providerKind: "codex", model: null }),
    helpers: fact({ claude: 0, codex: 0 }),
    status: fact({ threadStatus: "running", update: null, needs: "nothing" }),
    stage: fact({ stage: "building", step: null, stageSource: "dispatch" }),
    health: "ok",
    group: "on-track",
    waitingOn: fact(null),
    nextExpected: fact(null),
    spend: fact({
      usd: 1,
      ceilingUsd: null,
      ceilingSource: null,
      driverUsd: 1,
      helpersUsd: 0,
      unpricedTurns: 0,
    }),
    run: fact(null),
    progress: fact([]),
    pullRequests: fact([]),
    stageClaim: null,
    hold: null,
    lastHeardAt: ago(5),
    ...overrides,
  };
}

const needsYou = (id: string, over: Partial<CoordinatorThreadRecord> = {}) =>
  record(id, { group: "needs-you", ...over });
const stale = (id: string, over: Partial<CoordinatorThreadRecord> = {}) =>
  record(id, { health: "stale", group: "watching", ...over });
const paused = (id: string, over: Partial<CoordinatorThreadRecord> = {}) =>
  record(id, { group: "paused", ...over });
const helperOf = (id: string, parent: string, over: Partial<CoordinatorThreadRecord> = {}) =>
  record(id, {
    helper: { parentThreadId: ThreadId.make(parent), running: true },
    stage: fact(null),
    health: "stale",
    ...over,
  });
const solo = (run: CoordinatorThreadRecord) => ({ record: run, helpers: [] });
const released = (id: string) => {
  const base = record(id);
  return { ...base, link: { ...base.link, releasedAt: ago(2) } };
};

function feedOf(
  threads: ReadonlyArray<CoordinatorThreadRecord>,
  kind: "live" | "lost" = "live",
  counts = { waitsForYou: 0, toReview: 0 },
): SettledFeed {
  return {
    kind,
    receivedAt: NOW,
    snapshot: {
      coordinatorThreadId: COORDINATOR,
      sources: [],
      threads,
      calls: { open: [], reviewedToday: [], implementationToday: [], counts },
    } as unknown as CoordinatorSnapshot,
  };
}

describe("runMarkSummary", () => {
  it("gives each overseen run its mark, most urgent first, and counts each kind", () => {
    const summary = runMarkSummary(
      feedOf([
        record("normal"),
        paused("paused"),
        stale("stale"),
        needsYou("needs"),
        record("silent-stage", {
          stage: fact(
            { stage: "testing", step: null, stageSource: "dispatch" },
            { observedAt: ago(10), budgetSeconds: 60 },
          ),
        }),
        released("released"),
      ]),
      NOW,
    );
    expect(summary).toEqual({
      marks: ["needs-you", "stale", "stale", "paused", "normal"],
      overflow: 0,
      runs: 5,
      needsYou: 1,
      stale: 2,
      paused: 1,
    });
  });

  it("counts the runs linked servers report, as the desk does", () => {
    const feed = feedOf([record("local")]);
    const remote = (threadId: string, waitingOn: string | null) => ({ threadId, waitingOn });
    const summary = runMarkSummary(
      {
        ...feed,
        snapshot: {
          ...feed.snapshot,
          remoteThreads: [remote("asking", "Your merge"), remote("quiet", null)],
        } as unknown as CoordinatorSnapshot,
      },
      NOW,
    );
    expect(summary).toMatchObject({ marks: ["needs-you", "normal", "normal"], runs: 3 });
  });

  it("covers open runs only: closed threads leave and helpers fold into their run", () => {
    const feed = feedOf([
      record("open"),
      record("settled", { settledAt: ago(30) }),
      record("archived-or-done", {
        stage: fact({ stage: "done", step: null, stageSource: "status-tool" }),
      }),
      helperOf("helper", "open"),
      helperOf("orphan", COORDINATOR),
    ]);
    expect(runMarkSummary(feed, NOW)).toEqual({
      marks: ["normal", "normal"],
      overflow: 0,
      runs: 2,
      needsYou: 0,
      stale: 0,
      paused: 0,
    });
    expect(overseenCount(feed)).toBe(2);
  });

  it("counts a reopened thread again", () => {
    expect(overseenCount(feedOf([record("reopened", { settledAt: null })]))).toBe(1);
  });

  it("marks a run as needing the person when a folded helper does", () => {
    const summary = runMarkSummary(
      feedOf([record("run"), helperOf("asks", "run", { group: "needs-you" })]),
      NOW,
    );
    expect(summary).toEqual({
      marks: ["needs-you"],
      overflow: 0,
      runs: 1,
      needsYou: 1,
      stale: 0,
      paused: 0,
    });
  });

  it("leaves out a linked server's thread once it reports done", () => {
    const feed = feedOf([]);
    const remote = (threadId: string, stage: string | null) => ({
      threadId,
      waitingOn: null,
      stage,
    });
    const withRemote = {
      ...feed,
      snapshot: {
        ...feed.snapshot,
        remoteThreads: [
          remote("finished", "done"),
          remote("going", "building"),
          remote("new", null),
        ],
      } as unknown as CoordinatorSnapshot,
    };
    expect(runMarkSummary(withRemote, NOW)).toMatchObject({ marks: ["normal", "normal"], runs: 2 });
    expect(overseenCount(withRemote)).toBe(2);
  });

  it("draws every mark stale, a needs-you run too, once the feed is lost", () => {
    const summary = runMarkSummary(
      feedOf([needsYou("needs"), paused("paused"), record("normal")], "lost"),
      NOW,
    );
    expect(summary.marks).toEqual(["stale", "stale", "stale"]);
    expect(summary).toMatchObject({ runs: 3, needsYou: 0, stale: 3, paused: 0 });
  });

  it("shows nothing for a coordinator with no runs", () => {
    expect(runMarkSummary(feedOf([]), NOW)).toEqual({
      marks: [],
      overflow: 0,
      runs: 0,
      needsYou: 0,
      stale: 0,
      paused: 0,
    });
  });

  it.each([
    [16, 16, 0],
    [17, 16, 1],
    [20, 16, 4],
  ])("draws %i runs as %i bars and +%i", (runs, bars, overflow) => {
    expect(RUN_MARKS_SHOWN).toBe(16);
    const summary = runMarkSummary(
      feedOf(Array.from({ length: runs }, (_, index) => record(`run-${index}`))),
      NOW,
    );
    expect(summary.marks).toHaveLength(bars);
    expect(summary.overflow).toBe(overflow);
    expect(summary.runs).toBe(runs);
  });

  it("keeps a needs-you run among the bars when the list overflows", () => {
    const threads = [
      ...Array.from({ length: 17 }, (_, index) => record(`run-${index}`)),
      needsYou("last"),
    ];
    const summary = runMarkSummary(feedOf(threads), NOW);
    expect(summary.marks[0]).toBe("needs-you");
    expect(summary.overflow).toBe(2);
  });
});

describe("run summaries", () => {
  const summary = (runs: number, needs: number, staleCount: number, pausedCount: number) => ({
    marks: [],
    overflow: 0,
    runs,
    needsYou: needs,
    stale: staleCount,
    paused: pausedCount,
  });

  it.each([
    [summary(9, 1, 1, 1), "9 runs · 1 needs you · 1 stale · 1 paused"],
    [summary(3, 0, 0, 0), "3 runs"],
    [summary(1, 0, 0, 0), "1 run"],
    [summary(5, 2, 0, 3), "5 runs · 2 need you · 3 paused"],
    [summary(4, 0, 2, 0), "4 runs · 2 stale"],
  ])("writes the marks' tooltip, leaving out kinds with none", (input, text) => {
    expect(runMarksTooltip(input)).toBe(text);
  });

  it("names every count in the row's label", () => {
    expect(
      coordinatorRowLabel("Personal", { kind: "runs", summary: summary(9, 1, 1, 1), calls: 2 }),
    ).toBe("Personal, pinned, 9 runs, 1 needs you, 1 stale, 2 calls need you");
    expect(
      coordinatorRowLabel("Personal", { kind: "runs", summary: summary(1, 0, 0, 0), calls: 1 }),
    ).toBe("Personal, pinned, 1 run, 0 need you, 0 stale, 1 call needs you");
  });

  it("leaves the call count out of the label when no count can be vouched for", () => {
    expect(
      coordinatorRowLabel("Personal", { kind: "runs", summary: summary(9, 1, 1, 1), calls: null }),
    ).toBe("Personal, pinned, 9 runs, 1 needs you, 1 stale");
  });

  it.each([
    [{ kind: "loading" }, "Personal, pinned"],
    [{ kind: "empty", calls: 0 }, "Personal, pinned, nothing to oversee"],
    [{ kind: "empty", calls: 1 }, "Personal, pinned, nothing to oversee, 1 call needs you"],
  ] as const)("labels the row for %o", (state, label) => {
    expect(coordinatorRowLabel("Personal", state)).toBe(label);
  });

  it("names the loss time on an unknown row", () => {
    expect(coordinatorRowLabel("Personal", { kind: "lost", since: "13:48" })).toBe(
      "Personal, pinned, unknown since 13:48",
    );
  });

  it("counts only the calls that wait for the person, not those to review", () => {
    expect(callsNeedingYou(feedOf([], "live", { waitsForYou: 1, toReview: 2 }))).toBe(1);
    expect(callsNeedingYou(feedOf([], "live", { waitsForYou: 0, toReview: 3 }))).toBe(0);
    expect(callsBadgeTooltip(1)).toBe("1 of the coordinator's calls needs you");
    expect(callsBadgeTooltip(2)).toBe("2 of the coordinator's calls need you");
  });
});

describe("coordinatorCardRows", () => {
  it("puts needs-you then silent runs above the rest, each newest heard first", () => {
    const rows = coordinatorCardRows(
      feedOf([
        record("old", { lastHeardAt: ago(50) }),
        stale("stale-new", { lastHeardAt: ago(3) }),
        record("never", { lastHeardAt: null }),
        needsYou("needs-old", { lastHeardAt: ago(40) }),
        paused("paused-new", { lastHeardAt: ago(1) }),
        stale("stale-old", { lastHeardAt: ago(30) }),
        needsYou("needs-new", { lastHeardAt: ago(2) }),
        record("new", { lastHeardAt: ago(4) }),
        released("released"),
      ]),
      NOW,
    );
    expect(rows.attention.map((entry) => entry.record.threadId)).toEqual([
      "needs-new",
      "needs-old",
      "stale-new",
      "stale-old",
    ]);
    expect(rows.rest.map((entry) => entry.record.threadId)).toEqual([
      "paused-new",
      "new",
      "old",
      "never",
    ]);
  });
});

describe("coordinatorCardRows with helpers", () => {
  it("lists each run with its helpers folded in and leaves closed threads out", () => {
    const helper = helperOf("helper", "run");
    expect(
      coordinatorCardRows(
        feedOf([record("run"), helper, record("closed", { settledAt: ago(3) })]),
        NOW,
      ),
    ).toEqual({ attention: [], rest: [{ record: record("run"), helpers: [helper] }] });
  });

  it("ranks a run whose helper needs the person with the runs that need a look", () => {
    const asks = helperOf("asks", "waiting-run", { group: "needs-you" });
    const rows = coordinatorCardRows(
      feedOf([record("quiet", { lastHeardAt: ago(1) }), record("waiting-run"), asks]),
      NOW,
    );
    expect(rows).toEqual({
      attention: [{ record: record("waiting-run"), helpers: [asks] }],
      rest: [{ record: record("quiet", { lastHeardAt: ago(1) }), helpers: [] }],
    });
  });
});

describe("coordinatorCardDatum", () => {
  it("shows what a needs-you run waits on, and since when", () => {
    const run = needsYou("needs", {
      waitingOn: fact({ kind: "person", label: "Your merge", since: ago(12) }),
    });
    expect(coordinatorCardDatum(solo(run), feedOf([run]), NOW)).toEqual({
      kind: "waiting",
      label: "Your merge",
      since: ago(12),
    });
  });

  it("shows a silent run's last word", () => {
    const run = stale("stale", { lastHeardAt: ago(47) });
    expect(coordinatorCardDatum(solo(run), feedOf([run]), NOW)).toEqual({
      kind: "no-word",
      since: ago(47),
    });
  });

  it("shows the first known progress mark as pips", () => {
    const run = record("progress", {
      progress: fact([
        { kind: "phases", done: 0, total: 0 },
        { kind: "waves", done: 3, total: 5 },
      ]),
      hold: { until: ahead(60), reason: "later", setBy: "person" },
    });
    expect(coordinatorCardDatum(solo(run), feedOf([run]), NOW)).toEqual({
      kind: "progress",
      done: 3,
      total: 5,
    });
  });

  it("shows a hold's end, then a due time once the hold is over", () => {
    const due = fact({ label: "Status check", dueAt: ahead(45), basis: "coordinator" as const });
    const held = paused("held", {
      hold: { until: ahead(360), reason: "later", setBy: "person" },
      nextExpected: due,
    });
    expect(coordinatorCardDatum(solo(held), feedOf([held]), NOW)).toEqual({
      kind: "hold",
      until: ahead(360),
    });
    const over = record("over", {
      hold: { until: ago(1), reason: "later", setBy: "person" },
      nextExpected: due,
    });
    expect(coordinatorCardDatum(solo(over), feedOf([over]), NOW)).toEqual({
      kind: "due",
      at: ahead(45),
      estimate: true,
    });
  });

  it("marks a measured due time as no estimate, and shows nothing with no datum", () => {
    const measured = record("measured", {
      nextExpected: fact({ label: "Gate", dueAt: ahead(10), basis: "measured" as const }),
    });
    expect(coordinatorCardDatum(solo(measured), feedOf([measured]), NOW)).toEqual({
      kind: "due",
      at: ahead(10),
      estimate: false,
    });
    const bare = record("bare");
    expect(coordinatorCardDatum(solo(bare), feedOf([bare]), NOW)).toEqual({ kind: "none" });
  });

  it("shows a waiting helper's wait on its run's row, ahead of the run going silent", () => {
    const asks = helperOf("asks", "run", {
      group: "needs-you",
      waitingOn: fact({ kind: "person", label: "Pick a schema", since: ago(7) }),
    });
    const expected = { kind: "waiting", label: "Pick a schema", since: ago(7) };
    for (const run of [record("run"), stale("run")]) {
      expect(
        coordinatorCardDatum({ record: run, helpers: [asks] }, feedOf([run, asks]), NOW),
      ).toEqual(expected);
    }
  });

  it("shows every value unknown since it was observed once the feed is lost", () => {
    const run = needsYou("needs", {
      status: fact(
        { threadStatus: "running", update: null, needs: "answer" },
        { observedAt: ago(9), source: "dispatch-feed" },
      ),
      waitingOn: fact({ kind: "person", label: "Your merge", since: ago(12) }),
    });
    expect(coordinatorCardDatum(solo(run), feedOf([run], "lost"), NOW)).toEqual({
      kind: "unknown",
      since: ago(9),
      source: "dispatch-feed",
    });
  });
});

describe("coordinatedMark", () => {
  const live = (threads: ReadonlyArray<CoordinatorThreadRecord>, kind: "live" | "lost" = "live") =>
    ({
      environmentId: ENV,
      coordinatorThreadId: COORDINATOR,
      feed: feedOf(threads, kind),
    }) as const;

  it("is null without a home, on another environment, before a snapshot, or for a thread not overseen", () => {
    const threads = [record("run"), released("gone")];
    const loading: CoordinatorFeed = { kind: "loading" };
    expect(coordinatedMark(null, ENV, ThreadId.make("run"), NOW)).toBeNull();
    expect(
      coordinatedMark(live(threads), EnvironmentId.make("other"), ThreadId.make("run"), NOW),
    ).toBeNull();
    expect(
      coordinatedMark(
        { environmentId: ENV, coordinatorThreadId: COORDINATOR, feed: loading },
        ENV,
        ThreadId.make("run"),
        NOW,
      ),
    ).toBeNull();
    expect(coordinatedMark(live(threads), ENV, ThreadId.make("unknown"), NOW)).toBeNull();
    expect(coordinatedMark(live(threads), ENV, ThreadId.make("gone"), NOW)).toBeNull();
  });

  it.each([
    [record("run"), { mark: "normal", warning: false, staleSince: null }],
    [paused("run"), { mark: "paused", warning: false, staleSince: null }],
    [needsYou("run"), { mark: "needs-you", warning: true, staleSince: null }],
    [stale("run", { lastHeardAt: ago(47) }), { mark: "stale", warning: true, staleSince: ago(47) }],
  ])("marks a coordinated thread and tints it when it needs a look", (run, expected) => {
    expect(coordinatedMark(live([run]), ENV, ThreadId.make("run"), NOW)).toEqual(expected);
  });

  it("reads a silent run with no last word as silent since its status", () => {
    const run = stale("run", { lastHeardAt: null, status: fact(null, { observedAt: ago(30) }) });
    expect(coordinatedMark(live([run]), ENV, ThreadId.make("run"), NOW)?.staleSince).toBe(ago(30));
  });

  it("answers for a folded helper's own thread and not for a closed one", () => {
    const threads = [
      record("run"),
      helperOf("helper", "run"),
      helperOf("asks", "run", { group: "needs-you" }),
      helperOf("finished-helper", "run", { settledAt: ago(3) }),
      record("closed", { settledAt: ago(3) }),
    ];
    expect(coordinatedMark(live(threads), ENV, ThreadId.make("helper"), NOW)).toEqual({
      mark: "normal",
      warning: false,
      staleSince: null,
    });
    expect(coordinatedMark(live(threads), ENV, ThreadId.make("asks"), NOW)).toEqual({
      mark: "needs-you",
      warning: true,
      staleSince: null,
    });
    expect(coordinatedMark(live(threads), ENV, ThreadId.make("finished-helper"), NOW)).toBeNull();
    expect(coordinatedMark(live(threads), ENV, ThreadId.make("closed"), NOW)).toBeNull();
  });

  it("marks every coordinated thread stale on a lost feed", () => {
    expect(coordinatedMark(live([record("run")], "lost"), ENV, ThreadId.make("run"), NOW)).toEqual({
      mark: "stale",
      warning: true,
      staleSince: ago(5),
    });
  });
});
