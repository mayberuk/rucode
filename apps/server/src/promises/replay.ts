import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { KeptReading, LoginReading, PieceWaits } from "@t3tools/contracts/promises";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import {
  readInitiativeState,
  type DispatchInitiativeState,
} from "../pluginCards/dispatch/initiativeState.ts";
import { isInitiativeSlug } from "../pluginCards/live/dispatchLiveSummary.ts";
import * as ProcessRunner from "../processRunner.ts";
import { judge, nextListMessage, type Quiet } from "./judge.ts";
import { keepReading } from "./keepReading.ts";
import { repositoryName } from "./marks.ts";
import { feedByPiece, pieceFacts, type PieceRepository } from "./pieceFacts.ts";
import {
  UnreadableSource,
  ledgerRows,
  type BranchFacts,
  type BranchTip,
  type FeedRow,
  type LedgerRows,
  type SyncedRequest,
} from "./readers.ts";

type State = Pick<DispatchInitiativeState, "initiative" | "parts" | "stages"> & {
  readonly ledger: LedgerRows;
};

interface Revision extends BranchTip {
  readonly repository: string;
  readonly part: string;
  readonly mergedAt?: string;
}

export interface ReplayStep {
  readonly at: string;
  readonly states?: ReadonlyArray<State>;
  readonly rows?: ReadonlyArray<FeedRow>;
  readonly requests?: ReadonlyArray<SyncedRequest>;
  readonly commits?: ReadonlyArray<Revision>;
  readonly waits?: ReadonlyArray<PieceWaits>;
}

interface ReplayRange {
  readonly from: number;
  readonly to: number;
  readonly repositories: ReadonlyArray<string>;
  readonly observe?: (reading: LoginReading) => void;
}

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const environmentId = EnvironmentId.make("replay");

function repositoryOf(state: State, repo: string) {
  const names = state.initiative.repos;
  return repositoryName(repo || (names.length === 1 ? names[0]! : ""));
}

/** Each state is dispatch's answer for the ledger prefix through that step. Other sources are additions. */
export function replay(steps: ReadonlyArray<ReplayStep>, range: ReplayRange) {
  const changes: Array<{ time: number; apply: () => void }> = [];
  const states = new Map<string, State>();
  const ledgers = new Map<string, LedgerRows>();
  const rows: FeedRow[] = [];
  const requests = new Map<string, SyncedRequest>();
  const waits = new Map<string, PieceWaits>();
  const branches = new Map(
    range.repositories.map((name) => [
      repositoryName(name),
      {
        tips: new Map<string, BranchTip[]>(),
        held: new Map<string, { commit: string; at: string; direct: boolean }>(),
      } satisfies BranchFacts,
    ]),
  );
  const told = new Map<string, number[]>();
  const messages: Array<{ at: string; text: string; items: ReadonlyArray<Quiet> }> = [];
  let kept: KeptReading = {
    reading: null,
    receivedAt: null,
    linkedSince: iso(range.from),
    failedSince: {},
    requests: {},
  };
  let last: number | null = null;
  let index = 0;
  let nextMinute = range.from;
  let feed = feedByPiece([], ledgers, kept.linkedSince);
  let feedChanged = false;
  for (const step of steps) {
    const earliest = Date.parse(step.at);
    const schedule = (at: string, apply: () => void) => {
      const time = Math.max(earliest, Date.parse(at));
      if (time <= range.to) changes.push({ time, apply });
    };
    for (const state of step.states ?? []) {
      schedule(state.ledger.lastAt ?? step.at, () => {
        states.set(state.initiative.slug, state);
        ledgers.set(state.initiative.slug, state.ledger);
        feedChanged = true;
      });
    }
    for (const row of step.rows ?? []) {
      schedule(row.at, () => {
        rows.push(row);
        feedChanged = true;
      });
    }
    for (const request of step.requests ?? [])
      schedule(request.syncedAt, () => requests.set(request.url, request));
    for (const wait of step.waits ?? [])
      schedule(wait.firstSetAt, () =>
        waits.set(JSON.stringify([wait.initiative, wait.part]), wait),
      );
    for (const { repository, part, at, commit, mergedAt } of step.commits ?? []) {
      const branch = branches.get(repositoryName(repository));
      if (!branch) continue;
      schedule(at, () => branch.tips.set(part, [{ at, commit }]));
      if (mergedAt)
        schedule(mergedAt, () => branch.held.set(commit, { at: mergedAt, commit, direct: false }));
    }
  }
  changes.sort((a, b) => a.time - b.time);
  for (let now = range.from; now <= range.to;) {
    const at = iso(now);
    if (now === nextMinute) nextMinute += 60_000;
    const visible = (time: string) => Date.parse(time) <= now;
    while (index < changes.length && changes[index]!.time <= now) changes[index++]!.apply();
    if (feedChanged) {
      feed = feedByPiece(rows, ledgers, at);
      feedChanged = false;
    }
    const synced = [...requests.values()]
      .filter((r) => visible(r.syncedAt) && visible(r.linkedAt))
      .map((r) => ({
        ...r,
        pushedAt: r.pushedAt && visible(r.pushedAt) ? r.pushedAt : null,
        mergedAt: r.mergedAt && visible(r.mergedAt) ? r.mergedAt : null,
      }));
    const initiatives = [...states.values()].map((state) => {
      const {
        initiative: { slug, title },
        ledger,
      } = state;
      const repositories = new Map<string, PieceRepository>();
      for (const { id, repo } of state.parts) {
        const name = repositoryOf(state, repo);
        const facts = branches.get(name);
        repositories.set(id, { name: name || null, found: !!facts, branches: facts ?? null });
      }
      const lastEventAt = ledger.lastAt ?? at;
      return {
        slug,
        title,
        lastEventAt,
        closed: ledger.closed !== null,
        paused: "no" as const,
        pieces: pieceFacts({
          now: at,
          state,
          ledger,
          ledgerModifiedAt: lastEventAt,
          feed: feed.get(slug) ?? new Map(),
          requests: synced,
          repositories,
        }),
      };
    });
    const reading: LoginReading = {
      environmentId,
      label: "Replay",
      readAt: at,
      version: "replay",
      failed: [],
      initiatives,
      closedEarlier: [],
      chats: [],
      calls: [],
      ready: [],
      readyLostBefore: null,
      leftOut: { chats: 0, calls: 0, ready: 0 },
      waits: [...waits.values()]
        .filter((w) => visible(w.firstSetAt))
        .map((w) => ({
          ...w,
          waits: w.waits
            .filter((item) => visible(item.setAt))
            .map(({ endedAt, ...item }) =>
              endedAt && visible(endedAt) ? { ...item, endedAt } : item,
            ),
        })),
    };
    kept = keepReading(kept, { environmentId, reading }, now);
    range.observe?.(kept.reading!);
    const login = {
      environmentId,
      label: reading.label,
      linked: true,
      readable: true,
      tooOld: false,
      kept,
    };
    const { upcoming } = judge({ logins: [login], told, entries: [] }, now);
    const next = nextListMessage(upcoming, last, now);
    if ("at" in next) {
      now = Math.min(nextMinute, next.at ?? Infinity);
    } else {
      messages.push({ at, ...next });
      last = now;
      for (const { key } of next.items) told.set(key, [...(told.get(key) ?? []), now]);
      now = nextMinute;
    }
  }
  return messages;
}

const git = Effect.fn("Replay.git")(function* (cwd: string, args: string[]) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const result = yield* runner.run({
    command: "git",
    cwd,
    args,
    env: { GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" },
  });
  if (result.code !== 0)
    return yield* new UnreadableSource({ what: cwd, problem: "git " + args[0] + " failed" });
  return result.stdout.trimEnd().split("\n").filter(Boolean);
});

const dispatch = Effect.fn("Replay.dispatch")(function* (slug: string, text: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "promise-replay-" });
  const cwd = path.join(root, slug);
  yield* git(root, ["init", "-q", cwd]);
  yield* fs.writeFileString(path.join(cwd, "ledger.jsonl"), text);
  const state = yield* readInitiativeState(slug).pipe(
    Effect.provideService(ProcessRunner.ProcessRunner, {
      run: (input) => runner.run({ ...input, cwd, env: { DISPATCH_INITIATIVES_ROOT: root } }),
    }),
  );
  const ledger = ledgerRows(text);
  if (!state || state.stagesUnreadable || !ledger)
    return yield* new UnreadableSource({ what: slug, problem: "no usable dispatch state" });
  return { initiative: state.initiative, parts: state.parts, stages: state.stages ?? null, ledger };
}, Effect.scoped);

const decodeRow = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ at: Schema.String })),
);
const ledgerSteps = Effect.fn("Replay.ledgerSteps")(function* (
  folder: string,
  slug: string,
  to: number,
  onGap: (at: string) => void,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const steps: ReplayStep[] = [];
  if ((yield* fs.stat(path.join(folder, slug))).type !== "Directory") return steps;
  const file = path.join(folder, slug, "ledger.jsonl");
  if (!(yield* fs.exists(file))) return steps;
  const rows = [];
  for (const line of (yield* fs.readFileString(file)).split("\n")) {
    if (!line.trim()) continue;
    const { at } = yield* decodeRow(line);
    const time = Date.parse(at);
    if (!Number.isFinite(time))
      return yield* new UnreadableSource({ what: slug, problem: "invalid row time" });
    rows.push({ time, line });
  }
  if (!rows.length) return yield* new UnreadableSource({ what: slug, problem: "empty ledger" });
  const times = new Set(rows.map(({ time }) => time));
  let failed = false;
  for (const time of [...times].toSorted((a, b) => a - b)) {
    if (time > to) break;
    const text = rows
      .filter((r) => r.time <= time)
      .map((r) => r.line + "\n")
      .join("");
    const result = yield* dispatch(slug, text).pipe(Effect.result);
    if (result._tag === "Failure") {
      if (!failed) onGap(iso(time));
      failed = true;
    } else {
      failed = false;
      steps.push({ at: iso(time), states: [result.success] });
    }
  }
  return steps;
});

const optional = Schema.optional(Schema.NullOr(Schema.String));
const decodeFeed = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ts: Schema.String,
      event: Schema.String,
      initiative: optional,
      part: optional,
      run: optional,
      dir: optional,
      record: optional,
      revision: optional,
      outcome: optional,
      wave: Schema.optional(Schema.NullOr(Schema.Number)),
      ledger: Schema.optional(Schema.Boolean),
      reused: Schema.optional(Schema.Boolean),
    }),
  ),
);

const feedSteps = Effect.fn("Replay.feedSteps")(function* (file: string, to: number) {
  const fs = yield* FileSystem.FileSystem;
  const steps: ReplayStep[] = [];
  for (const line of (yield* fs.readFileString(file)).split("\n")) {
    if (!line.trim()) continue;
    const row = yield* decodeFeed(line);
    const { ts: at, event, outcome, record, revision, wave } = row;
    if (Date.parse(at) > to) continue;
    const passedGate =
      event === "gate-settled" &&
      outcome === "passed" &&
      !row.reused &&
      row.ledger !== false &&
      record &&
      revision &&
      wave
        ? { record, commit: revision, wave }
        : null;
    steps.push({
      at,
      rows: [
        {
          at,
          event,
          what: event.replaceAll("-", " "),
          passedGate,
          initiative: row.initiative ?? null,
          part: row.part ?? null,
          run: row.run ?? null,
          folder: row.dir?.split(/[\\/]/u).findLast(Boolean) ?? null,
        },
      ],
    });
  }
  return steps;
});

const revisions = Effect.fn("Replay.revisions")(function* (
  repository: string,
  cwd: string,
  parts: ReadonlySet<string>,
  since: string,
  to: number,
) {
  const refs = new Map<string, string>();
  for (const row of yield* git(cwd, [
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    "refs/heads",
    "refs/remotes/origin",
  ])) {
    const [name, commit] = row.split(" ");
    if (name && commit) refs.set(name, commit);
  }
  const main = [
    "refs/remotes/origin/HEAD",
    "refs/remotes/origin/main",
    "refs/remotes/origin/master",
    "refs/heads/main",
    "refs/heads/master",
  ]
    .map((ref) => refs.get(ref))
    .find(Boolean);
  const tips = new Map<string, Set<string>>();
  for (const part of parts) {
    const commits = new Set<string>();
    for (const prefix of ["refs/heads/", "refs/remotes/origin/"]) {
      const commit = refs.get(prefix + part);
      if (commit) commits.add(commit);
    }
    tips.set(part, commits);
  }
  const merged = new Map<string, string>();
  const log = ["log", "--first-parent", "--since=" + since];
  if (main) {
    const merges = yield* git(cwd, [
      ...log,
      "--merges",
      "--reverse",
      "--format=%ct %P%x09%s",
      main,
      "--",
    ]);
    for (const row of merges) {
      const [parents, subject] = row.split("\t");
      const [seconds, , tip] = parents!.split(" ");
      if (!tip || !subject) continue;
      const at = iso(Number(seconds) * 1000);
      if (!merged.has(tip)) merged.set(tip, at);
      const name =
        /(?:Merge (?:remote-tracking )?branch ['"]([^'"]+)['"]|Merge pull request #\d+ from [^/]+\/(\S+))/iu.exec(
          subject,
        );
      const part = name?.[1] ?? name?.[2];
      if (part) tips.get(part.replace(/^origin\//u, ""))?.add(tip);
    }
  }
  const steps: ReplayStep[] = [];
  for (const [part, heads] of tips) {
    if (!heads.size) continue;
    const commits = yield* git(cwd, [
      ...log,
      "--format=%H %ct",
      ...heads,
      ...(main ? ["--exclude-first-parent-only", "^" + main] : []),
      "--",
    ]);
    for (const row of commits) {
      const [commit, seconds] = row.split(" ");
      const time = Number(seconds) * 1000;
      if (!commit || time > to) continue;
      const at = iso(time);
      const mergedAt = merged.get(commit);
      steps.push({
        at,
        commits: [{ part, repository, commit, at, ...(mergedAt && { mergedAt }) }],
      });
    }
  }
  return steps;
});

export const readReplay = Effect.fn("Replay.readReplay")(function* (options: {
  initiatives: string;
  feed: string;
  repo: ReadonlyArray<string>;
  from: number;
  to: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const { from, to, initiatives } = options;
  const steps: ReplayStep[] = [];
  const gaps: string[] = [];
  const missing = (source: string, at = iso(from)) => {
    gaps.push(source + ": can't tell since " + at);
  };
  const folders = yield* fs.readDirectory(initiatives).pipe(
    Effect.orElseSucceed(() => {
      missing("initiatives");
      return [];
    }),
  );
  for (const slug of folders.filter(isInitiativeSlug).toSorted()) {
    const source = "initiative:" + slug;
    const result = yield* ledgerSteps(initiatives, slug, to, (at) => missing(source, at)).pipe(
      Effect.result,
    );
    if (result._tag === "Failure") missing(source);
    else for (const step of result.success) steps.push(step);
  }
  const states = steps.flatMap((step) => step.states ?? []);
  const since = iso(steps.reduce((min, step) => Math.min(min, Date.parse(step.at)), from));
  const repositories: string[] = [];
  for (const option of options.repo) {
    const separator = option.indexOf("=");
    const name = repositoryName(option.slice(0, separator));
    const cwd = option.slice(separator + 1);
    const parts = new Set(
      states.flatMap((state) =>
        state.parts.filter((p) => repositoryOf(state, p.repo) === name).map((p) => p.id),
      ),
    );
    if (!parts.size) continue;
    const result = yield* revisions(name, cwd, parts, since, to).pipe(Effect.result);
    if (result._tag === "Failure") missing("branches:" + name);
    else {
      repositories.push(name);
      for (const step of result.success) steps.push(step);
    }
  }
  const feed = yield* feedSteps(options.feed, to).pipe(Effect.result);
  if (feed._tag === "Failure") missing("feed");
  else for (const step of feed.success) steps.push(step);
  return { steps, gaps, repositories };
});

const zone = DateTime.zoneMakeLocal();
const day = (time: number) => DateTime.makeZonedUnsafe(time, { timeZone: zone });
function bound(value: string, end: boolean) {
  if (!/^\d{4}-\d\d-\d\d$/u.test(value)) return Date.parse(value);
  const date = DateTime.makeZonedUnsafe(value, { timeZone: zone, adjustForTimeZone: true });
  return DateTime.toEpochMillis(end ? DateTime.endOf(date, "day") : date);
}

const command = Command.make("replay", {
  initiatives: Flag.String("initiatives"),
  feed: Flag.String("feed"),
  repo: Flag.String("repo").pipe(Flag.atLeast(0)),
  from: Flag.String("from"),
  to: Flag.String("to"),
}).pipe(
  Command.withHandler(
    Effect.fn("Replay.run")(function* (options) {
      const from = bound(options.from, false);
      const to = bound(options.to, true);
      const { steps, gaps, repositories } = yield* readReplay({ ...options, from, to });
      for (const gap of gaps) yield* Console.error(gap);
      const messages = replay(steps, { from, to, repositories });
      const days = Map.groupBy(messages, ({ at }) => DateTime.formatIsoDate(day(Date.parse(at))));
      for (
        let date = DateTime.startOf(day(from), "day");
        DateTime.toEpochMillis(date) <= to;
        date = DateTime.add(date, { days: 1 })
      ) {
        const label = DateTime.formatIsoDate(date);
        const today = days.get(label) ?? [];
        yield* Console.log(
          label + ": " + today.length + (today.length === 1 ? " message" : " messages"),
        );
        for (const message of today) yield* Console.log(message.at + " " + message.text);
      }
    }),
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "1" }).pipe(
    Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    NodeRuntime.runMain,
  );
}
