import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { RunFeedRow } from "./runFeedRows.ts";

/** `ino` is null where the platform reports no inode; rotation is then invisible to the reader. */
export interface RunFeedBookmark {
  readonly ino: string | null;
  readonly offset: number;
  readonly seq: number | null;
}

export interface RunFeedGap {
  /** Null when the number of lost rows cannot be known. */
  readonly rows: number | null;
  readonly reason: "truncated" | "rotated-twice" | "seq-jump" | "reset";
}

export interface RunFeedRead {
  readonly rows: ReadonlyArray<RunFeedRow>;
  /** Null only while no feed file has ever been seen. */
  readonly bookmark: RunFeedBookmark | null;
  readonly gap: RunFeedGap | null;
  /** Complete lines dropped for an unknown event kind or a malformed row. */
  readonly skipped: number;
}

const under = (base: string, relative: string) => `${base.replace(/\/+$/, "")}/${relative}`;

export function resolveRunFeedPath(env: NodeJS.ProcessEnv, home: string): string {
  if (env.DP_RUN_FEED) return env.DP_RUN_FEED;
  if (env.XDG_STATE_HOME) return under(env.XDG_STATE_HOME, "dispatch/runs.jsonl");
  return under(home, ".local/state/dispatch/runs.jsonl");
}

const NEWLINE = 0x0a;
const utf8 = new TextDecoder();

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const decodeRow = Schema.decodeUnknownOption(RunFeedRow);

const seqOf = (value: unknown): number | null =>
  typeof value === "object" &&
  value !== null &&
  "seq" in value &&
  typeof value.seq === "number" &&
  Number.isInteger(value.seq)
    ? value.seq
    : null;

type FileState =
  | { readonly kind: "missing" }
  | { readonly kind: "unreadable" }
  | { readonly kind: "present"; readonly ino: string | null; readonly size: number };

const inspect = Effect.fnUntraced(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.stat(path).pipe(
    Effect.map(
      (info): FileState => ({
        kind: "present",
        ino: Option.match(info.ino, { onNone: () => null, onSome: String }),
        size: Number(info.size),
      }),
    ),
    Effect.catch((error) =>
      Effect.succeed<FileState>({
        kind: error.reason._tag === "NotFound" ? "missing" : "unreadable",
      }),
    ),
  );
});

/**
 * Lines from byte `offset` up to the last newline. A trailing line with no newline stays unread
 * so a half-written row is read whole next time. None when the file cannot be read.
 */
const readCompleteLines = Effect.fnUntraced(function* (path: string, offset: number) {
  const fs = yield* FileSystem.FileSystem;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const file = yield* fs.open(path);
      const size = Number((yield* file.stat).size);
      const chunks: Array<Uint8Array> = [];
      let position = offset;
      while (position < size) {
        const chunk = yield* file.readAlloc(size - position, { position: BigInt(position) });
        if (Option.isNone(chunk) || chunk.value.byteLength === 0) break;
        chunks.push(chunk.value);
        position += chunk.value.byteLength;
      }
      const bytes = Buffer.concat(chunks);
      const end = bytes.lastIndexOf(NEWLINE);
      if (end === -1) return { lines: [] as ReadonlyArray<string>, nextOffset: offset };
      const lines = utf8
        .decode(bytes.subarray(0, end))
        .split("\n")
        .filter((line) => line.trim() !== "");
      return { lines: lines as ReadonlyArray<string>, nextOffset: offset + end + 1 };
    }),
  ).pipe(Effect.option);
});

interface Segment {
  readonly path: string;
  readonly ino: string | null;
  readonly offset: number;
  /** A file generation read from its start; its first seq is compared with the bookmark for a reset. */
  readonly fresh: boolean;
}

interface Plan {
  readonly segments: ReadonlyArray<Segment>;
  readonly truncated: boolean;
  /** Both rotated files were lost, so the first seq read is measured against the bookmark. */
  readonly rotatedTwice: boolean;
}

const planFor = (
  path: string,
  bookmark: RunFeedBookmark,
  active: FileState,
  backup: FileState,
): Plan | null => {
  const backupPath = `${path}.1`;
  const has = (state: FileState): state is Extract<FileState, { kind: "present" }> =>
    state.kind === "present";
  const owns = (state: FileState) => has(state) && state.ino === bookmark.ino;

  if (has(active) && owns(active)) {
    const truncated = active.size < bookmark.offset;
    return {
      segments: [
        {
          path,
          ino: active.ino,
          offset: truncated ? 0 : bookmark.offset,
          fresh: truncated,
        },
      ],
      truncated,
      rotatedTwice: false,
    };
  }
  if (has(backup) && owns(backup)) {
    const rest: ReadonlyArray<Segment> = has(active)
      ? [{ path, ino: active.ino, offset: 0, fresh: true }]
      : [];
    return {
      segments: [
        { path: backupPath, ino: backup.ino, offset: bookmark.offset, fresh: false },
        ...rest,
      ],
      truncated: false,
      rotatedTwice: false,
    };
  }
  const segments: Array<Segment> = [];
  if (has(backup)) segments.push({ path: backupPath, ino: backup.ino, offset: 0, fresh: true });
  if (has(active)) segments.push({ path, ino: active.ino, offset: 0, fresh: true });
  return segments.length === 0 ? null : { segments, truncated: false, rotatedTwice: true };
};

/**
 * Reads the rows appended since `bookmark`, following dp's run-feed resume rules: the bookmark
 * names a file by inode and a byte offset, and `runs.jsonl.1` is the one backup generation.
 * Nothing is persisted here; the caller saves the returned bookmark once it has used the rows.
 */
export const readRunFeedSince = Effect.fn("RunFeedReader.readRunFeedSince")(function* (
  path: string,
  bookmark: RunFeedBookmark | null,
) {
  const unchanged: RunFeedRead = { rows: [], bookmark, gap: null, skipped: 0 };
  const active = yield* inspect(path);
  if (active.kind === "unreadable") return unchanged;

  let plan: Plan | null;
  if (bookmark === null) {
    plan =
      active.kind === "present"
        ? {
            segments: [{ path, ino: active.ino, offset: 0, fresh: false }],
            truncated: false,
            rotatedTwice: false,
          }
        : null;
  } else {
    const backup = yield* inspect(`${path}.1`);
    if (backup.kind === "unreadable") return unchanged;
    plan = planFor(path, bookmark, active, backup);
  }
  if (plan === null) return unchanged;

  const rows: Array<RunFeedRow> = [];
  const gaps: Array<RunFeedGap> = [];
  let skipped = 0;
  let last = bookmark?.seq ?? null;
  let position: { ino: string | null; offset: number } | null = null;
  let firstSeqReason: RunFeedGap["reason"] = plan.rotatedTwice ? "rotated-twice" : "seq-jump";

  for (const segment of plan.segments) {
    const read = yield* readCompleteLines(segment.path, segment.offset);
    if (Option.isNone(read)) break;
    if (position === null && plan.truncated) gaps.push({ rows: null, reason: "truncated" });
    position = { ino: segment.ino, offset: read.value.nextOffset };

    let awaitingFirstSeq = segment.fresh;
    for (const line of read.value.lines) {
      const json = decodeJson(line);
      const seq = Option.isSome(json) ? seqOf(json.value) : null;
      if (seq !== null) {
        const generationStart = awaitingFirstSeq;
        awaitingFirstSeq = false;
        const reason = firstSeqReason;
        firstSeqReason = "seq-jump";
        if (last !== null && seq <= last) {
          if (generationStart && seq < last) {
            gaps.push({ rows: null, reason: "reset" });
          } else {
            continue;
          }
        } else if (last !== null && seq > last + 1) {
          gaps.push({ rows: seq - last - 1, reason });
        }
        last = seq;
      }
      const row = Option.isSome(json) ? decodeRow(json.value) : Option.none();
      if (Option.isSome(row)) rows.push(row.value);
      else skipped += 1;
    }
  }
  if (position === null) return unchanged;

  const [first] = gaps;
  const gap: RunFeedGap | null =
    first === undefined
      ? null
      : {
          reason: first.reason,
          rows: gaps.every((entry) => entry.rows !== null)
            ? gaps.reduce((total, entry) => total + (entry.rows ?? 0), 0)
            : null,
        };
  return {
    rows,
    bookmark: { ino: position.ino, offset: position.offset, seq: last },
    gap,
    skipped,
  } satisfies RunFeedRead;
});
