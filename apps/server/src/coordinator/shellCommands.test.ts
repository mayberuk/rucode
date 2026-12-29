import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { shellCommands } from "./shellCommands.ts";

it.effect("reads separators, quotes, cwd changes and git options in command position", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const cwd = path.resolve("start");
    const repo = path.join(cwd, "project path");
    expect(
      shellCommands(
        path,
        "X=one cd 'project path'; git -C src -C .. status && echo 'a; b && c || d | e' || git -c core.editor=vim worktree list | head\npwd",
        cwd,
      ),
    ).toEqual([
      { name: "git", args: ["status"], cwd: repo },
      { name: "echo", args: ["a; b && c || d | e"], cwd: repo },
      { name: "git", args: ["worktree", "list"], cwd: repo },
      { name: "head", args: [], cwd: repo },
      { name: "pwd", args: [], cwd: repo },
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("ignores comments, redirections and quoted or tab-stripped heredoc bodies", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const line =
      "cat <<'FIRST' <<-SECOND 2>&1; echo start # git worktree remove x\n" +
      "git worktree remove x\nFIRST\n\tnpm test\n\tSECOND\n" +
      "X='one two' git commit -m 'git worktree remove x' > 'log file'";
    expect(shellCommands(path, line, undefined)).toEqual([
      { name: "cat", args: [], cwd: undefined },
      { name: "echo", args: ["start"], cwd: undefined },
      { name: "git", args: ["commit", "-m", "git worktree remove x"], cwd: undefined },
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("unwraps ordinary shell and launcher forms, keeping nested cwd local", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const cwd = path.resolve("start");
    const line =
      "env -u NODE_ENV X=one sudo -u user nice -n 10 bash -lc 'cd sub; mise exec node@22 -- pnpm exec vitest'; " +
      "time timeout -s TERM 600 npx -p jest -- jest; nohup yarn exec bunx vitest; bun exec pytest";
    expect(shellCommands(path, line, cwd)).toEqual([
      { name: "vitest", args: [], cwd: path.join(cwd, "sub") },
      { name: "jest", args: [], cwd },
      { name: "vitest", args: [], cwd },
      { name: "pytest", args: [], cwd },
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("leaves unrecognized shell input for the caller to allow", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    for (const line of [
      "git worktree remove 'unclosed",
      "echo $(git worktree remove x",
      "(git worktree remove x",
      "cat <<EOF\ngit worktree remove x",
      "bash -c",
    ]) {
      expect(shellCommands(path, line, undefined), line).toBeNull();
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);
