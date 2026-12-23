import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Net from "@t3tools/shared/Net";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import * as DeviceHost from "./DeviceHost.ts";
import * as SshDeviceHost from "./SshDeviceHost.ts";

const FORWARDS_HELD = "t3-device-forwards-held\n";
const encode = (text: string) => new TextEncoder().encode(text);

it.effect("preserves installed status after probes and cleans failed agent activation", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const modes: string[] = [];
    const owners: string[] = [];
    const tunnelArgs: string[][] = [];
    const tunnelStdins: ChildProcess.CommandOptions["stdin"][] = [];
    const commandArgs: string[][] = [];
    let forwards = 0;
    let failForward = true;
    let rejectConfig = true;
    const releases: Array<string | undefined> = [];
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
        const forwarding = command.args.includes("-L");
        (forwarding ? tunnelArgs : commandArgs).push(command.args.map(String));
        if (forwarding) tunnelStdins.push(command.options.stdin);
        let output = "";
        let exitCode = 0;
        if (forwarding) {
          if (failForward) {
            failForward = false;
            return yield* PlatformError.systemError({
              _tag: "AlreadyExists",
              module: "ChildProcess",
              method: "spawn",
              description: "Port already bound",
            });
          }
          forwards++;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              forwards--;
            }),
          );
        } else {
          const stdin = command.options.stdin;
          if (
            !stdin ||
            typeof stdin !== "object" ||
            !("stream" in stdin) ||
            !Stream.isStream(stdin.stream)
          )
            return yield* Effect.die("Missing script");
          const script = yield* stdin.stream.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => "",
              (a, b) => a + b,
            ),
          );
          const mode = /const mode = "([^"]+)"/.exec(script)?.[1] ?? "";
          modes.push(mode);
          owners.push(/const owner = "([^"]+)"/.exec(script)?.[1] ?? "");
          output = JSON.stringify({
            nodePath: "/node",
            platforms: [{ platform: "ios", available: true }],
            hubPort: 1234,
            hubToken: "hub-token",
            helpers: { serveSimAxSettings: null, serveSimCli: null },
            ...(mode === "agent-start"
              ? { daemonPort: 1235, token: "fixture", entryPath: "/agent.mjs" }
              : {}),
          });
          if (mode === "") {
            output = `${"verbose-prefix ".repeat(400)}PANIC: emulator SDK is broken\n`;
            exitCode = 1;
          }
        }
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: forwarding ? Stream.empty : Stream.make(encode(output)),
          stderr: forwarding ? Stream.make(encode(FORWARDS_HELD)) : Stream.empty,
          all: Stream.empty,
          exitCode: forwarding
            ? Effect.never
            : Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
          exitStatus: forwarding
            ? Effect.never
            : Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(exitCode) }),
          isRunning: Effect.succeed(forwarding),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    );
    const host = yield* SshDeviceHost.make(
      { kind: "ssh", id: "test", label: "Test", target: "test.example" },
      () =>
        rejectConfig
          ? Effect.fail(
              new DeviceHost.DeviceHostError({
                hostId: "test",
                step: "configuring agent access",
                cause: new Error("fixture failure"),
              }),
            )
          : Effect.void,
    ).pipe(
      Effect.provide(Layer.mergeAll(ServerConfig.layerTest(home, home), Net.layer)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.sync(() => {
            if (!request.url.endsWith("/rpc"))
              return HttpClientResponse.fromWeb(request, new Response("ok"));
            releases.push(request.headers.authorization);
            return HttpClientResponse.fromWeb(request, Response.json({ result: { ok: true } }));
          }),
        ),
      ),
    );
    yield* host.ensureReady(() => Effect.void);
    yield* SshDeviceHost.probe({
      kind: "ssh",
      id: "test",
      label: "Test",
      target: "test.example",
    }).pipe(
      Effect.provide(ServerConfig.layerTest(home, home)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    expect(new Set(owners).size).toBe(1);
    expect(owners[0]).toMatch(/^[a-f0-9]{24}$/);
    expect(forwards).toBe(1);
    expect(modes.filter((mode) => mode === "start")).toHaveLength(2);
    const ready = yield* host.current;
    expect(ready).not.toBeNull();
    if (ready) {
      const failed = yield* ready.run("emulator", ["-list-avds"]);
      expect(failed.code).toBe(1);
      expect(failed.stdout).toMatch(/^\[truncated\]/);
      expect(failed.stderr).toBe(failed.stdout.trim());
      expect(failed.stderr).toMatch(/PANIC: emulator SDK is broken$/);
    }
    yield* host.platformAvailability("ios");
    expect((yield* host.summary).hubInstalled).toBe(true);
    const failed = yield* host.ensureAgentReady(() => Effect.void).pipe(Effect.result);
    expect(failed._tag).toBe("Failure");
    expect(forwards).toBe(0);
    expect(modes.at(-1)).toBe("stop-agent");
    expect(yield* host.current).toBeNull();
    rejectConfig = false;
    yield* host.ensureAgentReady(() => Effect.void);
    yield* host.platformAvailability("ios");
    expect((yield* host.summary).agentDeviceInstalled).toBe(true);
    // Close releases agent sessions through the forwarded daemon.
    const agentReady = yield* host.current;
    yield* agentReady!.releaseAgentSession!("t3-session", "device");
    expect(releases).toEqual(["Bearer fixture"]);
    yield* host.stopAgent;
    expect(forwards).toBe(1);
    const multiplexingOff = ["ControlMaster=no", "ControlPath=none", "ControlPersist=no"];
    // A user's ssh config must not be able to drop the forwards while ssh still prints its marker.
    const forwardsKept = [...multiplexingOff, "ClearAllForwardings=no"];
    expect(tunnelArgs.length).toBeGreaterThan(0);
    for (const args of tunnelArgs) {
      for (const option of forwardsKept) {
        const index = args.indexOf(option);
        expect(index).toBeGreaterThan(0);
        expect(args[index - 1]).toBe("-o");
      }
      // The tunnel lives only as long as the server holds the write end of its stdin.
      expect(args).not.toContain("-N");
<<<<<<< HEAD
      expect(args.filter((arg) => arg.startsWith("ExitOnForwardFailure="))).toEqual([
        "ExitOnForwardFailure=no",
      ]);
      expect(args[args.indexOf("ExitOnForwardFailure=no") - 1]).toBe("-o");
      expect(args.filter((arg) => arg.startsWith("LogLevel="))).toEqual(["LogLevel=ERROR"]);
      expect(args[args.indexOf("LogLevel=ERROR") - 1]).toBe("-o");
      expect(args.slice(args.indexOf("test.example") + 1)).toEqual([
        "sh",
        "-c",
        "'echo t3-device-forwards-held >&2; exec cat >/dev/null'",
      ]);
=======
      const remote = args.slice(args.indexOf("test.example") + 1);
      expect(remote.slice(0, 3)).toEqual(["exec", "sh", "-c"]);
      expect(remote[3]).toContain("echo t3-device-forwards-held;");
      // Without heartbeats the host ends its own sshd connection, which a lost link never closes.
      expect(remote[3]).toMatch(/kill \$PPID'$/);
    }
    expect(tunnelStdins).toHaveLength(tunnelArgs.length);
    for (const stdin of tunnelStdins) {
      if (!Stream.isStream(stdin)) return yield* Effect.die("Missing heartbeat");
      const beat = yield* stdin.pipe(Stream.decodeText(), Stream.runHead);
      expect(Option.getOrNull(beat)).toBe("\n");
>>>>>>> refs/upstream-sync/pin
    }
    expect(commandArgs.length).toBeGreaterThan(0);
    for (const args of commandArgs) {
      for (const option of multiplexingOff) expect(args).not.toContain(option);
    }
    yield* host.stop;
    expect(forwards).toBe(0);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

type ForwardPorts = { hub: number; daemon: number | undefined };

const makeForwardingHost = Effect.fnUntraced(function* (
  readStderr: (ports: ForwardPorts) => Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  forwardStdout: Stream.Stream<Uint8Array> = Stream.empty,
) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped();
  const forwards: ForwardPorts[] = [];
  const requests: Array<{ url: string; authorization: string | undefined }> = [];
  const statuses: string[] = [];
  const agentEndpoints: DeviceHost.DeviceHostAgentReady["agentDevice"][] = [];
  let nextPort = 21000;
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
      expect(command.args).toContain("test.example");
      const forwarding = command.args.includes("-L");
      let stdout: Stream.Stream<Uint8Array> = Stream.empty;
      let stderr: Stream.Stream<Uint8Array, PlatformError.PlatformError> = Stream.empty;
      if (forwarding) {
        const listeners = command.args.flatMap((arg, index, args) => {
          if (arg !== "-L") return [];
          const match = /^127\.0\.0\.1:(\d+):127\.0\.0\.1:(1234|1235)$/.exec(
            String(args[index + 1]),
          );
          if (!match) throw new Error("Unexpected forwarded endpoint");
          return [{ local: Number(match[1]), remote: Number(match[2]) }];
        });
        const [hub, daemon] = listeners;
        expect(listeners.map(({ remote }) => remote)).toEqual(daemon ? [1234, 1235] : [1234]);
        const ports = { hub: hub!.local, daemon: daemon?.local };
        forwards.push(ports);
        stdout = forwardStdout;
        if (command.options.stderr === "pipe") stderr = readStderr(ports);
      } else {
        const stdin = command.options.stdin;
        if (
          !stdin ||
          typeof stdin !== "object" ||
          !("stream" in stdin) ||
          !Stream.isStream(stdin.stream)
        )
          return yield* Effect.die("Missing bootstrap script");
        const script = yield* stdin.stream.pipe(Stream.decodeText(), Stream.mkString);
        const mode = /const mode = "([^"]+)"/.exec(script)?.[1];
        expect(["probe", "start", "agent-start", "stop-agent", "stop"]).toContain(mode);
        stdout = Stream.make(
          encode(
            JSON.stringify({
              nodePath: "/node",
              platforms: [
                { platform: "ios", available: true },
                { platform: "android", available: false },
              ],
              hubPort: 1234,
              hubToken: "hub-token",
              helpers: { serveSimAxSettings: null, serveSimCli: null },
              ...(mode === "agent-start"
                ? { daemonPort: 1235, token: "fixture", entryPath: "/agent.mjs" }
                : {}),
            }),
          ),
        );
      }
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(123),
        stdout,
        stderr,
        all: Stream.empty,
        exitCode: forwarding ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        exitStatus: forwarding
          ? Effect.never
          : Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
        isRunning: Effect.succeed(forwarding),
        kill: () => Effect.void,
        stdin: Sink.drain,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      });
    }),
  );
  const host = yield* SshDeviceHost.make(
    { kind: "ssh", id: "test", label: "Test", target: "test.example" },
    ({ agentDevice }) =>
      Effect.sync(() => {
        agentEndpoints.push(agentDevice);
      }),
    (status) =>
      Effect.sync(() => {
        statuses.push(status);
      }),
  ).pipe(
    Effect.provide(ServerConfig.layerTest(home, home)),
    Effect.provideService(Net.NetService, {
      ...Net.make(),
      reserveLoopbackPort: (host) =>
        Effect.sync(() => {
          expect(host).toBe("127.0.0.1");
          return nextPort++;
        }),
    }),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.sync(() => {
          requests.push({ url: request.url, authorization: request.headers.authorization });
          const path = new URL(request.url).pathname;
          expect(request.method).toBe("GET");
          expect(["/readyz", "/health", "/api/devices"]).toContain(path);
          return HttpClientResponse.fromWeb(
            request,
            path === "/api/devices"
              ? Response.json({ simulators: [], emulators: [] })
              : new Response("ok"),
          );
        }),
      ),
    ),
  );
  return { host, forwards, requests, statuses, agentEndpoints };
});

const closedBeforeMarker = "SSH closed its error output before confirming its forwarded ports";
const bindFailure = (port: number) => `bind [127.0.0.1]:${port}: Address already in use\n`;
const remoteHubPortAliasFailure = bindFailure(1234);

it.effect.each([
  {
    name: "an alias port fails to bind",
    stderr: ({ hub }: ForwardPorts) =>
      Stream.make(
        encode(bindFailure(hub + 1)),
        encode(`channel_setup_fwd_listener_tcpip: cannot listen to port: ${hub + 1}\n`),
        encode("t3-device-"),
        encode("forwards-held\n"),
      ),
  },
  {
    name: "an alias listener fails to bind on the remote hub's port number",
    stderr: () => Stream.make(encode(remoteHubPortAliasFailure + FORWARDS_HELD)),
  },
  {
    name: "exactly 200 lines precede the marker",
    stderr: () => Stream.make(encode("SSH notice\n".repeat(200) + FORWARDS_HELD)),
  },
  {
    name: "a diagnostic and a repeated marker arrive after the first marker",
    stderr: ({ hub }: ForwardPorts) =>
      Stream.make(
        encode(FORWARDS_HELD + `bind [127.0.0.1]:${hub}: Address already in use\n` + FORWARDS_HELD),
      ),
  },
])("connects when $name", ({ stderr }) =>
  Effect.gen(function* () {
    const { host, forwards, requests, statuses } = yield* makeForwardingHost((ports) =>
      stderr(ports).pipe(Stream.concat(Stream.never)),
    );
    const connect = host.ensureReady(() => Effect.void);
    const [ready, shared] = yield* Effect.all([connect, connect], { concurrency: "unbounded" });
    const origin = `http://127.0.0.1:${forwards[0]!.hub}`;
    expect(forwards).toHaveLength(1);
    expect(ready.hub).toEqual({ origin, token: "hub-token" });
    expect(shared).toBe(ready);
    expect(yield* host.current).toBe(ready);
    expect(statuses).toEqual(["starting", "ready"]);
    yield* ready.devices.list;
    expect(requests).toEqual([
      { url: `${origin}/readyz`, authorization: undefined },
      { url: `${origin}/api/devices`, authorization: "Bearer hub-token" },
    ]);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each([
  {
    name: "the hub bind fails on a hub-only launch",
    port: "hub",
    withDaemon: false,
    precedingDiagnostic: "",
  },
  {
    name: "the hub bind fails after an alias bind failure on a two-forward launch",
    port: "hub",
    withDaemon: true,
    precedingDiagnostic: remoteHubPortAliasFailure,
  },
  {
    name: "the daemon bind fails on a two-forward launch",
    port: "daemon",
    withDaemon: true,
    precedingDiagnostic: "",
  },
] as const)(
  "refuses when $name even when ssh prints the marker and stays running",
  ({ port, withDaemon, precedingDiagnostic }) =>
    Effect.gen(function* () {
      const { host, forwards, requests, statuses, agentEndpoints } = yield* makeForwardingHost(
        (ports) => {
          if (withDaemon && ports.daemon === undefined) return Stream.make(encode(FORWARDS_HELD));
          return Stream.make(
            encode(precedingDiagnostic + bindFailure(ports[port]!) + FORWARDS_HELD),
          ).pipe(Stream.concat(Stream.never));
        },
      );
      if (withDaemon) {
        yield* host.ensureReady(() => Effect.void);
        const origin = `http://127.0.0.1:${forwards[0]!.hub}`;
        expect(requests.splice(0)).toEqual([{ url: `${origin}/readyz`, authorization: undefined }]);
        statuses.splice(0);
      }
      const connect = withDaemon ? host.ensureAgentReady : host.ensureReady;
      const failure = yield* Effect.flip(connect(() => Effect.void));
      const failedForwards = forwards.at(-1)!;
      if (withDaemon) expect(failedForwards.daemon).toBeDefined();
      const failedPort = failedForwards[port]!;
      expect(failure).toMatchObject({
        _tag: "DeviceHostError",
        hostId: "test",
        step: "forwarding ports",
        cause: new Error(
          `RuCode's own forward on 127.0.0.1:${failedPort} failed to bind\n` +
            precedingDiagnostic +
            bindFailure(failedPort) +
            FORWARDS_HELD,
        ),
      });
      expect(yield* host.current).toBeNull();
      expect(statuses).not.toContain("ready");
      expect(agentEndpoints).toEqual([]);
      expect(requests).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const portlessFailure = "Could not request local forwarding.\n" + FORWARDS_HELD;
const unknownFailure = "forward setup failed somewhere\n" + FORWARDS_HELD;
const stderrReadFailure = Stream.fail(
  PlatformError.systemError({ _tag: "Unknown", module: "ChildProcess", method: "stderr" }),
);
const markerWithSuffix = "t3-device-forwards-held (unexpected suffix)\n";
const paddedMarker = " t3-device-forwards-held \n";
const overflowTail = "x".repeat(1975) + "\n" + FORWARDS_HELD;
const blankLineOverflow = "\n".repeat(201) + FORWARDS_HELD;

it.effect.each([
  {
    name: "a portless forwarding failure precedes the marker",
    stderr: Stream.make(encode(portlessFailure)),
    reason: "unrecognised forward diagnostic: Could not request local forwarding.",
    tail: portlessFailure,
  },
  {
    name: "an unrecognised forwarding diagnostic precedes the marker",
    stderr: Stream.make(encode(unknownFailure)),
    reason: "unrecognised forward diagnostic: forward setup failed somewhere",
    tail: unknownFailure,
  },
  {
    name: "a portless forwarding failure follows an alias bind failure",
    stderr: Stream.make(encode(remoteHubPortAliasFailure + portlessFailure)),
    reason: "unrecognised forward diagnostic: Could not request local forwarding.",
    tail: remoteHubPortAliasFailure + portlessFailure,
  },
  {
    name: "stderr fails before the marker",
    stderr: stderrReadFailure,
    reason: closedBeforeMarker,
  },
  {
    name: "stderr fails after a complete notice and before the marker",
    stderr: Stream.make(encode("SSH notice\n")).pipe(Stream.concat(stderrReadFailure)),
    reason: closedBeforeMarker,
    tail: "SSH notice\n",
  },
  {
    name: "stderr is unreadable before the marker",
    stderr: Stream.die(new Error("unreadable stderr")),
    reason: closedBeforeMarker,
  },
  {
    name: "stderr ends empty",
    stderr: Stream.empty,
    reason: closedBeforeMarker,
  },
  {
    name: "stderr ends and the exact marker appears only on stdout",
    stderr: Stream.empty,
    stdout: Stream.make(encode(FORWARDS_HELD)),
    reason: closedBeforeMarker,
  },
  {
    name: "stderr ends with an incomplete diagnostic and no marker",
    stderr: Stream.make(encode("SSH notice")),
    reason: closedBeforeMarker,
    tail: "SSH notice",
  },
  {
    name: "stderr contains a line that starts with the marker",
    stderr: Stream.make(encode(markerWithSuffix)),
    reason: closedBeforeMarker,
    tail: markerWithSuffix,
  },
  {
    name: "stderr contains only a whitespace-padded marker",
    stderr: Stream.make(encode(paddedMarker)),
    reason: closedBeforeMarker,
    tail: paddedMarker,
  },
  {
    name: "201 lines precede the marker",
    stderr: Stream.make(encode("SSH notice\n".repeat(200) + overflowTail)),
    reason: "SSH printed more than 200 lines before confirming its forwarded ports",
    tail: overflowTail,
  },
  {
    name: "201 blank lines precede the marker",
    stderr: Stream.make(encode(blankLineOverflow)),
    reason: "SSH printed more than 200 lines before confirming its forwarded ports",
    tail: blankLineOverflow,
  },
])("refuses without an HTTP request when $name", ({ stderr, stdout, reason, tail }) =>
  Effect.gen(function* () {
    const { host, requests, statuses, agentEndpoints } = yield* makeForwardingHost(
      () => stderr,
      stdout,
    );
    const failure = yield* Effect.flip(host.ensureReady(() => Effect.void));
    expect(failure).toMatchObject({
      _tag: "DeviceHostError",
      hostId: "test",
      step: "forwarding ports",
      cause: new Error(tail ? `${reason}\n${tail}` : reason),
    });
    expect(yield* host.current).toBeNull();
    expect(statuses).not.toContain("ready");
    expect(agentEndpoints).toEqual([]);
    expect(requests).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("sends nothing until the stderr marker arrives and times out a missing marker", () =>
  Effect.gen(function* () {
    const reading = yield* Deferred.make<void>();
    const { host, forwards, requests, statuses } = yield* makeForwardingHost(() =>
      Stream.fromEffect(Deferred.succeed(reading, undefined).pipe(Effect.andThen(Effect.never))),
    );
    const connecting = yield* Effect.forkScoped(Effect.flip(host.ensureReady(() => Effect.void)));
    yield* Deferred.await(reading);
    yield* TestClock.adjust("14999 millis");
    expect(forwards).toHaveLength(1);
    expect(requests).toEqual([]);
    expect(yield* host.current).toBeNull();
    yield* TestClock.adjust("30001 millis");
    const failure = yield* Fiber.join(connecting);
    expect(failure).toMatchObject({
      _tag: "DeviceHostError",
      hostId: "test",
      step: "forwarding ports",
      cause: new Error("SSH did not confirm its forwarded ports."),
    });
    expect(forwards).toHaveLength(3);
    expect(yield* host.current).toBeNull();
    expect(statuses).not.toContain("ready");
    expect(requests).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("does not go ready on a forward whose ssh exited after confirming it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    // ssh held the ports long enough to print its marker, then exited and freed them.
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const forwarding = command._tag === "StandardCommand" && command.args.includes("-L");
        const output = JSON.stringify({
          nodePath: "/node",
          platforms: [{ platform: "ios", available: true }],
          hubPort: 1234,
          hubToken: "hub-token",
          helpers: { serveSimAxSettings: null, serveSimCli: null },
        });
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: forwarding ? Stream.empty : Stream.make(encode(output)),
          stderr: forwarding ? Stream.make(encode(FORWARDS_HELD)) : Stream.empty,
          all: Stream.empty,
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(forwarding ? 255 : 0)),
          exitStatus: Effect.succeed({
            _tag: "Exited",
            code: ChildProcessSpawner.ExitCode(forwarding ? 255 : 0),
          }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    );
    const statuses: string[] = [];
    const host = yield* SshDeviceHost.make(
      { kind: "ssh", id: "test", label: "Test", target: "test.example" },
      undefined,
      (status) =>
        Effect.sync(() => {
          statuses.push(status);
        }),
    ).pipe(
      Effect.provide(Layer.mergeAll(ServerConfig.layerTest(home, home), Net.layer)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(
        HttpClient.HttpClient,
        // Whoever took the freed port answers the readiness probe.
        HttpClient.make((request) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok"))),
        ),
      ),
    );
    const result = yield* host.ensureReady(() => Effect.void).pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    expect(statuses).not.toContain("ready");
    expect(yield* host.current).toBeNull();
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("lists Android devices without probing the host again once it reports Android", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    const modes: string[] = [];
    let androidInstalled = false;
    const spawner = ChildProcessSpawner.make((command) =>
      Effect.gen(function* () {
        if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
        const forwarding = command.args.includes("-L");
        let output = "";
        if (!forwarding) {
          const stdin = command.options.stdin;
          const script =
            stdin && typeof stdin === "object" && "stream" in stdin && Stream.isStream(stdin.stream)
              ? yield* stdin.stream.pipe(
                  Stream.decodeText(),
                  Stream.runFold(
                    () => "",
                    (a, b) => a + b,
                  ),
                )
              : "";
          const mode = /const mode = "([^"]+)"/.exec(script)?.[1] ?? "";
          modes.push(mode);
          output =
            mode === ""
              ? "Pixel_8\n"
              : JSON.stringify({
                  nodePath: "/node",
                  platforms: [
                    { platform: "ios", available: true },
                    { platform: "android", available: androidInstalled },
                  ],
                  hubPort: 1234,
                  hubToken: "hub-token",
                  helpers: { serveSimAxSettings: null, serveSimCli: null },
                });
        }
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: forwarding ? Stream.empty : Stream.make(encode(output)),
          stderr: forwarding ? Stream.make(encode(FORWARDS_HELD)) : Stream.empty,
          all: Stream.empty,
          exitCode: forwarding ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          exitStatus: forwarding
            ? Effect.never
            : Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
          isRunning: Effect.succeed(forwarding),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
    );
    const host = yield* SshDeviceHost.make({
      kind: "ssh",
      id: "test",
      label: "Test",
      target: "test.example",
    }).pipe(
      Effect.provide(Layer.mergeAll(ServerConfig.layerTest(home, home), Net.layer)),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(
                request.url.endsWith("/api/devices")
                  ? JSON.stringify({ simulators: [], emulators: [] })
                  : "ok",
              ),
            ),
          ),
        ),
      ),
    );
    const ready = yield* host.ensureReady(() => Effect.void);
    const androidNames = ready.devices.list.pipe(
      Effect.map((list) =>
        list.devices.filter((device) => device.platform === "android").map((device) => device.name),
      ),
    );

    modes.splice(0);

    expect(yield* androidNames).toEqual([]);
    expect(modes.splice(0)).toEqual(["probe"]);
    expect(yield* androidNames).toEqual([]);
    expect(modes.splice(0)).toEqual(["probe"]);

    // The SDK appears after connecting, so the next listing still probes the host.
    androidInstalled = true;
    expect(yield* androidNames).toEqual(["Pixel_8"]);
    expect(modes.splice(0)).toEqual(["probe", ""]);

    // Android is now known to be available, so listing only runs `emulator -list-avds`.
    expect(yield* androidNames).toEqual(["Pixel_8"]);
    expect(modes.splice(0)).toEqual([""]);

    androidInstalled = false;
    expect((yield* host.platformAvailability("android")).available).toBe(false);
    expect(modes.splice(0)).toEqual(["probe"]);
    expect(yield* androidNames).toEqual([]);
    expect(modes.splice(0)).toEqual(["probe"]);

    androidInstalled = true;
    yield* host.inspect;
    expect(modes.splice(0)).toEqual(["probe"]);
    expect(yield* androidNames).toEqual(["Pixel_8"]);
    expect(modes.splice(0)).toEqual([""]);
    yield* host.stop;
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "keeps the SSH forward through slow health probes and reconnects once the hub stays down",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      let forwardSpawns = 0;
      let hubAnswers = true;
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
          const forwarding = command.args.includes("-L");
          // A fresh forward reaches a working hub again.
          if (forwarding && ++forwardSpawns > 1) hubAnswers = true;
          const output = JSON.stringify({
            nodePath: "/node",
            platforms: [{ platform: "ios", available: true }],
            hubPort: 1234,
            hubToken: "hub-token",
            helpers: { serveSimAxSettings: null, serveSimCli: null },
          });
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(123),
            stdout: forwarding ? Stream.empty : Stream.make(encode(output)),
            stderr: forwarding ? Stream.make(encode(FORWARDS_HELD)) : Stream.empty,
            all: Stream.empty,
            exitCode: forwarding ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
            exitStatus: forwarding
              ? Effect.never
              : Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
            isRunning: Effect.succeed(forwarding),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      );
      const host = yield* SshDeviceHost.make({
        kind: "ssh",
        id: "test",
        label: "Test",
        target: "test.example",
      }).pipe(
        Effect.provide(Layer.mergeAll(ServerConfig.layerTest(home, home), Net.layer)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            hubAnswers
              ? Effect.succeed(HttpClientResponse.fromWeb(request, new Response("ok")))
              : Effect.never,
          ),
        ),
      );
      yield* host.ensureReady(() => Effect.void);
      expect(forwardSpawns).toBe(1);

      // A loaded host can miss a probe or two without being gone; the forward stays up.
      hubAnswers = false;
      yield* TestClock.adjust("30 seconds");
      hubAnswers = true;
      yield* TestClock.adjust("2 minutes");
      expect(forwardSpawns).toBe(1);

      // A hub that keeps missing probes is still replaced.
      hubAnswers = false;
      // Recovery reset the miss count, so two new misses do not reconnect yet.
      yield* TestClock.adjust("30 seconds");
      expect(forwardSpawns).toBe(1);
      yield* TestClock.adjust("30 seconds");
      expect(forwardSpawns).toBe(2);
      yield* host.stop;
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, TestClock.layer())),
    ),
);

it.effect.each([
  {
    name: "a Windows PowerShell login shell",
    exitCode: 1,
    stderr: "sh : The term 'sh' is not recognized as the name of a cmdlet\r\n",
    shellEcho: "%OS%\r\nWindows_NT\r\n",
    nodePlatform: null,
    windows: true,
  },
  {
    name: "a Linux host without npm",
    exitCode: 1,
    stderr: "npm is missing from the non-interactive SSH PATH\n",
    shellEcho: "%OS% :OS\n",
    nodePlatform: "linux",
    windows: false,
  },
  {
    name: "an untrusted host key",
    exitCode: 255,
    stderr: "Host key verification failed.\r\n",
    shellEcho: "Windows_NT\n",
    nodePlatform: "win32",
    windows: false,
    connect: { reason: "host_key_unknown", detail: "Host key verification failed." },
  },
  {
    name: "a rejected login",
    exitCode: 255,
    stderr: "me@test.example: Permission denied (publickey).\n",
    shellEcho: "",
    nodePlatform: null,
    windows: false,
    connect: { reason: "auth", detail: "me@test.example: Permission denied (publickey)." },
  },
])(
  "probe failure on $name keeps the SSH cause",
  ({ exitCode, stderr, shellEcho, nodePlatform, windows, connect }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const shellChecks: string[] = [];
      const spawner = ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
          const remote = command.args.slice(command.args.indexOf("test.example") + 1).join(" ");
          const shellCheck = remote === "echo %OS% $env:OS";
          const platformCheck = remote === "node -p process.platform";
          if (shellCheck || platformCheck) shellChecks.push(remote);
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(123),
            stdout: Stream.make(
              new TextEncoder().encode(
                shellCheck ? shellEcho : platformCheck ? `${nodePlatform ?? ""}\n` : "",
              ),
            ),
            stderr: Stream.make(
              new TextEncoder().encode(shellCheck || platformCheck ? "" : stderr),
            ),
            all: Stream.empty,
            exitCode: Effect.succeed(
              ChildProcessSpawner.ExitCode(
                shellCheck ? 0 : platformCheck ? (nodePlatform === null ? 1 : 0) : exitCode,
              ),
            ),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(
                shellCheck ? 0 : platformCheck ? (nodePlatform === null ? 1 : 0) : exitCode,
              ),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            stdin: Sink.drain,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      );
      const failure = yield* SshDeviceHost.probe({
        kind: "ssh",
        id: "test",
        label: "Test",
        target: "test.example",
      }).pipe(
        Effect.provide(ServerConfig.layerTest(home, home)),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.flip,
      );
      expect(failure).toMatchObject({ _tag: "DeviceHostError", step: "probe" });
      const sshFailure = { _tag: "SshCommandError", exitCode, stderr };
      expect(failure.cause).toMatchObject(
        windows
          ? { _tag: "SshWindowsHostError", cause: sshFailure }
          : connect
            ? { _tag: "SshConnectError", ...connect, target: "test.example", cause: sshFailure }
            : sshFailure,
      );
      // A transport failure has no remote shell to ask.
      if (exitCode === 255) expect(shellChecks).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
