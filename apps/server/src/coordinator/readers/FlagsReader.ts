import type { FrictionFlag } from "@t3tools/contracts/coordinator";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { ProcessRunner } from "../../processRunner.ts";

const FLAG_KEYS = ["area", "at", "by", "detail", "status", "summary"];
const OPTIONAL_FLAG_KEYS = new Set(["id", "fixedBy"]);
const ID_MAX_LENGTH = 64;
const FIXED_BY = /^[0-9a-f]{7,40}$/;
const STATUSES = new Set<string>(["open", "fixed", "wontfix"]);
const FEATURES_DOC = "docs/operations/rucode-features.md";
const FLAGS_FILE = "docs/operations/friction-flags.jsonl";

type FlagStatus = FrictionFlag["status"];
/** Statuses the person set, keyed by `flagOverlayKey`; the file itself is never rewritten. */
export type FlagOverlay = ReadonlyMap<string, FlagStatus>;

export const flagOverlayKey = (at: string, summary: string) => JSON.stringify([at, summary]);

function parseFlagLine(line: string): Omit<FrictionFlag, "statusSource"> | null {
  let row: unknown;
  try {
    row = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof row !== "object" || row === null || Array.isArray(row)) return null;
  const fields = row as Record<string, unknown>;
  const required = Object.keys(fields).filter((key) => !OPTIONAL_FLAG_KEYS.has(key));
  if (required.toSorted().join() !== FLAG_KEYS.join()) return null;
  const { at, by, area, summary, detail, status, id, fixedBy } = fields;
  if ("id" in fields && (typeof id !== "string" || id.length === 0 || id.length > ID_MAX_LENGTH)) {
    return null;
  }
  if ("fixedBy" in fields && (typeof fixedBy !== "string" || !FIXED_BY.test(fixedBy))) return null;
  if (
    typeof at !== "string" ||
    typeof by !== "string" ||
    typeof area !== "string" ||
    typeof summary !== "string" ||
    typeof detail !== "string" ||
    typeof status !== "string" ||
    !STATUSES.has(status)
  ) {
    return null;
  }
  return {
    at,
    by,
    area,
    summary,
    detail,
    status: status === "open" && "fixedBy" in fields ? "fixed" : (status as FlagStatus),
  };
}

export const readFlags = Effect.fn("FlagsReader.read")(function* (
  path: string,
  overlay: FlagOverlay,
) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(path);
  const flags: Array<FrictionFlag> = [];
  let malformed = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const flag = parseFlagLine(line);
    if (flag === null) {
      malformed++;
      continue;
    }
    const override =
      flag.status === "open" ? overlay.get(flagOverlayKey(flag.at, flag.summary)) : undefined;
    flags.push(
      override === undefined
        ? { ...flag, statusSource: "file" }
        : { ...flag, status: override, statusSource: "overlay" },
    );
  }
  return { flags: flags as ReadonlyArray<FrictionFlag>, malformed };
});

/**
 * The flags file lives in the main checkout, not in a worktree, so the first root that carries the
 * features doc is resolved to its main checkout through git's common directory.
 */
export const findFlagsFile = Effect.fn("FlagsReader.find")(function* (
  projectRoots: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner;
  for (const root of projectRoots) {
    if (
      !(yield* fs.exists(path.join(root, FEATURES_DOC)).pipe(Effect.orElseSucceed(() => false)))
    ) {
      continue;
    }
    const output = yield* runner
      .run({
        command: "git",
        args: ["rev-parse", "--git-common-dir"],
        cwd: root,
        timeout: "5 seconds",
        maxOutputBytes: 64 * 1024,
      })
      .pipe(Effect.option);
    if (output._tag === "None" || output.value.code !== 0) return null;
    const commonDir = output.value.stdout.trim();
    if (commonDir === "") return null;
    return path.join(path.dirname(path.resolve(root, commonDir)), FLAGS_FILE);
  }
  return null;
});
