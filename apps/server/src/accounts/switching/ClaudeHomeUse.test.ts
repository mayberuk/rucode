import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../../processRunner.ts";
import * as ClaudeHomeUse from "./ClaudeHomeUse.ts";

const domain = "linux:machine-1:pid:[4026531836]";
const started = "Sat Dec 26 09:00:00 2026";

const sessionFile = (fields: Record<string, unknown>) =>
  JSON.stringify({ pid: 41, sessionId: "session-1", ...fields });
/** `/proc/<pid>/stat` with a command name that holds spaces and a parenthesis. */
const stat = (start: string) =>
  `41 (claude (x) y) S ${Array(18).fill("0").join(" ")} ${start} 0 0\n`;

/** A folder with one Claude home and a made-up `/proc`. A path that ends in "/" is a folder. */
const isInUse = Effect.fn("test.isInUse")(function* (
  platform: NodeJS.Platform,
  files: Record<string, string>,
  ps: { readonly code: number; readonly stdout: string; readonly stderr: string } | null = null,
) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-home-use-" });
  yield* fs.makeDirectory(`${root}/home`);
  yield* fs.makeDirectory(`${root}/proc/self/ns`, { recursive: true });
  yield* fs.symlink("pid:[4026531836]", `${root}/proc/self/ns/pid`);
  yield* fs.writeFileString(`${root}/machine-id`, "machine-1\n");
  for (const [file, content] of Object.entries(files)) {
    const target = `${root}/${file}`;
    yield* fs.makeDirectory(target.slice(0, target.lastIndexOf("/")), { recursive: true });
    if (!file.endsWith("/")) yield* fs.writeFileString(target, content);
  }
  const use = yield* ClaudeHomeUse.make({
    procRoot: `${root}/proc`,
    machineIdPath: `${root}/machine-id`,
  }).pipe(
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(HostProcess.Environment, { PATH: "/bin" }),
    Effect.provideService(
      ProcessRunner.ProcessRunner,
      ProcessRunner.ProcessRunner.of({
        run: (input) => {
          expect(input).toEqual({
            command: "ps",
            args: ["-o", "lstart=", "-p", "41"],
            timeout: "5 seconds",
            env: { PATH: "/bin", LC_ALL: "C", TZ: "UTC" },
          });
          if (ps === null) return Effect.die("this case must not start a process");
          return Effect.succeed({
            ...ps,
            code: ChildProcessSpawner.ExitCode(ps.code),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          });
        },
      }),
    ),
  );
  return yield* use.isInUse(`${root}/home`);
});

it.layer(NodeServices.layer)("ClaudeHomeUse", (it) => {
  const running = sessionFile({ procStart: "777", pidDomain: domain });
  it.effect.each([
    { name: "a home Claude never ran on", files: {}, inUse: false },
    { name: "an empty sessions folder", files: { "home/sessions/": "" }, inUse: false },
    {
      name: "a running process",
      files: { "home/sessions/41.json": running, "proc/41/stat": stat("777") },
      inUse: true,
    },
    { name: "a process that ended", files: { "home/sessions/41.json": running }, inUse: false },
    {
      name: "another process under the same number",
      files: { "home/sessions/41.json": running, "proc/41/stat": stat("900") },
      inUse: false,
    },
    {
      name: "a running process after one that ended",
      files: {
        "home/sessions/40.json": sessionFile({ pid: 40, procStart: "1", pidDomain: domain }),
        "home/sessions/41.json": running,
        "proc/41/stat": stat("777"),
      },
      inUse: true,
    },
    {
      name: "a file that is no session file",
      files: { "home/sessions/41.json.tmp": "{" },
      inUse: false,
    },
    { name: "an unreadable entry", files: { "home/sessions/41.json": "{" }, inUse: true },
    { name: "an entry it cannot open", files: { "home/sessions/41.json/": "" }, inUse: true },
    {
      name: "an entry without a start time",
      files: {
        "home/sessions/41.json": sessionFile({ pidDomain: domain }),
        "proc/41/stat": stat("777"),
      },
      inUse: true,
    },
    {
      name: "a process on another machine",
      files: {
        "home/sessions/41.json": sessionFile({
          procStart: "777",
          pidDomain: domain.replace("machine-1", "machine-2"),
        }),
      },
      inUse: true,
    },
    {
      name: "a process it cannot look at",
      files: { "home/sessions/41.json": running, "proc/41/stat/": "" },
      inUse: true,
    },
    { name: "a folder it cannot list", files: { "home/sessions": "a file" }, inUse: true },
  ])("answers $inUse for $name", ({ files, inUse }) =>
    Effect.gen(function* () {
      expect(yield* isInUse("linux", files)).toBe(inUse);
    }),
  );

  it.effect.each([
    { name: "a running process", ps: { code: 0, stdout: `${started}\n`, stderr: "" }, inUse: true },
    {
      name: "another process under the same number",
      ps: { code: 0, stdout: "Sat Dec 26 10:00:00 2026\n", stderr: "" },
      inUse: false,
    },
    { name: "a process that ended", ps: { code: 1, stdout: "", stderr: "" }, inUse: false },
    {
      name: "a ps that failed",
      ps: { code: 1, stdout: "", stderr: "ps: not permitted" },
      inUse: true,
    },
  ])("answers $inUse on a Mac for $name", ({ ps, inUse }) =>
    Effect.gen(function* () {
      const files = { "home/sessions/41.json": sessionFile({ procStartFt: started }) };
      expect(yield* isInUse("darwin", files, ps)).toBe(inUse);
    }),
  );

  it.effect("asks the system itself where there is neither /proc nor ps", () =>
    Effect.gen(function* () {
      const file = (pid: number) => ({ "home/sessions/41.json": sessionFile({ pid }) });
      expect(yield* isInUse("win32", file(process.pid))).toBe(true);
      expect(yield* isInUse("win32", file(2 ** 30))).toBe(false);
    }),
  );
});
