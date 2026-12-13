// @effect-diagnostics nodeBuiltinImport:off -- owned slice names use a stable hash of the server home.
import * as NodeCrypto from "node:crypto";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";

export interface ClaudeTaskProcess {
  readonly pid: number;
  readonly startTime: string;
  readonly sessionId: string;
  readonly taskId: string;
  readonly outputPath: string;
  readonly scopeUnit: string | undefined;
}

const SYSTEMD_UNIT_NAME = /^[A-Za-z0-9:_.@-]+$/;
const isAgentScopeUnit = (unit: string) => /^t3code-[A-Za-z0-9:_.@-]+\.scope$/.test(unit);

export function ownedAgentSlice(stateDir: string): string {
  const hash = NodeCrypto.createHash("sha256").update(stateDir).digest("hex").slice(0, 12);
  return `app-t3code-agents-${hash}.slice`;
}

export function parseSystemdProperties(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const index = line.indexOf("=");
    if (index > 0) values.set(line.slice(0, index), line.slice(index + 1).trim());
  }
  return values;
}

export const readSliceControlGroup = Effect.fn("taskProcesses.readSliceControlGroup")(function* (
  systemctl: string,
  slice: string,
) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const shown = yield* runner
    .run({
      command: systemctl,
      args: ["--user", "show", slice, "--property=ControlGroup"],
      timeout: "5 seconds",
    })
    .pipe(Effect.option);
  return Option.isSome(shown) && shown.value.code === 0
    ? parseSystemdProperties(shown.value.stdout).get("ControlGroup")
    : undefined;
});

export const readAgentScopeUnits = Effect.fn("taskProcesses.readAgentScopeUnits")(function* (
  controlGroup: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* fs
    .readDirectory(path.join("/sys/fs/cgroup", controlGroup))
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  return entries.filter(isAgentScopeUnit);
});

const isProcessId = (pid: number) => Number.isSafeInteger(pid) && pid > 0;

function processIds(entries: ReadonlyArray<string>): ReadonlySet<number> {
  const pids = new Set<number>();
  for (const entry of entries) {
    const pid = Number(entry);
    if (/^\d+$/.test(entry) && isProcessId(pid)) pids.add(pid);
  }
  return pids;
}

const readScopeProcessIds = Effect.fn("taskProcesses.readScopeProcessIds")(function* (
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const contents = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => ""));
  return processIds(contents.trim().split(/\s+/));
});

const readTaskStartTime = Effect.fn("taskProcesses.readTaskStartTime")(function* (pid: number) {
  const fs = yield* FileSystem.FileSystem;
  const stat = yield* fs.readFileString(`/proc/${pid}/stat`).pipe(Effect.orElseSucceed(() => ""));
  const commandEnd = stat.lastIndexOf(")");
  if (commandEnd < stat.indexOf("(") || !stat.startsWith(`${pid} (`)) return undefined;
  const fields = stat
    .slice(commandEnd + 2)
    .trim()
    .split(/\s+/);
  // Linux encloses comm in parentheses, and comm itself can contain spaces and parentheses.
  const startTime = fields[19];
  if (
    fields[0] === "Z" ||
    fields[0] === "X" ||
    startTime === undefined ||
    !/^\d+$/.test(startTime)
  ) {
    return undefined;
  }
  return startTime;
});

export const isTaskProcessAlive = Effect.fn("taskProcesses.isTaskProcessAlive")(function* ({
  pid,
  startTime,
}: Pick<ClaudeTaskProcess, "pid" | "startTime">) {
  if ((yield* HostProcess.Platform) !== "linux" || !isProcessId(pid)) return false;
  const current = yield* readTaskStartTime(pid);
  return current !== undefined && current === startTime;
});

const readTaskProcess = Effect.fn("taskProcesses.readTaskProcess")(function* (
  pid: number,
  taskRoot: string,
  scopeUnit: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const startTime = yield* readTaskStartTime(pid);
  if (startTime === undefined) return undefined;
  const outputPath = yield* fs.readLink(`/proc/${pid}/fd/1`).pipe(Effect.orElseSucceed(() => ""));
  if (!path.isAbsolute(outputPath) || path.normalize(outputPath) !== outputPath) return undefined;
  const parts = path.relative(taskRoot, outputPath).split("/");
  const [project, sessionId, directory, filename] = parts;
  if (parts.length !== 4 || !project || project === ".." || !sessionId || directory !== "tasks") {
    return undefined;
  }
  const taskId = /^(.+)\.output$/s.exec(filename ?? "")?.[1];
  if (taskId === undefined || (yield* readTaskStartTime(pid)) !== startTime) return undefined;
  return { pid, startTime, sessionId, taskId, outputPath, scopeUnit } satisfies ClaudeTaskProcess;
});

interface ClaudeTaskProcessSearch {
  readonly taskRoot: string;
  readonly slice?: string | undefined;
}

export function groupClaudeTaskProcesses(
  processes: ReadonlyArray<ClaudeTaskProcess>,
  keyOf: (process: ClaudeTaskProcess) => string,
) {
  const groups = new Map<string, ClaudeTaskProcess[]>();
  for (const process of processes) {
    const key = keyOf(process);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [process]);
    else group.push(process);
  }
  return groups;
}

export const resolveTaskProcessSlice = Effect.fn("taskProcesses.resolveTaskProcessSlice")(
  function* (slice: string) {
    if ((yield* HostProcess.Platform) !== "linux") return undefined;
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    if (!(yield* fs.exists("/proc").pipe(Effect.orElseSucceed(() => false)))) return undefined;
    let controlGroup: string | undefined = slice;
    if (!path.isAbsolute(slice)) {
      if (!slice.endsWith(".slice") || !SYSTEMD_UNIT_NAME.test(slice) || slice.startsWith("-"))
        return undefined;
      const runner = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
      if (Option.isNone(runner)) return undefined;
      controlGroup = yield* readSliceControlGroup("systemctl", slice).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, runner.value),
      );
    }
    return controlGroup &&
      path.isAbsolute(controlGroup) &&
      path.normalize(controlGroup) === controlGroup
      ? controlGroup
      : undefined;
  },
  Effect.provide(Path.layer),
);

export const canDiscoverCompletedClaudeTasks = Effect.gen(function* () {
  if ((yield* HostProcess.Platform) !== "linux") return false;
  const runner = yield* ProcessRunner.ProcessRunner;
  const shown = yield* runner
    .run({
      command: "systemctl",
      args: ["--user", "show", "--property=Version"],
      timeout: "5 seconds",
    })
    .pipe(Effect.option);
  return Option.exists(shown, (result) => result.code === 0);
});

export const findCompletedClaudeTaskOutput = Effect.fn(
  "taskProcesses.findCompletedClaudeTaskOutput",
)(function* (taskRoot: string, sessionId: string, taskId: string, since: number) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (
    [sessionId, taskId].some(
      (part) => !part || part === "." || part === ".." || part.includes("/") || part.includes("\0"),
    )
  )
    return undefined;
  const root = yield* fs.realPath(taskRoot).pipe(Effect.option);
  if (Option.isNone(root)) return undefined;
  const projects = yield* fs.readDirectory(root.value).pipe(Effect.orElseSucceed(() => []));
  for (const project of projects) {
    const candidate = path.join(root.value, project, sessionId, "tasks", `${taskId}.output`);
    const info = yield* fs.lstat(candidate).pipe(Effect.option);
    if (
      Option.isSome(info) &&
      info.value.type === "File" &&
      info.value.size > 0 &&
      Option.exists(info.value.mtime, (time) => time.getTime() >= since) &&
      Option.contains(yield* fs.realPath(candidate).pipe(Effect.option), candidate)
    )
      return candidate;
  }
  return undefined;
}, Effect.provide(Path.layer));

const emptyScan = { scopeUnits: [], processes: [] } as const;

/** Boot cleanup uses the scope list that supplied the candidate PIDs. */
export const scanClaudeTaskProcesses = Effect.fn("taskProcesses.scanClaudeTaskProcesses")(
  function* (input: ClaudeTaskProcessSearch) {
    if ((yield* HostProcess.Platform) !== "linux") return emptyScan;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (
      !path.isAbsolute(input.taskRoot) ||
      !(yield* fs.exists("/proc").pipe(Effect.orElseSucceed(() => false)))
    ) {
      return emptyScan;
    }
    const taskRoot = yield* fs
      .realPath(input.taskRoot)
      .pipe(Effect.orElseSucceed(() => path.resolve(input.taskRoot)));
    const found = new Map<number, ClaudeTaskProcess>();
    let scopeUnits: ReadonlyArray<string> = [];
    if (input.slice === undefined) {
      const entries = yield* fs
        .readDirectory("/proc")
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      for (const pid of processIds(entries)) {
        const task = yield* readTaskProcess(pid, taskRoot, undefined);
        if (task !== undefined) found.set(pid, task);
      }
    } else {
      const controlGroup = yield* resolveTaskProcessSlice(input.slice);
      if (controlGroup === undefined) return emptyScan;
      scopeUnits = yield* readAgentScopeUnits(controlGroup);
      for (const unit of scopeUnits) {
        const procs = path.join("/sys/fs/cgroup", controlGroup, unit, "cgroup.procs");
        const matches: ClaudeTaskProcess[] = [];
        for (const pid of yield* readScopeProcessIds(procs)) {
          const task = yield* readTaskProcess(pid, taskRoot, unit);
          if (task !== undefined) matches.push(task);
        }
        if (matches.length === 0) continue;
        // A PID can exit or leave this cgroup while its proc files are being read.
        const current = yield* readScopeProcessIds(procs);
        for (const task of matches) {
          if (current.has(task.pid)) found.set(task.pid, task);
        }
      }
    }
    return { scopeUnits, processes: [...found.values()] };
  },
  Effect.provide(Path.layer),
);

/** A slice can be a cgroup path or, when ProcessRunner is available, a systemd unit name. */
export function findClaudeTaskProcesses(
  input: ClaudeTaskProcessSearch,
): Effect.Effect<ReadonlyArray<ClaudeTaskProcess>, never, FileSystem.FileSystem> {
  return scanClaudeTaskProcesses(input).pipe(Effect.map(({ processes }) => processes));
}

export const stopKeptAgentScope = Effect.fn("taskProcesses.stopKeptAgentScope")(function* (
  unit: string,
) {
  if ((yield* HostProcess.Platform) !== "linux" || !isAgentScopeUnit(unit)) return;
  if ((yield* ProviderProcesses.ProviderProcesses).hasOtherLiveOwner) {
    yield* Effect.logDebug("Skipping kept agent scope cleanup while another server owns this home");
    return;
  }
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  if (Option.isNone(config)) return;
  const runner = yield* ProcessRunner.ProcessRunner;
  const shown = yield* runner
    .run({
      command: "systemctl",
      args: ["--user", "show", unit, "--property=Slice"],
      timeout: "5 seconds",
    })
    .pipe(Effect.option);
  if (
    Option.isNone(shown) ||
    shown.value.code !== 0 ||
    parseSystemdProperties(shown.value.stdout).get("Slice") !==
      ownedAgentSlice(config.value.stateDir)
  )
    return;
  const stopped = yield* runner
    .run({
      command: "systemctl",
      args: ["--user", "stop", "--no-block", unit],
      timeout: "5 seconds",
    })
    .pipe(Effect.option);
  if (Option.isNone(stopped) || stopped.value.code !== 0) {
    yield* Effect.logWarning("Could not stop a kept agent scope", { unit });
  }
});
