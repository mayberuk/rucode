import { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import {
  ProjectionStoreV2,
  type ProjectionStoreV2Error,
} from "../orchestration-v2/ProjectionStore.ts";
import type { ToolCallGate } from "../orchestration-v2/ToolCallGate.ts";
import { ProjectEnrichmentService } from "../project/ProjectEnrichmentService.ts";
import { type ProjectOperationError, ProjectService } from "../project/ProjectService.ts";
import { parseGitfileTarget } from "../project/worktreeContainer.ts";
import { ThreadRoleSlot } from "./ThreadRole.ts";
import { shellCommands, type ShellCommand } from "./shellCommands.ts";

const SLOT_REPOSITORIES: ReadonlyArray<string> = [
  "github.com/mayberuk/rucode",
  "github.com/mayberuk/cc-plugins",
];

const worktreeRule =
  "Rule: agents do not delete worktrees. Archive or settle the chat and the machine removes its folder after saving it. If it must go now, ask the person to remove it in RuCode.";
const testSlotRule =
  "Rule: no full test run without a slot. Run only the files you changed, or put 'dp gate-lock --deadline-seconds 1800 --' in front so it waits its turn.";

type ToolInput = Parameters<(typeof ToolCallGate)["Service"]["check"]>[0];
type Check = (
  input: ToolInput,
) => Effect.Effect<
  string | null,
  PlatformError.PlatformError | ProjectionStoreV2Error | ProjectOperationError
>;

export class HardRulesSlot extends Context.Reference<{ current: Check | null }>(
  "t3/coordinator/HardRulesSlot",
  { defaultValue: () => ({ current: null }) },
) {}

export const checkHardRules = (slot: (typeof HardRulesSlot)["Service"], input: ToolInput) =>
  Effect.suspend(
    () => slot.current?.(input).pipe(Effect.timeout("5 seconds")) ?? Effect.succeed(null),
  ).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not check agent hard rules", cause).pipe(Effect.as(null)),
    ),
  );

function forcedProjectDeletion(input: ToolInput): ProjectId | null {
  if (input.toolName.replace(/^mcp__t3[-_]code(?:_direct)?__/, "") !== "t3_project_delete") {
    return null;
  }
  const params = input.toolInput;
  return typeof params === "object" &&
    params !== null &&
    "force" in params &&
    params.force === true &&
    "projectId" in params &&
    typeof params.projectId === "string" &&
    params.projectId.length > 0
    ? ProjectId.make(params.projectId)
    : null;
}

function shellLine(input: ToolInput): string | null {
  const params = input.toolInput;
  return input.toolName === "Bash" &&
    typeof params === "object" &&
    params !== null &&
    "command" in params &&
    typeof params.command === "string"
    ? params.command
    : null;
}

function recursiveTargets(command: ShellCommand): string[] {
  const targets: string[] = [];
  let recursive = false;
  let options = true;
  for (const arg of command.args) {
    if (options && arg === "--") options = false;
    else if (options && arg.startsWith("-") && arg !== "-") {
      recursive ||= arg === "--recursive" || /^-[^-]*[rR]/.test(arg);
    } else targets.push(arg);
  }
  return recursive ? targets : [];
}

const TEST_COMMANDS = new Set(["vitest", "jest", "pytest"]);
const JS_RUNNERS = new Set(["vp", "npm", "pnpm", "yarn", "bun"]);
const FILTER_OPTIONS = new Set([
  "--filter",
  "--filter-prod",
  "-F",
  "--package",
  "-p",
  "--exclude",
  "--workspace",
  "-w",
  "--project",
  "--selectProjects",
  "--dir",
  "--testNamePattern",
  "--test-name-pattern",
  "--testPathPattern",
  "--testPathPatterns",
  "--test-path-pattern",
  "-t",
  "-k",
  "-m",
  "--grep",
  "--include",
  "--testPath",
  "-run",
  "-skip",
  "-bench",
  "-fuzz",
  "--ignore",
  "--ignore-glob",
  "--deselect",
  "--changedSince",
  "--changed",
  "--onlyChanged",
  "--lastCommit",
  "--failed",
  "--lf",
  "--last-failed",
  "--lib",
  "--bins",
  "--bin",
  "--test",
  "--tests",
  "--example",
  "--examples",
  "--doc",
]);
const OPTIONS_WITH_VALUES = new Set([
  "--reporter",
  "--config",
  "-c",
  "--outputFile",
  "--root",
  "--cwd",
  "--prefix",
  "--coverageProvider",
  "--pool",
  "--maxWorkers",
  "--minWorkers",
  "--maxConcurrency",
  "--concurrency",
  "--retry",
  "--environment",
  "--shard",
  "--timeout",
  "--testTimeout",
  "--repeat",
  "--jobs",
  "-j",
  "--features",
  "--target",
  "--target-dir",
  "--profile",
  "--manifest-path",
  "--capture",
  "--tb",
  "--maxfail",
  "-n",
  "-o",
  "-count",
  "-timeout",
  "-parallel",
  "-cpu",
  "-coverprofile",
  "-coverpkg",
  "-p",
]);

function isWholeTestRun({ name, args }: ShellCommand): boolean {
  if (!JS_RUNNERS.has(name) && !TEST_COMMANDS.has(name) && name !== "go" && name !== "cargo") {
    return false;
  }
  const positional: string[] = [];
  let filtered = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === undefined || arg === "--") continue;
    if (!arg.startsWith("-") || arg === "-") {
      positional.push(arg);
      continue;
    }
    if (
      arg === "--help" ||
      arg === "-h" ||
      arg === "--version" ||
      (name === "pytest" &&
        (arg === "--collect-only" || arg === "--co" || arg === "--collectonly")) ||
      (name === "jest" && arg === "--listTests") ||
      (name === "cargo" && arg === "--no-run")
    )
      return false;
    const option = (arg.split("=", 1)[0] ?? arg).replace(/^(?:--no-|--no(?=[A-Z]))/, "--");
    const unfiltered =
      (name === "cargo" && (option === "--workspace" || option === "-w")) ||
      (name === "go" && option === "-p") ||
      (name === "pytest" && option === "-p");
    if (!unfiltered && FILTER_OPTIONS.has(option)) filtered = true;
    const nextArg = args[index + 1];
    if (
      !arg.includes("=") &&
      nextArg !== undefined &&
      !nextArg.startsWith("-") &&
      (OPTIONS_WITH_VALUES.has(option) ||
        (arg === "--bail" && /^\d+$/.test(nextArg)) ||
        (arg === "--color" && /^(?:yes|no|auto|always|never)$/.test(nextArg)))
    ) {
      index++;
    }
  }
  if (filtered) return false;
  if (name === "vitest" && positional[0] === "run") return positional.length === 1;
  if (TEST_COMMANDS.has(name)) return positional.length === 0;
  if (name === "go")
    return positional[0] === "test" && positional[1] === "./..." && positional.length === 2;
  if (name === "cargo") return positional[0] === "test" && positional.length === 1;
  const [first, second, third] = positional;
  if (first === "test") {
    return (
      positional.length === 1 || (name === "vp" && second === "run" && positional.length === 2)
    );
  }
  return first === "run" && second === "test" && third === undefined;
}

function needsSlot(identity: RepositoryIdentity | null) {
  return (
    identity !== null &&
    (SLOT_REPOSITORIES.includes(identity.canonicalKey.toLowerCase()) ||
      (identity.origin !== undefined &&
        SLOT_REPOSITORIES.includes(identity.origin.canonicalKey.toLowerCase())))
  );
}

export const layerInstall = Layer.effectDiscard(
  Effect.gen(function* () {
    const slot = yield* HardRulesSlot;
    const roles = yield* ThreadRoleSlot;
    const projections = yield* ProjectionStoreV2;
    const projects = yield* Effect.serviceOption(ProjectService);
    const enrichment = yield* Effect.serviceOption(ProjectEnrichmentService);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;

    const entryAt = (at: string) =>
      fs.lstat(at).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
      );

    const containsWorktree = Effect.fnUntraced(function* (
      directory: string,
      depth: number,
    ): Effect.fn.Return<boolean, Effect.Error<ReturnType<typeof fs.lstat>>> {
      const dotGit = path.join(directory, ".git");
      if ((yield* entryAt(dotGit))?.type === "File") {
        const gitDir = parseGitfileTarget(yield* fs.readFileString(dotGit));
        if (gitDir !== undefined) {
          const admin = path.dirname(path.resolve(directory, gitDir));
          const repository = path.dirname(admin);
          if (
            path.basename(admin) === "worktrees" &&
            (path.basename(repository).endsWith(".git") ||
              (yield* entryAt(path.join(repository, "HEAD")))?.type === "File")
          )
            return true;
        }
      }
      if (depth === 0) return false;
      const entries = yield* fs.readDirectoryEntries(directory);
      for (const entry of entries) {
        if (
          entry.name !== ".git" &&
          (entry.type === "Directory" ||
            (entry.type === "Unknown" &&
              (yield* entryAt(path.join(directory, entry.name)))?.type === "Directory")) &&
          (yield* containsWorktree(path.join(directory, entry.name), depth - 1))
        )
          return true;
      }
      return false;
    });

    const check: Check = Effect.fn("HardRules.check")(function* (input) {
      const readRole = roles.current;
      if (readRole === null) return null;
      const projectToDelete = forcedProjectDeletion(input);
      const line = projectToDelete === null ? shellLine(input) : null;
      const commands = line === null ? [] : (shellCommands(path, line, input.cwd, home) ?? []);
      const gitRemoval = commands.some(
        ({ name, args }) => name === "git" && args[0] === "worktree" && args[1] === "remove",
      );
      const removalTargets = commands.flatMap((command) =>
        command.name === "rm"
          ? recursiveTargets(command).flatMap((target) =>
              path.isAbsolute(target)
                ? [target]
                : command.cwd === undefined
                  ? []
                  : [path.resolve(command.cwd, target)],
            )
          : [],
      );
      const wholeTestRun = commands.some(isWholeTestRun);
      if (projectToDelete === null && !gitRemoval && removalTargets.length === 0 && !wholeTestRun) {
        return null;
      }

      const thread = yield* projections.getThreadShell(input.threadId);
      if (thread === null) return null;
      const role = yield* readRole(thread);
      if (role === null || role === "own-chat") return null;

      if (gitRemoval) return worktreeRule;
      if (projectToDelete !== null) {
        const { threads, archivedThreads } = yield* projections.getShellSnapshot({
          projectId: projectToDelete,
        });
        return [...threads, ...archivedThreads].some((thread) => thread.worktreePath !== null)
          ? worktreeRule
          : null;
      }
      for (const target of removalTargets) {
        if (
          (yield* entryAt(target))?.type === "Directory" &&
          (yield* containsWorktree(target, 2))
        ) {
          return worktreeRule;
        }
      }
      if (wholeTestRun && Option.isSome(projects)) {
        const project = yield* projects.value.getShell(thread.projectId);
        if (Option.isSome(project)) {
          const identity =
            project.value.repositoryIdentity ??
            (Option.isSome(enrichment)
              ? yield* enrichment.value.readRepositoryIdentity(project.value.workspaceRoot)
              : null);
          if (needsSlot(identity)) return testSlotRule;
        }
      }
      return null;
    });

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const previous = slot.current;
        slot.current = check;
        return previous;
      }),
      (previous) =>
        Effect.sync(() => {
          slot.current = previous;
        }),
    );
  }),
);
