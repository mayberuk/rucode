import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  BoardRow,
  BoardSegment,
  CoordinatorSnapshot,
  CoordinatorThreadRecord,
  Fact,
} from "@t3tools/contracts/coordinator";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  axisPercent,
  boardAxis,
  boardRefreshDelay,
  boardRowMark,
  boardSince,
  chooseBoardEnvironment,
  coordinatorBoardSearchFromUrl,
  dueMark,
  groupBoardEntries,
  joinBoardRows,
  labelFits,
  segmentGeometry,
  stageShade,
} from "./coordinatorBoard.logic";
import type { CoordinatorHome, SettledFeed } from "./coordinatorView.logic";

vi.mock("@t3tools/client-runtime/clock", () => ({ toServerClock: vi.fn() }));

const HOUR = 3_600_000;
const MINUTE = 60_000;
const at = (hours: number, minutes: number) => new Date(2026, 11, 14, hours, minutes);
const iso = (hours: number, minutes: number) => at(hours, minutes).toISOString();
const NOW = at(13, 48);
const SINCE = at(7, 48);

const ENV = EnvironmentId.make("environment-devbox");
const OTHER = EnvironmentId.make("environment-laptop");
const COORDINATOR = ThreadId.make("thread-coordinator");

describe("coordinatorBoardSearchFromUrl", () => {
  it("trims the environment", () => {
    expect(coordinatorBoardSearchFromUrl({ environment: "  environment-devbox " })).toEqual({
      environment: "environment-devbox",
    });
  });

  it("keeps at most 200 characters", () => {
    const result = coordinatorBoardSearchFromUrl({ environment: "e".repeat(201) });
    expect(result.environment).toBe("e".repeat(200));
  });

  it.each([
    ["missing", {}],
    ["blank", { environment: "   " }],
    ["an object", { environment: { id: "x" } }],
    ["a boolean", { environment: true }],
    ["a non-finite number", { environment: Number.POSITIVE_INFINITY }],
  ])("returns the key explicitly as undefined when it is %s", (_name, raw) => {
    const result = coordinatorBoardSearchFromUrl(raw);
    expect(result).toEqual({ environment: undefined });
    expect(Object.keys(result)).toEqual(["environment"]);
  });

  it("reads a number the URL parser produced as its text", () => {
    expect(coordinatorBoardSearchFromUrl({ environment: 42 })).toEqual({ environment: "42" });
  });
});

describe("chooseBoardEnvironment", () => {
  const home: CoordinatorHome = {
    environmentId: OTHER,
    coordinatorThreadId: COORDINATOR,
    feed: { kind: "loading" },
  };

  it("takes the searched environment while it is connected", () => {
    expect(chooseBoardEnvironment("environment-devbox", [ENV, OTHER], home)).toBe(ENV);
  });

  it("falls back to the coordinator's home when the searched environment is not connected", () => {
    expect(chooseBoardEnvironment("environment-devbox", [OTHER], home)).toBe(OTHER);
  });

  it("uses the home when nothing is searched", () => {
    expect(chooseBoardEnvironment(undefined, [ENV, OTHER], home)).toBe(OTHER);
  });

  it("has no environment without a search match or a home", () => {
    expect(chooseBoardEnvironment("environment-devbox", [OTHER], null)).toBeNull();
    expect(chooseBoardEnvironment(undefined, [], null)).toBeNull();
  });
});

describe("boardSince", () => {
  it("is six hours before now", () => {
    expect(boardSince(NOW)).toBe(SINCE.toISOString());
  });
});

describe("boardRefreshDelay", () => {
  const clientNow = 1_000_000;

  it("lets the first read start at once", () => {
    expect(boardRefreshDelay(null, clientNow)).toBe(0);
  });

  it("waits out the rest of 30 seconds after a read 10 seconds ago", () => {
    expect(boardRefreshDelay(clientNow - 10_000, clientNow)).toBe(20_000);
  });

  it("allows a read exactly 30 seconds after the last, and any time after", () => {
    expect(boardRefreshDelay(clientNow - 30_000, clientNow)).toBe(0);
    expect(boardRefreshDelay(clientNow - 45_000, clientNow)).toBe(0);
  });

  it("holds a read one millisecond short of 30 seconds", () => {
    expect(boardRefreshDelay(clientNow - 29_999, clientNow)).toBe(1);
  });
});

describe("boardAxis", () => {
  const axisFor = (dueMs: ReadonlyArray<number> = []) =>
    boardAxis({ sinceMs: SINCE.getTime(), nowMs: NOW.getTime(), dueMs });

  it("starts at since and ends an hour after now when nothing is due later", () => {
    const axis = axisFor();
    expect(axis.startMs).toBe(SINCE.getTime());
    expect(axis.endMs).toBe(at(14, 48).getTime());
    expect(axis.nowMs).toBe(NOW.getTime());
  });

  it("extends to the latest due time within 12 hours", () => {
    expect(axisFor([at(15, 0).getTime(), at(16, 0).getTime(), at(14, 0).getTime()]).endMs).toBe(
      at(16, 0).getTime(),
    );
  });

  it("includes a due time exactly 12 hours ahead and ignores one a millisecond later", () => {
    const limit = NOW.getTime() + 12 * HOUR;
    expect(axisFor([limit]).endMs).toBe(limit);
    expect(axisFor([limit + 1]).endMs).toBe(at(14, 48).getTime());
  });

  it("never ends before an hour after now, even when every due time is sooner", () => {
    expect(axisFor([at(13, 50).getTime(), at(14, 48).getTime() - 1]).endMs).toBe(
      at(14, 48).getTime(),
    );
  });

  it("ignores a due time that is not a number", () => {
    expect(axisFor([Number.NaN]).endMs).toBe(at(14, 48).getTime());
  });

  it("puts a tick on every whole hour between since and the end", () => {
    const hours = axisFor().ticks.map((tick) => new Date(tick));
    expect(hours.map((tick) => tick.getHours())).toEqual([8, 9, 10, 11, 12, 13, 14]);
    expect(hours.every((tick) => tick.getMinutes() === 0)).toBe(true);
  });

  it("ticks up to a due time that falls on the hour", () => {
    const ticks = axisFor([at(16, 0).getTime()]).ticks.map((tick) => new Date(tick).getHours());
    expect(ticks.at(-1)).toBe(16);
  });

  it("starts the ticks at since itself when since is on the hour", () => {
    const axis = boardAxis({ sinceMs: at(8, 0).getTime(), nowMs: at(14, 0).getTime(), dueMs: [] });
    expect(new Date(axis.ticks[0] ?? 0).getHours()).toBe(8);
    expect(axis.ticks).toHaveLength(8);
  });
});

describe("axisPercent", () => {
  const axis = boardAxis({ sinceMs: SINCE.getTime(), nowMs: NOW.getTime(), dueMs: [] });

  it("maps since to 0 and the end to 100", () => {
    expect(axisPercent(axis, axis.startMs)).toBe(0);
    expect(axisPercent(axis, axis.endMs)).toBe(100);
  });

  it("puts now six hours into a seven hour axis", () => {
    expect(axisPercent(axis, axis.nowMs)).toBeCloseTo((6 / 7) * 100, 6);
  });
});

describe("segmentGeometry", () => {
  const axis = boardAxis({ sinceMs: SINCE.getTime(), nowMs: NOW.getTime(), dueMs: [] });
  const segment = (from: string, to: string | null, kind: BoardSegment["kind"] = "stage") =>
    ({ kind, stage: kind === "stage" ? "building" : null, from, to }) satisfies BoardSegment;

  it("places a segment by its start and length on the axis", () => {
    const geometry = segmentGeometry(segment(iso(9, 0), iso(10, 0)), axis);
    expect(geometry?.leftPercent).toBeCloseTo((72 / 420) * 100, 6);
    expect(geometry?.widthPercent).toBeCloseTo((60 / 420) * 100, 6);
    expect(geometry?.fromMs).toBe(at(9, 0).getTime());
    expect(geometry?.toMs).toBe(at(10, 0).getTime());
  });

  it("ends an open segment at now", () => {
    const geometry = segmentGeometry(segment(iso(12, 0), null), axis);
    expect(geometry?.widthPercent).toBeCloseTo((108 / 420) * 100, 6);
    expect(geometry?.toMs).toBe(NOW.getTime());
  });

  it("clips a segment that starts before the axis, keeping its real start", () => {
    const geometry = segmentGeometry(segment(iso(6, 0), iso(8, 48)), axis);
    expect(geometry?.leftPercent).toBe(0);
    expect(geometry?.widthPercent).toBeCloseTo((60 / 420) * 100, 6);
    expect(geometry?.fromMs).toBe(at(6, 0).getTime());
  });

  it("clips a segment that runs past the end of the axis", () => {
    const geometry = segmentGeometry(segment(iso(13, 48), iso(18, 0), "expected"), axis);
    expect(geometry?.leftPercent).toBeCloseTo((360 / 420) * 100, 6);
    expect(geometry?.widthPercent).toBeCloseTo((60 / 420) * 100, 6);
  });

  it("draws nothing for a segment wholly outside the axis", () => {
    expect(segmentGeometry(segment(iso(5, 0), iso(7, 48)), axis)).toBeNull();
    expect(segmentGeometry(segment(iso(14, 48), iso(16, 0), "expected"), axis)).toBeNull();
  });

  it("draws nothing for an empty or backwards segment", () => {
    expect(segmentGeometry(segment(iso(10, 0), iso(10, 0)), axis)).toBeNull();
    expect(segmentGeometry(segment(iso(11, 0), iso(10, 0)), axis)).toBeNull();
  });

  it("draws nothing for an open segment that starts after now", () => {
    expect(segmentGeometry(segment(iso(14, 0), null, "expected"), axis)).toBeNull();
  });

  it("draws nothing for a time that does not parse", () => {
    expect(segmentGeometry(segment("not a time", iso(10, 0)), axis)).toBeNull();
  });
});

describe("dueMark", () => {
  const axis = boardAxis({ sinceMs: SINCE.getTime(), nowMs: NOW.getTime(), dueMs: [] });

  it("places a due time inside the axis", () => {
    const mark = dueMark({ at: iso(14, 20), label: "Test run" }, axis);
    expect(mark?.atMs).toBe(at(14, 20).getTime());
    expect(mark?.leftPercent).toBeCloseTo((392 / 420) * 100, 6);
  });

  it("keeps the two ends of the axis and drops anything outside", () => {
    expect(dueMark({ at: SINCE.toISOString(), label: "a" }, axis)?.leftPercent).toBe(0);
    expect(dueMark({ at: iso(14, 48), label: "a" }, axis)?.leftPercent).toBe(100);
    expect(dueMark({ at: iso(7, 47), label: "a" }, axis)).toBeNull();
    expect(dueMark({ at: iso(14, 49), label: "a" }, axis)).toBeNull();
  });

  it("has no mark without a due time or with one that does not parse", () => {
    expect(dueMark(null, axis)).toBeNull();
    expect(dueMark({ at: "soon", label: "a" }, axis)).toBeNull();
  });
});

describe("labelFits", () => {
  it("fits a label whose text and padding fit the segment, and not one pixel less", () => {
    // "Building": 8 characters at 6.5px plus 12px of padding.
    expect(labelFits("Building", 64)).toBe(true);
    expect(labelFits("Building", 63.9)).toBe(false);
  });

  it("counts a wide character as wider than a Latin one", () => {
    expect(labelFits("構築", 36)).toBe(true);
    expect(labelFits("構築", 35.9)).toBe(false);
  });

  it("fits nothing in a lane that has no width yet", () => {
    expect(labelFits("Done", 0)).toBe(false);
  });
});

describe("stageShade", () => {
  it.each([
    ["exploring", 0],
    ["planning", 0],
    ["building", 1],
    ["testing", 2],
    ["in-review", 3],
    ["ready-to-merge", 4],
    ["shipping", 5],
    ["blocked", 0],
    ["paused", 0],
    ["fixing", 2],
    ["done", 5],
  ] as const)("shades %s as step %i of the track", (stage, shade) => {
    expect(stageShade(stage)).toBe(shade);
  });

  it("shades a segment with no stage as the first step", () => {
    expect(stageShade(null)).toBe(0);
  });
});

const fact = <A>(value: A): Fact<A> => ({
  value,
  source: "rucode-events",
  observedAt: iso(13, 47),
  budgetSeconds: null,
});
const emptyFact = fact(null);

const record = (id: string, over: Partial<CoordinatorThreadRecord> = {}) =>
  ({
    threadId: ThreadId.make(id),
    projectId: ProjectId.make("project-1"),
    title: id,
    link: {
      threadId: ThreadId.make(id),
      overseerThreadId: COORDINATOR,
      reason: "dispatch-driver",
      createdAt: iso(9, 0),
      createdBy: "auto",
      releasedAt: null,
    },
    provider: emptyFact,
    helpers: emptyFact,
    status: fact({ threadStatus: "running", update: null, needs: "nothing" }),
    stage: fact({ stage: "building", step: null, stageSource: "dispatch" }),
    health: "ok",
    group: "on-track",
    waitingOn: emptyFact,
    nextExpected: emptyFact,
    spend: fact({
      usd: 1,
      ceilingUsd: null,
      ceilingSource: null,
      driverUsd: 1,
      helpersUsd: 0,
      unpricedTurns: 0,
    }),
    run: emptyFact,
    progress: fact([]),
    pullRequests: fact([]),
    stageClaim: null,
    hold: null,
    lastHeardAt: iso(13, 40),
    ...over,
  }) satisfies CoordinatorThreadRecord;

const boardRow = (id: string, group: BoardRow["group"]): BoardRow => ({
  threadId: ThreadId.make(id),
  title: id,
  projectId: ProjectId.make("project-1"),
  group,
  segments: [],
  due: null,
  spend: fact({
    usd: 1,
    ceilingUsd: null,
    ceilingSource: null,
    driverUsd: 1,
    helpersUsd: 0,
    unpricedTurns: 0,
  }),
});

describe("joinBoardRows", () => {
  it("pairs each row with the snapshot record of the same thread, in row order", () => {
    const a = record("thread-a");
    const b = record("thread-b");
    const entries = joinBoardRows(
      [boardRow("thread-b", "on-track"), boardRow("thread-a", "on-track")],
      [a, b],
    );
    expect(entries.map(({ row, record: joined }) => [row.threadId, joined?.threadId])).toEqual([
      ["thread-b", "thread-b"],
      ["thread-a", "thread-a"],
    ]);
    expect(entries[0]?.record).toBe(b);
  });

  it("pairs a row whose thread is not in the snapshot with no record", () => {
    const entries = joinBoardRows(
      [boardRow("thread-a", "on-track"), boardRow("thread-gone", "on-track")],
      [record("thread-a")],
    );
    expect(entries[0]?.record?.threadId).toBe("thread-a");
    expect(entries[1]?.record).toBeNull();
  });

  it("joins nothing when the board has no rows", () => {
    expect(joinBoardRows([], [record("thread-a")])).toEqual([]);
  });
});

describe("groupBoardEntries", () => {
  it("orders groups Needs you, Watching, On track, Paused, Done and drops empty ones", () => {
    const rows = [
      boardRow("done-1", "done"),
      boardRow("track-1", "on-track"),
      boardRow("needs-1", "needs-you"),
      boardRow("paused-1", "paused"),
      boardRow("track-2", "on-track"),
    ];
    const groups = groupBoardEntries(joinBoardRows(rows, []));
    expect(
      groups.map(({ group, entries }) => [group, entries.map(({ row }) => row.threadId)]),
    ).toEqual([
      ["needs-you", ["needs-1"]],
      ["on-track", ["track-1", "track-2"]],
      ["paused", ["paused-1"]],
      ["done", ["done-1"]],
    ]);
  });

  it("groups by the board row's group, not the snapshot record's", () => {
    const groups = groupBoardEntries(
      joinBoardRows([boardRow("thread-a", "watching")], [record("thread-a", { group: "done" })]),
    );
    expect(groups.map(({ group }) => group)).toEqual(["watching"]);
  });
});

describe("boardRowMark", () => {
  const snapshot = (): CoordinatorSnapshot => ({
    generatedAt: iso(13, 47),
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
    cacheWindow: emptyFact,
    nextBatchAt: null,
    pendingBatch: 0,
    watches: [],
    grant: [],
    standingOrders: [],
    host: emptyFact,
    spend: emptyFact,
    modelMix: emptyFact,
    flags: { open: 0, latest: [] },
    lastWake: null,
    delegate: emptyFact,
  });
  const live: SettledFeed = { kind: "live", snapshot: snapshot(), receivedAt: NOW };
  const lost: SettledFeed = { kind: "lost", snapshot: snapshot(), receivedAt: NOW };
  const entry = (joined: CoordinatorThreadRecord | null) => ({
    row: boardRow("thread-a", "on-track"),
    record: joined,
  });

  it("flags a needs-you record", () => {
    expect(boardRowMark(entry(record("thread-a", { group: "needs-you" })), live, NOW)).toBe(
      "needs-you",
    );
  });

  it("marks a record whose health is stale", () => {
    expect(boardRowMark(entry(record("thread-a", { health: "stale" })), live, NOW)).toBe("stale");
  });

  it("marks every record stale while the feed is lost", () => {
    expect(boardRowMark(entry(record("thread-a")), lost, NOW)).toBe("stale");
  });

  it("leaves a healthy, paused or on-track record unmarked", () => {
    expect(boardRowMark(entry(record("thread-a")), live, NOW)).toBeNull();
    expect(boardRowMark(entry(record("thread-a", { group: "paused" })), live, NOW)).toBeNull();
  });

  it("never marks a row that has no snapshot record", () => {
    expect(boardRowMark(entry(null), live, NOW)).toBeNull();
    expect(boardRowMark(entry(null), lost, NOW)).toBeNull();
  });
});

describe("minutes", () => {
  it("keeps the helper arithmetic honest", () => {
    expect(at(14, 48).getTime() - NOW.getTime()).toBe(HOUR);
    expect(NOW.getTime() - SINCE.getTime()).toBe(360 * MINUTE);
  });
});
