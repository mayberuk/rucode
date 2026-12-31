import * as NodeOS from "node:os";

import type { Fact, HostJob, HostView, SourceHealth } from "@t3tools/contracts/coordinator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { ProcessRunner } from "../../processRunner.ts";
import { HostResources } from "../../resourceTelemetry/HostResources.ts";
import { truncate } from "../CoordinatorGrant.ts";

/** A fact plus the health of every source that fed it, so a failure is never read as an empty value. */
export type Measured<A> = Fact<A> & { readonly sources: ReadonlyArray<SourceHealth> };

const AIRSPACE_ARGS = ["--no-local", "--json", "status"];
const AIRSPACE_TIMEOUT = "15 seconds";
const HOST_BUDGET_SECONDS = 30;
const JOBS_BUDGET_SECONDS = 30;
const CPU_SAMPLE_GAP = "1 second";
const CGROUP_ROOT = "/sys/fs/cgroup";
const JOB_NAME = /^j-[A-Za-z0-9]+(-[A-Za-z0-9]+)*$/;
const LOGIN_UID_MIN = 1000;
const LOGIN_UID_MAX = 65533;
const STATUS_READ_CONCURRENCY = 32;
// USER_HZ is fixed at 100 in the Linux userspace ABI; node has no sysconf(_SC_CLK_TCK).
const CLOCK_TICKS_PER_SECOND = 100;

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

export const oneLine = (text: string, max = 200) => text.replace(/\s+/g, " ").trim().slice(0, max);

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const text = (value: unknown) => (typeof value === "string" ? value : "");
const count = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

function startedAt(value: unknown): string | null {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? iso(ms) : null;
}

// A job's arguments can hold private text, so only the program's file name is ever taken from them.
function jobName(job: Record<string, unknown>): string {
  const step = [text(job["gate"]), text(job["step"])].filter((part) => part !== "").join(" ");
  const program = Array.isArray(job["argv"]) ? text(job["argv"][0]).split("/").at(-1) : "";
  return truncate(oneLine(step || text(job["label"]) || program || text(job["kind"])), 80);
}

/**
 * The running jobs in `aspc --no-local --json status`, or null when the document is something else.
 * CPU use is measured by the sampler and starts null.
 */
export function parseAirspaceJobs(document: unknown): ReadonlyArray<HostJob> | null {
  const record = asRecord(document);
  if (record?.["type"] !== "status" || !Array.isArray(record["running"])) return null;
  return record["running"].flatMap((raw): ReadonlyArray<HostJob> => {
    const job = asRecord(raw);
    if (job === null || text(job["job"]) === "") return [];
    return [
      {
        id: text(job["job"]),
        label: jobName(job),
        kind: text(job["kind"]),
        threadId: null,
        requestedByCoordinator: false,
        startedAt: startedAt(job["started_at"]),
        share: { cpus: count(job["threads"]) || null, memoryBytes: null, workers: null },
        use: { cpus: null, memoryBytes: count(job["mem_current"]) },
        shareUsed: null,
      },
    ];
  });
}

interface CoreTimes {
  readonly idle: number;
  readonly total: number;
}

function coreTimesFromProcStat(stat: string): ReadonlyMap<number, CoreTimes> {
  const cores = new Map<number, CoreTimes>();
  for (const [, id, fields] of stat.matchAll(/^cpu(\d+) (.+)$/gm)) {
    const counters = (fields ?? "").trim().split(/\s+/).slice(0, 8).map(Number);
    const at = (index: number) => counters[index] ?? 0;
    // user nice system idle iowait irq softirq steal; guest time is already inside user.
    const idle = at(3) + at(4);
    cores.set(Number(id), { idle, total: idle + at(0) + at(1) + at(2) + at(5) + at(6) + at(7) });
  }
  return cores;
}

function busyBetween(
  before: ReadonlyMap<number, CoreTimes>,
  after: ReadonlyMap<number, CoreTimes>,
): ReadonlyArray<number> {
  return [...after]
    .toSorted(([left], [right]) => left - right)
    .flatMap(([id, later]) => {
      const earlier = before.get(id);
      if (earlier === undefined) return [];
      const total = later.total - earlier.total;
      const idle = later.idle - earlier.idle;
      return [total > 0 ? Math.min(1, Math.max(0, 1 - idle / total)) : 0];
    });
}

/** Per-core busy share, 0 to 1, between two reads of `/proc/stat`. */
export const parseProcStatPerCore = (before: string, after: string) =>
  busyBetween(coreTimesFromProcStat(before), coreTimesFromProcStat(after));

const osCoreTimes = (): ReadonlyMap<number, CoreTimes> =>
  new Map(
    NodeOS.cpus().map(({ times }, index) => [
      index,
      { idle: times.idle, total: times.user + times.nice + times.sys + times.idle + times.irq },
    ]),
  );

interface ProcessOwner {
  readonly uid: number;
  readonly rssBytes: number;
}

/** The owner and resident memory from a `/proc/<pid>/status` file; null when it names no owner. */
export function parseProcessStatus(status: string): ProcessOwner | null {
  const uid = /^Uid:\s+(\d+)/m.exec(status)?.[1];
  if (uid === undefined) return null;
  const rssKb = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status)?.[1];
  return { uid: Number(uid), rssBytes: rssKb === undefined ? 0 : Number(rssKb) * 1024 };
}

/**
 * CPU time (user + system, in clock ticks) from a `/proc/<pid>/stat` file; null when unreadable.
 * The command name sits in parentheses and may itself hold spaces and parentheses, so fields are
 * counted from the last `)`.
 */
export function parseProcessTicks(stat: string): number | null {
  const close = stat.lastIndexOf(")");
  if (close === -1) return null;
  // After the command, state is field 3, so utime (field 14) and stime (field 15) are at 11 and 12.
  const [utime, stime] = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/)
    .slice(11, 13);
  return /^\d+$/.test(utime ?? "") && /^\d+$/.test(stime ?? "")
    ? Number(utime) + Number(stime)
    : null;
}

interface LoginProcess extends ProcessOwner {
  /** CPU cores the process kept busy over the sampled interval. */
  readonly cpuCores: number | null;
}

/**
 * Names logins by user; null unless two or more logins (human uids) own processes. A row's
 * threads are the hardware threads the login kept busy, rounded to whole threads.
 */
export function groupByLogin(
  processes: ReadonlyArray<LoginProcess>,
  names: ReadonlyMap<number, string>,
): HostView["groups"] {
  const byUid = new Map<number, { cpuCores: number | null; memoryBytes: number }>();
  for (const { uid, rssBytes, cpuCores } of processes) {
    if (uid < LOGIN_UID_MIN || uid > LOGIN_UID_MAX) continue;
    const row = byUid.get(uid) ?? { cpuCores: null, memoryBytes: 0 };
    byUid.set(uid, {
      cpuCores: cpuCores === null ? row.cpuCores : (row.cpuCores ?? 0) + cpuCores,
      memoryBytes: row.memoryBytes + rssBytes,
    });
  }
  if (byUid.size < 2) return null;
  const rows = [...byUid].flatMap(([uid, row]) =>
    row.cpuCores === null
      ? []
      : [
          {
            label: names.get(uid) ?? String(uid),
            threads: Math.round(row.cpuCores),
            memoryBytes: row.memoryBytes,
          },
        ],
  );
  return rows.length === 0
    ? null
    : { kind: "login", rows: rows.toSorted((left, right) => right.memoryBytes - left.memoryBytes) };
}

function parsePasswd(passwd: string): ReadonlyMap<number, string> {
  const names = new Map<number, string>();
  for (const line of passwd.split("\n")) {
    const [name, , uid] = line.split(":");
    if (name !== undefined && uid !== undefined && /^\d+$/.test(uid) && !names.has(Number(uid))) {
      names.set(Number(uid), name);
    }
  }
  return names;
}

type JobsOutcome =
  | { readonly _tag: "read"; readonly jobs: ReadonlyArray<HostJob> }
  | { readonly _tag: "failed"; readonly detail: string };

const failed = (detail: string): JobsOutcome => ({ _tag: "failed", detail });

// Airspace runs one service per login, on a socket only that login can open.
function refusal(code: number | null, stderr: string): string {
  if (/^ERROR_CODE=daemon_unreachable$/m.test(stderr)) {
    return /permission denied|forbidden|peer uid/i.test(stderr)
      ? "airspace serves another login"
      : "no airspace service answers for this login";
  }
  return `aspc status exited with code ${code ?? "none"}: ${stderr.trim().split("\n")[0] ?? ""}`;
}

const readJobs = Effect.fnUntraced(function* () {
  const runner = yield* ProcessRunner;
  const home = yield* HostProcess.HomeDirectory;
  return yield* runner
    .run({
      command: "aspc",
      // Without --no-local a missing service answers with an empty status and exit code 0.
      args: AIRSPACE_ARGS,
      cwd: home,
      timeout: AIRSPACE_TIMEOUT,
      maxOutputBytes: 4 * 1024 * 1024,
    })
    .pipe(
      Effect.match({
        onFailure: (error): JobsOutcome => {
          if (error._tag === "ProcessTimeoutError") return failed("aspc status timed out");
          if (error._tag === "ProcessSpawnError") {
            return failed("aspc could not be started; it may not be installed for this login");
          }
          return failed(error.message);
        },
        onSuccess: (output): JobsOutcome => {
          if (output.timedOut) return failed("aspc status timed out");
          if (output.code !== 0) return failed(refusal(output.code, output.stderr));
          if (output.stdoutInvalidUtf8) return failed("aspc status printed invalid text");
          let document: unknown;
          try {
            document = JSON.parse(output.stdout);
          } catch {
            return failed("aspc status printed invalid JSON");
          }
          const jobs = parseAirspaceJobs(document);
          return jobs === null
            ? failed("aspc status printed an unexpected document")
            : { _tag: "read", jobs };
        },
      }),
    );
});

// Each login's airspace service keeps its jobs' cgroups under its own unit.
const locateJobCgroups = Effect.fnUntraced(function* (jobs: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const slices = yield* fs
    .readDirectory(`${CGROUP_ROOT}/user.slice`)
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
  const uids = slices.flatMap((name) => /^user-(\d+)\.slice$/.exec(name)?.[1] ?? []);
  const located = new Map<string, string>();
  for (const job of jobs) {
    if (!JOB_NAME.test(job)) continue;
    for (const uid of uids) {
      const path = `${CGROUP_ROOT}/user.slice/user-${uid}.slice/user@${uid}.service/app.slice/airspace.service/jobs/${job}`;
      if (yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false))) {
        located.set(job, path);
        break;
      }
    }
  }
  return located as ReadonlyMap<string, string>;
});

const takeCpuSample = Effect.fnUntraced(function* (
  platform: NodeJS.Platform,
  cgroups: ReadonlyMap<string, string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const at = yield* Clock.currentTimeMillis;
  const cores =
    platform === "linux"
      ? coreTimesFromProcStat(
          yield* fs.readFileString("/proc/stat").pipe(Effect.orElseSucceed(() => "")),
        )
      : osCoreTimes();
  const usage = new Map<string, number>();
  for (const [job, path] of cgroups) {
    const stat = yield* fs.readFileString(`${path}/cpu.stat`).pipe(Effect.orElseSucceed(() => ""));
    const micros = /^usage_usec (\d+)$/m.exec(stat)?.[1];
    if (micros !== undefined) usage.set(job, Number(micros));
  }
  return { at, cores, usage };
});

const listPids = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  return (yield* fs
    .readDirectory("/proc")
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>))).filter((name) =>
    /^\d+$/.test(name),
  );
});

const readProcFile = Effect.fnUntraced(function* <A>(
  pid: string,
  file: string,
  parse: (text: string) => A | null,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(`/proc/${pid}/${file}`).pipe(
    Effect.map(parse),
    Effect.orElseSucceed(() => null),
  );
});

/** Every process's CPU ticks, the first of the two reads a login's busy threads are measured from. */
const readProcessTicks = Effect.fnUntraced(function* () {
  const at = yield* Clock.currentTimeMillis;
  const pids = yield* listPids();
  const ticks = yield* Effect.forEach(pids, (pid) => readProcFile(pid, "stat", parseProcessTicks), {
    concurrency: STATUS_READ_CONCURRENCY,
  });
  return {
    at,
    ticks: new Map(pids.map((pid, index) => [pid, ticks[index] ?? null] as const)),
  };
});

const readLogins = Effect.fnUntraced(function* (earlier: {
  readonly at: number;
  readonly ticks: ReadonlyMap<string, number | null>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const at = yield* Clock.currentTimeMillis;
  const pids = yield* listPids();
  const elapsedSeconds = (at - earlier.at) / 1000;
  const logins = (yield* Effect.forEach(
    pids,
    (pid) =>
      Effect.gen(function* () {
        const owner = yield* readProcFile(pid, "status", parseProcessStatus);
        if (owner === null) return null;
        const ticks = yield* readProcFile(pid, "stat", parseProcessTicks);
        const before = earlier.ticks.get(pid) ?? null;
        // A process seen once, or whose counter went backwards (a reused pid), has no measured use.
        const cpuCores =
          ticks === null || before === null || ticks < before || elapsedSeconds <= 0
            ? null
            : (ticks - before) / CLOCK_TICKS_PER_SECOND / elapsedSeconds;
        return { ...owner, cpuCores };
      }),
    { concurrency: STATUS_READ_CONCURRENCY },
  )).filter((entry) => entry !== null);
  const passwd = yield* fs.readFileString("/etc/passwd").pipe(Effect.orElseSucceed(() => ""));
  return groupByLogin(logins, parsePasswd(passwd));
});

const health = (
  source: SourceHealth["source"],
  budgetSeconds: number,
  now: string,
  failure?: string,
): SourceHealth =>
  failure === undefined
    ? { source, state: "live", lastHeardAt: now, budgetSeconds }
    : { source, state: "failed", lastHeardAt: null, budgetSeconds, detail: oneLine(failure) };

/**
 * The host as the coordinator sees it. An unreadable job list marks its own source failed, so the
 * empty list beside it is never read as a quiet machine.
 */
export const sampleMachine: Effect.Effect<
  Measured<HostView>,
  never,
  ProcessRunner | HostResources | FileSystem.FileSystem
> = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const hostResources = yield* HostResources;
  const read = yield* readJobs();
  const parsed = read._tag === "read" ? read.jobs : [];
  const nowIso = () => Clock.currentTimeMillis.pipe(Effect.map((ms) => iso(ms)));
  const cgroups = yield* locateJobCgroups(parsed.map((job) => job.id));
  const before = yield* takeCpuSample(platform, cgroups);
  const processesBefore = platform === "linux" ? yield* readProcessTicks() : null;
  const [snapshot] = yield* Effect.all([hostResources.read, Effect.sleep(CPU_SAMPLE_GAP)], {
    concurrency: 2,
  });
  const after = yield* takeCpuSample(platform, cgroups);
  const groups = processesBefore === null ? null : yield* readLogins(processesBefore);

  const perCore = busyBetween(before.cores, after.cores);
  const sampledAt = yield* nowIso();
  if (perCore.length === 0) {
    return {
      value: null,
      source: "host",
      observedAt: sampledAt,
      budgetSeconds: HOST_BUDGET_SECONDS,
      sources: [health("host", HOST_BUDGET_SECONDS, sampledAt, "per-core CPU use is unreadable")],
    } satisfies Measured<HostView>;
  }

  const elapsedMicros = (after.at - before.at) * 1000;
  const jobs: ReadonlyArray<HostJob> = parsed.map((job) => {
    const first = before.usage.get(job.id);
    const last = after.usage.get(job.id);
    const cpus =
      first === undefined || last === undefined || last < first || elapsedMicros <= 0
        ? null
        : (last - first) / elapsedMicros;
    const share = job.share.cpus;
    return {
      ...job,
      use: { ...job.use, cpus },
      shareUsed: cpus === null || share === null || share <= 0 ? null : cpus / share,
    };
  });

  const diskTotal = snapshot.diskTotalBytes ?? null;
  const diskFree = snapshot.diskFreeBytes ?? null;

  const view: HostView = {
    host: NodeOS.hostname(),
    platform,
    cores: { total: perCore.length, busy: perCore.reduce((sum, core) => sum + core, 0), perCore },
    memory: {
      totalBytes: snapshot.totalMemoryBytes,
      usedBytes: Math.max(0, snapshot.totalMemoryBytes - snapshot.availableMemoryBytes),
      // Airspace counts only its jobs, not the agents that started them.
      agentsBytes: null,
    },
    disk: {
      usedFraction:
        diskTotal === null || diskFree === null || diskTotal <= 0 ? null : 1 - diskFree / diskTotal,
    },
    load1: platform === "win32" ? null : NodeOS.loadavg()[0]!,
    jobs,
    groups,
  };
  return {
    value: view,
    source: "host",
    observedAt: sampledAt,
    budgetSeconds: HOST_BUDGET_SECONDS,
    sources: [
      health("host", HOST_BUDGET_SECONDS, sampledAt),
      // The source id predates airspace; older linked clients know only this one.
      health(
        "referee",
        JOBS_BUDGET_SECONDS,
        sampledAt,
        read._tag === "failed" ? read.detail : undefined,
      ),
    ],
  } satisfies Measured<HostView>;
});
