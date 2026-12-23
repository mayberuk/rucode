// oxlint-disable effecttsgo/node-builtin-import -- the fixture owns and reaps real subprocesses.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  findClaudeTaskProcesses,
  findCompletedClaudeTaskOutput,
  isTaskProcessAlive,
} from "./taskProcesses.ts";

const slice = "/user.slice/app-t3code-agents-123456789abc.slice";
const scope = "t3code-claude-abcdef12.scope";
const otherScope = "t3code-claude-abcdef34.scope";
const cgroup = `/sys/fs/cgroup${slice}`;
const procs = `${cgroup}/${scope}/cgroup.procs`;
const taskRoot = "/tmp/claude-x";
const outputPath = `${taskRoot}/project/session-a/tasks/task-b.output`;
const stat = "42 (shell ) with spaces) S 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 92834 21";

const procFixture = ({
  directories = { [cgroup]: [scope] },
  files = { [procs]: "42\n", "/proc/42/stat": stat },
  links = { "/proc/42/fd/1": outputPath },
  hasProc = true,
}: {
  readonly directories?: Readonly<Record<string, Array<string> | undefined>>;
  readonly files?: Readonly<Record<string, string | undefined>>;
  readonly links?: Readonly<Record<string, string | undefined>>;
  readonly hasProc?: boolean;
} = {}) => {
  const missing = FileSystem.makeNoop({});
  const lookup = <A, E>(
    values: Readonly<Record<string, A | undefined>>,
    path: string,
    onMissing: Effect.Effect<A, E>,
  ) => {
    expect(Object.hasOwn(values, path), path).toBe(true);
    const value = values[path];
    return value === undefined ? onMissing : Effect.succeed(value);
  };
  return FileSystem.makeNoop({
    exists: (path) => {
      expect(path).toBe("/proc");
      return Effect.succeed(hasProc);
    },
    readDirectory: (path) => lookup(directories, path, missing.readDirectory(path)),
    readFileString: (path) => lookup(files, path, missing.readFileString(path)),
    readLink: (path) => lookup(links, path, missing.readLink(path)),
  });
};

const find = (fileSystem: FileSystem.FileSystem, root = taskRoot) =>
  findClaudeTaskProcesses({ taskRoot: root, slice }).pipe(
    Effect.provideService(FileSystem.FileSystem, fileSystem),
    Effect.provideService(HostProcess.Platform, "linux"),
  );

const sleepWritingTo = Effect.fn("test.sleepWritingTo")(function* (output: string) {
  NodeFS.mkdirSync(NodePath.dirname(output), { recursive: true });
  const ready = yield* Deferred.make<void>();
  const closed = yield* Deferred.make<void>();
  const stop = (child: NodeChildProcess.ChildProcess) =>
    Effect.sync(() => child.kill("SIGKILL")).pipe(Effect.andThen(Deferred.await(closed)));
  const child = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const fd = NodeFS.openSync(output, "w");
      try {
        const child = NodeChildProcess.spawn("sh", ["-c", "exec sleep 30"], {
          detached: true,
          stdio: ["ignore", fd, "ignore"],
        });
        child.once("spawn", () => Deferred.doneUnsafe(ready, Effect.void));
        child.once("error", (error) => Deferred.doneUnsafe(ready, Effect.die(error)));
        child.once("close", () => Deferred.doneUnsafe(closed, Effect.void));
        return child;
      } finally {
        NodeFS.closeSync(fd);
      }
    }),
    stop,
  );
  yield* Deferred.await(ready);
  const pid = child.pid;
  assert(pid !== undefined);
  const fields = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8").trim().split(" ");
  const startTime = fields[21];
  assert(startTime !== undefined);
  return { pid, startTime, stop: stop(child) };
});

describe("Claude task processes", () => {
  it.live("finds only scoped subprocesses writing to the Claude task root", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") return;
      const fs = yield* FileSystem.FileSystem;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-task-processes-" });
      const root = NodePath.join(temp, "claude-x");
      const output = NodePath.join(root, "proj", "session-1", "tasks", "task-2.output");
      const task = yield* sleepWritingTo(output);
      const elsewhere = yield* sleepWritingTo(`${root}-other/proj/session-2/tasks/task-3.output`);
      yield* sleepWritingTo(NodePath.join(root, "proj", "session-3", "tasks", "task-4.output"));
      const scopedFs = {
        ...fs,
        readDirectory: (path: string) => {
          expect(path).toBe(cgroup);
          return Effect.succeed([scope]);
        },
        readFileString: (path: string) => {
          if (path === procs) return Effect.succeed(`${task.pid}\n${elsewhere.pid}\n`);
          expect(path).toMatch(new RegExp(`^/proc/(${task.pid}|${elsewhere.pid})/stat$`));
          return fs.readFileString(path);
        },
        readLink: (path: string) => {
          expect(path).toMatch(new RegExp(`^/proc/(${task.pid}|${elsewhere.pid})/fd/1$`));
          return fs.readLink(path);
        },
      } satisfies FileSystem.FileSystem;
      expect(yield* find(scopedFs, root)).toEqual([
        {
          pid: task.pid,
          startTime: task.startTime,
          sessionId: "session-1",
          taskId: "task-2",
          outputPath: output,
          scopeUnit: scope,
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("checks the recorded start time and detects the exit of its own child", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") return;
      const fs = yield* FileSystem.FileSystem;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-task-process-" });
      const { pid, startTime, stop } = yield* sleepWritingTo(NodePath.join(temp, "output"));
      expect(yield* isTaskProcessAlive({ pid, startTime })).toBe(true);
      expect(yield* isTaskProcessAlive({ pid, startTime: `${startTime}0` })).toBe(false);
      yield* stop;
      expect(yield* isTaskProcessAlive({ pid, startTime })).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("recognizes an empty output file from a completed task", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-task-output-" });
      const root = yield* fs.realPath(temp);
      const directory = NodePath.join(root, "project", "session-a", "tasks");
      const output = NodePath.join(directory, "task-b.output");
      yield* fs.makeDirectory(directory, { recursive: true });
      yield* fs.writeFileString(output, "");
      expect(yield* findCompletedClaudeTaskOutput(root, "session-a", "task-b", 0)).toBe(output);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reads field 22 after the full command name and reports one record per PID", () =>
    Effect.gen(function* () {
      expect(
        yield* find(procFixture({ files: { [procs]: "42\n42\n", "/proc/42/stat": stat } })),
      ).toEqual([
        {
          pid: 42,
          startTime: "92834",
          sessionId: "session-a",
          taskId: "task-b",
          outputPath,
          scopeUnit: scope,
        },
      ]);
    }),
  );

  it.effect(
    "attributes tasks across scopes and still returns later matches after a vanished scope",
    () =>
      Effect.gen(function* () {
        const secondOutput = `${taskRoot}/other/session-c/tasks/task-d.output`;
        const found = yield* find(
          procFixture({
            directories: {
              [cgroup]: ["t3code-gone-abcdef56.scope", "cgroup.events", scope, otherScope],
            },
            files: {
              [`${cgroup}/t3code-gone-abcdef56.scope/cgroup.procs`]: undefined,
              [procs]: "42\n",
              [`${cgroup}/${otherScope}/cgroup.procs`]: "43\n",
              "/proc/42/stat": stat,
              "/proc/43/stat": stat.replace("42 (", "43 (").replace("92834", "92835"),
            },
            links: { "/proc/42/fd/1": outputPath, "/proc/43/fd/1": secondOutput },
          }),
        );
        expect(found).toEqual([
          {
            pid: 42,
            startTime: "92834",
            sessionId: "session-a",
            taskId: "task-b",
            outputPath,
            scopeUnit: scope,
          },
          {
            pid: 43,
            startTime: "92835",
            sessionId: "session-c",
            taskId: "task-d",
            outputPath: secondOutput,
            scopeUnit: otherScope,
          },
        ]);
      }),
  );

  it.effect.each([
    ["outside the root", "/tmp/claude-y/project/session-a/tasks/task-b.output"],
    ["missing a project level", `${taskRoot}/session-a/tasks/task-b.output`],
    ["with an extra level", `${taskRoot}/project/nested/session-a/tasks/task-b.output`],
    ["outside the tasks directory", `${taskRoot}/project/session-a/other/task-b.output`],
    ["missing the task ID", `${taskRoot}/project/session-a/tasks/.output`],
    ["with the wrong suffix", `${taskRoot}/project/session-a/tasks/task-b.output.bak`],
    ["whose output was unlinked", `${outputPath} (deleted)`],
    ["without an absolute target", "project/session-a/tasks/task-b.output"],
    ["whose fd disappeared", undefined],
  ] as const)("ignores a candidate %s", ([, target]) =>
    Effect.gen(function* () {
      expect(yield* find(procFixture({ links: { "/proc/42/fd/1": target } }))).toEqual([]);
    }),
  );

  it.effect.each([undefined, "", "0\n-1\n42.5\n42bad\n9007199254740992\n"])(
    "discovers no candidates from an unavailable, empty, or invalid pid list (%s)",
    (contents) =>
      Effect.gen(function* () {
        expect(yield* find(procFixture({ files: { [procs]: contents }, links: {} }))).toEqual([]);
      }),
  );

  it.effect.each([
    undefined,
    "42 (sh) S",
    stat.replace("92834", "invalid"),
    stat.replace(") S ", ") Z "),
  ])("rejects an unavailable, incomplete, invalid, or zombie process identity (%s)", (contents) =>
    Effect.gen(function* () {
      const fileSystem = procFixture({ files: { [procs]: "42\n", "/proc/42/stat": contents } });
      expect(yield* find(fileSystem)).toEqual([]);
      expect(
        yield* isTaskProcessAlive({ pid: 42, startTime: "92834" }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(HostProcess.Platform, "linux"),
        ),
      ).toBe(false);
    }),
  );

  it.effect.each([0, -1, 42.5, Number.MAX_SAFE_INTEGER + 1])(
    "never reads /proc for invalid pid %s",
    (pid) =>
      Effect.gen(function* () {
        expect(
          yield* isTaskProcessAlive({ pid, startTime: "92834" }).pipe(
            Effect.provideService(FileSystem.FileSystem, procFixture({ files: {} })),
            Effect.provideService(HostProcess.Platform, "linux"),
          ),
        ).toBe(false);
      }),
  );

  it.effect("finds nothing if the slice no longer has a cgroup", () =>
    Effect.gen(function* () {
      expect(yield* find(procFixture({ directories: { [cgroup]: undefined } }))).toEqual([]);
    }),
  );

  it.effect("does not combine an fd target with a reused process identity", () =>
    Effect.gen(function* () {
      const fs = procFixture();
      let reads = 0;
      const found = yield* find({
        ...fs,
        readFileString: (path) =>
          path === "/proc/42/stat" && ++reads === 2
            ? Effect.succeed(stat.replace("92834", "92835"))
            : fs.readFileString(path),
      });
      expect(found).toEqual([]);
    }),
  );

  it.effect("does not claim a matching PID that has left the scope during discovery", () =>
    Effect.gen(function* () {
      const fs = procFixture();
      let reads = 0;
      const found = yield* find({
        ...fs,
        readFileString: (path) =>
          path === procs && ++reads > 1 ? Effect.succeed("") : fs.readFileString(path),
      });
      expect(found).toEqual([]);
    }),
  );

  it.effect.each(["", "relative/claude-x"])("does not scan with an invalid task root %j", (root) =>
    Effect.gen(function* () {
      expect(yield* find(procFixture({ directories: {}, files: {}, links: {} }), root)).toEqual([]);
    }),
  );

  it.effect.each(["", "--all.slice", "/something/../owned.slice"])(
    "does not scan with an invalid slice %j",
    (invalidSlice) =>
      Effect.gen(function* () {
        expect(
          yield* findClaudeTaskProcesses({ taskRoot, slice: invalidSlice }).pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              procFixture({ directories: {}, files: {}, links: {} }),
            ),
            Effect.provideService(HostProcess.Platform, "linux"),
          ),
        ).toEqual([]);
      }),
  );

  it.effect("reports an unscoped match without a scope unit", () =>
    Effect.gen(function* () {
      const found = yield* findClaudeTaskProcesses({ taskRoot }).pipe(
        Effect.provideService(
          FileSystem.FileSystem,
          procFixture({
            directories: { "/proc": ["sys", "42"] },
            files: { "/proc/42/stat": stat },
          }),
        ),
        Effect.provideService(HostProcess.Platform, "linux"),
      );
      expect(found).toEqual([
        {
          pid: 42,
          startTime: "92834",
          sessionId: "session-a",
          taskId: "task-b",
          outputPath,
          scopeUnit: undefined,
        },
      ]);
    }),
  );

  it.effect("returns empty and false when /proc is unavailable", () =>
    Effect.gen(function* () {
      const fileSystem = procFixture({
        hasProc: false,
        directories: {},
        files: { "/proc/42/stat": undefined },
        links: {},
      });
      expect(yield* find(fileSystem)).toEqual([]);
      expect(
        yield* isTaskProcessAlive({ pid: 42, startTime: "92834" }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(HostProcess.Platform, "linux"),
        ),
      ).toBe(false);
    }),
  );
});
