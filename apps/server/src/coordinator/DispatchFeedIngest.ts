import type {
  DispatchRunView,
  NextExpectedEvent,
  ProgressMark,
  SourceHealth,
  WaitingOn,
} from "@t3tools/contracts";
import { stageFromDispatch } from "@t3tools/shared/coordinator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { CoordinatorStore, type CoordinatorStoreError } from "../persistence/CoordinatorStore.ts";
import { ProcessRunner } from "../processRunner.ts";
import { makeDirectoryWatcher } from "../pluginCards/sources/shared/directoryWatcher.ts";
import {
  readRunFeedSince,
  resolveRunFeedPath,
  type RunFeedBookmark,
} from "./runFeed/RunFeedReader.ts";
import type { RunFeedRow } from "./runFeed/runFeedRows.ts";

export type DispatchFeedChange =
  | {
      readonly kind:
        | "run-failed"
        | "run-silent"
        | "decision-opened"
        | "gate-settled"
        | "run-changed";
      readonly run: DispatchRunView;
    }
  | {
      readonly kind: "decision-resolved";
      readonly dir: string;
      readonly decisionId: string;
      readonly choice: string | null;
    };

/** dp's default heartbeat interval; three of them are the 180 s liveness budget. */
const DEFAULT_EVERY_SECONDS = 60;
const SILENCE_FACTOR = 3;
const TICK = "15 seconds";
const DP_TIMEOUT = "15 seconds";
const WATCH_DEBOUNCE = "250 millis";
const FEED_SOURCE_BUDGET_SECONDS = 60;
const DURATION_WINDOW = 50;
const MIN_SAMPLES = 5;
const RESOLVED_KEPT = 10;
const LABEL_MAX = 120;

interface Launch {
  readonly pid: number;
  readonly openedAt: string;
  readonly view: DispatchRunView;
  /** Not persisted: after a restart a retried phase counts once more. */
  readonly phaseOutcomes: ReadonlyMap<string, boolean>;
  /** Not persisted: after a restart the next deadline waits for the next settled phase. */
  readonly lastSettleAt: string | null;
  /** Not persisted: after a restart a wait that is still open keeps the previous fact's `since`. */
  readonly raisedAt: ReadonlyMap<string, string>;
}

type Launches = ReadonlyMap<string, Launch>;

interface PhaseDuration {
  readonly part: string;
  readonly phase: string;
  readonly seconds: number;
  readonly settledAt: string;
}

interface Folded {
  readonly launches: Launches;
  readonly touched: ReadonlySet<string>;
  /** Each directory a row touched, with the newest row time that did. */
  readonly dirs: ReadonlyMap<string, string>;
  readonly durations: ReadonlyArray<PhaseDuration>;
  readonly changes: ReadonlyArray<DispatchFeedChange>;
}

type Confirmation = NonNullable<DispatchRunView["silenceConfirmed"]>;

const launchKey = (run: string, wave: number, pid: number) => `${run}|${wave}|${pid}`;
const count = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0);
const newer = (left: string, right: string) => (left >= right ? left : right);
const oneLine = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const livenessBudget = (view: DispatchRunView) =>
  view.state === "settled" ? null : view.everySeconds * SILENCE_FACTOR;

/** The most recent launch wins; a gate that opens at the instant its run settles wins the tie. */
const latest = (left: Launch, right: Launch) => {
  if (left.view.lastRowAt !== right.view.lastRowAt) {
    return left.view.lastRowAt > right.view.lastRowAt ? left : right;
  }
  if (left.openedAt !== right.openedAt) return left.openedAt > right.openedAt ? left : right;
  return left.view.wave >= right.view.wave ? left : right;
};

const launchesOf = (launches: Launches, dir: string) =>
  [...launches.values()].filter((launch) => launch.view.dir === dir);

const currentLaunch = (launches: Launches, dir: string) =>
  launchesOf(launches, dir).reduce<Launch | null>(
    (best, launch) => (best === null ? launch : latest(best, launch)),
    null,
  );

const personOnlyOf = (value: string | undefined): "secret" | "outside-grant" | null =>
  value === undefined || value === "" ? null : value === "secret" ? "secret" : "outside-grant";

const resolutionState = (state: string): "answered" | "defaulted" | "superseded" =>
  state === "defaulted" || state === "superseded" ? state : "answered";

const GATE_OUTCOMES = ["passed", "failed", "blocked", "cancelled"] as const;

/** Applies feed rows to a copy of `launches`; nothing here touches the store. */
function foldRows(launches: Launches, rows: ReadonlyArray<RunFeedRow>): Folded {
  const next = new Map(launches);
  const touched = new Set<string>();
  const dirs = new Map<string, string>();
  const durations: Array<PhaseDuration> = [];
  const changes: Array<DispatchFeedChange> = [];

  const save = (key: string, launch: Launch, at: string) => {
    next.set(key, launch);
    touched.add(key);
    dirs.set(launch.view.dir, newer(dirs.get(launch.view.dir) ?? "", at));
  };
  const withView = (launch: Launch, patch: Partial<DispatchRunView>): Launch => ({
    ...launch,
    view: { ...launch.view, ...patch },
  });
  const group = (dir: string, part: string, wave: number) =>
    [...next].filter(
      ([, launch]) =>
        launch.view.dir === dir && launch.view.part === part && launch.view.wave === wave,
    );
  const sibling = (dir: string, part: string, wave: number) =>
    group(dir, part, wave)
      .map(([, launch]) => launch)
      .reduce<Launch | null>(
        (best, launch) => (best === null ? launch : latest(best, launch)),
        null,
      );
  const inheritedDecisions = (dir: string, part: string, wave: number) => {
    const from = sibling(dir, part, wave)?.view;
    return {
      openDecisions: from?.openDecisions ?? [],
      resolvedDecisions: from?.resolvedDecisions ?? [],
    };
  };

  const inheritedRaisedAt = (dir: string, part: string, wave: number) =>
    new Map(sibling(dir, part, wave)?.raisedAt);

  for (const row of rows) {
    const parsed = Date.parse(row.ts);
    if (!Number.isFinite(parsed)) continue;
    const at = iso(parsed);

    switch (row.event) {
      case "run-opened": {
        const wave = count(row.wave);
        const view: DispatchRunView = {
          run: row.run,
          part: row.part,
          initiative: row.initiative ?? null,
          wave,
          dir: row.dir,
          role: "wave-run",
          state: "open",
          phases: { total: count(row.phases), passed: 0, failed: 0 },
          lastRowAt: at,
          everySeconds: DEFAULT_EVERY_SECONDS,
          outcome: null,
          gate: null,
          ...inheritedDecisions(row.dir, row.part, wave),
          silenceConfirmed: null,
        };
        save(
          launchKey(row.run, wave, row.pid),
          {
            pid: row.pid,
            openedAt: at,
            view,
            phaseOutcomes: new Map(),
            lastSettleAt: null,
            raisedAt: inheritedRaisedAt(row.dir, row.part, wave),
          },
          at,
        );
        changes.push({ kind: "run-changed", run: view });
        break;
      }
      case "gate-opened": {
        const wave = count(row.wave);
        const view: DispatchRunView = {
          run: row.run,
          part: row.part,
          initiative: row.initiative ?? null,
          wave,
          dir: row.dir,
          role: "gate",
          state: "open",
          phases: { total: 0, passed: 0, failed: 0 },
          lastRowAt: at,
          everySeconds: DEFAULT_EVERY_SECONDS,
          outcome: null,
          gate: null,
          ...inheritedDecisions(row.dir, row.part, wave),
          silenceConfirmed: null,
        };
        save(
          launchKey(row.run, wave, row.pid),
          {
            pid: row.pid,
            openedAt: at,
            view,
            phaseOutcomes: new Map(),
            lastSettleAt: null,
            raisedAt: inheritedRaisedAt(row.dir, row.part, wave),
          },
          at,
        );
        changes.push({ kind: "run-changed", run: view });
        break;
      }
      case "heartbeat": {
        for (const [id, sibling] of group(row.dir, row.part, count(row.wave))) {
          const { view } = sibling;
          if (
            view.role === "wave-run" &&
            (view.outcome === "failed" || view.outcome === "aborted") &&
            at > view.lastRowAt &&
            (view.heartbeatAfterFailure === undefined || at < view.heartbeatAfterFailure)
          ) {
            // A settled launch stays settled, even if another process takes over its heartbeat.
            next.set(id, withView(sibling, { heartbeatAfterFailure: at }));
            touched.add(id);
          }
        }
        const key = launchKey(row.run, count(row.wave), row.pid);
        const launch = next.get(key);
        if (launch === undefined || launch.view.state === "settled") break;
        const revived = launch.view.state === "silent";
        const updated = withView(launch, {
          state: "open",
          lastRowAt: newer(launch.view.lastRowAt, at),
          everySeconds: row.every_s > 0 ? row.every_s : DEFAULT_EVERY_SECONDS,
          silenceConfirmed: null,
        });
        save(key, updated, at);
        if (revived) changes.push({ kind: "run-changed", run: updated.view });
        break;
      }
      case "phase-settled": {
        const key = launchKey(row.run, count(row.wave), row.pid);
        const launch = next.get(key);
        if (launch === undefined || launch.view.role !== "wave-run") break;
        if (launch.view.state === "settled") break;
        const before = launch.phaseOutcomes.get(row.phase);
        let { passed, failed } = launch.view.phases;
        if (before !== row.passed) {
          if (before === true) passed -= 1;
          if (before === false) failed -= 1;
          if (row.passed) passed += 1;
          else failed += 1;
        }
        const baseline =
          launch.lastSettleAt ??
          (launch.view.phases.passed + launch.view.phases.failed === 0 ? launch.openedAt : null);
        if (baseline !== null) {
          const seconds = (parsed - Date.parse(baseline)) / 1000;
          if (seconds > 0) {
            durations.push({ part: row.part, phase: row.phase, seconds, settledAt: at });
          }
        }
        const updated: Launch = {
          ...withView(launch, {
            state: "open",
            phases: { total: launch.view.phases.total, passed, failed },
            lastRowAt: newer(launch.view.lastRowAt, at),
            silenceConfirmed: null,
          }),
          phaseOutcomes: new Map(launch.phaseOutcomes).set(row.phase, row.passed),
          lastSettleAt: at,
        };
        save(key, updated, at);
        changes.push({ kind: "run-changed", run: updated.view });
        break;
      }
      case "run-settled": {
        const key = launchKey(row.run, count(row.wave), row.pid);
        const launch = next.get(key);
        if (launch === undefined) break;
        const updated = withView(launch, {
          state: "settled",
          outcome: row.outcome,
          lastRowAt: newer(launch.view.lastRowAt, at),
          silenceConfirmed: null,
        });
        save(key, updated, at);
        changes.push({
          kind:
            row.outcome === "failed" || row.outcome === "aborted" ? "run-failed" : "run-changed",
          run: updated.view,
        });
        break;
      }
      case "gate-settled": {
        const wave = count(row.wave);
        const key = launchKey(row.run, wave, row.pid);
        const existing = next.get(key);
        // A reused gate result is settled without ever being opened.
        const launch: Launch = existing ?? {
          pid: row.pid,
          openedAt: at,
          phaseOutcomes: new Map(),
          lastSettleAt: null,
          raisedAt: inheritedRaisedAt(row.dir, row.part, wave),
          view: {
            run: row.run,
            part: row.part,
            initiative: row.initiative ?? null,
            wave,
            dir: row.dir,
            role: "gate",
            state: "open",
            phases: { total: 0, passed: 0, failed: 0 },
            lastRowAt: at,
            everySeconds: DEFAULT_EVERY_SECONDS,
            outcome: null,
            gate: null,
            ...inheritedDecisions(row.dir, row.part, wave),
            silenceConfirmed: null,
          },
        };
        const outcome = GATE_OUTCOMES.find((candidate) => candidate === row.outcome);
        const updated = withView(launch, {
          state: "settled",
          outcome: row.outcome,
          lastRowAt: newer(launch.view.lastRowAt, at),
          gate:
            outcome === undefined
              ? null
              : {
                  outcome,
                  revision: row.revision,
                  failed:
                    row.failed === undefined
                      ? []
                      : row.failed
                          .split(",")
                          .map((name) => name.trim())
                          .filter((name) => name !== ""),
                  reused: row.reused ?? false,
                },
          silenceConfirmed: null,
        });
        save(key, updated, at);
        changes.push({ kind: "gate-settled", run: updated.view });
        break;
      }
      case "decision-raised": {
        const members = group(row.dir, row.part, count(row.wave));
        if (members.length === 0) break;
        const opened = {
          id: row.id,
          kind: row.kind,
          personOnly: personOnlyOf(row.person_only),
          needsPerson: row.needs_person ?? false,
        };
        let newest: Launch | null = null;
        for (const [key, launch] of members) {
          const updated: Launch = {
            ...withView(launch, {
              openDecisions: [
                ...launch.view.openDecisions.filter((decision) => decision.id !== row.id),
                opened,
              ],
            }),
            raisedAt: new Map(launch.raisedAt).set(row.id, at),
          };
          save(key, updated, at);
          newest = newest === null ? updated : latest(newest, updated);
        }
        if (newest !== null) changes.push({ kind: "decision-opened", run: newest.view });
        break;
      }
      case "decision-resolved": {
        changes.push({
          kind: "decision-resolved",
          dir: row.dir,
          decisionId: row.id,
          choice: row.choice ?? null,
        });
        const members = group(row.dir, row.part, count(row.wave));
        if (members.length === 0) break;
        const resolved = {
          id: row.id,
          kind: row.kind,
          state: resolutionState(row.state),
          chosenBy: row.chosen_by,
          chosenVia: row.chosen_via ?? null,
          at,
        };
        let newest: Launch | null = null;
        for (const [key, launch] of members) {
          const updated: Launch = {
            ...withView(launch, {
              openDecisions: launch.view.openDecisions.filter((decision) => decision.id !== row.id),
              resolvedDecisions: [
                resolved,
                ...launch.view.resolvedDecisions.filter((decision) => decision.id !== row.id),
              ].slice(0, RESOLVED_KEPT),
            }),
            raisedAt: new Map([...launch.raisedAt].filter(([id]) => id !== row.id)),
          };
          save(key, updated, at);
          newest = newest === null ? updated : latest(newest, updated);
        }
        if (newest !== null) changes.push({ kind: "run-changed", run: newest.view });
        break;
      }
      case "part-merged": {
        const matching = [...next].filter(
          ([, launch]) =>
            launch.view.part === row.part &&
            (launch.view.initiative === null || launch.view.initiative === row.initiative),
        );
        const dirsMerged = new Set(matching.map(([, launch]) => launch.view.dir));
        for (const dir of dirsMerged) {
          const entry = matching
            .filter(([, launch]) => launch.view.dir === dir)
            .reduce<[string, Launch] | null>(
              (best, candidate) =>
                best === null || latest(best[1], candidate[1]) === candidate[1] ? candidate : best,
              null,
            );
          if (entry === null) continue;
          const updated = withView(entry[1], {
            state: "settled",
            outcome: "part-merged",
            lastRowAt: newer(entry[1].view.lastRowAt, at),
            silenceConfirmed: null,
          });
          save(entry[0], updated, at);
          changes.push({ kind: "run-changed", run: updated.view });
        }
        break;
      }
      case "decision-applied":
        break;
    }
  }

  return { launches: next, touched, dirs, durations, changes };
}

/** Nearest-rank 80th percentile. */
const percentile80 = (seconds: ReadonlyArray<number>) => {
  const sorted = seconds.toSorted((left, right) => left - right);
  return sorted[Math.ceil((sorted.length * 4) / 5) - 1]!;
};

const waveStatus = Schema.fromJsonString(
  Schema.Struct({
    parts: Schema.Array(
      Schema.Struct({
        part: Schema.String,
        wave: Schema.optionalKey(Schema.Number),
        pid: Schema.optionalKey(Schema.Number),
        alive: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  }),
);
const decodeWaveStatus = Schema.decodeUnknownOption(waveStatus);

const toCursor = (bookmark: RunFeedBookmark) => ({
  ino: bookmark.ino === null || !Number.isFinite(Number(bookmark.ino)) ? 0 : Number(bookmark.ino),
  offset: bookmark.offset,
  seq: bookmark.seq ?? -1,
});

// The store's cursor holds plain numbers, so a missing inode is kept as 0 and a missing seq as -1.
const fromCursor = (cursor: {
  readonly ino: number;
  readonly offset: number;
  readonly seq: number;
}): RunFeedBookmark => ({
  ino: cursor.ino === 0 ? null : String(cursor.ino),
  offset: cursor.offset,
  seq: cursor.seq < 0 ? null : cursor.seq,
});

const sameBookmark = (left: RunFeedBookmark | null, right: RunFeedBookmark | null) =>
  left === right ||
  (left !== null &&
    right !== null &&
    left.ino === right.ino &&
    left.offset === right.offset &&
    left.seq === right.seq);

export class DispatchFeedIngest extends Context.Service<
  DispatchFeedIngest,
  {
    /** Idempotent: reads the feed now, then on every directory change and every 15 s. */
    readonly start: Effect.Effect<void>;
    /** Reads and folds whatever is new, and checks every open process for silence. */
    readonly refresh: Effect.Effect<void>;
    /** The current run of each directory, most recently heard first. */
    readonly runs: Effect.Effect<ReadonlyArray<DispatchRunView>>;
    /** Undefined while recovery is unknown, null when the loaded feed shows no recovery. */
    readonly latestLaunchAfter: (
      dir: string,
      part: string,
      wave: number,
      after: string,
      until?: string,
    ) => Effect.Effect<
      { readonly kind: "launch" | "heartbeat"; readonly at: string } | null | undefined
    >;
    readonly changes: Stream.Stream<DispatchFeedChange>;
    readonly health: Effect.Effect<SourceHealth>;
  }
>()("t3/coordinator/DispatchFeedIngest") {}

const make = Effect.gen(function* () {
  const store = yield* CoordinatorStore;
  const runner = yield* ProcessRunner;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Scope.Scope;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* Config.all({
    explicit: Config.String("DP_RUN_FEED").pipe(Config.option),
    state: Config.String("XDG_STATE_HOME").pipe(Config.option),
  }).pipe(Effect.orDie);
  const feedPath = resolveRunFeedPath(
    {
      DP_RUN_FEED: Option.getOrUndefined(environment.explicit),
      XDG_STATE_HOME: Option.getOrUndefined(environment.state),
    },
    home,
  );
  const feedName = path.basename(feedPath);

  const permit = yield* Semaphore.make(1);
  const changes = yield* PubSub.unbounded<DispatchFeedChange>();
  const watcher = yield* makeDirectoryWatcher({
    debounce: WATCH_DEBOUNCE,
    accept: (_dir, fileName) => fileName === feedName || fileName === `${feedName}.1`,
  });

  let committed: Launches | null = null;
  let started = false;
  let health: SourceHealth = {
    source: "dispatch-feed",
    state: "silent",
    lastHeardAt: null,
    budgetSeconds: FEED_SOURCE_BUDGET_SECONDS,
  };

  const setHealth = (state: SourceHealth["state"], lastHeardAt: string | null, detail?: string) => {
    health = {
      source: "dispatch-feed",
      state,
      lastHeardAt: lastHeardAt ?? health.lastHeardAt,
      budgetSeconds: FEED_SOURCE_BUDGET_SECONDS,
      ...(detail === undefined ? {} : { detail: oneLine(detail, 200) }),
    };
  };

  const load = Effect.gen(function* () {
    const stored = yield* store.listDispatchRuns();
    return new Map(
      stored.map((entry): [string, Launch] => [
        launchKey(entry.view.run, entry.view.wave, entry.pid),
        {
          pid: entry.pid,
          openedAt: entry.openedAt,
          view: entry.view,
          phaseOutcomes: new Map(),
          lastSettleAt: null,
          raisedAt: new Map(),
        },
      ]),
    );
  });

  const nextExpectedFor = Effect.fnUntraced(function* (launch: Launch) {
    const { view } = launch;
    if (view.role !== "wave-run" || view.state !== "open") return null;
    if (view.phases.passed >= view.phases.total) return null;
    const baseline =
      launch.lastSettleAt ??
      (view.phases.passed + view.phases.failed === 0 ? launch.openedAt : null);
    if (baseline === null) return null;
    let samples = yield* store.listPhaseDurations({ part: view.part, limit: DURATION_WINDOW });
    if (samples.length < MIN_SAMPLES) {
      samples = yield* store.listPhaseDurations({ limit: DURATION_WINDOW });
    }
    if (samples.length < MIN_SAMPLES) return null;
    const dueMs = Date.parse(baseline) + percentile80(samples.map((s) => s.seconds)) * 1000;
    return {
      label: "next phase settles",
      dueAt: iso(dueMs),
      basis: "measured",
      samples: samples.length,
    } satisfies NextExpectedEvent;
  });

  const waitingFor = (
    launch: Launch,
    touchedAt: string,
    previous: { readonly kind: string; readonly label: string; readonly since: string } | null,
  ): WaitingOn | null => {
    const { view } = launch;
    const since = (kind: WaitingOn["kind"], label: string, fallback: string) =>
      previous !== null && previous.kind === kind && previous.label === label
        ? previous.since
        : fallback;
    const person = view.openDecisions.find(
      (decision) => decision.needsPerson || decision.personOnly !== null,
    );
    if (person !== undefined) {
      const label = oneLine(`decision: ${person.kind}`, LABEL_MAX);
      return {
        kind: "person",
        label,
        since: since("person", label, launch.raisedAt.get(person.id) ?? touchedAt),
      };
    }
    const open = view.openDecisions[0];
    if (open !== undefined) {
      const label = oneLine(`decision: ${open.kind}`, LABEL_MAX);
      return {
        kind: "dispatch-decision",
        label,
        since: since("dispatch-decision", label, launch.raisedAt.get(open.id) ?? touchedAt),
      };
    }
    const gating =
      (view.role === "gate" && view.state !== "settled") ||
      (view.role === "wave-run" && view.state === "settled" && view.outcome === "awaiting-gate");
    if (gating) {
      return {
        kind: "dispatch-gate",
        label: "gate",
        since: since(
          "dispatch-gate",
          "gate",
          view.role === "gate" ? launch.openedAt : view.lastRowAt,
        ),
      };
    }
    return null;
  };

  /** Rewrites the dispatch-derived facts of every overseen thread working in a touched directory. */
  const writeThreadFacts = Effect.fnUntraced(function* (
    dirs: ReadonlyMap<string, string>,
    launches: Launches,
  ) {
    if (dirs.size === 0) return;
    const links = (yield* store.listLinks()).filter(
      (link) => link.releasedAt === null && link.workdir !== null,
    );
    for (const [dir, touchedAt] of dirs) {
      const targets = links.filter((link) => link.workdir === dir);
      const current = currentLaunch(launches, dir);
      if (targets.length === 0 || current === null) continue;
      const { view } = current;
      const progressSource =
        view.role === "wave-run"
          ? current
          : launchesOf(launches, dir)
              .filter(
                (launch) =>
                  launch.view.role === "wave-run" &&
                  launch.view.part === view.part &&
                  launch.view.wave === view.wave,
              )
              .reduce<Launch | null>(
                (best, launch) => (best === null ? launch : latest(best, launch)),
                null,
              );
      const nextExpected = yield* nextExpectedFor(current);
      const stage = stageFromDispatch(view);

      for (const target of targets) {
        const stored = yield* store.getFacts(target.threadId);
        const previousOf = (factKey: string) => stored.find((fact) => fact.factKey === factKey);
        const put = (
          factKey: string,
          value: unknown,
          observedAt: string,
          budgetSeconds: number | null,
        ) =>
          store.putFact({
            threadId: target.threadId,
            factKey,
            value,
            source: "dispatch-feed",
            observedAt,
            budgetSeconds,
          });
        const budget = livenessBudget(view);

        yield* put("run", view.state === "silent" ? null : view, view.lastRowAt, budget);
        if (progressSource !== null) {
          const marks: ReadonlyArray<ProgressMark> =
            progressSource.view.phases.total > 0
              ? [
                  {
                    kind: "phases",
                    done: progressSource.view.phases.passed,
                    total: progressSource.view.phases.total,
                  },
                ]
              : [];
          yield* put(
            "progress",
            progressSource.view.state === "silent" ? null : marks,
            progressSource.view.lastRowAt,
            livenessBudget(progressSource.view),
          );
        }
        if (stage !== null) yield* put("stage", stage, view.lastRowAt, budget);

        // A fact another source wrote stays: only a value this feed wrote is cleared by it.
        const writeOwnOrValue = (factKey: string, value: object | null) => {
          const previous = previousOf(factKey);
          if (value === null && previous !== undefined && previous.source !== "dispatch-feed") {
            return Effect.void;
          }
          return put(factKey, value, view.lastRowAt, budget);
        };
        const previousWait = previousOf("waitingOn");
        const previousWaitValue =
          previousWait?.source === "dispatch-feed" && previousWait.value !== null
            ? (previousWait.value as WaitingOn)
            : null;
        yield* writeOwnOrValue("waitingOn", waitingFor(current, touchedAt, previousWaitValue));
        yield* writeOwnOrValue("nextExpected", nextExpected);
      }
    }
  });

  const confirm = Effect.fn("DispatchFeedIngest.confirmSilence")(function* (launch: Launch) {
    const { view } = launch;
    const result = yield* runner
      .run({
        command: "dp",
        args: ["wave", "status", String(view.wave), "--part", view.part, "--json"],
        cwd: view.dir,
        timeout: DP_TIMEOUT,
        maxOutputBytes: 1024 * 1024,
      })
      .pipe(Effect.result);
    if (result._tag === "Failure") return "unknown" as Confirmation;
    if (result.success.timedOut || result.success.code !== 0) return "unknown" as Confirmation;
    const decoded = decodeWaveStatus(result.success.stdout);
    if (Option.isNone(decoded)) return "unknown" as Confirmation;
    const entry = decoded.value.parts.find(
      (candidate) =>
        candidate.part === view.part &&
        (candidate.wave === undefined || candidate.wave === view.wave),
    );
    if (entry === undefined || entry.alive === undefined) return "unknown" as Confirmation;
    if (entry.pid !== undefined && entry.pid !== launch.pid) return "gone" as Confirmation;
    return (entry.alive ? "alive" : "gone") as Confirmation;
  });

  const readBookmark = store
    .getCursor("run-feed")
    .pipe(Effect.map((cursor) => Option.getOrNull(Option.map(cursor, fromCursor))));

  const ingestRows = Effect.fnUntraced(function* (nowMs: number) {
    committed ??= yield* load;
    const bookmark = yield* readBookmark;
    const read = yield* readRunFeedSince(feedPath, bookmark).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
    );
    const unchanged = read.rows.length === 0 && sameBookmark(read.bookmark, bookmark);
    if (!unchanged) {
      const folded = foldRows(committed, read.rows);
      yield* store.inTransaction(
        Effect.gen(function* () {
          for (const key of folded.touched) {
            const launch = folded.launches.get(key)!;
            yield* store.putDispatchRun({
              pid: launch.pid,
              openedAt: launch.openedAt,
              view: launch.view,
            });
          }
          for (const duration of folded.durations) yield* store.appendPhaseDuration(duration);
          yield* writeThreadFacts(folded.dirs, folded.launches);
          if (read.bookmark !== null) {
            yield* store.putCursor("run-feed", toCursor(read.bookmark), iso(nowMs));
          }
        }),
      );
      committed = folded.launches;
      for (const change of folded.changes) yield* PubSub.publish(changes, change);
    }
    if (read.gap === null) setHealth("live", iso(nowMs));
    else {
      const lost = read.gap.rows === null ? "some rows" : `${read.gap.rows} rows`;
      setHealth("silent", iso(nowMs), `${lost} of the run feed were lost (${read.gap.reason})`);
    }
  });

  const checkSilence = Effect.fnUntraced(function* (nowMs: number) {
    const launches = committed;
    if (launches === null) return;
    const silent = [...launches].filter(
      ([, launch]) =>
        launch.view.state === "open" &&
        nowMs - Date.parse(launch.view.lastRowAt) >
          launch.view.everySeconds * SILENCE_FACTOR * 1000,
    );
    if (silent.length === 0) return;
    const confirmed = yield* Effect.forEach(
      silent,
      ([key, launch]) =>
        confirm(launch).pipe(
          Effect.map((silenceConfirmed): [string, Launch] => [
            key,
            { ...launch, view: { ...launch.view, state: "silent", silenceConfirmed } },
          ]),
        ),
      { concurrency: 4 },
    );
    const next = new Map(launches);
    const dirs = new Map<string, string>();
    for (const [key, launch] of confirmed) {
      next.set(key, launch);
      dirs.set(launch.view.dir, iso(nowMs));
    }
    yield* store.inTransaction(
      Effect.gen(function* () {
        for (const [, launch] of confirmed) {
          yield* store.putDispatchRun({
            pid: launch.pid,
            openedAt: launch.openedAt,
            view: launch.view,
          });
        }
        yield* writeThreadFacts(dirs, next);
      }),
    );
    committed = next;
    for (const [, launch] of confirmed) {
      yield* PubSub.publish(changes, { kind: "run-silent", run: launch.view } as const);
    }
  });

  const failure = (error: CoordinatorStoreError) =>
    Effect.sync(() =>
      setHealth("failed", null, `Could not store the dispatch feed: ${error.message}`),
    );

  const refresh = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    yield* ingestRows(nowMs).pipe(Effect.catch(failure));
    yield* checkSilence(nowMs).pipe(Effect.catch(failure));
  }).pipe(permit.withPermits(1), Effect.withSpan("DispatchFeedIngest.refresh"));

  const guarded = refresh.pipe(
    Effect.catchDefect((cause) => Effect.logWarning("dispatch feed refresh failed", { cause })),
  );

  const loop = Effect.gen(function* () {
    yield* guarded;
    yield* watcher.watchWhenPresent(path.dirname(feedPath));
    yield* Stream.merge(Stream.tick(TICK), watcher.changes).pipe(Stream.runForEach(() => guarded));
  });

  return DispatchFeedIngest.of({
    start: Effect.suspend(() => {
      if (started) return Effect.void;
      started = true;
      return loop.pipe(Effect.forkIn(scope), Effect.asVoid);
    }),
    refresh,
    runs: Effect.sync(() => {
      const launches = committed ?? new Map<string, Launch>();
      const dirs = new Set([...launches.values()].map((launch) => launch.view.dir));
      return [...dirs]
        .map((dir) => currentLaunch(launches, dir)!.view)
        .toSorted((left, right) => (left.lastRowAt < right.lastRowAt ? 1 : -1));
    }),
    latestLaunchAfter: Effect.fn("DispatchFeedIngest.latestLaunchAfter")(
      (dir, part, wave, after, until?: string) =>
        Effect.sync(() => {
          let found: { kind: "launch" | "heartbeat"; at: string } | null = null;
          if (committed === null || health.state === "failed") return undefined;
          for (const { view, openedAt } of launchesOf(committed, dir)) {
            if (view.role !== "wave-run" || view.part !== part || view.wave !== wave) continue;
            for (const [kind, at] of [
              ["launch", openedAt],
              ["heartbeat", view.heartbeatAfterFailure],
            ] as const) {
              if (
                at !== undefined &&
                at > after &&
                (until === undefined || at <= until) &&
                (found === null || at > found.at)
              )
                found = { kind, at };
            }
          }
          return found;
        }),
    ),
    changes: Stream.fromPubSub(changes),
    health: Effect.sync(() => health),
  });
});

export const layer = Layer.effect(DispatchFeedIngest, make);
