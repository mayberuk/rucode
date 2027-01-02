import { IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { CoordinatorStore } from "../persistence/CoordinatorStore.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { homeRelativeFolder } from "../usage/ledger/ledgerAttribution.ts";
import { type LooseSpan, UsageLedgerStore } from "../usage/ledger/UsageLedgerStore.ts";
import { childTreeFolders, childTreeSlug } from "../usage/usageInitiativeAttribution.ts";
import { LaunchRecord } from "./launchRecord.ts";

export const USUAL_COST_FACT_KEY = "costForecast";

/** With fewer similar jobs, the 10th and 90th percentiles are only the cheapest and dearest one. */
const USUAL_COST_MIN_JOBS = 10;

/** Similar limits run from half of this one to double it. */
const SIMILAR_LIMIT_FACTOR = 2;

const Forecast = Schema.Struct({
  limitUsd: Schema.Finite,
  jobs: Schema.Int,
  /** Null when there are too few of them. */
  usual: Schema.NullOr(
    Schema.Struct({ medianUsd: Schema.Finite, lowUsd: Schema.Finite, highUsd: Schema.Finite }),
  ),
  /** Similar jobs left out because their spend has no full price. */
  unpricedJobs: Schema.Int,
  /** Counted jobs without a worktree of their own, so without their shell helpers. */
  sharedJobs: Schema.Int,
  /** Similar jobs not finished yet, and how many of them already spent over their first limit. */
  openJobs: Schema.Int,
  openOverLimitJobs: Schema.Int,
});
type Forecast = typeof Forecast.Type;

const decodeForecast = Schema.decodeUnknownOption(Forecast);
const decodeLaunch = Schema.decodeUnknownOption(LaunchRecord);

const parentOf = (folder: string) =>
  folder.slice(0, Math.max(0, folder.lastIndexOf("/"), folder.lastIndexOf("\\")));

type Jobs = ReadonlyArray<
  Effect.Success<ReturnType<CoordinatorStore["Service"]["listJobs"]>>[number] & {
    /** Only what was spent from here on counts. */
    readonly since?: number;
  }
>;

type Span = readonly [number, number];

/** What of `mine` no span of `others` touches. */
function without(mine: ReadonlyArray<Span>, others: ReadonlyArray<Span>): ReadonlyArray<Span> {
  // Sorted and joined first, so one record is never counted by two spans.
  const joined: Array<[number, number]> = [];
  for (const [from, to] of mine.toSorted(([a], [b]) => a - b)) {
    const last = joined.at(-1);
    if (last !== undefined && from <= last[1]) last[1] = Math.max(last[1], to);
    else joined.push([from, to]);
  }
  return others.reduce<ReadonlyArray<Span>>(
    (kept, [start, end]) =>
      kept.flatMap(([from, to]): ReadonlyArray<Span> => {
        if (end < from || start > to) return [[from, to]];
        return [
          ...(start > from ? [[from, start - 1] as const] : []),
          ...(end < to ? [[end + 1, to] as const] : []),
        ];
      }),
    joined,
  );
}

const ancestorOf = <T>(folder: string, known: ReadonlyMap<string, T>) => {
  // Parent by parent, never by text prefix: `job-2` is not inside `job`.
  for (let at = folder; at !== ""; at = parentOf(at)) {
    const found = known.get(at);
    if (found !== undefined) return found;
  }
  return undefined;
};

/**
 * The records with no chat that belong to each job, keyed by its index: those from its own
 * worktree and its copies, and those from where its chats' dispatch runs ran while they ran.
 */
const looseSpans = Effect.fnUntraced(function* (jobs: Jobs) {
  const store = yield* CoordinatorStore;
  const ledger = yield* UsageLedgerStore;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;

  const worktrees = new Map<string, { folder: string; jobs: Array<number> }>();
  const worktreeTrees = new Map<string, string>();
  jobs.forEach(({ worktreePath }, job) => {
    if (worktreePath === null) return;
    const folder = homeRelativeFolder(worktreePath, home);
    const held = worktrees.get(folder);
    if (held !== undefined) held.jobs.push(job);
    else worktrees.set(folder, { folder, jobs: [job] });
    for (const tree of childTreeFolders(path, worktreePath)) worktreeTrees.set(tree, folder);
  });

  const chats = new Set(jobs.flatMap((job) => job.threadIds));
  const runs = yield* store.listDrivenRuns;
  const wantedDirs = new Set(runs.flatMap((run) => (chats.has(run.threadId) ? [run.dir] : [])));
  const runDirs = new Map<string, string>();
  const runTrees = new Map<string, string>();
  for (const dir of wantedDirs) {
    const folder = homeRelativeFolder(dir, home);
    runDirs.set(folder, folder);
    for (const tree of childTreeFolders(path, dir)) runTrees.set(tree, folder);
  }
  if (worktrees.size === 0 && runDirs.size === 0) return [];

  const earliest = Math.min(...jobs.map((job) => job.startedAt));
  return (yield* ledger.looseFolders(earliest)).flatMap((folder): ReadonlyArray<LooseSpan> => {
    const within = ancestorOf(folder, worktrees);
    const owned = within ?? worktrees.get(childTreeSlug(worktreeTrees, folder) ?? "");
    if (owned !== undefined) {
      const recorded = runs.filter((run) => homeRelativeFolder(run.dir, home) === owned.folder);
      return jobs.flatMap((job, index) => {
        const own = new Set<string>(job.threadIds);
        const from = Math.max(job.startedAt, job.since ?? 0);
        const mine: Array<Span> = [];
        const others: Array<Span> = [];
        for (const run of recorded) {
          const span = [Date.parse(run.openedAt), Date.parse(run.lastRowAt)] as const;
          if (!own.has(run.threadId)) others.push(span);
          else if (span[1] >= from) mine.push([Math.max(span[0], from), span[1]]);
        }
        const holds = owned.jobs.includes(index);
        const held = holds
          ? without([[from, Number.MAX_SAFE_INTEGER]], [...job.worktreeTaken, ...others])
          : [];
        // The job's own run is exact, whoever holds the folder while it runs.
        return without([...held, ...without(mine, others)], []).map(([since, until]) => ({
          key: String(index),
          folder,
          since,
          until,
          dispatchOnly: !holds && within !== undefined,
        }));
      });
    }
    const tree = childTreeSlug(runTrees, folder);
    const dir = tree ?? ancestorOf(folder, runDirs);
    if (dir === undefined) return [];
    const here = runs.filter((run) => homeRelativeFolder(run.dir, home) === dir);
    return jobs.flatMap((job, index) => {
      const own = new Set<string>(job.threadIds);
      const from = Math.max(job.startedAt, job.since ?? 0);
      const mine: Array<Span> = [];
      const others: Array<Span> = [];
      for (const run of here) {
        const span = [Date.parse(run.openedAt), Date.parse(run.lastRowAt)] as const;
        if (!own.has(run.threadId)) others.push(span);
        else if (span[1] >= from) mine.push([Math.max(span[0], from), span[1]]);
      }
      return without(mine, others).map(([since, until]) => ({
        key: String(index),
        folder,
        since,
        until,
        // A run's own folder also holds other sessions; its copies hold only the run's.
        dispatchOnly: tree === undefined,
      }));
    });
  });
});

/**
 * What each job cost so far by the usage ledger: its chats, and the records with no chat that are
 * exactly its own. `ownUsd` is the part the job's own chat spent.
 */
export const ledgerCosts = Effect.fn("coordinator.ledgerCosts")(function* (jobs: Jobs) {
  const ledger = yield* UsageLedgerStore;
  const totals = jobs.map(() => ({ usd: 0, unpriced: 0, ownUsd: 0 }));
  const add = (job: number, cost: { readonly usd: number; readonly unpriced: number }) => {
    totals[job]!.usd += cost.usd;
    totals[job]!.unpriced += cost.unpriced;
  };

  // A helper that is a job of its own still counts toward the job above it.
  const chats = jobs.flatMap(({ threadIds, since = 0 }, job) =>
    threadIds.map((threadId) => ({ key: String(job), threadId, since })),
  );
  for (const cost of yield* ledger.threadCosts(chats)) {
    const job = Number(cost.key);
    add(job, cost);
    if (cost.threadId === jobs[job]!.jobThreadId) totals[job]!.ownUsd += cost.usd;
  }

  const spans = yield* looseSpans(jobs);
  if (spans.length > 0) {
    for (const cost of yield* ledger.looseCosts(spans)) add(Number(cost.key), cost);
  }

  return totals;
});

/** What dispatch spent from `since` on: inside jobs' totals, and in none of them. */
export const dispatchSpend = Effect.fn("coordinator.dispatchSpend")(function* (since: number) {
  const store = yield* CoordinatorStore;
  const ledger = yield* UsageLedgerStore;
  const folders = yield* ledger.looseFolders(since);
  if (folders.length === 0) return { inJobs: 0, notAssigned: 0 };
  const dispatchUsd = (spans: ReadonlyArray<LooseSpan>) =>
    ledger
      .looseCosts(spans)
      .pipe(Effect.map((costs) => costs.reduce((sum, cost) => sum + cost.dispatchUsd, 0)));
  const all = yield* dispatchUsd(
    folders.map((folder) => ({ key: "", folder, since, dispatchOnly: true })),
  );
  const jobs = yield* store.listJobs();
  const spans = yield* looseSpans(jobs.map((job) => ({ ...job, since })));
  // A job and one inside it can both hold a record, which still counts once.
  const inJobs = yield* dispatchUsd(
    [...Map.groupBy(spans, (span) => span.folder)].flatMap(([folder, held]) =>
      without(
        held.map((span) => [span.since, span.until ?? Number.MAX_SAFE_INTEGER] as const),
        [],
      ).map(([from, until]) => ({
        key: "",
        folder,
        since: from,
        until,
        dispatchOnly: held[0]!.dispatchOnly === true,
      })),
    ),
  );
  return { inJobs, notAssigned: Math.max(0, all - inJobs) };
});

/** Every job with a limit whose records the ledger still holds, and what it cost. */
export const jobCosts = Effect.gen(function* () {
  const store = yield* CoordinatorStore;
  const settings = yield* Effect.serviceOption(ServerSettingsService);
  const days = Option.isSome(settings)
    ? (yield* settings.value.getSettings).usageHistoryRetentionDays
    : "unlimited";
  // The ledger deletes older records, so an older job would read low or as having no price.
  const oldest =
    days === "unlimited" ? -Infinity : (yield* DateTime.now).epochMilliseconds - days * 86_400_000;
  const jobs = (yield* store.listJobs()).filter((job) => job.startedAt >= oldest);
  const totals = yield* ledgerCosts(jobs);
  return jobs.map(({ jobThreadId, finished, limitUsd, worktreePath }, index) => {
    const { usd, unpriced } = totals[index]!;
    return {
      jobThreadId,
      finished,
      limitUsd,
      overLimit: usd > limitUsd,
      spentUsd: unpriced === 0 && usd > 0 ? usd : null,
      ownWorktree: worktreePath !== null,
    };
  });
});

// Linear interpolation between the two nearest values.
const percentile = (sorted: ReadonlyArray<number>, share: number) => {
  const at = share * (sorted.length - 1);
  const below = Math.floor(at);
  const low = sorted[below]!;
  return low + (at - below) * ((sorted[below + 1] ?? low) - low);
};

function usualCost(
  history: Effect.Success<typeof jobCosts>,
  threadId: ThreadId,
  limitUsd: number,
): Forecast {
  const similar = history.filter(
    (job) =>
      job.jobThreadId !== threadId &&
      job.limitUsd * SIMILAR_LIMIT_FACTOR >= limitUsd &&
      job.limitUsd <= limitUsd * SIMILAR_LIMIT_FACTOR,
  );
  const finished = similar.filter((job) => job.finished);
  const open = similar.filter((job) => !job.finished);
  const priced = finished.flatMap(({ spentUsd, ownWorktree }) =>
    spentUsd === null ? [] : [{ spentUsd, ownWorktree }],
  );
  const spends = priced.map((job) => job.spentUsd).sort((a, b) => a - b);
  return {
    limitUsd,
    jobs: spends.length,
    usual:
      spends.length < USUAL_COST_MIN_JOBS
        ? null
        : {
            medianUsd: percentile(spends, 0.5),
            lowUsd: percentile(spends, 0.1),
            highUsd: percentile(spends, 0.9),
          },
    unpricedJobs: finished.length - priced.length,
    sharedJobs: priced.filter((job) => !job.ownWorktree).length,
    openJobs: open.length,
    openOverLimitJobs: open.filter((job) => job.overLimit).length,
  };
}

const spent = (usd: number) => `$${usd >= 1 ? Math.round(usd) : Number(usd.toFixed(2))}`;
const limit = (usd: number) => `$${Number(usd.toFixed(2))}`;

function usualCostLine(forecast: Forecast): string {
  const { limitUsd, jobs, usual, unpricedJobs, sharedJobs, openJobs, openOverLimitJobs } = forecast;
  const over =
    openOverLimitJobs === 0
      ? ""
      : openJobs === 1
        ? ", already over the limit it started with"
        : `, ${openOverLimitJobs} of them already over the limit they started with`;
  const stillOpen =
    openJobs === 0
      ? ""
      : ` ${openJobs} more ${openJobs === 1 ? "is" : "are"} still open and not counted${over}.`;
  const leftOut =
    unpricedJobs === 0
      ? ""
      : ` ${unpricedJobs} more ${unpricedJobs === 1 ? "is" : "are"} left out: no full price on record.`;
  if (usual === null)
    return `Too few finished jobs with a similar limit to say what they usually cost (${jobs} of the ${USUAL_COST_MIN_JOBS} needed).${leftOut}${stillOpen}`;
  const shared =
    sharedJobs === 0
      ? ""
      : ` ${sharedJobs} had no worktree of their own, so their shell helpers are not counted.`;
  return `Finished jobs with a similar limit (${limit(limitUsd / SIMILAR_LIMIT_FACTOR)} to ${limit(limitUsd * SIMILAR_LIMIT_FACTOR)}) usually cost ${spent(usual.medianUsd)}; 8 in 10 cost ${spent(usual.lowUsd)} to ${spent(usual.highUsd)}, helpers included (${jobs} jobs).${shared}${leftOut}${stillOpen}`;
}

/** Undefined when nothing was saved and the job has already spent: that is no forecast at start. */
const forecastAndSave = Effect.fnUntraced(function* (threadId: ThreadId, asked: number) {
  const store = yield* CoordinatorStore;
  const ledger = yield* UsageLedgerStore;
  const facts = yield* store.getFacts(threadId);
  const valueOf = (factKey: string) => facts.find((fact) => fact.factKey === factKey)?.value;
  // A repeated launch call shows what the first one showed.
  const saved = Option.getOrUndefined(decodeForecast(valueOf(USUAL_COST_FACT_KEY)));
  if (saved !== undefined) return saved;
  if ((yield* ledger.threadCosts([{ key: "", threadId, since: 0 }])).length > 0) return undefined;
  // A repeated call may ask for another limit than the job started with.
  const limitUsd = Option.match(decodeLaunch(valueOf("launch")), {
    onNone: () => asked,
    onSome: (launch) => launch.budgetUsd ?? asked,
  });
  const forecast = usualCost(yield* jobCosts, threadId, limitUsd);
  yield* store.putFact({
    threadId,
    factKey: USUAL_COST_FACT_KEY,
    value: forecast,
    source: "usage-pricing",
    observedAt: IsoDateTime.make(DateTime.formatIso(yield* DateTime.now)),
    budgetSeconds: null,
  });
  return forecast;
});

/**
 * The line a launch answers with, saved with the new job. Never fails: a history that cannot be
 * read only leaves the line out.
 */
export const usualCostAtStart = Effect.fn("coordinator.usualCostAtStart")(function* (
  threadId: ThreadId,
  limitUsd: number | undefined,
) {
  if (limitUsd === undefined || limitUsd <= 0) return undefined;
  const store = yield* Effect.serviceOption(CoordinatorStore);
  const ledger = yield* Effect.serviceOption(UsageLedgerStore);
  if (Option.isNone(store) || Option.isNone(ledger)) return undefined;
  return yield* forecastAndSave(threadId, limitUsd).pipe(
    Effect.provideService(CoordinatorStore, store.value),
    Effect.provideService(UsageLedgerStore, ledger.value),
    Effect.provide(Path.layer),
    Effect.map((forecast) => (forecast === undefined ? undefined : usualCostLine(forecast))),
    Effect.timeout("2 seconds"),
    Effect.catchCause((cause) =>
      Effect.logWarning("Reading what similar jobs spent failed", { threadId, cause }).pipe(
        Effect.as(undefined),
      ),
    ),
  );
});
