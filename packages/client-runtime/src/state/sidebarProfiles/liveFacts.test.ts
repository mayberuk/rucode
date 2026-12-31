import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  CoordinatorThreadRecord,
  DispatchRunView,
  SourceHealth,
  Spend,
  WaitingOn,
} from "@t3tools/contracts/coordinator";
import type { PluginLiveInitiative } from "@t3tools/contracts/pluginCards";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  resolveDriverFact,
  resolveDriverSpend,
  resolveFoldPill,
  resolveLivePill,
  sameRowFacts,
  settledGroupOf,
  type DriverFactInput,
  type LivePill,
  type LivePillInput,
  type SettledGroupInput,
} from "./liveFacts.ts";

const NOW = "2026-12-23T12:00:00.000Z";
const nowMs = Date.parse(NOW);
const midnightMs = Date.parse("2026-12-23T00:00:00.000Z");

const fact = <A>(value: A) => ({
  value,
  source: "dispatch-feed" as const,
  observedAt: NOW,
  budgetSeconds: null,
});

const record = (overrides: Partial<CoordinatorThreadRecord> = {}): CoordinatorThreadRecord => ({
  threadId: ThreadId.make("thread:driver"),
  projectId: ProjectId.make("project:one"),
  title: "Driver",
  link: {
    threadId: ThreadId.make("thread:driver"),
    overseerThreadId: ThreadId.make("thread:coordinator"),
    reason: "dispatch-driver",
    createdAt: NOW,
    createdBy: "auto",
    releasedAt: null,
  },
  settledAt: null,
  provider: fact({ providerKind: "claude", model: null }),
  helpers: fact({ claude: 0, codex: 0 }),
  status: fact({ threadStatus: "idle", update: null, needs: "nothing" }),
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
  lastHeardAt: NOW,
  ...overrides,
});

const gateRun = (overrides: Partial<DispatchRunView> = {}): DispatchRunView => ({
  run: "run-1",
  part: "part-1",
  initiative: null,
  wave: 1,
  dir: "/tmp/run",
  role: "gate",
  state: "open",
  phases: { total: 1, passed: 0, failed: 0 },
  lastRowAt: "2026-12-23T11:59:00.000Z",
  everySeconds: 60,
  outcome: null,
  gate: null,
  openDecisions: [],
  resolvedDecisions: [],
  silenceConfirmed: null,
  ...overrides,
});

describe("sameRowFacts", () => {
  const held = record();
  const later = "2026-12-23T12:00:01.000Z";

  it("ignores what no row shows", () => {
    expect(
      sameRowFacts(
        held,
        record({
          title: "Renamed",
          lastHeardAt: later,
          status: fact({ threadStatus: "running", update: "Working", needs: "nothing" }),
          spend: { ...fact(null), observedAt: later },
          stage: { ...fact(null), observedAt: later },
        }),
      ),
    ).toBe(true);
  });

  it("ignores a heartbeat of a run no row draws", () => {
    const beat = (at: string) =>
      record({ run: { ...fact(gateRun({ role: "wave-run", lastRowAt: at })), observedAt: at } });
    expect(sameRowFacts(beat(NOW), beat(later))).toBe(true);
    expect(sameRowFacts(record(), beat(NOW))).toBe(true);
  });

  it.each<[string, Partial<CoordinatorThreadRecord>]>([
    ["what it waits on", { waitingOn: fact({ kind: "person", label: "Merge?", since: NOW }) }],
    ["its spend", { spend: fact({ usd: 1, unpricedTurns: 0 } as Spend) }],
    ["its settling", { settledAt: later }],
    ["its release", { link: { ...held.link, releasedAt: later } }],
    ["a gate it now shows", { run: fact(gateRun()) }],
  ])("tells apart %s", (_name, overrides) => {
    expect(sameRowFacts(held, record(overrides))).toBe(false);
  });

  it("tells apart when a gate was seen", () => {
    const seen = (at: string) => record({ run: { ...fact(gateRun()), observedAt: at } });
    expect(sameRowFacts(seen(NOW), seen(later))).toBe(false);
  });
});

const ciStartedAtMs = Date.parse("2026-12-23T11:30:00.000Z");
const ci = { kind: "ci", startedAtMs: ciStartedAtMs } as const;

const liveFeed = { lost: false, sources: [] };
const source = (state: SourceHealth["state"]): SourceHealth => ({
  source: "dispatch-feed",
  state,
  lastHeardAt: NOW,
  budgetSeconds: 60,
});

const pillInput = (overrides: Partial<LivePillInput> = {}): LivePillInput => ({
  threadKey: "env:driver",
  record: record({ run: fact(gateRun()) }),
  feed: liveFeed,
  watcher: ci,
  now: DateTime.toDateUtc(DateTime.makeUnsafe(NOW)),
  ...overrides,
});

const gatePill = { kind: "gate", startedAtMs: null, sourceThreadKey: "env:driver" };
const ciPill = { kind: "ci", startedAtMs: ciStartedAtMs, sourceThreadKey: "env:driver" };

describe("resolveLivePill", () => {
  it("shows only the gate, with no start time, while a gate and CI run together", () => {
    expect(resolveLivePill(pillInput())).toEqual(gatePill);
  });

  it.each([
    ["the gate settled", { record: record({ run: fact(gateRun({ state: "settled" })) }) }],
    ["the gate went silent", { record: record({ run: fact(gateRun({ state: "silent" })) }) }],
    [
      "the gate's silence is confirmed",
      { record: record({ run: fact(gateRun({ silenceConfirmed: "gone" })) }) },
    ],
    [
      "the run is a wave, not a gate",
      { record: record({ run: fact(gateRun({ role: "wave-run" })) }) },
    ],
    ["the coordinator feed is lost", { feed: { lost: true, sources: [] } }],
    ["the gate's source is stale", { feed: { lost: false, sources: [source("silent")] } }],
    ["there is no coordinator record", { record: null }],
  ] satisfies ReadonlyArray<[string, Partial<LivePillInput>]>)(
    "falls back to CI and its start time when %s",
    (_name, overrides) => {
      expect(resolveLivePill(pillInput(overrides))).toEqual(ciPill);
    },
  );

  it.each([
    ["no watcher", null],
    ["a shell", { kind: "shell", startedAtMs: ciStartedAtMs }],
    ["a monitor", { kind: "watch", startedAtMs: ciStartedAtMs }],
  ] satisfies ReadonlyArray<[string, LivePillInput["watcher"]]>)(
    "shows nothing without a gate when there is %s",
    (_name, watcher) => {
      expect(resolveLivePill(pillInput({ record: null, watcher }))).toBeNull();
    },
  );

  it("does not take a testing stage for a gate", () => {
    const testing = record({
      stage: fact({ stage: "testing", step: null, stageSource: "dispatch" }),
    });
    expect(resolveLivePill(pillInput({ record: testing, watcher: null }))).toBeNull();
  });
});

describe("resolveFoldPill", () => {
  const pill = (kind: LivePill["kind"], sourceThreadKey: string): LivePill => ({
    kind,
    startedAtMs: null,
    sourceThreadKey,
  });

  it.each([
    ["the coordinator's gate over a driver's", pill("gate", "c"), [pill("gate", "d1")], "c"],
    ["a driver's gate over the coordinator's CI", pill("ci", "c"), [pill("gate", "d1")], "d1"],
    ["the coordinator's CI over a driver's", pill("ci", "c"), [pill("ci", "d1")], "c"],
    [
      "the first driver gate",
      null,
      [pill("ci", "d1"), pill("gate", "d2"), pill("gate", "d3")],
      "d2",
    ],
    ["the first driver CI", null, [null, pill("ci", "d2"), pill("ci", "d3")], "d2"],
  ])("picks %s", (_name, coordinator, drivers, winner) => {
    expect(resolveFoldPill(coordinator, drivers)?.sourceThreadKey).toBe(winner);
  });

  it("has no pill when nothing runs", () => {
    expect(resolveFoldPill(null, [null])).toBeNull();
  });
});

const initiative = (
  statuses: ReadonlyArray<string>,
  spend: PluginLiveInitiative["spend"] = { usd: null, state: "unknown" },
): NonNullable<DriverFactInput["initiative"]> => ({
  parts: statuses.map((status, index) => ({
    id: `part-${index}`,
    title: null,
    wave: 1,
    status,
    threadIds: [],
  })),
  spend,
});

const waiting = (kind: WaitingOn["kind"]): WaitingOn => ({ kind, label: `on ${kind}`, since: NOW });

const pullRequestChecks = (checks: "passing" | "failing") =>
  fact([
    {
      number: 1,
      title: "PR",
      repository: "o/r",
      state: "open" as const,
      checks,
      url: "https://example.test/pr/1",
    },
  ]);

const building = fact({
  stage: "building",
  step: "writing tests",
  stageSource: "status-tool",
} as const);
const idleSinceMs = Date.parse("2026-12-23T10:00:00.000Z");

const factInput = (overrides: Partial<DriverFactInput> = {}): DriverFactInput => ({
  record: record({ stage: building }),
  initiative: initiative(["merged", "running", "merged"]),
  idleSinceMs,
  ...overrides,
});

describe("resolveDriverFact", () => {
  it.each(["usage-limit", "thread", "dispatch-decision", "coordinator"] as const)(
    "puts a %s blocker before progress and idle time",
    (kind) => {
      const blocked = record({ stage: building, waitingOn: fact(waiting(kind)) });
      expect(resolveDriverFact(factInput({ record: blocked }))).toEqual({
        kind: "blocker",
        waitingOn: waiting(kind),
      });
    },
  );

  it("names a pull request checks blocker only while a check is failing", () => {
    const waitingOn = fact(waiting("pull-request-checks"));
    const failing = record({ waitingOn, pullRequests: pullRequestChecks("failing") });
    const passing = record({ waitingOn, pullRequests: pullRequestChecks("passing") });
    expect(resolveDriverFact(factInput({ record: failing }))).toEqual({
      kind: "blocker",
      waitingOn: waiting("pull-request-checks"),
    });
    expect(resolveDriverFact(factInput({ record: passing }))).toEqual({
      kind: "parts",
      merged: 2,
      total: 3,
    });
  });

  it.each(["person", "dispatch-gate", "background-work"] as const)(
    "does not treat waiting on %s as a blocker",
    (kind) => {
      const other = record({ waitingOn: fact(waiting(kind)) });
      expect(resolveDriverFact(factInput({ record: other }))).toEqual({
        kind: "parts",
        merged: 2,
        total: 3,
      });
    },
  );

  it("skips part counts for a one-part initiative and shows the step", () => {
    expect(resolveDriverFact(factInput({ initiative: initiative(["merged"]) }))).toEqual({
      kind: "step",
      text: "writing tests",
    });
  });

  it("counts parts from the second one", () => {
    expect(resolveDriverFact(factInput({ initiative: initiative(["merged", "running"]) }))).toEqual(
      { kind: "parts", merged: 1, total: 2 },
    );
  });

  it("shows idle time when there is no blocker, progress or step", () => {
    expect(resolveDriverFact(factInput({ record: record(), initiative: null }))).toEqual({
      kind: "idle",
      sinceMs: idleSinceMs,
    });
  });

  it("has no fact when nothing is known", () => {
    expect(resolveDriverFact({ record: null, initiative: null, idleSinceMs: null })).toBeNull();
  });
});

const spend = (usd: number, unpricedTurns = 0): Spend => ({
  usd,
  ceilingUsd: null,
  ceilingSource: null,
  driverUsd: usd,
  helpersUsd: 0,
  unpricedTurns,
});

describe("resolveDriverSpend", () => {
  const recorded = record({ spend: fact(spend(3)) });

  it.each([
    ["exact", false],
    ["estimated", true],
    ["incomplete", true],
  ] as const)("takes the initiative's %s spend alone over the record's", (state, estimated) => {
    const input = factInput({ record: recorded, initiative: initiative([], { usd: 10, state }) });
    expect(resolveDriverSpend(input)).toEqual({ usd: 10, estimated });
  });

  it.each([
    ["no initiative", null],
    ["an initiative with no amount", initiative([], { usd: null, state: "incomplete" })],
    ["an initiative of unknown spend", initiative([], { usd: 0, state: "unknown" })],
  ])("takes the record's spend with %s", (_name, value) => {
    const input = factInput({ record: recorded, initiative: value });
    expect(resolveDriverSpend(input)).toEqual({ usd: 3, estimated: false });
  });

  it("marks a record with unpriced turns as estimated", () => {
    const partly = record({ spend: fact(spend(3, 2)) });
    expect(resolveDriverSpend(factInput({ record: partly, initiative: null }))).toEqual({
      usd: 3,
      estimated: true,
    });
  });

  it("keeps a zero that every turn was priced into", () => {
    const free = record({ spend: fact(spend(0)) });
    expect(resolveDriverSpend(factInput({ record: free, initiative: null }))).toEqual({
      usd: 0,
      estimated: false,
    });
  });

  it.each([
    ["there is no record", null],
    ["the record has no spend", record()],
    ["no turn could be priced", record({ spend: fact(spend(0, 2)) })],
  ])("returns none rather than zero when %s", (_name, value) => {
    expect(resolveDriverSpend(factInput({ record: value, initiative: null }))).toBeNull();
  });
});

const link = (
  state: "open" | "merged",
  source: ThreadPullRequestLink["source"] = "created",
): ThreadPullRequestLink => ({
  host: "github.com",
  repository: "o/r",
  number: 1,
  url: "https://example.test/pr/1",
  source,
  linkedAt: NOW,
  stack: null,
  snapshot: {
    state,
    title: "PR",
    headBranch: "feature",
    baseBranch: "main",
    isDraft: false,
    updatedAt: null,
    syncedAt: NOW,
  },
});

const stage = (stageSource: "dispatch" | "status-tool") =>
  fact({ stage: "done", step: null, stageSource } as const);

const settled = (overrides: Partial<SettledGroupInput> = {}): SettledGroupInput => ({
  settledAtMs: nowMs,
  midnightMs,
  record: null,
  pullRequests: [link("merged")],
  hasOpenQuestion: false,
  hasLiveWatch: false,
  hasRunningDelegatedWork: false,
  ...overrides,
});

describe("settledGroupOf", () => {
  const finished = record({ settledAt: NOW, stage: stage("status-tool") });
  const claimed = record({
    stage: stage("status-tool"),
    stageClaim: { stage: "done", by: "status-tool", at: NOW, missing: "done-needs-evidence" },
  });

  it.each([
    ["all pull requests merged", {}],
    ["settled exactly at midnight", { settledAtMs: midnightMs }],
    ["a finished record without pull requests", { record: finished, pullRequests: [] }],
    [
      "a dismissed stack link left open",
      {
        pullRequests: [link("merged"), link("open", "stack-dismissed")],
      },
    ],
  ] satisfies ReadonlyArray<[string, Partial<SettledGroupInput>]>)(
    "is today with %s",
    (_name, overrides) => {
      expect(settledGroupOf(settled(overrides))).toBe("today");
    },
  );

  it.each([
    ["an open question", { hasOpenQuestion: true }],
    ["a live watch", { hasLiveWatch: true }],
    ["running delegated work", { hasRunningDelegatedWork: true }],
    ["no record and no pull requests", { pullRequests: [] }],
    ["one pull request unmerged", { pullRequests: [link("merged"), link("open")] }],
    ["an unconfirmed claim", { record: claimed, pullRequests: [link("open")] }],
    [
      "a dispatch-reported done stage and unmerged pull requests",
      {
        record: record({ settledAt: NOW, stage: stage("dispatch") }),
        pullRequests: [link("open")],
      },
    ],
  ] satisfies ReadonlyArray<[string, Partial<SettledGroupInput>]>)(
    "is put away today with %s",
    (_name, overrides) => {
      expect(settledGroupOf(settled(overrides))).toBe("put-away-today");
    },
  );

  it.each([
    ["before midnight", midnightMs - 1],
    ["at an unknown time", null],
  ])("is earlier when settled %s", (_name, settledAtMs) => {
    expect(settledGroupOf(settled({ settledAtMs }))).toBe("earlier");
  });
});
