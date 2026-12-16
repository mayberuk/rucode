import * as NodeOS from "node:os";

import type { Fact, HostJob, HostView, SourceHealth } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { ProcessRunner } from "../../processRunner.ts";
import { HostResources } from "../../resourceTelemetry/HostResources.ts";

/** A fact plus the health of every source that fed it, so a failure is never read as an empty value. */
export type Measured<A> = Fact<A> & { readonly sources: ReadonlyArray<SourceHealth> };

/** A referee job; `unit` locates its cgroup and `cwd` lets the caller find its thread. */
type RefereeJob = HostJob & { readonly unit: string | null; readonly cwd: string | null };

const REFEREE_TIMEOUT = "15 seconds";
const HOST_BUDGET_SECONDS = 30;
const REFEREE_BUDGET_SECONDS = 30;
const CPU_SAMPLE_GAP = "1 second";
const CGROUP_ROOT = "/sys/fs/cgroup";
const JOB_UNIT = /^dp-job-[A-Za-z0-9]+\.scope$/;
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

/** The referee reports a fence as a CPU list such as `2-15,25-26,29`; a bare number is a count. */
function cpuCount(value: unknown): number | null {
  if (typeof value === "number") return count(value);
  if (typeof value !== "string" || value.trim() === "") return null;
  let total = 0;
  for (const range of value.split(",")) {
    const match = /^\s*(\d+)(?:-(\d+))?\s*$/.exec(range);
    if (match === null) return null;
    const first = Number(match[1]);
    const last = Number(match[2] ?? match[1]);
    if (last < first) return null;
    total += last - first + 1;
  }
  return total;
}

// A job that has not been placed yet reports Go's zero time.
function startedAt(value: unknown): string | null {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) && ms > 0 ? iso(ms) : null;
}

/** True when the document has the shape of `dp referee status --json`. */
export const isRefereeStatus = (document: unknown) => {
  const record = asRecord(document);
  return (
    record !== null &&
    asRecord(record["referee"]) !== null &&
    (record["jobs"] === undefined || Array.isArray(record["jobs"]))
  );
};

/** Running jobs with their live share; CPU use is measured by the sampler and starts null. */
export function parseRefereeJobs(document: unknown): ReadonlyArray<RefereeJob> {
  const record = asRecord(document);
  if (record === null || !Array.isArray(record["jobs"])) return [];
  const sessions = new Map<string, { label: string; cwd: string }>();
  for (const session of Array.isArray(record["sessions"]) ? record["sessions"] : []) {
    const fields = asRecord(session);
    if (fields === null) continue;
    sessions.set(text(fields["session_id"]), {
      label: text(fields["label"]),
      cwd: text(fields["cwd"]),
    });
  }
  const jobs: Array<RefereeJob> = [];
  for (const raw of record["jobs"]) {
    const job = asRecord(raw);
    if (job === null || job["state"] !== "running" || text(job["id"]) === "") continue;
    const lease = asRecord(job["lease"]);
    const fence = asRecord(job["fence"]);
    const session = sessions.get(text(job["session_id"]));
    const unit = text(job["unit"]);
    jobs.push({
      id: text(job["id"]),
      label: session?.label || text(job["command"]) || text(job["id"]),
      kind: text(job["kind"]),
      threadId: null,
      requestedByCoordinator: false,
      startedAt: startedAt(job["started_at"]),
      share: {
        cpus: cpuCount(fence?.["cpus"]),
        memoryBytes: count(lease?.["bytes"]),
        workers: count(job["gate_workers"]),
      },
      use: { cpus: null, memoryBytes: count(lease?.["memory_current_bytes"]) },
      shareUsed: null,
      unit: unit === "" ? null : unit,
      cwd: session?.cwd || null,
    });
  }
  return jobs;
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

type RefereeOutcome =
  | { readonly _tag: "read"; readonly document: unknown }
  | { readonly _tag: "skipped" }
  | { readonly _tag: "failed"; readonly detail: string };

const readReferee = Effect.fnUntraced(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform !== "linux") return { _tag: "skipped" } as RefereeOutcome;
  const runner = yield* ProcessRunner;
  const home = yield* HostProcess.HomeDirectory;
  return yield* runner
    .run({
      command: "dp",
      args: ["referee", "status", "--json"],
      cwd: home,
      timeout: REFEREE_TIMEOUT,
      maxOutputBytes: 4 * 1024 * 1024,
    })
    .pipe(
      Effect.match({
        onFailure: (error): RefereeOutcome => ({ _tag: "failed", detail: error.message }),
        onSuccess: (output): RefereeOutcome => {
          if (output.timedOut) return { _tag: "failed", detail: "dp referee status timed out" };
          // A dp built without the referee command means this host has none.
          if (output.code === 64 && /^ERROR_CODE=unknown_command$/m.test(output.stderr)) {
            return { _tag: "skipped" };
          }
          if (output.code !== 0 || output.stdoutInvalidUtf8) {
            const reason = output.stderr.trim().split("\n")[0] ?? "";
            return {
              _tag: "failed",
              detail: `dp referee status exited with code ${output.code ?? "none"} ${reason}`,
            };
          }
          let document: unknown;
          try {
            document = JSON.parse(output.stdout);
          } catch {
            return { _tag: "failed", detail: "dp referee status printed invalid JSON" };
          }
          return isRefereeStatus(document)
            ? { _tag: "read", document }
            : { _tag: "failed", detail: "dp referee status printed an unexpected document" };
        },
      }),
    );
});

// Jobs run in the agents slice of the login that started them, so each login's slice is searched.
const locateJobCgroups = Effect.fnUntraced(function* (units: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem;
  const slices = yield* fs
    .readDirectory(`${CGROUP_ROOT}/user.slice`)
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
  const uids = slices.flatMap((name) => /^user-(\d+)\.slice$/.exec(name)?.[1] ?? []);
  const located = new Map<string, string>();
  for (const unit of units) {
    if (!JOB_UNIT.test(unit)) continue;
    for (const uid of uids) {
      const path = `${CGROUP_ROOT}/user.slice/user-${uid}.slice/user@${uid}.service/agents.slice/agents-jobs.slice/${unit}`;
      if (yield* fs.exists(path).pipe(Effect.orElseSucceed(() => false))) {
        located.set(unit, path);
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
  for (const [unit, path] of cgroups) {
    const stat = yield* fs.readFileString(`${path}/cpu.stat`).pipe(Effect.orElseSucceed(() => ""));
    const micros = /^usage_usec (\d+)$/m.exec(stat)?.[1];
    if (micros !== undefined) usage.set(unit, Number(micros));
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
 * The host as the coordinator sees it. A referee that cannot be read gives no value at all: an
 * empty job list would read as a quiet machine.
 */
export const sampleMachine: Effect.Effect<
  Measured<HostView>,
  never,
  ProcessRunner | HostResources | FileSystem.FileSystem
> = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const hostResources = yield* HostResources;
  const referee = yield* readReferee();
  const nowIso = () => Clock.currentTimeMillis.pipe(Effect.map((ms) => iso(ms)));
  const observedAt = yield* nowIso();

  if (referee._tag === "failed") {
    return {
      value: null,
      source: "referee",
      observedAt,
      budgetSeconds: REFEREE_BUDGET_SECONDS,
      sources: [health("referee", REFEREE_BUDGET_SECONDS, observedAt, referee.detail)],
    } satisfies Measured<HostView>;
  }

  const parsed = referee._tag === "read" ? parseRefereeJobs(referee.document) : [];
  const cgroups = yield* locateJobCgroups(parsed.flatMap((job) => job.unit ?? []));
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
  const jobs: ReadonlyArray<HostJob> = parsed.map(({ unit, cwd: _cwd, ...job }) => {
    const first = unit === null ? undefined : before.usage.get(unit);
    const last = unit === null ? undefined : after.usage.get(unit);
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

  const refereeRecord = asRecord(referee._tag === "read" ? referee.document : null);
  const attributed = [
    ...parsed.map((job) => job.use.memoryBytes),
    ...(Array.isArray(refereeRecord?.["sessions"]) ? refereeRecord["sessions"] : []).map(
      (session: unknown) => count(asRecord(session)?.["memory_current_bytes"]),
    ),
  ];
  const diskTotal = snapshot.diskTotalBytes ?? null;
  const diskFree = snapshot.diskFreeBytes ?? null;

  const view: HostView = {
    host: NodeOS.hostname(),
    platform,
    cores: { total: perCore.length, busy: perCore.reduce((sum, core) => sum + core, 0), perCore },
    memory: {
      totalBytes: snapshot.totalMemoryBytes,
      usedBytes: Math.max(0, snapshot.totalMemoryBytes - snapshot.availableMemoryBytes),
      agentsBytes:
        referee._tag === "read"
          ? attributed.reduce<number>((sum, bytes) => sum + (bytes ?? 0), 0)
          : null,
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
      ...(referee._tag === "read" ? [health("referee", REFEREE_BUDGET_SECONDS, sampledAt)] : []),
    ],
  } satisfies Measured<HostView>;
});
