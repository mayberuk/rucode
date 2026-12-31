// oxlint-disable effecttsgo/node-builtin-import -- Executes the generated remote launcher in an isolated shell with fake commands and clock.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { launchOrReuseRemoteServer, type RemoteT3RunnerOptions } from "./tunnel.ts";

// Capture exactly the script sent over SSH, then run it with fake remote commands.
export const captureLauncherFor = Effect.fn("test.captureLauncher")(function* (
  runner: RemoteT3RunnerOptions,
) {
  let script = "";
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag === "StandardCommand") {
        const stdin = command.options.stdin;
        if (typeof stdin === "object" && "stream" in stdin && Stream.isStream(stdin.stream)) {
          script = yield* stdin.stream.pipe(Stream.decodeText(), Stream.mkString);
        }
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(123),
        stdout: Stream.make(new TextEncoder().encode('{"remotePort":3773}\n')),
        stderr: Stream.empty,
        all: Stream.empty,
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
  yield* launchOrReuseRemoteServer(
    { alias: "test", hostname: "test.invalid", username: null, port: null },
    undefined,
    runner,
  ).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    ),
  );
  return script;
});

export const captureLauncher = captureLauncherFor({ nodeScriptPath: "/fake/server.ts" });

function holdLock(path: string, held = true) {
  const db = new NodeSqlite.DatabaseSync(path);
  if (held) db.exec("BEGIN EXCLUSIVE;");
  return { [Symbol.dispose]: () => db.close() };
}

export function runLauncher(
  script: string,
  options: {
    readonly marker?: unknown;
    readonly archive?: boolean;
    readonly clearMarkerOnReady?: boolean;
    readonly recordedKind?: "managed" | "external";
    readonly clockJump?: number;
    readonly readyAt?: number;
    readonly initialPort?: number;
    // How ps reports the recorded server: exited but unreaped, or run by another account.
    readonly recordedServer?: {
      readonly stat?: string;
      readonly uid?: number;
      readonly ruid?: number;
    };
    // BusyBox ps rejects -p.
    readonly psWithoutPid?: boolean;
    // A boot service between two servers holds the home with no runtime record yet.
    readonly serviceServing?: boolean;
    // A server holds the home; `machine` is the claim file it left or still holds.
    readonly serverOwner?: { readonly machine: string; readonly held: boolean };
    readonly allowFailure?: boolean;
    // A RuCode user service on the remote. Starting it publishes its runtime record.
    readonly service?: {
      readonly platform: "linux" | "darwin";
      // How the unit names its home: as `.t3`, through a symlink to it, or some other directory.
      readonly serves?: "symlink" | "other";
      // Linux: not enabled. macOS: `launchctl disable`d, which older releases print as `true`.
      readonly disabled?: boolean | "true";
      // macOS: loaded in launchd with no process.
      readonly loaded?: boolean;
      // What the manager reports before anything starts it; absent is stopped.
      readonly state?: "active" | "activating" | "deactivating";
      readonly stopsAt?: number;
      readonly startFails?: boolean;
      // The start succeeds, but the server exits at once.
      readonly startCrashes?: boolean;
      // Linux: the unit sits where only the user manager looks.
      readonly managerOnly?: boolean;
      readonly noUserBus?: boolean;
      // macOS: nobody is logged in, so there is no gui domain.
      readonly loggedOut?: boolean;
    };
    // The desktop publishes runtime and removes the marker right after the first runtime read.
    readonly publishAfterFirstRuntimeRead?: boolean;
    // Writing a lock owner fails after the file is created (a full disk) until this clock time.
    readonly lockWritesFailUntil?: number;
    // Pre-existing launch locks to test recovery lock handling.
    readonly launchLocks?: {
      readonly lock?: string;
      readonly breakLock?: string;
      readonly releaseAt?: number;
    };
  },
) {
  const root = NodeURL.fileURLToPath(new URL("../../../", import.meta.url));
  const home = NodeFS.mkdtempSync(NodePath.join(root, "packages/ssh/.ssh-launcher-test-"));
  try {
    const bin = NodePath.join(home, "bin");
    const runtime = NodePath.join(home, ".t3/runtime");
    NodeFS.mkdirSync(bin);
    NodeFS.mkdirSync(runtime, { recursive: true });
    const markerPath = NodePath.join(runtime, "desktop-update-in-progress");
    if (options.marker)
      NodeFS.writeFileSync(
        markerPath,
        typeof options.marker === "string" ? options.marker : JSON.stringify(options.marker),
      );
    NodeFS.writeFileSync(NodePath.join(home, "clock"), "0");
    NodeFS.writeFileSync(NodePath.join(home, "events"), "");
    const executable = (name: string, body: string) =>
      NodeFS.writeFileSync(NodePath.join(bin, name), `#!/bin/sh\nset -eu\n${body}\n`, {
        mode: 0o755,
      });
    NodeFS.writeFileSync(
      NodePath.join(home, "clock.cjs"),
      `
const fs = require('node:fs');
Date.now = () => Number(fs.readFileSync(process.env.HOME + '/clock', 'utf8'));
`,
    );
    executable(
      options.archive ? "test-node" : "node",
      `
case "\${2:-}" in
  */server-runtime.json)
    # A started server publishes its runtime record, which the launch waits for.
    # The fake nohup runs in the background, so wait for it instead of racing it.
    if [ -e "$HOME/picked-port" ]; then
      while [ ! -e "$HOME/started-server" ]; do /bin/sleep 0.01; done
    fi
    if [ -e "$HOME/started-server" ]; then
      printf 'record %s\\n' "$(cat "$HOME/clock")" >> "$HOME/events"
      printf '%s 5999' "$(cat "$HOME/started-server")"
      exit 0
    fi
    NOW="$(cat "$HOME/clock")"
    printf 'runtime %s\\n' "$NOW" >> "$HOME/events"
    if [ "$NOW" -ge "$TEST_READY_AT" ] || [ -e "$2" ]; then printf '%s %s' "$TEST_SERVER_PID" 4888
    elif [ "$TEST_PUBLISH_AFTER_FIRST_READ" = 1 ]; then
      mkdir -p "\${2%/*}"
      printf '{}' > "$2"
      rm -f "$HOME/.t3/runtime/desktop-update-in-progress"
      exit 1
    elif [ -n "$TEST_INITIAL_PORT" ]; then printf '%s %s' "$TEST_SERVER_PID" "$TEST_INITIAL_PORT"
    else exit 1; fi ;;
  */port)
    printf 'start %s\\n' "$(cat "$HOME/clock")" >> "$HOME/events"
    touch "$HOME/picked-port"
    printf 5999 ;;
  [0-9]*)
    NOW="$(cat "$HOME/clock")"
    printf 'probe %s %s\\n' "$2" "$NOW" >> "$HOME/events"
    [ "$2" = 5999 ] || { [ "$2" = 4888 ] && { [ "$NOW" -ge "$TEST_READY_AT" ] || [ -e "$HOME/.t3/userdata/server-runtime.json" ]; }; } ;;
  */desktop-update-in-progress)
    printf 'marker %s\\n' "$(cat "$HOME/clock")" >> "$HOME/events"
    exec "$TEST_REAL_NODE" --require "$HOME/clock.cjs" "$@" ;;
  *) exec "$TEST_REAL_NODE" --require "$HOME/clock.cjs" "$@" ;;
esac`,
    );
    executable(
      "sleep",
      `awk -v seconds="$1" '{ printf "%.0f", $1 + seconds * 1000 }' "$HOME/clock" > "$HOME/clock.next"
mv "$HOME/clock.next" "$HOME/clock"
if [ "$TEST_CLEAR_MARKER" = 1 ] && [ "$(cat "$HOME/clock")" -ge "$TEST_READY_AT" ]; then
  rm -f "$HOME/.t3/runtime/desktop-update-in-progress"
fi
if [ -n "$TEST_CLOCK_JUMP" ] && [ ! -e "$HOME/jumped" ]; then
  printf '%s' "$TEST_CLOCK_JUMP" > "$HOME/clock"
  touch "$HOME/jumped"
fi
if [ -n "$TEST_RELEASE_LOCKS_AT" ] && [ ! -e "$HOME/released-locks" ] && [ "$(cat "$HOME/clock")" -ge "$TEST_RELEASE_LOCKS_AT" ]; then
  rm -f "$HOME/.t3/ssh-launch/.launch.lock" "$HOME/.t3/ssh-launch/.launch.lock.break"
  touch "$HOME/released-locks"
fi`,
    );
    executable("nohup", 'printf "%s" "$$" > "$HOME/started-server"');
    // The test process stands in for a recorded server; report the serve command it would run.
    executable(
      "ps",
      `if [ "$TEST_PS_WITHOUT_PID" = 1 ]; then
  case " $* " in *" -p "*) printf 'ps: unrecognized option: p\\n' >&2; exit 1 ;; esac
fi
if [ "$*" = "-ww -o args= -p $TEST_SERVER_PID" ]; then
  printf '/bin/sh %s/.t3/ssh-launch/test-target/run-t3.sh serve --host 127.0.0.1 --port 5999\\n' "$HOME"
  exit 0
fi
if [ -n "$TEST_SERVER_STAT" ] && [ "$*" = "-o stat= -p $TEST_SERVER_PID" ]; then
  printf '%s\\n' "$TEST_SERVER_STAT"
  exit 0
fi
if [ -n "$TEST_SERVER_UID$TEST_SERVER_RUID" ] && [ "$*" = "-o ruid= -o uid= -p $TEST_SERVER_PID" ]; then
  printf '%s %s\\n' "\${TEST_SERVER_RUID:-$(id -u)}" "\${TEST_SERVER_UID:-$(id -u)}"
  exit 0
fi
PATH=/usr/bin:/bin exec ps "$@"`,
    );
    // Always faked, so no launcher run can reach the service manager of the machine running tests.
    const serviceState = `STATE="$TEST_SERVICE_STATE"
if [ "$(cat "$HOME/clock")" -ge "$TEST_SERVICE_STOPS_AT" ]; then STATE=; fi`;
    const publishRuntime = `if [ "$TEST_SERVICE_START_CRASHES" = 1 ]; then exit 0; fi
mkdir -p "$HOME/.t3/userdata"; printf '{}' > "$HOME/.t3/userdata/server-runtime.json"`;
    executable(
      "systemctl",
      `if [ -z "$TEST_SERVICE_BUS" ]; then printf 'Failed to connect to bus.\\n' >&2; exit 1; fi
${serviceState}
case "$*" in
  "--user is-active t3code.service")
    printf '%s\\n' "\${STATE:-inactive}"
    if [ "$STATE" = active ]; then exit 0; fi
    exit 3 ;;
  "--user show -p FragmentPath -p ActiveState -p UnitFileState t3code.service")
    printf 'ActiveState=%s\\nFragmentPath=%s\\nUnitFileState=%s\\n' "\${STATE:-inactive}" "$TEST_SERVICE_FRAGMENT" "$TEST_SERVICE_UNIT_STATE"
    exit 0 ;;
esac
printf 'service systemctl %s\\n' "$*" >> "$HOME/events"
if [ "$*" = "--user start t3code.service" ]; then
  if [ "$TEST_SERVICE_START_FAILS" = 1 ]; then printf 'Unit failed to start.\\n' >&2; exit 1; fi
  ${publishRuntime}
fi`,
    );
    executable(
      "launchctl",
      `${serviceState}
GUI="gui/$(id -u)"
case "$1 \${2:-}" in
  "print-disabled $GUI" | "print-disabled user/$(id -u)")
    if [ -n "$TEST_SERVICE_LOGGED_OUT" ] && [ "$2" = "$GUI" ]; then exit 125; fi
    printf 'disabled services = {\\n\\t"com.t3tools.t3code.service" => %s\\n}\\n' "\${TEST_SERVICE_DISABLED_AS:-enabled}"
    exit 0 ;;
  "print $GUI")
    if [ -n "$TEST_SERVICE_LOGGED_OUT" ]; then exit 125; fi
    exit 0 ;;
  "print $GUI/com.t3tools.t3code.service")
    if [ -n "$STATE" ]; then printf '\\tpid = 42\\n'; exit 0; fi
    if [ "$TEST_SERVICE_LOADED" = 1 ]; then printf '\\tstate = waiting\\n'; exit 0; fi
    exit 113 ;;
esac
printf 'service launchctl %s\\n' "$*" >> "$HOME/events"
if [ "$1" = enable ]; then touch "$HOME/enabled"; exit 0; fi
if [ -n "$TEST_SERVICE_LOGGED_OUT" ]; then printf 'Bootstrap failed: 125\\n' >&2; exit 125; fi
if [ "$1" = bootstrap ] && [ -n "$TEST_SERVICE_DISABLED_AS" ] && [ ! -e "$HOME/enabled" ]; then
  printf 'Bootstrap failed: 119: Service is disabled\\n' >&2; exit 119
fi
if [ "$TEST_SERVICE_START_FAILS" = 1 ]; then printf 'Bootstrap failed: 5\\n' >&2; exit 5; fi
${publishRuntime}`,
    );
    const service = options.service;
    let plistPath = "";
    let unitPath = "";
    if (service) {
      const os = service.platform === "darwin" ? "Darwin" : "Linux";
      executable(
        "uname",
        `if [ "\${1:-}" = -s ]; then printf '${os}\\n'; else exec /usr/bin/uname "$@"; fi`,
      );
      // The service wait's deadline follows the fake clock.
      executable(
        "date",
        `if [ "$*" = "+%s" ]; then awk '{ printf "%d\\n", $1 / 1000 }' "$HOME/clock"; else PATH=/usr/bin:/bin exec date "$@"; fi`,
      );
      const t3Home = NodePath.join(home, ".t3");
      let served = t3Home;
      if (service.serves === "symlink") {
        // Needs quoting in a systemd unit and escaping in a plist.
        served = NodePath.join(home, "t3 & link");
        NodeFS.symlinkSync(t3Home, served);
      } else if (service.serves === "other") {
        served = NodePath.join(home, "other-home");
        NodeFS.mkdirSync(served);
      }
      if (service.platform === "linux") {
        const config = service.managerOnly ? "manager-config" : ".config";
        const units = NodePath.join(home, config, "systemd/user");
        NodeFS.mkdirSync(NodePath.join(units, "default.target.wants"), { recursive: true });
        const value = /\s/.test(served) ? `"${served}"` : served;
        unitPath = NodePath.join(units, "t3code.service");
        NodeFS.writeFileSync(
          unitPath,
          `[Service]\nEnvironment=T3CODE_HOME=${value}\nExecStart=/fake/t3\n`,
        );
        if (!service.disabled)
          NodeFS.symlinkSync(unitPath, NodePath.join(units, "default.target.wants/t3code.service"));
      } else {
        const agents = NodePath.join(home, "Library/LaunchAgents");
        NodeFS.mkdirSync(agents, { recursive: true });
        plistPath = NodePath.join(agents, "com.t3tools.t3code.service.plist");
        NodeFS.writeFileSync(
          plistPath,
          `<dict>\n  <key>EnvironmentVariables</key>\n  <dict>\n    <key>T3CODE_HOME</key>\n    <string>${served.replaceAll("&", "&amp;")}</string>\n  </dict>\n</dict>\n`,
        );
      }
    }
    const sshLaunchDir = NodePath.join(home, ".t3/ssh-launch");
    if (options.launchLocks) {
      NodeFS.mkdirSync(sshLaunchDir, { recursive: true });
      if (options.launchLocks.lock !== undefined)
        NodeFS.writeFileSync(NodePath.join(sshLaunchDir, ".launch.lock"), options.launchLocks.lock);
      if (options.launchLocks.breakLock !== undefined)
        NodeFS.writeFileSync(
          NodePath.join(sshLaunchDir, ".launch.lock.break"),
          options.launchLocks.breakLock,
        );
    }
    if (options.recordedKind) {
      const state = NodePath.join(home, ".t3/ssh-launch/test-target");
      NodeFS.mkdirSync(state, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(state, "pid"), String(process.pid));
      NodeFS.writeFileSync(NodePath.join(state, "port"), "5999");
      NodeFS.writeFileSync(NodePath.join(state, "managed"), options.recordedKind);
      const runner = script.split("cat >\"$RUNNER_NEXT\" <<'SH'\n")[1]?.split("\nSH\n")[0];
      if (!runner) throw new Error("runner missing");
      NodeFS.writeFileSync(NodePath.join(state, "run-t3.sh"), runner + "\n");
    }
    if (options.archive) {
      executable("node", 'printf "unexpected host node invocation\\n" >&2; exit 1');
      const version = NodePath.join(home, ".t3/runtime/versions/1.2.3");
      NodeFS.mkdirSync(version, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(version, ".install-complete"), "1.2.3");
      NodeFS.writeFileSync(
        NodePath.join(home, "helper.ts"),
        `
import * as Effect from "effect/Effect";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Command from "effect/cli/Command";
import { sshHelperCommand } from ${JSON.stringify(NodePath.join(root, "apps/server/src/cli/sshHelper.ts"))};
await Effect.runPromise(Command.runWith(sshHelperCommand, { version: "1.2.3" })(process.argv.slice(2)).pipe(Effect.provide(NodeServices.layer)));
`,
      );
      NodeFS.writeFileSync(
        NodePath.join(version, "t3"),
        `#!/bin/sh
set -eu
if [ "$1" = --version ]; then printf 1.2.3; exit; fi
[ "$1" = __ssh-helper ]
case "$2" in
  update-remaining) printf 'marker %s\\n' "$(cat "$HOME/clock")" >> "$HOME/events"; exec "$TEST_REAL_NODE" --require "$HOME/clock.cjs" "$HOME/helper.ts" "$2" "$3" ;;
  home-owned | owner-elsewhere) exec "$TEST_REAL_NODE" "$HOME/helper.ts" "$2" "$3" ;;
  runtime-port | pick-port | wait-ready) exec "$HOME/bin/test-node" - "$3" ;;
  *) exit 1 ;;
esac
`,
        { mode: 0o755 },
      );
    }
    using _serving = options.serviceServing
      ? holdLock(NodePath.join(runtime, "service-serving.lock"))
      : undefined;
    const userdata = NodePath.join(home, ".t3/userdata");
    const machines = NodePath.join(userdata, "server-owner-machines");
    if (options.serverOwner) NodeFS.mkdirSync(machines, { recursive: true });
    using _owner = options.serverOwner
      ? holdLock(NodePath.join(userdata, "server-owner.sqlite"))
      : undefined;
    using _machine = options.serverOwner
      ? holdLock(NodePath.join(machines, options.serverOwner.machine), options.serverOwner.held)
      : undefined;
    const result = NodeChildProcess.spawnSync("/bin/sh", ["-s", "--", "test-target"], {
      input: `kill() {
  if [ "$1" = -0 ]; then command kill "$@"; else
    printf 'kill %s\\n' "$*" >> "$HOME/events"
    return 1
  fi
}
printf() {
  if [ "$#" -eq 2 ] && [ "$1" = '%s\\n' ] && [ "$2" = "$$" ] && [ "$(cat "$HOME/clock")" -lt "$TEST_LOCK_WRITES_FAIL_UNTIL" ]; then
    return 1
  fi
  command printf "$@"
}
${script}`,
      encoding: "utf8",
      // The "waits for" tests load the server's source in eight new Node processes and take 18 s on a
      // passing CI runner, over 30 s on a loaded one. Below the test timeout, so a hang still shows its events.
      timeout: 50_000,
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: "",
        // Unset would default to the real user bus, should a real `systemctl` ever be reached.
        XDG_RUNTIME_DIR: NodePath.join(home, "no-user-bus"),
        DBUS_SESSION_BUS_ADDRESS: "",
        TEST_SERVICE_STATE: service?.state ?? "",
        TEST_SERVICE_STOPS_AT: String(service?.stopsAt ?? 1_000_000_000),
        TEST_SERVICE_BUS: service?.platform === "linux" && !service.noUserBus ? "1" : "",
        TEST_SERVICE_FRAGMENT: unitPath,
        TEST_SERVICE_UNIT_STATE: service?.disabled ? "disabled" : "enabled",
        TEST_SERVICE_LOADED: service?.loaded ? "1" : "0",
        TEST_SERVICE_DISABLED_AS:
          service?.disabled === "true" ? "true" : service?.disabled ? "disabled" : "",
        TEST_SERVICE_LOGGED_OUT: service?.loggedOut ? "1" : "",
        TEST_SERVICE_START_FAILS: service?.startFails ? "1" : "0",
        TEST_SERVICE_START_CRASHES: service?.startCrashes ? "1" : "0",
        NODE_COMPILE_CACHE: NodePath.join(home, "compile-cache"),
        PATH: `${bin}:/usr/bin:/bin`,
        TEST_REAL_NODE: process.execPath,
        TEST_CLEAR_MARKER: options.clearMarkerOnReady ? "1" : "0",
        TEST_CLOCK_JUMP: options.clockJump === undefined ? "" : String(options.clockJump),
        TEST_SERVER_PID: String(process.pid),
        TEST_READY_AT: String(options.readyAt ?? 1_000_000),
        TEST_INITIAL_PORT: options.initialPort === undefined ? "" : String(options.initialPort),
        TEST_SERVER_STAT: options.recordedServer?.stat ?? "",
        TEST_PS_WITHOUT_PID: options.psWithoutPid ? "1" : "0",
        TEST_SERVER_UID:
          options.recordedServer?.uid === undefined ? "" : String(options.recordedServer.uid),
        TEST_SERVER_RUID:
          options.recordedServer?.ruid === undefined ? "" : String(options.recordedServer.ruid),
        TEST_PUBLISH_AFTER_FIRST_READ: options.publishAfterFirstRuntimeRead ? "1" : "0",
        TEST_LOCK_WRITES_FAIL_UNTIL: String(options.lockWritesFailUntil ?? 0),
        TEST_RELEASE_LOCKS_AT:
          options.launchLocks?.releaseAt === undefined ? "" : String(options.launchLocks.releaseAt),
      },
    });
    if (result.error || (result.status !== 0 && !options.allowFailure))
      throw new Error(
        `launcher failed: ${result.error ?? result.status}\n${result.stderr}\n${result.stdout}\n${NodeFS.readFileSync(NodePath.join(home, "events"), "utf8")}`,
      );
    return {
      status: result.status,
      plistPath,
      stderr: result.stderr,
      output: result.status === 0 ? JSON.parse(result.stdout.trim()) : undefined,
      events: NodeFS.readFileSync(NodePath.join(home, "events"), "utf8").trim().split("\n"),
      now: Number(NodeFS.readFileSync(NodePath.join(home, "clock"), "utf8")),
      markerExists: NodeFS.existsSync(markerPath),
      breakLockExists: NodeFS.existsSync(NodePath.join(sshLaunchDir, ".launch.lock.break")),
    };
  } finally {
    NodeFS.rmSync(home, { recursive: true, force: true });
  }
}
