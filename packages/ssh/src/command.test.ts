import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  baseSshArgs,
  ownForwardBindFailure,
  parseSshResolveOutput,
  remoteStateKey,
  runSshCommand,
} from "./command.ts";
import { SshCommandError } from "./errors.ts";

const encoder = new TextEncoder();

const makeFailedProcess = (input: { readonly stdout: string; readonly stderr?: string }) => {
  const stdoutStream = Stream.make(encoder.encode(input.stdout));
  const stderrStream = input.stderr ? Stream.make(encoder.encode(input.stderr)) : Stream.empty;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(123),
    stdout: stdoutStream,
    stderr: stderrStream,
    all: Stream.empty,
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(1) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    stdin: Sink.drain,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
};

describe("ownForwardBindFailure", () => {
  const aliasBind = "bind [127.0.0.1]:45871: Address already in use";
  const aliasListen = "channel_setup_fwd_listener_tcpip: cannot listen to port: 45871";
  const aliasSocket = "socket [127.0.0.1]:45871: Too many open files";
  const aliasUnixBind = "cannot bind to path /tmp/x.sock: Address already in use";
  const ownBind = "bind [127.0.0.1]:45872: Address already in use";
  const ownListen = "channel_setup_fwd_listener_tcpip: cannot listen to port: 45872";
  const ownSocket = "socket [127.0.0.1]:45872: Too many open files";
  const ownFailure = "RuCode's own forward on 127.0.0.1:45872 failed to bind";
  const translatedBind = "bind [127.0.0.1]:45871: Adresse deja utilisee";
  const knownHostsWarning =
    "Warning: Permanently added 'host' (ED25519) to the list of known hosts.";
  const portlessBind = "bind: Address already in use";
  const forwardingSummary = "Could not request local forwarding.";

  it.each([
    ["alias bind and cannot-listen diagnostics", [aliasBind, aliasListen], [45872, 45873]],
    ["an alias cannot-listen diagnostic alone", [aliasListen], [45872]],
    ["IPv6 addresses", ["bind [::1]:45871: Address already in use"], [45872]],
    ["socket diagnostics", [aliasSocket], [45872]],
    ["Unix bind paths", [aliasUnixBind], [45872]],
    ["Unix listen paths", ["cannot listen on path /tmp/45872.sock: Permission denied"], [45872]],
    [
      "a Unix path with a colon-delimited own port",
      ["cannot bind to path /tmp/alias:45872: Address already in use"],
      [45872],
    ],
    ["translated failure text", [translatedBind], [45872]],
    ["an empty own port set", [aliasBind, aliasListen], []],
    ["duplicate alias diagnostics", [aliasBind, aliasBind], [45872]],
    ["a longer alias port containing the own port", [aliasBind], [4587]],
    ["a shorter alias port contained within the own port", ["bind [::1]:4587: Busy"], [45871]],
    ["a longer bind port ending with the own port", ["bind [::1]:14587: Busy"], [4587]],
    ["a shorter bind port matching the end of the own port", ["bind [::1]:4587: Busy"], [14587]],
    ["a longer alias socket port containing the own port", [aliasSocket], [4587]],
    [
      "a shorter alias socket port contained within the own port",
      ["socket [127.0.0.1]:4587: Too many open files"],
      [14587],
    ],
    ["a longer alias cannot-listen port containing the own port", [aliasListen], [4587]],
    [
      "a shorter alias cannot-listen port contained within the own port",
      ["channel_setup_fwd_listener_tcpip: cannot listen to port: 4587"],
      [14587],
    ],
    ["port zero outside the own set", ["bind [::1]:0: Busy"], [45872]],
    ["the highest TCP port outside the own set", ["socket [::1]:65535: Busy"], [45872]],
    ["a decimal port above the TCP port range", ["bind [::1]:65536: Busy"], [65535]],
    ["an empty bracketed address", ["bind []:45871: Busy"], [45872]],
    ["whitespace around an alias diagnostic", [` \t${aliasBind}\t \r`], [45872]],
    ["empty stderr", [], [45872]],
    ["blank stderr lines", ["", " \t\r"], [45872]],
    ["a known-hosts warning", [knownHostsWarning], [45872]],
  ] as const)("allows %s", (_name, lines, ownPorts) => {
    assert.strictEqual(ownForwardBindFailure(lines, ownPorts), null);
  });

  it.each([
    ["a bind diagnostic after alias failures", [aliasBind, aliasListen, ownBind], [45873, 45872]],
    ["a bind diagnostic before alias failures", [ownBind, aliasBind, aliasListen], [45872, 45873]],
    ["a cannot-listen diagnostic alone", [ownListen], [45872]],
    [
      "a cannot-listen diagnostic after alias failures",
      [aliasBind, aliasListen, ownListen],
      [45872],
    ],
    [
      "a cannot-listen diagnostic before alias failures",
      [ownListen, aliasBind, aliasListen],
      [45872],
    ],
    ["a socket diagnostic", [ownSocket], [45872]],
    ["duplicate own diagnostics", [ownBind, ownBind], [45872, 45872]],
    ["whitespace around a bind diagnostic", [` \t${ownBind}\t \r`], [45872]],
    ["whitespace around a cannot-listen diagnostic", [` \t${ownListen}\t \r`], [45872]],
    ["a port with leading zeroes", ["bind [127.0.0.1]:045872: Busy"], [45872]],
    [
      "a diagnostic after 200 earlier lines",
      [...Array<string>(200).fill(aliasBind), ownBind],
      [45872],
    ],
    ["a bind diagnostic after a known-hosts warning", [knownHostsWarning, ownBind], [45872]],
    ["a bind diagnostic after an alias Unix-path diagnostic", [aliasUnixBind, ownBind], [45872]],
    ["a bind diagnostic after an alias socket diagnostic", [aliasSocket, ownBind], [45872]],
    ["a bind diagnostic after an ambiguous error", [portlessBind, ownBind], [45872]],
    ["a bind diagnostic before an ambiguous error", [ownBind, portlessBind], [45872]],
    ["a socket diagnostic after an ambiguous error", [portlessBind, ownSocket], [45872]],
    ["a cannot-listen diagnostic after an ambiguous error", [portlessBind, ownListen], [45872]],
    ["a bind diagnostic after the local forwarding summary", [forwardingSummary, ownBind], [45872]],
  ] as const)("names RuCode's port for %s", (_name, lines, ownPorts) => {
    assert.strictEqual(ownForwardBindFailure(lines, ownPorts), ownFailure);
  });

  it("names RuCode's port when the failure text is translated", () => {
    assert.strictEqual(
      ownForwardBindFailure([translatedBind], [45871]),
      "RuCode's own forward on 127.0.0.1:45871 failed to bind",
    );
  });

  it.each([
    ["bind [::1]:0: Busy", 0, "RuCode's own forward on 127.0.0.1:0 failed to bind"],
    ["socket [::1]:65535: Busy", 65535, "RuCode's own forward on 127.0.0.1:65535 failed to bind"],
  ] as const)("matches the boundary port in %s", (line, port, reason) => {
    assert.strictEqual(ownForwardBindFailure([line], [port]), reason);
  });

  it.each([
    portlessBind,
    "getaddrinfo: Name or service not known",
    "socket: Too many open files",
    "listen: Permission denied",
    "fwd: Permission denied",
    "FORWARD: Permission denied",
    "error: bind [::1]:45871: Busy",
    "error: socket [::1]:45871: Busy",
    "error: channel_setup_fwd_listener_tcpip: cannot listen to port: 45871",
    "error: cannot bind to path /tmp/x.sock: Busy",
    "BIND [::1]:45871: Busy",
    "channel_setup_fwd_listener_tcpip: cannot listen to port: 45871: Busy",
    "channel_setup_fwd_listener_tcpip: cannot listen to port: 45871x",
    "bind [::1]:-1: Busy",
    "bind [::1]:: Busy",
    "bind [::1]:45871x: Busy",
    "bind [::1]:45871:",
    "bind [::1]]:45871: Busy",
    "socket 127.0.0.1:45871: Busy",
    "cannot bind to path",
    "cannot bind on path /tmp/x.sock: Busy",
    "cannot listen to path /tmp/x.sock: Busy",
  ])("refuses an unrecognised diagnostic: %s", (line) => {
    assert.strictEqual(
      ownForwardBindFailure([aliasBind, line, aliasListen], [45872]),
      `unrecognised forward diagnostic: ${line}`,
    );
  });

  it.each([
    ["a known-hosts warning", knownHostsWarning],
    ["an alias Unix-path diagnostic", aliasUnixBind],
    ["an alias socket diagnostic", aliasSocket],
  ] as const)("refuses a portless bind error after %s", (_name, line) => {
    assert.strictEqual(
      ownForwardBindFailure([line, portlessBind], [45872]),
      `unrecognised forward diagnostic: ${portlessBind}`,
    );
  });

  it("refuses when OpenSSH reports that none of the local forwards succeeded", () => {
    assert.strictEqual(
      ownForwardBindFailure([aliasBind, aliasListen, forwardingSummary], [45872]),
      `unrecognised forward diagnostic: ${forwardingSummary}`,
    );
  });

  it("refuses an ambiguous failure even without an own port to match", () => {
    assert.strictEqual(
      ownForwardBindFailure([" \tbind: Address already in use \r"], []),
      "unrecognised forward diagnostic: bind: Address already in use",
    );
  });

  it("reports the first unrecognised diagnostic when neither identifies an own port", () => {
    assert.strictEqual(
      ownForwardBindFailure(
        ["getaddrinfo: Name or service not known", "socket: Too many open files"],
        [45872],
      ),
      "unrecognised forward diagnostic: getaddrinfo: Name or service not known",
    );
  });

  it.each([
    [
      199,
      `forward: ${"x".repeat(190)}`,
      `unrecognised forward diagnostic: forward: ${"x".repeat(190)}`,
    ],
    [
      200,
      `forward: ${"x".repeat(191)}`,
      `unrecognised forward diagnostic: forward: ${"x".repeat(191)}`,
    ],
    [
      201,
      `forward: ${"x".repeat(191)}!`,
      `unrecognised forward diagnostic: forward: ${"x".repeat(191)}`,
    ],
  ] as const)("limits an unrecognised diagnostic of %i characters", (_length, line, reason) => {
    assert.strictEqual(ownForwardBindFailure([line], [45872]), reason);
  });
});

describe("ssh command", () => {
  it.effect("parses resolved ssh config output into a target", () =>
    Effect.sync(() => {
      assert.deepEqual(
        parseSshResolveOutput(
          "devbox",
          ["hostname devbox.example.com", "user julius", "port 2222", ""].join("\n"),
        ),
        {
          alias: "devbox",
          hostname: "devbox.example.com",
          username: "julius",
          port: 2222,
        },
      );
    }),
  );

  it.effect("passes an option-shaped alias to ssh as the destination", () => {
    const spawned: Array<ReadonlyArray<string>> = [];
    const spawner = ChildProcessSpawner.make((command) => {
      if (ChildProcess.isStandardCommand(command)) spawned.push(command.args.map(String));
      return Effect.succeed(makeFailedProcess({ stdout: "", stderr: "bad hostname\n" }));
    });
    return runSshCommand(
      { alias: "-oProxyCommand=false", hostname: "devbox", username: null, port: null },
      { remoteCommandArgs: ["sh", "-s"] },
    ).pipe(
      Effect.flip,
      Effect.map(() => {
        assert.deepEqual(spawned[0]?.slice(-4), ["--", "-oProxyCommand=false", "sh", "-s"]);
      }),
      Effect.provide(
        Layer.merge(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
          Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ),
    );
  });

  it.effect("overrides an alias's RemoteCommand, RequestTTY and forwards", () =>
    Effect.sync(() => {
      const target = { alias: "devbox", hostname: "devbox", username: null, port: 2222 };
      assert.deepEqual(baseSshArgs(target, { batchMode: "yes" }), [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "RemoteCommand=none",
        "-o",
        "RequestTTY=no",
        "-o",
        "ClearAllForwardings=yes",
        "-p",
        "2222",
      ]);
    }),
  );

  it.effect("passes tunnel options with the default batch mode", () =>
    Effect.sync(() => {
      const target = { alias: "devbox", hostname: "devbox", username: null, port: 2222 };
      assert.deepEqual(baseSshArgs(target, { forwardsPorts: true }), [
        "-o",
        "BatchMode=no",
        "-o",
        "ConnectTimeout=10",
        "-o",
        "RemoteCommand=none",
        "-o",
        "RequestTTY=no",
        "-o",
        "ExitOnForwardFailure=no",
        "-p",
        "2222",
      ]);
    }),
  );

  // Remote servers store state under this key, so it must not change across releases.
  it.effect("derives a stable remote state key", () =>
    Effect.gen(function* () {
      assert.equal(
        yield* remoteStateKey({
          alias: "devbox",
          hostname: "devbox.example.com",
          username: "julius",
          port: 2222,
        }),
        "711bc738002d72fd",
      );
      assert.equal(
        yield* remoteStateKey({
          alias: "fixture",
          hostname: "fixture",
          username: null,
          port: null,
        }),
        "326264c4f08c8a0c",
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect("redacts credentials from stdout in non-zero command failures", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(makeFailedProcess({ stdout: '{"credential":"pairing-secret"}\n' })),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);
    const layerProcess = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerSpawner);

    return Effect.gen(function* () {
      const result = yield* Effect.result(
        runSshCommand(
          {
            alias: "devbox",
            hostname: "devbox.example.com",
            username: "julius",
            port: 2222,
          },
          { remoteCommandArgs: ["sh", "-s"] },
        ),
      );

      assert.isTrue(Result.isFailure(result));
      if (Result.isFailure(result)) {
        assert.instanceOf(result.failure, SshCommandError);
        assert.equal(result.failure.message, '{"credential":"[redacted]"}');
        assert.equal(result.failure.stdout, '{"credential":"[redacted]"}\n');
      }
    }).pipe(Effect.provide(layerProcess));
  });

  it.effect("keeps redacted output the command emitted before timing out", () => {
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(123),
          stdout: Stream.concat(
            Stream.make(encoder.encode('PROGRESS: extracting\n{"credential":"pairing-secret"}\n')),
            Stream.never,
          ),
          stderr: Stream.concat(
            Stream.make(encoder.encode("REMOTE: waiting for archive extraction\n")),
            Stream.never,
          ),
          all: Stream.empty,
          exitCode: Effect.never,
          exitStatus: Effect.never,
          isRunning: Effect.succeed(true),
          kill: () => Effect.void,
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        }),
      ),
    );
    const layerSpawner = Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner);

    return Effect.gen(function* () {
      const fiber = yield* runSshCommand(
        { alias: "devbox", hostname: "devbox", username: null, port: null },
        { remoteCommandArgs: ["sh", "-s"], timeoutMs: 1_000, keepErrorOutputTail: true },
      ).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("1 second");
      const failure = yield* Fiber.join(fiber);

      assert.instanceOf(failure, SshCommandError);
      assert.equal(failure.exitCode, null);
      assert.equal(failure.stdout, 'PROGRESS: extracting\n{"credential":"[redacted]"}\n');
      assert.equal(failure.stderr, "REMOTE: waiting for archive extraction\n");
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, layerSpawner)));
  });
});
