import { ChiefBehindProject } from "@t3tools/contracts/chief";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

const DAY_MS = 24 * 60 * 60_000;
/** Reading a folder runs git twice or more, so all of them are read far less often than the listed. */
const EVERY_FOLDER_MS = 5 * 60_000;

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
        const origin = yield* read(cwd, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
        const status = () =>
          git.statusDetailsLocal(cwd, { includeNumstat: false, fullStatCheck: true });
        // Another branch's upstream says nothing about main.
        const main = origin || ((yield* status()).isDefaultBranch ? "@{upstream}" : null);
        if (!main) return null;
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
        const local = yield* status();
        // The order the automatic pull gives up in; a detached checkout is on no branch to name.
        const reason = !local.branch
          ? "not-pulled"
          : !local.isDefaultBranch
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

/** One reading loop for every client, running only while one of them looks. */
export class BehindProjects extends Context.Service<
  BehindProjects,
  { readonly changes: Stream.Stream<ReadonlyArray<ChiefBehindProject>> }
>()("t3/chief/behindProjects") {}

const same = Schema.toEquivalence(Schema.Array(ChiefBehindProject));

export const layer = Layer.effect(
  BehindProjects,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const settings = yield* ServerSettings.ServerSettingsService;
    const store = yield* CoordinatorStore.CoordinatorStore;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const readings = Stream.suspend(() => {
      let listed: ReadonlySet<ProjectId> = new Set();
      let everyReadAt = -Infinity;
      const forget = () => {
        listed = new Set();
        everyReadAt = -Infinity;
        return [];
      };
      const read = Effect.gen(function* () {
        const profile = Option.getOrNull(yield* store.getSetting("chiefProfile"));
        if (profile === null || profile.behindProjects === false) return forget();
        const now = yield* Clock.currentTimeMillis;
        const every = now - everyReadAt >= EVERY_FOLDER_MS;
        const current = yield* settings.getSettings;
        const pulled = (yield* projects.listShells()).filter(
          ({ id }) =>
            (every || listed.has(id)) &&
            resolveProjectSettings(current, id).settings.defaultAutoPull,
        );
        const rows = yield* behindProjects([
          ...new Map(pulled.map((project) => [project.workspaceRoot, project])).values(),
        ]).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, git));
        listed = new Set(rows.map(({ projectId }) => projectId));
        if (every) everyReadAt = now;
        return rows;
      }).pipe(
        // Rows that can't be read now are not shown, and the next reading reads every folder again.
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Could not read the project folders", { cause }).pipe(
                Effect.map(forget),
              ),
        ),
      );
      return Stream.fromEffectSchedule(read, Schedule.spaced("15 seconds"));
    });
    // Nothing announces a change in a folder, so it is read again while someone looks.
    const changes = yield* readings.pipe(
      Stream.changesWith(same),
      Stream.share({ capacity: 1, strategy: "sliding", replay: 1 }),
    );
    return { changes };
  }),
);
