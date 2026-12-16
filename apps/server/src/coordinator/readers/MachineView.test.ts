import * as NodeOS from "node:os";

import { assert, describe, it } from "@effect/vitest";
import type { HostResourcesSnapshot } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  ProcessRunner,
  ProcessSpawnError,
  ProcessTimeoutError,
  type ProcessRunInput,
  type ProcessRunOutput,
} from "../../processRunner.ts";
import { HostResources } from "../../resourceTelemetry/HostResources.ts";
import {
  groupByLogin,
  isRefereeStatus,
  oneLine,
  parseProcessStatus,
  parseProcessTicks,
  parseProcStatPerCore,
  parseRefereeJobs,
  sampleMachine,
} from "./MachineView.ts";

const job = (overrides: Record<string, unknown> = {}) => ({
  id: "abc",
  session_id: "s1",
  kind: "build",
  command: "cargo test",
  state: "running",
  unit: "dp-job-abc.scope",
  started_at: "2026-12-10T09:00:00Z",
  gate_workers: 4,
  lease: { bytes: 8_000_000_000, memory_current_bytes: 3_000_000_000 },
  fence: { cpus: 6 },
  ...overrides,
});

const session = {
  session_id: "s1",
  label: "coord work",
  cwd: "/work/x",
  memory_current_bytes: 1_000_000_000,
};

const status = (jobs: ReadonlyArray<unknown>, sessions: ReadonlyArray<unknown> = [session]) => ({
  referee: { pid: 1 },
  jobs,
  sessions,
});

describe("parseRefereeJobs", () => {
  it("returns a running job with its share, live memory, label and cwd", () => {
    assert.deepStrictEqual(parseRefereeJobs(status([job()])), [
      {
        id: "abc",
        label: "coord work",
        kind: "build",
        threadId: null,
        requestedByCoordinator: false,
        startedAt: "2026-12-10T09:00:00.000Z",
        share: { cpus: 6, memoryBytes: 8_000_000_000, workers: 4 },
        use: { cpus: null, memoryBytes: 3_000_000_000 },
        shareUsed: null,
        unit: "dp-job-abc.scope",
        cwd: "/work/x",
      },
    ]);
  });

  it.each([
    [6, 6],
    ["0-5", 6],
    ["2-15,25-26,29", 17],
    ["3", 1],
    ["abc", null],
    ["5-2", null],
    ["1,,2", null],
    ["", null],
    [-1, null],
    [null, null],
    [undefined, null],
  ])("reads fence.cpus %j as %j CPUs", (cpus, expected) => {
    const [parsed] = parseRefereeJobs(status([job({ fence: { cpus } })]));
    assert.strictEqual(parsed?.share.cpus, expected);
  });

  it("has no CPU share when the job has no fence", () => {
    const { fence: _fence, ...unfenced } = job();
    assert.strictEqual(parseRefereeJobs(status([unfenced]))[0]?.share.cpus, null);
  });

  it("leaves out jobs that are not running", () => {
    const parsed = parseRefereeJobs(
      status([
        job({ id: "q", state: "queued" }),
        job({ id: "x", state: "exited" }),
        job({ id: "r" }),
      ]),
    );
    assert.deepStrictEqual(
      parsed.map((entry) => entry.id),
      ["r"],
    );
  });

  it.each([["0001-01-01T00:00:00Z"], ["garbage"], [null], [12]])(
    "gives a null start for %j",
    (started_at) => {
      assert.strictEqual(parseRefereeJobs(status([job({ started_at })]))[0]?.startedAt, null);
    },
  );

  it("labels a job by its session, then its command, then its id", () => {
    const parsed = parseRefereeJobs(
      status([
        job({ id: "a" }),
        job({ id: "b", session_id: "none" }),
        job({ id: "c", session_id: "none", command: "" }),
      ]),
    );
    assert.deepStrictEqual(
      parsed.map((entry) => [entry.label, entry.cwd]),
      [
        ["coord work", "/work/x"],
        ["cargo test", null],
        ["c", null],
      ],
    );
  });

  it("skips entries with no id or no object shape", () => {
    const parsed = parseRefereeJobs(
      status([job({ id: "" }), null, "text", 7, [], job({ id: "ok" })]),
    );
    assert.deepStrictEqual(
      parsed.map((entry) => entry.id),
      ["ok"],
    );
  });

  it("has a null unit and null live memory when the job reports neither", () => {
    const { unit: _unit, lease: _lease, ...bare } = job();
    const [parsed] = parseRefereeJobs(status([bare]));
    assert.strictEqual(parsed?.unit, null);
    assert.strictEqual(parsed?.use.memoryBytes, null);
    assert.strictEqual(parsed?.share.memoryBytes, null);
  });

  it.each([[null], [[]], ["text"], [{}], [{ jobs: "none" }]])(
    "gives no jobs for %j",
    (document) => {
      assert.deepStrictEqual(parseRefereeJobs(document), []);
    },
  );
});

describe("isRefereeStatus", () => {
  it.each([
    [{ referee: {}, jobs: [] }, true],
    [{ referee: {} }, true],
    [{ jobs: [] }, false],
    [{ referee: {}, jobs: "x" }, false],
    [{ referee: [] }, false],
    [[], false],
    [null, false],
  ])("%j is %j", (document, expected) => {
    assert.strictEqual(isRefereeStatus(document), expected);
  });
});

describe("parseProcStatPerCore", () => {
  // user nice system idle iowait irq softirq steal guest guest_nice
  const stat = (...cores: ReadonlyArray<string>) =>
    ["cpu  1 1 1 1 1 1 1 1 1 1", ...cores.map((fields, id) => `cpu${id} ${fields}`)].join("\n") +
    "\n";

  it("gives each core's busy share between the two reads", () => {
    const before = stat("100 0 100 700 100 0 0 0 0 0", "0 0 0 1000 0 0 0 0 0 0");
    const after = stat("400 0 100 750 150 0 0 0 0 0", "0 0 0 1100 0 0 0 0 0 0");
    assert.deepStrictEqual(parseProcStatPerCore(before, after), [0.75, 0]);
  });

  it("gives 1 for a core with no idle time and 0.5 for an even split", () => {
    const before = stat("0 0 0 0 0 0 0 0 0 0", "0 0 0 0 0 0 0 0 0 0");
    const after = stat("100 0 0 0 0 0 0 0 0 0", "50 0 0 50 0 0 0 0 0 0");
    assert.deepStrictEqual(parseProcStatPerCore(before, after), [1, 0.5]);
  });

  it("ignores the aggregate line", () => {
    const before = "cpu  0 0 0 0 0 0 0 0 0 0\ncpu0 0 0 0 0 0 0 0 0 0 0\n";
    const after = "cpu  999 0 0 1 0 0 0 0 0 0\ncpu0 50 0 0 50 0 0 0 0 0 0\n";
    assert.deepStrictEqual(parseProcStatPerCore(before, after), [0.5]);
  });

  it("orders cores by number, not by text", () => {
    const line = (id: number, fields: string) => `cpu${id} ${fields}`;
    const before = [10, 2, 0].map((id) => line(id, "0 0 0 0 0 0 0 0 0 0")).join("\n");
    const after = [
      line(10, "100 0 0 0 0 0 0 0 0 0"),
      line(2, "50 0 0 50 0 0 0 0 0 0"),
      line(0, "0 0 0 100 0 0 0 0 0 0"),
    ].join("\n");
    assert.deepStrictEqual(parseProcStatPerCore(before, after), [0, 0.5, 1]);
  });

  it("gives 0 for a core whose counters did not move", () => {
    const same = stat("100 0 100 700 100 0 0 0 0 0");
    assert.deepStrictEqual(parseProcStatPerCore(same, same), [0]);
  });

  it("gives 0 when the counters went backwards", () => {
    const before = stat("500 0 0 500 0 0 0 0 0 0");
    const after = stat("100 0 0 100 0 0 0 0 0 0");
    assert.deepStrictEqual(parseProcStatPerCore(before, after), [0]);
  });

  it("keeps a share inside 0 to 1 when idle time went backwards", () => {
    const before = stat("0 0 0 100 0 0 0 0 0 0");
    const after = stat("100 0 0 50 0 0 0 0 0 0");
    assert.deepStrictEqual(parseProcStatPerCore(before, after), [1]);
  });

  it("counts iowait as idle", () => {
    const before = stat("0 0 0 0 0 0 0 0 0 0");
    const after = stat("0 0 0 0 100 0 0 0 0 0");
    assert.deepStrictEqual(parseProcStatPerCore(before, after), [0]);
  });

  it.each([
    ["irq", "0 0 0 50 0 50 0 0 0 0"],
    ["softirq", "0 0 0 50 0 0 50 0 0 0"],
    ["steal", "0 0 0 50 0 0 0 50 0 0"],
    ["nice", "0 50 0 50 0 0 0 0 0 0"],
    ["system", "0 0 50 50 0 0 0 0 0 0"],
  ])("counts %s as busy", (_name, fields) => {
    assert.deepStrictEqual(parseProcStatPerCore(stat("0 0 0 0 0 0 0 0 0 0"), stat(fields)), [0.5]);
  });

  it("does not count guest time twice", () => {
    const before = stat("0 0 0 0 0 0 0 0 0 0");
    const after = stat("0 0 0 100 0 0 0 0 100 100");
    assert.deepStrictEqual(parseProcStatPerCore(before, after), [0]);
  });

  it("leaves out a core that appears in only one read", () => {
    const before = stat("0 0 0 0 0 0 0 0 0 0");
    const after = stat("50 0 0 50 0 0 0 0 0 0", "100 0 0 0 0 0 0 0 0 0");
    assert.deepStrictEqual(parseProcStatPerCore(before, after), [0.5]);
  });

  it("gives no cores for unreadable text", () => {
    assert.deepStrictEqual(parseProcStatPerCore("", ""), []);
    assert.deepStrictEqual(parseProcStatPerCore("garbage", "garbage"), []);
  });
});

describe("parseProcessStatus", () => {
  it("reads the owner and resident memory in bytes", () => {
    assert.deepStrictEqual(
      parseProcessStatus("Name:\tzsh\nUid:\t1000\t1000\t1000\t1000\nVmRSS:\t   2048 kB\n"),
      { uid: 1000, rssBytes: 2_097_152 },
    );
  });

  it("counts a kernel thread with no resident memory as 0", () => {
    assert.deepStrictEqual(parseProcessStatus("Name:\tkthreadd\nUid:\t0\t0\t0\t0\n"), {
      uid: 0,
      rssBytes: 0,
    });
  });

  it("gives null when no owner is named", () => {
    assert.strictEqual(parseProcessStatus("Name:\tx\nVmRSS:\t 1 kB\n"), null);
    assert.strictEqual(parseProcessStatus(""), null);
  });
});

describe("groupByLogin", () => {
  const names = new Map([
    [1000, "alice"],
    [1001, "bob"],
  ]);

  it("gives each login's busy threads, not its process count, largest memory first", () => {
    const processes = [
      { uid: 1001, rssBytes: 100, cpuCores: 0.3 },
      { uid: 1000, rssBytes: 300, cpuCores: 1.2 },
      { uid: 1000, rssBytes: 200, cpuCores: 1.4 },
      { uid: 1001, rssBytes: 50, cpuCores: 0.1 },
      { uid: 1001, rssBytes: 50, cpuCores: 0.2 },
    ];
    assert.deepStrictEqual(groupByLogin(processes, names), {
      kind: "login",
      rows: [
        { label: "alice", threads: 3, memoryBytes: 500 },
        { label: "bob", threads: 1, memoryBytes: 200 },
      ],
    });
  });

  it.each([
    [0, 0],
    [0.49, 0],
    [0.5, 1],
    [1.49, 1],
    [2.5, 3],
  ])("rounds %f busy cores to %i whole threads", (cpuCores, threads) => {
    const grouped = groupByLogin(
      [
        { uid: 1000, rssBytes: 2, cpuCores },
        { uid: 1001, rssBytes: 1, cpuCores: 0 },
      ],
      names,
    );
    assert.strictEqual(grouped?.rows[0]?.threads, threads);
  });

  it("ignores root and system accounts", () => {
    const owners = [
      { uid: 0, rssBytes: 9_000, cpuCores: 0 },
      { uid: 999, rssBytes: 9_000, cpuCores: 0 },
      { uid: 1000, rssBytes: 1, cpuCores: 0 },
      { uid: 1001, rssBytes: 2, cpuCores: 0 },
    ];
    const grouped = groupByLogin(owners, names);
    assert.deepStrictEqual(
      grouped?.rows.map((row) => row.label),
      ["bob", "alice"],
    );
  });

  it("is null for a single login, for none, and when the others are system accounts", () => {
    assert.strictEqual(groupByLogin([{ uid: 1000, rssBytes: 1, cpuCores: 0 }], names), null);
    assert.strictEqual(groupByLogin([], names), null);
    assert.strictEqual(
      groupByLogin(
        [
          { uid: 0, rssBytes: 1, cpuCores: 0 },
          { uid: 1000, rssBytes: 1, cpuCores: 0 },
          { uid: 65534, rssBytes: 1, cpuCores: 0 },
        ],
        names,
      ),
      null,
    );
  });

  it.each([
    [999, false],
    [1000, true],
    [65533, true],
    [65534, false],
  ])("uid %i counts as a login: %j", (uid, counts) => {
    const grouped = groupByLogin(
      [
        { uid: 1000 === uid ? 1002 : 1000, rssBytes: 1, cpuCores: 0 },
        { uid, rssBytes: 1, cpuCores: 0 },
      ],
      new Map(),
    );
    assert.strictEqual(grouped !== null, counts);
  });

  it("labels a login with no name by its uid", () => {
    const grouped = groupByLogin(
      [
        { uid: 1000, rssBytes: 2, cpuCores: 0 },
        { uid: 1234, rssBytes: 1, cpuCores: 0 },
      ],
      names,
    );
    assert.deepStrictEqual(
      grouped?.rows.map((row) => row.label),
      ["alice", "1234"],
    );
  });
});

describe("parseProcessTicks", () => {
  const stat = (name: string, utime: string, stime: string) =>
    `42 (${name}) S 1 1 1 0 -1 4194560 10 0 2 0 ${utime} ${stime} 0 0 20 0 1 0 5000 1000 100`;

  it("adds user and system ticks", () => {
    assert.strictEqual(parseProcessTicks(stat("bash", "120", "30")), 150);
  });

  it("counts fields from the last parenthesis when the command has spaces and parentheses", () => {
    assert.strictEqual(parseProcessTicks(stat("a (b) c", "7", "5")), 12);
  });

  it.each([[""], ["42 (x) S 1 1"], ["no parenthesis here"], [stat("x", "abc", "1")]])(
    "gives null for %j",
    (text) => {
      assert.isNull(parseProcessTicks(text));
    },
  );
});

describe("oneLine", () => {
  it("collapses whitespace and newlines and trims", () => {
    assert.strictEqual(oneLine("  a\n\n b\t c  "), "a b c");
  });

  it("cuts to 200 characters by default and to the given length", () => {
    assert.strictEqual(oneLine("x".repeat(500)).length, 200);
    assert.strictEqual(oneLine("abcdef", 3), "abc");
  });
});

const HOME = "/home/fixture";
const UNIT = "dp-job-abc.scope";
const USER_SLICE = "/sys/fs/cgroup/user.slice";
const CGROUP = `${USER_SLICE}/user-1001.slice/user@1001.service/agents.slice/agents-jobs.slice/${UNIT}`;

const runOutput = ({
  code = 0,
  ...overrides
}: Partial<Omit<ProcessRunOutput, "code">> & {
  readonly code?: number | null;
}): ProcessRunOutput => ({
  stdout: "",
  stderr: "",
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
  ...overrides,
  code: code === null ? null : ChildProcessSpawner.ExitCode(code),
});

const procStat = (core0: string, core1: string) =>
  `cpu  1 1 1 1 1 1 1 1 1 1\ncpu0 ${core0}\ncpu1 ${core1}\n`;
const statBefore = procStat("100 0 100 700 100 0 0 0 0 0", "0 0 0 1000 0 0 0 0 0 0");
const statAfter = procStat("400 0 100 750 150 0 0 0 0 0", "0 0 0 1100 0 0 0 0 0 0");
const cpuStat = (micros: number) => `usage_usec ${micros}\nuser_usec 1\nsystem_usec 1\n`;

interface World {
  /** Successive reads of a path return successive entries, a null one failing; the last repeats. */
  readonly files: Record<string, ReadonlyArray<string | null> | "missing">;
  readonly dirs: Record<string, ReadonlyArray<string>>;
  readonly present: ReadonlyArray<string>;
}

const defaultWorld = (overrides: Partial<World> = {}): World => ({
  files: {
    "/proc/stat": [statBefore, statAfter],
    [`${CGROUP}/cpu.stat`]: [cpuStat(1_000_000), cpuStat(2_500_000)],
    "/etc/passwd": [""],
    ...overrides.files,
  },
  dirs: {
    [USER_SLICE]: ["init.scope", "user-1000.slice", "user-1001.slice"],
    "/proc": [],
    ...overrides.dirs,
  },
  present: overrides.present ?? [CGROUP],
});

const notFound = (path: string, method: string) =>
  PlatformError.systemError({
    _tag: "NotFound",
    module: "FileSystem",
    method,
    pathOrDescriptor: path,
    description: "fixture has no such path",
  });

/** Fails on any path the fixture does not describe, so a wrong path cannot pass by luck. */
const fileSystemFor = (world: World) => {
  const reads: Array<string> = [];
  const counts = new Map<string, number>();
  const layer = FileSystem.layerNoop({
    readFileString: (path) => {
      reads.push(path);
      const entry = world.files[path];
      if (entry === undefined) return Effect.die(`unexpected read of ${path}`);
      if (entry === "missing") return Effect.fail(notFound(path, "readFileString"));
      const index = counts.get(path) ?? 0;
      counts.set(path, index + 1);
      const content = entry[Math.min(index, entry.length - 1)];
      return content === null || content === undefined
        ? Effect.fail(notFound(path, "readFileString"))
        : Effect.succeed(content);
    },
    readDirectory: (path) => {
      reads.push(path);
      const entry = world.dirs[path];
      return entry === undefined
        ? path === USER_SLICE
          ? Effect.fail(notFound(path, "readDirectory"))
          : Effect.die(`unexpected listing of ${path}`)
        : Effect.succeed([...entry]);
    },
    exists: (path) => {
      reads.push(path);
      return Effect.succeed(world.present.includes(path));
    },
  });
  return { layer, reads };
};

type DpReply = ProcessRunOutput | { readonly fail: Error };

const runnerFor = (reply: DpReply) => {
  const calls: Array<ProcessRunInput> = [];
  const layer = Layer.succeed(ProcessRunner, {
    run: (input: ProcessRunInput) => {
      calls.push(input);
      if (
        input.command !== "dp" ||
        input.args.join(" ") !== "referee status --json" ||
        input.cwd !== HOME ||
        input.timeout !== "15 seconds"
      ) {
        return Effect.die(`unexpected process call: ${input.command} ${input.args.join(" ")}`);
      }
      return "fail" in reply ? Effect.fail(reply.fail as never) : Effect.succeed(reply);
    },
  });
  return { calls, layer };
};

const snapshot: HostResourcesSnapshot = {
  sampledAt: 0,
  cpuUtilization: 0.4,
  cpuCount: 2,
  totalMemoryBytes: 16_000_000_000,
  availableMemoryBytes: 4_000_000_000,
  diskTotalBytes: 1_000,
  diskFreeBytes: 250,
};

const hostResourcesFor = (value: HostResourcesSnapshot, takes?: "2 seconds") => {
  let reads = 0;
  const layer = Layer.succeed(HostResources, {
    read: Effect.sync(() => {
      reads += 1;
      return value;
    }).pipe(takes === undefined ? (read) => read : Effect.delay(takes)),
    pressure: Stream.empty,
    readPressure: Effect.die("unused"),
  });
  return { layer, reads: () => reads };
};

const dpStatus = (jobs: ReadonlyArray<unknown>, sessions: ReadonlyArray<unknown> = [session]) =>
  runOutput({ stdout: JSON.stringify(status(jobs, sessions)) });

const measure = (input: {
  readonly reply: DpReply;
  readonly world?: World;
  readonly platform?: NodeJS.Platform;
  readonly resources?: HostResourcesSnapshot;
  /** How long the host read takes, which sets the time between the two samples. */
  readonly gap?: "2 seconds";
}) =>
  Effect.gen(function* () {
    const files = fileSystemFor(input.world ?? defaultWorld());
    const runner = runnerFor(input.reply);
    const resources = hostResourcesFor(input.resources ?? snapshot, input.gap);
    const fiber = yield* sampleMachine.pipe(
      Effect.provide(Layer.mergeAll(files.layer, runner.layer, resources.layer)),
      Effect.provideService(HostProcess.Platform, input.platform ?? "linux"),
      Effect.provideService(HostProcess.HomeDirectory, HOME),
      Effect.forkChild({ startImmediately: true }),
    );
    yield* TestClock.adjust(input.gap ?? "1 second");
    const fact = yield* Fiber.join(fiber);
    return { fact, calls: runner.calls, reads: files.reads, hostReads: resources.reads };
  });

describe("sampleMachine", () => {
  it.effect("measures a job's CPU use against its fence between the two samples", () =>
    Effect.gen(function* () {
      const { fact, calls } = yield* measure({ reply: dpStatus([job()]) });
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(fact.source, "host");
      assert.strictEqual(fact.budgetSeconds, 30);
      assert.strictEqual(fact.observedAt, "1970-01-01T00:00:01.000Z");
      const view = fact.value;
      assert.isNotNull(view);
      assert.deepStrictEqual(view?.jobs, [
        {
          id: "abc",
          label: "coord work",
          kind: "build",
          threadId: null,
          requestedByCoordinator: false,
          startedAt: "2026-12-10T09:00:00.000Z",
          share: { cpus: 6, memoryBytes: 8_000_000_000, workers: 4 },
          use: { cpus: 1.5, memoryBytes: 3_000_000_000 },
          shareUsed: 0.25,
        },
      ]);
    }),
  );

  it.effect("reports the host's cores, memory, disk and the health of both sources", () =>
    Effect.gen(function* () {
      const { fact, hostReads } = yield* measure({ reply: dpStatus([job()]) });
      const view = fact.value;
      assert.strictEqual(hostReads(), 1);
      assert.strictEqual(view?.host, NodeOS.hostname());
      assert.strictEqual(view?.platform, "linux");
      assert.deepStrictEqual(view?.cores, { total: 2, busy: 0.75, perCore: [0.75, 0] });
      assert.deepStrictEqual(view?.memory, {
        totalBytes: 16_000_000_000,
        usedBytes: 12_000_000_000,
        agentsBytes: 4_000_000_000,
      });
      assert.deepStrictEqual(view?.disk, { usedFraction: 0.75 });
      assert.strictEqual(typeof view?.load1, "number");
      assert.isNull(view?.groups);
      assert.deepStrictEqual(fact.sources, [
        {
          source: "host",
          state: "live",
          lastHeardAt: "1970-01-01T00:00:01.000Z",
          budgetSeconds: 30,
        },
        {
          source: "referee",
          state: "live",
          lastHeardAt: "1970-01-01T00:00:01.000Z",
          budgetSeconds: 30,
        },
      ]);
    }),
  );

  it.effect("finds a job's cgroup under whichever login's slice holds it", () =>
    Effect.gen(function* () {
      const other = `${USER_SLICE}/user-1000.slice/user@1000.service/agents.slice/agents-jobs.slice/${UNIT}`;
      const { fact, reads } = yield* measure({
        reply: dpStatus([job()]),
        world: defaultWorld({
          dirs: { [USER_SLICE]: ["user-1001.slice", "user-1000.slice"] },
          present: [other],
          files: { [`${other}/cpu.stat`]: [cpuStat(0), cpuStat(500_000)] },
        }),
      });
      assert.strictEqual(fact.value?.jobs[0]?.use.cpus, 0.5);
      assert.isTrue(reads.includes(`${CGROUP}`));
    }),
  );

  it.effect(
    "reports an empty agents total, not an unknown one, when the referee runs no jobs",
    () =>
      Effect.gen(function* () {
        const { fact } = yield* measure({ reply: dpStatus([], []) });
        assert.deepStrictEqual(fact.value?.jobs, []);
        assert.strictEqual(fact.value?.memory.agentsBytes, 0);
        assert.strictEqual(fact.sources.length, 2);
      }),
  );

  describe("login groups", () => {
    const status = (uid: number, kb?: number) =>
      `Name:\tx\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n${kb === undefined ? "" : `VmRSS:\t${kb} kB\n`}`;
    const stat = (pid: number, utime: number, stime: number) =>
      `${pid} (name) S 1 1 1 0 -1 4194560 0 0 0 0 ${utime} ${stime} 0 0 20 0 1 0 5000 1000 100`;
    const passwd =
      "root:x:0:0::/root:/bin/sh\nalice:x:1000:1000::/home/alice:/bin/zsh\nbob:x:1001:1001::/home/bob:/bin/zsh\n";
    const procs = (
      entries: ReadonlyArray<{
        readonly pid: number;
        readonly uid: number;
        readonly kb: number;
        readonly stat: readonly [string | null, string | null];
      }>,
    ) =>
      defaultWorld({
        dirs: { "/proc": ["self", ...entries.map((entry) => String(entry.pid)), "cmdline"] },
        files: {
          ...Object.fromEntries(
            entries.flatMap(({ pid, uid, kb, stat }) => [
              [`/proc/${pid}/status`, [status(uid, kb)]] as const,
              [`/proc/${pid}/stat`, stat] as const,
            ]),
          ),
          "/etc/passwd": [passwd],
        },
      });

    it.effect("gives each login the whole threads its processes kept busy in the interval", () =>
      Effect.gen(function* () {
        // Over 1 s at 100 ticks a second: alice 140 + 150 ticks = 2.9 threads, bob 30 ticks = 0.3.
        // Processes that cannot be measured (new, unreadable, counter backwards) add nothing.
        const { fact } = yield* measure({
          reply: dpStatus([]),
          world: procs([
            { pid: 1, uid: 0, kb: 10, stat: [stat(1, 9000, 0), stat(1, 99000, 0)] },
            { pid: 2, uid: 1000, kb: 2048, stat: [stat(2, 1000, 500), stat(2, 1100, 540)] },
            { pid: 3, uid: 1001, kb: 1024, stat: [stat(3, 200, 100), stat(3, 220, 110)] },
            { pid: 4, uid: 1000, kb: 1024, stat: [stat(4, 50, 50), stat(4, 170, 80)] },
            { pid: 5, uid: 1000, kb: 512, stat: [null, stat(5, 9000, 0)] },
            { pid: 6, uid: 1001, kb: 1024, stat: [stat(6, 9000, 0), stat(6, 10, 0)] },
            { pid: 7, uid: 1000, kb: 512, stat: [stat(7, 100, 0), null] },
          ]),
        });
        assert.deepStrictEqual(fact.value?.groups, {
          kind: "login",
          rows: [
            { label: "alice", threads: 3, memoryBytes: 4_194_304 },
            { label: "bob", threads: 0, memoryBytes: 2_097_152 },
          ],
        });
      }),
    );

    it.effect("divides by the time between the two reads", () =>
      Effect.gen(function* () {
        const { fact } = yield* measure({
          reply: dpStatus([]),
          gap: "2 seconds",
          world: procs([
            { pid: 2, uid: 1000, kb: 2048, stat: [stat(2, 0, 0), stat(2, 250, 50)] },
            { pid: 3, uid: 1001, kb: 1024, stat: [stat(3, 0, 0), stat(3, 60, 40)] },
          ]),
        });
        assert.deepStrictEqual(
          fact.value?.groups?.rows.map((row) => [row.label, row.threads]),
          [
            ["alice", 2],
            ["bob", 1],
          ],
        );
      }),
    );

    it.effect("has no groups when one login owns every process", () =>
      Effect.gen(function* () {
        const { fact } = yield* measure({
          reply: dpStatus([]),
          world: procs([
            { pid: 1, uid: 0, kb: 10, stat: [stat(1, 0, 0), stat(1, 500, 0)] },
            { pid: 2, uid: 1000, kb: 2048, stat: [stat(2, 0, 0), stat(2, 500, 0)] },
          ]),
        });
        assert.isNull(fact.value?.groups);
      }),
    );

    it.effect(
      "keeps the host totals and leaves out login usage when neither login's process can be sampled",
      () =>
        Effect.gen(function* () {
          const { fact } = yield* measure({
            reply: dpStatus([]),
            world: procs([
              { pid: 2, uid: 1000, kb: 2048, stat: [null, null] },
              { pid: 3, uid: 1001, kb: 1024, stat: [null, null] },
            ]),
          });
          assert.deepStrictEqual(fact.value?.cores, { total: 2, busy: 0.75, perCore: [0.75, 0] });
          assert.deepStrictEqual(fact.value?.memory, {
            totalBytes: 16_000_000_000,
            usedBytes: 12_000_000_000,
            agentsBytes: 1_000_000_000,
          });
          assert.isNull(fact.value?.groups);
        }),
    );

    it.effect(
      "leaves out an unsampled login without losing measured zero CPU for another login",
      () =>
        Effect.gen(function* () {
          const { fact } = yield* measure({
            reply: dpStatus([]),
            world: procs([
              { pid: 2, uid: 1000, kb: 2048, stat: [stat(2, 50, 0), stat(2, 50, 0)] },
              { pid: 3, uid: 1001, kb: 1024, stat: [null, stat(3, 100, 0)] },
            ]),
          });
          assert.deepStrictEqual(fact.value?.groups, {
            kind: "login",
            rows: [{ label: "alice", threads: 0, memoryBytes: 2_097_152 }],
          });
        }),
    );
  });

  it.effect("gives no CPU use when the job's cgroup cannot be found", () =>
    Effect.gen(function* () {
      const { fact } = yield* measure({
        reply: dpStatus([job()]),
        world: defaultWorld({ present: [] }),
      });
      assert.deepStrictEqual(fact.value?.jobs[0]?.use, { cpus: null, memoryBytes: 3_000_000_000 });
      assert.isNull(fact.value?.jobs[0]?.shareUsed);
      assert.strictEqual(fact.source, "host");
    }),
  );

  it.effect("gives no CPU use when the cgroup's usage counter went backwards", () =>
    Effect.gen(function* () {
      const { fact } = yield* measure({
        reply: dpStatus([job()]),
        world: defaultWorld({
          files: { [`${CGROUP}/cpu.stat`]: [cpuStat(2_000_000), cpuStat(1_000)] },
        }),
      });
      assert.isNull(fact.value?.jobs[0]?.use.cpus);
      assert.isNull(fact.value?.jobs[0]?.shareUsed);
    }),
  );

  it.effect("gives no CPU use when the cgroup's cpu.stat cannot be read", () =>
    Effect.gen(function* () {
      const { fact } = yield* measure({
        reply: dpStatus([job()]),
        world: defaultWorld({ files: { [`${CGROUP}/cpu.stat`]: "missing" } }),
      });
      assert.isNull(fact.value?.jobs[0]?.use.cpus);
    }),
  );

  it.effect("gives CPU use but no share fraction when the job has no usable CPU fence", () =>
    Effect.gen(function* () {
      for (const fence of [{}, { cpus: 0 }, { cpus: "x" }]) {
        const { fact } = yield* measure({ reply: dpStatus([job({ fence })]) });
        assert.strictEqual(fact.value?.jobs[0]?.use.cpus, 1.5);
        assert.isNull(fact.value?.jobs[0]?.shareUsed);
      }
    }),
  );

  it.effect("never reads a path built from a unit name that is not a plain job unit", () =>
    Effect.gen(function* () {
      const units = ["../../../../etc", "dp-job-a/../b.scope", "dp-job-.scope", "other.scope", ""];
      const { fact, reads } = yield* measure({
        reply: dpStatus(units.map((unit, index) => job({ id: `j${index}`, unit }))),
      });
      assert.strictEqual(reads.filter((path) => path.includes("..")).length, 0);
      assert.strictEqual(reads.filter((path) => path.includes("agents-jobs.slice")).length, 0);
      assert.isTrue(fact.value?.jobs.every((entry) => entry.use.cpus === null));
    }),
  );

  it.effect("reports the host source failed when /proc/stat cannot be read", () =>
    Effect.gen(function* () {
      const { fact } = yield* measure({
        reply: dpStatus([job()]),
        world: defaultWorld({ files: { "/proc/stat": "missing" } }),
      });
      assert.deepStrictEqual(fact, {
        value: null,
        source: "host",
        observedAt: "1970-01-01T00:00:01.000Z",
        budgetSeconds: 30,
        sources: [
          {
            source: "host",
            state: "failed",
            lastHeardAt: null,
            budgetSeconds: 30,
            detail: "per-core CPU use is unreadable",
          },
        ],
      });
    }),
  );

  it.effect("skips the referee off Linux and reports only the host", () =>
    Effect.gen(function* () {
      const { fact, calls } = yield* measure({
        reply: dpStatus([job()]),
        platform: "darwin",
        world: defaultWorld({ dirs: {} }),
      });
      assert.strictEqual(calls.length, 0);
      assert.strictEqual(fact.source, "host");
      assert.strictEqual(fact.value?.platform, "darwin");
      assert.deepStrictEqual(fact.value?.jobs, []);
      assert.isNull(fact.value?.memory.agentsBytes);
      assert.isNull(fact.value?.groups);
      assert.strictEqual(fact.value?.cores.total, NodeOS.cpus().length);
      assert.deepStrictEqual(
        fact.sources.map((entry) => [entry.source, entry.state]),
        [["host", "live"]],
      );
    }),
  );

  it.effect("reports the host without a referee when dp has no referee command", () =>
    Effect.gen(function* () {
      const { fact } = yield* measure({
        reply: runOutput({
          code: 64,
          stderr: 'dp: unknown command "referee"\nERROR_CODE=unknown_command\n',
        }),
      });
      assert.strictEqual(fact.source, "host");
      assert.strictEqual(fact.value?.cores.total, 2);
      assert.deepStrictEqual(fact.value?.jobs, []);
      assert.isNull(fact.value?.memory.agentsBytes);
      assert.deepStrictEqual(
        fact.sources.map((entry) => [entry.source, entry.state]),
        [["host", "live"]],
      );
    }),
  );

  const timeoutError = new ProcessTimeoutError({
    command: "dp",
    argumentCount: 3,
    timeoutMs: 15_000,
  });
  const spawnError = new ProcessSpawnError({
    command: "dp",
    argumentCount: 3,
    cause: new Error("ENOENT"),
  });
  const refereeFailures = [
    {
      name: "exits non-zero",
      reply: runOutput({ code: 69, stderr: "referee not running\nsecond line" }),
      detail: "dp referee status exited with code 69 referee not running",
    },
    {
      name: "times out in the runner",
      reply: { fail: timeoutError },
      detail: timeoutError.message,
    },
    {
      name: "reports a timeout",
      reply: runOutput({ timedOut: true, code: null }),
      detail: "dp referee status timed out",
    },
    { name: "cannot be started", reply: { fail: spawnError }, detail: spawnError.message },
    {
      name: "prints invalid UTF-8",
      reply: runOutput({ stdoutInvalidUtf8: true }),
      detail: "dp referee status exited with code 0",
    },
    {
      name: "prints invalid JSON",
      reply: runOutput({ stdout: "not json" }),
      detail: "dp referee status printed invalid JSON",
    },
    {
      name: "prints a document without a referee",
      reply: runOutput({ stdout: '{"jobs":[]}' }),
      detail: "dp referee status printed an unexpected document",
    },
    {
      name: "prints a list",
      reply: runOutput({ stdout: "[]" }),
      detail: "dp referee status printed an unexpected document",
    },
  ] satisfies ReadonlyArray<{ name: string; reply: DpReply; detail: string }>;

  it.effect.each(refereeFailures)(
    "reports the referee source failed, with no value, when dp $name",
    ({ reply, detail }) =>
      Effect.gen(function* () {
        const { fact, reads, hostReads } = yield* measure({ reply, world: defaultWorld() });
        assert.isTrue(detail.length > 0);
        assert.deepStrictEqual(fact, {
          value: null,
          source: "referee",
          observedAt: "1970-01-01T00:00:00.000Z",
          budgetSeconds: 30,
          sources: [
            { source: "referee", state: "failed", lastHeardAt: null, budgetSeconds: 30, detail },
          ],
        });
        assert.deepStrictEqual(reads, []);
        assert.strictEqual(hostReads(), 0);
      }),
  );

  it.effect("cuts a long failure detail to 200 characters", () =>
    Effect.gen(function* () {
      const { fact } = yield* measure({
        reply: { fail: new Error("boom ".repeat(200)) },
      });
      assert.strictEqual(fact.sources[0]?.detail?.length, 200);
    }),
  );
});
