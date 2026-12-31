import type {
  CoordinatorStage,
  CoordinatorThreadGroup,
  CoordinatorThreadRecord,
  DispatchRunView,
  StageValue,
} from "@t3tools/contracts/coordinator";

import { readFact } from "./freshness.ts";

interface StageEvidence {
  readonly partMerged: boolean;
  readonly pullRequestMerged: boolean;
  readonly gatePassed: boolean;
  readonly checksPassing: boolean;
}

type Overlay = "blocked" | "fixing" | "paused" | "done";

const TRACK = [
  "planning",
  "building",
  "testing",
  "in-review",
  "ready-to-merge",
  "shipping",
] as const satisfies ReadonlyArray<CoordinatorStage>;

/**
 * An overlay stage has no position of its own because it is given without the stage it
 * interrupted: `fixing` sits at testing, `done` at the end, `blocked` and `paused` at the start.
 */
const OVERLAY_INDEX = { blocked: 0, paused: 0, fixing: 2, done: 5 } as const;

export function stageTrackPosition(stage: CoordinatorStage): {
  readonly index: 0 | 1 | 2 | 3 | 4 | 5;
  readonly of: 6;
  readonly overlay: Overlay | null;
} {
  if (stage === "exploring") return { index: 0, of: 6, overlay: null };
  if (stage === "blocked" || stage === "fixing" || stage === "paused" || stage === "done") {
    return { index: OVERLAY_INDEX[stage], of: 6, overlay: stage };
  }
  return { index: TRACK.indexOf(stage) as 0 | 1 | 2 | 3 | 4 | 5, of: 6, overlay: null };
}

const dispatchStage = (stage: CoordinatorStage, step: string | null = null): StageValue => ({
  stage,
  step,
  stageSource: "dispatch",
});

/** A run can also carry a related folder's decisions; those say nothing about work in this one. */
export const ownOpenDecisions = (run: DispatchRunView) =>
  run.openDecisions.filter(({ dir }) => dir === undefined || dir === run.dir);

/** `part-merged` has no run of its own, so the run view carries it as the outcome `part-merged`. */
export function stageFromDispatch(run: DispatchRunView): StageValue | null {
  if (run.outcome === "part-merged") return dispatchStage("done");
  if (
    ownOpenDecisions(run).some((decision) => decision.needsPerson || decision.personOnly !== null)
  ) {
    return dispatchStage("blocked");
  }
  if (run.role === "gate") {
    if (run.state !== "settled") return dispatchStage("testing");
    switch (run.gate?.outcome) {
      case "passed":
        return dispatchStage("ready-to-merge");
      case "failed":
        return dispatchStage("fixing");
      case "blocked":
        return dispatchStage("blocked");
      default:
        return null;
    }
  }
  if (run.state !== "settled") {
    return run.phases.failed > 0
      ? dispatchStage("fixing")
      : dispatchStage(
          "building",
          `step ${run.wave} · ${run.phases.passed} of ${run.phases.total} ${run.phases.total === 1 ? "task" : "tasks"}`,
        );
  }
  switch (run.outcome) {
    case "awaiting-gate":
      return dispatchStage("testing");
    case "failed":
    case "aborted":
      return dispatchStage("blocked");
    default:
      return null;
  }
}

export function acceptStage(
  proposed: StageValue,
  evidence: StageEvidence,
):
  | { readonly accepted: true }
  | { readonly accepted: false; readonly reason: "done-needs-evidence" | "passed-needs-evidence" } {
  if (proposed.stageSource === "dispatch") return { accepted: true };
  if (proposed.stage === "done" && !evidence.partMerged && !evidence.pullRequestMerged) {
    return { accepted: false, reason: "done-needs-evidence" };
  }
  if (proposed.stage === "ready-to-merge" && !evidence.gatePassed && !evidence.checksPassing) {
    return { accepted: false, reason: "passed-needs-evidence" };
  }
  return { accepted: true };
}

/**
 * Facts are read against their own budget only: the snapshot builder has already nulled a
 * fact whose source went silent. `callsWaitingForYou` is the count of this thread's calls in
 * `waits-for-you`, which the record does not carry.
 */
export function threadGroup(
  record: CoordinatorThreadRecord,
  now: Date,
  callsWaitingForYou = 0,
): CoordinatorThreadGroup {
  const waitingOn = readFact(record.waitingOn, [], now);
  if (
    callsWaitingForYou > 0 ||
    (waitingOn.kind === "known" && waitingOn.value?.kind === "person")
  ) {
    return "needs-you";
  }
  if (record.health === "attention" || record.health === "failed" || record.health === "stale") {
    return "watching";
  }
  if (record.hold !== null && Date.parse(record.hold.until) > now.getTime()) return "paused";
  const stage = readFact(record.stage, [], now);
  if (stage.kind === "known" && stage.value.stage === "done") return "done";
  return "on-track";
}
