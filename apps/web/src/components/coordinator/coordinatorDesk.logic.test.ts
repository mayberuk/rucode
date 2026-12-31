import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  CoordinatorSnapshot,
  CoordinatorThreadRecord,
  Fact,
  RemoteThread,
} from "@t3tools/contracts/coordinator";
import { underWay } from "@t3tools/client-runtime/state/chief/view";
import { describe, expect, it } from "vite-plus/test";

import { deskDrivers, driverStop, todaysSpend } from "./coordinatorDesk.logic";

const ENV = EnvironmentId.make("desk");
const at = "2026-12-14T13:48:00.000Z";
const launched = "2026-12-14T09:00:00.000Z";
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
  budgetSeconds: null,
};

const record = (
  id: string,
  over: Partial<CoordinatorThreadRecord> = {},
): CoordinatorThreadRecord => ({
  threadId: ThreadId.make(id),
  projectId: "project-1" as CoordinatorThreadRecord["projectId"],
  title: `Title ${id}`,
  link: {
    threadId: ThreadId.make(id),
    overseerThreadId: ThreadId.make("coordinator"),
    reason: "launched-by-coordinator",
    createdAt: launched,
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

const snapshot = (over: Partial<CoordinatorSnapshot> = {}): CoordinatorSnapshot => ({
  generatedAt: at,
  coordinatorThreadId: ThreadId.make("coordinator"),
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

const plan = {
  highMinutes: 540,
  highUsd: 300,
  activeMinutes: 660,
  spentUsd: 279,
  finishedShare: 0.75,
};

describe("deskDrivers", () => {
  it("lists the unfinished drivers in the order underWay ranks them", () => {
    const data = snapshot({
      threads: [record("on-track"), record("over", { budget: plan }), record("waits")],
    });
    const [ranked] = underWay({
      workspaces: [{ workspaceId: "desk", environmentId: ENV, snapshot: data }],
      now: at,
    });
    const drivers = deskDrivers(ENV, data, at);
    expect(drivers.map((driver) => driver.threadId)).toEqual(
      ranked!.items.map((item) => item.threadId),
    );
    for (const driver of drivers) {
      expect(driver.record).toBe(data.threads.find((t) => t.threadId === driver.threadId));
    }
  });

  it("carries each driver's own plan, what is left of it and by how much it is over", () => {
    const [driver] = deskDrivers(ENV, snapshot({ threads: [record("a", { budget: plan })] }), at);
    expect(driver!.budget).toEqual({
      time: { used: 660, planned: 540, left: 0, over: 120 },
      cost: { used: 279, planned: 300, left: expect.closeTo(0.07, 10), over: 0 },
      workLeft: 0.25,
    });
    expect(driver!.ranMinutes).toBeNull();
    expect(driver!.spentUsd).toBe(279);
  });

  it("gives a driver without a plan its running time and no plan", () => {
    const budget = { ...plan, highMinutes: null, highUsd: null, activeMinutes: 180 };
    const [driver] = deskDrivers(ENV, snapshot({ threads: [record("a", { budget })] }), at);
    expect(driver!.budget).toBeNull();
    expect(driver!.ranMinutes).toBe(180);
  });

  it("gives a driver planned only in dollars its running time and its cost plan", () => {
    const budget = { ...plan, highMinutes: null, activeMinutes: 180 };
    const [driver] = deskDrivers(ENV, snapshot({ threads: [record("a", { budget })] }), at);
    expect(driver!.budget?.time).toBeNull();
    expect(driver!.budget?.cost?.planned).toBe(300);
    expect(driver!.ranMinutes).toBe(180);
  });

  it("keeps a linked machine's thread apart from a local one with the same id", () => {
    const remote: RemoteThread = {
      environmentId: EnvironmentId.make("peer"),
      environmentLabel: "Work",
      threadId: ThreadId.make("a"),
      title: "Remote job",
      stage: "planning",
      waitingOn: null,
      question: null,
      pullRequests: [],
      spendUsd: 4,
      reportedAt: at,
    };
    const drivers = deskDrivers(
      ENV,
      snapshot({ threads: [record("a", { budget: plan })], remoteThreads: [remote] }),
      at,
    );
    const peer = drivers.find((driver) => driver.environmentId === "peer")!;
    expect(drivers).toHaveLength(2);
    expect(peer.record).toBeNull();
    expect(peer.remote).toBe(remote);
    expect(peer.budget).toBeNull();
    expect(peer.ranMinutes).toBeNull();
    expect(peer.spentUsd).toBe(4);
  });
});

describe("driverStop", () => {
  const held = {
    until: "9999-12-31T23:59:59.000Z",
    reason: "Paused by the coordinator switch.",
    setBy: "coordinator" as const,
  };
  const of = (over: Partial<CoordinatorThreadRecord> = {}) =>
    deskDrivers(ENV, snapshot({ threads: [record("a", over)] }), at)[0]!;

  it("says nothing while the coordinator is on or does not report a state", () => {
    expect(driverStop(of(), "on", at)).toBeNull();
    expect(driverStop(of(), undefined, at)).toBeNull();
  });

  it("is finishing while stopping until the switch holds the driver", () => {
    expect(driverStop(of(), "stopping", at)).toEqual({ finishing: true, step: null });
    expect(driverStop(of({ hold: held }), "stopping", at)).toEqual({
      finishing: false,
      step: null,
    });
    expect(driverStop(of({ hold: { ...held, setBy: "person" } }), "stopping", at)?.finishing).toBe(
      true,
    );
  });

  it.each(["limit", "off"] as const)("is stopped at %s", (runState) => {
    expect(driverStop(of(), runState, at)).toEqual({ finishing: false, step: null });
  });

  const linked = (reason: CoordinatorThreadRecord["link"]["reason"]) =>
    of({ link: { ...record("a").link, reason } });

  it.each(["dispatch-driver", "dispatch-planner"] as const)("covers a %s thread", (reason) => {
    expect(driverStop(linked(reason), "off", at)).toEqual({ finishing: false, step: null });
  });

  it.each(["marked-by-person", "dispatch-pair"] as const)(
    "says nothing about a %s thread, which the switch never holds",
    (reason) => {
      for (const runState of ["stopping", "off", "limit"] as const) {
        expect(driverStop(linked(reason), runState, at)).toBeNull();
      }
    },
  );

  it("leaves a driver that waits on a person to say so itself", () => {
    const waiting = of({
      waitingOn: fact({ kind: "person" as const, label: "Pick one", since: at }),
    });
    expect(driverStop(waiting, "stopping", at)).toBeNull();
  });
});

describe("todaysSpend", () => {
  const spend = { day: "2026-12-14", usd: 24, dailyBudgetUsd: 45, calls: 4, unpricedTurns: 0 };
  const profile = {
    name: "Personal",
    scope: { patterns: [], unmatched: true },
    model: "model",
    providerInstanceId: "instance",
    dailyBudgetUsd: 150,
    createdAt: at,
  };
  const now = new Date(at);
  const feed = (kind: "live" | "lost", over: Partial<CoordinatorSnapshot>) => ({
    kind,
    snapshot: snapshot(over),
    receivedAt: now,
  });

  it("sets today's spend against the coordinator's own limit", () => {
    expect(
      todaysSpend(feed("live", { profile, spend: fact(spend), spentTodayUsd: 25 }), now),
    ).toEqual({ kind: "known", usd: 25, budgetUsd: 150 });
  });

  it("keeps the last reading when the server is offline", () => {
    expect(todaysSpend(feed("lost", { profile, spend: fact(spend) }), now)).toEqual({
      kind: "known",
      usd: 24,
      budgetUsd: 150,
    });
  });

  it.each(["live", "lost"] as const)("is unknown on a %s feed that never read one", (kind) => {
    expect(todaysSpend(feed(kind, { profile }), now).kind).toBe("unknown");
  });
});
