import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  CoordinatorError,
  WS_METHODS,
  type CallStatus,
  type CoordinatorSnapshot,
  type CoordinatorSource,
  type CoordinatorStage,
  type CoordinatorThreadGroup,
  type CoordinatorThreadRecord,
  type DispatchRunView,
  type EnvironmentId,
  type EvidenceSource,
  type Fact,
  type GrantAction,
  type RuleId,
  type Spend,
  type StageValue,
  type ThreadId,
} from "@t3tools/contracts";
import { isRunFinished, readFact, stageTrackPosition } from "@t3tools/shared/coordinator";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { msg, part, plural, type Msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

export type CoordinatorFeed =
  | { readonly kind: "loading" }
  | {
      readonly kind: "unavailable";
      readonly retry?: () => void;
      readonly reason: "not-supported" | "not-configured" | "no-permission";
    }
  | { readonly kind: "failed"; readonly detail: string; readonly retry: () => void }
  | {
      readonly kind: "live" | "lost";
      readonly snapshot: CoordinatorSnapshot;
      readonly receivedAt: Date;
    };

export type SettledFeed = Extract<CoordinatorFeed, { kind: "live" | "lost" }>;

export interface CoordinatorHome {
  readonly environmentId: EnvironmentId;
  readonly coordinatorThreadId: ThreadId;
  readonly feed: CoordinatorFeed;
}

export type ShownFact<A> =
  | { readonly kind: "known"; readonly value: A; readonly observedAt: string }
  | { readonly kind: "unknown"; readonly since: string; readonly source: CoordinatorSource };

export const serverNow = (environmentId: EnvironmentId, clientMs: number): Date =>
  new Date(toServerClock(environmentId, clientMs));

const isCoordinatorError = Schema.is(CoordinatorError);

const UNKNOWN_SUBSCRIBE = `Unknown request tag: ${WS_METHODS.coordinatorSubscribe}`;

const defectText = (defect: unknown): string | null => {
  if (typeof defect === "string") return defect;
  if (typeof defect === "object" && defect !== null && "message" in defect) {
    return typeof defect.message === "string" ? defect.message : null;
  }
  return null;
};

/**
 * An older server cannot be told apart by a capabilities check: the method simply does not
 * exist there, and the only signal is the server's "Unknown request tag" defect.
 */
export function classifyCoordinatorFailure(
  cause: Cause.Cause<unknown>,
): "not-configured" | "not-supported" | "failed" {
  for (const reason of cause.reasons) {
    if (
      Cause.isFailReason(reason) &&
      isCoordinatorError(reason.error) &&
      reason.error.reason === "not_configured"
    ) {
      return "not-configured";
    }
    if (Cause.isDieReason(reason) && defectText(reason.defect) === UNKNOWN_SUBSCRIBE) {
      return "not-supported";
    }
  }
  return "failed";
}

/**
 * A lost feed answers unknown for every fact. Marking the snapshot's sources silent is not enough:
 * the server reports health for only some sources, and `readFact` leaves the rest unconstrained.
 */
export function showFact<A>(fact: Fact<A>, feed: SettledFeed, now: Date): ShownFact<A> {
  if (feed.kind === "lost") {
    return { kind: "unknown", since: fact.observedAt, source: fact.source };
  }
  const reading = readFact(fact, feed.snapshot.sources, now);
  return reading.kind === "known"
    ? reading
    : { kind: "unknown", since: reading.since, source: fact.source };
}

export function chooseCoordinatorHome(
  feeds: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly feed: CoordinatorFeed }>,
  remembered: ReadonlyMap<EnvironmentId, ThreadId>,
): { readonly home: CoordinatorHome | null; readonly remembered: Map<EnvironmentId, ThreadId> } {
  const next = new Map(remembered);
  let home: CoordinatorHome | null = null;
  for (const { environmentId, feed } of feeds) {
    let coordinatorThreadId: ThreadId | null = null;
    if (feed.kind === "live" || feed.kind === "lost") {
      coordinatorThreadId = feed.snapshot.coordinatorThreadId;
    } else if (feed.kind === "loading" || feed.kind === "failed") {
      coordinatorThreadId = remembered.get(environmentId) ?? null;
    }
    if (coordinatorThreadId === null) {
      next.delete(environmentId);
      continue;
    }
    next.set(environmentId, coordinatorThreadId);
    home ??= { environmentId, coordinatorThreadId, feed };
  }
  return { home, remembered: next };
}

export type Tone = "normal" | "warning" | "critical";

export function loadTone(used: number, total: number): Tone {
  if (total <= 0) return "normal";
  const fraction = used / total;
  if (fraction >= 0.9) return "critical";
  if (fraction >= 0.7) return "warning";
  return "normal";
}

export function spendTone(spend: Spend): "normal" | "warning" {
  if (spend.ceilingUsd === null || spend.ceilingUsd <= 0) return "normal";
  return spend.usd / spend.ceilingUsd >= 0.85 ? "warning" : "normal";
}

export type RowValue =
  | { readonly kind: "spend"; readonly usd: number; readonly ceilingUsd: number }
  | { readonly kind: "waiting-on-you"; readonly since: string }
  | { readonly kind: "no-word"; readonly since: string }
  | { readonly kind: "until"; readonly at: string }
  | { readonly kind: "due"; readonly at: string; readonly estimate: boolean }
  | { readonly kind: "checks-green"; readonly pullRequest: number }
  | { readonly kind: "none" };

/** The one datum a row shows: the first of these that applies, in order of how much it needs a look. */
export function threadRowValue(
  record: CoordinatorThreadRecord,
  feed: SettledFeed,
  now: Date,
): RowValue {
  const spend = showFact(record.spend, feed, now);
  if (
    spend.kind === "known" &&
    spend.value.ceilingUsd !== null &&
    spendTone(spend.value) !== "normal"
  ) {
    return { kind: "spend", usd: spend.value.usd, ceilingUsd: spend.value.ceilingUsd };
  }

  const waitingOn = showFact(record.waitingOn, feed, now);
  if (waitingOn.kind === "known" && waitingOn.value?.kind === "person") {
    return { kind: "waiting-on-you", since: waitingOn.value.since };
  }

  const status = showFact(record.status, feed, now);
  if (record.health === "stale" || status.kind === "unknown") {
    return {
      kind: "no-word",
      since:
        record.lastHeardAt ?? (status.kind === "unknown" ? status.since : record.status.observedAt),
    };
  }

  if (record.hold !== null && Date.parse(record.hold.until) > now.getTime()) {
    return { kind: "until", at: record.hold.until };
  }

  const nextExpected = showFact(record.nextExpected, feed, now);
  if (nextExpected.kind === "known" && nextExpected.value !== null) {
    return {
      kind: "due",
      at: nextExpected.value.dueAt,
      estimate: nextExpected.value.basis === "coordinator",
    };
  }

  const pullRequests = showFact(record.pullRequests, feed, now);
  if (pullRequests.kind === "known") {
    const green = pullRequests.value.find(
      (pullRequest) => pullRequest.state === "open" && pullRequest.checks === "passing",
    );
    if (green) return { kind: "checks-green", pullRequest: green.number };
  }

  return { kind: "none" };
}

export type RunMark = "needs-you" | "stale" | "paused" | "normal";

export function runMark(record: CoordinatorThreadRecord, feed: SettledFeed, now: Date): RunMark {
  if (record.group === "needs-you") return "needs-you";
  // A helper need not report a stage, so the server's stale health and a missing stage say nothing about it.
  const silent =
    record.helper != null
      ? feed.kind === "lost"
      : record.health === "stale" ||
        showFact(record.stage, feed, now).kind === "unknown" ||
        showFact(record.status, feed, now).kind === "unknown";
  if (silent) return "stale";
  return record.group === "paused" ? "paused" : "normal";
}

export type WaitDatum =
  | { readonly kind: "waiting"; readonly label: string | null; readonly since: string }
  | { readonly kind: "unknown"; readonly since: string; readonly source: CoordinatorSource };

/** The server labels every question wait "question", which is not copy to show. */
export const shownWaitLabel = (label: string): string | null =>
  label === "question" ? null : label;

export function waitDatum(
  record: CoordinatorThreadRecord,
  feed: SettledFeed,
  now: Date,
): WaitDatum {
  const waitingOn = showFact(record.waitingOn, feed, now);
  if (waitingOn.kind === "unknown" && record.waitingOn.value !== null) {
    return { kind: "unknown", since: waitingOn.since, source: waitingOn.source };
  }
  const person =
    waitingOn.kind === "known" && waitingOn.value?.kind === "person" ? waitingOn.value : null;
  if (person === null) return { kind: "waiting", label: null, since: record.status.observedAt };
  return { kind: "waiting", label: shownWaitLabel(person.label), since: person.since };
}

export interface CoordinatorRun {
  readonly record: CoordinatorThreadRecord;
  readonly helpers: ReadonlyArray<CoordinatorThreadRecord>;
}

export const isOpenRecord = (record: CoordinatorThreadRecord): boolean =>
  record.link.releasedAt === null && !isRunFinished(record);

/** A live helper's run: its topmost live ancestor, or null when it leads a run of its own. */
function foldTarget(
  record: CoordinatorThreadRecord,
  byId: ReadonlyMap<ThreadId, CoordinatorThreadRecord>,
): ThreadId | null {
  const seen = new Set([record.threadId]);
  let target: ThreadId | null = null;
  let parentId = record.helper?.parentThreadId;
  while (parentId !== undefined) {
    // A cycle back through this thread leaves no ancestor above it, so it keeps its own row.
    if (parentId === record.threadId) return null;
    if (seen.has(parentId)) break;
    seen.add(parentId);
    const parent = byId.get(parentId);
    if (parent === undefined) break;
    if (isOpenRecord(parent)) target = parent.threadId;
    parentId = parent.helper?.parentThreadId;
  }
  return target;
}

/** Open work as runs, each live helper folded under the run that started it. */
export function coordinatorRuns(
  records: ReadonlyArray<CoordinatorThreadRecord>,
): ReadonlyArray<CoordinatorRun> {
  const byId = new Map(records.map((record) => [record.threadId, record]));
  const runs = new Map<
    ThreadId,
    { record: CoordinatorThreadRecord; helpers: CoordinatorThreadRecord[] }
  >();
  const folded: Array<readonly [ThreadId, CoordinatorThreadRecord]> = [];
  for (const record of records) {
    if (!isOpenRecord(record)) continue;
    const target = foldTarget(record, byId);
    if (target === null) runs.set(record.threadId, { record, helpers: [] });
    else folded.push([target, record]);
  }
  for (const [target, helper] of folded) runs.get(target)?.helpers.push(helper);
  return [...runs.values()];
}

export function coordinatorRunMark(run: CoordinatorRun, feed: SettledFeed, now: Date): RunMark {
  return run.helpers.some((helper) => runMark(helper, feed, now) === "needs-you")
    ? "needs-you"
    : runMark(run.record, feed, now);
}

export const helpersText = (count: number, resolve: MessageResolver) =>
  resolve(
    msg`${plural({ count }, { one: part`${{ count }} helper`, other: part`${{ count }} helpers` })}`,
  );

export interface StageClaimChip {
  readonly stage: "done" | "ready-to-merge";
  readonly by: "status-tool" | "coordinator";
  readonly at: string;
  readonly missing: "done-needs-evidence" | "passed-needs-evidence";
}

export const stageClaimChip = (record: CoordinatorThreadRecord): StageClaimChip | null =>
  record.stageClaim === null ? null : { ...record.stageClaim };

export interface DecisionChip {
  readonly id: string;
  readonly kind: string;
  readonly state: "answered" | "defaulted" | "superseded";
  readonly chooser: "coordinator" | "person" | "agent" | "default";
  readonly at: string;
}

export function resolvedDecisionChips(
  run: ShownFact<DispatchRunView | null>,
  coordinatorThreadId: ThreadId | null,
): ReadonlyArray<DecisionChip> {
  if (run.kind === "unknown" || run.value === null) return [];
  return run.value.resolvedDecisions.map((decision) => {
    let chooser: DecisionChip["chooser"];
    switch (decision.chosenBy) {
      case "coordinator":
        chooser = "coordinator";
        break;
      case "person":
        chooser = "person";
        break;
      case "delegate":
        chooser =
          coordinatorThreadId !== null && decision.chosenVia === `delegate:${coordinatorThreadId}`
            ? "coordinator"
            : "agent";
        break;
      default:
        chooser = "default";
    }
    return {
      id: decision.id,
      kind: decision.kind,
      state: decision.state,
      chooser,
      at: decision.at,
    };
  });
}

export type DelegateChip =
  | {
      readonly kind: "registered" | "not-registered" | "no-coordinator";
      readonly reason: string | null;
    }
  | { readonly kind: "unknown"; readonly since: string; readonly source: CoordinatorSource };

export function delegateChip(feed: SettledFeed, now: Date): DelegateChip {
  const delegate = showFact(feed.snapshot.delegate, feed, now);
  if (delegate.kind === "unknown") return delegate;
  return { kind: delegate.value.state, reason: delegate.value.reason };
}

export type TrackFill = "past" | "current" | "future" | "hollow";

export interface StageTrackModel {
  readonly segments: ReadonlyArray<TrackFill>;
  readonly overlay: ReturnType<typeof stageTrackPosition>["overlay"];
  readonly stage: CoordinatorStage | null;
  readonly step: string | null;
  readonly unknownSince: string | null;
}

const TRACK_SEGMENTS = 6;

export function stageTrackModel(stage: ShownFact<StageValue>): StageTrackModel {
  if (stage.kind === "unknown") {
    return {
      segments: Array.from({ length: TRACK_SEGMENTS }, () => "hollow"),
      overlay: null,
      stage: null,
      step: null,
      unknownSince: stage.since,
    };
  }
  const { index, overlay } = stageTrackPosition(stage.value.stage);
  const segments = Array.from({ length: TRACK_SEGMENTS }, (_, position): TrackFill => {
    if (overlay === "done" || position < index) return "past";
    if (position > index) return "future";
    return overlay === "paused" ? "hollow" : "current";
  });
  return {
    segments,
    overlay,
    stage: stage.value.stage,
    step: stage.value.step,
    unknownSince: null,
  };
}

const GROUP_ORDER = [
  "needs-you",
  "watching",
  "on-track",
  "paused",
  "done",
] as const satisfies ReadonlyArray<CoordinatorThreadGroup>;

export function groupThreadRecords(records: ReadonlyArray<CoordinatorThreadRecord>): ReadonlyArray<{
  readonly group: CoordinatorThreadGroup;
  readonly records: ReadonlyArray<CoordinatorThreadRecord>;
}> {
  return GROUP_ORDER.map((group) => ({
    group,
    records: records.filter((record) => record.group === group),
  })).filter((entry) => entry.records.length > 0);
}

export const STAGE_LABELS: Record<CoordinatorStage, string | Msg> = {
  exploring: msg({ context: "coordinator thread stage" })`Exploring`,
  planning: msg({ context: "coordinator thread stage" })`Planning`,
  building: msg({ context: "coordinator thread stage" })`Building`,
  testing: msg({ context: "coordinator thread stage" })`Testing`,
  fixing: msg({ context: "coordinator thread stage" })`Fixing`,
  "in-review": msg({ context: "coordinator thread stage" })`In review`,
  "ready-to-merge": msg({ context: "coordinator thread stage" })`Ready to merge`,
  shipping: msg({ context: "coordinator thread stage" })`Shipping`,
  blocked: msg({ context: "coordinator thread stage" })`Blocked`,
  paused: msg({ context: "coordinator thread stage" })`Paused`,
  done: msg({ context: "coordinator thread stage" })`Done`,
};

const PART_MERGED_LABEL = msg({ context: "coordinator thread stage" })`Branch merged`;

/** A dispatch run reports done each time one of its parts merges, while the run stays open. */
export const runStageLabel = (record: CoordinatorThreadRecord, stage: CoordinatorStage) =>
  stage === "done" && isOpenRecord(record) ? PART_MERGED_LABEL : STAGE_LABELS[stage];

export const GROUP_LABELS: Record<CoordinatorThreadGroup, string | Msg> = {
  "needs-you": msg({ context: "coordinator thread group heading" })`Needs you`,
  watching: msg({ context: "coordinator thread group heading" })`Watching`,
  "on-track": msg({ context: "coordinator thread group heading" })`On track`,
  paused: msg({ context: "coordinator thread group heading" })`Paused`,
  done: msg({ context: "coordinator thread group heading" })`Done`,
};

export const RULE_LABELS: Record<RuleId, string | Msg> = {
  "thread-failed": msg({ context: "coordinator wake rule name" })`Thread failed`,
  "usage-limit-hit": msg({ context: "coordinator wake rule name" })`Usage limit hit`,
  "thread-asks-question": msg({ context: "coordinator wake rule name" })`Thread asks a question`,
  "decision-opened": msg({ context: "coordinator wake rule name" })`Decision opened`,
  "machine-overloaded": msg({ context: "coordinator wake rule name" })`Machine overloaded`,
  "process-silent": msg({ context: "coordinator wake rule name" })`Process silent`,
  "idle-nothing-to-wait-on": msg({
    context: "coordinator wake rule name",
  })`Idle, nothing to wait on`,
  "test-run-under-share": msg({ context: "coordinator wake rule name" })`Test run under its share`,
  "pull-request-green-in-grant": msg({
    context: "coordinator wake rule name",
  })`Pull request green in grant`,
  "pause-reached-end": msg({ context: "coordinator wake rule name" })`Pause reached its end`,
  "deadline-passed": msg({ context: "coordinator wake rule name" })`Deadline passed`,
  "routing-drift": msg({ context: "coordinator wake rule name" })`Routing drifted from target`,
  "thread-spend": msg({ context: "coordinator wake rule name" })`Thread spend passed a mark`,
  "person-messaged-thread": msg({ context: "coordinator wake rule name" })`You messaged a thread`,
  "agent-message": msg({ context: "coordinator wake rule name" })`Agent messages`,
  "person-acted-on-call": msg({ context: "coordinator wake rule name" })`You acted on a call`,
  "watch-due": msg({ context: "coordinator wake rule name" })`Watch due`,
  "friction-flag-opened": msg({ context: "coordinator wake rule name" })`Friction flag opened`,
};

/** @public */
export const GRANT_ACTION_LABELS: Record<GrantAction, string | Msg> = {
  merge: msg({ context: "coordinator grant action, what the coordinator may do" })`Merge`,
  publish: msg({ context: "coordinator grant action, what the coordinator may do" })`Publish`,
  "answer-dispatch-decision": msg({
    context: "coordinator grant action, what the coordinator may do",
  })`Answer dispatch decisions`,
  "restart-rucode": msg({
    context: "coordinator grant action, what the coordinator may do",
  })`Restart RuCode`,
  "start-driver": msg({
    context: "coordinator grant action, what the coordinator may do",
  })`Start a driver`,
  "stop-process": msg({
    context: "coordinator grant action, what the coordinator may do",
  })`Stop a process`,
  "raise-spend-ceiling": msg({
    context: "coordinator grant action, what the coordinator may do",
  })`Raise a spend ceiling`,
  "open-draft-pull-request": msg({
    context: "coordinator grant action, what the coordinator may do",
  })`Open a draft pull request`,
  "delete-own-creation": msg({
    context: "coordinator grant action, what the coordinator may do",
  })`Delete its own creations`,
  secrets: msg({ context: "coordinator grant action, what the coordinator may do" })`Use secrets`,
  "merge-outside-grant": msg({
    context: "coordinator grant action, what the coordinator may do",
  })`Merge outside the grant`,
  "post-in-your-name": msg({
    context: "coordinator grant action, what the coordinator may do",
  })`Post in your name`,
  "make-public": msg({
    context: "coordinator grant action, what the coordinator may do",
  })`Make something public`,
  "spend-beyond-limit": msg({
    context: "coordinator grant action, what the coordinator may do",
  })`Spend beyond a limit`,
  "edit-in-overseen-worktree": msg({
    context: "coordinator grant action, what the coordinator may do",
  })`Edit in an overseen worktree`,
};

export const CALL_STATUS_LABELS: Record<CallStatus, string | Msg> = {
  "waits-for-you": msg({ context: "coordinator call status" })`Waits for you`,
  "to-review": msg({ context: "coordinator call status" })`To review`,
  logged: msg({ context: "coordinator call status" })`Logged`,
  approved: msg({ context: "coordinator call status" })`Approved`,
  declined: msg({ context: "coordinator call status" })`Declined`,
  kept: msg({ context: "coordinator call status" })`Kept`,
  reversed: msg({ context: "coordinator call status" })`Reversed`,
  superseded: msg({ context: "coordinator call status" })`Superseded`,
};

export const EVIDENCE_KIND_LABELS: Record<EvidenceSource["kind"], string | Msg> = {
  repo: msg({ context: "coordinator call evidence source" })`Repo`,
  "design-decision": msg({ context: "coordinator call evidence source" })`Design decision`,
  memory: msg({ context: "coordinator call evidence source" })`Memory`,
  slack: msg({ context: "coordinator call evidence source" })`Slack`,
  confluence: msg({ context: "coordinator call evidence source" })`Confluence`,
  jira: msg({ context: "coordinator call evidence source" })`Jira`,
  "common-sense": msg({ context: "coordinator call evidence source" })`Common sense`,
  event: msg({ context: "coordinator call evidence source" })`Event`,
  measurement: msg({ context: "coordinator call evidence source" })`Measurement`,
};

export const SOURCE_LABELS: Record<CoordinatorSource, string | Msg> = {
  "rucode-events": msg({
    context: "coordinator, where a fact came from, used as 'No word from <source> since 13:02'",
  })`RuCode`,
  "dispatch-feed": msg({
    context: "coordinator, where a fact came from, used as 'No word from <source> since 13:02'",
  })`dispatch`,
  "dispatch-cli": msg({
    context: "coordinator, where a fact came from, used as 'No word from <source> since 13:02'",
  })`dispatch`,
  "status-tool": msg({
    context: "coordinator, where a fact came from, used as 'No word from <source> since 13:02'",
  })`the status tool`,
  coordinator: msg({
    context: "coordinator, where a fact came from, used as 'No word from <source> since 13:02'",
  })`the coordinator`,
  person: msg({
    context: "coordinator, where a fact came from, used as 'No word from <source> since 13:02'",
  })`you`,
  referee: msg({
    context: "coordinator, where a fact came from, used as 'No word from <source> since 13:02'",
  })`airspace`,
  host: msg({
    context: "coordinator, where a fact came from, used as 'No word from <source> since 13:02'",
  })`the host`,
  "session-file": msg({
    context: "coordinator, where a fact came from, used as 'No word from <source> since 13:02'",
  })`the session file`,
  assumed: msg({
    context: "coordinator, where a fact came from, used as 'No word from <source> since 13:02'",
  })`an assumption`,
  "flags-file": msg({
    context: "coordinator, where a fact came from, used as 'No word from <source> since 13:02'",
  })`the flags file`,
  "usage-pricing": msg({
    context: "coordinator, where a fact came from, used as 'No word from <source> since 13:02'",
  })`usage pricing`,
  "dead-letters": msg({
    context: "coordinator, where a fact came from, used as 'No word from <source> since 13:02'",
  })`the dead letters`,
};
