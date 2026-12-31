import type { CacheWindow, Fact } from "@t3tools/contracts/coordinator";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

const TAIL_BYTES = 256 * 1024;
const BUDGET_SECONDS = 6 * 60 * 60;
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const utf8 = new TextDecoder();
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const positive = (value: unknown) => typeof value === "number" && value > 0;

/** `usage` is a Claude assistant row's `message.usage`. */
export function cacheWindowFromUsage(usage: unknown): 300 | 3600 | null {
  if (typeof usage !== "object" || usage === null) return null;
  const split = (usage as Record<string, unknown>)["cache_creation"];
  if (typeof split !== "object" || split === null) return null;
  const written = split as Record<string, unknown>;
  if (positive(written["ephemeral_1h_input_tokens"])) return 3600;
  if (positive(written["ephemeral_5m_input_tokens"])) return 300;
  return null;
}

function lastCacheWrite(lines: ReadonlyArray<string>) {
  for (let index = lines.length - 1; index >= 0; index--) {
    let row: unknown;
    try {
      row = JSON.parse(lines[index]!);
    } catch {
      continue;
    }
    if (typeof row !== "object" || row === null) continue;
    const record = row as Record<string, unknown>;
    if (record["type"] !== "assistant") continue;
    const message = record["message"];
    const windowSeconds = cacheWindowFromUsage(
      typeof message === "object" && message !== null
        ? (message as Record<string, unknown>)["usage"]
        : undefined,
    );
    const at = typeof record["timestamp"] === "string" ? Date.parse(record["timestamp"]) : NaN;
    if (windowSeconds !== null && Number.isFinite(at)) return { windowSeconds, at };
  }
  return null;
}

const readTail = Effect.fnUntraced(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* fs.open(file);
      const size = Number((yield* handle.stat).size);
      const start = Math.max(0, size - TAIL_BYTES);
      const chunk = yield* handle.readAlloc(size - start, { position: BigInt(start) });
      if (Option.isNone(chunk)) return [] as ReadonlyArray<string>;
      const lines = utf8.decode(chunk.value).split("\n");
      // A tail that starts mid-file begins inside a row.
      return start > 0 ? lines.slice(1) : lines;
    }),
  );
});

const locate = Effect.fnUntraced(function* (claudeHome: string, sessionId: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!SESSION_ID.test(sessionId)) return null;
  const projects = path.join(claudeHome, "projects");
  const names = yield* fs.readDirectory(projects);
  for (const name of names.toSorted()) {
    const candidate = path.join(projects, name, `${sessionId}.jsonl`);
    if (yield* fs.exists(candidate)) return candidate;
  }
  return null;
});

/** The coordinator session's own cache window, read from its Claude session file. */
export const readCacheWindow = Effect.fn("CacheWindowReader.read")(function* (input: {
  readonly claudeHome: string;
  readonly sessionId: string;
}) {
  const now = iso(yield* Clock.currentTimeMillis);
  const found = yield* locate(input.claudeHome, input.sessionId).pipe(
    Effect.flatMap((file) => (file === null ? Effect.succeed(null) : readTail(file))),
    Effect.map((lines) => (lines === null ? null : lastCacheWrite(lines))),
    Effect.orElseSucceed(() => null),
  );
  const fact = (value: CacheWindow, source: Fact<CacheWindow>["source"]): Fact<CacheWindow> => ({
    value,
    source,
    observedAt: now,
    budgetSeconds: BUDGET_SECONDS,
  });
  if (found === null) {
    return fact({ windowSeconds: 300, lastModelCallAt: null, lapsesAt: null }, "assumed");
  }
  return fact(
    {
      windowSeconds: found.windowSeconds,
      lastModelCallAt: iso(found.at),
      lapsesAt: iso(found.at + found.windowSeconds * 1000),
    },
    "session-file",
  );
});
