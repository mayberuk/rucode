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
import { readFact, stageTrackPosition } from "@t3tools/shared/coordinator";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { msg, type Msg } from "gt-react";

export type CoordinatorFeed =
  | { readonly kind: "loading" }
  | {
      readonly kind: "unavailable";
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

export function showFact<A>(fact: Fact<A>, feed: SettledFeed, now: Date): ShownFact<A> {
  const sources =
    feed.kind === "live"
      ? feed.snapshot.sources
      : feed.snapshot.sources.map((source) => ({ ...source, state: "silent" as const }));
  const reading = readFact(fact, sources, now);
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

export function spendTone(spend: Spend): Tone {
  if (spend.ceilingUsd === null || spend.ceilingUsd <= 0) return "normal";
  return spend.usd / spend.ceilingUsd >= 0.85 ? "warning" : "normal";
}

export type RowValue =
  | { readonly kind: "spend"; readonly usd: number; readonly ceilingUsd: number }
  | { readonly kind: "waiting-on-you"; readonly since: string }
  | { readonly kind: "no-word"; readonly since: string }
  | { readonly kind: "until"; readonly until: string }
  | {
      readonly kind: "due";
      readonly at: string;
      readonly label: string;
      readonly estimate: boolean;
    }
  | { readonly kind: "checks-green"; readonly pullRequest: number }
  | { readonly kind: "none" };

/** The one datum a row shows: the first of these that applies, in order of how much it needs a look. */
export function threadRowValue(
  record: CoordinatorThreadRecord,
  feed: SettledFeed,
  now: Date,
): RowValue {
  const spend = showFact(record.spend, feed, now);
  if (spend.kind === "known" && spend.value.ceilingUsd !== null && spendTone(spend.value) !== "normal") {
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
    return { kind: "until", until: record.hold.until };
  }

  const nextExpected = showFact(record.nextExpected, feed, now);
  if (nextExpected.kind === "known" && nextExpected.value !== null) {
    return {
      kind: "due",
      at: nextExpected.value.dueAt,
      label: nextExpected.value.label,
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
  if (
    record.health === "stale" ||
    showFact(record.stage, feed, now).kind === "unknown" ||
    showFact(record.status, feed, now).kind === "unknown"
  ) {
    return "stale";
  }
  return record.group === "paused" ? "paused" : "normal";
}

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
    return { id: decision.id, kind: decision.kind, state: decision.state, chooser, at: decision.at };
  });
}

export type DelegateChip =
  | { readonly kind: "registered"; readonly threadId: ThreadId | null }
  | { readonly kind: "not-registered"; readonly reason: string | null }
  | { readonly kind: "no-coordinator" }
  | { readonly kind: "unknown"; readonly since: string; readonly source: CoordinatorSource };

export function delegateChip(feed: SettledFeed, now: Date): DelegateChip {
  const delegate = showFact(feed.snapshot.delegate, feed, now);
  if (delegate.kind === "unknown") return delegate;
  switch (delegate.value.state) {
    case "registered":
      return { kind: "registered", threadId: delegate.value.threadId };
    case "not-registered":
      return { kind: "not-registered", reason: delegate.value.reason };
    case "no-coordinator":
      return { kind: "no-coordinator" };
  }
}

type TrackOverlay = ReturnType<typeof stageTrackPosition>["overlay"];

export interface TrackSegment {
  readonly fill: "past" | "current" | "future" | "hollow";
  readonly tone: "normal" | "warning";
}

export type StageTrackModel =
  | {
      readonly kind: "known";
      readonly segments: ReadonlyArray<TrackSegment>;
      readonly stage: CoordinatorStage;
      readonly step: string | null;
      readonly position: number;
      readonly of: 6;
      readonly overlay: TrackOverlay;
    }
  | {
      readonly kind: "unknown";
      readonly segments: ReadonlyArray<TrackSegment>;
      readonly since: string;
      readonly source: CoordinatorSource;
    };

const TRACK_SEGMENTS = 6;

export function stageTrackModel(stage: ShownFact<StageValue>): StageTrackModel {
  if (stage.kind === "unknown") {
    return {
      kind: "unknown",
      segments: Array.from({ length: TRACK_SEGMENTS }, () => ({ fill: "hollow", tone: "normal" })),
      since: stage.since,
      source: stage.source,
    };
  }
  const { index, of, overlay } = stageTrackPosition(stage.value.stage);
  const segments = Array.from({ length: TRACK_SEGMENTS }, (_, position): TrackSegment => {
    if (overlay === "done") return { fill: "past", tone: "normal" };
    if (position < index) return { fill: "past", tone: "normal" };
    if (position > index) return { fill: "future", tone: "normal" };
    if (overlay === "paused") return { fill: "hollow", tone: "normal" };
    return {
      fill: "current",
      tone: overlay === "blocked" || overlay === "fixing" ? "warning" : "normal",
    };
  });
  return {
    kind: "known",
    segments,
    stage: stage.value.stage,
    step: stage.value.step,
    position: index + 1,
    of,
    overlay,
  };
}

const GROUP_ORDER = [
  "needs-you",
  "watching",
  "on-track",
  "paused",
  "done",
] as const satisfies ReadonlyArray<CoordinatorThreadGroup>;

export function groupThreadRecords(
  records: ReadonlyArray<CoordinatorThreadRecord>,
): ReadonlyArray<{
  readonly group: CoordinatorThreadGroup;
  readonly records: ReadonlyArray<CoordinatorThreadRecord>;
}> {
  return GROUP_ORDER.map((group) => ({
    group,
    records: records.filter((record) => record.group === group),
  })).filter((entry) => entry.records.length > 0);
}

const STAGE_CONTEXT = "coordinator thread stage";

export const STAGE_LABELS: Record<CoordinatorStage, string | Msg> = {
  exploring: msg({ context: STAGE_CONTEXT })`Exploring`,
  planning: msg({ context: STAGE_CONTEXT })`Planning`,
  building: msg({ context: STAGE_CONTEXT })`Building`,
  testing: msg({ context: STAGE_CONTEXT })`Testing`,
  fixing: msg({ context: STAGE_CONTEXT })`Fixing`,
  "in-review": msg({ context: STAGE_CONTEXT })`In review`,
  "ready-to-merge": msg({ context: STAGE_CONTEXT })`Ready to merge`,
  shipping: msg({ context: STAGE_CONTEXT })`Shipping`,
  blocked: msg({ context: STAGE_CONTEXT })`Blocked`,
  paused: msg({ context: STAGE_CONTEXT })`Paused`,
  done: msg({ context: STAGE_CONTEXT })`Done`,
};

const GROUP_CONTEXT = "coordinator thread group heading";

export const GROUP_LABELS: Record<CoordinatorThreadGroup, string | Msg> = {
  "needs-you": msg({ context: GROUP_CONTEXT })`Needs you`,
  watching: msg({ context: GROUP_CONTEXT })`Watching`,
  "on-track": msg({ context: GROUP_CONTEXT })`On track`,
  paused: msg({ context: GROUP_CONTEXT })`Paused`,
  done: msg({ context: GROUP_CONTEXT })`Done`,
};

const RULE_CONTEXT = "coordinator wake rule name";

export const RULE_LABELS: Record<RuleId, string | Msg> = {
  "thread-failed": msg({ context: RULE_CONTEXT })`Thread failed`,
  "usage-limit-hit": msg({ context: RULE_CONTEXT })`Usage limit hit`,
  "thread-asks-question": msg({ context: RULE_CONTEXT })`Thread asks a question`,
  "decision-opened": msg({ context: RULE_CONTEXT })`Decision opened`,
  "machine-overloaded": msg({ context: RULE_CONTEXT })`Machine overloaded`,
  "process-silent": msg({ context: RULE_CONTEXT })`Process silent`,
  "idle-nothing-to-wait-on": msg({ context: RULE_CONTEXT })`Idle, nothing to wait on`,
  "test-run-under-share": msg({ context: RULE_CONTEXT })`Test run under its share`,
  "pull-request-green-in-grant": msg({ context: RULE_CONTEXT })`Pull request green in grant`,
  "pause-reached-end": msg({ context: RULE_CONTEXT })`Pause reached its end`,
  "deadline-passed": msg({ context: RULE_CONTEXT })`Deadline passed`,
  "routing-drift": msg({ context: RULE_CONTEXT })`Routing drifted from target`,
  "person-messaged-thread": msg({ context: RULE_CONTEXT })`You messaged a thread`,
  "person-acted-on-call": msg({ context: RULE_CONTEXT })`You acted on a call`,
  "watch-due": msg({ context: RULE_CONTEXT })`Watch due`,
  "friction-flag-opened": msg({ context: RULE_CONTEXT })`Friction flag opened`,
};

const GRANT_CONTEXT = "coordinator grant action, what the coordinator may do";

export const GRANT_ACTION_LABELS: Record<GrantAction, string | Msg> = {
  merge: msg({ context: GRANT_CONTEXT })`Merge`,
  publish: msg({ context: GRANT_CONTEXT })`Publish`,
  "answer-dispatch-decision": msg({ context: GRANT_CONTEXT })`Answer dispatch decisions`,
  "restart-rucode": msg({ context: GRANT_CONTEXT })`Restart RuCode`,
  "start-driver": msg({ context: GRANT_CONTEXT })`Start a driver`,
  "stop-process": msg({ context: GRANT_CONTEXT })`Stop a process`,
  "raise-spend-ceiling": msg({ context: GRANT_CONTEXT })`Raise a spend ceiling`,
  "open-draft-pull-request": msg({ context: GRANT_CONTEXT })`Open a draft pull request`,
  "delete-own-creation": msg({ context: GRANT_CONTEXT })`Delete its own creations`,
  secrets: msg({ context: GRANT_CONTEXT })`Use secrets`,
  "merge-outside-grant": msg({ context: GRANT_CONTEXT })`Merge outside the grant`,
  "post-in-your-name": msg({ context: GRANT_CONTEXT })`Post in your name`,
  "make-public": msg({ context: GRANT_CONTEXT })`Make something public`,
  "spend-beyond-limit": msg({ context: GRANT_CONTEXT })`Spend beyond a limit`,
  "edit-in-overseen-worktree": msg({ context: GRANT_CONTEXT })`Edit in an overseen worktree`,
};

const CALL_CONTEXT = "coordinator call status";

export const CALL_STATUS_LABELS: Record<CallStatus, string | Msg> = {
  "waits-for-you": msg({ context: CALL_CONTEXT })`Waits for you`,
  "to-review": msg({ context: CALL_CONTEXT })`To review`,
  logged: msg({ context: CALL_CONTEXT })`Logged`,
  approved: msg({ context: CALL_CONTEXT })`Approved`,
  declined: msg({ context: CALL_CONTEXT })`Declined`,
  kept: msg({ context: CALL_CONTEXT })`Kept`,
  reversed: msg({ context: CALL_CONTEXT })`Reversed`,
  superseded: msg({ context: CALL_CONTEXT })`Superseded`,
};

const EVIDENCE_CONTEXT = "coordinator call evidence source";

export const EVIDENCE_KIND_LABELS: Record<EvidenceSource["kind"], string | Msg> = {
  repo: msg({ context: EVIDENCE_CONTEXT })`Repo`,
  "design-decision": msg({ context: EVIDENCE_CONTEXT })`Design decision`,
  memory: msg({ context: EVIDENCE_CONTEXT })`Memory`,
  slack: msg({ context: EVIDENCE_CONTEXT })`Slack`,
  confluence: msg({ context: EVIDENCE_CONTEXT })`Confluence`,
  jira: msg({ context: EVIDENCE_CONTEXT })`Jira`,
  "common-sense": msg({ context: EVIDENCE_CONTEXT })`Common sense`,
  event: msg({ context: EVIDENCE_CONTEXT })`Event`,
  measurement: msg({ context: EVIDENCE_CONTEXT })`Measurement`,
};

const SOURCE_CONTEXT = "coordinator, where a fact came from, used as 'No word from <source> since 13:02'";

export const SOURCE_LABELS: Record<CoordinatorSource, string | Msg> = {
  "rucode-events": msg({ context: SOURCE_CONTEXT })`RuCode`,
  "dispatch-feed": msg({ context: SOURCE_CONTEXT })`dispatch`,
  "dispatch-cli": msg({ context: SOURCE_CONTEXT })`dispatch`,
  "status-tool": msg({ context: SOURCE_CONTEXT })`the status tool`,
  coordinator: msg({ context: SOURCE_CONTEXT })`the coordinator`,
  person: msg({ context: SOURCE_CONTEXT })`you`,
  referee: msg({ context: SOURCE_CONTEXT })`the referee`,
  host: msg({ context: SOURCE_CONTEXT })`the host`,
  "session-file": msg({ context: SOURCE_CONTEXT })`the session file`,
  assumed: msg({ context: SOURCE_CONTEXT })`an assumption`,
  "flags-file": msg({ context: SOURCE_CONTEXT })`the flags file`,
  "usage-pricing": msg({ context: SOURCE_CONTEXT })`usage pricing`,
  "dead-letters": msg({ context: SOURCE_CONTEXT })`the dead letters`,
};
