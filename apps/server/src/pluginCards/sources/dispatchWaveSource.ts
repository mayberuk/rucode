import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  DispatchRunProgressCardData,
  DispatchVerifyCardData,
  PluginCard,
} from "@t3tools/contracts/pluginCards";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import type {
  PluginCardRef,
  PluginCardSource,
  PluginCardSourceFactory,
  RecognizableCommand,
} from "../core/PluginCardSource.ts";
import { procStatStartTime } from "../../cliSessions/registryEntry.ts";
import { PluginThreadIndex } from "../core/PluginThreadIndex.ts";
import { readFixLoopWidenFiles } from "../dispatch/decisionRecord.ts";
import { fixFaultKind, readTaskReviews } from "../dispatch/fixFault.ts";
import {
  endedClean,
  type FixLoopTrailRow,
  fixLoopOf,
  isFixLoopRow,
  type LoopLiveness,
} from "../dispatch/fixLoop.ts";
import { type RunFeedCursor, readRunFeed, runFeedPath } from "../dispatch/runFeed.ts";
import { type RunOpenedRow, mapRunToThread } from "../dispatch/threadMapping.ts";
import {
  type DispatchLivePart,
  DispatchLiveSnapshot,
  DispatchVerifyEvidence,
  GateAttemptRow,
  executorFor,
  findPart,
  toRunProgressData,
  toVerifyChecks,
  verifyCheckName,
} from "./dispatchWaveSnapshot.ts";
import {
  type CommandSegment,
  commandSegments,
  flagValue,
  invokes,
  positionals,
  resolvePath,
} from "./shared/commandText.ts";
import { makeDirectoryWatcher } from "./shared/directoryWatcher.ts";
import { runLocalCommand, runLocalJson } from "./shared/runLocal.ts";
import { makeUpdatedAtStamper } from "./shared/updatedAtStamper.ts";

const RUN_KIND = "dispatch.runProgress";
const VERIFY_KIND = "dispatch.verify";
const CHANGE_DEBOUNCE = Duration.seconds(1);
const DP_TIMEOUT = Duration.seconds(15);
/** Under the debounce, so a refresh that follows a change never reuses the previous refresh's snapshot. */
const SNAPSHOT_TTL = Duration.millis(750);
const MAX_CACHED_DIRS = 128;
/** `threadForPid` reports a failed database read as no thread, so a miss on a live run is retried. */
const UNMAPPED_RETRY_MS = 30_000;
/** The kernel's USER_HZ, which `/proc/<pid>/stat` start times are counted in. */
const CLOCK_TICKS_PER_SECOND = 100;
/** The row's time has whole-second resolution and is written after the process starts. */
const PID_REUSE_SLACK_MS = 5_000;
/** A process that dies writes no event, so a loop that says it works is looked at again this often. */
const LOOP_CHECK = Duration.minutes(1);
const RECENT_TRAILS_MAX = 128;
const TRAIL_ROWS_MAX = 200;
const MAX_GATE_LOG_BYTES = 256 * 1024;
const WAVE_VERBS = new Set(["run", "gate", "wait", "settle", "status"]);
const LAUNCH_LINE = /^dp: wave (\d+) (run|gate) launched \(pid \d+\)/gm;
const WAVE_NUMBER = /^[1-9]\d*$/;
/**
 * Telemetry and events.jsonl are left out on purpose: they change several times a second during a
 * run. The `.gate` marker holds the gate's current check, so a running gate's rows can move.
 */
const WATCHED_FILE = /^(wave-run-\d+\.json(\.gate)?|gate-attempts\.jsonl|VERIFIED\.jsonl)$/;
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--spec",
  "--part",
  "--part-kind",
  "--part-env",
  "--initiative",
  "--request",
  "--dir",
  "--agent",
  "--review-agent",
  "--adversary-agent",
  "--engine",
  "--model",
  "--model-reason",
  "--deadline-seconds",
  "--stall-seconds",
  "--gate-command",
  "--env-file",
  "--rerun",
  "--reason",
  "--rerun-reason",
  "--allow-wide-selection",
  "--leg",
  "--since",
  "--timeout-seconds",
  "--start-grace-seconds",
  "--phase",
  "--allow-path",
  "--waive",
  "--cause",
  "--window-min",
  "--phase-status",
]);

const decodeAttempt = Schema.decodeUnknownOption(Schema.fromJsonString(GateAttemptRow));

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const unresolvable = (word: string) => word.startsWith("~") || /[$`]/.test(word);

const targetOf = (segment: CommandSegment, wave: string) => {
  const dirFlag = flagValue(segment.words, "--dir");
  if (dirFlag !== null && unresolvable(dirFlag)) return null;
  const part = flagValue(segment.words, "--part") ?? `wave-${wave}`;
  if (unresolvable(part)) return null;
  return { dir: dirFlag === null ? segment.cwd : resolvePath(segment.cwd, dirFlag), part };
};

const waveCommand = (words: ReadonlyArray<string>) => {
  if (!invokes(words, "dp") || words[1] !== "wave") return null;
  const verb = words[2];
  if (verb === undefined || !WAVE_VERBS.has(verb)) return null;
  const wave = positionals(words.slice(2), VALUE_FLAGS)[0];
  return wave !== undefined && WAVE_NUMBER.test(wave) ? { verb, wave } : null;
};

const runRef = (dir: string, part: string, wave: string): PluginCardRef => ({
  kind: RUN_KIND,
  key: `${dir}#${part}#${wave}`,
});
const verifyRef = (dir: string, part: string): PluginCardRef => ({
  kind: VERIFY_KIND,
  key: `${dir}#${part}`,
});

const refsForSegment = (segment: CommandSegment): ReadonlyArray<PluginCardRef> => {
  const words = segment.words;
  const wave = waveCommand(words);
  if (wave !== null) {
    const target = targetOf(segment, wave.wave);
    if (target === null) return [];
    const leg = wave.verb === "wait" ? (flagValue(words, "--leg") ?? "run") : null;
    if (wave.verb === "run" || wave.verb === "status" || leg === "run") {
      return [runRef(target.dir, target.part, wave.wave)];
    }
    if (wave.verb === "gate" || wave.verb === "settle" || leg === "gate") {
      return [verifyRef(target.dir, target.part)];
    }
    return [];
  }
  return [];
};

/** Splits from the right, so a checkout path that holds `#` still parses. */
const parseKey = (key: string, withWave: boolean) => {
  let rest = key;
  let wave: number | null = null;
  if (withWave) {
    const cut = rest.lastIndexOf("#");
    if (cut <= 0) return null;
    const text = rest.slice(cut + 1);
    if (!WAVE_NUMBER.test(text)) return null;
    wave = Number(text);
    rest = rest.slice(0, cut);
  }
  const cut = rest.lastIndexOf("#");
  if (cut <= 0 || cut === rest.length - 1) return null;
  return { dir: rest.slice(0, cut), part: rest.slice(cut + 1), wave };
};

const taskOf = (specPath: string, fallback: string) => {
  const name = specPath.slice(specPath.lastIndexOf("/") + 1).replace(/\.md$/, "");
  return name === "" ? fallback : name;
};

type StepIdentity = Pick<RunOpenedRow, "dir" | "part" | "wave">;
type RunIdentity = StepIdentity & Pick<RunOpenedRow, "run">;

const openedKey = (row: StepIdentity) => `${row.dir}#${row.part}#${row.wave}`;
const runIdKey = (row: RunIdentity) => `${openedKey(row)}#${row.run}`;

/** The loop, gate and decision rows of one step, for the run that opened it last. */
interface StepTrail {
  readonly step: StepIdentity;
  readonly run: string;
  rows: ReadonlyArray<FixLoopTrailRow>;
  /** What the loop said when it was last worked out. */
  working: boolean;
}

/** The first loop row gives the card its place, and only a task's first row names its fault. */
const withinLimit = (rows: ReadonlyArray<FixLoopTrailRow>) => {
  if (rows.length <= TRAIL_ROWS_MAX) return rows;
  const asked = rows.findLast((row) => row.event === "fixloop-settled" && row.state === "stuck");
  const id = asked && "decision" in asked ? asked.decision : undefined;
  const required = new Set([
    rows.find(isFixLoopRow),
    rows.findLast(isFixLoopRow),
    asked,
    rows.findLast(
      (row) =>
        row.event === "gate-settled" && (row.outcome === "passed" || row.outcome === "failed"),
    ),
    rows.findLast((row) => row.event === "decision-raised" && row.id === id),
    rows.findLast((row) => row.event === "decision-resolved" && row.id === id),
    rows.findLast(
      (row) => row.event === "decision-resolved" && row.id === id && Boolean(row.choice),
    ),
  ]);
  const spare = rows.filter((row) => !required.has(row));
  const withoutFault = spare.filter((row) => !("fault" in row));
  const drop =
    withoutFault.find(
      (row) => row.event !== "decision-raised" && row.event !== "decision-resolved",
    ) ??
    withoutFault[0] ??
    spare[0]!;
  return rows.toSpliced(rows.indexOf(drop), 1);
};

const hasOpenTrailDecision = (rows: ReadonlyArray<FixLoopTrailRow>) => {
  const lastLoopIndex = rows.findLastIndex(isFixLoopRow);
  const last = rows[lastLoopIndex];
  if (last?.event !== "fixloop-settled" || last.state !== "stuck" || !last.decision) return false;

  const decision = rows.findLast(
    (row) =>
      (row.event === "decision-raised" || row.event === "decision-resolved") &&
      row.id === last.decision,
  );
  if (decision?.event === "decision-resolved") return false;

  const gate = rows
    .slice(lastLoopIndex + 1)
    .findLast(
      (row) =>
        row.event === "gate-settled" && (row.outcome === "passed" || row.outcome === "failed"),
    );
  return gate?.event !== "gate-settled" || gate.outcome !== "passed";
};

export const dispatchWaveSource: PluginCardSourceFactory = Effect.gen(function* () {
  const path = yield* Path.Path;
  const feedPath = runFeedPath(yield* HostProcess.Environment, yield* HostProcess.HomeDirectory);
  const feedDir = path.dirname(feedPath);
  const feedName = path.basename(feedPath);
  const watcher = yield* makeDirectoryWatcher({
    debounce: CHANGE_DEBOUNCE,
    accept: (dir, fileName) =>
      WATCHED_FILE.test(fileName) || (dir === feedDir && fileName === feedName),
  });
  const stamp = yield* makeUpdatedAtStamper;

  const recognize = (command: RecognizableCommand): ReadonlyArray<PluginCardRef> => {
    const refs = new Map<string, PluginCardRef>();
    const add = (ref: PluginCardRef) => refs.set(`${ref.kind} ${ref.key}`, ref);
    const segments = commandSegments(command.command, command.cwd);
    for (const segment of segments) refsForSegment(segment).forEach(add);

    if (command.output !== null) {
      for (const match of command.output.matchAll(LAUNCH_LINE)) {
        const wave = match[1]!;
        const segment =
          segments.find((candidate) => waveCommand(candidate.words)?.wave === wave) ??
          segments.find((candidate) => invokes(candidate.words, "dp")) ??
          ({ words: [], assignments: new Map(), cwd: command.cwd } satisfies CommandSegment);
        const target = targetOf(segment, wave);
        if (target === null) continue;
        add(
          match[2] === "run"
            ? runRef(target.dir, target.part, wave)
            : verifyRef(target.dir, target.part),
        );
      }
    }
    return [...refs.values()];
  };

  const snapshots = yield* Cache.make({
    capacity: MAX_CACHED_DIRS,
    timeToLive: SNAPSHOT_TTL,
    requireServicesAt: "lookup",
    lookup: Effect.fn("PluginCards.dispatchWave.readSnapshot")(function* (dir: string) {
      yield* watcher.watch(path.join(dir, ".claude", "work"));
      const snapshot = yield* runLocalJson(DispatchLiveSnapshot, {
        command: "dp",
        args: ["wave", "live", "--dir", dir, "--json"],
        cwd: dir,
        timeout: DP_TIMEOUT,
      });
      if (snapshot === null) yield* Effect.logWarning("dispatch wave record unreadable", { dir });
      return snapshot;
    }),
  });

  /** dp appends gate attempts in the owning checkout, not in the linked worktree it runs in. */
  const owningCheckouts = yield* Cache.make({
    capacity: MAX_CACHED_DIRS,
    requireServicesAt: "lookup",
    lookup: Effect.fn("PluginCards.dispatchWave.owningCheckout")(function* (dir: string) {
      const git = yield* runLocalCommand({
        command: "git",
        args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        cwd: dir,
      });
      const commonDir = git?.exitCode === 0 ? git.stdout.trim() : "";
      return commonDir.startsWith("/") ? resolvePath(commonDir, "..") : dir;
    }),
  });

  /** The log holds every part and run, so only its end is read, from a whole line. */
  const readGateLogTail = Effect.fn("PluginCards.dispatchWave.readGateLogTail")(
    function* (file: string) {
      const fs = yield* FileSystem.FileSystem;
      const handle = yield* fs.open(file, { flag: "r" });
      const { size } = yield* handle.stat;
      const start = Math.max(0, Number(size) - MAX_GATE_LOG_BYTES);
      if (start > 0) yield* handle.seek(BigInt(start), "start");
      const bytes = new Uint8Array(Number(size) - start);
      let offset = 0;
      while (offset < bytes.length) {
        const read = yield* handle.read(bytes.subarray(offset));
        if (read === 0) break;
        offset += read;
      }
      const text = new TextDecoder().decode(bytes.subarray(0, offset));
      if (start === 0) return text;
      const firstLineEnd = text.indexOf("\n");
      return firstLineEnd < 0 ? "" : text.slice(firstLineEnd + 1);
    },
    Effect.scoped,
    Effect.option,
  );

  const readGateRevision = Effect.fn("PluginCards.dispatchWave.readGateRevision")(function* (
    dir: string,
    part: string,
    wave: number,
  ) {
    const owning = yield* Cache.get(owningCheckouts, dir);
    const workDir = path.join(owning, ".claude", "work");
    yield* watcher.watch(workDir);
    const text = yield* readGateLogTail(path.join(workDir, "gate-attempts.jsonl"));
    if (Option.isNone(text)) return null;
    let revision: string | null = null;
    for (const line of text.value.split("\n")) {
      const row = decodeAttempt(line);
      if (Option.isSome(row) && row.value.part === part && row.value.wave === wave) {
        revision = row.value.revision;
      }
    }
    return revision;
  });

  const readHead = Effect.fn("PluginCards.dispatchWave.readHead")(function* (dir: string) {
    const result = yield* runLocalCommand({
      command: "git",
      args: ["rev-parse", "HEAD"],
      cwd: dir,
    });
    const head = result?.exitCode === 0 ? result.stdout.trim() : "";
    return head === "" ? null : head;
  });

  const trails = new Map<string, StepTrail>();
  const recentTrails = new Set<string>();
  const trailKey = (step: StepIdentity) => openedKey({ ...step, dir: path.resolve(step.dir) });

  const livenessOf = Effect.fnUntraced(function* (
    entry: DispatchLivePart | null,
    row: Pick<RunOpenedRow, "pid" | "ts">,
  ): Effect.fn.Return<LoopLiveness, never, FileSystem.FileSystem> {
    // The gate sets `alive` too, and it runs only when no loop does.
    const gateHoldsRun = entry?.gate?.state === "queued" || entry?.gate?.state === "running";
    if (entry?.alive === true && !gateHoldsRun) return "running";
    const process = yield* processOfRun(row);
    return process === "reused" ? "gone" : process;
  });

  const loopOf = Effect.fnUntraced(function* (trail: StepTrail, entry: DispatchLivePart | null) {
    const { rows } = trail;
    const last = rows.findLast(isFixLoopRow);
    const reviews =
      last === undefined ? null : yield* readTaskReviews({ ...trail.step, run: trail.run });
    const loop =
      last === undefined
        ? null
        : fixLoopOf({
            rows,
            phases: entry?.phases ?? [],
            step: trail.step.wave,
            liveness: yield* livenessOf(entry, last),
            nowMs: yield* Clock.currentTimeMillis,
            faultKind: (taskId, fault) =>
              fixFaultKind(
                fault,
                reviews?.get(taskId),
                entry === null ? undefined : executorFor(entry, taskId)?.disposition,
              ),
          });
    trail.working = loop?.state === "working";
    return loop;
  });

  /** A record that is missing, or holds another part's run, is not broken. */
  const recordIsBroken = Effect.fnUntraced(function* (dir: string, wave: number) {
    const fs = yield* FileSystem.FileSystem;
    const text = yield* fs
      .readFileString(path.join(dir, ".claude", "work", `wave-run-${wave}.json`))
      .pipe(Effect.option);
    return Option.isSome(text) && Option.isNone(decodeJson(text.value));
  });

  /** Expects the run feed to have been read. */
  const resolveRun = Effect.fn("PluginCards.dispatchWave.resolveRun")(function* (key: string) {
    const target = parseKey(key, true);
    if (target === null || target.wave === null) return null;
    const { dir, part, wave } = target;
    const snapshot = yield* Cache.get(snapshots, dir);
    const entry = snapshot === null ? null : findPart(snapshot, part, wave);
    const trail = trails.get(trailKey({ dir, part, wave }));
    const ownEntry = entry?.runId === trail?.run ? entry : null;
    let fixLoop = trail === undefined ? null : yield* loopOf(trail, ownEntry);
    const run = snapshot === null ? null : toRunProgressData(snapshot, part, wave, dir);
    if (run === null) {
      const opened = openedRuns.get(trailKey({ dir, part, wave }));
      if (opened === undefined || !(yield* recordIsBroken(dir, wave))) return null;
      const data: DispatchRunProgressCardData = {
        runId: opened.run,
        dir,
        part,
        wave,
        initiative: opened.initiative ?? null,
        spec: opened.spec,
        outcome: "aborted",
        reason: null,
        phases: [],
        phasesTotal: 0,
        startedAt: opened.ts,
        settledAt: null,
        costUsd: null,
        unreadable: true,
      };
      const updatedAt = yield* stamp(`${RUN_KIND}:${key}`, data);
      return { kind: RUN_KIND, updatedAt, actions: [], data } as const;
    }
    const asked = fixLoop?.asked;
    if (
      fixLoop !== null &&
      ownEntry !== null &&
      asked?.decision != null &&
      (asked.answer === null || (asked.answer.byPerson && asked.answer.choice === "widen"))
    ) {
      const widenFiles = yield* readFixLoopWidenFiles(asked.decision);
      if (widenFiles.length > 0) fixLoop = { ...fixLoop, asked: { ...asked, widenFiles } };
    }
    const gateFailedAt = fixLoop?.gateFailedAt;
    const gate =
      gateFailedAt == null
        ? undefined
        : trail?.rows.findLast(
            (row) =>
              row.event === "gate-settled" && row.outcome === "failed" && row.ts === gateFailedAt,
          );
    const checks =
      gate?.event === "gate-settled"
        ? gate.failed
            ?.split(",")
            .map((name) => name.trim())
            .filter(Boolean)
            .map(verifyCheckName)
            .join(", ")
        : undefined;
    const data: DispatchRunProgressCardData =
      fixLoop === null || ownEntry === null
        ? run
        : { ...run, fixLoop, reason: gateFailedAt == null ? run.reason : checks || null };
    const updatedAt = yield* stamp(`${RUN_KIND}:${key}`, data);
    return { kind: RUN_KIND, updatedAt, actions: [], data } as const;
  });

  const resolveVerify = Effect.fn("PluginCards.dispatchWave.resolveVerify")(function* (
    key: string,
  ) {
    const target = parseKey(key, false);
    if (target === null) return null;
    const snapshot = yield* Cache.get(snapshots, target.dir);
    if (snapshot === null) return null;
    const entry = findPart(snapshot, target.part, null);
    if (entry === null) return null;
    const specPath = entry.spec === undefined ? "" : resolvePath(target.dir, entry.spec);

    const [gateRevision, head, evidence] = yield* Effect.all(
      [
        readGateRevision(target.dir, target.part, entry.wave),
        readHead(target.dir),
        specPath === ""
          ? Effect.succeed(null)
          : runLocalJson(DispatchVerifyEvidence, {
              command: "dp",
              args: ["verify", "evidence", specPath],
              cwd: target.dir,
              timeout: DP_TIMEOUT,
            }),
      ],
      { concurrency: 3 },
    );
    const task = taskOf(specPath, target.part);
    const data: DispatchVerifyCardData = {
      task,
      specPath,
      dir: target.dir,
      revision: gateRevision,
      checks: toVerifyChecks(entry, head, gateRevision, evidence),
    };
    const actions = [
      {
        id: "rerun",
        label: "Re-run",
        type: "message",
        message: `Re-run verification for ${task}.`,
      },
    ] as const;
    const updatedAt = yield* stamp(`${VERIFY_KIND}:${key}`, { actions, data });
    return { kind: VERIFY_KIND, updatedAt, actions, data } as const;
  });

  const feedReader = yield* Semaphore.make(1);
  let feedCursor: RunFeedCursor | null = null;
  const openedRuns = new Map<string, RunOpenedRow>();
  /** The launching process's environment goes when it exits, so a thread found through it is kept. */
  const rememberedThreads = new Map<string, ThreadId>();
  /**
   * Runs whose process names no thread, by the time to look again; Infinity once the run is over.
   * A run-opened row for the same run (dp resumes a run under its old id) clears the entry.
   */
  const unmappedRuns = new Map<string, number>();

  /** One reader at a time: each read moves the cursor the next one starts from. */
  const readOpenedRuns = feedReader.withPermits(1)(
    Effect.gen(function* () {
      const feed = yield* readRunFeed(feedPath, feedCursor);
      feedCursor = feed.cursor;
      for (const row of feed.rows) {
        const key = trailKey(row);
        const previous = openedRuns.get(key);
        if (row.event !== "run-opened" && row.event !== "run-settled") {
          if (previous === undefined || ("run" in row && previous.run !== row.run)) continue;
          const trail = trails.get(key) ?? {
            step: previous,
            run: previous.run,
            rows: [],
            working: false,
          };
          if (row.event === "gate-settled" && !trail.rows.some(isFixLoopRow)) continue;
          recentTrails.delete(key);
          if (endedClean(row)) {
            trails.delete(key);
            continue;
          }
          trail.rows = withinLimit([...trail.rows, row]);
          trails.set(key, trail);
          if (!hasOpenTrailDecision(trail.rows)) recentTrails.add(key);
          if (recentTrails.size > RECENT_TRAILS_MAX) {
            const oldest = recentTrails.values().next().value!;
            recentTrails.delete(oldest);
            trails.delete(oldest);
          }
          continue;
        }
        if (row.event === "run-settled") {
          if (previous?.run === row.run) {
            unmappedRuns.set(runIdKey(previous), Number.POSITIVE_INFINITY);
          }
          continue;
        }
        if (previous?.run !== row.run) {
          trails.delete(key);
          recentTrails.delete(key);
        }
        if (previous !== undefined && previous.run !== row.run) {
          rememberedThreads.delete(runIdKey(previous));
          unmappedRuns.delete(runIdKey(previous));
        }
        unmappedRuns.delete(runIdKey(row));
        openedRuns.set(key, row);
      }
      return [...openedRuns.values()];
    }),
  );

  const isFinished = Effect.fnUntraced(function* (row: RunOpenedRow) {
    const snapshot = yield* Cache.get(snapshots, row.dir);
    const entry = snapshot === null ? null : findPart(snapshot, row.part, row.wave);
    return entry !== null && (entry.runId !== row.run || !entry.alive);
  });

  /** Unknown off Linux; a process that started after the row was written is a reused pid. */
  const processOfRun = Effect.fnUntraced(function* (row: Pick<RunOpenedRow, "pid" | "ts">) {
    const fs = yield* FileSystem.FileSystem;
    const system = yield* fs.readFileString("/proc/stat").pipe(Effect.option);
    if (Option.isNone(system)) return "unknown";
    const stat = yield* fs.readFileString(`/proc/${row.pid}/stat`).pipe(Effect.option);
    if (Option.isNone(stat)) return "gone";
    const bootSeconds = /^btime (\d+)$/m.exec(system.value)?.[1];
    const startTicks = procStatStartTime(stat.value);
    const writtenMs = Date.parse(row.ts);
    if (bootSeconds === undefined || startTicks === null || !Number.isFinite(writtenMs)) {
      return "unknown";
    }
    const startedMs = (Number(bootSeconds) + Number(startTicks) / CLOCK_TICKS_PER_SECOND) * 1000;
    return startedMs > writtenMs + PID_REUSE_SLACK_MS ? "reused" : "running";
  });

  const threadOfRun = Effect.fnUntraced(function* (
    row: RunOpenedRow,
    dirThreads: Effect.Effect<ReadonlyMap<string, ReadonlyArray<ThreadId>>>,
    index: PluginThreadIndex["Service"],
  ) {
    const key = runIdKey(row);
    const known = rememberedThreads.get(key);
    if (known !== undefined) return known;
    const retryAt = unmappedRuns.get(key);
    const now = yield* Clock.currentTimeMillis;
    if (retryAt === undefined || now >= retryAt) {
      const process = yield* processOfRun(row);
      const over = process === "gone" || process === "reused" || (yield* isFinished(row));
      const mapped = over ? null : yield* mapRunToThread(row, index);
      if (mapped !== null) {
        unmappedRuns.delete(key);
        rememberedThreads.set(key, mapped);
        return mapped;
      }
      unmappedRuns.set(key, over ? Number.POSITIVE_INFINITY : now + UNMAPPED_RETRY_MS);
      if (!over && retryAt === undefined) {
        yield* Effect.logDebug("dispatch run has no thread through its process", {
          run: row.run,
          pid: row.pid,
          part: row.part,
          wave: row.wave,
          dir: row.dir,
        });
      }
    }
    // Two threads sharing a checkout prove nothing, and a lone thread may not be the only one later.
    const threads = (yield* dirThreads).get(path.resolve(row.dir)) ?? [];
    return threads.length === 1 ? threads[0]! : null;
  });

  const cardsForThread = Effect.fn("PluginCards.dispatchWave.cardsForThread")(function* (
    threadId: ThreadId,
  ) {
    yield* watcher.watchWhenPresent(feedDir);
    const index = yield* PluginThreadIndex;
    const rows = yield* readOpenedRuns;
    const dirThreads = yield* Effect.cached(index.threadsByDir);
    const cards = new Map<string, PluginCard>();
    for (const row of rows) {
      if ((yield* threadOfRun(row, dirThreads, index)) !== threadId) continue;
      yield* watcher.watch(path.join(row.dir, ".claude", "work"));
      const runKey = runRef(row.dir, row.part, String(row.wave)).key;
      const resolved = yield* resolveRun(runKey);
      if (resolved === null) continue;
      const runId = `${RUN_KIND}:${runKey}`;
      cards.set(runId, {
        ...resolved,
        id: runId,
        threadId,
        placement: { type: "time", at: resolved.data.fixLoop?.startedAt ?? row.ts },
      });

      const snapshot = yield* Cache.get(snapshots, row.dir);
      const gate =
        snapshot === null ? null : (findPart(snapshot, row.part, row.wave)?.gate ?? null);
      if (gate === null) continue;
      const verifyKey = verifyRef(row.dir, row.part).key;
      const verify = yield* resolveVerify(verifyKey);
      if (verify === null) continue;
      const verifyId = `${VERIFY_KIND}:${verifyKey}`;
      cards.set(verifyId, {
        ...verify,
        id: verifyId,
        threadId,
        placement: { type: "time", at: gate.startedAt ? gate.startedAt : row.ts },
      });
    }
    return [...cards.values()];
  });

  /** Works the loops out again first, so the signals end with them even when no chat shows them. */
  const loopChecks = Stream.tick(LOOP_CHECK).pipe(
    Stream.map(() => [...trails.values()].filter((trail) => trail.working)),
    Stream.filter((working) => working.length > 0),
    Stream.tap(() => readOpenedRuns),
    Stream.mapEffect((working) =>
      Effect.forEach(working, ({ step }) => resolveRun(openedKey(step)), { discard: true }),
    ),
  );

  const resolve: PluginCardSource["resolve"] = (ref) =>
    ref.kind === RUN_KIND
      ? readOpenedRuns.pipe(Effect.andThen(resolveRun(ref.key)))
      : ref.kind === VERIFY_KIND
        ? resolveVerify(ref.key)
        : Effect.succeed(null);

  return {
    id: "dispatch-wave",
    recognize,
    resolve,
    cardsForThread,
    changes: Stream.merge(watcher.changes, loopChecks),
  } satisfies PluginCardSource;
});
