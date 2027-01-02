import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  CoordinatorThreadRecord,
  DispatchRunView,
  Fact,
} from "@t3tools/contracts/coordinator";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import { budgetChanges } from "./budgetWatch.ts";

const now = Date.parse("2026-12-13T10:30:00.000Z");
const at = (seconds: number) => DateTime.formatIso(DateTime.makeUnsafe(now + seconds * 1000));
const driver = ThreadId.make("thread:driver");
const coordinator = ThreadId.make("thread:coordinator");
const fact = <A>(value: A | null, source: Fact<A>["source"] = "rucode-events"): Fact<A> => ({
  value,
  source,
  observedAt: at(0),
  budgetSeconds: null,
});

const record = (overrides: Partial<CoordinatorThreadRecord> = {}): CoordinatorThreadRecord => ({
  threadId: driver,
  projectId: ProjectId.make("project:rucode"),
  title: "Driver",
  link: {
    threadId: driver,
    overseerThreadId: coordinator,
    reason: "marked-by-person",
    createdAt: at(-3600),
    createdBy: "person",
    releasedAt: null,
  },
  provider: fact({ providerKind: "claudeAgent", model: null }),
  helpers: fact({ claude: 0, codex: 0 }),
  status: fact({ threadStatus: "running", update: null, needs: "nothing" }, "status-tool"),
  stage: fact({ stage: "building", step: null, stageSource: "coordinator" }, "coordinator"),
  health: "ok",
  group: "on-track",
  waitingOn: fact(null),
  nextExpected: fact(null),
  spend: fact(null, "usage-pricing"),
  run: fact(null, "dispatch-feed"),
  progress: fact([], "dispatch-feed"),
  pullRequests: fact([]),
  stageClaim: null,
  hold: null,
  lastHeardAt: at(0),
  ...overrides,
});

const run = (overrides: Partial<DispatchRunView> = {}): DispatchRunView => ({
  run: "r-1",
  part: "coord-core",
  initiative: null,
  wave: 5,
  dir: "/work/sidebar",
  role: "wave-run",
  state: "settled",
  phases: { total: 2, passed: 1, failed: 1 },
  lastRowAt: at(-60),
  everySeconds: 60,
  outcome: "failed",
  gate: null,
  openDecisions: [],
  resolvedDecisions: [],
  silenceConfirmed: null,
  ...overrides,
});
const budget = {
  highMinutes: 60,
  highUsd: 20,
  activeMinutes: 60,
  spentUsd: 10,
  finishedShare: 0.25,
};
const changes = (after: CoordinatorThreadRecord, before?: CoordinatorThreadRecord) =>
  budgetChanges(before ? [before] : [], [after], now);

describe("driver budget changes", () => {
  it("reports both overruns in one notice and ignores continued overruns", () => {
    const over = record({ budget: { ...budget, activeMinutes: 70, spentUsd: 22.5 } });
    expect(changes(over, record({ budget }))).toEqual([
      {
        threadId: driver,
        what: "past-plan",
        detail: "over plan by 10 min and $2.50 ($22.50 spent since the chat began)",
      },
    ]);
    expect(changes(record({ budget: { ...over.budget!, activeMinutes: 90 } }), over)).toEqual([]);
    expect(changes(record())).toEqual([]);
    expect(changes(record({ budget: { ...budget, highMinutes: null, highUsd: null } }))).toEqual(
      [],
    );
  });

  it("requires at least half spent and a gap of at least 25 points", () => {
    expect(changes(record({ budget })).map((change) => change.what)).toEqual(["spending-faster"]);
    expect(changes(record({ budget: { ...budget, spentUsd: 9.99, finishedShare: 0 } }))).toEqual(
      [],
    );
    expect(changes(record({ budget: { ...budget, finishedShare: 0.251 } }))).toEqual([]);
  });

  it("counts a stopped driver after ten minutes, excluding a live run, a wait and a recent hold", () => {
    const idle = record({
      status: {
        ...fact({ threadStatus: "idle", needs: "nothing" as const, update: null }),
        observedAt: at(-600),
      },
      lastHeardAt: at(-600),
    });
    expect(changes(idle).map((change) => change.what)).toEqual(["nobody"]);
    const expectedAt = (seconds: number) => ({
      ...idle,
      nextExpected: fact({
        label: "Check results",
        dueAt: at(seconds),
        basis: "reported" as const,
      }),
    });
    expect(changes(expectedAt(1200))).toEqual([]);
    expect(changes(expectedAt(-599))).toEqual([]);
    expect(changes(expectedAt(-600)).map((change) => change.what)).toEqual(["nobody"]);
    const farCheck = expectedAt(7 * 3600);
    expect(changes(farCheck).map((change) => change.what)).toEqual(["nobody"]);
    expect(budgetChanges([], [farCheck], now + 2 * 3600_000).map((change) => change.what)).toEqual([
      "nobody",
    ]);
    expect(changes({ ...idle, lastHeardAt: at(-599) })).toEqual([]);
    expect(
      changes({ ...idle, hold: { until: at(-599), reason: "wait", setBy: "person" } }),
    ).toEqual([]);
    expect(changes({ ...idle, run: fact(run({ state: "open", lastRowAt: at(-700) })) })).toEqual(
      [],
    );
    expect(
      changes({ ...idle, waitingOn: fact({ kind: "person", label: "review", since: at(-700) }) }),
    ).toEqual([]);
  });

  it("does not report nobody for a paused driver", () => {
    const paused = record({
      stage: {
        ...fact({ stage: "paused" as const, step: null, stageSource: "coordinator" as const }),
        observedAt: at(-3600),
      },
      status: {
        ...fact({ threadStatus: "idle", needs: "nothing" as const, update: null }, "status-tool"),
        observedAt: at(-3600),
      },
      lastHeardAt: at(-3600),
    });
    expect(changes(paused)).toEqual([]);
  });

  it("lets a driver that said done or merged everything rest, and not one that went on", () => {
    const idle = record({
      stage: {
        ...fact({ stage: "building" as const, step: null, stageSource: "status-tool" as const }),
        observedAt: at(-3600),
      },
      status: {
        ...fact({ threadStatus: "idle", needs: "nothing" as const, update: null }),
        observedAt: at(-3600),
      },
      lastHeardAt: at(-1800),
    });
    const said = (time: string): CoordinatorThreadRecord["stageClaim"] => ({
      stage: "done",
      by: "status-tool",
      at: time,
      missing: "done-needs-evidence",
    });
    const request = (state: "open" | "merged", mergedAt: string | null) => ({
      number: 1,
      title: "Part",
      repository: "owner/repo",
      state,
      mergedAt,
      checks: "passing" as const,
      url: "https://example.com/1",
    });
    const alarms = (patch: Partial<CoordinatorThreadRecord>) =>
      changes({ ...idle, ...patch }).map((change) => change.what);
    expect(alarms({ stageClaim: said(at(-1800)) })).toEqual([]);
    expect(alarms({ stageClaim: said(at(-7200)) })).toEqual(["nobody"]);
    const merged = request("merged", at(-1800));
    expect(alarms({ pullRequests: fact([merged]) })).toEqual([]);
    expect(alarms({ pullRequests: fact([merged, request("open", null)]) })).toEqual(["nobody"]);
    expect(alarms({ pullRequests: fact([request("merged", at(-7200))]) })).toEqual(["nobody"]);
  });

  it("reports ready work after thirty minutes until the last open request merges", () => {
    const ready = record({
      stage: {
        ...fact({ stage: "ready-to-merge" as const, step: null, stageSource: "dispatch" as const }),
        observedAt: at(-1800),
      },
    });
    const merged = {
      number: 1,
      title: "Part",
      repository: "owner/repo",
      state: "merged" as const,
      checks: "passing" as const,
      url: "https://example.com/1",
    };
    expect(changes(ready).map((change) => change.what)).toEqual(["unmerged"]);
    expect(changes({ ...ready, stage: { ...ready.stage, observedAt: at(-1799) } })).toEqual([]);
    expect(changes({ ...ready, pullRequests: fact([merged]) })).toEqual([]);
    expect(
      changes({ ...ready, pullRequests: fact([merged, { ...merged, number: 2, state: "open" }]) }),
    ).toHaveLength(1);
    // The report came at -1800: once its request merged, one linked later is other work.
    const landed = { ...merged, mergedAt: at(-600) };
    const later = { ...merged, number: 2, state: "open" as const, linkedAt: at(-300) };
    expect(changes({ ...ready, pullRequests: fact([landed, later]) })).toEqual([]);
    expect(
      changes({ ...ready, pullRequests: fact([landed, { ...later, linkedAt: at(-1900) }]) }),
    ).toHaveLength(1);
    expect(changes({ ...ready, pullRequests: fact([later]) })).toHaveLength(1);
    // An earlier part merged before the report, so the late request may be the reported one.
    const earlier = { ...merged, mergedAt: at(-3600) };
    expect(changes({ ...ready, pullRequests: fact([earlier, later]) })).toHaveLength(1);
  });

  it("needs two different gates failing the same check on the same part", () => {
    const failed = (id: string, check: string, part = "core") =>
      record({
        run: fact(
          run({
            run: id,
            part,
            role: "gate",
            gate: { outcome: "failed", revision: "abc", failed: [check], reused: false },
          }),
        ),
      });
    const first = failed("a", "lint");
    expect(changes(first, first)).toEqual([]);
    expect(changes(failed("b", "unit"), first)).toEqual([]);
    expect(changes(failed("b", "lint", "other"), first)).toEqual([]);
    expect(changes(failed("b", "lint"), first).map((change) => change.what)).toEqual([
      "check-twice",
    ]);
  });
});
