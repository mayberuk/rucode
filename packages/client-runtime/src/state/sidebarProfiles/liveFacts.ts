import type {
  CoordinatorThreadRecord,
  SourceHealth,
  WaitingOn,
} from "@t3tools/contracts/coordinator";
import type { PluginLiveInitiative } from "@t3tools/contracts/pluginCards";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { isRunFinished, readFact } from "@t3tools/shared/coordinator";

import { sameData } from "../sameData.ts";

// Keep in step with what the rows read. A publication that changes none of it must draw nothing.
const rowFacts = (record: CoordinatorThreadRecord) => [
  record.link.releasedAt,
  record.settledAt,
  record.stage.value,
  record.stageClaim,
  record.waitingOn.value,
  record.pullRequests.value,
  record.spend.value,
  // Whole, because a gate is shown only while its observation is fresh. No other run is drawn, and
  // each of its heartbeats would redraw the sidebar.
  record.run.value?.role === "gate" ? record.run : null,
];

export function sameRowFacts(
  left: CoordinatorThreadRecord,
  right: CoordinatorThreadRecord,
): boolean {
  return sameData(rowFacts(left), rowFacts(right));
}

export interface LivePill {
  readonly kind: "gate" | "ci";
  readonly startedAtMs: number | null;
  readonly sourceThreadKey: string;
}

export interface LivePillInput {
  readonly threadKey: string;
  readonly record: CoordinatorThreadRecord | null;
  readonly feed: { readonly lost: boolean; readonly sources: ReadonlyArray<SourceHealth> };
  /** The web app's `watcherLabel(thread)`, which already drops CI once the checks have finished. */
  readonly watcher: {
    readonly kind: "ci" | "shell" | "watch";
    readonly startedAtMs: number | null;
  } | null;
  readonly now: Date;
}

export function resolveLivePill(input: LivePillInput): LivePill | null {
  const { record, feed, watcher, threadKey: sourceThreadKey } = input;
  if (record !== null && !feed.lost) {
    const run = readFact(record.run, feed.sources, input.now);
    if (
      run.kind === "known" &&
      run.value?.role === "gate" &&
      run.value.state === "open" &&
      run.value.silenceConfirmed === null
    ) {
      // No start time is recorded for a gate; `lastRowAt` is its last update.
      return { kind: "gate", startedAtMs: null, sourceThreadKey };
    }
  }
  return watcher?.kind === "ci"
    ? { kind: "ci", startedAtMs: watcher.startedAtMs, sourceThreadKey }
    : null;
}

/** The one pill a fold shows for itself: gates before CI, the coordinator's before a driver's. */
export function resolveFoldPill(
  coordinator: LivePill | null,
  drivers: ReadonlyArray<LivePill | null>,
): LivePill | null {
  const pills = [coordinator, ...drivers];
  return (
    pills.find((pill) => pill?.kind === "gate") ?? pills.find((pill) => pill?.kind === "ci") ?? null
  );
}

export type DriverFact =
  | { readonly kind: "blocker"; readonly waitingOn: WaitingOn }
  | { readonly kind: "parts"; readonly merged: number; readonly total: number }
  | { readonly kind: "step"; readonly text: string }
  | { readonly kind: "idle"; readonly sinceMs: number };

export interface DriverFactInput {
  readonly record: CoordinatorThreadRecord | null;
  readonly initiative: Pick<PluginLiveInitiative, "parts" | "spend"> | null;
  /** When the last conversation ended; null while one is running or when unknown. */
  readonly idleSinceMs: number | null;
}

function namedBlocker(record: CoordinatorThreadRecord): WaitingOn | null {
  const waitingOn = record.waitingOn.value;
  switch (waitingOn?.kind) {
    case "usage-limit":
    case "thread":
    case "dispatch-decision":
    case "coordinator":
      return waitingOn;
    case "pull-request-checks":
      return record.pullRequests.value?.some((pullRequest) => pullRequest.checks === "failing")
        ? waitingOn
        : null;
    default:
      return null;
  }
}

export function resolveDriverFact(input: DriverFactInput): DriverFact | null {
  const { record, initiative, idleSinceMs } = input;
  const blocker = record === null ? null : namedBlocker(record);
  if (blocker !== null) return { kind: "blocker", waitingOn: blocker };
  if (initiative !== null && initiative.parts.length > 1) {
    const merged = initiative.parts.filter((part) => part.status === "merged").length;
    return { kind: "parts", merged, total: initiative.parts.length };
  }
  const step = record?.stage.value?.step;
  if (step) return { kind: "step", text: step };
  return idleSinceMs === null ? null : { kind: "idle", sinceMs: idleSinceMs };
}

export interface DriverSpend {
  readonly usd: number;
  readonly estimated: boolean;
}

export function resolveDriverSpend(input: DriverFactInput): DriverSpend | null {
  const total = input.initiative?.spend;
  if (total !== undefined && total.usd !== null && total.state !== "unknown") {
    return { usd: total.usd, estimated: total.state !== "exact" };
  }
  const spend = input.record?.spend.value;
  // A zero made only of turns nobody could price is unknown, not free.
  if (spend == null || (spend.usd === 0 && spend.unpricedTurns > 0)) return null;
  return { usd: spend.usd, estimated: spend.unpricedTurns > 0 };
}

export type SettledGroup = "today" | "put-away-today" | "earlier";

export interface SettledGroupInput {
  readonly settledAtMs: number | null;
  /** The start of the viewer's local day. */
  readonly midnightMs: number;
  readonly record: CoordinatorThreadRecord | null;
  readonly pullRequests: ReadonlyArray<ThreadPullRequestLink>;
  readonly hasOpenQuestion: boolean;
  readonly hasLiveWatch: boolean;
  readonly hasRunningDelegatedWork: boolean;
}

function provenFinished({ record, pullRequests }: SettledGroupInput): boolean {
  // The record's own `settledAt` is left out: putting a thread away sets it and proves nothing.
  if (record !== null && record.stageClaim === null && isRunFinished({ stage: record.stage })) {
    return true;
  }
  const linked = pullRequests.filter((link) => link.source !== "stack-dismissed");
  return linked.length > 0 && linked.every((link) => link.snapshot?.state === "merged");
}

export function settledGroupOf(input: SettledGroupInput): SettledGroup {
  if (input.settledAtMs === null || input.settledAtMs < input.midnightMs) return "earlier";
  const outstanding = input.hasOpenQuestion || input.hasLiveWatch || input.hasRunningDelegatedWork;
  return !outstanding && provenFinished(input) ? "today" : "put-away-today";
}
