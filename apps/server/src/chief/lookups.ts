import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";

import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

export const lookupLimit = 5;
export const lookupRefusal =
  "Five look-ups used in this turn. Answer now, or hand the rest to a coordinator or a helper.";
export const editRefusal = "Chief doesn't change files. Hand this to a coordinator.";

export const chatHandoffTools: ReadonlySet<string> = new Set([
  "create_threads",
  "t3_thread_launch",
  "t3_thread_send",
  "t3_thread_send_attachments",
]);

const freeTools: ReadonlySet<string> = new Set([
  "Agent",
  "Task",
  "ToolSearch",
  "delegate_task",
  "send_to_user",
  "tool_search",
  ...chatHandoffTools,
]);

const fileTools = new Map([
  ["Read", { field: "file_path", writes: false }],
  ["Edit", { field: "file_path", writes: true }],
  ["MultiEdit", { field: "file_path", writes: true }],
  ["Write", { field: "file_path", writes: true }],
  ["NotebookEdit", { field: "notebook_path", writes: true }],
]);

type Classification = "free" | "counted" | "refused";

export const isFileTool = (toolName: string) => fileTools.has(toolName);

const realWriteTarget = (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  target: string,
): Effect.Effect<string | null> =>
  fs.realPath(target).pipe(
    Effect.catch((error) => {
      const parent = path.dirname(target);
      if (error.reason._tag !== "NotFound" || target === parent || path.basename(target) === "..")
        return Effect.succeed(null);

      // lstat finds a dangling symlink even when realPath returns NotFound.
      return fs.lstat(target).pipe(
        Effect.as(null),
        Effect.catch((statError) =>
          statError.reason._tag === "NotFound"
            ? realWriteTarget(fs, path, parent).pipe(
                Effect.map((root) =>
                  root === null ? null : path.join(root, path.basename(target)),
                ),
              )
            : Effect.succeed(null),
        ),
      );
    }),
  );

export const classifyLookup = Effect.fn("ChiefTurn.classifyLookup")(function* (
  path: Path.Path,
  fs: FileSystem.FileSystem,
  folder: string | null,
  {
    toolName,
    toolInput,
    fromHelper,
  }: {
    readonly toolName: string;
    readonly toolInput: unknown;
    readonly fromHelper: boolean;
  },
): Effect.fn.Return<Classification> {
  const name = toolName.replace(/^mcp__t3-code__/, "");
  if (freeTools.has(name) || name.startsWith("chief_")) return "free";

  const fileTool = fileTools.get(toolName);
  if (fileTool === undefined || (fromHelper && !fileTool.writes)) {
    return fromHelper ? "free" : "counted";
  }
  const target = Predicate.isObject(toolInput) ? toolInput[fileTool.field] : undefined;
  if (folder !== null && typeof target === "string" && target.length > 0) {
    const within = yield* Effect.gen(function* () {
      const root = yield* fs.realPath(folder);
      const candidate = path.isAbsolute(target) ? target : folder + path.sep + target;
      const resolved = yield* fileTool.writes
        ? realWriteTarget(fs, path, candidate)
        : fs.realPath(candidate);
      return resolved !== null && isWithinRoot(path, resolved, root);
    }).pipe(Effect.orElseSucceed(() => false));
    if (within) return "free";
  }
  return fileTool.writes ? "refused" : "counted";
});
