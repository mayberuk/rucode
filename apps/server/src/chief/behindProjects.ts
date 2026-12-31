import type { ChiefBehindProject } from "@t3tools/contracts/chief";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

const DAY_MS = 24 * 60 * 60_000;

/** The folders that have missed main for more than a day, read from the folders themselves. */
export const behindProjects = Effect.fn("chief.behindProjects")(function* (
  projects: ReadonlyArray<{
    readonly id: ProjectId;
    readonly title: string;
    readonly workspaceRoot: string;
  }>,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const now = yield* Clock.currentTimeMillis;
  const read = (cwd: string, args: ReadonlyArray<string>) =>
    git
      .execute({ operation: "chief.behindProjects", cwd, args, allowNonZeroExit: true })
      .pipe(Effect.map(({ exitCode, stdout }) => (exitCode === 0 ? stdout.trim() : "")));
  const behind = yield* Effect.forEach(
    projects,
    ({ id, title, workspaceRoot: cwd }) =>
      Effect.gen(function* () {
        const main =
          (yield* read(cwd, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"])) ||
          "@{upstream}";
        const missed = yield* read(cwd, [
          "log",
          "--first-parent",
          "--format=%cI",
          `HEAD..${main}`,
          "--",
        ]);
        // Newest first, so the last one has been missing the longest.
        const since = missed.split("\n").at(-1);
        if (!since || now - Date.parse(since) <= DAY_MS) return null;
        const local = yield* git.statusDetailsLocal(cwd, {
          includeNumstat: false,
          fullStatCheck: true,
        });
        // The order the automatic pull gives up in.
        const reason = !local.isDefaultBranch
          ? "other-branch"
          : !local.hasUpstream
            ? "no-upstream"
            : local.aheadCount > 0
              ? "local-commits"
              : local.hasWorkingTreeChanges
                ? "changed-files"
                : "not-pulled";
        return {
          projectId: id,
          name: title,
          since: DateTime.formatIso(DateTime.makeUnsafe(since)),
          reason,
          ...(reason === "changed-files" ? { files: local.workingTree.files.length } : {}),
        } satisfies ChiefBehindProject;
      }).pipe(
        // A folder that can't be read now has nothing true to say.
        Effect.orElseSucceed(() => null),
      ),
    { concurrency: 4 },
  );
  return behind.filter((project) => project !== null);
});
