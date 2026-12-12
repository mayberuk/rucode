// @effect-diagnostics nodeBuiltinImport:off -- fake systemd binaries live in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import { makeCodexAppServerSpawnCommand } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import { make, ownedAgentSlice } from "./agentScope.ts";
import { findClaudeTaskProcesses, stopKeptAgentScope } from "./taskProcesses.ts";

const GiB = 1024 ** 3;
const memory = vi.hoisted(() => ({ total: 16 * 1024 ** 3, swapKb: 2 * 1024 ** 2 }));
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  totalmem: () => memory.total,
}));

interface FakeUnit {
  activeState: string;
  result: string;
  oomPolicy?: string;
  controlGroup?: string;
  slice?: string;
}

const kept = "t3code-claude-aabbcc01.scope";
const alsoKept = "t3code-claude-aabbcc02.scope";
const abandoned = "t3code-codex-aabbcc03.scope";
const alsoAbandoned = "t3code-claude-aabbcc04.scope";
const bootScopes = [
  { unit: kept, taskIds: ["task-a", "task-b", "task-a"] },
  { unit: alsoKept, taskIds: ["task-c"] },
  { unit: abandoned, taskIds: [] },
  { unit: alsoAbandoned, taskIds: [] },
];

const withFakeSystemd = <A, E>(
  body: (input: {
    readonly scope: Effect.Success<typeof make>;
    readonly units: Map<string, FakeUnit>;
    readonly calls: ReadonlyArray<ReadonlyArray<string>>;
    readonly failingVerbs: Set<string>;
    readonly stateDir: string;
    readonly cgroupRoot: string;
    readonly taskRoot: string;
    readonly fileSystem: FileSystem.FileSystem;
    readonly runner: ProcessRunner.ProcessRunner["Service"];
  }) => Effect.Effect<A, E>,
  // A user manager older than systemd 253 rejects OOMPolicy on scopes.
  {
    oomPolicy = true,
    stopFails = false,
    leftovers,
    populated = true,
    missingProc = false,
    showFails = false,
    spawnFails,
    liveOwner = false,
    scopeAppearingAfterScan,
    noBinSh = false,
    noScopes = false,
    relativePath = false,
  }: {
    readonly oomPolicy?: boolean;
    readonly stopFails?: boolean;
    readonly leftovers?: ReadonlyArray<{
      readonly unit: string;
      readonly taskIds: ReadonlyArray<string>;
    }>;
    readonly populated?: boolean;
    readonly missingProc?: boolean;
    readonly showFails?: boolean;
    readonly spawnFails?: "show" | "stop";
    readonly liveOwner?: boolean;
    readonly scopeAppearingAfterScan?: string;
    readonly noBinSh?: boolean;
    readonly noScopes?: boolean;
    readonly relativePath?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-"));
    for (const name of ["systemd-run", "systemctl", "agent", "sh"]) {
      NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
    }
    const cgroupRoot = NodePath.join(bin, "cgroup");
    const taskRoot = NodePath.join(bin, `claude-${process.getuid?.()}`);
    const procRoot = NodePath.join(bin, "proc");
    const fdTargets = new Map<string, string>();
    const fixturePath = (path: string) =>
      path.replace(/^\/sys\/fs\/cgroup(?=\/|$)/, cgroupRoot).replace(/^\/proc(?=\/|$)/, procRoot);
    const searchPath = relativePath ? NodePath.relative(process.cwd(), bin) : bin;
    const units = new Map<string, FakeUnit>();
    const calls: Array<ReadonlyArray<string>> = [];
    const failingVerbs = new Set<string>();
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
    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ command, args }) =>
        Effect.gen(function* () {
          calls.push(args);
          expect(args[0]).toBe("--user");
          const binary = args[1] === "--scope" ? "systemd-run" : "systemctl";
          expect([binary, NodePath.join(bin, binary), NodePath.join(searchPath, binary)]).toContain(
            command,
          );
          if (!oomPolicy && args.some((arg) => arg.startsWith("--property=OOMPolicy="))) {
            return output("", 1);
          }
          const [, verb, unit = ""] = args;
          if (verb === "show") {
            expect(args).toHaveLength(4);
            expect([
              "--property=ActiveState,ControlGroup",
              "--property=LoadState,ActiveState,Result,OOMPolicy,ControlGroup",
              "--property=ControlGroup",
              "--property=Slice",
            ]).toContain(args[3]);
            if (showFails) return output("Slice=" + stateSlice + "\n", 1);
          }
          if (spawnFails !== undefined && verb === spawnFails) {
            return yield* new ProcessRunner.ProcessSpawnError({
              command,
              argumentCount: args.length,
              cause: new Error("systemctl could not start"),
            });
          }
          if (failingVerbs.has(verb!)) return output("", 1);
          if (stopFails && verb === "stop") {
            return {
              ...output(""),
              stderr: `Failed to stop ${args.at(-1)}: Unit not loaded.`,
              code: ChildProcessSpawner.ExitCode(5),
            };
          }
          if (verb === "reset-failed") units.delete(unit);
          if (verb !== "show") return output("");
          const state = units.get(unit);
          return output(
            state === undefined
              ? "LoadState=not-found\nActiveState=inactive\nResult=success\n"
              : `LoadState=loaded\nActiveState=${state.activeState}\nResult=${state.result}\n` +
                  `OOMPolicy=${state.oomPolicy ?? ""}\nControlGroup=${state.controlGroup ?? ""}\n` +
                  `Slice=${state.slice ?? ""}\n`,
          );
        }),
    });
    const fileSystem = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const stateSlice = ownedAgentSlice(stateDir);
    let bootControlGroupDirectory: string | undefined;
    if (leftovers !== undefined) {
      const parent = "/user.slice/app-t3code-agents.slice";
      const controlGroup = `${parent}/${stateSlice}`;
      const directory = fixturePath(`/sys/fs/cgroup${controlGroup}`);
      bootControlGroupDirectory = directory;
      NodeFS.mkdirSync(directory, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(directory, "cgroup.events"),
        `populated ${populated ? 1 : 0}\n`,
      );
      units.set("app-t3code-agents.slice", {
        activeState: "active",
        result: "success",
        controlGroup: parent,
      });
      units.set(stateSlice, { activeState: "active", result: "success", controlGroup });
      let nextPid = 400;
      for (const { unit, taskIds } of leftovers) {
        NodeFS.mkdirSync(NodePath.join(directory, unit));
        const pids = taskIds.map((taskId) => {
          const pid = nextPid++;
          const proc = NodePath.join(procRoot, String(pid));
          NodeFS.mkdirSync(proc, { recursive: true });
          NodeFS.writeFileSync(
            NodePath.join(proc, "stat"),
            `${pid} (sleep) S 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 3456 21`,
          );
          fdTargets.set(
            `/proc/${pid}/fd/1`,
            NodePath.join(taskRoot, "project", "session", "tasks", `${taskId}.output`),
          );
          return pid;
        });
        NodeFS.writeFileSync(NodePath.join(directory, unit, "cgroup.procs"), pids.join("\n"));
      }
    }
    let scopeReads = 0;
    const fakeFs: FileSystem.FileSystem = {
      ...fileSystem,
      exists: (path) => {
        if (path === "/proc") return Effect.succeed(!missingProc);
        if (path === "/bin/sh" && noBinSh) return Effect.succeed(false);
        return fileSystem.exists(path);
      },
      readFileString: (path, encoding) =>
        path === "/proc/meminfo"
          ? Effect.sync(() => `MemTotal:       16384 kB\nSwapTotal:      ${memory.swapKb} kB\n`)
          : fileSystem.readFileString(fixturePath(path), encoding),
      readDirectory: (path, options) => {
        const directory = fixturePath(path);
        const entries = fileSystem.readDirectory(directory, options);
        if (scopeAppearingAfterScan !== undefined && directory === bootControlGroupDirectory) {
          return entries.pipe(
            Effect.map((units) => {
              expect(units).toContain(scopeAppearingAfterScan);
              return ++scopeReads === 1
                ? units.filter((unit) => unit !== scopeAppearingAfterScan)
                : units;
            }),
          );
        }
        return entries;
      },
      readLink: (path) => {
        const target = fdTargets.get(path);
        expect(target, path).toBeDefined();
        return target === undefined
          ? fileSystem.readLink(fixturePath(path))
          : Effect.succeed(target);
      },
      writeFileString: (path, data, options) =>
        fileSystem.writeFileString(fixturePath(path), data, options),
    };
    const scope = yield* make.pipe(
      Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: liveOwner }),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(
        HostProcess.Environment,
        noScopes
          ? { PATH: searchPath }
          : { PATH: searchPath, XDG_RUNTIME_DIR: "/run/user/1", CLAUDE_CODE_TMPDIR: bin },
      ),
      Effect.provideService(FileSystem.FileSystem, fakeFs),
    );
    return yield* body({
      scope,
      units,
      calls,
      failingVerbs,
      stateDir,
      cgroupRoot,
      taskRoot,
      fileSystem: fakeFs,
      runner,
    }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(bin, { recursive: true, force: true }))),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

const unitOf = (launch: Pick<ChildProcess.StandardCommand, "args">) =>
  launch.args
    .map(String)
    .find((arg) => arg.startsWith("--unit="))
    ?.slice("--unit=".length) ?? "";

const sliceOf = (launch: { readonly args: ReadonlyArray<string> }) =>
  launch.args.find((arg) => arg.startsWith("--slice="))?.slice("--slice=".length) ?? "";

/** An active scope as systemd and the kernel report it, with the agent itself gone. */
const exitedAgent = (
  units: Map<string, FakeUnit>,
  cgroupRoot: string,
  unit: string,
  {
    populated,
    oomKills,
    oomPolicy = "stop",
  }: {
    readonly populated: boolean;
    readonly oomKills: number | undefined;
    readonly oomPolicy?: string;
  },
) => {
  const controlGroup = `/${unit}`;
  NodeFS.mkdirSync(NodePath.join(cgroupRoot, controlGroup), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(cgroupRoot, controlGroup, "cgroup.events"),
    `populated ${populated ? 1 : 0}\nfrozen 0\n`,
  );
  // An undefined count leaves memory.events unreadable.
  if (oomKills !== undefined) {
    NodeFS.writeFileSync(
      NodePath.join(cgroupRoot, controlGroup, "memory.events"),
      `low 0\nhigh 0\nmax 0\noom ${oomKills}\noom_kill ${oomKills}\noom_group_kill 0\n`,
    );
  }
  units.set(unit, { activeState: "active", result: "success", oomPolicy, controlGroup });
};

const stopsOf = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter(([, verb]) => verb === "stop");
const launchCodex = (
  scope: Effect.Success<typeof make>,
  threadId: string,
  env?: NodeJS.ProcessEnv,
) =>
  makeCodexAppServerSpawnCommand({ command: "agent", args: ["app-server"], threadId, env }).pipe(
    Effect.provideService(AgentScope, scope),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.map(({ command }) => {
      assert(ChildProcess.isStandardCommand(command));
      return command;
    }),
  );

describe("AgentScope service", () => {
  it.effect("labels a thread from its newest scope until its next session clears it", () =>
    withFakeSystemd(({ scope, units }) =>
      Effect.gen(function* () {
        const first = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(first), { activeState: "failed", result: "oom-kill" });
        const second = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(second), { activeState: "active", result: "success" });
        expect(yield* scope.oomKilled("a")).toBe(false);

        units.set(unitOf(second), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.oomKilled("a")).toBe(true);
        units.delete(unitOf(second));
        expect(yield* scope.oomKilled("a")).toBe(true);

        yield* scope.clear("a");
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );

  it.effect(
    "keeps shared Codex scopes running without attributing their OOM to the launch thread",
    () =>
      withFakeSystemd(({ scope, units, calls }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(agent.args).toContain("--property=OOMPolicy=stop");
          units.set(unitOf(agent), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.oomKilled("a")).toBe(true);

          const executable = String(agent.args.at(-1));
          const codex = yield* launchCodex(scope, "a", {
            PATH: NodePath.relative(process.cwd(), NodePath.dirname(executable)),
          });
          // Anchored to the cwd for systemd-run, with its ".." kept; it names the same file.
          const anchored = String(codex.args.at(-2));
          expect(NodePath.isAbsolute(anchored)).toBe(true);
          expect(NodePath.resolve(anchored)).toBe(executable);
          expect(codex.args).toContain("--property=OOMPolicy=continue");
          expect(codex.args).not.toContain("--property=OOMPolicy=stop");
          expect(codex.args).toContain("--property=TimeoutStopSec=10s");
          expect(codex.args).toContain("--collect");
          units.set(unitOf(codex), { activeState: "active", result: "success" });
          expect(yield* scope.oomKilled("a")).toBe(false);
          units.set(unitOf(codex), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.oomKilled("a")).toBe(false);
          expect(
            calls.filter(([, verb, unit]) => verb === "show" && unit === unitOf(codex)),
          ).toEqual([]);
        }),
      ),
  );

  it.effect.each([{ oomPolicy: true }, { oomPolicy: false }])(
    "Force stop kills a thread's own scope but never a shared Codex scope (OOM policy $oomPolicy)",
    ({ oomPolicy }) =>
      withFakeSystemd(
        ({ scope, units, calls, cgroupRoot }) =>
          Effect.gen(function* () {
            const agent = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "t",
              threadId: "a",
            });
            exitedAgent(units, cgroupRoot, unitOf(agent), { populated: true, oomKills: 0 });
            const codex = yield* launchCodex(scope, "b");
            exitedAgent(units, cgroupRoot, unitOf(codex), { populated: true, oomKills: 0 });

            expect(yield* scope.kill("a")).toBe(true);
            expect(
              NodeFS.readFileSync(NodePath.join(cgroupRoot, unitOf(agent), "cgroup.kill"), "utf8"),
            ).toBe("1");
            expect(yield* scope.kill("b")).toBe(false);
            expect(NodeFS.existsSync(NodePath.join(cgroupRoot, unitOf(codex), "cgroup.kill"))).toBe(
              false,
            );
            expect(calls.filter(([, verb]) => verb === "kill")).toEqual([]);
          }),
        { oomPolicy },
      ),
  );

  it.effect("follows a live memory or swap change at the next launch", () => {
    memory.total = 16 * GiB;
    memory.swapKb = 2 * 1024 ** 2;
    return withFakeSystemd(({ scope, calls, failingVerbs }) =>
      Effect.gen(function* () {
        const launch = scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const memoryLimits = () =>
          calls
            .filter(
              ([, verb, , slice]) => verb === "set-property" && slice === "app-t3code-agents.slice",
            )
            .map((args) => args.slice(4));
        yield* launch;
        yield* launch;
        expect(memoryLimits()).toEqual([[`MemoryHigh=${10 * GiB}`, `MemoryMax=${12 * GiB}`]]);

        // A VM balloon or `pct set --memory` grows RAM while the server keeps running.
        memory.total = 22 * GiB;
        failingVerbs.add("set-property");
        yield* launch;
        yield* launch;
        failingVerbs.delete("set-property");
        yield* launch;
        yield* launch;
        const grown = [`MemoryHigh=${16 * GiB}`, `MemoryMax=${18 * GiB}`];
        expect(memoryLimits()).toEqual([
          [`MemoryHigh=${10 * GiB}`, `MemoryMax=${12 * GiB}`],
          grown,
          grown,
          grown,
        ]);

        // Without swap, MemoryHigh only throttles; MemoryMax must OOM-kill the runaway.
        memory.swapKb = 0;
        yield* launch;
        expect(memoryLimits().at(-1)).toEqual(["MemoryHigh=infinity", `MemoryMax=${18 * GiB}`]);
        memory.swapKb = 2 * 1024 ** 2;
      }),
    );
  });

  it.effect("says why agent scopes are off when XDG_RUNTIME_DIR is unset", () => {
    const messages: string[] = [];
    const logger = Logger.make(({ message }) => {
      messages.push(String(message));
    });
    return withFakeSystemd(() => Effect.void, { noScopes: true }).pipe(
      Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
      Effect.map(() =>
        expect(messages.filter((message) => message.startsWith("Agent scopes are"))).toEqual([
          "Agent scopes are off: XDG_RUNTIME_DIR is not set",
        ]),
      ),
    );
  });

  it.effect("stops agents a killed server left before startup completes", () =>
    withFakeSystemd(
      ({ scope, calls, stateDir }) =>
        Effect.gen(function* () {
          expect(stopsOf(calls)).toEqual([["--user", "stop", ownedAgentSlice(stateDir)]]);
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(sliceOf(agent)).toBe(ownedAgentSlice(stateDir));
          expect(agent.args).toContain("--property=TimeoutStopSec=10s");
          const terminal = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "terminal",
            survivesRestart: true,
          });
          expect(sliceOf(terminal)).toBe("app-t3code-agents.slice");
          expect(stopsOf(calls)).toHaveLength(1);
        }),
      { leftovers: bootScopes.filter(({ taskIds }) => taskIds.length === 0) },
    ),
  );

  it.effect("leaves the slice to another live server sharing this home", () =>
    withFakeSystemd(
      ({ calls }) =>
        Effect.sync(() =>
          expect(calls.filter(([, verb]) => verb === "show" || verb === "stop")).toEqual([]),
        ),
      { leftovers: bootScopes, liveOwner: true },
    ),
  );

  it.effect(
    "keeps every live Claude task scope and stops every other scope before startup completes",
    () => {
      const logs: Array<unknown> = [];
      const logger = Logger.make(({ message }) => {
        if (Array.isArray(message) && String(message[0]).startsWith("Keeping")) {
          logs.push(message[1]);
        }
      });
      return withFakeSystemd(
        ({ scope, calls }) =>
          Effect.gen(function* () {
            expect(stopsOf(calls).sort()).toEqual([
              ["--user", "stop", alsoAbandoned],
              ["--user", "stop", abandoned],
            ]);
            expect(logs).toHaveLength(2);
            expect(logs).toEqual(
              expect.arrayContaining([
                { unit: kept, taskIds: ["task-a", "task-b"] },
                { unit: alsoKept, taskIds: ["task-c"] },
              ]),
            );
            yield* scope.wrap({ command: "agent", args: [], name: "claude" });
            expect(stopsOf(calls)).toHaveLength(2);
          }),
        { leftovers: bootScopes },
      ).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
    },
  );

  it.effect("only stops scopes that were present when boot inspected their tasks", () =>
    withFakeSystemd(
      ({ calls }) =>
        Effect.sync(() => expect(stopsOf(calls)).toEqual([["--user", "stop", abandoned]])),
      {
        leftovers: bootScopes.slice(0, 3),
        scopeAppearingAfterScan: alsoKept,
      },
    ),
  );

  it.effect.each([
    { name: "all scopes have tasks", leftovers: bootScopes.slice(0, 2) },
    { name: "the slice is empty", leftovers: [], populated: false },
    { name: "systemd cannot inspect the slice", leftovers: bootScopes, showFails: true },
  ])("does not stop the slice when $name", (options) =>
    withFakeSystemd(({ calls }) => Effect.sync(() => expect(stopsOf(calls)).toEqual([])), options),
  );

  it.effect("keeps the whole-slice cleanup on a host without /proc", () =>
    withFakeSystemd(
      ({ calls, stateDir }) =>
        Effect.sync(() =>
          expect(stopsOf(calls)).toEqual([["--user", "stop", ownedAgentSlice(stateDir)]]),
        ),
      { leftovers: bootScopes, missingProc: true },
    ),
  );

  it.effect("attempts every abandoned scope when systemd reports stop failures", () =>
    withFakeSystemd(
      ({ calls }) =>
        Effect.sync(() =>
          expect(stopsOf(calls).sort()).toEqual([
            ["--user", "stop", alsoAbandoned],
            ["--user", "stop", abandoned],
          ]),
        ),
      { leftovers: bootScopes, stopFails: true },
    ),
  );

  it.effect("discovers tasks when passed the systemd slice unit name", () =>
    withFakeSystemd(
      ({ fileSystem, runner, calls, stateDir, taskRoot }) =>
        Effect.gen(function* () {
          expect(
            yield* findClaudeTaskProcesses({ taskRoot, slice: ownedAgentSlice(stateDir) }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(ProcessRunner.ProcessRunner, runner),
              Effect.provideService(HostProcess.Platform, "linux"),
            ),
          ).toEqual([
            {
              pid: 400,
              startTime: "3456",
              sessionId: "session",
              taskId: "task-a",
              outputPath: NodePath.join(taskRoot, "project", "session", "tasks", "task-a.output"),
              scopeUnit: kept,
            },
          ]);
          expect(calls.filter(([, verb]) => verb === "show")).toEqual([
            ["--user", "show", ownedAgentSlice(stateDir), "--property=ControlGroup"],
          ]);
        }),
      { leftovers: [{ unit: kept, taskIds: ["task-a"] }], liveOwner: true },
    ),
  );

  it.effect("stops leftover processes only in an active agent scope", () =>
    withFakeSystemd(
      ({ scope, units, calls, cgroupRoot }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          const unit = unitOf(agent);
          expect(agent.unit).toBe(unit);

          yield* scope.stop("session-2.scope");
          expect(calls.some((args) => args.includes("session-2.scope"))).toBe(false);
          yield* scope.stop(unit);
          exitedAgent(units, cgroupRoot, unit, { populated: false, oomKills: 0 });
          yield* scope.stop(unit);
          exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 0 });
          units.get(unit)!.activeState = "deactivating";
          yield* scope.stop(unit);
          expect(stopsOf(calls)).toEqual([]);

          units.get(unit)!.activeState = "active";
          yield* scope.stop(unit);
          expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);
          expect(yield* scope.oomKilled("a")).toBe(false);
        }),
      { leftovers: [{ unit: kept, taskIds: ["task-a"] }] },
    ),
  );
});

describe("stopKeptAgentScope", () => {
  it.effect("refuses to run systemctl without a server home", () =>
    stopKeptAgentScope(kept).pipe(
      Effect.provideService(
        ProcessRunner.ProcessRunner,
        ProcessRunner.ProcessRunner.of({ run: (input) => Effect.die(input) }),
      ),
      Effect.provideService(HostProcess.Platform, "linux"),
    ),
  );

  it.effect("refuses to run systemctl on a non-Linux host", () =>
    withFakeSystemd(({ runner, calls, units, stateDir }) =>
      Effect.gen(function* () {
        units.set(kept, {
          activeState: "active",
          result: "success",
          slice: ownedAgentSlice(stateDir),
        });
        const before = calls.length;
        yield* stopKeptAgentScope(kept).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
          Effect.provideService(HostProcess.Platform, "darwin"),
        );
        expect(calls.slice(before)).toEqual([]);
      }),
    ),
  );

  it.effect.each([
    "",
    "session-2.scope",
    "t3code-a.service",
    "t3code-*.scope",
    "t3code-a/b.scope",
    "t3code-.scope",
  ])("refuses malformed or non-agent unit %j without invoking systemctl", (unit) =>
    withFakeSystemd(({ runner, calls }) =>
      Effect.gen(function* () {
        const before = calls.length;
        yield* stopKeptAgentScope(unit).pipe(
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
        );
        expect(calls.slice(before)).toEqual([]);
      }),
    ),
  );

  it.effect.each([
    {
      name: "a scope in another home's slice",
      location: "app-t3code-agents-ffffffffffff.slice",
      stop: false,
    },
    { name: "a scope in the shared slice", location: "app-t3code-agents.slice", stop: false },
    { name: "a scope with no reported slice", location: "", stop: false },
    { name: "an unknown unit", location: undefined, stop: false },
    { name: "a scope with a failed lookup", location: "owned", showFails: true, stop: false },
    { name: "a lookup that fails to spawn", location: "owned", spawnFails: "show", stop: false },
    { name: "a scope in this home's slice", location: "owned", stop: true },
    {
      name: "a shutdown command that returns an error",
      location: "owned",
      stopFails: true,
      stop: true,
    },
    { name: "a stop that fails to spawn", location: "owned", spawnFails: "stop", stop: true },
  ] as const)("only sends an exact nonblocking stop for owned scopes ($name)", (options) =>
    withFakeSystemd(
      ({ runner, calls, units, stateDir }) =>
        Effect.gen(function* () {
          if (options.location !== undefined)
            units.set(kept, {
              activeState: "active",
              result: "success",
              slice: options.location === "owned" ? ownedAgentSlice(stateDir) : options.location,
            });
          const before = calls.length;
          yield* stopKeptAgentScope(kept).pipe(
            Effect.provideService(ProcessRunner.ProcessRunner, runner),
          );
          expect(calls.slice(before)).toEqual([
            ["--user", "show", kept, "--property=Slice"],
            ...(options.stop ? [["--user", "stop", "--no-block", kept]] : []),
          ]);
        }),
      options,
    ),
  );
});
