// oxlint-disable-next-line effecttsgo/node-builtin-import -- observes the children the launcher spawns with Node built-ins.
import type * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the free-space probe is a plain Promise callback.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- models the service manager reading disk through the launcher's Promise callback.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import { SERVER_EXIT_CODE_STATE_DIR_OWNED } from "@t3tools/contracts/desktopBootstrap";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

import {
  renderBootServicePlist,
  renderBootServiceTask,
  renderBootServiceUnit,
} from "./cloud/bootService.ts";
import {
  type BackupSpaceProbe,
  countExtents,
  databaseBackupBlocker,
  Launcher,
  main,
  readServiceEnvironment,
  readServiceState,
  registerServiceTask,
  serviceLauncherIsRunning,
  serviceLauncherIsServing,
  serviceLauncherLockPath,
  stateDirOwned,
  writeServiceState,
} from "./serviceLauncher.ts";
import {
  compareExactServiceVersions,
  decodeServiceLauncherContext,
  decodeServiceLauncherParentMessage,
  isExactServiceVersion,
  decodeServiceUnit,
  disabledServiceTask,
  parseServiceState,
  SERVICE_ENV_FILE,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_RESTART_PENDING_FILE,
  SERVICE_STOP_MARKER_FILE,
} from "./cloud/serviceProtocol.ts";

const spawnedChildren = vi.hoisted((): Array<NodeChildProcess.ChildProcess> => []);
const spawnHook = vi.hoisted(() => ({
  current: undefined as ((child: NodeChildProcess.ChildProcess) => void) | undefined,
}));

const verificationCopy = vi.hoisted(() => ({ destination: undefined as string | undefined }));

const slowRm = vi.hoisted(() => ({
  path: undefined as string | undefined,
  started: undefined as (() => void) | undefined,
  wait: undefined as Promise<void> | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  const rm: typeof actual.rm = async (path, options) => {
    if (path === slowRm.path) {
      slowRm.started?.();
      await slowRm.wait;
    }
    return actual.rm(path, options);
  };
  return { ...actual, rm };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeChildProcess>();
  const spawn = (...args: Parameters<typeof actual.spawn>) => {
    const child = actual.spawn(...args);
    spawnedChildren.push(child);
    spawnHook.current?.(child);
    return child;
  };
  const execFile = new Proxy(actual.execFile, {
    apply(target, receiver, args: Parameters<typeof actual.execFile>) {
      const [file, commandArgs, , callback] = args;
      if (
        verificationCopy.destination !== undefined &&
        file === "cp" &&
        commandArgs?.at(-1) === verificationCopy.destination
      ) {
        queueMicrotask(() => callback?.(new Error("Use the Node copy fallback"), "", ""));
        return new actual.ChildProcess();
      }
      return Reflect.apply(target, receiver, args);
    },
  });
  return { ...actual, spawn: spawn as typeof actual.spawn, execFile };
});

const interceptVerificationCopy = (
  destination: string,
  intercept: (copy: () => Promise<void>) => Promise<void>,
) => {
  const copyFile = NodeFSP.copyFile;
  const spy = vi
    .spyOn(NodeFSP, "copyFile")
    .mockImplementation((source, target, mode) =>
      target === destination
        ? intercept(() => copyFile(source, target, mode))
        : copyFile(source, target, mode),
    );
  verificationCopy.destination = destination;
  return () => {
    verificationCopy.destination = undefined;
    spy.mockRestore();
  };
};

const writeSparseFile = (filePath: string, size: number) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    yield* fileSystem.writeFileString(filePath, "");
    yield* fileSystem.truncate(filePath, size);
  });

function seedDatabase(filePath: string): Uint8Array {
  {
    using db = new NodeSqlite.DatabaseSync(filePath);
    db.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE entries (id INTEGER PRIMARY KEY, payload TEXT NOT NULL);
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000)
      INSERT INTO entries (payload) SELECT 'before the update ' || i FROM n;
    `);
  }
  return Uint8Array.from(NodeFS.readFileSync(filePath));
}

it("accepts only exact semantic versions", () => {
  for (const version of ["0.0.0", "1.2.3", "1.2.3-alpha.1", "1.2.3-0", "1.2.3+001"]) {
    assert.isTrue(isExactServiceVersion(version), version);
  }
  for (const version of ["latest", "01.2.3", "1.2.3-01", "1.2.3-alpha..1", "1.2.3+."]) {
    assert.isFalse(isExactServiceVersion(version), version);
  }
});

it("orders exact semantic versions without treating build metadata as precedence", () => {
  assert.equal(compareExactServiceVersions("1.2.3", "1.2.3"), 0);
  assert.equal(compareExactServiceVersions("1.2.4", "1.2.3"), 1);
  assert.equal(compareExactServiceVersions("2.0.0-alpha.1", "2.0.0-alpha.2"), -1);
  assert.equal(compareExactServiceVersions("2.0.0-alpha.2", "2.0.0-alpha.beta"), -1);
  assert.equal(compareExactServiceVersions("2.0.0-alpha-beta", "2.0.0-alpha-alpha"), 1);
  assert.equal(compareExactServiceVersions("2.0.0", "2.0.0-rc.1"), 1);
  assert.equal(compareExactServiceVersions("2.0.0+one", "2.0.0+two"), 0);
});

it("rejects contradictory service state", () => {
  assert.isUndefined(
    parseServiceState(
      JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "0.0.31",
        update: {
          id: "update-1",
          fromVersion: "0.0.30",
          targetVersion: "0.0.32",
          dbPath: "/tmp/state.sqlite",
          status: "pending",
        },
      }),
    ),
  );

  assert.isUndefined(
    parseServiceState(
      JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "update-3",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          status: "pending",
        },
      }),
    ),
  );

  assert.isUndefined(
    parseServiceState(
      JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "update-2",
          fromVersion: "1.0.0",
          targetVersion: "0.9.0",
          dbPath: "/tmp/state.sqlite",
          status: "pending",
        },
      }),
    ),
  );
});

const unitPlan = (root: string, version: string) => ({
  program: [`${root}/runtime/versions/${version}/t3`, "__service-launcher"],
  baseDir: root,
  logPath: `${root}/logs/boot-service.log`,
  unitPath: `${root}/unit/t3code.service`,
});

const writeFakeRuntime = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  versionDir: string,
  childSource: string,
) =>
  Effect.gen(function* () {
    const entryPath = path.join(versionDir, "t3");
    yield* fs.makeDirectory(versionDir, { recursive: true });
    yield* fs.writeFileString(entryPath, `#!${process.execPath}\n${childSource}`);
    yield* fs.chmod(entryPath, 0o755);
    yield* fs.writeFileString(
      path.join(versionDir, ".install-complete"),
      `${path.basename(versionDir)}\n`,
    );
    return entryPath;
  });

const runLauncher = async (root: string) => {
  vi.stubEnv("T3CODE_HOME", root);
  try {
    await main();
  } finally {
    vi.unstubAllEnvs();
  }
};

const fakeServiceUnit = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
  version: string,
  render = renderBootServiceUnit,
) =>
  Effect.gen(function* () {
    const plan = unitPlan(root, version);
    yield* fs.makeDirectory(path.dirname(plan.unitPath), { recursive: true });
    const contents = render(plan);
    yield* fs.writeFileString(plan.unitPath, contents);
    const unit = {
      path: plan.unitPath,
      reloads: 0,
      loadedContents: contents,
      failReload: false,
      reload: async () => {
        unit.reloads += 1;
        if (unit.failReload) throw new Error("daemon-reload failed");
        unit.loadedContents = await NodeFSP.readFile(unit.path, "utf8");
      },
    };
    return unit;
  });

it.layer(NodeServices.layer)("service state persistence", (it) => {
  it.effect.each([
    "startup",
    "log write fails",
    "home probe error",
    "database probe error",
    "pending update",
    "update handoff",
    "trial exit",
    "verification copy full",
    "failed trial start",
    "stop",
  ] as const)("waits for disk recovery during %s without losing the update lifecycle", (scenario) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-disk-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "statev2.sqlite");
      let backupPath = path.join(root, "runtime", "db-backup", "disk-update");
      const verificationFull = scenario === "verification copy full";
      const trialExits = scenario === "trial exit" || verificationFull;
      const pending = {
        id: "disk-update",
        fromVersion: "1.0.0",
        targetVersion: "1.1.0",
        dbPath: databasePath,
        status: "pending" as const,
      };
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      const original = seedDatabase(databasePath);
      const originalPath = path.join(root, "original.sqlite");
      yield* fs.writeFile(originalPath, original);
      const childSource = `
const fs = require("node:fs");
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  if (context.childVersion !== context.update.targetVersion) throw new Error("wrong trial version");
  if (!fs.readFileSync(${JSON.stringify(path.dirname(backupPath))} + "/" + context.update.id + "/database").equals(fs.readFileSync(${JSON.stringify(originalPath)}))) {
    throw new Error("missing original backup");
  }
  if (${trialExits}) {
    fs.writeFileSync(context.update.dbPath, "migrated");
    process.on("message", () => process.exit(1));
    process.send("migrated");
  } else {
    process.send({ type: "prepared", updateId: context.update.id });
    process.on("message", (message) => {
      if (message.type === "committed") process.send("ready");
    });
  }
} else if (${JSON.stringify(scenario)} === "update handoff" && context.update === undefined) {
  process.on("message", (message) => {
    if (message.type === "update-accepted") process.send("exiting");
    if (message === "exit") process.exit(0);
  });
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
} else {
  process.send("ready");
}
setInterval(() => {}, 1_000);
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          ...([
            "startup",
            "log write fails",
            "home probe error",
            "database probe error",
            "update handoff",
            "stop",
          ].includes(scenario)
            ? {}
            : { update: pending }),
        }),
      );
      const pendingStateBytes = yield* fs.readFile(statePath);
      let low = [
        "startup",
        "log write fails",
        "home probe error",
        "database probe error",
        "pending update",
        "stop",
      ].includes(scenario);
      let recovered = false;
      const blocked = Promise.withResolvers<string>();
      const ready = Promise.withResolvers<void>();
      const probing = Promise.withResolvers<void>();
      const capacityResult = Promise.withResolvers<void>();
      let verificationCopies = 0;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.useFakeTimers({
            toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"],
          });
        }),
        () => Effect.sync(() => vi.useRealTimers()),
      );
      if (verificationFull) {
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            interceptVerificationCopy(
              path.join(`${backupPath}.verify`, "database"),
              async (copy) => {
                verificationCopies++;
                if (!recovered) {
                  low = true;
                  throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
                }
                await copy();
              },
            ),
          ),
          (restoreCopy) => Effect.sync(restoreCopy),
        );
      }
      let spawnCount = 0;
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          backupSpaceProbe: { readFreeBytes: () => Promise.resolve(1024 ** 4) },
          readStartFreeBytes: async (directory) => {
            if (scenario === "stop" && directory === root) {
              probing.resolve();
              await capacityResult.promise;
            }
            if (
              (scenario === "home probe error" && directory === root) ||
              (scenario === "database probe error" && directory === path.dirname(databasePath))
            ) {
              throw new Error("statfs unavailable");
            }
            if (scenario === "failed trial start" && !recovered && NodeFS.existsSync(backupPath)) {
              low = true;
            }
            return low ? 0 : 1024 ** 4;
          },
          writeLog: (line) => {
            if (line.includes("Waiting for free space")) {
              blocked.resolve(line);
              if (scenario === "log write fails") {
                throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
              }
            } else if (verificationFull && line.includes("Refused to restore")) {
              blocked.resolve(line);
            }
          },
          onChildSpawn: (child) => {
            spawnCount += 1;
            child.on("message", (message) => {
              if (message === "ready") ready.resolve();
              if (message === "migrated" || message === "exiting") {
                if (!verificationFull) low = true;
                child.send("exit");
              }
            });
          },
        },
      );
      const running = launcher.run();
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await launcher.stop("SIGTERM");
          await running;
        }),
      );
      if (scenario === "stop") {
        yield* Effect.promise(() => probing.promise);
        const stopping = launcher.stop("SIGTERM");
        capacityResult.resolve();
        yield* Effect.promise(() => stopping);
        yield* Effect.promise(() => running);
        assert.equal(spawnCount, 0);
        assert.equal(vi.getTimerCount(), 0);
        return;
      }
      const blockedLine = yield* Effect.promise(() =>
        Promise.race([blocked.promise, ready.promise, running]),
      );
      assert.equal(spawnCount, trialExits || scenario === "update handoff" ? 1 : 0);
      if (scenario === "update handoff") {
        const state = yield* Effect.promise(() => readServiceState(statePath));
        backupPath = path.join(root, "runtime", "db-backup", state.update!.id);
      }
      assert.equal(yield* fs.exists(backupPath), trialExits || scenario === "failed trial start");
      if (trialExits) assert.equal(yield* fs.readFileString(databasePath), "migrated");
      if (verificationFull) {
        assert.include(blockedLine ?? "", "Waiting for free space before retrying");
        assert.include(blockedLine ?? "", backupPath);
        assert.equal(verificationCopies, 1);
        assert.equal(vi.getTimerCount(), 1);
        assert.deepEqual(yield* fs.readFile(statePath), pendingStateBytes);
        assert.deepEqual(yield* fs.readDirectory(path.dirname(backupPath)), [pending.id]);
        assert.deepEqual(yield* fs.readDirectory(backupPath), ["database"]);
        assert.deepEqual(yield* fs.readFile(path.join(backupPath, "database")), original);

        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
        assert.equal(verificationCopies, 1);
        assert.equal(spawnCount, 1);
      }
      if (scenario === "failed trial start") {
        yield* fs.remove(path.join(root, "runtime", "versions", "1.1.0"), { recursive: true });
      }
      low = false;
      recovered = true;
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
      yield* Effect.promise(() => Promise.race([ready.promise, running]));
      // Stopping drains the queue, including the backup drop that follows the "committed" reply.
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(
        state.activeVersion,
        ["pending update", "update handoff"].includes(scenario) ? "1.1.0" : "1.0.0",
      );
      assert.equal(
        state.update?.status,
        {
          startup: undefined,
          "log write fails": undefined,
          "home probe error": undefined,
          "database probe error": undefined,
          "pending update": "committed",
          "update handoff": "committed",
          "trial exit": "rolled-back",
          "verification copy full": "rolled-back",
          "failed trial start": "failed",
        }[scenario],
      );
      assert.deepEqual(yield* fs.readFile(databasePath), original);
      assert.isFalse(yield* fs.exists(backupPath));
      assert.equal(
        yield* fs.exists(`${backupPath}.retained`),
        trialExits || scenario === "failed trial start",
      );
      if (verificationFull) {
        assert.equal(verificationCopies, 2);
        assert.equal(spawnCount, 2);
        assert.deepEqual(yield* fs.readDirectory(path.dirname(backupPath)), [
          `${pending.id}.retained`,
        ]);
      }
    }),
  );

  it.effect(
    "loads optional service.env literally without changing inherited or managed variables",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-env-" });
        const inherited = Object.freeze({
          PATH: "inherited-path",
          T3CODE_HOME: root,
          T3_BOOT_SERVICE_UNIT: "managed-unit",
          T3_SERVICE_LAUNCHER_CONTEXT: "managed-context",
          T3CODE_PORT: "ambient",
        });
        assert.deepEqual(
          yield* Effect.promise(() => readServiceEnvironment(root, inherited)),
          inherited,
        );
        yield* fs.writeFileString(
          path.join(root, SERVICE_ENV_FILE),
          [
            "# service configuration",
            "export T3CODE_PORT=1234 # inline comment",
            'T3CODE_TOKEN="literal $HOME ${USER} $(whoami) # token"',
            'MULTILINE="first\nsecond"',
            "EMPTY=",
            "PATH=/bad",
            "Path=/bad",
            "T3CODE_HOME=/bad",
            "t3code_home=/bad",
            "T3_BOOT_SERVICE_UNIT=bad",
            "t3_boot_service_unit=bad",
            "T3_SERVICE_LAUNCHER_CONTEXT=bad",
            "t3_service_launcher_context=bad",
          ].join("\n"),
        );
        assert.deepEqual(yield* Effect.promise(() => readServiceEnvironment(root, inherited)), {
          ...inherited,
          T3CODE_PORT: "1234",
          T3CODE_TOKEN: "literal $HOME ${USER} $(whoami) # token",
          MULTILINE: "first\nsecond",
          EMPTY: "",
        });
      }),
  );

  it.effect("registers its task again without enabling one the CLI disabled", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-task-" });
      const unitPath = path.join(root, "t3code-task.xml");
      const unit = renderBootServiceTask(unitPlan(root, "1.1.0"), {
        userId: "PC\\theo",
        homeDir: "C:\\Users\\theo",
        conhostPath: "conhost.exe",
      });
      yield* fs.writeFileString(unitPath, unit);
      // Task Scheduler's copy: `t3 doctor` disabled it to keep the service stopped.
      let task = disabledServiceTask(unit.replace("1.1.0", "1.0.0"));
      const schtasks = async (...args: ReadonlyArray<string>) => {
        if (args[0] === "/Create") task = decodeServiceUnit(await NodeFSP.readFile(args[2] ?? ""));
        return { stdout: task };
      };

      yield* Effect.promise(() => registerServiceTask(unitPath, "t3code-PC-theo", schtasks));
      assert.equal(task, disabledServiceTask(unit));
      assert.deepEqual(yield* fs.readDirectory(root), ["t3code-task.xml"]);

      task = unit.replace("1.1.0", "1.0.0");
      yield* Effect.promise(() => registerServiceTask(unitPath, "t3code-PC-theo", schtasks));
      assert.equal(task, unit);
    }),
  );

  it.effect("finds its unit through the manager's environment, not service.env", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-unit-" });
      const home = path.join(root, "home");
      const unitPath = path.join(home, "Library", "LaunchAgents", "t3code.plist");
      const render = (version: string) =>
        renderBootServicePlist(unitPlan(root, version), { homeDir: home, environmentPath: "" });
      yield* fs.makeDirectory(path.dirname(unitPath), { recursive: true });
      yield* fs.writeFileString(unitPath, render("1.0.0"));
      // The server may run with another HOME; the launch agent still lives in the manager's.
      yield* fs.writeFileString(path.join(root, SERVICE_ENV_FILE), "HOME=/elsewhere\n");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.1.0"),
        "process.exit(0);\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(path.join(root, "runtime", "service-state.json"), {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.1.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            status: "committed",
          },
        }),
      );
      vi.stubEnv("HOME", home);
      vi.stubEnv("T3_BOOT_SERVICE_UNIT", "t3code.plist");

      yield* Effect.promise(() =>
        expect(runLauncher(root)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );

      assert.equal(
        yield* fs.readFileString(unitPath),
        renderBootServicePlist(
          {
            ...unitPlan(root, "1.1.0"),
            program: [`${root}/runtime/launcher/t3`, "__service-launcher"],
          },
          { homeDir: home, environmentPath: "" },
        ),
      );
    }),
  );

  it.effect(
    "repoints the systemd unit the manager loads when environment.d moves XDG_CONFIG_HOME",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-xdg-" });
        const home = path.join(root, "home");
        const managerUnitDir = path.join(home, ".config", "systemd", "user");
        const unitPath = path.join(managerUnitDir, "t3code.service");
        const render = (version: string) =>
          renderBootServiceUnit({ ...unitPlan(root, version), unitPath });
        yield* fs.makeDirectory(managerUnitDir, { recursive: true });
        yield* fs.writeFileString(unitPath, render("1.0.0"));
        // Fake manager: busctl reports the unit search path, systemctl reloads.
        const bin = path.join(root, "bin");
        yield* fs.makeDirectory(bin, { recursive: true });
        const unitPathJson = JSON.stringify({
          type: "as",
          data: [`${managerUnitDir}.control`, managerUnitDir, "/usr/lib/systemd/user"],
        });
        yield* fs.writeFileString(
          path.join(bin, "busctl"),
          `#!/bin/sh\nprintf '%s\\n' '${unitPathJson}'\n`,
        );
        yield* fs.writeFileString(
          path.join(bin, "systemctl"),
          `#!/bin/sh\n[ "$*" = "--user daemon-reload" ] && echo reload >> '${path.join(root, "reloads")}'\n`,
        );
        yield* fs.chmod(path.join(bin, "busctl"), 0o755);
        yield* fs.chmod(path.join(bin, "systemctl"), 0o755);
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.1.0"),
          "process.exit(0);\n",
        );
        yield* Effect.promise(() =>
          writeServiceState(path.join(root, "runtime", "service-state.json"), {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.1.0",
            update: {
              id: "update-1",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              status: "committed",
            },
          }),
        );
        vi.stubEnv("PATH", bin);
        vi.stubEnv("HOME", home);
        // environment.d changes what services inherit, not where the manager reads units.
        vi.stubEnv("XDG_CONFIG_HOME", path.join(home, "service-config"));
        vi.stubEnv("T3_BOOT_SERVICE_UNIT", "t3code.service");

        yield* Effect.promise(() =>
          expect(runLauncher(root)).rejects.toThrow("Active child exited unexpectedly (0)."),
        );

        assert.equal(yield* fs.readFileString(unitPath), render("1.1.0"));
        assert.equal(yield* fs.readFileString(path.join(root, "reloads")), "reload\n");
      }),
  );

  it.effect("keeps the service manager's append log bounded when it starts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-log-" });
      const home = path.join(root, "home");
      const unitPath = path.join(home, "Library", "LaunchAgents", "t3code.plist");
      const plan = unitPlan(root, "1.0.0");
      yield* fs.makeDirectory(path.dirname(unitPath), { recursive: true });
      yield* fs.writeFileString(
        unitPath,
        renderBootServicePlist(plan, { homeDir: home, environmentPath: "" }),
      );
      const oversized = 64 * 1024 * 1024;
      yield* fs.makeDirectory(path.dirname(plan.logPath), { recursive: true });
      yield* fs.writeFileString(plan.logPath, "");
      yield* fs.truncate(plan.logPath, oversized);
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        "process.exit(0);\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(path.join(root, "runtime", "service-state.json"), {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      vi.stubEnv("HOME", home);
      vi.stubEnv("T3_BOOT_SERVICE_UNIT", "t3code.plist");

      yield* Effect.promise(() =>
        expect(runLauncher(root)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );

      const { size } = yield* fs.stat(plan.logPath);
      expect(Number(size)).toBeLessThan(oversized);
    }),
  );

  it.effect("adopts a legacy install record without rewriting it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-migrate-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const activeVersion = "0.0.43-nightly.20260919.1962+build.1";
      const versionDir = path.join(root, "runtime", "versions", activeVersion);
      yield* writeFakeRuntime(
        fs,
        path,
        versionDir,
        `
import { writeFileSync } from "node:fs";
writeFileSync(new URL("./started", import.meta.url), "");
process.exit(0);
`,
      );
      const legacyContents = `{ "protocol": 2, "activeVersion": "${activeVersion}" }`;
      yield* fs.writeFileString(statePath, legacyContents);
      const restartPending = path.join(root, "runtime", ".restart-pending");
      yield* fs.writeFileString(restartPending, `${activeVersion}\n`);

      yield* Effect.promise(() =>
        expect(runLauncher(root)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );

      assert.isTrue(yield* fs.exists(path.join(versionDir, "started")));
      assert.isFalse(yield* fs.exists(restartPending));
      assert.equal(yield* fs.readFileString(statePath), legacyContents);
    }),
  );

  it.effect("starts the runtime in a RuCode home whose name ends in a space", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-space-" });
      const root = path.join(parent, "T3 data ");
      const versionDir = path.join(root, "runtime", "versions", "1.0.0");
      yield* writeFakeRuntime(
        fs,
        path,
        versionDir,
        `
import { writeFileSync } from "node:fs";
writeFileSync(new URL("./started", import.meta.url), "");
process.exit(0);
`,
      );
      yield* fs.writeFileString(
        path.join(root, "runtime", "service-state.json"),
        JSON.stringify({ protocol: 4, activeVersion: "1.0.0" }),
      );

      yield* Effect.promise(() =>
        expect(runLauncher(root)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );

      assert.isTrue(yield* fs.exists(path.join(versionDir, "started")));
    }),
  );

  it.effect("starts the installed runtime when the service state file is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-no-state-" });
      const versionDir = (version: string) => path.join(root, "runtime", "versions", version);
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          versionDir(version),
          `
import { writeFileSync } from "node:fs";
writeFileSync(new URL("./started", import.meta.url), "");
process.exit(0);
`,
        );
      }
      // The launch agent runs the fixed launcher copy; 1.1.0 is only staged.
      const plistPath = path.join(root, "Library", "LaunchAgents", "t3code.plist");
      yield* fs.makeDirectory(path.dirname(plistPath), { recursive: true });
      yield* fs.writeFileString(
        plistPath,
        renderBootServicePlist(
          {
            ...unitPlan(root, "1.0.0"),
            program: [`${root}/runtime/launcher/t3`, "__service-launcher"],
          },
          { homeDir: root, environmentPath: "/usr/bin" },
        ),
      );
      yield* fs.makeDirectory(path.join(root, "runtime", "launcher"), { recursive: true });
      yield* fs.writeFileString(
        path.join(root, "runtime", "launcher", ".install-complete"),
        "1.0.0\n",
      );
      vi.stubEnv("HOME", root);
      vi.stubEnv("T3_BOOT_SERVICE_UNIT", "t3code.plist");

      yield* Effect.promise(() =>
        expect(runLauncher(root)).rejects.toThrow("Active child exited unexpectedly (0)."),
      );

      assert.isTrue(yield* fs.exists(path.join(versionDir("1.0.0"), "started")));
      assert.isFalse(yield* fs.exists(path.join(versionDir("1.1.0"), "started")));
    }),
  );

  it.effect("refuses non-install legacy documents without rewriting or spawning", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-reject-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const versionDir = path.join(root, "runtime", "versions", "1.0.0");
      yield* writeFakeRuntime(
        fs,
        path,
        versionDir,
        `
import { writeFileSync } from "node:fs";
writeFileSync(new URL("./started", import.meta.url), "");
process.exit(0);
`,
      );
      const legacy = { protocol: 2, activeVersion: "1.0.0" };
      for (const contents of [
        JSON.stringify({
          ...legacy,
          update: {
            id: "u",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: "/tmp/state.sqlite",
            status: "pending",
          },
        }),
        JSON.stringify({ ...legacy, update: null }),
        JSON.stringify({ ...legacy, extra: true }),
        JSON.stringify({ ...legacy, protocol: 1 }),
        JSON.stringify({ ...legacy, protocol: 5 }),
        JSON.stringify({ ...legacy, activeVersion: "latest" }),
        "{ invalid JSON",
      ]) {
        yield* fs.writeFileString(statePath, contents);
        yield* Effect.promise(() =>
          expect(runLauncher(root)).rejects.toThrow("Service state is invalid or unsupported."),
        );
        assert.equal(yield* fs.readFileString(statePath), contents);
        assert.isFalse(yield* fs.exists(path.join(versionDir, "started")));
      }
    }),
  );

  it.effect("refuses a legacy state whose runtime is missing without rewriting or spawning", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-layout-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const contents = '{ "protocol": 2, "activeVersion": "1.0.0" }';
      yield* fs.makeDirectory(path.dirname(statePath), { recursive: true });
      yield* fs.writeFileString(statePath, contents);
      const childCount = spawnedChildren.length;

      yield* Effect.promise(() =>
        expect(runLauncher(root)).rejects.toThrow(
          "Selected t3@1.0.0 runtime is missing or incomplete.",
        ),
      );
      assert.equal(yield* fs.readFileString(statePath), contents);
      assert.equal(spawnedChildren.length, childCount);
    }),
  );

  it.effect("a fresh launcher clears a restart deferred by t3 update", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-restart-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const restartPending = path.join(root, "runtime", SERVICE_RESTART_PENDING_FILE);
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        "setInterval(() => {}, 1_000);\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const run = () =>
        Effect.gen(function* () {
          const launcher = new Launcher(
            root,
            yield* Effect.promise(() => readServiceState(statePath)),
          );
          const running = launcher.run();
          yield* Effect.promise(() => launcher.stop("SIGTERM"));
          yield* Effect.promise(() => running);
        });

      yield* fs.writeFileString(restartPending, "1.0.1\n");
      yield* run();
      assert.isTrue(yield* fs.exists(restartPending));

      yield* fs.writeFileString(restartPending, "1.0.0\n");
      yield* run();
      assert.isFalse(yield* fs.exists(restartPending));
    }),
  );

  it.effect.each([
    { unitVersion: "1.0.0", replacement: "an intentional downgrade" },
    { unitVersion: "1.2.0", replacement: "another RuCode home" },
  ])(
    "recovers a rolled-back update with unit $unitVersion and preserves $replacement",
    ({ unitVersion, replacement }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-repoint-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.1.0"),
          "setInterval(() => {}, 1_000);\n",
        );
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.1.0",
            update: {
              id: "update-1",
              fromVersion: "1.1.0",
              targetVersion: "1.2.0",
              status: "rolled-back",
            },
          }),
        );
        const unit = yield* fakeServiceUnit(fs, path, root, unitVersion);
        const expected = renderBootServiceUnit(
          unitPlan(root, unitVersion === "1.0.0" ? "1.1.0" : unitVersion),
        );
        const createLauncher = Effect.gen(function* () {
          return new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)), {
            serviceUnit: unit,
          });
        });
        const run = (launcher: Launcher) =>
          Effect.gen(function* () {
            const running = launcher.run();
            yield* Effect.promise(() => launcher.stop("SIGTERM"));
            yield* Effect.promise(() => running);
          });

        yield* run(yield* createLauncher);
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(unit.loadedContents, expected);

        yield* run(yield* createLauncher);
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(unit.loadedContents, expected);

        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.1.0",
            update: {
              id: "update-2",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              status: "committed",
            },
          }),
        );
        const staleLauncher = yield* createLauncher;
        // A local install can replace the selection or service owner without stopping this launcher.
        const selectedRoot =
          replacement === "another RuCode home" ? path.join(root, "other-home") : root;
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(selectedRoot, "runtime", "versions", "1.0.0"),
          "setInterval(() => {}, 1_000);\n",
        );
        const selectedStatePath = path.join(selectedRoot, "runtime", "service-state.json");
        yield* Effect.promise(() =>
          writeServiceState(selectedStatePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );
        const selectedUnit = renderBootServiceUnit({
          ...unitPlan(selectedRoot, "1.0.0"),
          unitPath: unit.path,
        });
        yield* fs.writeFileString(unit.path, selectedUnit);
        yield* Effect.promise(() => unit.reload());
        const oldHomeState = yield* fs.readFileString(statePath);
        const selectedState = yield* fs.readFileString(selectedStatePath);

        yield* run(staleLauncher);
        assert.equal(yield* fs.readFileString(statePath), oldHomeState);
        assert.equal(yield* fs.readFileString(selectedStatePath), selectedState);
        assert.equal(yield* fs.readFileString(unit.path), selectedUnit, replacement);
        assert.equal(unit.loadedContents, selectedUnit, replacement);
      }),
  );

<<<<<<< ours
  it.effect("repoints a unit that names this RuCode home through a symlink", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-alias-" });
      const alias = path.join(root, "alias");
      yield* fs.symlink(root, alias);
      const statePath = path.join(root, "runtime", "service-state.json");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.1.0"),
        "setInterval(() => {}, 1_000);\n",
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.1.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            status: "committed",
          },
        }),
      );
      const unit = yield* fakeServiceUnit(fs, path, alias, "1.0.0");
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          serviceUnit: unit,
        },
      );
      const running = launcher.run();
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);

      assert.equal(
        yield* fs.readFileString(unit.path),
        renderBootServiceUnit(unitPlan(alias, "1.1.0")),
      );
    }),
  );

  it.effect(
    "waits without exiting and restarts once the other owner releases the RuCode home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-reclaim-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const ownerPath = path.join(root, "userdata", "server-owner.sqlite");
        yield* fs.makeDirectory(path.dirname(ownerPath), { recursive: true });
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.0.0"),
          [
            `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(ownerPath)});`,
            `try { db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;"); }`,
            `catch { process.exit(${SERVER_EXIT_CODE_STATE_DIR_OWNED}); }`,
            'process.send("owner");',
            "setInterval(() => {}, 1_000);",
          ].join("\n"),
        );
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );
        using otherOwner = new NodeSqlite.DatabaseSync(ownerPath);
        otherOwner.exec("BEGIN EXCLUSIVE;");
        const refused = Promise.withResolvers<void>();
        const owned = Promise.withResolvers<void>();
        let spawnCount = 0;
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          {
            stateDirOwnerPollMs: 10,
            writeLog: (line) => {
              if (line.includes("owns this RuCode home")) refused.resolve();
            },
            onChildSpawn: (child) => {
              spawnCount += 1;
              child.once("message", () => owned.resolve());
            },
||||||| base
  it.effect(
    "waits without exiting and restarts once the other owner releases the RuCode home",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-reclaim-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const ownerPath = path.join(root, "userdata", "server-owner.sqlite");
        yield* fs.makeDirectory(path.dirname(ownerPath), { recursive: true });
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", "1.0.0"),
          [
            `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(ownerPath)});`,
            `try { db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;"); }`,
            `catch { process.exit(${SERVER_EXIT_CODE_STATE_DIR_OWNED}); }`,
            'process.send("owner");',
            "setInterval(() => {}, 1_000);",
          ].join("\n"),
        );
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );
        using otherOwner = new NodeSqlite.DatabaseSync(ownerPath);
        otherOwner.exec("BEGIN EXCLUSIVE;");
        const refused = Promise.withResolvers<void>();
        const owned = Promise.withResolvers<void>();
        let spawnCount = 0;
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          {
            stateDirOwnerPollMs: 10,
            writeLog: (line) => {
              if (line.includes("owns this RuCode home")) refused.resolve();
            },
            onChildSpawn: (child) => {
              spawnCount += 1;
              child.once("message", () => owned.resolve());
            },
=======
  it.effect("waits without exiting and restarts once the other owner releases the RuCode home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-reclaim-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const ownerPath = path.join(root, "userdata", "server-owner.sqlite");
      yield* fs.makeDirectory(path.dirname(ownerPath), { recursive: true });
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.0.0"),
        [
          `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(ownerPath)});`,
          `try { db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;"); }`,
          `catch { process.exit(${SERVER_EXIT_CODE_STATE_DIR_OWNED}); }`,
          'process.send("owner");',
          "setInterval(() => {}, 1_000);",
        ].join("\n"),
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      using otherOwner = new NodeSqlite.DatabaseSync(ownerPath);
      otherOwner.exec("BEGIN EXCLUSIVE;");
      const refused = Promise.withResolvers<void>();
      const owned = Promise.withResolvers<void>();
      let spawnCount = 0;
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          stateDirOwnerPollMs: 10,
          writeLog: (line) => {
            if (line.includes("owns this RuCode home")) refused.resolve();
>>>>>>> theirs
          },
          onChildSpawn: (child) => {
            spawnCount += 1;
            child.once("message", () => owned.resolve());
          },
        },
      );
      let completed = false;
      const running = launcher.run().finally(() => {
        completed = true;
      });
      yield* Effect.promise(() => refused.promise);
      assert.isFalse(completed);
      // An idle launcher must not make an SSH launch wait for a server it is not starting.
      assert.isFalse(yield* Effect.promise(() => serviceLauncherIsServing(root)));
      otherOwner.close();
      yield* Effect.promise(() => owned.promise);
      assert.isTrue(yield* Effect.promise(() => serviceLauncherIsServing(root)));
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
      assert.strictEqual(spawnCount, 2);
    }),
  );

  it.effect(
    "keeps a pending update while owned and preserves the owner's writes after interrupted backup cleanup",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-reclaim-update-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const backupDir = path.join(root, "runtime", "db-backup", "update-1");
        const ownerPath = path.join(root, "userdata", "server-owner.sqlite");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const startsPath = path.join(root, "starts.log");
        yield* fs.makeDirectory(path.dirname(ownerPath), { recursive: true });
        seedDatabase(databasePath);
        yield* fs.writeFileString(`${databasePath}-wal`, "old WAL");
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            [
              `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(ownerPath)});`,
              `try { db.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;"); }`,
              `catch { process.exit(${SERVER_EXIT_CODE_STATE_DIR_OWNED}); }`,
              "const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);",
              `require("node:fs").appendFileSync(${JSON.stringify(startsPath)}, context.childVersion + "\\n");`,
              'if (context.update?.status === "pending") {',
              `  require("node:fs").writeFileSync(${JSON.stringify(databasePath)}, "migrated by failed trial");`,
              "  process.exit(1);",
              "}",
              'process.send("active");',
              "setInterval(() => {}, 1_000);",
            ].join("\n"),
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
            update: {
              id: "update-1",
              fromVersion: "1.0.0",
              targetVersion: "1.1.0",
              dbPath: databasePath,
              status: "pending",
            },
          }),
        );
        using otherOwner = new NodeSqlite.DatabaseSync(ownerPath);
        otherOwner.exec("BEGIN EXCLUSIVE;");
        const refused = Promise.withResolvers<void>();
        const active = Promise.withResolvers<void>();
        let interruptCleanup = true;
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          {
            stateDirOwnerPollMs: 10,
            writeLog: (line) => {
              if (line.includes("owns this RuCode home")) refused.resolve();
            },
            onChildSpawn: (child) => {
              child.on("message", (message) => {
                if (message === "active") active.resolve();
              });
            },
            // Interrupt recursive cleanup after it has removed only the main database.
            removeBackupStaging: async (stagingDir) => {
              if (interruptCleanup) {
                const main = path.join(stagingDir, "database");
                if (NodeFS.existsSync(main)) {
                  await NodeFSP.rm(main);
                  throw new Error("Interrupted backup cleanup");
                }
              }
              await NodeFSP.rm(stagingDir, { recursive: true, force: true });
            },
          },
        );
        const running = launcher.run();
        yield* Effect.promise(() => refused.promise);
        interruptCleanup = false;
        const idle = yield* Effect.promise(() => readServiceState(statePath));
        const backupPublished = yield* fs.exists(backupDir);
        const stagedWal = yield* fs.exists(path.join(`${backupDir}.staging`, "database-wal"));

        yield* fs.remove(`${databasePath}-wal`);
        {
          using db = new NodeSqlite.DatabaseSync(databasePath);
          db.exec("INSERT INTO entries (payload) VALUES ('written by the other owner')");
        }
        const original = yield* fs.readFile(databasePath);
        otherOwner.close();
        yield* Effect.promise(() => active.promise);
        yield* Effect.promise(() => launcher.stop("SIGTERM"));
        yield* Effect.promise(() => running);

        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.isFalse(backupPublished);
        assert.isTrue(stagedWal);
        assert.strictEqual(idle.activeVersion, "1.0.0");
        assert.strictEqual(idle.update?.status, "pending");
        assert.strictEqual(state.activeVersion, "1.0.0");
        assert.strictEqual(state.update?.status, "rolled-back");
        assert.strictEqual(yield* fs.readFileString(startsPath), "1.1.0\n1.0.0\n");
        assert.deepEqual(yield* fs.readFile(databasePath), original);
        assert.isFalse(yield* fs.exists(`${databasePath}-wal`));
      }),
  );

  it.effect("confirms a committed update before dropping its backup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-slow-discard-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const backupPath = path.join(root, "runtime", "db-backup", "update-1");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      // The trial gives the launcher 30 seconds to answer "prepared". A backup drop that
      // takes longer used to sit in front of that reply, so the trial exited and the
      // launcher started the new version a second time.
      const childSource = `
import { existsSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
let answered = false;
process.on("message", (message) => {
  if (message.type !== "committed" || answered) return;
  answered = true;
  process.send({ type: "confirms", backupPresent: [${JSON.stringify(backupPath)}, ${JSON.stringify(`${backupPath}.staging`)}].some((dir) => existsSync(dir)) });
});
setTimeout(() => {
  if (!answered) process.send({ type: "confirms", backupPresent: null });
}, 5_000);
process.send({ type: "prepared", updateId: context.update.id });
setInterval(() => {}, 1_000);
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* fs.makeDirectory(path.join(backupPath, "database"), { recursive: true });
      yield* fs.writeFileString(path.join(backupPath, "database", "state.sqlite"), "before trial");
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            status: "pending",
          },
        }),
      );
      const discardStarted = Promise.withResolvers<void>();
      const releaseDiscard = Promise.withResolvers<void>();
      const confirmed = Promise.withResolvers<boolean | null>();
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          slowRm.path = `${backupPath}.staging`;
          slowRm.started = () => discardStarted.resolve();
          slowRm.wait = releaseDiscard.promise;
          spawnHook.current = (child) =>
            child.on("message", (message) => {
              const confirms = message as { type?: unknown; backupPresent?: boolean | null };
              if (confirms.type === "confirms") confirmed.resolve(confirms.backupPresent ?? null);
            });
        }),
        () =>
          Effect.sync(() => {
            releaseDiscard.resolve();
            slowRm.path = undefined;
            slowRm.started = undefined;
            slowRm.wait = undefined;
            spawnHook.current = undefined;
          }),
      );
      const launcher = new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)));
      const running = launcher.run();
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          releaseDiscard.resolve();
          await launcher.stop("SIGTERM");
          await running;
        }),
      );
      yield* Effect.promise(() => discardStarted.promise);
      assert.isTrue(yield* Effect.promise(() => confirmed.promise));
      releaseDiscard.resolve();
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
      assert.isFalse(yield* fs.exists(backupPath));
    }),
  );

  it.effect("fails a pending update when its backup cannot be dropped while owned", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-stale-backup-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const ownerPath = path.join(root, "userdata", "server-owner.sqlite");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(ownerPath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before update");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", "1.1.0"),
        `process.exit(${SERVER_EXIT_CODE_STATE_DIR_OWNED});\n`,
      );
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            status: "pending",
          },
        }),
      );
      const refused = Promise.withResolvers<void>();
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            if (String(chunk).includes("owns this RuCode home")) refused.resolve();
            return true;
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const rename = NodeFSP.rename;
          const backupPath = path.join(root, "runtime", "db-backup", "update-1");
          return vi
            .spyOn(NodeFSP, "rename")
            .mockImplementation((from, to) =>
              from === backupPath
                ? Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }))
                : rename(from, to),
            );
        }),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );
      const launcher = new Launcher(root, yield* Effect.promise(() => readServiceState(statePath)));
      const running = launcher.run();
      yield* Effect.promise(() => refused.promise);
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);

      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.strictEqual(state.activeVersion, "1.0.0");
      assert.strictEqual(state.update?.status, "failed");
    }),
  );

  it.effect("treats the RuCode home as owned while the lock or a pre-lock server holds it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-owned-" });
      const stateDir = path.join(root, "userdata");
      const recordPath = path.join(stateDir, "server-runtime.json");
      yield* fs.makeDirectory(stateDir, { recursive: true });
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));

      using owner = new NodeSqlite.DatabaseSync(path.join(stateDir, "server-owner.sqlite"));
      owner.exec("BEGIN EXCLUSIVE;");
      assert.isTrue(yield* Effect.promise(() => stateDirOwned(root)));
      owner.close();

      const record = { version: 1, pid: process.pid, port: 1, origin: "", startedAt: "" };
      yield* fs.writeFileString(recordPath, JSON.stringify(record));
      assert.isTrue(yield* Effect.promise(() => stateDirOwned(root)));
      yield* fs.writeFileString(recordPath, JSON.stringify({ ...record, ownerId: "lock-aware" }));
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));
      // This process started after 1970, so its PID was reused since that record.
      yield* fs.writeFileString(
        recordPath,
        JSON.stringify({ ...record, startedAt: "1970-01-01T00:00:00Z" }),
      );
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));
      yield* fs.writeFileString(recordPath, JSON.stringify({ ...record, pid: 2 ** 22 + 1 }));
      assert.isFalse(yield* Effect.promise(() => stateDirOwned(root)));
    }),
  );

  const commitUpdate = (
    render = renderBootServiceUnit,
    missingUnit = false,
    legacyInstall = false,
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service 100% & <test>-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const activatedPath = path.join(root, "activated");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      const unit = yield* fakeServiceUnit(fs, path, root, "1.0.0", render);
      if (missingUnit) yield* fs.remove(unit.path);
      const childSource = `
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
assert.equal(context.protocol, ${SERVICE_LAUNCHER_PROTOCOL});
assert.equal(context.waitsForMigrations, true);
if (context.update?.status === "pending") {
  const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, "utf8"));
  assert.equal(state.activeVersion, "1.0.0");
  assert.equal(state.update.status, "pending");
  ${
    missingUnit
      ? `assert.equal(existsSync(${JSON.stringify(unit.path)}), false);`
      : `assert.equal(readFileSync(${JSON.stringify(unit.path)}, "utf8"), ${JSON.stringify(unit.loadedContents)});`
  }
  process.on("message", (message) => {
    if (message.type === "committed") {
      const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, "utf8"));
      assert.equal(state.protocol, ${SERVICE_LAUNCHER_PROTOCOL});
      assert.equal(state.activeVersion, "1.1.0");
      assert.equal(state.update.status, "committed");
      writeFileSync(${JSON.stringify(activatedPath)}, message.updateId);
      process.exit(0);
    }
  });
  process.send({ type: "prepared", updateId: context.update.id });
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(databasePath)} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      // The old CLI installs the new runtime but writes state with its own protocol.
      yield* fs.writeFileString(
        statePath,
        `${JSON.stringify(
          {
            protocol: legacyInstall ? 3 : SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          },
          null,
          2,
        )}\n`,
      );
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        { serviceUnit: unit },
      );
      const failure = yield* Effect.promise(() =>
        launcher.run().then(
          () => "launcher unexpectedly completed",
          (cause: unknown) => String(cause),
        ),
      );
      assert.include(failure, "Active child exited unexpectedly (0)");
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.1.0");
      assert.equal(state.update?.status, "committed");
      assert.equal(yield* fs.readFileString(activatedPath), state.update?.id);
      const recover = () =>
        Effect.gen(function* () {
          const fresh = new Launcher(
            root,
            yield* Effect.promise(() => readServiceState(statePath)),
            { serviceUnit: unit },
          );
          const running = fresh.run();
          yield* Effect.promise(() => fresh.stop("SIGTERM"));
          yield* Effect.promise(() => running);
        });
      return { fs, root, unit, recover };
    });

  it.effect.each([
    {
      name: "systemd after a protocol-3 local upgrade",
      render: renderBootServiceUnit,
      legacyInstall: true,
    },
    {
      name: "Task Scheduler",
      legacyInstall: false,
      render: (plan: Parameters<typeof renderBootServiceTask>[0]) =>
        renderBootServiceTask(
          { ...plan, program: [`${plan.program[0]}.exe`, "__service-launcher"] },
          { userId: "PC\\theo", homeDir: "C:\\Users\\theo", conhostPath: "conhost.exe" },
        ),
    },
  ])(
    "commits and repoints $name only after the trial reports prepared",
    ({ render, legacyInstall }) =>
      Effect.gen(function* () {
        const { fs, root, unit } = yield* commitUpdate(render, false, legacyInstall);
        const expected = render(unitPlan(root, "1.1.0"));
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(unit.loadedContents, expected);
        assert.equal(unit.reloads, 1);
      }),
  );

  // regression: #17225 a remote update moves a versioned launch agent onto the fixed launcher once
  it.effect("moves a versioned launch agent onto the fixed launcher when it commits", () =>
    Effect.gen(function* () {
      const render = (plan: Parameters<typeof renderBootServicePlist>[0]) =>
        renderBootServicePlist(plan, {
          homeDir: "/Users/test & <user>",
          environmentPath: "/usr/bin:/custom/runtime/versions/1.0.0",
        });
      const { fs, root, unit, recover } = yield* commitUpdate(render);
      const expected = render({
        ...unitPlan(root, "1.1.0"),
        program: [`${root}/runtime/launcher/t3`, "__service-launcher"],
      });
      assert.equal(yield* fs.readFileString(unit.path), expected);
      assert.equal(
        yield* fs.readFileString(`${root}/runtime/launcher/t3`),
        yield* fs.readFileString(`${root}/runtime/versions/1.1.0/t3`),
      );
      assert.equal(
        yield* fs.readFileString(`${root}/runtime/launcher/.install-complete`),
        "1.1.0\n",
      );
      yield* recover();
      assert.equal(yield* fs.readFileString(unit.path), expected);
    }),
  );

  // regression: #17225 the launch agent's program path must outlive a remote update
  it.effect("moves the launch agent's fixed launcher to the committed runtime", () =>
    Effect.gen(function* () {
      const render = (plan: Parameters<typeof renderBootServicePlist>[0]) =>
        renderBootServicePlist(
          { ...plan, program: [`${plan.baseDir}/runtime/launcher/t3`, "__service-launcher"] },
          { homeDir: "/Users/test", environmentPath: "/usr/bin" },
        );
      const { fs, root, unit } = yield* commitUpdate(render);
      assert.equal(yield* fs.readFileString(unit.path), render(unitPlan(root, "1.0.0")));
      assert.equal(
        yield* fs.readFileString(`${root}/runtime/launcher/t3`),
        yield* fs.readFileString(`${root}/runtime/versions/1.1.0/t3`),
      );
      assert.equal(
        yield* fs.readFileString(`${root}/runtime/launcher/.install-complete`),
        "1.1.0\n",
      );
    }),
  );

  it.effect(
    "keeps a durable commit through unit failure and retries a failed reload on restart",
    () =>
      Effect.gen(function* () {
        const { fs, root, unit, recover } = yield* commitUpdate(renderBootServiceUnit, true);
        assert.equal(unit.reloads, 0);
        const original = renderBootServiceUnit(unitPlan(root, "1.0.0"));
        const expected = renderBootServiceUnit(unitPlan(root, "1.1.0"));
        assert.equal(unit.loadedContents, original);
        yield* fs.writeFileString(unit.path, original);
        unit.failReload = true;
        yield* recover();
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(unit.reloads, 1);
        assert.equal(unit.loadedContents, original);

        unit.failReload = false;
        yield* recover();
        assert.equal(yield* fs.readFileString(unit.path), expected);
        assert.equal(unit.loadedContents, expected);
        assert.equal(unit.reloads, 2);
      }),
  );

  // regression: #59919 a trial still migrating at the prepared deadline was rolled back
  it.effect("keeps waiting past the prepared deadline while the trial reports migrating", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-migrating-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "statev2.sqlite");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "before trial");
      const childSource = `
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
const updateId = context.update?.id;
if (context.update?.status === "pending") {
  process.on("message", (message) => {
    if (message === "tick") {
      process.send({ type: "migrating", updateId });
      process.send("ticked");
    }
    if (message === "finish") process.send({ type: "prepared", updateId });
    if (message.type === "committed") process.send("ready");
  });
  process.send("trial");
} else {
  process.send("rolled back");
}
setInterval(() => {}, 1_000);
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "slow-migration",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath: databasePath,
            status: "pending",
          },
        }),
      );
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })),
        () => Effect.sync(() => vi.useRealTimers()),
      );
      let trial: { send: (message: string) => boolean } | undefined;
      let next = Promise.withResolvers<string>();
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          backupSpaceProbe: { readFreeBytes: () => Promise.resolve(1024 ** 4) },
          readStartFreeBytes: () => Promise.resolve(1024 ** 4),
          onChildSpawn: (child) => {
            trial ??= child;
            child.on("message", (message) => {
              if (typeof message === "string") next.resolve(message);
            });
          },
        },
      );
      const running = launcher.run();
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await launcher.stop("SIGTERM");
          await running;
        }),
      );
      const receive = async () => {
        const message = await next.promise;
        next = Promise.withResolvers<string>();
        return message;
      };
      assert.equal(yield* Effect.promise(receive), "trial");
      for (let round = 0; round < 3; round += 1) {
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(20 * 60_000));
        trial!.send("tick");
        assert.equal(yield* Effect.promise(receive), "ticked");
      }
      trial!.send("finish");
      assert.equal(yield* Effect.promise(receive), "ready");
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.1.0");
      assert.equal(state.update?.status, "committed");
    }),
  );

  it.effect("rolls back invalid trials with the startup environment", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-rollback-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const observationsPath = path.join(root, "environment-observations.jsonl");
      const envPath = path.join(root, SERVICE_ENV_FILE);
      yield* fs.writeFileString(envPath, "T3CODE_TEST_SERVICE_TOKEN=initial\n");
      vi.stubEnv("T3CODE_HOME", root);
      vi.stubEnv("T3CODE_TEST_SERVICE_TOKEN", "inherited");
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      seedDatabase(databasePath);
      const encodedDatabasePath = JSON.stringify(databasePath);
      const childSource = `
import { appendFileSync, writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
appendFileSync(${JSON.stringify(observationsPath)}, JSON.stringify({
  token: process.env.T3CODE_TEST_SERVICE_TOKEN,
  update: context.update?.status ?? "active",
}) + "\\n");
if (context.update?.status === "pending") {
  process.send({ type: "prepared", updateId: "wrong-update" });
} else if (context.update === undefined) {
  writeFileSync(${JSON.stringify(envPath)}, "T3CODE_TEST_SERVICE_TOKEN=changed\\n");
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${encodedDatabasePath} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const unit = yield* fakeServiceUnit(fs, path, root, "0.9.0");

      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          serviceUnit: unit,
          environment: yield* Effect.promise(() => readServiceEnvironment(root)),
        },
      );
      yield* Effect.promise(() =>
        launcher.run().then(
          () => Promise.reject(new Error("launcher unexpectedly completed")),
          () => Promise.resolve(),
        ),
      );

      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.0.0");
      assert.equal(state.update?.status, "rolled-back");
      assert.equal(
        yield* fs.readFileString(unit.path),
        renderBootServiceUnit(unitPlan(root, "1.0.0")),
      );
      assert.equal(unit.reloads, 1);
      assert.equal(
        state.update?.status === "rolled-back" ? state.update.reason : undefined,
        "invalid-prepared",
      );
      const observations = (yield* fs.readFileString(observationsPath))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepEqual(observations, [
        { token: "initial", update: "active" },
        { token: "initial", update: "pending" },
        { token: "initial", update: "rolled-back" },
      ]);
      assert.equal((yield* HostProcess.Environment).T3CODE_TEST_SERVICE_TOKEN, "inherited");
      assert.equal(yield* fs.readFileString(envPath), "T3CODE_TEST_SERVICE_TOKEN=changed\n");
    }),
  );

  it.effect("preserves live files when an interrupted restore lacks the main backup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-incomplete-restore-" });
      const dbPath = path.join(root, "statev2.sqlite");
      const backup = path.join(root, "runtime", "db-backup", "update-1");
      const statePath = path.join(root, "runtime", "service-state.json");
      yield* fs.makeDirectory(backup, { recursive: true });
      yield* fs.writeFileString(path.join(backup, ".restore-pending"), "");
      yield* fs.writeFileString(path.join(backup, "database-wal"), "backup WAL");
      yield* fs.writeFileString(dbPath, "live database");
      yield* fs.writeFileString(`${dbPath}-wal`, "live WAL");
      yield* fs.writeFileString(`${dbPath}-shm`, "live SHM");
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath,
            status: "pending",
          },
        }),
      );

      const state = yield* Effect.promise(() => readServiceState(statePath));
      const refused = Promise.withResolvers<string>();
      const launcher = new Launcher(root, state, {
        writeLog: (line) => {
          if (line.includes("Refused to restore")) refused.resolve(line);
        },
      });
      const running = launcher.run();
      yield* Effect.addFinalizer(() => Effect.promise(() => launcher.stop("SIGTERM")));
      const line = yield* Effect.promise(() => Promise.race([refused.promise, running]));
      assert.include(line ?? "", backup);
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
      assert.equal(yield* fs.readFileString(dbPath), "live database");
      assert.equal(yield* fs.readFileString(`${dbPath}-wal`), "live WAL");
      assert.equal(yield* fs.readFileString(`${dbPath}-shm`), "live SHM");
      assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), state);
    }),
  );

  it.effect.each(["file", "symlink", "dangling symlink"] as const)(
    "restores the database when a migrating trial exits, with the database a %s",
    (kind) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-db-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const databaseFile =
          kind === "file" ? databasePath : path.join(root, "data", "original.sqlite");
        const linkTarget = kind === "dangling symlink" ? "../original.sqlite" : databaseFile;
        yield* fs.makeDirectory(path.dirname(databaseFile), { recursive: true });
        if (kind === "dangling symlink") {
          yield* fs.makeDirectory(path.join(root, "data", "sub"));
          yield* fs.symlink(path.join(root, "data", "sub"), path.dirname(databasePath));
        } else {
          yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        }
        const original = seedDatabase(databaseFile);
        if (kind !== "file") yield* fs.symlink(linkTarget, databasePath);
        const encodedDatabasePath = JSON.stringify(databasePath);
        const childSource = `
import { realpathSync, unlinkSync, writeFileSync } from "node:fs";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(context.update.dbPath, "database after migration");
  writeFileSync(context.update.dbPath + "-wal", "trial wal");
  writeFileSync(context.update.dbPath + "-shm", "trial shm");
  ${kind === "dangling symlink" ? "unlinkSync(realpathSync(context.update.dbPath));" : ""}
  process.exit(1);
} else if (context.update === undefined) {
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${encodedDatabasePath} });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            childSource,
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );

        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
        );
        yield* Effect.promise(() =>
          launcher.run().then(
            () => Promise.reject(new Error("launcher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );

        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(state.activeVersion, "1.0.0");
        assert.equal(state.update?.status, "rolled-back");
        assert.deepEqual(yield* fs.readFile(databaseFile), original);
        if (kind !== "file") assert.equal(yield* fs.readLink(databasePath), linkTarget);
        assert.isFalse(yield* fs.exists(path.join(root, "original.sqlite")));
        assert.isFalse(yield* fs.exists(`${databasePath}-wal`));
        assert.isFalse(yield* fs.exists(`${databasePath}-shm`));
        const updateId = state.update?.id;
        assert.isDefined(updateId);
        assert.deepEqual(yield* fs.readDirectory(path.join(root, "runtime", "db-backup")), [
          `${updateId}.retained`,
        ]);
        const snapshot = path.join(
          root,
          "runtime",
          "db-backup",
          `${updateId}.retained`,
          "database",
        );
        assert.deepEqual(yield* fs.readFile(snapshot), original);
        if (kind === "dangling symlink") return;
        // Simulate a crash after the rollback was recorded but before the snapshot was renamed.
        if (kind === "file") {
          yield* fs.rename(
            path.dirname(snapshot),
            path.join(root, "runtime", "db-backup", updateId),
          );
        }
        // A service manager can restart the launcher repeatedly if the old server cannot boot.
        const restarted = new Launcher(root, state);
        yield* Effect.promise(() => restarted.run().catch(() => undefined));
        assert.deepEqual(yield* fs.readFile(snapshot), original);
      }),
  );

  it.effect.each([
    { name: "truncated", reason: /^could not be checked: database disk image is malformed$/ },
    { name: "not a database", reason: /^could not be checked: file is not a database$/ },
    { name: "empty", reason: /^database file is empty$/ },
    { name: "missing", reason: /^could not be checked: ENOENT:.*database'$/ },
    { name: "empty schema", reason: /^database schema is empty$/ },
    {
      name: "one integrity error",
      reason: /^integrity_check failed: row 1 missing from index entry_index$/,
    },
    {
      name: "multiple integrity errors",
      reason:
        /^integrity_check failed: row 1 missing from index entry_index; row 2 missing from index entry_index$/,
    },
    { name: "copy failure", reason: /^could not be checked: .*database-wal/ },
  ] as const)("holds the launcher when the backup has $name", ({ name, reason }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-refused-restore-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const backupRoot = path.join(root, "runtime", "db-backup");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const damagedPath = path.join(root, "damaged.sqlite");
      const migratedPath = path.join(root, "migrated.sqlite");
      const pendingStatePath = path.join(root, "pending-state.json");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      const original = seedDatabase(databasePath);
      const badIndex = name === "one integrity error" || name === "multiple integrity errors";
      using emptySchema =
        name === "empty schema" ? new NodeSqlite.DatabaseSync(damagedPath) : undefined;
      if (name === "truncated") {
        yield* fs.writeFile(damagedPath, original.subarray(0, original.length / 2 + 17));
      } else if (name === "not a database") {
        yield* fs.writeFileString(damagedPath, "not SQLite");
      } else if (name === "empty") {
        yield* fs.writeFileString(damagedPath, "");
      } else if (emptySchema !== undefined) {
        emptySchema.exec(`
          PRAGMA journal_mode = WAL;
          PRAGMA wal_autocheckpoint = 0;
          CREATE TABLE removed (id INTEGER);
          DROP TABLE removed;
        `);
      } else if (badIndex) {
        using db = new NodeSqlite.DatabaseSync(damagedPath, { defensive: false });
        db.exec(`
          CREATE TABLE entries (before TEXT, after TEXT);
          INSERT INTO entries VALUES ('old', 'new');
          ${name === "multiple integrity errors" ? "INSERT INTO entries VALUES ('one', 'two');" : ""}
          CREATE INDEX entry_index ON entries(before);
          PRAGMA writable_schema = ON;
          UPDATE sqlite_schema SET sql = 'CREATE INDEX entry_index ON entries(after)'
            WHERE name = 'entry_index';
        `);
      }
      if (name === "truncated" || name === "not a database") {
        assert.throws(
          () => {
            using db = new NodeSqlite.DatabaseSync(damagedPath, { readOnly: true });
            db.prepare("PRAGMA integrity_check").all();
          },
          name === "truncated" ? /database disk image is malformed/ : /file is not a database/,
        );
      }
      const expectedBackup =
        name === "missing"
          ? undefined
          : name === "copy failure"
            ? original
            : yield* fs.readFile(damagedPath);
      const expectedWal =
        emptySchema === undefined ? undefined : yield* fs.readFile(damagedPath + "-wal");
      const paths = JSON.stringify({
        statePath,
        backupRoot,
        databasePath,
        damagedPath,
        migratedPath,
        pendingStatePath,
        name,
      });
      const childSource = `
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
const paths = ${paths};
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  assert.equal(context.childVersion, "1.1.0");
  const backupDir = join(paths.backupRoot, context.update.id);
  const backup = join(backupDir, "database");
  assert.deepEqual(readFileSync(backup), readFileSync(paths.databasePath));
  if (paths.name === "missing") {
    unlinkSync(backup);
    mkdirSync(backupDir + ".verify");
  } else if (paths.name === "copy failure") {
    mkdirSync(backup + "-wal");
    writeFileSync(join(backup + "-wal", "sentinel"), "uncopyable WAL");
  } else {
    copyFileSync(paths.damagedPath, backup);
    if (paths.name === "empty schema") copyFileSync(paths.damagedPath + "-wal", backup + "-wal");
  }
  const db = new DatabaseSync(paths.databasePath);
  db.exec("ALTER TABLE entries ADD COLUMN migrated INTEGER NOT NULL DEFAULT 1");
  db.close();
  copyFileSync(paths.databasePath, paths.migratedPath);
  writeFileSync(paths.databasePath + "-wal", "trial wal");
  writeFileSync(paths.databasePath + "-shm", "trial shm");
  copyFileSync(paths.statePath, paths.pendingStatePath);
  process.exit(1);
} else if (context.update === undefined) {
  assert.equal(context.childVersion, "1.0.0");
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
  setInterval(() => {}, 1_000);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      const initial = { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: "1.0.0" };
      yield* Effect.promise(() => writeServiceState(statePath, initial));
      const unit = yield* fakeServiceUnit(fs, path, root, "0.9.0");
      const refused = Promise.withResolvers<string>();
      const extraChild = Promise.withResolvers<never>();
      const spawnsBefore = spawnedChildren.length;
      const { intervals, clearTimer } = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const log = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            if (String(chunk).includes("Refused to restore")) refused.resolve(String(chunk));
            return true;
          });
          spawnHook.current = () => {
            if (spawnedChildren.length - spawnsBefore > 2) {
              extraChild.reject(new Error("The launcher started a server after the trial exited"));
            }
          };
          return {
            log,
            intervals: vi.spyOn(globalThis, "setInterval"),
            clearTimer: vi.spyOn(globalThis, "clearTimeout"),
          };
        }),
        ({ log, intervals, clearTimer }) =>
          Effect.sync(() => {
            log.mockRestore();
            intervals.mockRestore();
            clearTimer.mockRestore();
            spawnHook.current = undefined;
          }),
      );
      const canClone = vi.fn<BackupSpaceProbe["canClone"]>().mockResolvedValue(true);
      const readFreeBytes = vi.fn<BackupSpaceProbe["readFreeBytes"]>().mockResolvedValue(1024 ** 4);
      const launcher = new Launcher(root, initial, {
        backupSpaceProbe: { canClone, readFreeBytes },
        serviceUnit: unit,
      });
      const running = launcher.run();
      let completed = false;
      const settled = running.then(() => {
        completed = true;
        throw new Error("The launcher exited before it was stopped");
      });
      const outcome = Promise.race([refused.promise, settled, extraChild.promise]);
      yield* Effect.addFinalizer(() => Effect.promise(() => launcher.stop("SIGTERM")));
      const line = yield* Effect.promise(() => outcome);
      assert.isFalse(completed);
      assert.isFalse(yield* Effect.promise(() => serviceLauncherIsServing(root)));
      assert.deepEqual(
        intervals.mock.calls.map(([, delay]) => delay),
        [60 * 60_000],
      );
      const timer = intervals.mock.results[0]!.value;
      assert.isTrue(timer.hasRef());
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
      assert.isTrue(clearTimer.mock.calls.some(([cleared]) => cleared === timer));
      assert.equal(spawnedChildren.length - spawnsBefore, 2);
      assert.deepEqual(canClone.mock.calls, [[databasePath, backupRoot]]);
      assert.deepEqual(readFreeBytes.mock.calls, [[backupRoot]]);
      assert.equal(unit.reloads, 0);
      assert.equal(
        yield* fs.readFileString(unit.path),
        renderBootServiceUnit(unitPlan(root, "0.9.0")),
      );

      const pendingState = yield* fs.readFile(pendingStatePath);
      const { activeVersion, update } = yield* Effect.promise(() => readServiceState(statePath));
      assert.include(update, {
        status: "pending",
        fromVersion: "1.0.0",
        targetVersion: "1.1.0",
        dbPath: databasePath,
      });
      assert.equal(activeVersion, "1.0.0");
      assert.deepEqual(yield* fs.readFile(statePath), pendingState);
      assert.deepEqual(yield* fs.readFile(databasePath), yield* fs.readFile(migratedPath));
      assert.equal(yield* fs.readFileString(databasePath + "-wal"), "trial wal");
      assert.equal(yield* fs.readFileString(databasePath + "-shm"), "trial shm");
      assert.isDefined(update);
      const backupDir = path.join(backupRoot, update.id);
      const prefix = `[service-launcher] Refused to restore the database backup for update ${update.id}: `;
      const suffix = `. No server was started and the database was left as the failed update left it. Backup: ${backupDir}.\n`;
      assert.isTrue(line.startsWith(prefix));
      assert.isTrue(line.endsWith(suffix));
      assert.match(line.slice(prefix.length, -suffix.length), reason);
      assert.deepEqual(yield* fs.readDirectory(backupRoot), [update.id]);
      const expectedFiles = expectedBackup === undefined ? [] : ["database"];
      if (name === "copy failure" || expectedWal !== undefined) expectedFiles.push("database-wal");
      assert.deepEqual((yield* fs.readDirectory(backupDir)).sort(), expectedFiles);
      if (expectedBackup !== undefined) {
        assert.deepEqual(yield* fs.readFile(path.join(backupDir, "database")), expectedBackup);
      }
      if (name === "copy failure") {
        const wal = path.join(backupDir, "database-wal");
        assert.deepEqual(yield* fs.readDirectory(wal), ["sentinel"]);
        assert.equal(yield* fs.readFileString(path.join(wal, "sentinel")), "uncopyable WAL");
      } else if (expectedWal !== undefined) {
        assert.deepEqual(yield* fs.readFile(path.join(backupDir, "database-wal")), expectedWal);
      }
    }),
  );

  const rollbackRecovery = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-recover-restore-" });
    const statePath = path.join(root, "runtime", "service-state.json");
    const backupDir = path.join(root, "runtime", "db-backup", "update-1");
    const databasePath = path.join(root, "userdata", "state.sqlite");
    const backup = path.join(backupDir, "database");
    const state = {
      protocol: SERVICE_LAUNCHER_PROTOCOL,
      activeVersion: "1.0.0",
      update: {
        id: "update-1",
        status: "pending" as const,
        fromVersion: "1.0.0",
        targetVersion: "1.1.0",
        dbPath: databasePath,
      },
    };
    yield* fs.makeDirectory(backupDir, { recursive: true });
    yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
    yield* Effect.promise(() => writeServiceState(statePath, state));
    return { fs, path, root, statePath, backupDir, backup, databasePath, state };
  });

  it.effect.each([
    { name: "main copy denied", reason: "could not be checked: EACCES copying the backup" },
    {
      name: "scratch database cannot open",
      reason: "could not be checked: unable to open database file",
    },
    { name: "interrupted rollback", reason: "could not be checked: file is not a database" },
  ] as const)("holds on startup after a refused restore with $name", ({ name, reason }) =>
    Effect.gen(function* () {
      const { fs, path, root, statePath, backupDir, backup, databasePath, state } =
        yield* rollbackRecovery;
      const interrupted = name === "interrupted rollback";
      const marker = path.join(backupDir, ".restore-pending");
      const scratch = `${backupDir}.verify`;
      const scratchFile = path.join(scratch, "database");
      const logFile = interrupted ? path.join(root, "launcher.log") : undefined;
      if (interrupted) {
        yield* fs.writeFileString(marker, "existing restore marker");
        yield* fs.writeFileString(backup, "not SQLite");
      } else {
        seedDatabase(backup);
      }
      const backupBytes = yield* fs.readFile(backup);
      const stateBytes = yield* fs.readFile(statePath);
      seedDatabase(databasePath);
      {
        using db = new NodeSqlite.DatabaseSync(databasePath);
        db.exec("ALTER TABLE entries ADD COLUMN migrated INTEGER NOT NULL DEFAULT 1");
      }
      const migrated = yield* fs.readFile(databasePath);
      yield* fs.writeFileString(databasePath + "-wal", "trial wal");
      yield* fs.writeFileString(databasePath + "-shm", "trial shm");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", state.update.fromVersion),
        `setInterval(() => {}, 1_000);`,
      );
      const holdMs = 60 * 60_000;
      const paused = Promise.withResolvers<number>();
      const spawnsBefore = spawnedChildren.length;
      const { open, log } = yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.useFakeTimers({
            toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"],
          });
          const setInterval = globalThis.setInterval;
          const intervals = vi
            .spyOn(globalThis, "setInterval")
            .mockImplementation((callback, delay) => {
              // oxlint-disable-next-line effecttsgo/global-timers -- The launcher keepalive runs outside Effect.
              const timer = setInterval(callback, delay);
              if (delay === holdMs || delay === 30_000) paused.resolve(delay);
              return timer;
            });
          const open = vi.spyOn(NodeFSP, "open");
          const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
          spawnHook.current = () => paused.resolve(0);
          const restoreCopy = interrupted
            ? undefined
            : interceptVerificationCopy(scratchFile, async (copy) => {
                if (name === "main copy denied") {
                  throw Object.assign(new Error("EACCES copying the backup"), { code: "EACCES" });
                }
                await copy();
                await NodeFSP.unlink(scratchFile);
                await NodeFSP.mkdir(scratchFile);
              });
          return { open, log, intervals, restoreCopy };
        }),
        ({ open, log, intervals, restoreCopy }) =>
          Effect.sync(() => {
            restoreCopy?.();
            open.mockRestore();
            log.mockRestore();
            intervals.mockRestore();
            spawnHook.current = undefined;
            vi.useRealTimers();
          }),
      );
      const previousSignalHandlers = new Set(process.rawListeners("SIGTERM"));
      const launcher = logFile === undefined ? new Launcher(root, state) : undefined;
      const running = launcher?.run() ?? main({ baseDir: root, logFile });
      const stop = async () => {
        if (launcher !== undefined) await launcher.stop("SIGTERM");
        else {
          const onSignal = process
            .rawListeners("SIGTERM")
            .find((listener) => !previousSignalHandlers.has(listener));
          onSignal?.call(process, "SIGTERM");
        }
      };
      yield* Effect.addFinalizer(() => Effect.promise(stop));

      assert.equal(yield* Effect.promise(() => Promise.race([paused.promise, running])), holdMs);
      const diagnostic =
        logFile === undefined
          ? log.mock.calls.map(([chunk]) => String(chunk)).join("")
          : yield* fs.readFileString(logFile);
      assert.include(
        diagnostic,
        `Refused to restore the database backup for update ${state.update.id}: ${reason}.`,
      );
      assert.include(diagnostic, `Backup: ${backupDir}.`);
      assert.isFalse(yield* Effect.promise(() => serviceLauncherIsServing(root)));

      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(holdMs));
      yield* Effect.promise(stop);
      yield* Effect.promise(() => running);
      assert.equal(vi.getTimerCount(), 0);
      assert.equal(spawnedChildren.length, spawnsBefore);
      assert.isFalse(open.mock.calls.some(([file, flags]) => file === marker && flags !== "r"));
      assert.deepEqual(yield* fs.readFile(statePath), stateBytes);
      assert.deepEqual(yield* fs.readFile(databasePath), migrated);
      assert.equal(yield* fs.readFileString(databasePath + "-wal"), "trial wal");
      assert.equal(yield* fs.readFileString(databasePath + "-shm"), "trial shm");
      assert.deepEqual(yield* fs.readDirectory(path.dirname(backupDir)), [state.update.id]);
      assert.deepEqual(
        (yield* fs.readDirectory(backupDir)).sort(),
        interrupted ? [".restore-pending", "database"] : ["database"],
      );
      assert.deepEqual(yield* fs.readFile(backup), backupBytes);
      if (interrupted) assert.equal(yield* fs.readFileString(marker), "existing restore marker");
    }),
  );

  it.effect.each([
    {
      name: "multiple schema objects",
      schema: "CREATE TABLE entries (id INTEGER); CREATE INDEX ids ON entries(id);",
    },
    { name: "a view-only schema", schema: "CREATE VIEW entries AS SELECT 1 AS id;" },
  ])("restores a backup with $name after clearing a stale verification copy", ({ schema }) =>
    Effect.gen(function* () {
      const { fs, path, root, statePath, backupDir, backup, databasePath, state } =
        yield* rollbackRecovery;
      {
        using db = new NodeSqlite.DatabaseSync(backup);
        db.exec(schema);
      }
      const original = yield* fs.readFile(backup);
      yield* fs.writeFileString(databasePath, "migrated");
      const scratch = `${backupDir}.verify`;
      yield* fs.makeDirectory(scratch);
      yield* fs.writeFileString(path.join(scratch, "database"), "abandoned copy");
      yield* writeFakeRuntime(
        fs,
        path,
        path.join(root, "runtime", "versions", state.update.fromVersion),
        `process.send("ready"); setInterval(() => {}, 1_000);`,
      );
      let scratchMode: number | undefined;
      const outcome = Promise.withResolvers<string>();
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          const restoreCopy = interceptVerificationCopy(
            path.join(scratch, "database"),
            async (copy) => {
              scratchMode = (await NodeFSP.stat(scratch)).mode & 0o777;
              await copy();
            },
          );
          const log = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
            if (String(chunk).includes("Refused to restore")) outcome.resolve(String(chunk));
            return true;
          });
          spawnHook.current = (child) =>
            child.on("message", (message) => {
              if (message === "ready") outcome.resolve(message);
            });
          return { restoreCopy, log };
        }),
        ({ restoreCopy, log }) =>
          Effect.sync(() => {
            restoreCopy();
            log.mockRestore();
            spawnHook.current = undefined;
          }),
      );
      const launcher = new Launcher(root, state);
      const running = launcher.run();
      yield* Effect.addFinalizer(() => Effect.promise(() => launcher.stop("SIGTERM")));
      assert.equal(yield* Effect.promise(() => Promise.race([outcome.promise, running])), "ready");
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
      assert.equal(scratchMode, 0o700);
      assert.deepEqual(yield* fs.readFile(databasePath), original);
      assert.include((yield* Effect.promise(() => readServiceState(statePath))).update, {
        status: "failed",
        reason: "target-runtime-missing",
      });
      assert.deepEqual(yield* fs.readDirectory(path.dirname(backupDir)), [
        `${state.update.id}.retained`,
      ]);
    }),
  );

  it.effect.each(["live-path resolution", "marker creation", "live WAL removal"] as const)(
    "propagates the original %s error after verifying the backup",
    (scenario) =>
      Effect.gen(function* () {
        const { fs, path, root, statePath, backupDir, backup, databasePath, state } =
          yield* rollbackRecovery;
        const original = seedDatabase(backup);
        const marker = path.join(backupDir, ".restore-pending");
        const liveWal = databasePath + "-wal";
        let error: { code: string; syscall: string; path: string; message: RegExp };
        if (scenario === "live-path resolution") {
          yield* fs.symlink(databasePath, databasePath);
          error = { code: "ELOOP", syscall: "realpath", path: databasePath, message: /ELOOP/ };
        } else {
          yield* fs.writeFileString(databasePath, "migrated");
          if (scenario === "marker creation") {
            yield* fs.symlink("missing", marker);
            error = { code: "EEXIST", syscall: "open", path: marker, message: /EEXIST/ };
          } else {
            yield* fs.makeDirectory(liveWal);
            error = {
              code: "ERR_FS_EISDIR",
              syscall: "rm",
              path: liveWal,
              message: /is a directory/,
            };
          }
        }
        const spawnsBefore = spawnedChildren.length;
        const launcher = new Launcher(root, state);
        const running = launcher.run();
        yield* Effect.addFinalizer(() => Effect.promise(() => launcher.stop("SIGTERM")));
        yield* Effect.promise(() => expect(running).rejects.toMatchObject(error));
        assert.equal(spawnedChildren.length, spawnsBefore);
        assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), state);
        assert.deepEqual((yield* fs.readDirectory(backupDir)).sort(), [
          ".restore-pending",
          "database",
        ]);
        assert.deepEqual(yield* fs.readFile(backup), original);
        assert.deepEqual(yield* fs.readDirectory(path.dirname(backupDir)), [state.update.id]);
        if (scenario === "live-path resolution")
          assert.equal(yield* fs.readLink(databasePath), databasePath);
        if (scenario === "marker creation") {
          assert.equal(yield* fs.readLink(marker), "missing");
          assert.equal(yield* fs.readFileString(databasePath), "migrated");
        }
      }),
  );

  it.effect("finishes stopping when a backup check refuses a restore in progress", () =>
    Effect.gen(function* () {
      const { fs, path, root, statePath, backupDir, backup, databasePath, state } =
        yield* rollbackRecovery;
      const migrated = seedDatabase(databasePath);
      yield* fs.writeFileString(backup, "not SQLite");
      const checking = Promise.withResolvers<void>();
      const resumeCheck = Promise.withResolvers<void>();
      const { log, intervals } = yield* Effect.acquireRelease(
        Effect.sync(() => {
          slowRm.path = `${backupDir}.verify`;
          slowRm.started = () => checking.resolve();
          slowRm.wait = resumeCheck.promise;
          return {
            log: vi.spyOn(process.stderr, "write"),
            intervals: vi.spyOn(globalThis, "setInterval"),
          };
        }),
        ({ log, intervals }) =>
          Effect.sync(() => {
            slowRm.path = undefined;
            slowRm.started = undefined;
            slowRm.wait = undefined;
            log.mockRestore();
            intervals.mockRestore();
          }),
      );
      const spawnsBefore = spawnedChildren.length;
      const launcher = new Launcher(root, state);
      const running = launcher.run();
      const started = Promise.race([checking.promise, running]);
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          resumeCheck.resolve();
          await launcher.stop("SIGTERM");
        }),
      );
      yield* Effect.promise(() => started);
      const stopping = launcher.stop("SIGTERM");
      const repeatedStop = launcher.stop("SIGTERM");
      resumeCheck.resolve();
      yield* Effect.promise(() => Promise.all([stopping, repeatedStop, running]));
      assert.isFalse(
        log.mock.calls.some(([chunk]) => String(chunk).includes("Refused to restore")),
      );
      assert.deepEqual(intervals.mock.calls, []);
      assert.equal(spawnedChildren.length, spawnsBefore);
      assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), state);
      assert.deepEqual(yield* fs.readFile(databasePath), migrated);
      assert.deepEqual(yield* fs.readDirectory(path.dirname(backupDir)), [state.update.id]);
      assert.deepEqual(yield* fs.readDirectory(backupDir), ["database"]);
      assert.equal(yield* fs.readFileString(backup), "not SQLite");
    }),
  );

  it.effect.each([
    "wal",
    "delete",
    "wal-crash",
    "wal-bad-copy",
    "wal-bad-header",
    "wal-bystander",
    "wal-idle-connection",
    "wal-shrunk",
  ] as const)("backs up a %s database and restores its final state", (scenario) =>
    Effect.gen(function* () {
      // macOS `cp -c` replaces the file, so a connection that predates the restore cannot write.
      if (scenario === "wal-idle-connection" && (yield* HostProcess.Platform) === "darwin") return;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const journalMode = scenario === "delete" ? "delete" : "wal";
      const crash = scenario === "wal-crash";
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-online-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const observationsPath = path.join(root, "observations.json");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      // SQLite keeps -wal beside the symlink's target, so the backup must restore it there.
      yield* fs.symlink("actual.sqlite", databasePath);
      const seed = new NodeSqlite.DatabaseSync(databasePath);
      seed.exec(`
        PRAGMA auto_vacuum = INCREMENTAL;
        PRAGMA journal_mode = ${journalMode};
        CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY, payload TEXT NOT NULL);
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
        INSERT INTO orchestration_events (payload) SELECT 'before the update ' || i FROM n;
      `);
      seed.close();

      const encoded = JSON.stringify({
        root,
        databasePath,
        observationsPath,
        journalMode,
        crash,
        damageCopy: scenario === "wal-bad-copy",
        damageHeader: scenario === "wal-bad-header",
        shrink: scenario === "wal-shrunk",
        bystander:
          scenario === "wal-bystander"
            ? "reader"
            : scenario === "wal-idle-connection"
              ? "idle"
              : null,
      });
      const childSource = `
import { execFileSync, spawn } from "node:child_process";
import { readdirSync, statSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
const paths = ${encoded};
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(paths.observationsPath + ".trial", JSON.stringify(
    readdirSync(paths.root + "/runtime/db-backup/" + context.update.id).sort(),
  ));
  const trial = new DatabaseSync(context.update.dbPath);
  trial.exec("PRAGMA journal_mode = " + paths.journalMode + "; INSERT INTO orchestration_events (payload) VALUES ('trial');");
  trial.close();
  process.exit(1);
} else if (context.update === undefined) {
  if (paths.bystander) {
    // A CLI command or sqlite3 session that opened the database before the update. The reader
    // closes after the rollback, which used to checkpoint into and delete the restored files.
    // The idle one first uses its connection after the rollback and must see the restored file.
    // Named pipes: each side blocks until the other writes, with no polling.
    execFileSync("mkfifo", [paths.root + "/close-bystander", paths.root + "/bystander-closed"]);
    const bystander = spawn(process.execPath, ["--input-type=module", "-e", \`
      import { DatabaseSync } from "node:sqlite";
      import { readFile, writeFile } from "node:fs/promises";
      const db = new DatabaseSync(\${JSON.stringify(paths.databasePath)});
      const idle = \${JSON.stringify(paths.bystander === "idle")};
      if (!idle) db.prepare("SELECT count(*) FROM orchestration_events").get();
      process.stdout.write("ready");
      // A blocked pipe open keeps process.exit from finishing; a signal ends the process.
      setTimeout(() => process.kill(process.pid, "SIGKILL"), 60_000);
      await readFile(\${JSON.stringify(paths.root)} + "/close-bystander");
      let result = "closed";
      try {
        if (idle) db.exec("INSERT INTO orchestration_events (payload) VALUES ('from bystander')");
        db.close();
      } catch {
        result = "failed";
      }
      await writeFile(\${JSON.stringify(paths.root)} + "/bystander-closed", result);
      process.exit(0);
    \`], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((resolve, reject) => {
      bystander.stdout.once("data", resolve);
      bystander.once("exit", () => reject(new Error("The bystander exited before it was ready.")));
    });
    bystander.stdout.destroy();
    bystander.unref();
  }
  const db = new DatabaseSync(paths.databasePath);
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA journal_mode = " + paths.journalMode + ";");
  const insert = db.prepare("INSERT INTO orchestration_events (payload) VALUES (?)");
  if (!paths.damageHeader && !paths.shrink) {
    db.exec("PRAGMA wal_autocheckpoint = 0;");
    insert.run("written while serving");
  }
  // Keep page one out of the WAL so it cannot mask the damaged header.
  if (paths.damageHeader) {
    insert.run("written while serving");
    insert.run("last write before stopping");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }
  // Leave the vacuum's smaller size in the WAL, for the cp shim to checkpoint mid-copy.
  if (paths.shrink) {
    db.exec("PRAGMA wal_autocheckpoint = 0; CREATE TABLE filler (data BLOB); INSERT INTO filler VALUES (zeroblob(1000000)); PRAGMA wal_checkpoint(TRUNCATE); DROP TABLE filler;");
    db.prepare("PRAGMA incremental_vacuum").all();
    insert.run("written while serving");
  }
  const writer = setInterval(() => { if (!paths.damageHeader && !paths.shrink) insert.run("written while serving"); }, 1);
  const stop = () => {
    clearInterval(writer);
    if (!paths.damageHeader) insert.run("last write before stopping");
    const backupRoot = paths.root + "/runtime/db-backup";
    if (paths.damageCopy || paths.damageHeader) {
      const staged = backupRoot + "/" + readdirSync(backupRoot)[0] + "/database";
      writeFileSync(staged, paths.damageHeader ? Buffer.alloc(statSync(staged).size) : "unreadable snapshot");
    }
    writeFileSync(paths.observationsPath, JSON.stringify({
      backupsAtStop: readdirSync(backupRoot).map((entry) => readdirSync(backupRoot + "/" + entry)),
      rows: db.prepare("SELECT count(*) AS n FROM orchestration_events").get().n,
    }));
    if (!paths.crash) db.close();
    process.exit(paths.crash ? 1 : 0);
  };
  process.once("SIGTERM", stop);
  if (paths.crash) {
    process.on("message", (message) => {
      if (message.type === "update-accepted") stop();
    });
  }
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
} else {
  if (paths.bystander) {
    // The bystander closes after the restore and before this server opens the database.
    // A bystander that is gone never opens its end of the pipes. A blocked pipe open keeps
    // process.exit from finishing, so fail with a signal instead of hanging.
    setTimeout(() => process.kill(process.pid, "SIGKILL"), 30_000);
    await writeFile(paths.root + "/close-bystander", "close");
    if ((await readFile(paths.root + "/bystander-closed", "utf8")) !== "closed") process.exit(1);
    const db = new DatabaseSync(paths.databasePath);
    db.exec("INSERT INTO orchestration_events (payload) VALUES ('after rollback')");
    db.close();
  }
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      // Linux reflinks online, whatever filesystem and kernel run the test: a shim stands in
      // for the reflink. macOS `cp -c` clones offline.
      const shrink = scenario === "wal-shrunk";
      const canClone = !shrink && (yield* HostProcess.Platform) === "linux";
      if (canClone || shrink) {
        const bin = path.join(root, "bin");
        yield* fs.makeDirectory(bin);
        yield* fs.writeFileString(
          path.join(bin, "cp"),
          `#!${process.execPath}
const [source, destination] = process.argv.slice(-2);
if (${shrink} && destination.endsWith(".staging/database")) {
  const db = new (require("node:sqlite").DatabaseSync)(source);
  db.exec("PRAGMA wal_checkpoint(PASSIVE)");
  db.close();
}
require("node:fs").copyFileSync(source, destination);
`,
        );
        yield* fs.chmod(path.join(bin, "cp"), 0o755);
        vi.stubEnv("PATH", `${bin}:${(yield* HostProcess.Environment).PATH ?? ""}`);
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      }
      const stderr = vi.spyOn(process.stderr, "write");
      yield* Effect.addFinalizer(() => Effect.sync(() => stderr.mockRestore()));
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          backupSpaceProbe: { canClone: async () => canClone, cloneBlocksReads: async () => false },
        },
      );
      yield* Effect.promise(() =>
        launcher.run().then(
          () => Promise.reject(new Error("launcher unexpectedly completed")),
          () => Promise.resolve(),
        ),
      );

      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.update?.status, "rolled-back");
      assert.deepEqual(yield* fs.readDirectory(path.join(root, "runtime", "db-backup")), [
        `${state.update!.id}.retained`,
      ]);
      const observed = JSON.parse(yield* fs.readFileString(observationsPath));
      // A WAL database's main file is copied before the server is asked to stop; others fall back offline.
      assert.deepEqual(
        observed.backupsAtStop,
        journalMode === "wal" && !crash ? [["database"]] : [],
      );
      assert.isAbove(observed.rows, crash ? 500 : 501);
      if (shrink) {
        assert.notInclude(stderr.mock.calls.join(), "backing it up offline");
      }
      // Only the online copy holds no -shm: the offline fallback copies the one the server left.
      if (scenario === "wal" || scenario === "delete") {
        assert.deepEqual(
          JSON.parse(yield* fs.readFileString(`${observationsPath}.trial`)),
          journalMode === "wal" ? ["database", "database-wal"] : ["database"],
        );
      }
      const restored = new NodeSqlite.DatabaseSync(databasePath);
      try {
        assert.equal(restored.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
        assert.equal(
          restored.prepare("SELECT count(*) AS n FROM orchestration_events").get()?.n,
          observed.rows +
            (scenario === "wal-bystander" ? 1 : scenario === "wal-idle-connection" ? 2 : 0),
        );
        assert.deepEqual(
          restored
            .prepare(
              "SELECT payload FROM orchestration_events WHERE sequence <= 500 ORDER BY sequence",
            )
            .all()
            .map((row) => row.payload),
          Array.from({ length: 500 }, (_, index) => `before the update ${index + 1}`),
        );
        assert.equal(
          restored
            .prepare("SELECT count(*) AS n FROM orchestration_events WHERE payload = 'trial'")
            .get()?.n,
          0,
        );
        assert.equal(
          restored
            .prepare(
              "SELECT count(*) AS n FROM orchestration_events WHERE payload = 'last write before stopping'",
            )
            .get()?.n,
          1,
        );
      } finally {
        restored.close();
      }
    }),
  );

  const launchFenceFixture = (options: {
    readonly initialFence: "closed" | "open" | "expired" | "unreadable";
    readonly enforcement?: "false" | "true" | undefined;
    readonly interruptedRequest?: boolean;
    readonly takenOverInstall?: boolean;
    readonly expiresAt?: string;
  }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launch-fence-" });
      const runtimeDir = path.join(root, "runtime");
      const statePath = path.join(runtimeDir, "service-state.json");
      const backupDir = path.join(runtimeDir, "db-backup");
      const dbPath = path.join(root, "state.sqlite");
      const fenceDir = path.join(root, "operator-fence");
      const fencePath = path.join(fenceDir, "service-test.json");
      const setFence = (state: typeof options.initialFence) => {
        if (state === "open") return fs.remove(fencePath, { force: true });
        return fs.writeFileString(
          fencePath,
          state === "unreadable"
            ? "{"
            : JSON.stringify({
                v: 1,
                account: "service-test",
                id: "service-test-fence",
                operator: "operator",
                reason: "service update",
                closed_at: "2020-01-01T00:00:00Z",
                expires_at:
                  state === "expired"
                    ? "2026-01-01T00:00:00Z"
                    : (options.expiresAt ?? "2100-01-01T00:00:00Z"),
                token_sha256: "a".repeat(64),
              }),
        );
      };
      yield* fs.makeDirectory(fenceDir);
      yield* setFence(options.initialFence);
      {
        using seed = new NodeSqlite.DatabaseSync(dbPath);
        seed.exec(
          "PRAGMA journal_mode = WAL; CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY); CREATE TABLE work (item TEXT); INSERT INTO work VALUES ('owed');",
        );
      }

      const childSource = `
import { DatabaseSync } from "node:sqlite";
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
const db = new DatabaseSync(${JSON.stringify(dbPath)});
db.exec("PRAGMA user_version = 1");
if (context.update?.status === "pending") db.exec("UPDATE work SET item = 'changed by trial'");
process.on("message", (message) => {
  switch (message.type) {
    case "request": process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: ${JSON.stringify(dbPath)} }); break;
    case "report":
      process.send(message.report);
      process.send({ type: "report-sent" });
      break;
    case "prepare": process.send({ type: "prepared", updateId: context.update.id }); break;
    case "ping": process.send({ type: "pong", pid: process.pid }); break;
    case "fail": process.exit(1); break;
    case "stop": db.close(); process.exit(0); break;
    default: process.send(message);
  }
});
process.send({ type: "ready", context });
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(fs, path, path.join(runtimeDir, "versions", version), childSource);
      }
      const initialState = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        ...(options.interruptedRequest
          ? {
              update: {
                id: "interrupted",
                fromVersion: "1.0.0",
                targetVersion: "1.1.0",
                dbPath,
                status: "pending",
                awaitingQuietCheck: true,
                ...(options.takenOverInstall ? { takenOverInstall: true } : {}),
              },
            }
          : {}),
      };
      yield* fs.writeFileString(statePath, JSON.stringify(initialState));

      type Observation = {
        readonly type: string;
        readonly checkId?: string;
        readonly updateId?: string;
        readonly reason?: string;
        readonly pid?: number;
        readonly context?: unknown;
      };
      const messages = new Map<string, ReturnType<typeof Promise.withResolvers<Observation>>>();
      const next = (type: string) => {
        let entry = messages.get(type);
        if (entry === undefined) {
          entry = Promise.withResolvers<Observation>();
          messages.set(type, entry);
        }
        return entry;
      };
      const children: NodeChildProcess.ChildProcess[] = [];
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          vi.useFakeTimers({
            now: DateTime.toEpochMillis(DateTime.makeUnsafe("2026-01-01T00:00:00Z")),
            toFake: ["Date", "performance", "setTimeout", "clearTimeout"],
          });
          spawnHook.current = (child) => {
            children.push(child);
            child.on("message", (message: Observation) => next(message.type).resolve(message));
          };
        }),
        () =>
          Effect.sync(() => {
            spawnHook.current = undefined;
            vi.useRealTimers();
          }),
      );
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          environment: {
            ...process.env,
            DP_FENCE_DIR: fenceDir,
            DP_FENCE_ACCOUNT: "service-test",
            T3CODE_LAUNCH_FENCE_ENFORCE: options.enforcement,
          },
          backupSpaceProbe: { canClone: async () => false, readFreeBytes: async () => 1024 ** 4 },
          stopChildOverIpc: true,
        },
      );
      const running = launcher.run();
      void running.catch(() => undefined);
      yield* Effect.addFinalizer(() => Effect.promise(() => launcher.stop("SIGTERM")));
      const observe = (...types: string[]) =>
        Effect.raceAllFirst([
          ...types.map((type) => Effect.promise(() => next(type).promise)),
          Effect.promise(() => running).pipe(
            Effect.andThen(Effect.die(`Launcher stopped while waiting for ${types.join(", ")}`)),
          ),
        ]).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              for (const type of types) messages.delete(type);
            }),
          ),
        );
      const ready = yield* observe("ready");
      const active = children[0]!;
      const request = () => Effect.sync(() => active.send({ type: "request" }));
      const accepted = () =>
        Effect.gen(function* () {
          const reply = yield* observe("update-accepted", "update-rejected");
          assert.equal(reply.type, "update-accepted", reply.reason);
          return reply;
        });
      const report = (checkId: unknown, quiet: unknown) =>
        Effect.gen(function* () {
          active.send({ type: "report", report: { type: "quiet-report", checkId, quiet } });
          yield* observe("report-sent");
        });
      const advance = (ms: number) => Effect.promise(() => vi.advanceTimersByTimeAsync(ms));
      const state = Effect.promise(() => readServiceState(statePath));
      const work = () => {
        using db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
        return db.prepare("SELECT item FROM work").get()?.item;
      };
      const assertOldChildRunning = () =>
        Effect.gen(function* () {
          active.send({ type: "ping" });
          assert.equal((yield* observe("pong")).pid, active.pid);
          assert.deepEqual(children, [active]);
          assert.equal(work(), "owed");
          assert.deepEqual(yield* state, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          });
        });
      return {
        fs,
        runtimeDir,
        statePath,
        backupDir,
        setFence,
        state,
        ready,
        active,
        children,
        observe,
        accepted,
        request,
        report,
        advance,
        work,
        assertOldChildRunning,
        running,
      };
    });

  it.effect.each([
    ["open", "no fence is held"],
    ["expired", "the fence has expired"],
    ["unreadable", "the fence record cannot be read"],
  ] as const)(
    "rejects an enforced request with a %s fence before touching disk",
    ([initialFence, reason]) =>
      Effect.gen(function* () {
        const fixture = yield* launchFenceFixture({ initialFence, enforcement: "true" });
        const before = yield* fixture.fs.readFileString(fixture.statePath);
        const runtimeEntries = (yield* fixture.fs.readDirectory(fixture.runtimeDir)).sort();
        yield* fixture.request();
        const reply = yield* fixture.observe("update-rejected", "update-accepted");
        assert.equal(reply.type, "update-rejected");
        assert.include(reply.reason, reason);
        assert.equal(yield* fixture.fs.readFileString(fixture.statePath), before);
        assert.deepEqual(
          (yield* fixture.fs.readDirectory(fixture.runtimeDir)).sort(),
          runtimeEntries,
        );
        yield* fixture.assertOldChildRunning();
      }),
  );

  it.effect.each([
    ["open", "no fence is held"],
    ["expired", "the fence has expired"],
    ["unreadable", "the fence record cannot be read"],
  ] as const)(
    "aborts an accepted update when the fence becomes %s during the handoff",
    ([nextFence, reason]) =>
      Effect.gen(function* () {
        const fixture = yield* launchFenceFixture({
          initialFence: "closed",
          enforcement: "true",
          ...(nextFence === "expired" ? { expiresAt: "2026-01-01T00:00:02Z" } : {}),
        });
        yield* fixture.request();
        const { updateId } = yield* fixture.accepted();
        assert.isNotEmpty(updateId);
        assert.isDefined(updateId);
        assert.deepInclude((yield* fixture.state).update, { id: updateId, status: "pending" });
        if (nextFence !== "expired") yield* fixture.setFence(nextFence);
        yield* fixture.advance(2_000);
        const aborted = yield* fixture.observe("update-aborted", "quiet-check", "ready");
        assert.equal(aborted.type, "update-aborted");
        assert.equal(aborted.updateId, updateId);
        assert.include(aborted.reason, reason);
        assert.deepEqual(yield* fixture.fs.readDirectory(fixture.backupDir), []);
        yield* fixture.assertOldChildRunning();
      }),
  );

  it.effect.each([
    "busy",
    "missing",
    "at deadline",
    "late",
    "wrong id",
    "malformed",
    "released during check",
  ] as const)(
    "keeps the original child and discards the online backup after a %s quiet check",
    (scenario) =>
      Effect.gen(function* () {
        const fixture = yield* launchFenceFixture({ initialFence: "closed", enforcement: "true" });
        yield* fixture.request();
        const { updateId } = yield* fixture.accepted();
        yield* fixture.advance(2_000);
        const { checkId } = yield* fixture.observe("quiet-check");
        assert.isNotEmpty(checkId);
        assert.deepEqual(yield* fixture.fs.readDirectory(fixture.backupDir), [
          `${updateId}.staging`,
        ]);
        let reason = "within five seconds";
        if (scenario === "busy") {
          yield* fixture.report(checkId, false);
          reason = "not quiet";
        } else if (scenario === "released during check") {
          yield* fixture.setFence("open");
          yield* fixture.report(checkId, true);
          reason = "no fence is held";
        } else {
          if (scenario === "wrong id") yield* fixture.report("another-check", true);
          if (scenario === "malformed") yield* fixture.report(checkId, "true");
          if (scenario === "at deadline" || scenario === "late") {
            const delay = scenario === "at deadline" ? 5_000 : 5_001;
            using _clock = vi.spyOn(performance, "now").mockReturnValue(performance.now() + delay);
            yield* fixture.report(checkId, true);
          }
          yield* fixture.advance(5_000);
        }
        const aborted = yield* fixture.observe("update-aborted", "ready");
        assert.equal(aborted.type, "update-aborted");
        assert.equal(aborted.updateId, updateId);
        assert.include(aborted.reason, reason);
        assert.deepEqual<unknown>(decodeServiceLauncherParentMessage(aborted), aborted);
        assert.deepEqual(yield* fixture.fs.readDirectory(fixture.backupDir), []);
        yield* fixture.assertOldChildRunning();
      }),
  );

  it.effect(
    "accepts a valid fence and switches on a matching quiet report just before the deadline",
    () =>
      Effect.gen(function* () {
        const fixture = yield* launchFenceFixture({ initialFence: "closed", enforcement: "true" });
        assert.deepInclude(fixture.ready.context, {
          childVersion: "1.0.0",
          supportsQuietCheck: true,
        });
        assert.deepInclude(decodeServiceLauncherContext(JSON.stringify(fixture.ready.context)), {
          supportsQuietCheck: true,
        });
        assert.deepEqual(decodeServiceLauncherContext('{"protocol":3,"childVersion":"1.0.0"}'), {
          protocol: 3,
          childVersion: "1.0.0",
        });
        yield* fixture.request();
        const { updateId } = yield* fixture.accepted();
        yield* fixture.request();
        assert.include((yield* fixture.observe("update-rejected")).reason, "already pending");
        yield* fixture.advance(2_000);
        const check = yield* fixture.observe("quiet-check");
        const { checkId } = check;
        assert.deepEqual<unknown>(decodeServiceLauncherParentMessage(check), check);
        yield* fixture.advance(4_999);
        yield* fixture.report(checkId, true);
        assert.deepInclude((yield* fixture.observe("ready")).context, { childVersion: "1.1.0" });
        fixture.children[1]!.send({ type: "prepare" });
        assert.equal((yield* fixture.observe("committed")).updateId, updateId);
        assert.equal((yield* fixture.state).activeVersion, "1.1.0");
      }),
  );

  it.effect.each(["closed", "expired", "open"] as const)(
    "restores the previous executable and database after a failed trial with the fence %s",
    (nextFence) =>
      Effect.gen(function* () {
        const fixture = yield* launchFenceFixture({ initialFence: "closed", enforcement: "true" });
        yield* fixture.request();
        const { updateId } = yield* fixture.accepted();
        yield* fixture.advance(2_000);
        const { checkId } = yield* fixture.observe("quiet-check");
        yield* fixture.report(checkId, true);
        assert.deepInclude((yield* fixture.observe("ready")).context, { childVersion: "1.1.0" });
        assert.equal(fixture.work(), "changed by trial");
        assert.isDefined(updateId);
        yield* fixture.setFence(nextFence);
        fixture.children[1]!.send({ type: "fail" });
        assert.deepInclude((yield* fixture.observe("ready")).context, { childVersion: "1.0.0" });
        assert.equal(fixture.work(), "owed");
        assert.deepInclude((yield* fixture.state).update, { id: updateId, status: "rolled-back" });
        assert.deepEqual(yield* fixture.fs.readDirectory(fixture.backupDir), [
          `${updateId}.retained`,
        ]);
      }),
  );

  it.effect.each([
    [undefined, "open"],
    ["false", "unreadable"],
  ] as const)(
    "switches without a quiet report when enforcement is %s and the fence is %s",
    ([enforcement, initialFence]) =>
      Effect.gen(function* () {
        const fixture = yield* launchFenceFixture({ initialFence, enforcement });
        yield* fixture.request();
        const { updateId } = yield* fixture.accepted();
        yield* fixture.advance(2_000);
        assert.deepInclude((yield* fixture.observe("ready", "quiet-check")).context, {
          childVersion: "1.1.0",
        });
        fixture.children[1]!.send({ type: "prepare" });
        assert.equal((yield* fixture.observe("committed")).updateId, updateId);
      }),
  );

  it.effect(
    "recovers the previous runtime after an interruption before the final quiet check",
    () =>
      Effect.gen(function* () {
        const fixture = yield* launchFenceFixture({
          initialFence: "open",
          enforcement: "true",
          interruptedRequest: true,
        });
        assert.deepInclude(fixture.ready.context, { childVersion: "1.0.0" });
        yield* fixture.assertOldChildRunning();
      }),
  );

  it.effect("hands a taken-over deferred install back when the update aborts", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fixture = yield* launchFenceFixture({ initialFence: "closed", enforcement: "true" });
      const restartPending = path.join(fixture.runtimeDir, ".restart-pending");
      const installed = { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: "1.1.0" };
      // What `t3 update` writes when the restart is deferred.
      yield* fixture.fs.writeFileString(fixture.statePath, JSON.stringify(installed));
      yield* fixture.fs.writeFileString(restartPending, "1.1.0\n");
      yield* fixture.request();
      yield* fixture.accepted();
      yield* fixture.setFence("open");
      yield* fixture.advance(2_000);
      yield* fixture.observe("update-aborted");
      assert.deepEqual(yield* fixture.state, installed);
      assert.equal(yield* fixture.fs.readFileString(restartPending), "1.1.0\n");
    }),
  );

  it.effect("starts a taken-over install when the launcher restarts before the quiet check", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fixture = yield* launchFenceFixture({
        initialFence: "open",
        enforcement: "true",
        interruptedRequest: true,
        takenOverInstall: true,
      });
      assert.deepInclude(fixture.ready.context, { childVersion: "1.1.0" });
      assert.deepEqual(yield* fixture.state, {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.1.0",
      });
      assert.isFalse(yield* fixture.fs.exists(path.join(fixture.runtimeDir, ".restart-pending")));
    }),
  );

  it.effect(
    "preserves the old selection when the active child exits before the final quiet check",
    () =>
      Effect.gen(function* () {
        const fixture = yield* launchFenceFixture({ initialFence: "closed", enforcement: "true" });
        yield* fixture.request();
        yield* fixture.accepted();
        fixture.active.send({ type: "fail" });
        yield* Effect.promise(() =>
          expect(fixture.running).rejects.toThrow("Active child exited unexpectedly (1)"),
        );
        assert.deepEqual(yield* fixture.state, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        });
        assert.equal(fixture.children.length, 1);
        assert.equal(fixture.work(), "owed");
      }),
  );

  const requestRejectedUpdate = (backupSpaceProbe: Partial<BackupSpaceProbe>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-space-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const replyPath = path.join(root, "rejection.txt");
      const trialMarker = path.join(root, "trial-started");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "database");
      const encoded = JSON.stringify({ databasePath, replyPath, trialMarker });
      const childSource = `
import { writeFileSync } from "node:fs";
const paths = ${encoded};
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(paths.trialMarker, "started");
  process.exit(1);
} else if (context.update === undefined) {
  process.on("message", (message) => {
    if (message.type === "update-rejected") {
      writeFileSync(paths.replyPath, message.reason);
      process.exit(0);
    }
  });
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );

      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        { backupSpaceProbe },
      );
      yield* Effect.promise(() =>
        launcher.run().then(
          () => Promise.reject(new Error("launcher unexpectedly completed")),
          () => Promise.resolve(),
        ),
      );

      return {
        reason: yield* fs.readFileString(replyPath),
        trialStarted: yield* fs.exists(trialMarker),
        state: yield* Effect.promise(() => readServiceState(statePath)),
      };
    });

  it.effect("refuses the update when free space cannot be checked", () =>
    Effect.gen(function* () {
      const { reason, trialStarted, state } = yield* requestRejectedUpdate({
        readFreeBytes: () => Promise.reject(new Error("statfs unavailable")),
      });

      assert.include(
        reason,
        "Could not check that the database backup fits before updating: statfs unavailable",
      );
      assert.isFalse(trialStarted);
      assert.equal(state.activeVersion, "1.0.0");
      assert.isUndefined(state.update);
    }),
  );

  it.effect.each(["full", "slow"] as const)(
    "refuses a %s backup check and leaves the server running",
    (scenario) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-space-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const databasePath = path.join(root, "userdata", "state.sqlite");
        const replyPath = path.join(root, "rejection.txt");
        const trialMarker = path.join(root, "trial-started");
        yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
        yield* fs.writeFileString(databasePath, "database");
        const retained = path.join(root, "runtime", "db-backup", "old.retained");
        yield* fs.makeDirectory(retained, { recursive: true });
        yield* fs.writeFileString(path.join(retained, "database"), "previous rollback");
        const encoded = JSON.stringify({ databasePath, replyPath, trialMarker });
        const childSource = `
import { writeFileSync } from "node:fs";
const paths = ${encoded};
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") {
  writeFileSync(paths.trialMarker, "started");
  process.exit(1);
} else if (context.update === undefined) {
  process.on("message", (message) => {
    if (message.type === "update-rejected") {
      writeFileSync(paths.replyPath, message.reason);
      process.exit(0);
    }
  });
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
  setInterval(() => {}, 1_000);
} else {
  process.exit(0);
}
`;
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            childSource,
          );
        }
        yield* Effect.promise(() =>
          writeServiceState(statePath, {
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.0.0",
          }),
        );

        if (scenario === "slow") {
          vi.useFakeTimers({ toFake: ["performance"] });
          yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        }
        const launcher = new Launcher(
          root,
          yield* Effect.promise(() => readServiceState(statePath)),
          {
            backupSpaceProbe: {
              readFreeBytes: async () => {
                assert.isFalse(NodeFS.existsSync(retained));
                if (scenario === "full") return 0;
                vi.advanceTimersByTime(26_000);
                return 1024 ** 4;
              },
              canClone: () => Promise.resolve(true),
            },
          },
        );
        yield* Effect.promise(() =>
          launcher.run().then(
            () => Promise.reject(new Error("launcher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );

        const reason = yield* fs.readFileString(replyPath);
        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.include(
          reason,
          scenario === "full" ? "Not enough free disk space" : "took too long",
        );
        assert.include(reason, "The server was not stopped");
        assert.isFalse(yield* fs.exists(trialMarker));
        assert.equal(state.activeVersion, "1.0.0");
        assert.isUndefined(state.update);
      }),
  );

  it.effect("takes over a restart a local update deferred when asked to update to it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-deferred-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const restartPending = path.join(root, "runtime", ".restart-pending");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const replyPath = path.join(root, "reply.txt");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "database");
      const encoded = JSON.stringify({ statePath, restartPending, databasePath, replyPath });
      const childSource = `
import { writeFileSync } from "node:fs";
const paths = ${encoded};
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update === undefined) {
  // What \`t3 update\` writes when the restart is deferred.
  writeFileSync(paths.statePath, JSON.stringify({ protocol: ${SERVICE_LAUNCHER_PROTOCOL}, activeVersion: "1.1.0" }));
  writeFileSync(paths.restartPending, "1.1.0\\n");
  process.on("message", (message) => {
    if (message.type === "update-accepted" || message.type === "update-rejected") {
      writeFileSync(paths.replyPath, message.type === "update-accepted" ? "accepted" : message.reason);
      process.send("replied");
    }
  });
  process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
}
setInterval(() => {}, 1_000);
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const replied = Promise.withResolvers<void>();
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          onChildSpawn: (child) => {
            child.on("message", (message) => {
              if (message === "replied") replied.resolve();
            });
          },
        },
      );
      const running = launcher.run();
      yield* Effect.promise(() => replied.promise);
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);

      assert.equal(yield* fs.readFileString(replyPath), "accepted");
      assert.isFalse(yield* fs.exists(restartPending));
    }),
  );

  it.effect("holds its lock while it serves and stops the server over IPC, marker set", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-control-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      const reportPath = path.join(root, "stopped-with-marker");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "database");
      const encoded = JSON.stringify({
        databasePath,
        reportPath,
        markerPath: path.join(root, "runtime", SERVICE_STOP_MARKER_FILE),
      });
      const childSource = `
const fs = require("node:fs");
const paths = ${encoded};
process.on("message", (message) => {
  if (message.type !== "stop") return;
  fs.writeFileSync(paths.reportPath, String(fs.existsSync(paths.markerPath)));
  process.exit(0);
});
process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath });
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const lockPath = serviceLauncherLockPath(root);
      const serving = Promise.withResolvers<void>();
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          lockPath,
          stopChildOverIpc: true,
          // The update request proves the child is up; refusing it leaves the server running.
          backupSpaceProbe: {
            readFreeBytes: () => {
              serving.resolve();
              return Promise.resolve(0);
            },
            canClone: () => Promise.resolve(false),
          },
        },
      );
      const running = launcher.run();
      yield* Effect.promise(() => Promise.race([serving.promise, running]));

      assert.isTrue(yield* Effect.promise(() => serviceLauncherIsRunning(lockPath)));
      // What losing the task's console does.
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);
      assert.equal(yield* fs.readFileString(reportPath), "true");
      assert.isFalse(yield* Effect.promise(() => serviceLauncherIsRunning(lockPath)));
    }),
  );

  it.effect("leaves a pending update alone when stopped while it starts up", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-startup-stop-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      // Recovery would roll this back: the target runtime is missing.
      const pending = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "update-1",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath: path.join(root, "userdata", "state.sqlite"),
          status: "pending",
        },
      } as const;
      yield* Effect.promise(() => writeServiceState(statePath, pending));
      const lockPath = serviceLauncherLockPath(root);
      const launcher = new Launcher(root, pending, { lockPath });

      const running = launcher.run();
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);

      assert.isFalse(yield* Effect.promise(() => serviceLauncherIsRunning(lockPath)));
      assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), pending);
    }),
  );

  it.effect("aborts the online database copy on Windows when stopped", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-online-stop-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      const databaseBytes = 8 * 1024 ** 2;
      const childSource = `
const { DatabaseSync } = require("node:sqlite");
const databasePath = ${JSON.stringify(databasePath)};
const db = new DatabaseSync(databasePath);
db.exec("PRAGMA journal_mode = WAL; CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY); PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO orchestration_events DEFAULT VALUES;");
require("node:fs").truncateSync(databasePath, ${databaseBytes});
process.on("message", (message) => { if (message.type === "stop") process.exit(0); });
process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: databasePath });
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          stopChildOverIpc: true,
          backupSpaceProbe: {
            readFreeBytes: () => Promise.resolve(1024 ** 4),
            readCloneMetadataSpace: () => Promise.resolve(undefined),
            // Runs just before the copy; the fake runtimes only start on the real platform.
            canClone: async () => {
              Object.defineProperty(process, "platform", { ...platform, value: "win32" });
              return false;
            },
          },
        },
      );
      // Stop after the first real write. A filesystem notification can arrive after the
      // entire copy, even with a very large source file.
      let copied = 0;
      const open = NodeFSP.open;
      const spy = vi.spyOn(NodeFS.promises, "open").mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (args[1] === "w" && String(args[0]).endsWith(`.staging${path.sep}database`)) {
          const write = handle.writeFile.bind(handle);
          handle.writeFile = async (...chunk) => {
            await write(...chunk);
            if (copied === 0) void launcher.stop("SIGTERM");
            copied = (await handle.stat()).size;
          };
        }
        return handle;
      });
      NodeModule.syncBuiltinESMExports();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          Object.defineProperty(process, "platform", platform);
          spy.mockRestore();
          NodeModule.syncBuiltinESMExports();
        }),
      );
      yield* Effect.promise(() => launcher.run());

      assert.isAbove(copied, 0);
      assert.isBelow(copied, databaseBytes);
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.update?.status, "pending");
      assert.deepEqual(yield* fs.readDirectory(path.join(root, "runtime", "db-backup")), []);
    }),
  );

  it.effect("starts no trial when stopped during the pre-update backup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-backup-stop-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const childSource = "setInterval(() => {}, 1000);\n";
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      const dbPath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
      yield* fs.writeFileString(dbPath, "database");
      const pending = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "update-1",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath,
          status: "pending",
        },
      } as const;
      yield* Effect.promise(() => writeServiceState(statePath, pending));
      const spawned: Array<string> = [];
      const launcher = new Launcher(root, pending, {
        onChildSpawn: (child) => {
          spawned.push(child.spawnargs.join(" "));
        },
      });

      // Recovery is already queued, so this stop lands while the backup runs.
      const running = launcher.run();
      yield* Effect.promise(() => launcher.stop("SIGTERM"));
      yield* Effect.promise(() => running);

      // A trial started here arms its 30-minute prepared timer, which keeps the stopped launcher alive.
      assert.deepEqual(spawned, []);
      assert.deepEqual(yield* Effect.promise(() => readServiceState(statePath)), pending);
      const backupDir = path.join(root, "runtime", "db-backup", "update-1");
      assert.isFalse(yield* fs.exists(backupDir));
      assert.isFalse(yield* fs.exists(`${backupDir}.staging`));
    }),
  );

  it.effect("records no update when the server exits during the backup check", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-exit-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const databasePath = path.join(root, "userdata", "state.sqlite");
      yield* fs.makeDirectory(path.dirname(databasePath), { recursive: true });
      yield* fs.writeFileString(databasePath, "database");
      const encoded = JSON.stringify({ databasePath });
      const childSource = `
const paths = ${encoded};
process.send({ type: "request-update", targetVersion: "1.1.0", dbPath: paths.databasePath }, () =>
  process.exit(3),
);
setInterval(() => {}, 1_000);
`;
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          childSource,
        );
      }
      yield* Effect.promise(() =>
        writeServiceState(statePath, {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
        }),
      );
      const launcher = new Launcher(
        root,
        yield* Effect.promise(() => readServiceState(statePath)),
        {
          backupSpaceProbe: {
            readFreeBytes: () => {
              const child = spawnedChildren.at(-1)!;
              return new Promise((resolve) => {
                if (!child.connected) resolve(Number.MAX_SAFE_INTEGER);
                else child.once("disconnect", () => resolve(Number.MAX_SAFE_INTEGER));
              });
            },
          },
        },
      );
      const failure = yield* Effect.promise(() =>
        launcher.run().then(
          () => new Error("launcher unexpectedly completed"),
          (cause: unknown) => cause as Error,
        ),
      );

      assert.include(failure.message, "Active child exited unexpectedly (3)");
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.0.0");
      assert.isUndefined(state.update);
    }),
  );

  it.effect("reclaims partial backups left by killed updates before checking space", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-orphan-" });
      const databasePath = path.join(root, "state.sqlite");
      yield* writeSparseFile(databasePath, 10 * 1024 ** 3);
      const backupRoot = path.join(root, "runtime", "db-backup");
      const orphans = ["earlier-update.staging", "completed-update.verify"].map((entry) =>
        path.join(backupRoot, entry),
      );
      const completed = path.join(backupRoot, "completed-update");
      for (const orphan of orphans) {
        yield* fs.makeDirectory(orphan, { recursive: true });
        yield* fs.writeFileString(path.join(orphan, "database"), "partial copy");
      }
      yield* fs.makeDirectory(completed);
      yield* fs.writeFileString(path.join(completed, "database"), "complete copy");

      const blocker = yield* Effect.promise(() =>
        databaseBackupBlocker(root, databasePath, {
          readFreeBytes: (directory) => {
            assert.equal(directory, backupRoot);
            return Promise.resolve((orphans.some(NodeFS.existsSync) ? 8 : 11) * 1024 ** 3);
          },
          canClone: (database, directory) => {
            assert.equal(database, databasePath);
            assert.equal(directory, backupRoot);
            return Promise.resolve(false);
          },
        }),
      );

      assert.isUndefined(blocker);
      assert.deepEqual(yield* fs.readDirectory(backupRoot), ["completed-update"]);
      assert.equal(yield* fs.readFileString(path.join(completed, "database")), "complete copy");
    }),
  );

  it.effect.each(["copies", "rejects clone flags"] as const)(
    "keeps WAL commits in the backup when another process closes the database mid-copy and cp %s",
    (cp) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-backup-bystander-" });
        const statePath = path.join(root, "runtime", "service-state.json");
        const dbPath = path.join(root, "userdata", "state.sqlite");
        yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });

        // A server stopped with its latest commits only in the WAL.
        const server = new NodeSqlite.DatabaseSync(dbPath);
        server.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
        server.exec(
          "CREATE TABLE events (payload TEXT); INSERT INTO events VALUES ('checkpointed');",
        );
        server.exec("PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO events VALUES ('only in WAL');");
        for (const suffix of ["", "-wal", "-shm"]) {
          yield* fs.copyFile(`${dbPath}${suffix}`, `${dbPath}${suffix}.left`);
        }
        server.close();
        for (const suffix of ["", "-wal", "-shm"]) {
          yield* fs.rename(`${dbPath}${suffix}.left`, `${dbPath}${suffix}`);
        }

        // A CLI command such as `t3 auth session issue` opens and closes the database mid-copy.
        const bin = path.join(root, "bin");
        yield* fs.makeDirectory(bin, { recursive: true });
        yield* fs.writeFileString(
          path.join(bin, "cp"),
          `#!${process.execPath}
const { copyFileSync } = require("node:fs");
const args = process.argv.slice(2);
const [source, destination] = args.slice(-2);
const rejected = ${cp === "rejects clone flags"} && args.length > 2;
if (!rejected) copyFileSync(source, destination);
if (destination.endsWith("/database") || destination.endsWith("/database-wal")) {
  const bystander = new (require("node:sqlite").DatabaseSync)(source.replace(/-wal$/, ""));
  bystander.prepare("SELECT count(*) FROM sqlite_schema").get();
  bystander.close();
}
process.exit(rejected ? 1 : 0);
`,
        );
        yield* fs.chmod(path.join(bin, "cp"), 0o755);
        // The launcher only shells out to cp on Linux and macOS.
        vi.stubEnv("PATH", `${bin}:${(yield* HostProcess.Environment).PATH ?? ""}`);
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));

        const childSource = `
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
process.exit(context.update?.status === "pending" ? 1 : 0);
`;
        for (const version of ["1.0.0", "1.1.0"]) {
          yield* writeFakeRuntime(
            fs,
            path,
            path.join(root, "runtime", "versions", version),
            childSource,
          );
        }
        const pending = {
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.0.0",
          update: {
            id: "update-1",
            fromVersion: "1.0.0",
            targetVersion: "1.1.0",
            dbPath,
            status: "pending",
          },
        } as const;
        yield* Effect.promise(() => writeServiceState(statePath, pending));
        const launcher = new Launcher(root, pending, {
          backupSpaceProbe: { canClone: async () => false },
        });
        yield* Effect.promise(() =>
          launcher.run().then(
            () => Promise.reject(new Error("launcher unexpectedly completed")),
            () => Promise.resolve(),
          ),
        );

        const state = yield* Effect.promise(() => readServiceState(statePath));
        assert.equal(state.update?.status, "rolled-back");
        const restored = new NodeSqlite.DatabaseSync(dbPath);
        try {
          assert.deepEqual(
            restored
              .prepare("SELECT payload FROM events ORDER BY rowid")
              .all()
              .map((row) => row.payload),
            ["checkpointed", "only in WAL"],
          );
        } finally {
          restored.close();
        }
      }),
  );

  it.effect("waits for space when a rollback cannot copy the database backup back", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-restore-full-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const dbPath = path.join(root, "userdata", "statev2.sqlite");
      yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });
      // An open connection makes the restore copy into a second file.
      const bystander = new NodeSqlite.DatabaseSync(dbPath);
      yield* Effect.addFinalizer(() => Effect.sync(() => bystander.close()));
      bystander.exec("PRAGMA journal_mode = WAL; CREATE TABLE events (payload TEXT)");
      bystander.exec("INSERT INTO events VALUES ('before trial')");

      // Refuse cp for that file, so the launcher copies through node:fs, where the disk is full.
      const bin = path.join(root, "bin");
      yield* fs.makeDirectory(bin, { recursive: true });
      yield* fs.writeFileString(
        path.join(bin, "cp"),
        '#!/bin/sh\ncase "$*" in *.restore-*) exit 1 ;; esac\nexec /bin/cp "$@"\n',
      );
      yield* fs.chmod(path.join(bin, "cp"), 0o755);
      vi.stubEnv("PATH", `${bin}:${(yield* HostProcess.Environment).PATH ?? ""}`);
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      let full = true;
      const failed = Promise.withResolvers<void>();
      const copyFile = NodeFSP.copyFile;
      const copy = vi
        .spyOn(NodeFS.promises, "copyFile")
        .mockImplementation(async (from, to, mode) => {
          if (full && String(to).includes(".restore-")) {
            failed.resolve();
            throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
          }
          return copyFile(from, to, mode);
        });
      NodeModule.syncBuiltinESMExports();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          copy.mockRestore();
          NodeModule.syncBuiltinESMExports();
        }),
      );

      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          `
const context = JSON.parse(process.env.T3_SERVICE_LAUNCHER_CONTEXT);
if (context.update?.status === "pending") process.exit(1);
process.on("message", () => {});
process.send("ready");
`,
        );
      }
      const pending = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "update-1",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath,
          status: "pending",
        },
      } as const;
      yield* Effect.promise(() => writeServiceState(statePath, pending));
      yield* Effect.acquireRelease(
        Effect.sync(() => vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })),
        () => Effect.sync(() => vi.useRealTimers()),
      );
      const waiting = Promise.withResolvers<"waiting">();
      const ready = Promise.withResolvers<"ready">();
      const launcher = new Launcher(root, pending, {
        backupSpaceProbe: { canClone: async () => false },
        writeLog: (line) => {
          if (line.includes("Waiting for free space")) waiting.resolve("waiting");
        },
        onChildSpawn: (child) => {
          child.on("message", (message) => {
            if (message === "ready") ready.resolve("ready");
          });
        },
      });
      const ended = launcher.run().then(
        () => "launcher ended",
        (error: unknown) => `launcher ended: ${String(error)}`,
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await launcher.stop("SIGTERM");
          await ended;
        }),
      );

      yield* Effect.promise(() => Promise.race([failed.promise, ended]));
      assert.equal(yield* Effect.promise(() => Promise.race([waiting.promise, ended])), "waiting");
      full = false;
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(30_000));
      assert.equal(yield* Effect.promise(() => Promise.race([ready.promise, ended])), "ready");
      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.activeVersion, "1.0.0");
      assert.equal(state.update?.status, "rolled-back");
      const restored = new NodeSqlite.DatabaseSync(dbPath);
      try {
        assert.equal(restored.prepare("SELECT payload FROM events").get()?.payload, "before trial");
      } finally {
        restored.close();
      }
    }),
  );

  it.effect("logs why the pre-update database backup failed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-backup-failed-" });
      const statePath = path.join(root, "runtime", "service-state.json");
      const dbPath = path.join(root, "userdata", "missing.sqlite");
      for (const version of ["1.0.0", "1.1.0"]) {
        yield* writeFakeRuntime(
          fs,
          path,
          path.join(root, "runtime", "versions", version),
          "process.exit(0);",
        );
      }
      const pending = {
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.0.0",
        update: {
          id: "update-1",
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          dbPath,
          status: "pending",
        },
      } as const;
      yield* Effect.promise(() => writeServiceState(statePath, pending));
      const lines: Array<string> = [];
      const launcher = new Launcher(root, pending, {
        backupSpaceProbe: { canClone: async () => false },
        writeLog: (line) => lines.push(line),
      });
      yield* Effect.promise(() => launcher.run().catch(() => undefined));

      const state = yield* Effect.promise(() => readServiceState(statePath));
      assert.equal(state.update?.status, "failed");
      assert.equal(
        state.update?.status === "failed" ? state.update.reason : undefined,
        "db-backup-failed",
      );
      assert.isTrue(
        lines.some((line) => line.includes("Backing up the database") && line.includes("ENOENT")),
      );
    }),
  );

  it.effect("checks database backup space against clone or full-copy needs", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-blocker-" });
      const databasePath = path.join(root, "state.sqlite");
      yield* writeSparseFile(databasePath, 10 * 1024 ** 3);
      const check = (free: number, cloneable: boolean) =>
        Effect.promise(() =>
          databaseBackupBlocker(root, databasePath, {
            readFreeBytes: () => Promise.resolve(free),
            canClone: () => Promise.resolve(cloneable),
          }),
        );

      assert.isUndefined(yield* check(11 * 1024 ** 3, false));
      assert.isUndefined(yield* check(1.5 * 1024 ** 3, true));
      assert.include((yield* check(0.5 * 1024 ** 3, true)) ?? "", "1.0 GB needed, 0.5 GB free");
      const blocker = yield* check(8 * 1024 ** 3, false);
      assert.include(blocker ?? "", "Not enough free disk space");
      assert.include(blocker ?? "", "10.8 GB needed, 8.0 GB free");
      assert.include(blocker ?? "", "The server was not stopped");
    }),
  );

  it.effect("refuses updates when btrfs metadata cannot hold a reflinked backup", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-service-launcher-metadata-" });
      const databasePath = path.join(root, "state.sqlite");
      yield* writeSparseFile(databasePath, 8 * 1024 ** 3);
      const check = (
        metadata: { readonly free: number; readonly needed: number } | undefined,
        cloneable = true,
        signal?: AbortSignal,
      ) =>
        Effect.promise(() =>
          databaseBackupBlocker(
            root,
            databasePath,
            {
              readFreeBytes: () => Promise.resolve(1024 ** 4),
              canClone: () => Promise.resolve(cloneable),
              readCloneMetadataSpace: () => Promise.resolve(metadata),
            },
            signal,
          ),
        );

      const tight = { free: 256 * 1024 ** 2, needed: 512 * 1024 ** 2 };
      assert.isUndefined(yield* check(undefined));
      assert.include((yield* check(undefined, true, AbortSignal.abort())) ?? "", "took too long");
      assert.isUndefined(yield* check({ free: 1024 ** 3, needed: 512 * 1024 ** 2 }));
      assert.isUndefined(yield* check(tight, false));
      const blocker = yield* check(tight);
      assert.include(blocker ?? "", "metadata");
      assert.include(blocker ?? "", "512 MB needed, 256 MB free");
      assert.include(blocker ?? "", "The server was not stopped");
      // A missing filefrag must leave the extent count unknown, not guess one per page.
      assert.isUndefined(
        yield* Effect.promise(() => countExtents(databasePath, path.join(root, "no-filefrag"))),
      );
    }),
  );
});
