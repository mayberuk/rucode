// oxlint-disable effecttsgo/global-date -- Tests build the Date values the pure rules take as their clock.
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  CoordinatorStage,
  CoordinatorThreadRecord,
  DispatchRunView,
  Fact,
  StageValue,
} from "@t3tools/contracts/coordinator";
import { describe, expect, it } from "vite-plus/test";

import { isRunFinished } from "./runs.ts";
import { acceptStage, stageFromDispatch, stageTrackPosition, threadGroup } from "./stages.ts";

const now = new Date("2026-12-13T10:00:00.000Z");
const iso = (secondsFromNow: number) =>
  new Date(now.getTime() + secondsFromNow * 1000).toISOString();

describe("isRunFinished", () => {
  it.each([
    ["settled with an active stage", iso(-1), "building", "coordinator", true],
    ["settled with a dispatch merge", iso(-1), "done", "dispatch", true],
    ["settled with no stage", iso(-1), null, "coordinator", true],
    ["reopened with no stage", null, null, "coordinator", false],
    ["legacy record with no stage", undefined, null, "coordinator", false],
    ["legacy record marked done", undefined, "done", "status-tool", true],
    ["coordinator marked done", null, "done", "coordinator", true],
    ["dispatch part merged", null, "done", "dispatch", false],
    ["coordinator marked building", null, "building", "coordinator", false],
  ] as const)("%s", (_name, settledAt, stage, stageSource, expected) => {
    expect(
      isRunFinished({
        ...(settledAt === undefined ? {} : { settledAt }),
        stage: {
          value: stage === null ? null : { stage, stageSource, step: null },
          source: "rucode-events",
          observedAt: iso(0),
          budgetSeconds: null,
        },
      }),
    ).toBe(expected);
  });
});

describe("stageTrackPosition", () => {
  it.each([
    ["exploring", 0, null],
    ["planning", 0, null],
    ["building", 1, null],
    ["testing", 2, null],
    ["in-review", 3, null],
    ["ready-to-merge", 4, null],
    ["shipping", 5, null],
    ["blocked", 0, "blocked"],
    ["fixing", 2, "fixing"],
    ["paused", 0, "paused"],
    ["done", 5, "done"],
  ] as const)("places %s at index %i with overlay %s", (stage, index, overlay) => {
    expect(stageTrackPosition(stage)).toEqual({ index, of: 6, overlay });
  });
});

const runView = (overrides: Partial<DispatchRunView> = {}): DispatchRunView => ({
  run: "r-1",
  part: "core",
  initiative: null,
  wave: 3,
  dir: "/repo/wt",
  role: "wave-run",
  state: "open",
  phases: { total: 5, passed: 2, failed: 0 },
  lastRowAt: iso(-5),
  everySeconds: 60,
  outcome: null,
  gate: null,
  openDecisions: [],
  resolvedDecisions: [],
  silenceConfirmed: null,
  ...overrides,
});

const gateOutcome = (outcome: "passed" | "failed" | "blocked" | "cancelled") => ({
  outcome,
  revision: "abc1234",
  failed: [],
  reused: false,
});

const fromDispatch = (stage: CoordinatorStage, step: string | null = null): StageValue => ({
  stage,
  step,
  stageSource: "dispatch",
});

describe("stageFromDispatch", () => {
  it("maps an open wave run with no failed phase to building with the wave and phase progress", () => {
    expect(stageFromDispatch(runView())).toEqual(fromDispatch("building", "step 3 · 2 of 5 tasks"));
  });

  it("treats a silent wave run like an open one, since silence is shown by freshness", () => {
    expect(stageFromDispatch(runView({ state: "silent" }))?.stage).toBe("building");
  });

  it("maps an open wave run with a failed phase to fixing", () => {
    expect(stageFromDispatch(runView({ phases: { total: 5, passed: 2, failed: 1 } }))).toEqual(
      fromDispatch("fixing"),
    );
  });

  it("maps a wave run settled as awaiting-gate to testing", () => {
    expect(stageFromDispatch(runView({ state: "settled", outcome: "awaiting-gate" }))).toEqual(
      fromDispatch("testing"),
    );
  });

  it.each(["open", "silent"] as const)("maps a %s gate to testing", (state) => {
    expect(stageFromDispatch(runView({ role: "gate", state }))).toEqual(fromDispatch("testing"));
  });

  it("maps a passed gate-settled to ready-to-merge with source dispatch", () => {
    expect(
      stageFromDispatch(runView({ role: "gate", state: "settled", gate: gateOutcome("passed") })),
    ).toEqual(fromDispatch("ready-to-merge"));
  });

  it("maps a failed gate-settled to fixing", () => {
    expect(
      stageFromDispatch(runView({ role: "gate", state: "settled", gate: gateOutcome("failed") })),
    ).toEqual(fromDispatch("fixing"));
  });

  it("maps a blocked gate-settled to blocked", () => {
    expect(
      stageFromDispatch(runView({ role: "gate", state: "settled", gate: gateOutcome("blocked") })),
    ).toEqual(fromDispatch("blocked"));
  });

  it.each(["failed", "aborted"])("maps a run settled %s to blocked", (outcome) => {
    expect(stageFromDispatch(runView({ state: "settled", outcome }))).toEqual(
      fromDispatch("blocked"),
    );
  });

  it("maps a merged part to done", () => {
    expect(stageFromDispatch(runView({ state: "settled", outcome: "part-merged" }))).toEqual(
      fromDispatch("done"),
    );
  });

  it("maps a cancelled gate, and a settled run with no outcome, to no stage", () => {
    expect(
      stageFromDispatch(
        runView({ role: "gate", state: "settled", gate: gateOutcome("cancelled") }),
      ),
    ).toBeNull();
    expect(stageFromDispatch(runView({ role: "gate", state: "settled", gate: null }))).toBeNull();
    expect(stageFromDispatch(runView({ state: "settled", outcome: null }))).toBeNull();
  });

  it.each([
    ["needs a person", { id: "d1", kind: "scope", personOnly: null, needsPerson: true }],
    ["is person-only", { id: "d2", kind: "secret", personOnly: "secret", needsPerson: false }],
  ] as const)(
    "maps an open decision that %s to blocked, over the run's own state",
    (_n, decision) => {
      expect(stageFromDispatch(runView({ openDecisions: [decision] }))).toEqual(
        fromDispatch("blocked"),
      );
      expect(
        stageFromDispatch(
          runView({
            role: "gate",
            state: "settled",
            gate: gateOutcome("passed"),
            openDecisions: [decision],
          }),
        ),
      ).toEqual(fromDispatch("blocked"));
    },
  );

  it("lets only a decision raised in the run's own folder block it", () => {
    const decision = { id: "d4", kind: "scope", personOnly: null, needsPerson: true };
    const stageWith = (dir: string) =>
      stageFromDispatch(runView({ openDecisions: [{ ...decision, dir }] }))?.stage;
    expect(stageWith("/repo/wt")).toBe("blocked");
    expect(stageWith("/repo/other")).toBe("building");
  });

  it("ignores an open decision that neither needs a person nor is person-only", () => {
    expect(
      stageFromDispatch(
        runView({
          openDecisions: [{ id: "d3", kind: "naming", personOnly: null, needsPerson: false }],
        }),
      )?.stage,
    ).toBe("building");
  });
});

describe("acceptStage", () => {
  const none = {
    partMerged: false,
    pullRequestMerged: false,
    gatePassed: false,
    checksPassing: false,
  };
  const proposal = (
    stage: CoordinatorStage,
    stageSource: StageValue["stageSource"],
  ): StageValue => ({ stage, step: null, stageSource });

  it.each(["done", "ready-to-merge", "building"] as const)(
    "accepts a dispatch-sourced %s with no evidence",
    (stage) => {
      expect(acceptStage(proposal(stage, "dispatch"), none)).toEqual({ accepted: true });
    },
  );

  describe.each(["status-tool", "coordinator"] as const)("from the %s", (source) => {
    it("refuses done with no merged part and no merged pull request", () => {
      expect(acceptStage(proposal("done", source), none)).toEqual({
        accepted: false,
        reason: "done-needs-evidence",
      });
    });

    it("refuses done when only gate or check evidence exists", () => {
      expect(
        acceptStage(proposal("done", source), { ...none, gatePassed: true, checksPassing: true }),
      ).toEqual({ accepted: false, reason: "done-needs-evidence" });
    });

    it.each(["partMerged", "pullRequestMerged"] as const)("accepts done with %s", (key) => {
      expect(acceptStage(proposal("done", source), { ...none, [key]: true })).toEqual({
        accepted: true,
      });
    });

    it("refuses ready-to-merge with neither a passed gate nor passing checks", () => {
      expect(acceptStage(proposal("ready-to-merge", source), none)).toEqual({
        accepted: false,
        reason: "passed-needs-evidence",
      });
    });

    it("refuses ready-to-merge when only merge evidence exists", () => {
      expect(
        acceptStage(proposal("ready-to-merge", source), {
          ...none,
          partMerged: true,
          pullRequestMerged: true,
        }),
      ).toEqual({ accepted: false, reason: "passed-needs-evidence" });
    });

    it.each(["gatePassed", "checksPassing"] as const)("accepts ready-to-merge with %s", (key) => {
      expect(acceptStage(proposal("ready-to-merge", source), { ...none, [key]: true })).toEqual({
        accepted: true,
      });
    });

    it.each([
      "exploring",
      "planning",
      "building",
      "testing",
      "fixing",
      "in-review",
      "shipping",
      "blocked",
      "paused",
    ] as const)("accepts %s with no evidence", (stage) => {
      expect(acceptStage(proposal(stage, source), none)).toEqual({ accepted: true });
    });
  });
});

describe("threadGroup", () => {
  const fact = <A>(
    value: A | null,
    observedSecondsAgo = 10,
    budgetSeconds: number | null = 600,
  ): Fact<A> => ({
    value,
    source: "dispatch-feed",
    observedAt: iso(-observedSecondsAgo),
    budgetSeconds,
  });

  const record = (overrides: Partial<CoordinatorThreadRecord> = {}): CoordinatorThreadRecord => ({
    threadId: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Build the thing",
    link: {
      threadId: ThreadId.make("thread-1"),
      overseerThreadId: ThreadId.make("thread-0"),
      reason: "dispatch-driver",
      createdAt: iso(-3600),
      createdBy: "auto",
      releasedAt: null,
    },
    provider: fact({ providerKind: "claudeAgent", model: null }, 10, null),
    helpers: fact({ claude: 0, codex: 0 }, 10, null),
    status: fact({ threadStatus: "running", update: null, needs: "nothing" }),
    stage: fact<StageValue>({ stage: "building", step: null, stageSource: "dispatch" }),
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
    pullRequests: fact([], 10, null),
    stageClaim: null,
    hold: null,
    lastHeardAt: iso(-10),
    ...overrides,
  });

  const waiting = (kind: "person" | "coordinator", observedSecondsAgo = 10, budget = 600) =>
    fact({ kind, label: "a reply", since: iso(-observedSecondsAgo) }, observedSecondsAgo, budget);

  const hold = (untilSeconds: number) => ({
    until: iso(untilSeconds),
    reason: "waiting for the reset",
    setBy: "person" as const,
  });

  it("is needs-you when the thread waits on a person, ahead of every other group", () => {
    expect(
      threadGroup(
        record({ waitingOn: waiting("person"), health: "failed", hold: hold(3600) }),
        now,
      ),
    ).toBe("needs-you");
  });

  it("is needs-you when a call on the thread waits for you, and not without one", () => {
    expect(threadGroup(record(), now, 1)).toBe("needs-you");
    expect(threadGroup(record(), now, 0)).toBe("on-track");
  });

  it("is not needs-you when the thread waits on the coordinator, on nothing, or on a person past the budget", () => {
    expect(threadGroup(record({ waitingOn: waiting("coordinator") }), now)).toBe("on-track");
    expect(threadGroup(record({ waitingOn: fact(null) }), now)).toBe("on-track");
    expect(threadGroup(record({ waitingOn: waiting("person", 7200, 60) }), now)).toBe("on-track");
  });

  it.each(["attention", "failed", "stale"] as const)(
    "is watching when health is %s, ahead of paused",
    (health) => {
      expect(threadGroup(record({ health }), now)).toBe("watching");
      expect(threadGroup(record({ health, hold: hold(3600) }), now)).toBe("watching");
    },
  );

  it("is paused while a hold ends after now, and not once it ends at or before now", () => {
    expect(threadGroup(record({ hold: hold(1) }), now)).toBe("paused");
    expect(threadGroup(record({ hold: hold(0) }), now)).toBe("on-track");
    expect(threadGroup(record({ hold: hold(-1) }), now)).toBe("on-track");
  });

  it("is done when the known stage is done, and paused rather than done while a hold is active", () => {
    const doneStage = fact<StageValue>({ stage: "done", step: null, stageSource: "dispatch" });
    expect(threadGroup(record({ stage: doneStage, health: "done" }), now)).toBe("done");
    expect(threadGroup(record({ stage: doneStage, hold: hold(3600) }), now)).toBe("paused");
  });

  it("is not done when the done stage is past its budget", () => {
    const expired = fact<StageValue>(
      { stage: "done", step: null, stageSource: "dispatch" },
      7200,
      60,
    );
    expect(threadGroup(record({ stage: expired }), now)).toBe("on-track");
  });

  it("is on-track otherwise", () => {
    expect(threadGroup(record(), now)).toBe("on-track");
  });
});
