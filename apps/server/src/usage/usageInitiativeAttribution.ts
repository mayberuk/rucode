// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect Crypto would add a service requirement to every caller.
import * as NodeCrypto from "node:crypto";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { listLiveInitiatives } from "../pluginCards/dispatch/liveRegistry.ts";
import { transcriptLineCwd } from "./ledger/transcriptFacts.ts";

export type InitiativeAttributionRule =
  | "pair-seat"
  | "registry-orchestrator"
  | "registry-worktree"
  | "initiative-dir";

export interface SessionTranscript {
  readonly sessionId: string;
  readonly transcriptPath: string;
}

export interface InitiativeAttribution {
  readonly slug: string;
  readonly rule: InitiativeAttributionRule;
}

const PairRole = Schema.Struct({
  session_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
  previous: Schema.optionalKey(
    Schema.NullOr(Schema.Array(Schema.Struct({ session_id: Schema.String }))),
  ),
});

const PairRecord = Schema.Struct({
  initiative: Schema.NonEmptyString,
  closed_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
  roles: Schema.Record(Schema.String, Schema.NullOr(PairRole)),
});

const decodePairRecord = Schema.decodeUnknownOption(Schema.fromJsonString(PairRecord));
// The largest of 11,855 Claude transcripts had its first cwd line end at 12.8 MB.
const CWD_SCAN_BYTES = 16 * 1024 * 1024;
const CWD_CHUNK_BYTES = 64 * 1024;
const NEWLINE = 0x0a;
const TRANSCRIPT_EXTENSION = ".jsonl";
const WINDOWS_VOLUME = /^(?:[a-z]:[/\\]|\\\\[^/\\]+[/\\][^/\\]+[/\\])/i;

function parseTranscriptPath(transcriptPath: string) {
  const parts = transcriptPath.replace(WINDOWS_VOLUME, "").split(/[/\\]/);
  const file = parts.at(-1) ?? "";
  if (!file.endsWith(TRANSCRIPT_EXTENSION) || file.length === TRANSCRIPT_EXTENSION.length) {
    return undefined;
  }
  if (parts.at(-2) === "subagents") {
    const parentSessionId = parts.at(-3);
    if (!parentSessionId || parentSessionId === "." || parentSessionId === ".." || !parts.at(-4)) {
      return undefined;
    }
    return { sessionId: parentSessionId, subagent: true };
  }
  return parts.at(-2)
    ? { sessionId: file.slice(0, -TRANSCRIPT_EXTENSION.length), subagent: false }
    : undefined;
}

export const sessionIdFromTranscriptPath = (transcriptPath: string): string | undefined =>
  parseTranscriptPath(transcriptPath)?.sessionId;

function relativeWithin(path: Path.Path, directory: string, target: string): string | undefined {
  const relative = path.relative(directory, target);
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
    ? undefined
    : relative;
}

// Dispatch names a work folder after the checkout it copies. dp takes 8 hex of the path's sha256;
// codex-exec.sh takes 12 hex of the git blob id of the path and its cache folder.
export function childTreeFolders(path: Path.Path, checkout: string) {
  const name = path.basename(checkout);
  const seed = `${checkout}\n${checkout}/.claude/work/.dp-cache`;
  const sha256 = NodeCrypto.createHash("sha256").update(checkout).digest("hex");
  const blob = NodeCrypto.createHash("sha1")
    .update(`blob ${Buffer.byteLength(seed)}\0${seed}`)
    .digest("hex");
  return [
    `${name}-${sha256.slice(0, 8)}`,
    // `tr` in the script replaces bytes, not characters.
    `${Buffer.from(name)
      .toString("latin1")
      .replaceAll(/[^A-Za-z0-9_.-]/g, "_")}-${blob.slice(0, 12)}`,
  ];
}

// A fixer's copy lies in the temporary folder as `dp-fix-copy-<child tree folder>-<digits>`.
const FIX_COPY = /^dp-fix-copy-(.+)-\d+$/;

export function childTreeSlug(childTrees: ReadonlyMap<string, string>, folder: string) {
  const parts = folder.split(/[/\\]/);
  const at = parts.findIndex((part, i) => part === "child-trees" && parts[i - 1] === "dispatch");
  const name =
    at === -1 ? parts.flatMap((part) => FIX_COPY.exec(part)?.[1] ?? [])[0] : parts[at + 1];
  return childTrees.get(name ?? "");
}

/** Resolved cwd of each transcript, valid while the file's mtime and size are unchanged. */
export type TranscriptCwdCache = Map<
  string,
  { readonly mtimeMs: number; readonly size: bigint; readonly cwd: string | undefined }
>;

function lineCwd(parts: ReadonlyArray<Uint8Array>): string | undefined {
  const line = new TextDecoder().decode(Buffer.concat(parts));
  if (!line.includes('"cwd"') && !line.includes("\\u")) return undefined;
  return transcriptLineCwd(line);
}

const scanForCwd = Effect.fnUntraced(function* (file: FileSystem.File) {
  const chunk = new Uint8Array(CWD_CHUNK_BYTES);
  let partial: Uint8Array[] = [];
  let scanned = 0;
  while (scanned < CWD_SCAN_BYTES) {
    const read = yield* file.read(chunk);
    if (read === 0) break;
    scanned += read;
    const bytes = chunk.subarray(0, read);
    let start = 0;
    for (let end = bytes.indexOf(NEWLINE); end !== -1; end = bytes.indexOf(NEWLINE, start)) {
      const cwd = lineCwd([...partial, bytes.subarray(start, end)]);
      if (cwd !== undefined) return cwd;
      partial = [];
      start = end + 1;
    }
    // A copy, because the next read overwrites the chunk.
    if (start < read) partial.push(bytes.slice(start));
  }
  return partial.length > 0 ? lineCwd(partial) : undefined;
});

const readTranscriptCwd = Effect.fn("UsageInitiativeAttribution.readTranscriptCwd")(
  function* (
    transcriptPath: string,
    normalize: (location: string) => Effect.Effect<string>,
    cache: TranscriptCwdCache | undefined,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const info = yield* fs.stat(transcriptPath);
    if (info.type !== "File" || info.size === 0n) return undefined;
    const mtimeMs = Option.getOrUndefined(info.mtime)?.getTime();
    const cached = cache?.get(transcriptPath);
    if (cached !== undefined && cached.mtimeMs === mtimeMs && cached.size === info.size) {
      return cached.cwd;
    }
    const file = yield* fs.open(transcriptPath, { flag: "r" });
    const cwd = yield* scanForCwd(file);
    const resolved = cwd ? yield* normalize(cwd) : undefined;
    if (mtimeMs !== undefined)
      cache?.set(transcriptPath, { mtimeMs, size: info.size, cwd: resolved });
    return resolved;
  },
  Effect.scoped,
  Effect.orElseSucceed(() => undefined),
);

const openRegistry = Effect.fn("UsageInitiativeAttribution.openRegistry")(function* (
  initiativesRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(initiativesRoot).pipe(Effect.orElseSucceed(() => undefined));
  const resolveRegistryPath = (location: string) =>
    fs.realPath(location).pipe(
      Effect.map((resolved) =>
        root !== undefined && relativeWithin(path, root, resolved) ? resolved : undefined,
      ),
      Effect.orElseSucceed(() => undefined),
    );

  const readRegistryDirectory = (location: string) =>
    resolveRegistryPath(location).pipe(
      Effect.flatMap((resolved) =>
        resolved === undefined ? Effect.succeed([]) : fs.readDirectory(resolved),
      ),
      Effect.orElseSucceed(() => []),
    );
  const readRegistryFile = Effect.fn("UsageInitiativeAttribution.readRegistryFile")(function* (
    location: string,
  ) {
    const resolved = yield* resolveRegistryPath(location);
    if (resolved === undefined) return "";
    const info = yield* fs.stat(resolved);
    return info.type === "File" ? yield* fs.readFileString(resolved) : "";
  });
  const readPairs = Effect.fn("UsageInitiativeAttribution.readPairs")(function* () {
    const directory = path.join(initiativesRoot, ".pairs");
    const records = yield* Effect.forEach(
      (yield* readRegistryDirectory(directory)).toSorted(),
      (name) =>
        readRegistryFile(path.join(directory, name, "record.json")).pipe(
          Effect.map(decodePairRecord),
          Effect.orElseSucceed(Option.none),
        ),
    );
    return records.flatMap(Option.toArray);
  });
  return { root, readRegistryDirectory, readRegistryFile, readPairs };
});

// Registry entries are never removed, and a driver chat can go on to other work.
const DRIVER_AFTERWORK_MS = 24 * 60 * 60 * 1000;

const readLiveRegistry = Effect.fn("UsageInitiativeAttribution.readLiveRegistry")(function* (
  initiativesRoot: string,
  registry: Effect.Success<ReturnType<typeof openRegistry>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const normalize = (location: string) =>
    fs.realPath(location).pipe(Effect.orElseSucceed(() => location));
  // Keep the dispatch decoder while applying the same resolved-path boundary to both registries.
  const registryFs = FileSystem.FileSystem.of({
    ...fs,
    readDirectory: registry.readRegistryDirectory,
    readFileString: registry.readRegistryFile,
  });

  const orchestrators = new Map<string, string>();
  const drivers: Array<{ slug: string; sessionId: string; startedAt: number; endsAt: number }> = [];
  const worktrees: Array<{ slug: string; directory: string; started: number }> = [];
  const checkouts: Array<{ slug: string; checkout: string; started: number }> = [];
  const live = yield* listLiveInitiatives(initiativesRoot).pipe(
    Effect.provideService(FileSystem.FileSystem, registryFs),
  );
  for (const { slug, orchestratorSession, repos, started, liveUntil } of live) {
    if (!slug) continue;
    const time = Date.parse(started);
    const startedAt = Number.isNaN(time) ? -Infinity : time;
    if (orchestratorSession) {
      if (!orchestrators.has(orchestratorSession)) orchestrators.set(orchestratorSession, slug);
      const endsAt = Date.parse(liveUntil) + DRIVER_AFTERWORK_MS;
      if (!Number.isNaN(time) && !Number.isNaN(endsAt)) {
        drivers.push({ slug, sessionId: orchestratorSession, startedAt, endsAt });
      }
    }
    for (const repo of repos ?? []) {
      const root = yield* normalize(repo.root);
      for (const worktree of repo.worktrees) {
        if (!worktree) continue;
        const directory = yield* normalize(worktree);
        worktrees.push({ slug, directory, started: startedAt });
        // Every initiative in a repository shares its root, so its child trees name none.
        if (directory === root) continue;
        for (const checkout of new Set([worktree, directory])) {
          checkouts.push({ slug, checkout, started: startedAt });
        }
      }
    }
  }
  worktrees.sort((a, b) => b.directory.length - a.directory.length || b.started - a.started);
  drivers.sort((a, b) => b.startedAt - a.startedAt);
  const childTrees = new Map<string, string>();
  for (const { slug, checkout } of checkouts.toSorted((a, b) => b.started - a.started)) {
    for (const folder of childTreeFolders(path, checkout)) {
      if (!childTrees.has(folder)) childTrees.set(folder, slug);
    }
  }
  return { orchestrators, drivers, worktrees, childTrees };
});

/**
 * What labels rows already stored: the initiative of a child-tree folder, and each initiative's
 * current driver session, latest started first.
 */
export const readStoredRowLabels = Effect.fn("UsageInitiativeAttribution.readStoredRowLabels")(
  function* (initiativesRoot: string) {
    const registry = yield* openRegistry(initiativesRoot);
    const { drivers, childTrees } = yield* readLiveRegistry(initiativesRoot, registry);
    return {
      drivers,
      childTreeInitiative: (folder: string) => childTreeSlug(childTrees, folder),
    };
  },
);

/** Pairs that ended, with the time each one closed. */
export const listClosedPairs = Effect.fn("UsageInitiativeAttribution.listClosedPairs")(function* (
  initiativesRoot: string,
) {
  const registry = yield* openRegistry(initiativesRoot);
  return (yield* registry.readPairs()).flatMap(({ initiative: slug, closed_at }) => {
    const closedAt = DateTime.make(closed_at ?? "");
    return Option.isSome(closedAt) ? [{ slug, closedAt: closedAt.value }] : [];
  });
});

export const attributeSessionsToInitiatives = Effect.fn(
  "UsageInitiativeAttribution.attributeSessionsToInitiatives",
)(function* (
  initiativesRoot: string,
  sessions: ReadonlyArray<SessionTranscript>,
  cwdCache?: TranscriptCwdCache,
): Effect.fn.Return<
  ReadonlyMap<string, InitiativeAttribution>,
  never,
  FileSystem.FileSystem | Path.Path
> {
  const result = new Map<string, InitiativeAttribution>();
  if (sessions.length === 0) return result;

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const registry = yield* openRegistry(initiativesRoot);
  const { root, readPairs } = registry;
  const normalize = (location: string) =>
    fs.realPath(location).pipe(Effect.orElseSucceed(() => location));

  const seats = new Map<string, string>();
  for (const { initiative: slug, roles } of yield* readPairs()) {
    for (const role of Object.values(roles)) {
      if (!role) continue;
      for (const { session_id } of [role, ...(role.previous ?? [])]) {
        if (session_id && !seats.has(session_id)) seats.set(session_id, slug);
      }
    }
  }

  const { orchestrators, worktrees, childTrees } = yield* readLiveRegistry(
    initiativesRoot,
    registry,
  );

  const transcripts = new Map<string, string | undefined>();
  for (const { sessionId, transcriptPath } of sessions) {
    const parsed = parseTranscriptPath(transcriptPath);
    const id = parsed?.subagent ? parsed.sessionId : sessionId;
    if (!id || transcripts.has(id)) continue;
    const parentPath = parsed?.subagent
      ? path.join(path.dirname(transcriptPath), "..", "..", `${id}${TRANSCRIPT_EXTENSION}`)
      : transcriptPath;
    transcripts.set(id, parsed === undefined ? undefined : parentPath);
  }

  const matches = yield* Effect.forEach(
    transcripts,
    ([id, transcriptPath]) =>
      Effect.gen(function* (): Effect.fn.Return<
        InitiativeAttribution | undefined,
        never,
        FileSystem.FileSystem
      > {
        const seat = seats.get(id);
        if (seat !== undefined) return { slug: seat, rule: "pair-seat" };
        const orchestrator = orchestrators.get(id);
        if (orchestrator !== undefined)
          return { slug: orchestrator, rule: "registry-orchestrator" };
        if (transcriptPath === undefined) return undefined;

        const cwd = yield* readTranscriptCwd(transcriptPath, normalize, cwdCache);
        if (cwd === undefined) return undefined;
        const worktree = worktrees.find(
          ({ directory }) => relativeWithin(path, directory, cwd) !== undefined,
        );
        if (worktree !== undefined) return { slug: worktree.slug, rule: "registry-worktree" };
        const childTree = childTreeSlug(childTrees, cwd);
        if (childTree !== undefined) return { slug: childTree, rule: "registry-worktree" };

        const relative = relativeWithin(path, root ?? initiativesRoot, cwd);
        const slug = relative?.split(path.sep, 1)[0];
        return slug && !slug.startsWith(".") ? { slug, rule: "initiative-dir" } : undefined;
      }).pipe(Effect.map((match) => [id, match] as const)),
    { concurrency: 16 },
  );
  for (const [id, match] of matches) {
    if (match !== undefined) result.set(id, match);
  }
  return result;
});
