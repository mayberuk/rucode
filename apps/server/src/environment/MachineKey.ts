import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as ProcessRunner from "../processRunner.ts";

const readMachineId = Effect.fn("MachineKey.readMachineId")(
  function* () {
    const platform = yield* HostProcess.Platform;
    if (platform === "linux") {
      const fileSystem = yield* FileSystem.FileSystem;
      return yield* fileSystem.readFileString("/etc/machine-id");
    }
    if (platform === "darwin") {
      const processRunner = yield* ProcessRunner.ProcessRunner;
      const result = yield* processRunner.run({
        command: "ioreg",
        args: ["-rd1", "-c", "IOPlatformExpertDevice"],
        timeout: "5 seconds",
        timeoutBehavior: "timedOutResult",
      });
      return result.code === 0
        ? (result.stdout.match(/"IOPlatformUUID"\s*=\s*"([^"\r\n]*)"/)?.[1] ?? null)
        : null;
    }
    return null;
  },
  Effect.orElseSucceed(() => null),
);

export const readMachineKey = Effect.gen(function* () {
  const id = (yield* readMachineId())?.trim();
  if (!id) return null;

  const digest = yield* Digest.Digest;
  // The prefix is public and shared by every login on the machine.
  const hash = yield* digest.digestHex(
    Digest.sha256,
    new TextEncoder().encode(`t3-machine-key-v1:${id}`),
  );
  return hash.slice(0, 32);
}).pipe(Effect.withSpan("MachineKey.read"));
