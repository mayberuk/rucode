import * as NodeBuffer from "node:buffer";
import { isBareGitConfig } from "@t3tools/shared/git";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Registry matching is synchronous and uses host path semantics.
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { runLocalJson } from "../sources/shared/runLocal.ts";
import type { DispatchLiveInitiative } from "./liveRegistry.ts";

// Older readers accepted the ceiling independently of any seat metadata.
const optionalPairField = <S extends Schema.Constraint>(schema: S) =>
  Schema.optionalKey(
    Schema.NullOr(schema).pipe(Schema.catchDecoding(() => Effect.succeedSome(null))),
  );

const PairRoleRecord = Schema.Struct({
  session_id: optionalPairField(Schema.String),
  model: optionalPairField(Schema.String),
  incarnation: optionalPairField(Schema.Finite),
});
const decodePairRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      spend_ceiling_usd: Schema.optionalKey(Schema.Unknown),
      state: optionalPairField(Schema.String),
      closed_at: optionalPairField(Schema.String),
      roles: optionalPairField(
        Schema.Struct({
          driver: optionalPairField(PairRoleRecord),
          supervisor: optionalPairField(PairRoleRecord),
        }),
      ),
    }),
  ),
);
const unreadablePairRecords = new Set<string>();

export interface PairSeat {
  readonly role: "driver" | "supervisor";
  readonly model: string | null;
  readonly incarnations: number;
  readonly open: boolean;
  readonly sessionId: string | null;
}

export interface PairSummary {
  readonly ceilingUsd: number | null;
  readonly open: boolean;
  readonly seats: ReadonlyArray<PairSeat>;
}

const SpecPhases = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    wave: Schema.String.check(Schema.isPattern(/\S/)).pipe(
      Schema.decodeTo(Schema.FiniteFromString),
    ),
    tier: Schema.optionalKey(Schema.String),
    risk: Schema.optionalKey(Schema.String),
  }),
);

const MAX_PLAN_BYTES = 1024 * 1024;

export const repoRootFor = (registry: DispatchLiveInitiative | null, repo: string): string | null =>
  registry?.repos?.find(({ root }) => NodePath.basename(root) === repo)?.root ?? null;

interface ScopedPlanPaths {
  readonly rootsByPath: ReadonlyMap<string, string>;
}

const readCheckoutGitDirectory = Effect.fn("DispatchReader.readCheckoutGitDirectory")(
  function* (checkout: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dotGit = path.join(checkout, ".git");
    const info = yield* fs.stat(dotGit);
    if (info.type === "Directory") return { directory: dotGit, linked: false };
    if (info.type !== "File") return null;

    const link = yield* fs.readFileString(dotGit);
    const target = /^gitdir: ([^\r\n]+)(?:\r?\n)?$/.exec(link)?.[1];
    return target === undefined
      ? null
      : { directory: path.resolve(checkout, target), linked: true };
  },
  Effect.orElseSucceed(() => null),
);

const realPathWithMissingTail = Effect.fn("DispatchReader.realPathWithMissingTail")(function* (
  absolutePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let ancestor = absolutePath;
  while (true) {
    const real = yield* fs.realPath(ancestor).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );
    if (real !== null) return path.resolve(real, path.relative(ancestor, absolutePath));
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return null;
    ancestor = parent;
  }
});

const findRegisteredPlanRoot = Effect.fn("DispatchReader.findRegisteredPlanRoot")(
  function* (repoRoot: string, absoluteSpec: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* readCheckoutGitDirectory(repoRoot);
    if (git === null) return null;

    let commonDir = git.directory;
    if (git.linked) {
      const adminDir = yield* fs.realPath(git.directory);
      const commonDirFile = yield* fs.readFileString(path.join(adminDir, "commondir")).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
      );
      commonDir = adminDir;
      if (commonDirFile !== null) {
        const target = /^([^\r\n]+)(?:\r?\n)?$/.exec(commonDirFile)?.[1];
        if (target === undefined) return null;
        commonDir = path.resolve(adminDir, target);
      }
      if ((yield* fs.stat(commonDir)).type !== "Directory") return null;
    }

    const realSpec = yield* realPathWithMissingTail(absoluteSpec);
    if (realSpec === null) return null;
    const relativeSpecWithin = (root: string) =>
      fs.realPath(root).pipe(
        Effect.map((realRoot) => {
          const relative = path.relative(realRoot, realSpec);
          return relative !== "" && Option.isSome(path.resolveWithin(realRoot, relative))
            ? relative
            : null;
        }),
        Effect.orElseSucceed(() => null),
      );
    const mainRoot = path.dirname(commonDir);
    if (path.basename(commonDir) === ".git") {
      const relative = yield* relativeSpecWithin(mainRoot);
      if (relative !== null) {
        const config = yield* fs
          .readFileString(path.join(commonDir, "config"))
          .pipe(Effect.orElseSucceed(() => ""));
        if (config.length > 0 && !isBareGitConfig(config)) return { root: mainRoot, relative };
      }
    }

    const records = path.join(commonDir, "worktrees");
    const entries = yield* fs.readDirectory(records);
    for (const entry of entries) {
      const adminDir = path.join(records, entry);
      const record = yield* fs
        .readFileString(path.join(adminDir, "gitdir"))
        .pipe(Effect.orElseSucceed(() => ""));
      const gitFile = /^([^\r\n]+)(?:\r?\n)?$/.exec(record)?.[1];
      if (gitFile === undefined || path.basename(gitFile) !== ".git") continue;
      const root = path.dirname(path.resolve(adminDir, gitFile));
      const relative = yield* relativeSpecWithin(root);
      if (relative === null) continue;

      const backlink = yield* readCheckoutGitDirectory(root);
      if (!backlink?.linked) continue;
      const realBacklink = yield* fs.realPath(backlink.directory).pipe(Effect.option);
      if (Option.isNone(realBacklink)) continue;
      const realAdmin = yield* fs.realPath(adminDir).pipe(Effect.option);
      if (Option.isSome(realAdmin) && realAdmin.value === realBacklink.value) {
        return { root, relative };
      }
    }
    return null;
  },
  Effect.orElseSucceed(() => null),
);

export const planPathCandidates = Effect.fn("DispatchReader.planPathCandidates")(function* (input: {
  readonly partId: string;
  readonly ledgerSpec: string | null;
  readonly worktree: string | null;
  readonly repoRoot: string | null;
}): Effect.fn.Return<ScopedPlanPaths & Iterable<string>, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const { ledgerSpec, repoRoot, worktree } = input;
  const roots = [worktree, repoRoot]
    .filter((root) => root !== null)
    .map((root) => path.resolve(root));
  const rootsByPath = new Map<string, string>();
  const addWithinRoot = (root: string, relative: string) => {
    const candidate = path.resolveWithin(root, relative);
    if (Option.isSome(candidate) && candidate.value !== root && !rootsByPath.has(candidate.value)) {
      rootsByPath.set(candidate.value, root);
    }
  };
  const planDirectory = path.join(".claude", "plans");
  if (ledgerSpec?.endsWith(".md")) {
    if (path.isAbsolute(ledgerSpec)) {
      const absoluteSpec = path.resolve(ledgerSpec);
      const tailStart = absoluteSpec.lastIndexOf(`${path.sep}${planDirectory}${path.sep}`);
      for (const root of roots) {
        addWithinRoot(root, path.relative(root, absoluteSpec));
        if (tailStart !== -1) addWithinRoot(root, absoluteSpec.slice(tailStart + 1));
      }
      if (repoRoot !== null && !rootsByPath.has(absoluteSpec)) {
        const registered = yield* findRegisteredPlanRoot(path.resolve(repoRoot), absoluteSpec);
        if (registered !== null) addWithinRoot(registered.root, registered.relative);
      }
    } else {
      for (const root of roots) addWithinRoot(root, ledgerSpec);
    }
  }
  const defaultPlan = path.join(planDirectory, `${input.partId}.md`);
  for (const root of roots) addWithinRoot(root, defaultPlan);
  return { rootsByPath, [Symbol.iterator]: () => rootsByPath.keys() };
});

type PlanFile =
  | { readonly found: true; readonly path: string; readonly markdown: string }
  | { readonly found: false; readonly path: string | null; readonly cause: string | null };

export const resolvePlanFileWithinRoot = Effect.fn("DispatchReader.resolvePlanFileWithinRoot")(
  function* (candidate: string, root: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const realCandidate = yield* fs.realPath(candidate);
    const realRoot = yield* fs.realPath(root);
    return Option.isSome(path.resolveWithin(realRoot, path.relative(realRoot, realCandidate)))
      ? realCandidate
      : null;
  },
);

export const readPlanFile = Effect.fn("DispatchReader.readPlanFile")(function* ({
  rootsByPath,
}: ScopedPlanPaths): Effect.fn.Return<PlanFile, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  let firstCause: string | null = null;
  for (const [candidate, root] of rootsByPath) {
    const result = yield* Effect.gen(function* () {
      const info = yield* fs.stat(candidate);
      if (info.type !== "File") return { found: false, cause: "not a regular file" } as const;
      const realCandidate = yield* resolvePlanFileWithinRoot(candidate, root);
      if (realCandidate === null) {
        return { found: false, cause: "outside the repository" } as const;
      }
      const chunks = yield* Stream.runCollect(
        fs.stream(realCandidate, { bytesToRead: MAX_PLAN_BYTES + 1 }),
      );
      const contents = NodeBuffer.Buffer.concat(chunks);
      return contents.length > MAX_PLAN_BYTES
        ? ({ found: false, cause: "too large" } as const)
        : ({ found: true, markdown: contents.toString("utf8") } as const);
    }).pipe(
      Effect.catch((error) => Effect.succeed({ found: false, cause: error.message } as const)),
    );
    if (result.found) return { ...result, path: candidate };
    firstCause ??= result.cause;
  }
  return { found: false, path: rootsByPath.keys().next().value ?? null, cause: firstCause };
});

export const partWorktree = Effect.fn("DispatchReader.partWorktree")(function* (input: {
  readonly partId: string;
  readonly registry: DispatchLiveInitiative | null;
  readonly gateRecord: string | null;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const repo of input.registry?.repos ?? []) {
    for (const worktree of repo.worktrees) {
      if (path.basename(worktree) !== input.partId) continue;
      const info = yield* fs.stat(worktree).pipe(Effect.orElseSucceed(() => null));
      if (info?.type === "Directory") return worktree;
    }
  }

  const record = input.gateRecord;
  if (record === null || !path.isAbsolute(record)) return null;
  const filename = path.basename(record);
  const work = path.dirname(record);
  const claude = path.dirname(work);
  if (
    !/^wave-run-\d+\.json$/.test(filename) ||
    !record.endsWith(filename) ||
    path.basename(work) !== "work" ||
    path.basename(claude) !== ".claude"
  ) {
    return null;
  }
  const worktree = path.dirname(claude);
  const info = yield* fs.stat(worktree).pipe(Effect.orElseSucceed(() => null));
  return info?.type === "Directory" ? worktree : null;
});

export const readWorktreeBranch = Effect.fn("DispatchReader.readWorktreeBranch")(
  function* (worktree: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = yield* readCheckoutGitDirectory(worktree);
    if (git === null) return null;
    const head = yield* fs.readFileString(path.join(git.directory, "HEAD"));
    return /^ref: refs\/heads\/([^\r\n]+)(?:\r?\n)?$/.exec(head)?.[1] ?? null;
  },
  Effect.orElseSucceed(() => null),
);

export const readPairSummary = Effect.fn("DispatchReader.readPairSummary")(function* (
  initiativesRoot: string,
  slug: string,
): Effect.fn.Return<PairSummary | null, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(initiativesRoot, ".pairs", slug, "record.json");
  const record = yield* fs.readFileString(file).pipe(
    Effect.map(decodePairRecord),
    Effect.catch((error) =>
      Effect.succeed(error.reason._tag === "NotFound" ? null : Option.none()),
    ),
  );
  if (record === null) return null;
  if (Option.isNone(record)) {
    if (!unreadablePairRecords.has(file)) {
      unreadablePairRecords.add(file);
      yield* Effect.logWarning("dispatch pair record is unreadable", { path: file });
    }
    return null;
  }
  const { spend_ceiling_usd: ceiling, state, closed_at: closedAt, roles } = record.value;
  const open = state == null ? !closedAt : state !== "closed";
  const seats: Array<PairSeat> = [];
  for (const role of ["driver", "supervisor"] as const) {
    const seat = roles?.[role];
    const sessionId = seat?.session_id || null;
    const model = seat?.model || null;
    if (sessionId === null && model === null) continue;
    seats.push({ role, model, incarnations: Math.max(1, seat?.incarnation ?? 0), open, sessionId });
  }
  return {
    ceilingUsd:
      typeof ceiling === "number" && Number.isFinite(ceiling) && ceiling > 0 ? ceiling : null,
    open,
    seats,
  };
});

export const readSpendCeiling = Effect.fn("DispatchReader.readSpendCeiling")(function* (
  initiativesRoot: string,
  slug: string,
) {
  const pair = yield* readPairSummary(initiativesRoot, slug);
  return pair?.ceilingUsd ?? null;
});

export const readSpecPhases = Effect.fn("DispatchReader.readSpecPhases")(function* (
  worktree: string,
  partId: string,
  spec: string | null,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const specPath = spec ?? path.join(worktree, ".claude", "plans", `${partId}.md`);
  if (specPath === "") return null;
  if (spec === null) {
    const info = yield* fs.stat(specPath).pipe(Effect.orElseSucceed(() => null));
    if (info?.type !== "File") return null;
  }
  return yield* runLocalJson(SpecPhases, {
    command: "dp",
    args: ["spec", "phases", specPath, "--json"],
    cwd: worktree,
  });
});
