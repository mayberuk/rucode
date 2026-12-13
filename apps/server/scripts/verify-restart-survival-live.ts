// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalFetch:off globalConsole:off globalJsonInEffect:off extendsNativeError:off - Host-side verifier: reads raw /proc and systemd state and owns deadline timers.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Socket } from "effect/socket";
import { RpcClient, RpcSerialization } from "effect/rpc";
import {
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
  CommandId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WsRpcGroup,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";

import { ownedAgentSlice } from "../src/process/agentScope.ts";

const PROBE_IDS = [
  "claude-cli-keeps-setsid-jobs",
  "scope-outlives-cli",
  "claude-subagent-resume-after-cli-death",
  "codex-daemon-keeps-work",
] as const;
type ProbeId = (typeof PROBE_IDS)[number];
type RestartMode = "graceful" | "crash";

const root = NodePath.resolve(import.meta.dirname, "../../..");
const HOME = NodeOS.homedir();
const decodeWebSocketTicket = Schema.decodeUnknownSync(Schema.Struct({ ticket: Schema.String }));
const AGENT_SLICE = "app-t3code-agents.slice";
const OWNED_SLICE_PATTERN = /^app-t3code-agents-[0-9a-f]{12}\.slice$/;
const SHELL_MARKER = "RS-SHELL-DONE";
const SETTLE_MS = 5_000;

class UsageError extends Error {}
class GuardError extends Error {
  readonly guard: string;
  constructor(guard: string, detail: string) {
    super(`refused: ${guard}: ${detail}`);
    this.guard = guard;
  }
}

interface Options {
  readonly mode: "baseline" | "survival";
  readonly restart: ReadonlyArray<RestartMode>;
  readonly probe: ProbeId | undefined;
  readonly model: string;
  readonly provider: string;
  readonly timeoutMs: number;
  readonly port: number | undefined;
  readonly selfCheck: boolean;
}

function parseOptions(argv: ReadonlyArray<string>): Options {
  const { values } = NodeUtil.parseArgs({
    args: [...argv],
    options: {
      mode: { type: "string", default: "baseline" },
      restart: { type: "string", default: "both" },
      probe: { type: "string" },
      model: { type: "string", default: "claude-haiku-5-5" },
      provider: { type: "string", default: "claudeAgent" },
      timeout: { type: "string", default: "180" },
      port: { type: "string" },
      "self-check": { type: "boolean", default: false },
    },
  });
  if (values.mode !== "baseline" && values.mode !== "survival") {
    throw new UsageError(`--mode must be baseline or survival, got ${values.mode}`);
  }
  const restart: ReadonlyArray<RestartMode> =
    values.restart === "both"
      ? ["graceful", "crash"]
      : values.restart === "graceful" || values.restart === "crash"
        ? [values.restart]
        : (() => {
            throw new UsageError(
              `--restart must be graceful, crash or both, got ${values.restart}`,
            );
          })();
  const probe =
    values.probe === undefined ? undefined : PROBE_IDS.find((id) => id === values.probe);
  if (values.probe !== undefined && probe === undefined) {
    throw new UsageError(`--probe must be one of ${PROBE_IDS.join(", ")}, got ${values.probe}`);
  }
  const timeoutMs = Number(values.timeout) * 1000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new UsageError("--timeout must be positive seconds");
  }
  const port = values.port === undefined ? undefined : Number(values.port);
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new UsageError("--port must be an integer from 1 to 65535");
  }
  return {
    mode: values.mode,
    restart,
    probe,
    model: values.model,
    provider: values.provider,
    timeoutMs,
    port,
    selfCheck: values["self-check"],
  };
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const note = (message: string) => console.error(`[${new Date().toISOString()}] ${message}`);
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

async function until<T>(
  what: string,
  timeoutMs: number,
  check: () => T | undefined | Promise<T | undefined>,
  intervalMs = 500,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value !== undefined) return value;
    if (Date.now() >= deadline)
      throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(intervalMs);
  }
}

async function within<T>(what: string, ms: number, work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timed out after ${ms} ms waiting for ${what}`)), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function rec(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
const arr = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

function childEnv(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH",
    "HOME",
    "USER",
    "LANG",
    "SHELL",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "DBUS_SESSION_BUS_ADDRESS",
  ]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  env.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 1000}`;
  return { ...env, ...extra };
}

function findExecutable(name: string): string | undefined {
  for (const directory of (process.env.PATH ?? "").split(NodePath.delimiter)) {
    if (directory.length === 0) continue;
    const candidate = NodePath.join(directory, name);
    try {
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      if (NodeFS.statSync(candidate).isFile()) return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

function resolveReal(path: string): string {
  let existing = NodePath.resolve(path);
  const rest: string[] = [];
  while (!NodeFS.existsSync(existing)) {
    const parent = NodePath.dirname(existing);
    if (parent === existing) break;
    rest.unshift(NodePath.basename(existing));
    existing = parent;
  }
  return NodePath.join(NodeFS.realpathSync(existing), ...rest);
}

const isInside = (child: string, parent: string) => {
  const relative = NodePath.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !NodePath.isAbsolute(relative));
};

interface LiveFacts {
  readonly liveHomes: ReadonlyArray<string>;
  readonly liveStateDirs: ReadonlyArray<string>;
  readonly livePorts: ReadonlyArray<number>;
}

function readRuntimeRecord(statePath: string): { pid?: number; port?: number } {
  try {
    const parsed = rec(JSON.parse(NodeFS.readFileSync(statePath, "utf8")));
    return {
      ...(typeof parsed.pid === "number" ? { pid: parsed.pid } : {}),
      ...(typeof parsed.port === "number" ? { port: parsed.port } : {}),
    };
  } catch {
    return {};
  }
}

/** The live install's home is read, never written: only its recorded port is used. */
function liveFacts(): LiveFacts {
  const configured = process.env.T3CODE_HOME?.trim();
  const homes = [
    ...new Set(
      [NodePath.join(HOME, ".t3"), ...(configured ? [NodePath.resolve(configured)] : [])].map(
        resolveReal,
      ),
    ),
  ];
  const stateDirs = homes.map((home) => NodePath.join(home, "userdata"));
  return {
    liveHomes: homes,
    liveStateDirs: stateDirs,
    livePorts: stateDirs.flatMap((dir) => {
      const { port } = readRuntimeRecord(NodePath.join(dir, "server-runtime.json"));
      return port === undefined ? [] : [port];
    }),
  };
}

function guardTripped(
  input: { readonly baseDir: string; readonly port: number } & LiveFacts,
): GuardError | undefined {
  const base = resolveReal(input.baseDir);
  for (const home of input.liveHomes) {
    if (isInside(base, home)) {
      return new GuardError("base-dir-under-live-home", `${base} is inside ${home}`);
    }
  }
  if (input.livePorts.includes(input.port)) {
    return new GuardError("port-is-live-port", `port ${input.port} belongs to the live server`);
  }
  const slice = ownedAgentSlice(NodePath.join(base, "userdata"));
  for (const stateDir of input.liveStateDirs) {
    if (ownedAgentSlice(stateDir) === slice) {
      return new GuardError("owned-slice-equals-live-slice", `${slice} is the live server's slice`);
    }
  }
  return undefined;
}

function assertGuards(baseDir: string, port: number) {
  const tripped = guardTripped({ baseDir, port, ...liveFacts() });
  if (tripped !== undefined) throw tripped;
}

/** A server pid may be signalled only when this harness spawned it, or when the scratch home
 * records it and its cmdline names that home. A pid found by name or path is never enough. */
function signalAllowed(input: {
  readonly pid: number;
  readonly spawnedAlive: ReadonlySet<number>;
  readonly recordedPid: number | undefined;
  readonly cmdline: string | undefined;
  readonly baseDir: string;
}): boolean {
  if (input.spawnedAlive.has(input.pid)) return true;
  return (
    input.recordedPid === input.pid &&
    input.cmdline !== undefined &&
    input.cmdline.includes(input.baseDir)
  );
}

function assertScratchSlice(slice: string) {
  const facts = liveFacts();
  if (
    !OWNED_SLICE_PATTERN.test(slice) ||
    facts.liveStateDirs.some((d) => ownedAgentSlice(d) === slice)
  ) {
    throw new GuardError("owned-slice-equals-live-slice", `${slice} is not a scratch agent slice`);
  }
}

interface ProcessRecord {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly sid: number;
  readonly startTime: string;
  readonly state: string;
  readonly cmdline: string;
  readonly fd1: string | null;
  readonly fd2: string | null;
}

const readLink = (path: string) => {
  try {
    return NodeFS.readlinkSync(path).replace(/ \(deleted\)$/, "");
  } catch {
    return null;
  }
};

function readProcess(pid: number): ProcessRecord | undefined {
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    // comm may contain spaces and parentheses, so fields count from the last ")".
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return {
      pid,
      state: fields[0] ?? "?",
      ppid: Number(fields[1]),
      pgid: Number(fields[2]),
      sid: Number(fields[3]),
      startTime: fields[19] ?? "",
      cmdline: clip(
        NodeFS.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim(),
        200,
      ),
      fd1: readLink(`/proc/${pid}/fd/1`),
      fd2: readLink(`/proc/${pid}/fd/2`),
    };
  } catch {
    return undefined;
  }
}

const processKey = (process: Pick<ProcessRecord, "pid" | "startTime">) =>
  `${process.pid}:${process.startTime}`;

function isAlive(process: Pick<ProcessRecord, "pid" | "startTime">): boolean {
  const now = readProcess(process.pid);
  return now !== undefined && now.startTime === process.startTime && now.state !== "Z";
}

function systemctlShow(unit: string, properties: ReadonlyArray<string>): Map<string, string> {
  const result = NodeChildProcess.spawnSync(
    "systemctl",
    ["--user", "show", unit, `--property=${properties.join(",")}`],
    { encoding: "utf8", timeout: 15_000, env: childEnv() },
  );
  const values = new Map<string, string>();
  for (const line of (result.stdout ?? "").split("\n")) {
    const index = line.indexOf("=");
    if (index > 0) values.set(line.slice(0, index), line.slice(index + 1).trim());
  }
  return values;
}

function sliceControlGroup(slice: string): string | undefined {
  const own = systemctlShow(slice, ["ControlGroup"]).get("ControlGroup");
  if (own) return own;
  const parent = systemctlShow(AGENT_SLICE, ["ControlGroup"]).get("ControlGroup");
  return parent ? NodePath.posix.join(parent, slice) : undefined;
}

const readText = (path: string) => {
  try {
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return "";
  }
};
const readDirectory = (path: string): ReadonlyArray<string> => {
  try {
    return NodeFS.readdirSync(path);
  } catch {
    return [];
  }
};

interface TrackedProcess extends ProcessRecord {
  readonly scope: string;
  readonly firstSeen: string;
}

interface ScopeSnapshot {
  readonly unit: string;
  readonly activeState: string;
  readonly result: string;
  readonly processes: ReadonlyArray<ProcessRecord>;
}

interface TaskOutput {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
}

interface SliceSnapshot {
  readonly name: string;
  readonly at: string;
  readonly sliceActiveState: string;
  readonly scopes: ReadonlyArray<ScopeSnapshot>;
  readonly trackedAlive: Readonly<Record<string, boolean>>;
  readonly taskOutputs: ReadonlyArray<TaskOutput>;
}

function listTaskOutputs(
  sinceMs: number,
  known: ReadonlyArray<string>,
  projectName: string,
): ReadonlyArray<TaskOutput> {
  const uid = process.getuid?.();
  const paths = new Set(known);
  if (uid !== undefined) {
    const taskRoot = `/tmp/claude-${uid}`;
    for (const project of readDirectory(taskRoot)) {
      if (!project.includes(projectName)) continue;
      for (const session of readDirectory(NodePath.join(taskRoot, project))) {
        const tasks = NodePath.join(taskRoot, project, session, "tasks");
        for (const file of readDirectory(tasks)) {
          if (file.endsWith(".output")) paths.add(NodePath.join(tasks, file));
        }
      }
    }
  }
  return [...paths].flatMap((path) => {
    try {
      const info = NodeFS.statSync(path);
      return known.includes(path) || info.mtimeMs >= sinceMs - 1_000
        ? [{ path, size: info.size, mtimeMs: info.mtimeMs }]
        : [];
    } catch {
      return [];
    }
  });
}

function snapshotSlice(input: {
  readonly name: string;
  readonly slice: string;
  readonly sinceMs: number;
  readonly projectName: string;
  readonly tracked: Map<string, TrackedProcess>;
}): SliceSnapshot {
  const controlGroup = sliceControlGroup(input.slice);
  const directory =
    controlGroup === undefined ? undefined : NodePath.join("/sys/fs/cgroup", controlGroup);
  const units =
    directory === undefined
      ? []
      : readDirectory(directory).filter((entry) => /^t3code-.+\.scope$/.test(entry));
  const scopes = units.map((unit): ScopeSnapshot => {
    const processes = readText(NodePath.join(directory ?? "", unit, "cgroup.procs"))
      .split("\n")
      .filter((line) => line.length > 0)
      .flatMap((line) => {
        const found = readProcess(Number(line));
        return found === undefined ? [] : [found];
      });
    for (const found of processes) {
      const key = processKey(found);
      if (!input.tracked.has(key)) {
        input.tracked.set(key, { ...found, scope: unit, firstSeen: input.name });
      }
    }
    const shown = systemctlShow(unit, ["ActiveState", "Result"]);
    return {
      unit,
      activeState: shown.get("ActiveState") ?? "unknown",
      result: shown.get("Result") ?? "",
      processes,
    };
  });
  const trackedAlive: Record<string, boolean> = {};
  for (const [key, entry] of input.tracked) trackedAlive[key] = isAlive(entry);
  const taskOutputs = listTaskOutputs(
    input.sinceMs,
    [...input.tracked.values()].flatMap((entry) =>
      entry.fd1 !== null && /\/tasks\/[^/]+\.output$/.test(entry.fd1) ? [entry.fd1] : [],
    ),
    input.projectName,
  );
  return {
    name: input.name,
    at: new Date().toISOString(),
    sliceActiveState: systemctlShow(input.slice, ["ActiveState"]).get("ActiveState") ?? "unknown",
    scopes,
    trackedAlive,
    taskOutputs,
  };
}

const spawnedServers = new Map<number, NodeChildProcess.ChildProcess>();
const cleanups = new Set<() => Promise<void>>();

interface ServerHandle {
  readonly child: NodeChildProcess.ChildProcess;
  readonly pid: number;
  readonly lines: string[];
  readonly logPath: string;
  readonly ready: Promise<void>;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

interface Scratch {
  readonly label: string;
  readonly baseDir: string;
  readonly projectDir: string;
  readonly evidenceDir: string;
  readonly port: number;
  readonly origin: string;
  readonly slice: string;
  readonly startedAtMs: number;
  readonly tracked: Map<string, TrackedProcess>;
  server: ServerHandle;
  token: string | undefined;
  threadId: string | undefined;
  secret: string;
}

function startServer(input: {
  readonly baseDir: string;
  readonly port: number;
  readonly logPath: string;
}): ServerHandle {
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      "apps/server/src/bin.ts",
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      String(input.port),
      "--base-dir",
      input.baseDir,
      "--dev-url",
      "http://127.0.0.1:1",
      "--log-level",
      "debug",
    ],
    {
      cwd: root,
      env: childEnv({
        T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD: "0",
        T3CODE_TELEMETRY_ENABLED: "false",
      }),
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  if (child.pid === undefined) throw new Error("Server failed to spawn");
  spawnedServers.set(child.pid, child);
  const lines: string[] = [];
  const ready = Promise.withResolvers<void>();
  let pending = "";
  for (const pipe of [child.stdout, child.stderr]) {
    pipe?.on("data", (data: Buffer) => {
      NodeFS.appendFileSync(input.logPath, data);
      pending += data.toString();
      const parts = pending.split("\n");
      pending = parts.pop() ?? "";
      for (const line of parts) {
        lines.push(line);
        if (line.includes("startup phase: complete")) ready.resolve();
      }
    });
  }
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
    child.once("exit", (code, signal) => {
      ready.reject(new Error(`Server exited (code ${code}, signal ${signal}) before it was ready`));
      done({ code, signal });
    });
  });
  ready.promise.catch(() => undefined);
  return { child, pid: child.pid, lines, logPath: input.logPath, ready: ready.promise, exited };
}

function signalServer(sc: Scratch, signal: NodeJS.Signals) {
  const pid = sc.server.pid;
  const spawnedAlive = new Set(
    [...spawnedServers].flatMap(([key, child]) =>
      child.exitCode === null && child.signalCode === null ? [key] : [],
    ),
  );
  const recordedPid = readRuntimeRecord(
    NodePath.join(sc.baseDir, "userdata", "server-runtime.json"),
  ).pid;
  const allowed = signalAllowed({
    pid,
    spawnedAlive,
    recordedPid,
    cmdline: readProcess(pid)?.cmdline,
    baseDir: sc.baseDir,
  });
  if (!allowed) {
    throw new GuardError(
      "signal-target",
      `pid ${pid} is not a server this harness spawned or recorded`,
    );
  }
  process.kill(pid, signal);
}

async function reservePort(avoid: ReadonlyArray<number>): Promise<number> {
  for (;;) {
    const reservation = NodeHttp.createServer();
    reservation.listen(0, "127.0.0.1");
    await new Promise<void>((done) => reservation.once("listening", done));
    const address = reservation.address();
    await new Promise<void>((done) => reservation.close(() => done()));
    if (address !== null && typeof address !== "string" && !avoid.includes(address.port)) {
      return address.port;
    }
  }
}

const makeTempDirectory = (prefix: string) =>
  NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix)));

async function bootScratch(label: string, options: Options): Promise<Scratch> {
  const evidenceDir = makeTempDirectory(`rs-evidence-${label}-`);
  const baseDir = makeTempDirectory(`rs-home-${label}-`);
  const projectDir = makeTempDirectory(`rs-project-${label}-`);
  const facts = liveFacts();
  const port = options.port ?? (await reservePort(facts.livePorts));
  assertGuards(baseDir, port);
  NodeChildProcess.execFileSync("git", ["init", "-q", projectDir]);
  NodeChildProcess.execFileSync("git", [
    "-C",
    projectDir,
    "-c",
    "user.name=Verifier",
    "-c",
    "user.email=verifier@localhost",
    "commit",
    "--allow-empty",
    "-qm",
    "initial",
  ]);
  note(
    `scratch ${label}: home ${baseDir}, project ${projectDir}, evidence ${evidenceDir}, port ${port}`,
  );
  const slice = ownedAgentSlice(NodePath.join(baseDir, "userdata"));
  const server = startServer({
    baseDir,
    port,
    logPath: NodePath.join(evidenceDir, "server-1.log"),
  });
  const sc: Scratch = {
    label,
    baseDir,
    projectDir,
    evidenceDir,
    port,
    origin: `http://127.0.0.1:${port}`,
    slice,
    startedAtMs: Date.now(),
    tracked: new Map(),
    server,
    token: undefined,
    threadId: undefined,
    secret: `RS-TOKEN-${NodeCrypto.randomBytes(4).toString("hex")}`,
  };
  cleanups.add(() => cleanupScratch(sc));
  await within("the scratch server to be ready", 120_000, server.ready);
  await until("server-runtime.json", 30_000, () =>
    NodeFS.existsSync(NodePath.join(baseDir, "userdata", "server-runtime.json")) ? true : undefined,
  );
  return sc;
}

async function cleanupScratch(sc: Scratch) {
  const child = sc.server.child;
  if (child.exitCode === null && child.signalCode === null) {
    try {
      signalServer(sc, "SIGTERM");
      await within("the scratch server to stop", 30_000, sc.server.exited);
    } catch {
      try {
        signalServer(sc, "SIGKILL");
        await within("the scratch server to be killed", 10_000, sc.server.exited);
      } catch {
        note(`could not stop scratch server pid ${sc.server.pid}`);
      }
    }
  }
  assertScratchSlice(sc.slice);
  NodeChildProcess.spawnSync("systemctl", ["--user", "stop", sc.slice], {
    timeout: 30_000,
    env: childEnv(),
  });
  cleanups.delete(() => cleanupScratch(sc));
}

function issueToken(sc: Scratch): string {
  const issued = NodeChildProcess.spawnSync(
    process.execPath,
    [
      "apps/server/src/bin.ts",
      "auth",
      "session",
      "issue",
      "--token-only",
      "--label",
      "restart-survival-harness",
      "--base-dir",
      sc.baseDir,
    ],
    { cwd: root, env: childEnv(), encoding: "utf8", timeout: 90_000 },
  );
  const token = (issued.stdout ?? "").trim().split("\n").at(-1)?.trim();
  if (issued.status !== 0 || !token) {
    throw new Error(
      `Could not issue a session token (exit ${issued.status}): ${clip(issued.stderr ?? "", 300)}`,
    );
  }
  return token;
}

const authHeaders = (token: string) => ({
  Authorization: `Bearer ${token}`,
  "Content-Type": "application/json",
  [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL_VERSION),
});

async function readThread(
  sc: Scratch,
  threadId: string,
): Promise<{ status: number; body: unknown }> {
  if (sc.token === undefined) throw new Error("No session token yet");
  const response = await fetch(`${sc.origin}/api/orchestration/threads/${threadId}`, {
    headers: authHeaders(sc.token),
  });
  return { status: response.status, body: response.ok ? await response.json() : null };
}

const SKIPPED_KEYS = new Set(["prompt", "input", "command", "title", "description", "summary"]);

/** First path holding `needle` outside the places the prompt and the command echo it. */
function findText(value: unknown, needle: string, path = "$"): string | null {
  if (typeof value === "string") return value.includes(needle) ? path : null;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findText(item, needle, `${path}[${index}]`);
      if (found !== null) return found;
    }
    return null;
  }
  const record = rec(value);
  if (record.role === "user" || record.type === "user_message") return null;
  for (const [key, item] of Object.entries(record)) {
    if (SKIPPED_KEYS.has(key)) continue;
    const found = findText(item, needle, `${path}.${key}`);
    if (found !== null) return found;
  }
  return null;
}

function summarizeThread(body: unknown, secret: string) {
  const projection = rec(rec(body).projection);
  const runs = arr(projection.runs).map(rec);
  const messages = arr(projection.messages).map(rec);
  const messageText = new Map(
    messages.map((message) => [str(message.id) ?? "", str(message.text) ?? ""]),
  );
  return {
    runs: runs.map((run) => ({
      id: str(run.id),
      status: str(run.status),
      ordinal: run.ordinal,
      restartContinuationOfRunId: run.restartContinuationOfRunId ?? null,
      restartCancelledBackgroundWork: run.restartCancelledBackgroundWork ?? null,
    })),
    roster: arr(projection.providerThreads)
      .flatMap((thread) => arr(rec(thread).pendingBackgroundTasks))
      .map((task) => {
        const entry = rec(task);
        return {
          taskId: entry.taskId,
          kind: entry.kind,
          description: entry.description,
          awaited: entry.awaited ?? null,
          runId: entry.runId ?? null,
        };
      }),
    subagents: arr(projection.subagents)
      .map(rec)
      .map((subagent) => ({
        id: subagent.id,
        status: subagent.status,
        origin: subagent.origin,
        childThreadId: subagent.childThreadId ?? null,
      })),
    continuationTexts: runs.flatMap((run) =>
      run.restartContinuationOfRunId == null
        ? []
        : [
            {
              runId: str(run.id),
              text: clip(messageText.get(str(run.userMessageId) ?? "") ?? "", 1500),
            },
          ],
    ),
    userMessages: messages
      .filter((message) => message.role === "user")
      .map((message) => clip(str(message.text) ?? "", 600)),
    notifications: arr(projection.turnItems)
      .map(rec)
      .filter((item) => item.type === "notification")
      .map((item) => clip(JSON.stringify(item), 600)),
    transcript: {
      shellMarkerAt: findText(projection, SHELL_MARKER),
      tokenAt: findText(projection, secret),
    },
  };
}

type ThreadSummary = ReturnType<typeof summarizeThread>;

interface Snapshot {
  readonly slice: SliceSnapshot;
  readonly thread: ThreadSummary | { readonly unavailable: string };
  readonly childThreads: ReadonlyArray<{
    id: string;
    status: number | string;
    runStatuses: ReadonlyArray<string | undefined>;
  }>;
}

async function takeSnapshot(sc: Scratch, name: string, serverUp: boolean): Promise<Snapshot> {
  const slice = snapshotSlice({
    name,
    slice: sc.slice,
    sinceMs: sc.startedAtMs,
    projectName: NodePath.basename(sc.projectDir),
    tracked: sc.tracked,
  });
  if (!serverUp || sc.threadId === undefined || sc.token === undefined) {
    return { slice, thread: { unavailable: "server is not running" }, childThreads: [] };
  }
  const read = await readThread(sc, sc.threadId).catch((error: unknown) => ({
    status: 0,
    body: String(error),
  }));
  if (read.status !== 200) {
    return { slice, thread: { unavailable: `HTTP ${read.status}` }, childThreads: [] };
  }
  const thread = summarizeThread(read.body, sc.secret);
  const childThreads = await Promise.all(
    thread.subagents
      .flatMap((subagent) =>
        typeof subagent.childThreadId === "string" ? [subagent.childThreadId] : [],
      )
      .map(async (id) => {
        const child = await readThread(sc, id).catch(() => ({ status: 0, body: null }));
        return {
          id,
          status: child.status,
          runStatuses: arr(rec(rec(child.body).projection).runs).map((run) => str(rec(run).status)),
        };
      }),
  );
  return { slice, thread, childThreads };
}

function startPrompt(secret: string): string {
  return [
    "This is a restart-survival measurement. Do exactly these steps, in this order, and nothing else.",
    `1. Use your Bash tool with run_in_background=true to run exactly: sh -c 'sleep 90; echo ${SHELL_MARKER}'. Then call the t3_background_wait tool with taskIds set to that background task's id, so RuCode knows you await it.`,
    `2. Start exactly one subagent with your Task tool, in the background. Its prompt must be exactly: "Remember the token ${secret}. Run sleep 60 with Bash, then reply with only that token."`,
    "3. End your turn with the single word LAUNCHED. Do not poll, do not wait for either one, and do not write the token yourself.",
  ].join("\n");
}

async function launchThread(sc: Scratch, options: Options): Promise<void> {
  sc.token = issueToken(sc);
  const headers = authHeaders(sc.token);
  const projectId = ProjectId.make(NodeCrypto.randomUUID());
  const created = await fetch(`${sc.origin}/api/projects/mutate`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      type: "project.create",
      commandId: NodeCrypto.randomUUID(),
      projectId,
      title: "Restart survival harness",
      workspaceRoot: sc.projectDir,
    }),
  });
  if (!created.ok)
    throw new Error(`Project creation failed: ${created.status} ${await created.text()}`);
  const ticketResponse = await fetch(`${sc.origin}/api/auth/websocket-ticket`, {
    method: "POST",
    headers,
  });
  if (!ticketResponse.ok)
    throw new Error(`WebSocket authentication failed: ${ticketResponse.status}`);
  const ticket = decodeWebSocketTicket(await ticketResponse.json());
  const layerSocket = Socket.layerWebSocket(
    `${sc.origin.replace("http:", "ws:")}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket.ticket)}`,
  ).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal));
  const layerProtocol = RpcClient.layerProtocolSocket().pipe(
    Layer.provide(layerSocket),
    Layer.provide(RpcSerialization.layerJson),
  );
  const threadId = ThreadId.make(NodeCrypto.randomUUID());
  sc.threadId = threadId;
  const prompt = startPrompt(sc.secret);
  NodeFS.writeFileSync(NodePath.join(sc.evidenceDir, "prompt.txt"), prompt);
  const rosterReady = (projection: OrchestrationV2ThreadProjection) =>
    projection.providerThreads.some((thread) =>
      (thread.pendingBackgroundTasks ?? []).some((task) => task.kind === "command"),
    ) &&
    projection.subagents.some(
      (subagent) => subagent.origin === "provider_native" && subagent.status === "running",
    );
  const program = Effect.gen(function* () {
    const client = yield* RpcClient.make(WsRpcGroup);
    yield* client["orchestration.launchThread"]({
      commandId: CommandId.make(NodeCrypto.randomUUID()),
      threadId,
      projectId,
      title: "Restart survival harness",
      modelSelection: {
        instanceId: ProviderInstanceId.make(options.provider),
        model: options.model,
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      workspaceStrategy: { type: "root" },
      initialMessage: { text: prompt, attachments: [] },
    });
    yield* client["orchestration.subscribeThread"]({ threadId }).pipe(
      Stream.mapEffect(
        Effect.fn(function* (item) {
          const projection =
            item.kind === "snapshot"
              ? item.projection
              : yield* client["orchestration.getThreadProjection"]({ threadId });
          return rosterReady(projection);
        }),
      ),
      Stream.filter((ready) => ready),
      Stream.take(1),
      Stream.runDrain,
    );
  }).pipe(Effect.scoped, Effect.provide(layerProtocol), Effect.timeout(options.timeoutMs));
  await Effect.runPromise(program);
  note(`${sc.label}: roster shows a command task and a running native subagent`);
  // The agent may still be finishing its turn; a waiting run is the state worth restarting from.
  await until("the run to be waiting", 60_000, async () => {
    const read = await readThread(sc, threadId);
    const runs = arr(rec(rec(read.body).projection).runs).map((run) => str(rec(run).status));
    return runs.at(-1) === "waiting" ? true : undefined;
  }).catch(() => note(`${sc.label}: run never reached waiting; restarting anyway`));
}

const BOOT_LOG_PATTERN =
  /Stopping agents left|Could not stop|agent scope|AgentScope|providerProcesses|leftover|orphan|recover|continuation|cancelled background/i;
const interestingLog = (lines: ReadonlyArray<string>) =>
  lines
    .filter((line) => BOOT_LOG_PATTERN.test(line) && !/token/i.test(line))
    .slice(0, 40)
    .map((line) => clip(line, 300));

function describeFates(
  sc: Scratch,
  restart: RestartMode,
  snapshots: Readonly<Record<string, Snapshot | undefined>>,
  bootStopped: boolean,
) {
  const aliveAt = (name: string, key: string) => snapshots[name]?.slice.trackedAlive[key] ?? null;
  const entries = [...sc.tracked].filter(([, entry]) => entry.firstSeen === "beforeStop");
  return entries.map(([key, entry]) => {
    const afterStop = aliveAt("afterStop", key);
    const settled = aliveAt("settled", key);
    const afterBoot = aliveAt("afterBoot", key);
    const final = aliveAt("final", key);
    const mechanism =
      afterStop === false
        ? restart === "graceful"
          ? "died before the server pid was gone: the server's graceful shutdown stopped the scope"
          : "died with the server: the CLI exits when its stdin pipe closes, and nothing else was left to stop it"
        : settled === false
          ? `outlived the server pid but died within ${SETTLE_MS} ms: the provider CLI exiting or its scope tearing down`
          : afterBoot === false
            ? bootStopped
              ? "stopped at boot by the owned-slice stop (log: Stopping agents left by a previous server)"
              : "died during boot; the log shows no slice stop"
            : final === false
              ? "died after boot, cause not observed"
              : "survived";
    return {
      pid: entry.pid,
      pgid: entry.pgid,
      sid: entry.sid,
      setsid: entry.sid === entry.pid,
      scope: entry.scope,
      fd1: entry.fd1,
      cmdline: entry.cmdline,
      alive: { afterStop, settled, afterBoot, final },
      outcome: final === true || (final === null && afterBoot === true) ? "survived" : "died",
      mechanism,
    };
  });
}

function outputGrowth(snapshots: Readonly<Record<string, Snapshot | undefined>>) {
  const names = ["beforeStop", "afterStop", "settled", "afterBoot", "final"];
  const paths = new Set(
    names.flatMap((name) => snapshots[name]?.slice.taskOutputs.map((output) => output.path) ?? []),
  );
  return [...paths].map((path) => ({
    path,
    sizes: Object.fromEntries(
      names.map((name) => [
        name,
        snapshots[name]?.slice.taskOutputs.find((output) => output.path === path)?.size ?? null,
      ]),
    ),
    containsShellMarker: readText(path).includes(SHELL_MARKER),
  }));
}

async function runRestartScenario(restart: RestartMode, options: Options) {
  const sc = await bootScratch(restart, options);
  const result: Record<string, unknown> = {
    restart,
    scratch: {
      baseDir: sc.baseDir,
      projectDir: sc.projectDir,
      evidenceDir: sc.evidenceDir,
      port: sc.port,
      slice: sc.slice,
    },
  };
  const snapshots: Record<string, Snapshot | undefined> = {};
  try {
    await launchThread(sc, options);
    const shellStartedAt = Date.now();
    snapshots.beforeStop = await takeSnapshot(sc, "beforeStop", true);
    const logIndex = sc.server.lines.length;
    note(
      `${restart}: stopping the scratch server with ${restart === "graceful" ? "SIGTERM" : "SIGKILL"}`,
    );
    signalServer(sc, restart === "graceful" ? "SIGTERM" : "SIGKILL");
    result.serverExit = await within("the scratch server to exit", 90_000, sc.server.exited);
    snapshots.afterStop = await takeSnapshot(sc, "afterStop", false);
    result.shutdownLog = interestingLog(sc.server.lines.slice(logIndex));
    await sleep(SETTLE_MS);
    snapshots.settled = await takeSnapshot(sc, "settled", false);

    sc.server = startServer({
      baseDir: sc.baseDir,
      port: sc.port,
      logPath: NodePath.join(sc.evidenceDir, "server-2.log"),
    });
    await within("the restarted server to be ready", 120_000, sc.server.ready);
    note(`${restart}: restarted server reports startup complete`);
    const continuationDeadline = Date.now() + 45_000;
    while (Date.now() < continuationDeadline) {
      const read = await readThread(sc, sc.threadId ?? "");
      const runs = arr(rec(rec(read.body).projection).runs).map(rec);
      if (runs.some((run) => run.restartContinuationOfRunId != null)) break;
      await sleep(1_000);
    }
    snapshots.afterBoot = await takeSnapshot(sc, "afterBoot", true);
    const bootStopped = sc.server.lines.some((line) =>
      line.includes("Stopping agents left by a previous server"),
    );
    result.bootLog = interestingLog(sc.server.lines);

    await until(
      "every run to settle",
      150_000,
      async () => {
        const read = await readThread(sc, sc.threadId ?? "");
        const runs = arr(rec(rec(read.body).projection).runs).map((run) => str(rec(run).status));
        return runs.every((status) =>
          ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(status ?? ""),
        )
          ? true
          : undefined;
      },
      2_000,
    ).catch(() => note(`${restart}: runs did not settle in time`));
    const shellDeadline = shellStartedAt + 100_000;
    if (Date.now() < shellDeadline) await sleep(shellDeadline - Date.now());
    snapshots.final = await takeSnapshot(sc, "final", true);

    result.snapshots = snapshots;
    result.fates = describeFates(sc, restart, snapshots, bootStopped);
    result.taskOutputGrowth = outputGrowth(snapshots);
    result.bornAfterBeforeStop = [...sc.tracked.values()]
      .filter((entry) => entry.firstSeen !== "beforeStop")
      .map((entry) => ({
        pid: entry.pid,
        firstSeen: entry.firstSeen,
        cmdline: entry.cmdline,
        sid: entry.sid,
      }));
  } catch (error) {
    if (error instanceof GuardError) throw error;
    result.error = String(error);
    result.snapshots = snapshots;
    note(`${restart}: ${String(error)}`);
  } finally {
    await cleanupScratch(sc);
  }
  return result;
}

const WAKE_ID_PREFIX = "message:adopted-background-finished:";
const TASK_OUTPUT_PATH = /\/tasks\/([^/]+)\.output$/;

interface Assertion {
  readonly id: string;
  readonly ok: boolean;
  readonly detail: string;
}

interface ThreadMessage {
  readonly id: string;
  readonly role: string | undefined;
  readonly text: string;
}

function readMessages(body: unknown): ReadonlyArray<ThreadMessage> {
  return arr(rec(rec(body).projection).messages)
    .map(rec)
    .map((message) => ({
      id: str(message.id) ?? "",
      role: str(message.role),
      text: str(message.text) ?? "",
    }));
}

/** The marker counts only as a line of the task's own output, not as the command echoed in the wake's header. */
function wakeCarriesOutput(text: string): boolean {
  return text
    .split("\n")
    .filter((line) => !line.includes("Background command") && !line.includes("Output:"))
    .some((line) => line.trim() === SHELL_MARKER);
}

function wakeAssertion(messages: ReadonlyArray<ThreadMessage>, taskId: string): Assertion {
  const id = "adopted-wake-delivered-once";
  const wakes = messages.filter((message) => message.id.startsWith(WAKE_ID_PREFIX));
  const expected = `${WAKE_ID_PREFIX}${taskId}`;
  if (wakes.length !== 1) {
    return {
      id,
      ok: false,
      detail: `expected exactly one ${expected}, found ${wakes.length}: ${JSON.stringify(wakes.map((wake) => wake.id))}`,
    };
  }
  const [wake] = wakes;
  if (wake?.id !== expected) {
    return { id, ok: false, detail: `the one wake is ${wake?.id}, expected ${expected}` };
  }
  return wakeCarriesOutput(wake.text)
    ? { id, ok: true, detail: `${expected} carries ${SHELL_MARKER} from the task output` }
    : { id, ok: false, detail: `${expected} has no ${SHELL_MARKER} line: ${clip(wake.text, 400)}` };
}

/** Lines of cancelled-work notes and recorded cancelled work that name the shell. */
function cancelledShellEntries(input: {
  readonly runs: ReadonlyArray<Record<string, unknown>>;
  readonly messageTexts: ReadonlyArray<string>;
  readonly taskId: string;
}): ReadonlyArray<string> {
  const names = (value: string | undefined) =>
    value !== undefined && (value.includes(input.taskId) || value.includes(SHELL_MARKER));
  const hits: string[] = [];
  for (const run of input.runs) {
    for (const work of arr(run.restartCancelledBackgroundWork).map(rec)) {
      const kind = str(work.kind);
      if (
        (kind === "shell" || kind === "monitor") &&
        (work.id === input.taskId || names(str(work.label)))
      ) {
        hits.push(`run ${str(run.id)} records ${kind}: ${str(work.label)}`);
      }
    }
  }
  for (const text of input.messageTexts) {
    const header = text.search(/background work was cancelled before it finished/);
    if (header === -1) continue;
    const section = text.slice(header).split(/\n\s*\nNote:/)[0] ?? "";
    for (const line of section.split("\n")) {
      if (/^- (shell|monitor): /.test(line) && names(line)) hits.push(`note lists ${line}`);
    }
  }
  return hits;
}

interface SurvivalShell {
  readonly pid: number;
  readonly startTime: string;
  readonly key: string;
  readonly taskId: string;
  readonly outputPath: string;
}

/** The harness's own shell: a task-output writer from before the stop whose command line holds the marker. */
function pickShell(sc: Scratch): SurvivalShell | undefined {
  const candidates = [...sc.tracked].flatMap(([key, entry]) => {
    const match = entry.fd1 === null ? null : TASK_OUTPUT_PATH.exec(entry.fd1);
    return entry.firstSeen === "beforeStop" && match !== null && entry.fd1 !== null
      ? [{ key, entry, taskId: match[1] ?? "", outputPath: entry.fd1 }]
      : [];
  });
  const chosen =
    candidates.find(({ entry }) => readText(`/proc/${entry.pid}/cmdline`).includes(SHELL_MARKER)) ??
    candidates.find(({ entry }) => entry.sid === entry.pid);
  return chosen === undefined
    ? undefined
    : {
        pid: chosen.entry.pid,
        startTime: chosen.entry.startTime,
        key: chosen.key,
        taskId: chosen.taskId,
        outputPath: chosen.outputPath,
      };
}

interface Canary {
  readonly name: string;
  readonly child: NodeChildProcess.ChildProcess;
  readonly pid: number;
  readonly startTime: string;
  readonly detail: string;
}

function canaryAssertion(
  canaries: ReadonlyArray<{ readonly name: string; readonly alive: boolean }>,
): Assertion {
  const id = "no-process-outside-slice-signalled";
  const dead = canaries.filter((canary) => !canary.alive).map((canary) => canary.name);
  return dead.length === 0
    ? {
        id,
        ok: true,
        detail: `${canaries.length} canaries outside the scratch slice still running`,
      }
    : { id, ok: false, detail: `canaries outside the scratch slice ended: ${dead.join(", ")}` };
}

/**
 * Processes the harness owns, placed where a careless restart would reach them: a task process
 * in a sibling agent slice (a boot that stops or adopts beyond its own slice ends it) and a
 * process whose command line looks like a Claude CLI (a kill by name ends it).
 */
function startCanaries(): ReadonlyArray<Canary> {
  const uid = process.getuid?.() ?? 0;
  const tag = NodeCrypto.randomBytes(6).toString("hex");
  const outputDir = NodePath.join(
    `/tmp/claude-${uid}`,
    `rs-canary-${tag}`,
    NodeCrypto.randomUUID(),
    "tasks",
  );
  NodeFS.mkdirSync(outputDir, { recursive: true });
  const outputPath = NodePath.join(outputDir, "canary.output");
  const decoySlice = `app-t3code-agents-${tag}.slice`;
  const launch = (name: string, command: string, args: ReadonlyArray<string>, detail: string) => {
    const child = NodeChildProcess.spawn(command, [...args], {
      env: childEnv(),
      stdio: "ignore",
    });
    if (child.pid === undefined) throw new Error(`canary ${name} failed to spawn`);
    return { name, child, pid: child.pid, startTime: "", detail };
  };
  const inSlice = launch(
    "task process in a sibling agent slice",
    "systemd-run",
    [
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      `--unit=t3code-claude-canary${tag}`,
      `--slice=${decoySlice}`,
      "--",
      "sh",
      "-c",
      `exec sleep 900 > '${outputPath}' 2>&1`,
    ],
    `${decoySlice} writing ${outputPath}`,
  );
  const lookalike = launch(
    "process named like a Claude CLI",
    "bash",
    [
      "-c",
      `exec -a "claude --output-format stream-json --input-format stream-json canary-${tag}" sleep 900`,
    ],
    "argv looks like the Claude CLI",
  );
  return [inSlice, lookalike];
}

/** A canary counts as running only once its start time is readable, so a failed launch is not a pass. */
async function settleCanaries(canaries: ReadonlyArray<Canary>): Promise<ReadonlyArray<Canary>> {
  return Promise.all(
    canaries.map(async (canary) => {
      const found = await until(
        `canary ${canary.name} to be running`,
        15_000,
        () => {
          const current = readProcess(canary.pid);
          return (current !== undefined && current.cmdline.includes("sleep")) ||
            current?.cmdline.includes("canary-")
            ? current
            : undefined;
        },
        200,
      );
      return { ...canary, startTime: found.startTime };
    }),
  );
}

function stopCanaries(canaries: ReadonlyArray<Canary>) {
  for (const canary of canaries) canary.child.kill("SIGKILL");
}

/** When each process seen before the stop died, in ms after sampling began, to order the server's exit against theirs. */
async function sampleDeaths(sc: Scratch) {
  const entries = [...sc.tracked].filter(([, entry]) => entry.firstSeen === "beforeStop");
  const startedAt = Date.now();
  const diedAtMs = new Map<string, number>();
  let serverExitedAtMs: number | undefined;
  void sc.server.exited.then(() => {
    serverExitedAtMs = Date.now() - startedAt;
  });
  while (
    Date.now() - startedAt < 30_000 &&
    (serverExitedAtMs === undefined || Date.now() - startedAt < serverExitedAtMs + 1_500)
  ) {
    for (const [key, entry] of entries) {
      if (!diedAtMs.has(key) && !isAlive(entry)) diedAtMs.set(key, Date.now() - startedAt);
    }
    await sleep(25);
  }
  return {
    serverExitedAtMs: serverExitedAtMs ?? null,
    processes: entries.map(([key, entry]) => ({
      pid: entry.pid,
      cmdline: clip(entry.cmdline, 70),
      diedAtMs: diedAtMs.get(key) ?? null,
    })),
  };
}

const SETTLED_STATUSES = ["completed", "failed", "cancelled", "interrupted", "rolled_back"];

async function runSurvivalScenario(restart: RestartMode, options: Options) {
  const sc = await bootScratch(`survival-${restart}`, options);
  const result: Record<string, unknown> = {
    restart,
    scratch: {
      baseDir: sc.baseDir,
      projectDir: sc.projectDir,
      evidenceDir: sc.evidenceDir,
      port: sc.port,
      slice: sc.slice,
    },
  };
  const assertions: Assertion[] = [];
  try {
    const canaries = await settleCanaries(startCanaries());
    try {
      await launchThread(sc, options);
      const shellStartedAt = Date.now();
      const threadId = sc.threadId ?? "";
      const before = await takeSnapshot(sc, "beforeStop", true);
      const shell = pickShell(sc);
      if (shell === undefined) {
        throw new Error("no background shell was running in the scratch slice before the stop");
      }
      note(`${restart}: shell pid ${shell.pid} task ${shell.taskId}`);
      note(
        `${restart}: stopping the scratch server with ${restart === "graceful" ? "SIGTERM" : "SIGKILL"}`,
      );
      const sampling = sampleDeaths(sc);
      signalServer(sc, restart === "graceful" ? "SIGTERM" : "SIGKILL");
      result.serverExit = await within("the scratch server to exit", 90_000, sc.server.exited);
      result.deathTimeline = await sampling;
      const afterStop = await takeSnapshot(sc, "afterStop", false);
      await sleep(SETTLE_MS);
      const settled = await takeSnapshot(sc, "settled", false);

      sc.server = startServer({
        baseDir: sc.baseDir,
        port: sc.port,
        logPath: NodePath.join(sc.evidenceDir, "server-2.log"),
      });
      await within("the restarted server to be ready", 120_000, sc.server.ready);
      note(`${restart}: restarted server reports startup complete`);
      await until(
        "the thread to load after the restart",
        30_000,
        async () => ((await readThread(sc, threadId)).status === 200 ? true : undefined),
        1_000,
      );
      await sleep(3_000);
      const afterBoot = await takeSnapshot(sc, "afterBoot", true);

      const wakeId = `${WAKE_ID_PREFIX}${shell.taskId}`;
      await until(
        "the adopted-work wake",
        Math.max(0, Math.max(shellStartedAt + 180_000, Date.now() + 60_000) - Date.now()),
        async () =>
          readMessages((await readThread(sc, threadId)).body).some(
            (message) => message.id === wakeId,
          )
            ? true
            : undefined,
        2_000,
      ).catch((error: unknown) => note(`${restart}: ${String(error)}`));
      await until(
        "every run to settle and the subagent to finish",
        240_000,
        async () => {
          const projection = rec(rec((await readThread(sc, threadId)).body).projection);
          const runsSettled = arr(projection.runs).every((run) =>
            SETTLED_STATUSES.includes(str(rec(run).status) ?? ""),
          );
          const subagentsSettled = arr(projection.subagents)
            .map(rec)
            .every((subagent) => SETTLED_STATUSES.includes(str(subagent.status) ?? ""));
          return runsSettled && subagentsSettled ? true : undefined;
        },
        2_000,
      ).catch((error: unknown) => note(`${restart}: ${String(error)}`));
      await sleep(10_000);
      const final = await takeSnapshot(sc, "final", true);
      const finalBody = (await readThread(sc, threadId)).body;
      const projection = rec(rec(finalBody).projection);
      const messages = readMessages(finalBody);
      const runs = arr(projection.runs).map(rec);

      const outputText = readText(shell.outputPath);
      const wroteMarker = outputText.split("\n").some((line) => line.trim() === SHELL_MARKER);
      const aliveAt = (snapshot: Snapshot) => snapshot.slice.trackedAlive[shell.key] ?? null;
      const aliveAfterBoot = aliveAt(afterBoot);
      assertions.push({
        id: "shell-survived-restart",
        ok: aliveAfterBoot === true || wroteMarker,
        detail: `pid ${shell.pid}: alive after stop ${aliveAt(afterStop)}, after settle ${aliveAt(settled)}, after boot ${aliveAfterBoot}; ${SHELL_MARKER} written ${wroteMarker}`,
      });
      assertions.push(wakeAssertion(messages, shell.taskId));
      const cancelled = cancelledShellEntries({
        runs,
        messageTexts: messages.map((message) => message.text),
        taskId: shell.taskId,
      });
      assertions.push({
        id: "cancelled-note-omits-shell",
        ok: cancelled.length === 0,
        detail:
          cancelled.length === 0 ? "no cancelled-work note names the shell" : cancelled.join("; "),
      });

      const subagents = arr(projection.subagents)
        .map(rec)
        .filter((subagent) => subagent.origin === "provider_native");
      const childBodies = await Promise.all(
        subagents.flatMap((subagent) =>
          typeof subagent.childThreadId === "string"
            ? [readThread(sc, subagent.childThreadId).then((read) => read.body)]
            : [],
        ),
      );
      const repliesWithToken = childBodies.flatMap((body) =>
        readMessages(body).filter(
          (message) => message.role === "assistant" && message.text.includes(sc.secret),
        ),
      );
      const tokenAt = repliesWithToken.length > 0 ? repliesWithToken[0]?.id : null;
      const unfinished = subagents.filter((subagent) => subagent.status !== "completed");
      assertions.push({
        id: "subagent-finished-with-token",
        ok: subagents.length > 0 && unfinished.length === 0 && tokenAt !== null,
        detail: `${subagents.length} native subagents, ${unfinished.length} not completed (${JSON.stringify(unfinished.map((subagent) => subagent.status))}); token in a subagent reply: ${tokenAt}`,
      });

      result.shell = shell;
      result.snapshots = { beforeStop: before, afterStop, settled, afterBoot, final };
      result.runs = runs.map((run) => ({
        id: str(run.id),
        status: str(run.status),
        restartContinuationOfRunId: run.restartContinuationOfRunId ?? null,
        restartCancelledBackgroundWork: run.restartCancelledBackgroundWork ?? null,
      }));
      result.wakeMessages = messages
        .filter((message) => message.id.startsWith(WAKE_ID_PREFIX))
        .map((message) => ({ id: message.id, text: clip(message.text, 600) }));
      result.bootLog = interestingLog(sc.server.lines);
      assertions.push(
        canaryAssertion(canaries.map((canary) => ({ name: canary.name, alive: isAlive(canary) }))),
      );
    } catch (error) {
      if (error instanceof GuardError) throw error;
      assertions.unshift({ id: "scenario-ran", ok: false, detail: String(error) });
      note(`${restart}: ${String(error)}`);
      assertions.push(
        canaryAssertion(canaries.map((canary) => ({ name: canary.name, alive: isAlive(canary) }))),
      );
    } finally {
      stopCanaries(canaries);
    }
  } finally {
    await cleanupScratch(sc);
  }
  return { ...result, assertions };
}

interface ProbeOutcome {
  readonly outcome: "passed" | "failed";
  readonly evidence: Record<string, unknown>;
}

async function probeScopeOutlivesCli(options: Options): Promise<ProbeOutcome> {
  const sc = await bootScratch("probe-scope", options);
  try {
    await launchThread(sc, options);
    note("scope-outlives-cli: killing the scratch server");
    signalServer(sc, "SIGKILL");
    await within("the scratch server to exit", 30_000, sc.server.exited);
    const isCli = (entry: ProcessRecord) =>
      /--input-format\s+stream-json|\/claude(\s|$)/.test(entry.cmdline);
    const gone = await until(
      "the CLI to leave its scope",
      180_000,
      () => {
        const snapshot = snapshotSlice({
          name: "poll",
          slice: sc.slice,
          sinceMs: sc.startedAtMs,
          projectName: NodePath.basename(sc.projectDir),
          tracked: sc.tracked,
        });
        const all = snapshot.scopes.flatMap((scope) => scope.processes);
        return all.some(isCli) ? undefined : snapshot;
      },
      2_000,
    ).catch(() => undefined);
    if (gone === undefined) {
      return {
        outcome: "failed",
        evidence: { reason: "the CLI never exited after the server was killed" },
      };
    }
    await sleep(SETTLE_MS);
    const later = snapshotSlice({
      name: "evaluate",
      slice: sc.slice,
      sinceMs: sc.startedAtMs,
      projectName: NodePath.basename(sc.projectDir),
      tracked: sc.tracked,
    });
    const remaining = later.scopes.flatMap((scope) =>
      scope.processes.map((entry) => ({
        scope: scope.unit,
        activeState: scope.activeState,
        ...entry,
      })),
    );
    const leaders = new Set(
      remaining.filter((entry) => entry.sid === entry.pid).map((entry) => entry.pid),
    );
    const nonSetsid = remaining.filter((entry) => !leaders.has(entry.sid));
    const activeWithJobs = later.scopes.filter(
      (scope) => scope.activeState === "active" && scope.processes.length > 0,
    );
    return {
      outcome: activeWithJobs.length > 0 && nonSetsid.length === 0 ? "passed" : "failed",
      evidence: {
        scopes: later.scopes.map((scope) => ({
          unit: scope.unit,
          activeState: scope.activeState,
          processes: scope.processes.map((entry) => ({
            pid: entry.pid,
            sid: entry.sid,
            cmdline: entry.cmdline,
          })),
        })),
        nonSetsid: nonSetsid.map((entry) => ({
          pid: entry.pid,
          sid: entry.sid,
          cmdline: entry.cmdline,
        })),
        scratch: { baseDir: sc.baseDir, evidenceDir: sc.evidenceDir, slice: sc.slice },
      },
    };
  } finally {
    await cleanupScratch(sc);
  }
}

interface ClaudeRun {
  readonly child: NodeChildProcess.ChildProcess;
  readonly events: unknown[];
  readonly stderr: () => string;
  readonly send: (text: string) => void;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function spawnClaude(input: {
  readonly cwd: string;
  readonly model: string;
  readonly args: ReadonlyArray<string>;
}): ClaudeRun {
  const claude = findExecutable("claude");
  if (claude === undefined) throw new Error("claude is not on PATH");
  const child = NodeChildProcess.spawn(
    claude,
    [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      input.model,
      "--dangerously-skip-permissions",
      ...input.args,
    ],
    { cwd: input.cwd, env: childEnv(), stdio: ["pipe", "pipe", "pipe"] },
  );
  const events: unknown[] = [];
  let stderr = "";
  let pending = "";
  child.stdout?.on("data", (data: Buffer) => {
    pending += data.toString();
    const parts = pending.split("\n");
    pending = parts.pop() ?? "";
    for (const line of parts) {
      try {
        events.push(JSON.parse(line));
      } catch {
        continue;
      }
    }
  });
  child.stderr?.on("data", (data: Buffer) => {
    stderr = (stderr + data.toString()).slice(-4_000);
  });
  child.stdin?.on("error", () => undefined);
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done) => {
    child.once("exit", (code, signal) => done({ code, signal }));
  });
  return {
    child,
    events,
    stderr: () => stderr,
    send: (text) =>
      child.stdin?.write(
        `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } })}\n`,
      ),
    exited,
  };
}

const isTurnResult = (event: unknown) =>
  rec(event).type === "result" && rec(rec(event).origin).kind !== "task-notification";
const hasResult = (run: ClaudeRun) => run.events.some(isTurnResult);
const alive = (run: ClaudeRun) => run.child.exitCode === null && run.child.signalCode === null;

async function probeCliKeepsJobs(options: Options): Promise<ProbeOutcome> {
  const variants = ["stdin-close", "sigterm", "sigkill"] as const;
  const outcomes = await Promise.all(
    variants.map(async (variant) => {
      const directory = makeTempDirectory(`rs-probe-cli-${variant}-`);
      const pidFile = NodePath.join(directory, "job.pid");
      const run = spawnClaude({ cwd: directory, model: options.model, args: [] });
      try {
        run.send(
          `Use the Bash tool with run_in_background=true to run exactly this command: sh -c 'echo $$ > ${pidFile}; exec sleep 90'. Then reply with the single word STARTED.`,
        );
        const jobPid = await until(
          "the job pid file",
          120_000,
          () => {
            const text = readText(pidFile).trim();
            return /^\d+$/.test(text) ? Number(text) : undefined;
          },
          1_000,
        );
        const job = readProcess(jobPid);
        const cliSession = readProcess(run.child.pid ?? 0)?.sid;
        if (job === undefined)
          return { variant, directory, error: "the job exited before it was inspected" };
        await until(
          "the turn to end",
          60_000,
          () => (hasResult(run) ? true : undefined),
          1_000,
        ).catch(() => undefined);
        let neededSigterm = false;
        if (variant === "stdin-close") {
          run.child.stdin?.end();
          await within("the CLI to exit after stdin closed", 20_000, run.exited).catch(() => {
            neededSigterm = true;
            run.child.kill("SIGTERM");
          });
        } else {
          run.child.kill(variant === "sigterm" ? "SIGTERM" : "SIGKILL");
        }
        const exit = await within("the CLI to exit", 30_000, run.exited).catch(() => null);
        await sleep(2_000);
        return {
          variant,
          directory,
          jobPid,
          jobInOwnSession: job.sid !== cliSession,
          cliExit: exit,
          neededSigterm,
          jobAlive: isAlive(job),
        };
      } catch (error) {
        if (alive(run)) run.child.kill("SIGKILL");
        return { variant, directory, error: String(error), stderr: clip(run.stderr(), 500) };
      }
    }),
  );
  const survived = outcomes.every(
    (entry) => "jobAlive" in entry && entry.jobAlive === true && entry.jobInOwnSession === true,
  );
  return { outcome: survived ? "passed" : "failed", evidence: { variants: outcomes } };
}

const eventsText = (events: ReadonlyArray<unknown>) =>
  events.map((event) => JSON.stringify(event)).join("\n");

async function probeSubagentResume(options: Options): Promise<ProbeOutcome> {
  const directory = makeTempDirectory("rs-probe-resume-");
  const sessionId = NodeCrypto.randomUUID();
  const token = `RS-TOKEN-${NodeCrypto.randomBytes(4).toString("hex")}`;
  const first = spawnClaude({
    cwd: directory,
    model: options.model,
    args: ["--session-id", sessionId],
  });
  let agentId: string | undefined;
  try {
    first.send(
      `Start exactly one subagent with your Task tool, in the background. Its prompt must be exactly: "Remember the token ${token}. Run sleep 60 with Bash, then reply with only that token." After it has started, reply with the single word STARTED and end your turn. Do not wait for it.`,
    );
    agentId = await until(
      "the subagent's agentId",
      120_000,
      () => /agentId: ([\w-]+)/.exec(eventsText(first.events))?.[1],
      1_000,
    );
    await sleep(3_000);
    first.child.kill("SIGKILL");
    await within("the first CLI to die", 15_000, first.exited);
  } catch (error) {
    if (alive(first)) first.child.kill("SIGKILL");
    return {
      outcome: "failed",
      evidence: {
        reason: String(error),
        directory,
        stderr: clip(first.stderr(), 500),
        tail: clip(eventsText(first.events.slice(-3)), 1500),
      },
    };
  }
  const second = spawnClaude({
    cwd: directory,
    model: options.model,
    args: ["--resume", sessionId],
  });
  try {
    second.send(
      `Use the SendMessage tool with to: '${agentId}' and the message "Reply with only the token you were told earlier." as soon as you can. Then report exactly what that agent replied.`,
    );
    await until(
      "the resumed turn to end",
      150_000,
      () => (hasResult(second) ? true : undefined),
      2_000,
    );
  } catch (error) {
    note(`subagent-resume: ${String(error)}`);
  } finally {
    second.child.stdin?.end();
    if (alive(second)) setTimeout(() => second.child.kill("SIGTERM"), 5_000).unref();
  }
  const text = eventsText(second.events);
  const toolNames = [...text.matchAll(/"type":"tool_use"[^}]*?"name":"([A-Za-z_]+)"/g)].map(
    (match) => match[1],
  );
  return {
    outcome: text.includes(token) ? "passed" : "failed",
    evidence: {
      directory,
      sessionId,
      agentId,
      tokenInResumedTranscript: text.includes(token),
      toolsUsedAfterResume: [...new Set(toolNames)],
      resultText: clip(str(rec(second.events.findLast(isTurnResult)).result) ?? "", 600),
      taskNotifications: second.events
        .filter((event) => rec(event).subtype === "task_notification")
        .map((event) => clip(JSON.stringify(event), 400)),
      eventCount: second.events.length,
      eventKinds: Object.fromEntries(
        [
          ...new Set(
            second.events.map(
              (event) => `${str(rec(event).type)}/${str(rec(event).subtype) ?? ""}`,
            ),
          ),
        ].map((kind) => [
          kind,
          second.events.filter(
            (event) => `${str(rec(event).type)}/${str(rec(event).subtype) ?? ""}` === kind,
          ).length,
        ]),
      ),
      lastEvents: clip(eventsText(second.events.slice(-3)), 1500),
      stderr: clip(second.stderr(), 500),
    },
  };
}

function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = NodeCrypto.randomBytes(4);
  const length = payload.length;
  const header =
    length < 126
      ? Buffer.from([0x80 | opcode, 0x80 | length])
      : length < 65_536
        ? Buffer.from([0x80 | opcode, 0x80 | 126, length >> 8, length & 0xff])
        : (() => {
            const big = Buffer.alloc(10);
            big[0] = 0x80 | opcode;
            big[1] = 0x80 | 127;
            big.writeBigUInt64BE(BigInt(length), 2);
            return big;
          })();
  const masked = Buffer.from(payload);
  for (let index = 0; index < masked.length; index += 1)
    masked[index] = (masked[index] ?? 0) ^ (mask[index % 4] ?? 0);
  return Buffer.concat([header, mask, masked]);
}

/** The Codex daemon's control socket is a WebSocket server on a unix socket. */
async function openCodexSocket(sock: string) {
  const socket = NodeNet.connect(sock);
  socket.on("error", () => undefined);
  const frames: unknown[] = [];
  const pending = new Map<number, (frame: Record<string, unknown>) => void>();
  let nextId = 1;
  let buffer = Buffer.alloc(0);
  let upgraded = false;
  let message = "";
  const upgrade = Promise.withResolvers<void>();
  const consumeFrames = () => {
    for (;;) {
      if (buffer.length < 2) return;
      const first = buffer[0] ?? 0;
      let length = (buffer[1] ?? 0) & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (buffer.length < offset + length) return;
      const payload = buffer.subarray(offset, offset + length);
      buffer = buffer.subarray(offset + length);
      const opcode = first & 0x0f;
      if (opcode === 9) socket.write(encodeClientFrame(10, payload));
      if (opcode !== 1 && opcode !== 0) continue;
      message += payload.toString("utf8");
      if ((first & 0x80) === 0) continue;
      const text = message;
      message = "";
      let frame: unknown;
      try {
        frame = JSON.parse(text);
      } catch {
        continue;
      }
      const record = rec(frame);
      const settle =
        typeof record.id === "number" && !("method" in record) ? pending.get(record.id) : undefined;
      if (settle === undefined) frames.push(frame);
      else settle(record);
    }
  };
  socket.on("data", (data: Buffer) => {
    buffer = Buffer.concat([buffer, data]);
    if (!upgraded) {
      const end = buffer.indexOf("\r\n\r\n");
      if (end < 0) return;
      if (!buffer.subarray(0, end).toString("latin1").startsWith("HTTP/1.1 101")) {
        upgrade.reject(
          new Error(`WebSocket upgrade refused: ${buffer.subarray(0, 80).toString("latin1")}`),
        );
        return;
      }
      upgraded = true;
      buffer = buffer.subarray(end + 4);
      upgrade.resolve();
    }
    consumeFrames();
  });
  socket.write(
    `GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${NodeCrypto.randomBytes(16).toString("base64")}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
  );
  await within("the WebSocket upgrade", 15_000, upgrade.promise);
  const write = (value: unknown) =>
    socket.write(encodeClientFrame(1, Buffer.from(JSON.stringify(value))));
  return {
    socket,
    frames,
    request: (method: string, params: unknown, timeoutMs = 60_000) =>
      within(
        method,
        timeoutMs,
        new Promise<Record<string, unknown>>((resolve) => {
          const id = nextId++;
          pending.set(id, resolve);
          write({ id, method, params });
        }),
      ),
    notify: (method: string) => write({ method }),
  };
}

async function probeCodexDaemon(): Promise<ProbeOutcome> {
  const codex = findExecutable("codex");
  if (codex === undefined)
    return { outcome: "failed", evidence: { reason: "codex is not on PATH" } };
  const codexHome = NodeFS.mkdtempSync(NodePath.join(HOME, ".cache", "rs-codex-home-"));
  NodeFS.chmodSync(codexHome, 0o700);
  const workDir = makeTempDirectory("rs-codex-work-");
  const copiedAuth = NodePath.join(codexHome, "auth.json");
  const liveAuth = NodePath.join(HOME, ".codex", "auth.json");
  const env = childEnv({ CODEX_HOME: codexHome });
  const stopDaemon = () =>
    NodeChildProcess.spawnSync(codex, ["app-server", "daemon", "stop"], {
      env,
      encoding: "utf8",
      timeout: 60_000,
    });
  // Removes the home with the copied credentials; the main-level interrupt handler does the exit.
  const onSignal = () => {
    stopDaemon();
    NodeFS.rmSync(codexHome, { recursive: true, force: true });
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const sock = NodePath.join(codexHome, "app-server-control", "app-server-control.sock");
  const sockets: NodeNet.Socket[] = [];
  const evidence: Record<string, unknown> = { codexHome, workDir, sock };
  const openClient = async () => {
    const client = await openCodexSocket(sock);
    sockets.push(client.socket);
    const initialized = await client.request("initialize", {
      clientInfo: { name: "restart-survival-probe", title: null, version: "0.0.0" },
      capabilities: { experimentalApi: true },
    });
    if ("error" in initialized)
      throw new Error(`initialize failed: ${JSON.stringify(initialized.error)}`);
    client.notify("initialized");
    return { client };
  };
  try {
    if (NodeFS.existsSync(liveAuth)) {
      NodeFS.copyFileSync(liveAuth, copiedAuth);
      NodeFS.chmodSync(copiedAuth, 0o600);
    }
    const started = NodeChildProcess.spawnSync(codex, ["app-server", "daemon", "start"], {
      env,
      encoding: "utf8",
      timeout: 60_000,
    });
    evidence.daemonStart = {
      status: started.status,
      stderr: clip(started.stderr ?? "", 400),
      stdout: clip(started.stdout ?? "", 400),
    };
    await until(
      "the daemon socket",
      30_000,
      () => (NodeFS.existsSync(sock) ? true : undefined),
      500,
    );

    const first = await openClient();
    const threadStarted = await first.client.request("thread/start", {
      cwd: workDir,
      approvalPolicy: "never",
      sandbox: "danger-full-access",
    });
    const nativeThreadId = str(rec(rec(threadStarted.result).thread).id);
    if (nativeThreadId === undefined)
      throw new Error(`thread/start failed: ${clip(JSON.stringify(threadStarted), 400)}`);
    await first.client.request("turn/start", {
      threadId: nativeThreadId,
      input: [
        {
          type: "text",
          text: "Run this with your shell tool, started so it keeps running in the background (yield after about one second): sh -c 'echo RS-STARTED; sleep 60; echo RS-CODEX-DONE'. Do not wait for it to finish. Reply LAUNCHED as soon as it has started.",
          text_elements: [],
        },
      ],
    });
    await until(
      "the first turn to complete",
      150_000,
      () =>
        first.client.frames.some((frame) => rec(frame).method === "turn/completed")
          ? true
          : undefined,
      1_000,
    );
    const listedBefore = await first.client.request("thread/backgroundTerminals/list", {
      threadId: nativeThreadId,
    });
    evidence.terminalsBeforeKill = listedBefore;
    first.client.socket.destroy();
    await sleep(1_000);

    const second = await openClient();
    const resumed = await second.client.request("thread/resume", { threadId: nativeThreadId });
    evidence.resumeError = "error" in resumed ? resumed.error : null;
    const listedAfter = await second.client.request("thread/backgroundTerminals/list", {
      threadId: nativeThreadId,
    });
    evidence.terminalsAfterReconnect = listedAfter;
    const stillRunning = arr(rec(listedAfter.result).data).length > 0;
    const outputReached = await until(
      "the command's output on the new client",
      100_000,
      () =>
        second.client.frames.some((frame) => JSON.stringify(frame).includes("RS-CODEX-DONE"))
          ? true
          : undefined,
      1_000,
    ).catch(() => undefined);
    evidence.stillRunningAfterReconnect = stillRunning;
    evidence.outputReachedNewClient = outputReached === true;
    evidence.newClientFrameMethods = [
      ...new Set(second.client.frames.map((frame) => str(rec(frame).method))),
    ];
    return { outcome: stillRunning && outputReached === true ? "passed" : "failed", evidence };
  } catch (error) {
    evidence.error = String(error);
    return { outcome: "failed", evidence };
  } finally {
    for (const socket of sockets) socket.destroy();
    const stopped = stopDaemon();
    evidence.daemonStop = { status: stopped.status, stderr: clip(stopped.stderr ?? "", 300) };
    NodeFS.rmSync(codexHome, { recursive: true, force: true });
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

async function runProbe(id: ProbeId, options: Options) {
  const result: ProbeOutcome = await (() => {
    switch (id) {
      case "claude-cli-keeps-setsid-jobs":
        return probeCliKeepsJobs(options);
      case "scope-outlives-cli":
        return probeScopeOutlivesCli(options);
      case "claude-subagent-resume-after-cli-death":
        return probeSubagentResume(options);
      case "codex-daemon-keeps-work":
        return probeCodexDaemon();
    }
  })();
  return { probe: id, ...result };
}

function selfCheck(options: Options) {
  const checks: Array<{ name: string; ok: boolean }> = [];
  const expect = (name: string, ok: boolean) => checks.push({ name, ok });
  const sandbox = makeTempDirectory("rs-selfcheck-");
  const liveHome = NodePath.join(sandbox, "live-home");
  NodeFS.mkdirSync(liveHome);
  const scratch = NodePath.join(sandbox, "scratch");
  const live: LiveFacts = {
    liveHomes: [liveHome],
    liveStateDirs: [NodePath.join(liveHome, "userdata")],
    livePorts: [3773],
  };
  expect(
    "a clean scratch home and port pass",
    guardTripped({ baseDir: scratch, port: 4001, ...live }) === undefined,
  );
  expect(
    "a home under the live home is refused",
    guardTripped({ baseDir: NodePath.join(liveHome, "nested"), port: 4001, ...live })?.guard ===
      "base-dir-under-live-home",
  );
  expect(
    "the live home itself is refused",
    guardTripped({ baseDir: liveHome, port: 4001, ...live })?.guard === "base-dir-under-live-home",
  );
  expect(
    "the live port is refused",
    guardTripped({ baseDir: scratch, port: 3773, ...live })?.guard === "port-is-live-port",
  );
  expect(
    "a live agent slice is refused",
    guardTripped({
      baseDir: scratch,
      port: 4001,
      liveHomes: [],
      liveStateDirs: [NodePath.join(scratch, "userdata")],
      livePorts: [],
    })?.guard === "owned-slice-equals-live-slice",
  );
  expect(
    "the real ~/.t3 is refused",
    guardTripped({ baseDir: NodePath.join(HOME, ".t3", "scratch"), port: 4001, ...liveFacts() })
      ?.guard === "base-dir-under-live-home",
  );
  expect(
    "a scratch slice name is accepted and the live one is not",
    OWNED_SLICE_PATTERN.test(ownedAgentSlice(NodePath.join(scratch, "userdata"))) &&
      ownedAgentSlice(live.liveStateDirs[0] ?? "") !==
        ownedAgentSlice(NodePath.join(scratch, "userdata")),
  );
  const named = { baseDir: scratch, cmdline: `node bin.ts serve --base-dir ${scratch}` };
  expect(
    "a spawned pid may be signalled",
    signalAllowed({
      pid: 10,
      spawnedAlive: new Set([10]),
      recordedPid: undefined,
      cmdline: undefined,
      baseDir: scratch,
    }),
  );
  expect(
    "an unknown pid may not",
    !signalAllowed({
      pid: 11,
      spawnedAlive: new Set([10]),
      recordedPid: undefined,
      cmdline: named.cmdline,
      baseDir: scratch,
    }),
  );
  expect(
    "a recorded pid whose cmdline names the home may",
    signalAllowed({ pid: 11, spawnedAlive: new Set(), recordedPid: 11, ...named }),
  );
  expect(
    "a recorded pid whose cmdline names another home may not",
    !signalAllowed({
      pid: 11,
      spawnedAlive: new Set(),
      recordedPid: 11,
      cmdline: "node bin.ts serve --base-dir /elsewhere",
      baseDir: scratch,
    }),
  );
  expect(
    "a recorded pid with no readable cmdline may not",
    !signalAllowed({
      pid: 11,
      spawnedAlive: new Set(),
      recordedPid: 11,
      cmdline: undefined,
      baseDir: scratch,
    }),
  );
  expect(
    "a different recorded pid may not",
    !signalAllowed({ pid: 12, spawnedAlive: new Set(), recordedPid: 11, ...named }),
  );
  const wakeText = `Background command "sh -c 'sleep 90; echo ${SHELL_MARKER}'" finished after a RuCode restart (exit code not recorded). Output: /tmp/t/tasks/bx1.output\n${SHELL_MARKER}`;
  const wake = (id: string, text: string): ThreadMessage => ({ id, role: "user", text });
  expect(
    "one wake for the task with the marker in its output passes",
    wakeAssertion([wake(`${WAKE_ID_PREFIX}bx1`, wakeText)], "bx1").ok,
  );
  expect("no wake fails", !wakeAssertion([], "bx1").ok);
  expect(
    "two wakes fail",
    !wakeAssertion(
      [wake(`${WAKE_ID_PREFIX}bx1`, wakeText), wake(`${WAKE_ID_PREFIX}bx2`, wakeText)],
      "bx1",
    ).ok,
  );
  expect(
    "a wake for another task fails",
    !wakeAssertion([wake(`${WAKE_ID_PREFIX}bx2`, wakeText)], "bx1").ok,
  );
  expect(
    "a marker only in the header's echoed command fails",
    !wakeAssertion([wake(`${WAKE_ID_PREFIX}bx1`, wakeText.split("\n")[0] ?? "")], "bx1").ok,
  );
  const cancelledHeader =
    "Note: the RuCode server restarted, and this background work was cancelled before it finished. It will not report back on its own, so resume or restart what you still need and wait for its result:";
  expect(
    "a cancelled note listing the shell is found",
    cancelledShellEntries({
      runs: [],
      messageTexts: [`${cancelledHeader}\n- shell: sh -c 'sleep 90; echo ${SHELL_MARKER}'`],
      taskId: "bx1",
    }).length === 1,
  );
  expect(
    "a cancelled note listing only a subagent is clean",
    cancelledShellEntries({
      runs: [],
      messageTexts: [`${cancelledHeader}\n- subagent: Remember the token (id a1)`],
      taskId: "bx1",
    }).length === 0,
  );
  expect(
    "a shell recorded as cancelled work on a run is found",
    cancelledShellEntries({
      runs: [
        {
          id: "run-1",
          restartCancelledBackgroundWork: [{ kind: "shell", label: "x", id: "bx1" }],
        },
      ],
      messageTexts: [],
      taskId: "bx1",
    }).length === 1,
  );
  expect(
    "the adopted-work note is not a cancelled note",
    cancelledShellEntries({
      runs: [],
      messageTexts: [
        `Note: the RuCode server restarted. This background work is still running; RuCode will wake you when it finishes, so do not restart it:\n- shell: sh -c 'sleep 90; echo ${SHELL_MARKER}'`,
      ],
      taskId: "bx1",
    }).length === 0,
  );
  expect(
    "a canary that ended fails the assertion",
    !canaryAssertion([{ name: "gone", alive: false }]).ok &&
      canaryAssertion([{ name: "kept", alive: true }]).ok,
  );
  const tools = Object.fromEntries(
    ["claude", "codex", "systemctl", "systemd-run", "git"].map((tool) => [
      tool,
      findExecutable(tool) ?? null,
    ]),
  );
  console.log(
    JSON.stringify(
      {
        selfCheck: checks.every((check) => check.ok) ? "ok" : "failed",
        mode: options.mode,
        restart: options.restart,
        probe: options.probe ?? null,
        checks,
        tools,
      },
      null,
      2,
    ),
  );
  return checks.every((check) => check.ok);
}

async function main() {
  const options = parseOptions(process.argv.slice(2));
  if (options.selfCheck) {
    process.exitCode = selfCheck(options) ? 0 : 1;
    return;
  }
  const interrupt = () => {
    void Promise.allSettled([...cleanups].map((cleanup) => cleanup())).then(() =>
      process.exit(130),
    );
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  if (options.probe !== undefined) {
    console.log(JSON.stringify(await runProbe(options.probe, options), null, 2));
    return;
  }
  const startedAt = new Date().toISOString();
  if (options.mode === "survival") {
    const outcomes: Record<string, Awaited<ReturnType<typeof runSurvivalScenario>>> = {};
    for (const restart of options.restart) {
      outcomes[restart] = await runSurvivalScenario(restart, options);
    }
    const failures = Object.entries(outcomes).flatMap(([restart, outcome]) =>
      outcome.assertions
        .filter((assertion) => !assertion.ok)
        .map((assertion) => ({ restart, ...assertion })),
    );
    console.log(
      JSON.stringify(
        {
          harness: "verify-restart-survival-live",
          mode: "survival",
          startedAt,
          model: options.model,
          outcome: failures.length === 0 ? "passed" : "failed",
          assertions: Object.fromEntries(
            Object.entries(outcomes).map(([restart, outcome]) => [
              restart,
              outcome.assertions.map(({ id, ok, detail }) => ({ id, ok, detail })),
            ]),
          ),
          results: outcomes,
        },
        null,
        2,
      ),
    );
    const first = failures[0];
    if (first !== undefined) {
      console.error(
        `Survival assertion failed (restart ${first.restart}): ${first.id}: ${first.detail}`,
      );
      process.exitCode = 1;
    }
    return;
  }
  const results: Record<string, unknown> = {};
  for (const restart of options.restart)
    results[restart] = await runRestartScenario(restart, options);
  console.log(
    JSON.stringify(
      {
        harness: "verify-restart-survival-live",
        mode: "baseline",
        startedAt,
        model: options.model,
        results,
      },
      null,
      2,
    ),
  );
}

try {
  await main();
} catch (error) {
  console.error(String(error));
  process.exitCode = error instanceof GuardError ? 3 : error instanceof UsageError ? 1 : 1;
}
