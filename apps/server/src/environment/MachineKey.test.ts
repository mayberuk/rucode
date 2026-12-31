import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import { readMachineKey } from "./MachineKey.ts";

const linux = (read: Effect.Effect<string, PlatformError.PlatformError>) =>
  readMachineKey.pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({
        readFileString: (path) => {
          expect(path).toBe("/etc/machine-id");
          return read;
        },
      }),
    ),
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: () => Effect.die("Linux uses the machine-id file"),
    }),
    Effect.provide(NodeCrypto.layerDigest),
  );

it.effect("uses the same salted key for repeated reads of one machine id", () =>
  Effect.gen(function* () {
    const first = yield* linux(Effect.succeed("00000000000000000000000000000001\n"));
    const second = yield* linux(Effect.succeed("00000000000000000000000000000001"));
    expect([first, second]).toEqual([
      "56f9032bb6288093c17f4efbb656de2c",
      "56f9032bb6288093c17f4efbb656de2c",
    ]);
  }),
);

it.effect("uses a different salted key for a different machine id", () =>
  Effect.gen(function* () {
    expect(yield* linux(Effect.succeed("00000000000000000000000000000002\n"))).toBe(
      "ab9b49e9509537d504620365b8b7959f",
    );
  }),
);

it.effect.each(["PermissionDenied", "NotFound"] as const)(
  "returns null when reading the Linux machine id fails with %s",
  (tag) =>
    Effect.gen(function* () {
      expect(
        yield* linux(
          Effect.fail(
            PlatformError.systemError({
              _tag: tag,
              module: "FileSystem",
              method: "readFileString",
            }),
          ),
        ),
      ).toBeNull();
    }),
);

it.effect.each(["", " \n"])("returns null for an empty Linux machine id %j", (id) =>
  Effect.gen(function* () {
    expect(yield* linux(Effect.succeed(id))).toBeNull();
  }),
);

const ioregOutput = `+-o Mac  <class IOPlatformExpertDevice>
    {
      "IOPlatformSerialNumber" = "serial"
      "IOPlatformUUID" = "01234567-89AB-CDEF-0123-456789ABCDEF"
    }`;

const darwin = (
  result: Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError>,
) =>
  readMachineKey.pipe(
    Effect.provideService(HostProcess.Platform, "darwin"),
    Effect.provideService(
      FileSystem.FileSystem,
      FileSystem.makeNoop({ readFileString: () => Effect.die("macOS uses ioreg") }),
    ),
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: (input) => {
        expect(input).toEqual({
          command: "ioreg",
          args: ["-rd1", "-c", "IOPlatformExpertDevice"],
          timeout: "5 seconds",
          timeoutBehavior: "timedOutResult",
        });
        return result;
      },
    }),
    Effect.provide(NodeCrypto.layerDigest),
  );

const processOutput = (
  stdout: string,
  code: number | null = 0,
): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: code === null ? null : ChildProcessSpawner.ExitCode(code),
  timedOut: code === null,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

it.effect("hashes IOPlatformUUID from the macOS platform expert", () =>
  Effect.gen(function* () {
    expect(yield* darwin(Effect.succeed(processOutput(ioregOutput)))).toBe(
      "fbde9e1567dfe094245210d9e01e5666",
    );
  }),
);

it.effect.each([
  { name: "missing IOPlatformUUID", stdout: '"IOPlatformSerialNumber" = "serial"', code: 0 },
  { name: "malformed IOPlatformUUID", stdout: '"IOPlatformUUID" = <1234>', code: 0 },
  { name: "blank IOPlatformUUID", stdout: '"IOPlatformUUID" = "   "', code: 0 },
  { name: "failed ioreg", stdout: ioregOutput, code: 1 },
  { name: "timed-out ioreg", stdout: "", code: null },
])("returns null for $name", ({ stdout, code }) =>
  Effect.gen(function* () {
    expect(yield* darwin(Effect.succeed(processOutput(stdout, code)))).toBeNull();
  }),
);

it.effect("returns null when ioreg cannot be spawned", () =>
  Effect.gen(function* () {
    const failure = new ProcessRunner.ProcessSpawnError({
      command: "ioreg",
      argumentCount: 3,
      cause: new Error("ioreg is unavailable"),
    });
    expect(yield* darwin(Effect.fail(failure))).toBeNull();
  }),
);

it.effect("returns null on platforms without a machine id probe", () =>
  Effect.gen(function* () {
    expect(
      yield* readMachineKey.pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.makeNoop({ readFileString: () => Effect.die("Unsupported machine id file") }),
        ),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: () => Effect.die("Unsupported machine id command"),
        }),
        Effect.provide(NodeCrypto.layerDigest),
      ),
    ).toBeNull();
  }),
);
