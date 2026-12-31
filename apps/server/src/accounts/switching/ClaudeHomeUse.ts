import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";

import { parseRegistryEntry, procStatStartTime } from "../../cliSessions/registryEntry.ts";
import * as ProcessRunner from "../../processRunner.ts";

export class ClaudeHomeUse extends Context.Service<
  ClaudeHomeUse,
  {
    /** Whether a Claude process runs on this home. True as well when that cannot be told. */
    readonly isInUse: (home: string) => Effect.Effect<boolean>;
  }
>()("t3/accounts/switching/ClaudeHomeUse") {}

/** Lets the Claude adapter, which runs below the account services, reach the overlay. */
export class ClaudeHomeSlot extends Context.Reference<{
  current: {
    /**
     * Finishes the setup of a home before a session opens there, and counts the home as in use
     * until the scope closes, because Claude writes its session file only some time after it starts.
     */
    readonly claim: (home: string) => Effect.Effect<void, never, Scope.Scope>;
    /**
     * Copies the conversation `instanceId` itself ran at `ranAt` from another Claude home into
     * `home`, if the home is still signed in to the account it had then. Null once copied,
     * otherwise why not.
     */
    readonly bringConversation: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly home: string;
      readonly nativeThreadId: string;
      readonly ranAt: DateTime.Utc;
    }) => Effect.Effect<string | null>;
    /** Whether another Claude home holds the same conversation with more after it. */
    readonly isOutdated: (home: string, nativeThreadId: string) => Effect.Effect<boolean>;
  } | null;
}>("t3/accounts/switching/ClaudeHomeSlot", { defaultValue: () => ({ current: null }) }) {}

type ProcessStart = "ended" | "unknown" | { readonly at: string };

export const make = Effect.fn("ClaudeHomeUse.make")(function* (options?: {
  readonly procRoot?: string;
  readonly machineIdPath?: string;
}) {
  const procRoot = options?.procRoot ?? "/proc";
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  // A pid from another machine or container cannot be checked here.
  const pidDomain =
    platform === "linux"
      ? [
          "linux",
          yield* fs.readFileString(options?.machineIdPath ?? "/etc/machine-id").pipe(
            Effect.map((id) => id.trim()),
            Effect.orElseSucceed(() => ""),
          ),
          yield* fs
            .readLink(path.join(procRoot, "self", "ns", "pid"))
            .pipe(Effect.orElseSucceed(() => "")),
        ].join(":")
      : null;

  const startOf = Effect.fnUntraced(function* (pid: number): Effect.fn.Return<ProcessStart> {
    if (platform === "linux") {
      return yield* fs.readFileString(path.join(procRoot, String(pid), "stat")).pipe(
        Effect.map((stat): ProcessStart => {
          const at = procStatStartTime(stat);
          return at === null ? "unknown" : { at };
        }),
        Effect.catch((error) =>
          Effect.succeed<ProcessStart>(error.reason._tag === "NotFound" ? "ended" : "unknown"),
        ),
      );
    }
    if (platform !== "darwin") {
      return yield* Effect.sync(() => {
        try {
          process.kill(pid, 0);
          return "unknown";
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === "ESRCH" ? "ended" : "unknown";
        }
      });
    }
    // Claude records `ps -o lstart=` under the C locale in UTC as `procStartFt`.
    return yield* runner
      .run({
        command: "ps",
        args: ["-o", "lstart=", "-p", String(pid)],
        timeout: "5 seconds",
        env: { ...environment, LC_ALL: "C", TZ: "UTC" },
      })
      .pipe(
        Effect.map(({ code, stdout, stderr }): ProcessStart => {
          const at = stdout.trim();
          if (code === 0 && at !== "") return { at };
          // `ps -p` answers 1 and prints nothing when no such process exists.
          return code === 1 && at === "" && stderr.trim() === "" ? "ended" : "unknown";
        }),
        Effect.orElseSucceed((): ProcessStart => "unknown"),
      );
  });

  const isRunning = Effect.fnUntraced(function* (file: string) {
    const text = yield* fs.readFileString(file).pipe(
      Effect.catch((error) =>
        // Claude removes its file when it ends, which can happen after the folder was listed.
        Effect.succeed(error.reason._tag === "NotFound" ? undefined : ""),
      ),
    );
    if (text === undefined) return false;
    const entry = parseRegistryEntry(text);
    if (entry === null) return true;
    if (pidDomain !== null && entry.pidDomain !== null && entry.pidDomain !== pidDomain) {
      return true;
    }
    const start = yield* startOf(entry.pid);
    if (typeof start === "string") return start === "unknown";
    const recorded = platform === "darwin" ? entry.procStartFt : entry.procStart;
    return recorded === null || recorded === start.at;
  });

  const isInUse = Effect.fn("ClaudeHomeUse.isInUse")(function* (home: string) {
    const sessions = path.join(home, "sessions");
    const names = yield* fs
      .readDirectory(sessions)
      .pipe(
        Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound" ? [] : undefined)),
      );
    if (names === undefined) return true;
    for (const name of names) {
      if (/^\d+\.json$/.test(name) && (yield* isRunning(path.join(sessions, name)))) return true;
    }
    return false;
  });

  return ClaudeHomeUse.of({ isInUse });
});

export const layer = Layer.effect(ClaudeHomeUse, make()).pipe(Layer.provide(ProcessRunner.layer));
