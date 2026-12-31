import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../../processRunner.ts";
import { PluginThreadIndex } from "../core/PluginThreadIndex.ts";
import {
  type DispatchLivePart,
  type DispatchLiveSnapshot,
  toRunProgressData,
  toVerifyChecks,
} from "./dispatchWaveSnapshot.ts";
import { dispatchWaveSource } from "./dispatchWaveSource.ts";

const THREAD = ThreadId.make("thread-a");
const OTHER_THREAD = ThreadId.make("thread-b");
const RUN_PID = 4242;
const LOOP_PID = 5151;
const LOOP_OPENED = "2026-11-21T10:20:00Z";
const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);

type Child = DispatchLivePart["children"][number];
type Gate = NonNullable<DispatchLivePart["gate"]>;

const child = (overrides: Partial<Child>): Child => ({
  id: "1",
  kind: "phase-executor",
  phase: "1",
  attempt: 1,
  state: "running",
  costUsd: null,
  stale: false,
  disposition: "",
  ...overrides,
});

const PHASES: DispatchLivePart["phases"] = [
  { id: "1", name: "Earlier wave phase", wave: 1, tier: "standard" },
  { id: "2", name: "Parser", wave: 2, tier: "standard" },
  { id: "3", name: "Watcher", wave: 2, tier: "complex" },
];

const part = (overrides: Partial<DispatchLivePart> = {}): DispatchLivePart => ({
  runId: "r-1",
  runStartedAt: "2026-11-21T10:00:00Z",
  alive: true,
  part: "ui",
  wave: 2,
  dir: "/w",
  initiative: "home",
  spec: "/w/.claude/plans/x.md",
  complete: false,
  children: [],
  gate: null,
  phases: PHASES,
  ...overrides,
});

type Run = NonNullable<DispatchLiveSnapshot["run"]>;
const run = (overrides: Partial<Run> = {}): Run => ({
  id: "r-1",
  startedAt: "2026-11-21T10:00:00Z",
  spec: "/w/.claude/plans/x.md",
  active: true,
  outcome: "running",
  endedAt: null,
  ...overrides,
});

const snapshot = (
  parts: ReadonlyArray<DispatchLivePart>,
  current: Run | null = run(),
): DispatchLiveSnapshot => ({ schema: "mc/1", run: current, parts });

const gate = (overrides: Partial<Gate> = {}): Gate => ({
  state: "passed",
  currentCheck: "",
  checks: [],
  ...overrides,
});

describe("run progress mapping", () => {
  it("maps each phase of the part's wave from its executor child", () => {
    const data = toRunProgressData(
      snapshot([
        part({
          phases: [
            ...PHASES,
            { id: "4", name: "Stalled", wave: 2, tier: "standard" },
            { id: "5", name: "Broken", wave: 2, tier: "standard" },
            { id: "6", name: "Adopted", wave: 2, tier: "standard" },
          ],
          children: [
            child({ id: "2", phase: "2", state: "running" }),
            child({ id: "2:review", kind: "review-thread", phase: "3", state: "running" }),
            child({ id: "4", phase: "4", state: "running", stale: true }),
            child({ id: "5", phase: "5", state: "settled", disposition: "deadline" }),
            child({ id: "6", phase: "6", state: "settled", disposition: "adopted" }),
          ],
        }),
      ]),
      "ui",
      2,
      "/w",
    );
    expect(data?.phases).toEqual([
      { id: "2", name: "Parser", state: "running", attempt: null },
      { id: "3", name: "Watcher", state: "pending", attempt: null },
      { id: "4", name: "Stalled", state: "stale", attempt: null },
      { id: "5", name: "Broken", state: "failed", attempt: null },
      { id: "6", name: "Adopted", state: "done", attempt: null },
    ]);
    expect(data?.phasesTotal).toBe(5);
  });

  it("marks a settled executor done and shows its attempt only above 1, from the latest attempt", () => {
    const data = toRunProgressData(
      snapshot([
        part({
          children: [
            child({ id: "2", phase: "2", attempt: 2, state: "settled", disposition: "settled" }),
            child({ id: "3", phase: "3", attempt: 1, state: "settled", disposition: "settled" }),
          ],
        }),
      ]),
      "ui",
      2,
      "/w",
    );
    expect(data?.phases).toEqual([
      { id: "2", name: "Parser", state: "done", attempt: 2 },
      { id: "3", name: "Watcher", state: "done", attempt: null },
    ]);
  });

  it("sums the reported cost of every child, skipping null, and is null when none reported", () => {
    const withOneNull = part({
      children: [
        child({ id: "2", phase: "2", costUsd: 1.25 }),
        child({ id: "2:review", kind: "review-thread", phase: "2", costUsd: 0.5 }),
        child({ id: "3", phase: "3", costUsd: null }),
      ],
    });
    expect(toRunProgressData(snapshot([withOneNull]), "ui", 2, "/w")?.costUsd).toBe(1.75);

    const allNull = part({
      children: [child({ id: "2", phase: "2" }), child({ id: "3", phase: "3" })],
    });
    expect(toRunProgressData(snapshot([allNull]), "ui", 2, "/w")?.costUsd).toBeNull();
    expect(toRunProgressData(snapshot([part()]), "ui", 2, "/w")?.costUsd).toBeNull();
  });

  describe("children", () => {
    const childrenOf = (children: ReadonlyArray<Child>, phases = PHASES) =>
      toRunProgressData(snapshot([part({ children, phases })]), "ui", 2, "/w")?.children;

    it("maps every field of a running child with its stream, and leaves sessionId out", () => {
      const rows = childrenOf([
        child({
          id: "2",
          phase: "2",
          attempt: 2,
          state: "running",
          alive: true,
          engine: "claude",
          model: "sonnet",
          sessionId: "sess-1",
          started: "2026-11-21T10:05:00.5Z",
          costUsd: 0.25,
          activity: "Editing parser.ts",
          turns: 7,
          livePath: "/w/.claude/work/children/2.out",
        }),
      ]);
      expect(rows).toEqual([
        {
          id: "2",
          phase: "2",
          attempt: 2,
          role: "executor",
          engine: "claude",
          model: "sonnet",
          state: "running",
          startedAt: "2026-11-21T10:05:00.500Z",
          settledAt: null,
          costUsd: 0.25,
          activity: "Editing parser.ts",
          turns: 7,
          transcriptPath: "/w/.claude/work/children/2.out",
        },
      ]);
    });

    it.each([
      ["running and alive", { state: "running", alive: true }, "running"],
      ["running with no liveness report", { state: "running" }, "running"],
      ["running but not alive", { state: "running", alive: false }, "stale"],
      ["running but stale", { state: "running", stale: true }, "stale"],
      ["running, not alive and stale", { state: "running", alive: false, stale: true }, "stale"],
      ["settled", { state: "settled", disposition: "settled" }, "done"],
      ["adopted", { state: "settled", disposition: "adopted" }, "done"],
      ["settled with another disposition", { state: "settled", disposition: "deadline" }, "failed"],
      ["settled with no disposition yet", { state: "settled" }, "running"],
      ["not started", { state: "pending" }, "pending"],
    ] as const)("gives a child that is %s the state %s", (_label, overrides, state) => {
      expect(childrenOf([child({ id: "2", phase: "2", ...overrides })])?.[0]?.state).toBe(state);
    });

    it("gives the phase the same state as its child while dp has not recorded the outcome", () => {
      const data = toRunProgressData(
        snapshot([part({ children: [child({ id: "2", phase: "2", state: "settled" })] })]),
        "ui",
        2,
        "/w",
      );
      expect(data?.phases.find((phase) => phase.id === "2")?.state).toBe("running");
      expect(data?.children?.[0]?.state).toBe("running");
    });

    it("reads a settled child with no disposition as not responding when the run is not alive", () => {
      const data = toRunProgressData(
        snapshot([
          part({ alive: false, children: [child({ id: "2", phase: "2", state: "settled" })] }),
        ]),
        "ui",
        2,
        "/w",
      );
      expect(data?.children?.[0]?.state).toBe("stale");
      expect(data?.phases.find((phase) => phase.id === "2")?.state).toBe("stale");
    });

    it("lists a phase's six newest children oldest first and counts the rest", () => {
      const started = (minute: number) => `2026-11-21T10:${String(minute).padStart(2, "0")}:00Z`;
      // Out of order on purpose: the cap keeps the newest by start time, not by arrival.
      const arrival = [4, 0, 8, 2, 6, 1, 7, 3, 5];
      const data = toRunProgressData(
        snapshot([
          part({
            children: [
              ...arrival.map((minute) =>
                child({ id: `c${minute}`, phase: "2", attempt: 1, started: started(minute) }),
              ),
              child({ id: "other", phase: "3", started: started(0) }),
            ],
          }),
        ]),
        "ui",
        2,
        "/w",
      );
      expect(data?.children?.filter((row) => row.phase === "2").map((row) => row.id)).toEqual([
        "c3",
        "c4",
        "c5",
        "c6",
        "c7",
        "c8",
      ]);
      expect(data?.children?.filter((row) => row.phase === "3")).toHaveLength(1);
      expect(data?.childrenHidden).toEqual({ "2": 3 });
    });

    it("sends no hidden count while every phase is within the cap", () => {
      const data = toRunProgressData(
        snapshot([
          part({
            children: Array.from({ length: 6 }, (_, index) =>
              child({ id: `c${index}`, phase: "2" }),
            ),
          }),
        ]),
        "ui",
        2,
        "/w",
      );
      expect(data?.children).toHaveLength(6);
      expect(data).not.toHaveProperty("childrenHidden");
    });

    it("sends null turns for a child dp has no telemetry for, and the count otherwise", () => {
      const rows = childrenOf([
        child({ id: "2", phase: "2", turns: 0 }),
        child({ id: "3", phase: "3", turns: 3 }),
      ]);
      expect(rows?.map((row) => row.turns)).toEqual([null, 3]);
    });

    it("orders by phase, then start time, then attempt, with unstarted children last in a phase", () => {
      const rows = childrenOf([
        child({ id: "3b", phase: "3", started: "2026-11-21T10:00:00Z" }),
        child({ id: "2late", phase: "2", started: "2026-11-21T10:09:00Z" }),
        child({ id: "2none", phase: "2", started: null }),
        child({ id: "2a2", phase: "2", attempt: 2, started: "2026-11-21T10:01:00Z" }),
        child({ id: "2a1", phase: "2", attempt: 1, started: "2026-11-21T10:01:00Z" }),
        child({ id: "3a", phase: "3", started: "2026-11-21T09:00:00Z" }),
      ]);
      expect(rows?.map((row) => row.id)).toEqual(["2a1", "2a2", "2late", "2none", "3a", "3b"]);
    });

    it("leaves out children of phases outside the wave", () => {
      const rows = childrenOf([
        child({ id: "1", phase: "1" }),
        child({ id: "2", phase: "2" }),
        child({ id: "9", phase: "9" }),
      ]);
      expect(rows?.map((row) => row.id)).toEqual(["2"]);
    });

    it("sends an empty list for a wave whose children have not been recorded", () => {
      expect(childrenOf([])).toEqual([]);
    });

    it("keeps the first line of a long activity, cut to 240 characters ending in an ellipsis", () => {
      const long = `${"a".repeat(260)}\n${"b".repeat(40)}`;
      const [row] = childrenOf([child({ id: "2", phase: "2", activity: long })])!;
      expect(row?.activity).toBe(`${"a".repeat(239)}…`);
      expect(row?.activity).toHaveLength(240);
    });

    it("keeps a first line of exactly 240 characters whole, and drops later lines", () => {
      const exact = "c".repeat(240);
      const [row] = childrenOf([child({ id: "2", phase: "2", activity: `${exact}\nmore` })])!;
      expect(row?.activity).toBe(exact);
    });

    it("trims the activity and skips leading blank lines", () => {
      const [row] = childrenOf([
        child({ id: "2", phase: "2", activity: "\n  Running tests  \r\nnext" }),
      ])!;
      expect(row?.activity).toBe("Running tests");
    });

    it("sends null for omitted or empty optional fields and still sends the child", () => {
      const rows = childrenOf([
        child({
          id: "2",
          phase: "2",
          engine: "",
          model: "",
          activity: "  ",
          livePath: "",
          started: "",
          settled: "",
        }),
        child({ id: "3", phase: "3" }),
      ]);
      const bare = {
        engine: null,
        model: null,
        startedAt: null,
        settledAt: null,
        activity: null,
        turns: null,
        transcriptPath: null,
      };
      expect(rows).toMatchObject([bare, bare]);
      expect(rows).toHaveLength(2);
    });

    it("sends null for an unparsable time or Go's unset time, and a settled child's settle time", () => {
      const rows = childrenOf([
        child({ id: "2", phase: "2", started: "not a time", settled: "0001-01-01T00:00:00Z" }),
        child({
          id: "3",
          phase: "3",
          state: "settled",
          disposition: "settled",
          started: "0001-01-01T00:00:00Z",
          settled: "2026-11-21T10:30:00Z",
        }),
      ]);
      expect(rows?.map((row) => [row.startedAt, row.settledAt])).toEqual([
        [null, null],
        [null, "2026-11-21T10:30:00.000Z"],
      ]);
    });

    it("maps kinds to roles and a zero turn count to null", () => {
      const rows = childrenOf([
        child({ id: "2", phase: "2", kind: "review-thread", turns: 0 }),
        child({ id: "2f", phase: "2", kind: "fixer", started: "2026-11-21T10:00:00Z" }),
      ]);
      expect(rows?.map((row) => [row.role, row.turns])).toEqual([
        ["fixer", null],
        ["reviewer", null],
      ]);
    });
  });

  it.each([
    ["running", "running", null],
    ["passed", "passed", null],
    ["failed", "failed", null],
    ["unfinished", "aborted", null],
    ["unknown", "aborted", "dp reported no outcome"],
    ["something-new", "aborted", "dp reported no outcome"],
  ] as const)("maps run outcome %s to %s", (reported, outcome, reason) => {
    const data = toRunProgressData(snapshot([part()], run({ outcome: reported })), "ui", 2, "/w");
    expect(data).toMatchObject({ outcome, reason });
  });

  it("fills run fields from the part entry and the run it belongs to", () => {
    const data = toRunProgressData(
      snapshot(
        [part({ alive: false })],
        run({ outcome: "passed", endedAt: "2026-11-21T11:00:00Z" }),
      ),
      "ui",
      2,
      "/w",
    );
    expect(data).toMatchObject({
      runId: "r-1",
      dir: "/w",
      part: "ui",
      wave: 2,
      initiative: "home",
      spec: "/w/.claude/plans/x.md",
      startedAt: "2026-11-21T10:00:00Z",
      settledAt: "2026-11-21T11:00:00Z",
    });
  });

  it("reads a complete wave as settled while the run goes on with a later wave", () => {
    const settled = (disposition: string) =>
      part({
        wave: 1,
        alive: false,
        complete: true,
        children: [child({ id: "1", phase: "1", state: "settled", disposition })],
      });
    expect(toRunProgressData(snapshot([settled("settled")]), "ui", 1, "/w")).toMatchObject({
      outcome: "passed",
      reason: null,
    });
    expect(toRunProgressData(snapshot([settled("failed")]), "ui", 1, "/w")).toMatchObject({
      outcome: "failed",
      reason: null,
    });
    expect(toRunProgressData(snapshot([part({ complete: false })]), "ui", 2, "/w")).toMatchObject({
      outcome: "running",
    });
  });

  it("reads a part from another run as running while alive, else as having no outcome", () => {
    const other = run({ id: "r-2", outcome: "passed", endedAt: "2026-11-21T12:00:00Z" });
    expect(
      toRunProgressData(snapshot([part({ alive: true })], other), "ui", 2, "/w"),
    ).toMatchObject({ outcome: "running", reason: null, settledAt: null });
    expect(
      toRunProgressData(snapshot([part({ alive: false })], other), "ui", 2, "/w"),
    ).toMatchObject({ outcome: "aborted", reason: "dp reported no outcome", settledAt: null });
    expect(
      toRunProgressData(snapshot([part({ alive: false })], null), "ui", 2, "/w"),
    ).toMatchObject({ outcome: "aborted", reason: "dp reported no outcome" });
  });

  it("finds only the entry with the same part and wave", () => {
    const entries = [part({ wave: 1, runId: "r-0" }), part({ part: "api" })];
    expect(toRunProgressData(snapshot(entries), "ui", 2, "/w")).toBeNull();
    expect(toRunProgressData(snapshot(entries), "ui", 1, "/w")?.runId).toBe("r-0");
  });
});

describe("verify mapping", () => {
  const checks = (overrides: Partial<Gate>) =>
    part({
      gate: gate({
        checks: [
          { name: "precheck", state: "PASS", reason: "typecheck passed" },
          { name: "unit", state: "FAIL", reason: "2 tests failed" },
          { name: "integration", state: "BLOCKED", reason: "lock held" },
          { name: "test-adversary", state: "NOT_RUN", reason: "deferred" },
        ],
        ...overrides,
      }),
    });

  it("maps check states and display names for a gate on HEAD", () => {
    expect(toVerifyChecks(checks({}), HEAD, HEAD, null)).toEqual([
      { name: "Precheck", summary: "typecheck passed", state: "pass" },
      { name: "Unit", summary: "2 tests failed", state: "fail" },
      { name: "Integration", summary: "lock held", state: "fail" },
      { name: "Test review", summary: "deferred", state: "pending" },
    ]);
  });

  it("shows a pass recorded on an older revision as stale and leaves a failure failing", () => {
    expect(toVerifyChecks(checks({}), HEAD, OLD, null).map((row) => row.state)).toEqual([
      "stale",
      "fail",
      "fail",
      "pending",
    ]);
  });

  it("keeps a pass when either revision is unknown", () => {
    expect(toVerifyChecks(checks({}), null, OLD, null)[0]?.state).toBe("pass");
    expect(toVerifyChecks(checks({}), HEAD, null, null)[0]?.state).toBe("pass");
  });

  it.each([
    ["evidence:design", "Design"],
    ["ownership", "Ownership"],
    ["contract", "Contract"],
    ["executor", "Executor"],
    ["commit-identity", "Commit identity"],
    ["review", "Review"],
    ["evidence:test-run", "evidence:test-run"],
  ])("names check %s as %s", (name, label) => {
    const entry = part({ gate: gate({ checks: [{ name, state: "PASS", reason: "" }] }) });
    expect(toVerifyChecks(entry, HEAD, HEAD, null)[0]?.name).toBe(label);
  });

  it("shows the running gate's current check as running and later unsettled checks as pending", () => {
    const entry = part({
      gate: gate({
        state: "running",
        currentCheck: "unit",
        checks: [
          { name: "precheck", state: "PASS", reason: "" },
          { name: "unit", state: "NOT_RUN", reason: "" },
          { name: "integration", state: "NOT_RUN", reason: "" },
        ],
      }),
    });
    expect(toVerifyChecks(entry, HEAD, HEAD, null).map((row) => row.state)).toEqual([
      "pass",
      "running",
      "pending",
    ]);
  });

  it("adds a running row for a current check the gate has not recorded yet", () => {
    const entry = part({ gate: gate({ state: "running", currentCheck: "precheck", checks: [] }) });
    expect(toVerifyChecks(entry, HEAD, HEAD, null)).toEqual([
      { name: "Precheck", summary: "", state: "running" },
    ]);
  });

  it("shows no running row once the gate is no longer running", () => {
    const entry = part({
      gate: gate({
        state: "failed",
        currentCheck: "unit",
        checks: [{ name: "unit", state: "FAIL", reason: "" }],
      }),
    });
    expect(toVerifyChecks(entry, HEAD, HEAD, null)[0]?.state).toBe("fail");
  });

  it("draws no gate rows without a gate", () => {
    expect(toVerifyChecks(part({ gate: null }), HEAD, HEAD, null)).toEqual([]);
  });

  it.each([
    [["satisfied", "satisfied", "satisfied"], "pass", "3 of 3 satisfied"],
    [["satisfied", "failed", "stale"], "fail", "1 of 3 satisfied"],
    [["satisfied", "stale", "no-evidence"], "stale", "1 of 3 satisfied"],
    [["satisfied", "no-evidence"], "pending", "1 of 2 satisfied"],
    [["blocked", "needs-match"], "pending", "0 of 2 satisfied"],
  ] as const)("scores acceptance criteria %j as %s", (dispositions, state, summary) => {
    const evidence = {
      assessments: dispositions.map((disposition, index) => ({
        criterion: `criterion ${index}`,
        disposition,
      })),
    };
    expect(toVerifyChecks(part({ gate: null }), HEAD, HEAD, evidence)).toEqual([
      { name: "Acceptance criteria", summary, state },
    ]);
  });

  it("puts the acceptance criteria row after the gate rows and omits it with no criteria", () => {
    const evidence = { assessments: [{ criterion: "c", disposition: "satisfied" }] };
    expect(toVerifyChecks(checks({}), HEAD, HEAD, evidence).map((row) => row.name)).toEqual([
      "Precheck",
      "Unit",
      "Integration",
      "Test review",
      "Acceptance criteria",
    ]);
    expect(toVerifyChecks(part({ gate: null }), HEAD, HEAD, { assessments: [] })).toEqual([]);
  });
});

const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: ChildProcessSpawner.ExitCode(code),
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

type Reply = ProcessRunner.ProcessRunOutput | "missing";
interface Replies {
  readonly live: Reply;
  readonly evidence: Reply;
  readonly head: Reply;
  readonly commonDir: Reply;
}

const command = (text: string, out: string | null = null, cwd = "/repo") => ({
  threadId: THREAD,
  turnItemId: TurnItemId.make("item-1"),
  command: text,
  output: out,
  exitCode: 0,
  cwd,
  completedAt: null,
});

const setup = Effect.fnUntraced(function* () {
  const realFs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-wave-source-" });
  const feedDir = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-wave-feed-" });
  const feedFile = path.join(feedDir, "runs.jsonl");
  const work = path.join(root, ".claude", "work");
  yield* realFs.makeDirectory(work, { recursive: true });

  const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
  const processed = yield* Queue.unbounded<void>();
  const watched: Array<string> = [];
  const procFiles = new Map<string, string>();
  const procReads: Array<string> = [];
  const fs = {
    ...realFs,
    // No /proc/stat means an unknown process, so the run is retried as it always was.
    readFileString: (target: string, encoding?: string) => {
      if (!target.startsWith("/proc/")) return realFs.readFileString(target, encoding);
      procReads.push(target);
      const text = procFiles.get(target);
      return text === undefined
        ? realFs.readFileString(`/missing-proc${target}`, encoding)
        : Effect.succeed(text);
    },
    watch: (target: string, options?: FileSystem.WatchOptions) => {
      watched.push(target);
      options?.onReady?.();
      return Stream.fromQueue(events).pipe(Stream.tap(() => Queue.offer(processed, undefined)));
    },
  } satisfies FileSystem.FileSystem;

  let replies: Replies = {
    live: "missing",
    evidence: "missing",
    head: output(`${HEAD}\n`),
    commonDir: output("", 128),
  };
  const calls: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];
  const run: ProcessRunner.ProcessRunner["Service"]["run"] = (input) => {
    calls.push({ command: input.command, args: input.args });
    const reply =
      input.command === "git"
        ? input.args.includes("--git-common-dir")
          ? replies.commonDir
          : replies.head
        : input.args[0] === "verify"
          ? replies.evidence
          : replies.live;
    return reply === "missing"
      ? Effect.fail(
          new ProcessRunner.ProcessSpawnError({
            command: input.command,
            argumentCount: input.args.length,
            cause: new Error("ENOENT"),
          }),
        )
      : Effect.succeed(reply);
  };
  const pidThreads = new Map<number, ThreadId | null>();
  const dirThreads = new Map<string, ReadonlyArray<ThreadId>>();
  const lookups: Array<string> = [];
  const services = Layer.mergeAll(
    Layer.succeed(FileSystem.FileSystem, fs),
    Layer.succeed(Path.Path, path),
    Layer.succeed(ProcessRunner.ProcessRunner, { run }),
    Layer.succeed(HostProcess.Environment, { DP_RUN_FEED: feedFile }),
    Layer.mock(PluginThreadIndex)({
      threadForPid: (pid) => {
        lookups.push(`pid ${pid}`);
        return Effect.succeed(pidThreads.get(pid) ?? null);
      },
      threadsByDir: Effect.sync(() => {
        lookups.push("dirs");
        return new Map(dirThreads);
      }),
    }),
  );
  const source = yield* dispatchWaveSource.pipe(Effect.provide(services));
  return {
    source,
    services,
    root,
    work,
    calls,
    watched,
    events,
    processed,
    feedDir,
    feedFile,
    pidThreads,
    dirThreads,
    lookups,
    procFiles,
    procReads,
    appendFeed: (text: string) => realFs.writeFileString(feedFile, text, { flag: "a" }),
    reply: (next: Partial<Replies>) => {
      replies = { ...replies, ...next };
    },
    cardsFor: (threadId: ThreadId) =>
      source.cardsForThread!(threadId).pipe(Effect.provide(services)),
    resolve: (kind: "dispatch.runProgress" | "dispatch.verify", key: string) =>
      source.resolve({ kind, key }, THREAD).pipe(Effect.provide(services)),
  };
});

const openedRow = (dir: string, overrides: Record<string, unknown> = {}) =>
  `${JSON.stringify({
    schema: "dp-run/1",
    ts: "2026-11-21T10:00:00Z",
    event: "run-opened",
    run: "r-1",
    dir,
    part: "ui",
    wave: 2,
    spec: "x.md",
    pid: RUN_PID,
    phases: 2,
    ...overrides,
  })}\n`;

const settledRow = (dir: string, overrides: Record<string, unknown> = {}) =>
  `${JSON.stringify({
    schema: "dp-run/1",
    ts: "2026-11-21T10:30:00Z",
    event: "run-settled",
    run: "r-1",
    dir,
    part: "ui",
    wave: 2,
    pid: RUN_PID,
    outcome: "passed",
    ...overrides,
  })}\n`;

const liveJson = (parts: ReadonlyArray<DispatchLivePart>, current: Run | null = run()) =>
  output(
    JSON.stringify({
      schema: "mc/1",
      generatedAt: "2026-11-21T10:05:00Z",
      dir: "/w",
      staleAfterMs: 6000,
      history: [],
      run: current === null ? null : { ...current, waves: 2 },
      parts: parts.map((entry) => ({
        ...entry,
        children: entry.children.map((c) => ({ ...c, model: "m", tokensIn: 1 })),
      })),
    }),
  );

const OPENED_SECONDS = Date.parse("2026-11-21T10:00:00Z") / 1000;
const BOOT_SECONDS = OPENED_SECONDS - 100_000;
const stat = (pid: number, startedSeconds: number) =>
  `${pid} (dp wave) S ${Array.from({ length: 18 }, () => "0").join(" ")} ${
    (startedSeconds - BOOT_SECONDS) * 100
  } 0 0\n`;

const loopRow = (
  dir: string,
  event: "fixloop-opened" | "fixloop-moved" | "fixloop-settled" | "gate-settled",
  ts: string,
  fields: Record<string, unknown>,
) =>
  `${JSON.stringify({
    schema: "dp-run/1",
    ts,
    event,
    run: "r-1",
    dir,
    part: "ui",
    wave: 2,
    ...(event === "gate-settled" ? {} : { pid: LOOP_PID }),
    ...fields,
  })}\n`;

const loopOpened = (dir: string, overrides: Record<string, unknown> = {}) =>
  loopRow(dir, "fixloop-opened", LOOP_OPENED, {
    phase: "3",
    state: "fixing",
    try: 1,
    fault: "The watcher misses a rename",
    ...overrides,
  });

it.layer(NodeServices.layer)("dispatch wave source", (it) => {
  it.effect("recognises wave legs as run progress or verify refs keyed by dir, part and wave", () =>
    Effect.gen(function* () {
      const { source } = yield* setup();
      const refs = (text: string, out: string | null = null, cwd = "/repo") =>
        source.recognize(command(text, out, cwd)).map((ref) => `${ref.kind} ${ref.key}`);

      expect(refs("dp wave run 2 --spec .claude/plans/x.md --part ui --dir /w")).toEqual([
        "dispatch.runProgress /w#ui#2",
      ]);
      expect(refs("dp wave wait 2 --part ui --leg gate")).toEqual(["dispatch.verify /repo#ui"]);
      expect(refs("dp wave wait 2 --part ui --leg run")).toEqual([
        "dispatch.runProgress /repo#ui#2",
      ]);
      expect(refs("dp wave wait 3 --part ui")).toEqual(["dispatch.runProgress /repo#ui#3"]);
      expect(refs("dp wave status 2")).toEqual(["dispatch.runProgress /repo#wave-2#2"]);
      expect(refs("dp wave gate 2 --part=ui --dir sub")).toEqual(["dispatch.verify /repo/sub#ui"]);
      expect(refs("dp wave settle 2 --phase 3 --part ui")).toEqual(["dispatch.verify /repo#ui"]);
      expect(refs("cd /w && dp wave run --part ui 4", null, "/elsewhere")).toEqual([
        "dispatch.runProgress /w#ui#4",
      ]);
    }),
  );

  it.effect("recognises the launch line, taking part and dir from the same segment", () =>
    Effect.gen(function* () {
      const { source } = yield* setup();
      const refs = (text: string, out: string) =>
        source.recognize(command(text, out)).map((ref) => `${ref.kind} ${ref.key}`);

      expect(
        refs(
          "dp wave settle 2 --phase 3 --part ui --dir /w",
          "dp: wave 2 gate launched (pid 41)\n",
        ),
      ).toEqual(["dispatch.verify /w#ui"]);
      expect(
        refs(
          "dp wave run 2 --part ui --dir /w --json",
          "starting\ndp: wave 2 run launched (pid 7)\n",
        ),
      ).toEqual(["dispatch.runProgress /w#ui#2"]);
      expect(refs("./launch.sh", "dp: wave 5 run launched (pid 9)")).toEqual([
        "dispatch.runProgress /repo#wave-5#5",
      ]);
      expect(refs("cat log", "note: dp: wave 5 run launched (pid 9)")).toEqual([]);
    }),
  );

  it.effect("recognises no card for dp verify, which names no part", () =>
    Effect.gen(function* () {
      const { source } = yield* setup();
      for (const text of [
        "dp verify evidence .claude/plans/x.md",
        "dp verify ears x.md --dir /w",
        "dp verify log run",
      ]) {
        expect(source.recognize(command(text)), text).toEqual([]);
      }
    }),
  );

  it.effect("recognises nothing for other dp verbs or unresolvable arguments", () =>
    Effect.gen(function* () {
      const { source } = yield* setup();
      for (const text of [
        "dp wave abort 2 --part ui",
        "dp wave live --json",
        "dp wave status",
        "dp wave run",
        "dp wave run 0",
        "dp wave run $N",
        "dp wave run 2 --dir $HOME/w",
        "dp wave wait 2 --leg other",
        "echo dp wave run 2",
        "dp spec lint x.md",
      ]) {
        expect(source.recognize(command(text)), text).toEqual([]);
      }
    }),
  );

  it.effect("resolves a run progress card from dp wave live in the checkout", () =>
    Effect.gen(function* () {
      const { resolve, reply, calls, watched, work, root } = yield* setup();
      reply({
        live: liveJson([
          part({
            dir: root,
            children: [
              child({ id: "2", phase: "2", attempt: 2, costUsd: 0.75 }),
              child({ id: "3", phase: "3", state: "settled", disposition: "settled", costUsd: 1 }),
            ],
          }),
        ]),
      });
      const card = yield* resolve("dispatch.runProgress", `${root}#ui#2`);
      expect(card).toMatchObject({
        kind: "dispatch.runProgress",
        actions: [],
        data: {
          runId: "r-1",
          dir: root,
          part: "ui",
          wave: 2,
          outcome: "running",
          phases: [
            { id: "2", state: "running", attempt: 2 },
            { id: "3", state: "done", attempt: null },
          ],
          phasesTotal: 2,
          costUsd: 1.75,
        },
      });
      expect(calls).toEqual([{ command: "dp", args: ["wave", "live", "--dir", root, "--json"] }]);
      expect(watched).toEqual([work]);
      expect(yield* resolve("dispatch.runProgress", `${root}#ui#3`)).toBeNull();
    }),
  );

  it.effect(
    "resolves a verify card with gate rows, acceptance criteria and the gate revision",
    () =>
      Effect.gen(function* () {
        const { resolve, reply, root, work, calls } = yield* setup();
        const fs = yield* FileSystem.FileSystem;
        yield* fs.writeFileString(
          `${work}/gate-attempts.jsonl`,
          [
            JSON.stringify({ part: "ui", wave: 2, revision: OLD, verdict: "passed" }),
            JSON.stringify({ part: "ui", wave: 2, revision: HEAD, verdict: "passed" }),
            "{ not json",
            JSON.stringify({ part: "api", wave: 2, revision: "c".repeat(40) }),
            JSON.stringify({ part: "ui", wave: 1, revision: "d".repeat(40) }),
            "",
          ].join("\n"),
        );
        reply({
          live: liveJson([
            part({ wave: 1, spec: `${root}/.claude/plans/old.md`, gate: gate() }),
            part({
              spec: ".claude/plans/widgets.md",
              gate: gate({ checks: [{ name: "precheck", state: "PASS", reason: "ok" }] }),
            }),
          ]),
          evidence: output(
            JSON.stringify({
              headCommit: HEAD,
              assessments: [
                { criterion: "a", disposition: "satisfied", matches: [] },
                { criterion: "b", disposition: "no-evidence", matches: [] },
              ],
            }),
          ),
        });
        const card = yield* resolve("dispatch.verify", `${root}#ui`);
        expect(card).toEqual({
          kind: "dispatch.verify",
          updatedAt: "1970-01-01T00:00:00.000Z",
          actions: [
            {
              id: "rerun",
              label: "Re-run",
              type: "message",
              message: "Re-run verification for widgets.",
            },
          ],
          data: {
            task: "widgets",
            specPath: `${root}/.claude/plans/widgets.md`,
            dir: root,
            revision: HEAD,
            checks: [
              { name: "Precheck", summary: "ok", state: "pass" },
              { name: "Acceptance criteria", summary: "1 of 2 satisfied", state: "pending" },
            ],
          },
        });
        expect(calls).toContainEqual({
          command: "dp",
          args: ["verify", "evidence", `${root}/.claude/plans/widgets.md`],
        });
        expect(calls).toContainEqual({ command: "git", args: ["rev-parse", "HEAD"] });
      }),
  );

  it.effect("shows a pass from an older gate revision as stale against the checkout's HEAD", () =>
    Effect.gen(function* () {
      const { resolve, reply, root, work } = yield* setup();
      const fs = yield* FileSystem.FileSystem;
      yield* fs.writeFileString(
        `${work}/gate-attempts.jsonl`,
        `${JSON.stringify({ part: "ui", wave: 2, revision: OLD })}\n`,
      );
      reply({
        live: liveJson([
          part({ gate: gate({ checks: [{ name: "unit", state: "PASS", reason: "" }] }) }),
        ]),
      });
      const card = yield* resolve("dispatch.verify", `${root}#ui`);
      expect(card?.data).toMatchObject({
        revision: OLD,
        checks: [{ name: "Unit", summary: "", state: "stale" }],
      });
    }),
  );

  it.effect("reads and watches the gate attempts in the owning checkout of a linked worktree", () =>
    Effect.gen(function* () {
      const { resolve, reply, root, work, watched } = yield* setup();
      const fs = yield* FileSystem.FileSystem;
      const owner = yield* fs.makeTempDirectoryScoped({ prefix: "t3-wave-owner-" });
      const ownerWork = `${owner}/.claude/work`;
      yield* fs.makeDirectory(ownerWork, { recursive: true });
      yield* fs.writeFileString(
        `${ownerWork}/gate-attempts.jsonl`,
        `${JSON.stringify({ part: "ui", wave: 2, revision: OLD })}\n`,
      );
      yield* fs.writeFileString(
        `${work}/gate-attempts.jsonl`,
        `${JSON.stringify({ part: "ui", wave: 2, revision: "e".repeat(40) })}\n`,
      );
      reply({
        commonDir: output(`${owner}/.git\n`),
        live: liveJson([
          part({ gate: gate({ checks: [{ name: "unit", state: "PASS", reason: "" }] }) }),
        ]),
      });
      const card = yield* resolve("dispatch.verify", `${root}#ui`);
      expect(card?.data).toMatchObject({
        revision: OLD,
        checks: [{ name: "Unit", summary: "", state: "stale" }],
      });
      expect(watched).toContain(ownerWork);
    }),
  );

  it.effect("reads only the last 256 KiB of the gate attempts, from a whole line", () =>
    Effect.gen(function* () {
      const { resolve, reply, root, work } = yield* setup();
      const fs = yield* FileSystem.FileSystem;
      const filler = `${JSON.stringify({ part: "api", wave: 2, revision: OLD, note: "x".repeat(1000) })}\n`;
      yield* fs.writeFileString(
        `${work}/gate-attempts.jsonl`,
        [
          JSON.stringify({ part: "ui", wave: 2, revision: OLD }),
          filler.repeat(300),
          JSON.stringify({ part: "ui", wave: 3, revision: HEAD }),
          "",
        ].join("\n"),
      );
      reply({ live: liveJson([part({ gate: gate() })]) });
      expect((yield* resolve("dispatch.verify", `${root}#ui`))?.data).toMatchObject({
        revision: null,
      });
      reply({ live: liveJson([part({ wave: 3, gate: gate() })]) });
      yield* TestClock.adjust("1 second");
      expect((yield* resolve("dispatch.verify", `${root}#ui`))?.data).toMatchObject({
        revision: HEAD,
      });
    }),
  );

  it.effect("runs dp wave live once for the cards of one refresh and again after it", () =>
    Effect.gen(function* () {
      const { resolve, reply, root, calls } = yield* setup();
      reply({ live: liveJson([part({ gate: gate() }), part({ wave: 3 })]) });
      const live = () => calls.filter((call) => call.args[0] === "wave").length;
      yield* Effect.all(
        [
          resolve("dispatch.runProgress", `${root}#ui#2`),
          resolve("dispatch.runProgress", `${root}#ui#3`),
          resolve("dispatch.verify", `${root}#ui`),
        ],
        { concurrency: "unbounded" },
      );
      expect(live()).toBe(1);

      yield* TestClock.adjust("1 second");
      yield* resolve("dispatch.runProgress", `${root}#ui#2`);
      expect(live()).toBe(2);
    }),
  );

  it.effect(
    "omits the acceptance row and the revision when dp and the attempt log yield nothing",
    () =>
      Effect.gen(function* () {
        const { resolve, reply, root } = yield* setup();
        reply({
          live: liveJson([part({ spec: "/w/.claude/plans/x.md", gate: null })]),
          evidence: output("boom", 1),
          head: "missing",
        });
        expect((yield* resolve("dispatch.verify", `${root}#ui`))?.data).toMatchObject({
          task: "x",
          revision: null,
          checks: [],
        });
      }),
  );

  it.effect.each([
    ["dp is missing", "missing"],
    ["dp fails", output("", 1)],
    ["the record is not JSON", output("not json")],
    ["the record has another schema", output(JSON.stringify({ schema: "mc/2", parts: [] }))],
    ["no part matches", output(JSON.stringify({ schema: "mc/1", run: null, parts: [] }))],
  ] as const)("draws no card when %s", ([, live]) =>
    Effect.gen(function* () {
      const { resolve, reply, root } = yield* setup();
      reply({ live });
      expect(yield* resolve("dispatch.runProgress", `${root}#ui#2`)).toBeNull();
      expect(yield* resolve("dispatch.verify", `${root}#ui`)).toBeNull();
    }),
  );

  it.effect("resolves no card for another kind or a malformed key", () =>
    Effect.gen(function* () {
      const { source, services, resolve, reply, root } = yield* setup();
      reply({ live: liveJson([part()]) });
      expect(
        yield* source
          .resolve({ kind: "dispatch.plan", key: `${root}#ui` }, THREAD)
          .pipe(Effect.provide(services)),
      ).toBeNull();
      expect(yield* resolve("dispatch.runProgress", `${root}#ui`)).toBeNull();
      expect(yield* resolve("dispatch.runProgress", `${root}#ui#x`)).toBeNull();
      expect(yield* resolve("dispatch.verify", `${root}#`)).toBeNull();
    }),
  );

  it.effect("keeps updatedAt while a card is unchanged and moves it when the run changes", () =>
    Effect.gen(function* () {
      const { resolve, reply, root } = yield* setup();
      reply({ live: liveJson([part({ children: [child({ id: "2", phase: "2" })] })]) });
      const first = yield* resolve("dispatch.runProgress", `${root}#ui#2`);
      yield* TestClock.adjust("5 seconds");
      expect((yield* resolve("dispatch.runProgress", `${root}#ui#2`))?.updatedAt).toBe(
        first?.updatedAt,
      );

      reply({
        live: liveJson([
          part({ children: [child({ id: "2", phase: "2", disposition: "settled" })] }),
        ]),
      });
      yield* TestClock.adjust("1 second");
      const now = yield* DateTime.now;
      expect((yield* resolve("dispatch.runProgress", `${root}#ui#2`))?.updatedAt).toBe(
        DateTime.formatIso(now),
      );
    }),
  );

  it.effect("signals a change one second after a run record changes, ignoring telemetry", () =>
    Effect.gen(function* () {
      const { source, services, resolve, reply, events, processed, root } = yield* setup();
      reply({ live: liveJson([part()]) });
      const seen = yield* Queue.unbounded<void>();
      yield* Stream.runForEach(source.changes!, () => Queue.offer(seen, undefined)).pipe(
        Effect.provide(services),
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* resolve("dispatch.runProgress", `${root}#ui#2`);

      for (const name of [
        "events.jsonl",
        "telemetry",
        "wave-run-2.json.alive",
        "provisioned.json",
      ]) {
        yield* Queue.offer(events, { _tag: "Update", path: `${root}/.claude/work/${name}` });
        yield* Queue.take(processed);
      }
      yield* TestClock.adjust("2 seconds");
      expect(yield* Queue.size(seen)).toBe(0);

      for (const name of [
        "wave-run-2.json",
        "wave-run-2.json.gate",
        "gate-attempts.jsonl",
        "VERIFIED.jsonl",
      ]) {
        yield* Queue.offer(events, { _tag: "Update", path: `${root}/.claude/work/${name}` });
        yield* Queue.take(processed);
        yield* TestClock.adjust("999 millis");
        expect(yield* Queue.size(seen), name).toBe(0);
        yield* TestClock.adjust("1 millis");
        yield* Queue.take(seen);
      }
    }),
  );

  describe("cards found by run directory", () => {
    const runCardId = (root: string, partName = "ui", wave = 2) =>
      `dispatch.runProgress:${root}#${partName}#${wave}`;

    it.effect(
      "shows a run launched by a wrapper with no recognised command, placed at its start",
      () =>
        Effect.gen(function* () {
          const { cardsFor, reply, root, work, feedDir, watched, pidThreads, appendFeed, calls } =
            yield* setup();
          pidThreads.set(RUN_PID, THREAD);
          yield* appendFeed(openedRow(root));
          reply({ live: liveJson([part({ dir: root })]) });
          const cards = yield* cardsFor(THREAD);
          expect(cards).toHaveLength(1);
          expect(cards[0]).toMatchObject({
            id: runCardId(root),
            kind: "dispatch.runProgress",
            threadId: THREAD,
            placement: { type: "time", at: "2026-11-21T10:00:00Z" },
            data: { runId: "r-1", dir: root, part: "ui", wave: 2, outcome: "running" },
          });
          expect(calls).toEqual([
            { command: "dp", args: ["wave", "live", "--dir", root, "--json"] },
          ]);
          expect(watched).toContain(work);
          expect(watched).toContain(feedDir);
        }),
    );

    it.effect(
      "gives a run also recognised from `dp wave run` the card id of the recognised ref",
      () =>
        Effect.gen(function* () {
          const { source, cardsFor, reply, root, pidThreads, appendFeed } = yield* setup();
          pidThreads.set(RUN_PID, THREAD);
          yield* appendFeed(openedRow(root));
          reply({ live: liveJson([part({ dir: root })]) });
          const refs = source.recognize(
            command(`dp wave run 2 --spec x.md --part ui --dir ${root}`, null, "/elsewhere"),
          );
          expect(refs).toHaveLength(1);
          const cards = yield* cardsFor(THREAD);
          expect(cards.map((card) => card.id)).toEqual([`${refs[0]!.kind}:${refs[0]!.key}`]);
        }),
    );

    it.effect("shows the card only in the thread the launching process names", () =>
      Effect.gen(function* () {
        const { cardsFor, reply, root, pidThreads, dirThreads, appendFeed } = yield* setup();
        pidThreads.set(RUN_PID, OTHER_THREAD);
        dirThreads.set(root, [THREAD]);
        yield* appendFeed(openedRow(root));
        reply({ live: liveJson([part({ dir: root })]) });
        expect(yield* cardsFor(THREAD)).toEqual([]);
        expect((yield* cardsFor(OTHER_THREAD)).map((card) => card.threadId)).toEqual([
          OTHER_THREAD,
        ]);
      }),
    );

    it.effect("attributes a run whose process is gone to the one thread in its directory", () =>
      Effect.gen(function* () {
        const { cardsFor, reply, root, dirThreads, appendFeed, lookups } = yield* setup();
        yield* appendFeed(openedRow(root));
        reply({ live: liveJson([part({ dir: root })]) });

        dirThreads.set(root, [THREAD, OTHER_THREAD]);
        expect(yield* cardsFor(THREAD)).toEqual([]);
        expect(yield* cardsFor(OTHER_THREAD)).toEqual([]);

        dirThreads.set(root, []);
        expect(yield* cardsFor(THREAD)).toEqual([]);

        dirThreads.set(root, [THREAD]);
        expect((yield* cardsFor(THREAD)).map((card) => card.id)).toEqual([runCardId(root)]);
        expect(yield* cardsFor(OTHER_THREAD)).toEqual([]);
        expect(lookups).toContain("dirs");

        dirThreads.set(root, [THREAD, OTHER_THREAD]);
        expect(yield* cardsFor(THREAD)).toEqual([]);
      }),
    );

    it.effect("keeps showing the card in the thread found while the process lived", () =>
      Effect.gen(function* () {
        const { cardsFor, reply, root, pidThreads, dirThreads, appendFeed } = yield* setup();
        pidThreads.set(RUN_PID, THREAD);
        yield* appendFeed(openedRow(root));
        reply({ live: liveJson([part({ dir: root })]) });
        expect(yield* cardsFor(THREAD)).toHaveLength(1);

        pidThreads.delete(RUN_PID);
        dirThreads.set(root, [OTHER_THREAD]);
        yield* TestClock.adjust("1 second");
        expect((yield* cardsFor(THREAD)).map((card) => card.id)).toEqual([runCardId(root)]);
        expect(yield* cardsFor(OTHER_THREAD)).toEqual([]);
      }),
    );

    it.effect(
      "shows the verify card too once the part's gate exists, placed at the gate start",
      () =>
        Effect.gen(function* () {
          const { cardsFor, reply, root, pidThreads, appendFeed } = yield* setup();
          pidThreads.set(RUN_PID, THREAD);
          yield* appendFeed(openedRow(root));
          reply({
            live: liveJson([
              part({
                dir: root,
                gate: gate({
                  state: "running",
                  currentCheck: "unit",
                  startedAt: "2026-11-21T10:30:00Z",
                  checks: [{ name: "precheck", state: "PASS", reason: "ok" }],
                }),
              }),
            ]),
          });
          const cards = yield* cardsFor(THREAD);
          const byKind = Object.fromEntries(cards.map((card) => [card.kind, card]));
          expect(Object.keys(byKind).toSorted()).toEqual([
            "dispatch.runProgress",
            "dispatch.verify",
          ]);
          expect(byKind["dispatch.verify"]).toMatchObject({
            id: `dispatch.verify:${root}#ui`,
            threadId: THREAD,
            placement: { type: "time", at: "2026-11-21T10:30:00Z" },
            data: { dir: root },
          });
          expect(byKind["dispatch.runProgress"]?.placement).toEqual({
            type: "time",
            at: "2026-11-21T10:00:00Z",
          });
        }),
    );

    it.effect("places the verify card at the run start when the gate has no start time", () =>
      Effect.gen(function* () {
        const { cardsFor, reply, root, pidThreads, appendFeed } = yield* setup();
        pidThreads.set(RUN_PID, THREAD);
        yield* appendFeed(openedRow(root));
        reply({ live: liveJson([part({ dir: root, gate: gate() })]) });
        const verify = (yield* cardsFor(THREAD)).find((card) => card.kind === "dispatch.verify");
        expect(verify?.placement).toEqual({ type: "time", at: "2026-11-21T10:00:00Z" });
      }),
    );

    it.effect("shows no verify card while the part has no gate", () =>
      Effect.gen(function* () {
        const { cardsFor, reply, root, pidThreads, appendFeed } = yield* setup();
        pidThreads.set(RUN_PID, THREAD);
        yield* appendFeed(openedRow(root));
        reply({ live: liveJson([part({ dir: root, gate: null })]) });
        expect((yield* cardsFor(THREAD)).map((card) => card.kind)).toEqual([
          "dispatch.runProgress",
        ]);
      }),
    );

    it.effect.each([
      ["dp is missing", "missing"],
      ["dp wave live exits non-zero", output("", 1)],
      ["dp wave live prints unreadable output", output("not json")],
    ] as const)("shows no card when %s, and the card on a later good refresh", ([, bad]) =>
      Effect.gen(function* () {
        const { cardsFor, reply, root, pidThreads, appendFeed } = yield* setup();
        pidThreads.set(RUN_PID, THREAD);
        yield* appendFeed(openedRow(root));
        reply({ live: bad });
        expect(yield* cardsFor(THREAD)).toEqual([]);

        reply({ live: liveJson([part({ dir: root })]) });
        yield* TestClock.adjust("1 second");
        expect((yield* cardsFor(THREAD)).map((card) => card.id)).toEqual([runCardId(root)]);
      }),
    );

    it.effect("shows no card for a run whose part the record does not hold", () =>
      Effect.gen(function* () {
        const { cardsFor, reply, root, pidThreads, appendFeed } = yield* setup();
        pidThreads.set(RUN_PID, THREAD);
        yield* appendFeed(openedRow(root, { part: "api" }));
        reply({ live: liveJson([part({ dir: root })]) });
        expect(yield* cardsFor(THREAD)).toEqual([]);
      }),
    );

    it.effect("says that a run's record cannot be read only while its file is broken", () =>
      Effect.gen(function* () {
        const { cardsFor, reply, root, work, pidThreads, appendFeed } = yield* setup();
        const fs = yield* FileSystem.FileSystem;
        pidThreads.set(RUN_PID, THREAD);
        yield* appendFeed(openedRow(root));
        reply({ live: liveJson([]) });
        expect(yield* cardsFor(THREAD)).toEqual([]);
        yield* fs.writeFileString(`${work}/wave-run-2.json`, '{"runId": "r-');
        expect(yield* cardsFor(THREAD)).toMatchObject([
          { data: { part: "ui", wave: 2, phases: [], unreadable: true } },
        ]);
        yield* fs.writeFileString(`${work}/wave-run-2.json`, "{}");
        expect(yield* cardsFor(THREAD)).toEqual([]);
      }),
    );

    it.effect("shows no card, and no failure, when the run feed file does not exist", () =>
      Effect.gen(function* () {
        const { source, cardsFor, reply, root } = yield* setup();
        reply({ live: liveJson([part({ dir: root })]) });
        expect(yield* cardsFor(THREAD)).toEqual([]);
        expect(
          source.recognize(command(`dp wave run 2 --part ui --dir ${root}`)).map((ref) => ref.key),
        ).toEqual([`${root}#ui#2`]);
      }),
    );

    it.effect("ignores feed rows that are not run openings or do not decode", () =>
      Effect.gen(function* () {
        const { cardsFor, reply, root, pidThreads, appendFeed } = yield* setup();
        pidThreads.set(RUN_PID, THREAD);
        yield* appendFeed(
          [
            JSON.stringify({
              schema: "dp-run/1",
              ts: "2026-11-21T10:00:00Z",
              event: "run-settled",
              run: "r-1",
              dir: root,
              part: "ui",
              wave: 2,
              pid: RUN_PID,
              outcome: "passed",
            }),
            "{ not json",
            "",
          ].join("\n"),
        );
        reply({ live: liveJson([part({ dir: root })]) });
        expect(yield* cardsFor(THREAD)).toEqual([]);
      }),
    );

    it.effect("reads only the bytes added since the last read and replaces a rerun's row", () =>
      Effect.gen(function* () {
        const { cardsFor, reply, root, pidThreads, appendFeed, feedFile } = yield* setup();
        const fs = yield* FileSystem.FileSystem;
        pidThreads.set(RUN_PID, THREAD);
        yield* appendFeed(openedRow(root));
        reply({
          live: liveJson([
            part({ dir: root, part: "ui", wave: 2 }),
            part({ dir: root, part: "ui", wave: 3 }),
            part({ dir: root, part: "api", wave: 2 }),
          ]),
        });
        expect((yield* cardsFor(THREAD)).map((card) => card.id)).toEqual([runCardId(root)]);

        // Same length, so a reader that started over would now also see the wave 3 opening.
        const first = openedRow(root);
        yield* fs.writeFileString(feedFile, openedRow(root, { wave: 3 }));
        yield* appendFeed(openedRow(root, { part: "api" }));
        expect(first.length).toBe(openedRow(root, { wave: 3 }).length);
        expect((yield* cardsFor(THREAD)).map((card) => card.id).toSorted()).toEqual([
          runCardId(root, "api"),
          runCardId(root),
        ]);
      }),
    );

    it.effect("keeps one row per part and wave, the later run replacing the earlier", () =>
      Effect.gen(function* () {
        const { cardsFor, reply, root, pidThreads, appendFeed, lookups } = yield* setup();
        pidThreads.set(RUN_PID, OTHER_THREAD);
        pidThreads.set(RUN_PID + 1, THREAD);
        yield* appendFeed(openedRow(root));
        yield* appendFeed(
          openedRow(root, { run: "r-2", pid: RUN_PID + 1, ts: "2026-11-21T11:00:00Z" }),
        );
        reply({ live: liveJson([part({ dir: root, runId: "r-2" })]) });
        const cards = yield* cardsFor(THREAD);
        expect(cards.map((card) => card.placement)).toEqual([
          { type: "time", at: "2026-11-21T11:00:00Z" },
        ]);
        expect(lookups).not.toContain(`pid ${RUN_PID}`);
        expect(yield* cardsFor(OTHER_THREAD)).toEqual([]);
      }),
    );

    it.effect("signals a change when the run feed changes, and only for the run feed's file", () =>
      Effect.gen(function* () {
        const { source, services, cardsFor, events, processed, feedDir } = yield* setup();
        const seen = yield* Queue.unbounded<void>();
        yield* Stream.runForEach(source.changes!, () => Queue.offer(seen, undefined)).pipe(
          Effect.provide(services),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* cardsFor(THREAD);

        for (const path of [`${feedDir}/runs.jsonl.1`, `${feedDir}/telemetry`]) {
          yield* Queue.offer(events, { _tag: "Update", path });
          yield* Queue.take(processed);
        }
        yield* TestClock.adjust("2 seconds");
        expect(yield* Queue.size(seen)).toBe(0);

        yield* Queue.offer(events, { _tag: "Update", path: `${feedDir}/runs.jsonl` });
        yield* Queue.take(processed);
        yield* TestClock.adjust("999 millis");
        expect(yield* Queue.size(seen)).toBe(0);
        yield* TestClock.adjust("1 millis");
        yield* Queue.take(seen);
      }),
    );
  });

  describe("finding the thread of a run", () => {
    const runCardId = (root: string) => `dispatch.runProgress:${root}#ui#2`;
    const pidReads = (lookups: ReadonlyArray<string>) =>
      lookups.filter((lookup) => lookup.startsWith("pid "));
    const dirReads = (lookups: ReadonlyArray<string>) =>
      lookups.filter((lookup) => lookup === "dirs");

    it.effect(
      "reads the directory-to-thread mapping once per call, however many runs are settled",
      () =>
        Effect.gen(function* () {
          const { cardsFor, reply, root, appendFeed, lookups } = yield* setup();
          const historical = Array.from({ length: 12 }, (_, index) => `/history/checkout-${index}`);
          for (const dir of historical) {
            yield* appendFeed(openedRow(dir));
            yield* appendFeed(settledRow(dir));
          }
          yield* appendFeed(openedRow(root));
          reply({ live: liveJson([part({ dir: root })]) });

          yield* cardsFor(THREAD);
          expect(dirReads(lookups)).toHaveLength(1);
          expect(pidReads(lookups)).toEqual([`pid ${RUN_PID}`]);

          yield* cardsFor(THREAD);
          expect(dirReads(lookups)).toHaveLength(2);
        }),
    );

    it.effect("does not read the directory mapping when every run already has its thread", () =>
      Effect.gen(function* () {
        const { cardsFor, reply, root, pidThreads, appendFeed, lookups } = yield* setup();
        pidThreads.set(RUN_PID, THREAD);
        yield* appendFeed(openedRow(root));
        reply({ live: liveJson([part({ dir: root })]) });
        yield* cardsFor(THREAD);
        yield* cardsFor(THREAD);
        expect(dirReads(lookups)).toHaveLength(0);
      }),
    );

    it.effect("reads a live run's process once across refreshes", () =>
      Effect.gen(function* () {
        const { cardsFor, reply, root, pidThreads, appendFeed, lookups } = yield* setup();
        pidThreads.set(RUN_PID, THREAD);
        yield* appendFeed(openedRow(root));
        reply({ live: liveJson([part({ dir: root })]) });
        for (let refresh = 0; refresh < 3; refresh += 1) {
          expect(yield* cardsFor(THREAD)).toHaveLength(1);
          yield* TestClock.adjust("1 second");
        }
        expect(pidReads(lookups)).toEqual([`pid ${RUN_PID}`]);
      }),
    );

    it.effect("never looks up a run that has settled, and never asks dp about it", () =>
      Effect.gen(function* () {
        const { cardsFor, reply, root, pidThreads, appendFeed, lookups, calls } = yield* setup();
        pidThreads.set(RUN_PID, THREAD);
        yield* appendFeed(openedRow(root));
        yield* appendFeed(settledRow(root));
        reply({ live: liveJson([part({ dir: root })]) });
        expect(yield* cardsFor(THREAD)).toEqual([]);
        expect(pidReads(lookups)).toEqual([]);
        expect(calls).toEqual([]);
      }),
    );

    it.effect.each([
      ["its part is no longer alive", { alive: false }],
      ["dp reports another run for the part", { runId: "r-2" }],
    ] as const)("never looks up a run whose process is not the live one: %s", ([, overrides]) =>
      Effect.gen(function* () {
        const { cardsFor, reply, root, pidThreads, appendFeed, lookups } = yield* setup();
        pidThreads.set(RUN_PID, THREAD);
        yield* appendFeed(openedRow(root));
        reply({ live: liveJson([part({ dir: root, ...overrides })]) });
        yield* cardsFor(THREAD);
        yield* cardsFor(THREAD);
        expect(pidReads(lookups)).toEqual([]);
      }),
    );

    it.effect(
      "does not retry a miss within 30 seconds, still uses the directory, then retries",
      () =>
        Effect.gen(function* () {
          const { cardsFor, reply, root, pidThreads, dirThreads, appendFeed, lookups } =
            yield* setup();
          dirThreads.set(root, [THREAD, OTHER_THREAD]);
          yield* appendFeed(openedRow(root));
          reply({ live: liveJson([part({ dir: root })]) });

          for (let refresh = 0; refresh < 3; refresh += 1) {
            expect(yield* cardsFor(THREAD)).toEqual([]);
          }
          expect(pidReads(lookups)).toHaveLength(1);

          dirThreads.set(root, [THREAD]);
          yield* TestClock.adjust("29 seconds");
          expect(yield* cardsFor(THREAD)).toHaveLength(1);
          expect(pidReads(lookups)).toHaveLength(1);

          // The first read may have been a failed database read; the run is still live.
          dirThreads.set(root, [THREAD, OTHER_THREAD]);
          pidThreads.set(RUN_PID, THREAD);
          yield* TestClock.adjust("2 seconds");
          expect(yield* cardsFor(THREAD)).toHaveLength(1);
          expect(pidReads(lookups)).toHaveLength(2);
          expect(yield* cardsFor(OTHER_THREAD)).toEqual([]);
        }),
    );

    it.effect("logs a live run with no thread once, naming its process, part and wave", () =>
      Effect.gen(function* () {
        const lines: Array<string> = [];
        const logger = Logger.make((entry) => {
          if (entry.logLevel === "Debug") lines.push(Logger.formatLogFmt.log(entry));
        });
        const { cardsFor, reply, root, appendFeed, lookups } = yield* setup();
        yield* appendFeed(openedRow(root));
        reply({ live: liveJson([part({ dir: root })]) });
        yield* Effect.gen(function* () {
          for (let refresh = 0; refresh < 3; refresh += 1) yield* cardsFor(THREAD);
          yield* TestClock.adjust("31 seconds");
          yield* cardsFor(THREAD);
        }).pipe(
          Effect.provide(
            Layer.merge(
              Logger.layer([logger], { mergeWithExisting: false }),
              Layer.succeed(References.MinimumLogLevel, "Debug"),
            ),
          ),
        );
        expect(pidReads(lookups)).toHaveLength(2);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(new RegExp(`pid\\W+${RUN_PID}\\b`));
        expect(lines[0]).toMatch(/part\W+ui\b/);
        expect(lines[0]).toMatch(/wave\W+2\b/);
      }),
    );

    it.effect("logs nothing for a run that has finished", () =>
      Effect.gen(function* () {
        const lines: Array<string> = [];
        const logger = Logger.make((entry) => lines.push(Logger.formatLogFmt.log(entry)));
        const { cardsFor, reply, root, appendFeed } = yield* setup();
        yield* appendFeed(openedRow(root));
        reply({ live: liveJson([part({ dir: root, alive: false })]) });
        yield* cardsFor(THREAD).pipe(
          Effect.provide(
            Layer.merge(
              Logger.layer([logger], { mergeWithExisting: false }),
              Layer.succeed(References.MinimumLogLevel, "Debug"),
            ),
          ),
        );
        expect(lines.filter((line) => line.includes("no thread"))).toEqual([]);
      }),
    );

    it.effect("finds a resumed run through its new process after an earlier leg settled", () =>
      Effect.gen(function* () {
        const { cardsFor, reply, root, pidThreads, dirThreads, appendFeed, lookups } =
          yield* setup();
        dirThreads.set(root, [THREAD, OTHER_THREAD]);
        pidThreads.set(RUN_PID + 1, THREAD);
        reply({ live: liveJson([part({ dir: root })]) });
        yield* appendFeed(openedRow(root));
        yield* appendFeed(settledRow(root));
        expect(yield* cardsFor(THREAD)).toEqual([]);

        yield* appendFeed(openedRow(root, { pid: RUN_PID + 1, ts: "2026-11-21T11:00:00Z" }));
        expect((yield* cardsFor(THREAD)).map((card) => card.id)).toEqual([runCardId(root)]);
        expect(pidReads(lookups)).toEqual([`pid ${RUN_PID + 1}`]);
        expect(yield* cardsFor(OTHER_THREAD)).toEqual([]);
      }),
    );

    it.effect(
      "finds a resumed run through its new process after an earlier leg found no thread",
      () =>
        Effect.gen(function* () {
          const { cardsFor, reply, root, pidThreads, dirThreads, appendFeed } = yield* setup();
          dirThreads.set(root, [THREAD, OTHER_THREAD]);
          reply({ live: liveJson([part({ dir: root })]) });
          yield* appendFeed(openedRow(root));
          expect(yield* cardsFor(THREAD)).toEqual([]);

          pidThreads.set(RUN_PID + 1, THREAD);
          yield* appendFeed(openedRow(root, { pid: RUN_PID + 1, ts: "2026-11-21T11:00:00Z" }));
          expect((yield* cardsFor(THREAD)).map((card) => card.id)).toEqual([runCardId(root)]);
        }),
    );

    it.effect("ignores a settle row for a run it has no opening for", () =>
      Effect.gen(function* () {
        const { cardsFor, reply, root, pidThreads, appendFeed, lookups } = yield* setup();
        pidThreads.set(RUN_PID, THREAD);
        yield* appendFeed(settledRow(root));
        yield* appendFeed(openedRow(root));
        reply({ live: liveJson([part({ dir: root })]) });
        expect(yield* cardsFor(THREAD)).toHaveLength(1);
        expect(pidReads(lookups)).toEqual([`pid ${RUN_PID}`]);
      }),
    );
  });

  describe("a run's process", () => {
    const pidReads = (lookups: ReadonlyArray<string>) =>
      lookups.filter((lookup) => lookup.startsWith("pid "));

    it.effect("is looked up once when it is gone, whatever the time since", () =>
      Effect.gen(function* () {
        const {
          cardsFor,
          reply,
          root,
          dirThreads,
          procFiles,
          procReads,
          appendFeed,
          lookups,
          calls,
        } = yield* setup();
        procFiles.set("/proc/stat", `cpu 1 2 3\nbtime ${BOOT_SECONDS}\n`);
        dirThreads.set(root, [THREAD, OTHER_THREAD]);
        yield* appendFeed(openedRow(root));
        reply({ live: liveJson([part({ dir: root })]) });

        for (const wait of ["1 second", "31 seconds", "10 minutes", "1 hour"] as const) {
          expect(yield* cardsFor(THREAD)).toEqual([]);
          yield* TestClock.adjust(wait);
        }
        expect(procReads.filter((read) => read === `/proc/${RUN_PID}/stat`)).toHaveLength(1);
        expect(pidReads(lookups)).toEqual([]);
        expect(calls).toEqual([]);
      }),
    );

    it.effect("is not attributed when its pid now belongs to a process started after the run", () =>
      Effect.gen(function* () {
        const { cardsFor, reply, root, pidThreads, dirThreads, procFiles, appendFeed, lookups } =
          yield* setup();
        procFiles.set("/proc/stat", `btime ${BOOT_SECONDS}\n`);
        procFiles.set(`/proc/${RUN_PID}/stat`, stat(RUN_PID, OPENED_SECONDS + 3_600));
        pidThreads.set(RUN_PID, OTHER_THREAD);
        dirThreads.set(root, [THREAD, OTHER_THREAD]);
        yield* appendFeed(openedRow(root));
        reply({ live: liveJson([part({ dir: root })]) });
        expect(yield* cardsFor(OTHER_THREAD)).toEqual([]);
        yield* TestClock.adjust("31 seconds");
        expect(yield* cardsFor(OTHER_THREAD)).toEqual([]);
        expect(pidReads(lookups)).toEqual([]);
      }),
    );

    it.effect(
      "is attributed, and a miss retried, while it is the process that opened the run",
      () =>
        Effect.gen(function* () {
          const { cardsFor, reply, root, pidThreads, dirThreads, procFiles, appendFeed, lookups } =
            yield* setup();
          procFiles.set("/proc/stat", `btime ${BOOT_SECONDS}\n`);
          procFiles.set(`/proc/${RUN_PID}/stat`, stat(RUN_PID, OPENED_SECONDS - 2));
          dirThreads.set(root, [THREAD, OTHER_THREAD]);
          yield* appendFeed(openedRow(root));
          reply({ live: liveJson([part({ dir: root })]) });
          expect(yield* cardsFor(THREAD)).toEqual([]);
          expect(pidReads(lookups)).toHaveLength(1);

          pidThreads.set(RUN_PID, THREAD);
          yield* TestClock.adjust("31 seconds");
          expect((yield* cardsFor(THREAD)).map((card) => card.threadId)).toEqual([THREAD]);
          expect(pidReads(lookups)).toHaveLength(2);
        }),
    );
  });

  describe("the fix loop of a step", () => {
    const loopSetup = Effect.fnUntraced(function* (entry: Partial<DispatchLivePart> = {}) {
      const harness = yield* setup();
      const { root, pidThreads, procFiles, reply, resolve, appendFeed } = harness;
      yield* TestClock.setTime(Date.parse("2026-11-21T10:21:00Z"));
      pidThreads.set(RUN_PID, THREAD);
      procFiles.set("/proc/stat", `btime ${BOOT_SECONDS}\n`);
      procFiles.set(`/proc/${RUN_PID}/stat`, stat(RUN_PID, OPENED_SECONDS));
      const live = (...parts: ReadonlyArray<Partial<DispatchLivePart>>) =>
        reply({ live: liveJson(parts.map((overrides) => part({ dir: root, ...overrides }))) });
      live(entry);
      yield* appendFeed(openedRow(root));
      const runData = Effect.fnUntraced(function* (wave = 2, dir = root) {
        const card = yield* resolve("dispatch.runProgress", `${dir}#ui#${wave}`);
        if (card?.kind !== "dispatch.runProgress") throw new Error("no run card");
        return card.data;
      });
      const fs = yield* FileSystem.FileSystem;
      const recordRun = (run: string, phases: Record<string, unknown>) =>
        fs.writeFileString(
          `${harness.work}/wave-run-2.json`,
          JSON.stringify({
            runId: run,
            summary: {
              parts: [
                { id: "api", phases: [{ id: "3", attempts: [{ checks: [] }] }] },
                {
                  id: "ui",
                  phases: Object.entries(phases).map(([id, attempt]) => ({
                    id,
                    attempts: [{ checks: [{ name: "executor", state: "PASS" }] }, attempt],
                  })),
                },
              ],
            },
          }),
        );
      const found = (title: string) => ({
        checks: [{ name: "review", state: "FAIL", reason: title, findings: [{ title }] }],
      });
      return {
        ...harness,
        live,
        runData,
        recordRun,
        found,
        /** Lets the next read ask dp again. */
        later: TestClock.adjust("1 second"),
        loopRuns: (startedSeconds = OPENED_SECONDS + 1_100) =>
          procFiles.set(`/proc/${LOOP_PID}/stat`, stat(LOOP_PID, startedSeconds)),
      };
    });

    it.effect("is on that step's card only, and puts it at the loop's start", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup();
        h.live({}, { wave: 3 }, { part: "api" });
        yield* h.appendFeed(openedRow(h.root, { wave: 3 }));
        yield* h.appendFeed(openedRow(h.root, { part: "api" }));
        yield* h.appendFeed(loopOpened(h.root));
        yield* h.recordRun("r-1", { "3": h.found("The watcher misses a rename") });

        const cards = yield* h.cardsFor(THREAD);
        expect(cards.map((card) => [card.id, card.placement, "fixLoop" in card.data])).toEqual([
          [`dispatch.runProgress:${h.root}#ui#2`, { type: "time", at: LOOP_OPENED }, true],
          [
            `dispatch.runProgress:${h.root}#ui#3`,
            { type: "time", at: "2026-11-21T10:00:00Z" },
            false,
          ],
          [
            `dispatch.runProgress:${h.root}#api#2`,
            { type: "time", at: "2026-11-21T10:00:00Z" },
            false,
          ],
        ]);
        const loop = {
          state: "working",
          step: 2,
          stepsTotal: 2,
          title: "Watcher",
          faults: [
            {
              taskId: "3",
              task: "Watcher",
              kind: "finding",
              text: "The watcher misses a rename",
              tries: [{ number: 1, state: "fixing", startedAt: LOOP_OPENED, endedAt: null }],
            },
          ],
          startedAt: LOOP_OPENED,
          endedAt: null,
          gateFailedAt: null,
          asked: null,
        };
        expect(cards[0]?.data).toMatchObject({ runId: "r-1", fixLoop: loop });
        expect((yield* h.runData()).fixLoop).toEqual(loop);
      }),
    );

    it.effect("shows a fault's words only when the run's own record has them as a finding", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup();
        const fault = "The watcher misses a rename";
        const shown = Effect.gen(function* () {
          const [first] = (yield* h.runData()).fixLoop!.faults;
          return [first?.kind, first?.text];
        });
        yield* h.appendFeed(loopOpened(h.root));
        expect(yield* shown).toEqual(["unknown", ""]);
        yield* h.recordRun("r-0", { "3": h.found(fault) });
        expect(yield* shown).toEqual(["unknown", ""]);
        yield* h.recordRun("r-1", { "2": h.found(fault) });
        expect(yield* shown).toEqual(["unknown", ""]);
        yield* h.recordRun("r-1", {
          "3": { checks: [{ name: "review", state: "FAIL", reason: fault, findings: null }] },
        });
        expect(yield* shown).toEqual(["review-failed", ""]);
        yield* h.recordRun("r-1", {
          "3": { checks: [{ name: "test-adversary", state: "FAIL" }], openGaps: [fault] },
        });
        expect(yield* shown).toEqual(["finding", fault]);
      }),
    );

    it.effect("says a review ran out of time in place of dispatch's words", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup();
        const reason = "the reviewer settled as deadline: no result within 30m0s";
        yield* h.recordRun("r-1", {
          "3": { checks: [{ name: "review", state: "BLOCKED", reason }] },
        });
        yield* h.appendFeed(
          loopOpened(h.root, { state: "waiting", fault: `its review has no answer: ${reason}` }) +
            loopRow(h.root, "fixloop-moved", LOOP_OPENED, { phase: "3", state: "stuck", try: 1 }) +
            loopRow(h.root, "fixloop-settled", LOOP_OPENED, { state: "stuck", reason: "no-start" }),
        );
        expect((yield* h.runData()).fixLoop).toMatchObject({
          state: "asked",
          asked: { reason: "no-start" },
          faults: [{ kind: "review-timed-out", text: "", tries: [] }],
        });
      }),
    );

    it.effect("is read by a card that only a command names", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup();
        yield* h.appendFeed(loopOpened(h.root));
        expect((yield* h.runData()).fixLoop?.startedAt).toBe(LOOP_OPENED);
      }),
    );

    it.effect("keeps two checkouts with the same part name apart", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup();
        const other = `${h.root}-other`;
        yield* h.appendFeed(openedRow(other));
        yield* h.appendFeed(loopOpened(other));
        expect(yield* h.runData()).not.toHaveProperty("fixLoop");
        expect((yield* h.runData(2, other)).fixLoop?.state).toBe("working");
      }),
    );

    it.effect("is absent without loop rows, whatever the gate and the decisions say", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup();
        yield* h.appendFeed(
          loopRow(h.root, "gate-settled", "2026-11-21T10:10:00Z", { outcome: "failed" }),
        );
        expect(yield* h.runData()).not.toHaveProperty("fixLoop");
      }),
    );

    it.effect("is gone once it ends with nothing to fix, also after the gate", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup();
        yield* h.appendFeed(loopOpened(h.root, { state: "reviewing" }));
        yield* h.appendFeed(
          loopRow(h.root, "fixloop-settled", "2026-11-21T10:22:00Z", { state: "clean" }),
        );
        yield* h.appendFeed(
          loopRow(h.root, "gate-settled", "2026-11-21T10:25:00Z", { outcome: "failed" }),
        );
        expect(yield* h.runData()).not.toHaveProperty("fixLoop");
        expect((yield* h.cardsFor(THREAD))[0]?.placement).toEqual({
          type: "time",
          at: "2026-11-21T10:00:00Z",
        });
      }),
    );

    it.effect("names the raised decision and takes its answer from the feed", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup();
        const decision = { id: "d-1", kind: "fix-loop", dir: `${h.root}/` };
        yield* h.appendFeed(loopOpened(h.root));
        yield* h.appendFeed(
          openedRow(h.root, { ...decision, event: "decision-raised", ts: "2026-11-21T10:29:00Z" }),
        );
        yield* h.appendFeed(
          loopRow(h.root, "fixloop-settled", "2026-11-21T10:30:00Z", {
            state: "stuck",
            reason: "two-failed",
            decision: "d-1",
          }),
        );
        yield* h.appendFeed(
          openedRow(h.root, {
            ...decision,
            event: "decision-resolved",
            ts: "2026-11-21T10:40:00Z",
            state: "answered",
            choice: "take-over",
            chosen_by: "person",
          }),
        );
        expect((yield* h.runData()).fixLoop).toMatchObject({
          state: "taken-over",
          asked: {
            at: "2026-11-21T10:30:00Z",
            decision: { dir: h.root, id: "d-1" },
            answer: { choice: "take-over", byPerson: true, at: "2026-11-21T10:40:00Z" },
          },
        });
      }),
    );

    it.effect("keeps only the widen file names before and after a person chooses it", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup();
        const fs = yield* FileSystem.FileSystem;
        const decisionDir = `${h.work}/decisions`;
        yield* fs.makeDirectory(decisionDir);
        const id = "d-widen";
        const kind = "fix-loop";
        const askedAt = "2026-11-21T10:30:00Z";
        const reason = "--reason 'the fix of a review finding needs it' --part ui";
        const commands = [
          `dp wave widen 2 --phase 3 --path ${"long/directory/".repeat(12)}watcher.ts ${reason}`,
          `dp wave widen 2 --phase 3 --path 'tests/owner'"'"'s notes.ts' ${reason}`,
          `dp wave widen 2 --phase 3 --path 'test/data && cases/rename.ts' ${reason}`,
        ];
        yield* fs.writeFileString(
          `${decisionDir}/${id}.json`,
          JSON.stringify({
            schema: "decision/1",
            id,
            kind,
            part: "ui",
            wave: 2,
            phase: "3",
            question: "Try once more?",
            options: [
              {
                key: "widen",
                label: `give the task the file and try once more; first run: ${commands.join(" && ")}`,
                command: "",
              },
            ],
            default: "",
            defaultReason: "",
            raisedAt: askedAt,
            applyAfter: "0001-01-01T00:00:00Z",
            state: "open",
            choice: "",
            chosenBy: "",
            resolvedAt: "",
          }),
        );
        yield* h.appendFeed(
          loopOpened(h.root) +
            openedRow(h.root, { id, kind, event: "decision-raised", ts: askedAt }) +
            loopRow(h.root, "fixloop-settled", askedAt, {
              state: "stuck",
              reason: "outside",
              decision: id,
            }),
        );
        const widenFiles = ["watcher.ts", "owner's notes.ts", "rename.ts"];
        expect((yield* h.runData()).fixLoop?.asked).toMatchObject({ widenFiles, answer: null });

        yield* h.appendFeed(
          openedRow(h.root, {
            id,
            kind,
            event: "decision-resolved",
            ts: "2026-11-21T10:40:00Z",
            state: "answered",
            choice: "widen",
            chosen_by: "person",
          }),
        );
        expect((yield* h.runData()).fixLoop?.asked).toMatchObject({
          widenFiles,
          answer: { choice: "widen", byPerson: true },
        });
      }),
    );

    it.effect("keeps the current decision and answer when the trail fills", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup();
        const decision = { id: "d-1", kind: "fix-loop" };
        const askedAt = "2026-11-21T10:30:00Z";
        const answeredAt = "2026-11-21T10:40:00Z";
        yield* h.appendFeed(loopOpened(h.root));
        yield* h.appendFeed(openedRow(h.root, { ...decision, event: "decision-raised" }));
        yield* h.appendFeed(
          loopRow(h.root, "fixloop-settled", askedAt, {
            state: "stuck",
            reason: "two-failed",
            decision: decision.id,
          }),
        );
        yield* h.appendFeed(
          openedRow(h.root, {
            ...decision,
            event: "decision-resolved",
            ts: answeredAt,
            state: "answered",
            choice: "take-over",
            chosen_by: "person",
          }),
        );
        yield* h.appendFeed(
          Array.from({ length: 200 }, () =>
            loopRow(h.root, "gate-settled", "2026-11-21T10:50:00Z", { outcome: "failed" }),
          ).join(""),
        );

        expect((yield* h.runData()).fixLoop).toMatchObject({
          state: "taken-over",
          asked: {
            at: askedAt,
            decision: { dir: h.root, id: decision.id },
            answer: { choice: "take-over", byPerson: true, at: answeredAt },
          },
        });
      }),
    );

    const completedLoops = (dir: string, first: number, last: number) =>
      Array.from({ length: last - first + 1 }, (_, i) => {
        const wave = first + i;
        return (
          openedRow(dir, { wave }) +
          loopOpened(dir, { wave }) +
          loopRow(dir, "fixloop-settled", "2026-11-21T10:30:00Z", { wave, state: "fixed" }) +
          settledRow(dir, { wave })
        );
      }).join("");

    it.effect("drops the oldest completed fix-loop trails and keeps recent ones", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup();
        const lastWave = 130;
        h.live({ alive: false }, { wave: lastWave, alive: false });
        yield* h.appendFeed(completedLoops(h.root, 2, lastWave));

        expect(yield* h.runData()).not.toHaveProperty("fixLoop");
        expect((yield* h.runData(lastWave)).fixLoop?.state).toBe("fixed");
      }),
    );

    it.effect(
      "keeps the oldest trail while its decision is open and ages it out after an answer",
      () =>
        Effect.gen(function* () {
          const h = yield* loopSetup({ alive: false });
          const decision = { id: "d-1", kind: "fix-loop" };
          const askedAt = "2026-11-21T10:30:00Z";
          const answeredAt = "2026-11-21T13:00:00Z";
          yield* h.appendFeed(loopOpened(h.root));
          yield* h.appendFeed(
            openedRow(h.root, {
              ...decision,
              event: "decision-raised",
              ts: "2026-11-21T10:29:00Z",
            }) +
              loopRow(h.root, "fixloop-settled", askedAt, {
                state: "stuck",
                reason: "two-failed",
                decision: decision.id,
              }),
          );
          yield* h.appendFeed(completedLoops(h.root, 3, 132));

          expect((yield* h.runData()).fixLoop).toMatchObject({
            state: "asked",
            startedAt: LOOP_OPENED,
            asked: { at: askedAt, decision: { dir: h.root, id: decision.id }, answer: null },
          });

          yield* h.appendFeed(
            openedRow(h.root, {
              ...decision,
              event: "decision-resolved",
              ts: answeredAt,
              state: "answered",
              choice: "take-over",
              chosen_by: "person",
            }),
          );
          expect((yield* h.runData()).fixLoop).toMatchObject({
            state: "taken-over",
            asked: { answer: { choice: "take-over", byPerson: true, at: answeredAt } },
          });

          yield* h.appendFeed(completedLoops(h.root, 133, 260));
          expect(yield* h.runData()).not.toHaveProperty("fixLoop");
        }),
    );

    it.effect("stays fixed while the next step of the same run waits for and fails its gate", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup();
        h.live({ wave: 3 }, { wave: 4, gate: gate({ state: "queued" }) });
        yield* h.appendFeed(openedRow(h.root, { wave: 3 }));
        yield* h.appendFeed(loopOpened(h.root, { wave: 3 }));
        yield* h.appendFeed(
          loopRow(h.root, "fixloop-settled", "2026-11-21T10:30:00Z", { wave: 3, state: "fixed" }),
        );
        yield* h.appendFeed(openedRow(h.root, { wave: 4 }));
        const fixed = { state: "fixed", endedAt: "2026-11-21T10:30:00Z", gateFailedAt: null };
        expect((yield* h.runData(3)).fixLoop).toMatchObject(fixed);

        yield* h.appendFeed(
          loopRow(h.root, "gate-settled", "2026-11-21T10:50:00Z", {
            wave: 4,
            outcome: "failed",
            failed: "review",
          }),
        );
        expect(yield* h.runData(3)).toMatchObject({ fixLoop: fixed, reason: null });
        expect(yield* h.runData(4)).not.toHaveProperty("fixLoop");

        yield* h.appendFeed(
          loopRow(h.root, "gate-settled", "2026-11-21T10:55:00Z", {
            wave: 3,
            outcome: "failed",
            failed: "unit,integration",
          }),
        );
        expect(yield* h.runData(3)).toMatchObject({
          fixLoop: { ...fixed, gateFailedAt: "2026-11-21T10:55:00Z" },
          reason: "Unit, Integration",
        });
      }),
    );

    const ROW_SECONDS = Date.parse(LOOP_OPENED) / 1000;
    it.effect.each([
      [
        "dp calls the step dead and the process runs",
        { alive: false },
        ROW_SECONDS - 60,
        "working",
      ],
      ["dp calls the step dead and the process is gone", { alive: false }, null, "stopped"],
      ["the process's number was reused", { alive: false }, ROW_SECONDS + 60, "stopped"],
      ["dp calls the step alive", { alive: true }, null, "working"],
      ["a finished gate leaves it alive", { alive: true, gate: gate() }, null, "working"],
      [
        "only its running gate keeps it alive",
        { alive: true, gate: gate({ state: "running" }) },
        null,
        "stopped",
      ],
      [
        "only its queued gate keeps it alive",
        { alive: true, gate: gate({ state: "queued" }) },
        null,
        "stopped",
      ],
      [
        "its gate runs and so does the process",
        { alive: true, gate: gate({ state: "running" }) },
        ROW_SECONDS - 60,
        "working",
      ],
    ] as const)("when %s", ([, entry, processStarted, state]) =>
      Effect.gen(function* () {
        const h = yield* loopSetup(entry);
        if (processStarted !== null) h.loopRuns(processStarted);
        yield* h.appendFeed(loopOpened(h.root));
        expect((yield* h.runData()).fixLoop?.state).toBe(state);
      }),
    );

    it.effect("looks at the process of the newest row", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup({ alive: false });
        h.loopRuns();
        yield* h.appendFeed(loopOpened(h.root, { pid: LOOP_PID + 1 }));
        expect((yield* h.runData()).fixLoop?.state).toBe("stopped");
        yield* h.appendFeed(
          loopRow(h.root, "fixloop-moved", "2026-11-21T10:21:00Z", {
            phase: "3",
            state: "checking",
            try: 1,
          }),
        );
        expect((yield* h.runData()).fixLoop?.state).toBe("working");
      }),
    );

    it.effect("is judged by its silence where processes cannot be read", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup({ alive: false });
        h.procFiles.clear();
        yield* h.appendFeed(loopOpened(h.root));
        yield* TestClock.setTime(Date.parse("2026-11-21T11:19:59Z"));
        expect((yield* h.runData()).fixLoop?.state).toBe("working");
        yield* TestClock.adjust("1 second");
        expect((yield* h.runData()).fixLoop?.state).toBe("stopped");
      }),
    );

    it.effect("starts empty under a new run id, and goes on under the same one", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup();
        yield* h.appendFeed(loopOpened(h.root));
        yield* h.appendFeed(openedRow(h.root, { ts: "2026-11-21T10:30:00Z" }));
        expect((yield* h.runData()).fixLoop?.startedAt).toBe(LOOP_OPENED);

        yield* h.appendFeed(openedRow(h.root, { run: "r-2", ts: "2026-11-21T11:00:00Z" }));
        h.live({ runId: "r-2" });
        yield* h.later;
        expect(yield* h.runData()).not.toHaveProperty("fixLoop");

        // The run before it may still be writing.
        yield* h.appendFeed(
          loopRow(h.root, "fixloop-moved", "2026-11-21T11:01:00Z", {
            phase: "3",
            state: "fixing",
            try: 2,
          }),
        );
        expect(yield* h.runData()).not.toHaveProperty("fixLoop");

        const second = { run: "r-2", ts: "2026-11-21T11:05:00Z", fault: "It leaks" };
        yield* h.appendFeed(loopOpened(h.root, second));
        yield* h.recordRun("r-2", { "3": h.found("It leaks") });
        const { fixLoop } = yield* h.runData();
        expect(fixLoop?.startedAt).toBe("2026-11-21T11:05:00Z");
        expect(fixLoop?.faults.map(({ text, tries }) => [text, tries.length])).toEqual([
          ["It leaks", 1],
        ]);
      }),
    );

    it.effect("is not put on the card of a run it does not belong to", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup({ runId: "r-0" });
        yield* h.appendFeed(loopOpened(h.root));
        const data = yield* h.runData();
        expect(data.runId).toBe("r-0");
        expect(data).not.toHaveProperty("fixLoop");
      }),
    );

    it.effect("ignores a gate of another run, and rows of a run whose opening was not read", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup();
        h.live({}, { wave: 3 });
        yield* h.appendFeed(loopOpened(h.root, { wave: 3 }));
        yield* h.appendFeed(openedRow(h.root, { wave: 3 }));
        expect(yield* h.runData(3)).not.toHaveProperty("fixLoop");

        yield* h.appendFeed(loopOpened(h.root));
        yield* h.appendFeed(
          loopRow(h.root, "gate-settled", "2026-11-21T10:40:00Z", {
            run: "r-9",
            outcome: "passed",
          }),
        );
        expect((yield* h.runData()).fixLoop?.state).toBe("working");
        yield* h.appendFeed(
          loopRow(h.root, "gate-settled", "2026-11-21T10:41:00Z", { outcome: "passed" }),
        );
        expect((yield* h.runData()).fixLoop).toMatchObject({
          state: "fixed",
          endedAt: "2026-11-21T10:41:00Z",
        });
      }),
    );

    it.effect("keeps its tries when the feed file rotates, and waits for a half-written line", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup();
        const fs = yield* FileSystem.FileSystem;
        const tries = Effect.map(h.runData(), ({ fixLoop }) =>
          fixLoop?.faults[0]?.tries.map(({ number, state }) => [number, state]),
        );
        const next = (minute: number, number: number) =>
          loopRow(h.root, "fixloop-moved", `2026-11-21T10:${minute}:00Z`, {
            phase: "3",
            state: "fixing",
            try: number,
          });
        yield* h.appendFeed(loopOpened(h.root));
        expect(yield* tries).toEqual([[1, "fixing"]]);

        yield* h.appendFeed(next(25, 2));
        yield* fs.rename(h.feedFile, `${h.feedFile}.1`);
        const third = next(30, 3);
        yield* h.appendFeed(third.slice(0, 40));
        expect(yield* tries).toEqual([
          [1, "failed"],
          [2, "fixing"],
        ]);

        yield* h.appendFeed(third.slice(40));
        expect(yield* tries).toEqual([
          [1, "failed"],
          [2, "failed"],
          [3, "fixing"],
        ]);
      }),
    );

    it.effect("keeps its start and its faults however many rows a run writes", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup();
        const move = (fields: Record<string, unknown>) =>
          loopRow(h.root, "fixloop-moved", "2026-11-21T10:21:00Z", {
            state: "checking",
            ...fields,
          });
        yield* h.appendFeed(loopOpened(h.root));
        yield* h.appendFeed(move({ phase: "2", try: 1, fault: "The parser drops a line" }));
        yield* h.appendFeed(
          Array.from({ length: 300 }, (_, index) => move({ phase: "3", try: index + 2 })).join(""),
        );
        yield* h.recordRun("r-1", {
          "2": h.found("The parser drops a line"),
          "3": h.found("The watcher misses a rename"),
        });
        const { fixLoop } = yield* h.runData();
        expect(fixLoop?.startedAt).toBe(LOOP_OPENED);
        expect(fixLoop?.faults.map(({ text, tries }) => [text, tries.at(-1)?.number])).toEqual([
          ["The watcher misses a rename", 301],
          ["The parser drops a line", 1],
        ]);
      }),
    );

    it.effect("signals once a minute while it works, and not before or after", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup({ alive: false });
        const seen = yield* Queue.unbounded<void>();
        yield* Stream.runForEach(h.source.changes!, () => Queue.offer(seen, undefined)).pipe(
          Effect.provide(h.services),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* h.runData();
        yield* TestClock.adjust("10 minutes");
        expect(yield* Queue.size(seen)).toBe(0);

        h.loopRuns();
        yield* h.appendFeed(loopOpened(h.root));
        expect((yield* h.runData()).fixLoop?.state).toBe("working");
        for (let minute = 0; minute < 3; minute += 1) {
          yield* TestClock.adjust("59 seconds");
          expect(yield* Queue.size(seen)).toBe(0);
          yield* TestClock.adjust("1 second");
          yield* Queue.take(seen);
        }

        h.procFiles.delete(`/proc/${LOOP_PID}/stat`);
        yield* TestClock.adjust("1 minute");
        yield* Queue.take(seen);
        expect((yield* h.runData()).fixLoop?.state).toBe("stopped");
        const asked = h.calls.length;
        yield* TestClock.adjust("10 minutes");
        expect(yield* Queue.size(seen)).toBe(0);
        expect(h.calls).toHaveLength(asked);
      }),
    );

    it.effect("stops signalling when the feed says it ended, though no chat reads the card", () =>
      Effect.gen(function* () {
        const h = yield* loopSetup();
        const seen = yield* Queue.unbounded<void>();
        yield* Stream.runForEach(h.source.changes!, () => Queue.offer(seen, undefined)).pipe(
          Effect.provide(h.services),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* h.appendFeed(loopOpened(h.root));
        yield* h.runData();
        yield* h.appendFeed(
          loopRow(h.root, "fixloop-settled", "2026-11-21T10:30:00Z", { state: "fixed" }),
        );
        yield* TestClock.adjust("1 minute");
        yield* Queue.take(seen);
        const asked = h.calls.length;
        yield* TestClock.adjust("10 minutes");
        expect(yield* Queue.size(seen)).toBe(0);
        expect(h.calls).toHaveLength(asked);
      }),
    );
  });
});
