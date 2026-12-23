import type {
  CoordinatorSource,
  CoordinatorThreadRecord,
  EnvironmentId,
  RemoteThread,
  ThreadId,
} from "@t3tools/contracts";
import { msg, part, plural } from "gt-react";

import { m, type MessageResolver } from "../../i18n/messages";
import {
  coordinatorRunMark,
  coordinatorRuns,
  isOpenRecord,
  runMark,
  showFact,
  type CoordinatorHome,
  type CoordinatorRun,
  type RunMark,
  type SettledFeed,
} from "../coordinator/coordinatorView.logic";

/** Past this many bars the row stops growing and shows "+N" instead. */
export const RUN_MARKS_SHOWN = 16;

const MARK_ORDER: Record<RunMark, number> = { "needs-you": 0, stale: 1, paused: 2, normal: 3 };

const openRuns = (feed: SettledFeed): ReadonlyArray<CoordinatorRun> =>
  coordinatorRuns(feed.snapshot.threads);

const remoteThreads = (feed: SettledFeed): ReadonlyArray<RemoteThread> =>
  (feed.snapshot.remoteThreads ?? []).filter((thread) => thread.stage !== "done");

/** Every open run: this server's, helpers folded in, and those linked servers report. */
export const overseenCount = (feed: SettledFeed): number =>
  openRuns(feed).length + remoteThreads(feed).length;

const remoteRunMark = (thread: RemoteThread, feed: SettledFeed): RunMark => {
  if (feed.kind === "lost") return "stale";
  if (thread.waitingOn !== null) return "needs-you";
  return thread.stage === "paused" ? "paused" : "normal";
};

/** A lost feed knows nothing current, so every run reads as gone silent. */
const sidebarRunMark = (record: CoordinatorThreadRecord, feed: SettledFeed, now: Date): RunMark =>
  feed.kind === "lost" ? "stale" : runMark(record, feed, now);

const sidebarMarkOfRun = (run: CoordinatorRun, feed: SettledFeed, now: Date): RunMark =>
  feed.kind === "lost" ? "stale" : coordinatorRunMark(run, feed, now);

export interface RunMarkSummary {
  /** Most urgent first, so the overflow never hides a run that needs a look. */
  readonly marks: ReadonlyArray<RunMark>;
  readonly overflow: number;
  readonly runs: number;
  readonly needsYou: number;
  readonly stale: number;
  readonly paused: number;
}

export function runMarkSummary(feed: SettledFeed, now: Date): RunMarkSummary {
  const all = [
    ...openRuns(feed).map((run) => sidebarMarkOfRun(run, feed, now)),
    ...remoteThreads(feed).map((thread) => remoteRunMark(thread, feed)),
  ];
  const ordered = all.toSorted((a, b) => MARK_ORDER[a] - MARK_ORDER[b]);
  const count = (mark: RunMark) => all.filter((entry) => entry === mark).length;
  return {
    marks: ordered.slice(0, RUN_MARKS_SHOWN),
    overflow: Math.max(0, ordered.length - RUN_MARKS_SHOWN),
    runs: all.length,
    needsYou: count("needs-you"),
    stale: count("stale"),
    paused: count("paused"),
  };
}

const runsText = (count: number, resolve: MessageResolver) =>
  resolve(
    msg`${plural({ count }, { one: part`${{ count }} run`, other: part`${{ count }} runs` })}`,
  );
const needsYouText = (count: number, resolve: MessageResolver) =>
  resolve(
    msg`${plural(
      { count },
      { one: part`${{ count }} needs you`, other: part`${{ count }} need you` },
    )}`,
  );
const staleText = (count: number, resolve: MessageResolver) =>
  resolve(msg({ context: "coordinated runs that went silent" })`${{ count }} stale`);
const pausedText = (count: number, resolve: MessageResolver) =>
  resolve(msg({ context: "coordinated runs on hold" })`${{ count }} paused`);

const callsNeedYouText = (count: number, resolve: MessageResolver) =>
  resolve(
    msg`${plural(
      { count },
      { one: part`${{ count }} call needs you`, other: part`${{ count }} calls need you` },
    )}`,
  );

export const callsNeedingYou = (feed: SettledFeed): number =>
  feed.snapshot.calls.counts.waitsForYou;

/** "9 runs · 1 needs you · 1 stale · 1 paused", leaving out the kinds with none. */
export function runMarksTooltip(summary: RunMarkSummary, resolve: MessageResolver = m): string {
  return [
    runsText(summary.runs, resolve),
    summary.needsYou > 0 ? needsYouText(summary.needsYou, resolve) : null,
    summary.stale > 0 ? staleText(summary.stale, resolve) : null,
    summary.paused > 0 ? pausedText(summary.paused, resolve) : null,
  ]
    .filter((entry) => entry !== null)
    .join(" · ");
}

export function callsBadgeTooltip(count: number, resolve: MessageResolver = m): string {
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} of the coordinator's calls needs you`,
        other: part`${{ count }} of the coordinator's calls need you`,
      },
    )}`,
  );
}

export type CoordinatorRowState =
  | { readonly kind: "loading" }
  | { readonly kind: "lost"; readonly since: string }
  | { readonly kind: "empty"; readonly calls: number | null }
  | { readonly kind: "runs"; readonly summary: RunMarkSummary; readonly calls: number | null };

export function coordinatorRowLabel(
  profileName: string,
  state: CoordinatorRowState,
  resolve: MessageResolver = m,
) {
  const name = resolve(msg({ context: "the pinned coordinator row" })`${{ profileName }}, pinned`);
  switch (state.kind) {
    case "loading":
      return name;
    case "lost":
      return resolve(msg`${{ name }}, unknown since ${{ time: state.since }}`);
    case "empty":
      return [
        name,
        resolve(msg("nothing to oversee")),
        ...((state.calls ?? 0) > 0 ? [callsNeedYouText(state.calls ?? 0, resolve)] : []),
      ].join(", ");
    case "runs": {
      const { summary, calls } = state;
      const parts = [
        name,
        runsText(summary.runs, resolve),
        needsYouText(summary.needsYou, resolve),
        staleText(summary.stale, resolve),
      ];
      if (calls !== null) {
        parts.push(callsNeedYouText(calls, resolve));
      }
      return parts.join(", ");
    }
  }
}

const lastHeardMs = (record: CoordinatorThreadRecord) =>
  record.lastHeardAt === null ? Number.NEGATIVE_INFINITY : Date.parse(record.lastHeardAt);

/** Runs that need a look (needs you, then gone silent) above the rest, each by last heard. */
export function coordinatorCardRows(
  feed: SettledFeed,
  now: Date,
): {
  readonly attention: ReadonlyArray<CoordinatorRun>;
  readonly rest: ReadonlyArray<CoordinatorRun>;
} {
  const ranked = openRuns(feed).map((run) => ({ run, mark: sidebarMarkOfRun(run, feed, now) }));
  const byLastHeard = (a: { readonly run: CoordinatorRun }, b: { readonly run: CoordinatorRun }) =>
    lastHeardMs(b.run.record) - lastHeardMs(a.run.record);
  const attention = ranked
    .filter(({ mark }) => mark === "needs-you" || mark === "stale")
    .toSorted((a, b) => MARK_ORDER[a.mark] - MARK_ORDER[b.mark] || byLastHeard(a, b));
  const rest = ranked
    .filter(({ mark }) => mark !== "needs-you" && mark !== "stale")
    .toSorted(byLastHeard);
  return {
    attention: attention.map(({ run }) => run),
    rest: rest.map(({ run }) => run),
  };
}

export type CardDatum =
  | { readonly kind: "waiting"; readonly label: string | null; readonly since: string }
  | { readonly kind: "no-word"; readonly since: string }
  | { readonly kind: "progress"; readonly done: number; readonly total: number }
  | { readonly kind: "hold"; readonly until: string }
  | { readonly kind: "due"; readonly at: string; readonly estimate: boolean }
  | { readonly kind: "unknown"; readonly since: string; readonly source: CoordinatorSource }
  | { readonly kind: "none" };

function waitDatum(record: CoordinatorThreadRecord, feed: SettledFeed, now: Date): CardDatum {
  const waitingOn = showFact(record.waitingOn, feed, now);
  if (waitingOn.kind === "unknown" && record.waitingOn.value !== null) {
    return { kind: "unknown", since: waitingOn.since, source: waitingOn.source };
  }
  const person =
    waitingOn.kind === "known" && waitingOn.value?.kind === "person" ? waitingOn.value : null;
  return person === null
    ? { kind: "waiting", label: null, since: record.status.observedAt }
    : { kind: "waiting", label: person.label, since: person.since };
}

/** The one fact under a card row's title, the first of these that applies. */
export function coordinatorCardDatum(
  { record, helpers }: CoordinatorRun,
  feed: SettledFeed,
  now: Date,
): CardDatum {
  const status = showFact(record.status, feed, now);
  if (feed.kind === "lost" && status.kind === "unknown") {
    return { kind: "unknown", since: status.since, source: status.source };
  }
  const mark = sidebarRunMark(record, feed, now);
  if (mark === "needs-you") return waitDatum(record, feed, now);
  const waitingHelper = helpers.find((helper) => sidebarRunMark(helper, feed, now) === "needs-you");
  if (waitingHelper !== undefined) return waitDatum(waitingHelper, feed, now);
  if (mark === "stale") {
    return {
      kind: "no-word",
      since: record.lastHeardAt ?? (status.kind === "unknown" ? status.since : status.observedAt),
    };
  }
  const progress = showFact(record.progress, feed, now);
  const progressMark =
    progress.kind === "known" ? progress.value.find((entry) => entry.total > 0) : undefined;
  if (progressMark !== undefined) {
    return { kind: "progress", done: progressMark.done, total: progressMark.total };
  }
  if (record.hold !== null && Date.parse(record.hold.until) > now.getTime()) {
    return { kind: "hold", until: record.hold.until };
  }
  const nextExpected = showFact(record.nextExpected, feed, now);
  if (nextExpected.kind === "known" && nextExpected.value !== null) {
    return {
      kind: "due",
      at: nextExpected.value.dueAt,
      estimate: nextExpected.value.basis === "coordinator",
    };
  }
  return { kind: "none" };
}

export interface CoordinatedMark {
  readonly mark: RunMark;
  /** Needs the person or has gone silent: the mark takes the warning tint. */
  readonly warning: boolean;
  /** When a silent run was last heard from; null unless the mark is stale. */
  readonly staleSince: string | null;
}

/** Null unless the home's settled snapshot oversees this very thread, still open, on this environment. */
export function coordinatedRecord(
  home: CoordinatorHome | null,
  environmentId: EnvironmentId,
  threadId: ThreadId,
): { readonly record: CoordinatorThreadRecord; readonly feed: SettledFeed } | null {
  if (home === null || home.environmentId !== environmentId) return null;
  const { feed } = home;
  if (feed.kind !== "live" && feed.kind !== "lost") return null;
  const record = feed.snapshot.threads.find(
    (entry) => entry.threadId === threadId && isOpenRecord(entry),
  );
  return record === undefined ? null : { record, feed };
}

export function coordinatedMark(
  home: CoordinatorHome | null,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  now: Date,
): CoordinatedMark | null {
  const found = coordinatedRecord(home, environmentId, threadId);
  if (found === null) return null;
  const { record, feed } = found;
  const mark = sidebarRunMark(record, feed, now);
  return {
    mark,
    warning: mark === "needs-you" || mark === "stale",
    staleSince: mark === "stale" ? (record.lastHeardAt ?? record.status.observedAt) : null,
  };
}
