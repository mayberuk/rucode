import * as DateTime from "effect/DateTime";
import {
  isDispatchPairSeatThreadId,
  type IsoDateTime,
  type OrchestrationV2Actor,
  type OrchestrationV2AppThread,
  type OverseenLink,
  type OverseenReason,
  type ThreadId,
} from "@t3tools/contracts";

const DISPATCH_COMMAND =
  /(?:^|[\s;&|(`/])(?:dp\s+(?:wave\s+(?:run|gate)|initiative)\b|\/dispatch:(?:(plan)|initiative|execute)\b)/;

/** Whether a command or message starts a dispatch run (driver) or a dispatch plan (planner). */
export function dispatchCommandReason(
  text: string,
): Extract<OverseenReason, "dispatch-driver" | "dispatch-planner"> | null {
  const match = DISPATCH_COMMAND.exec(text);
  if (match === null) return null;
  return match[1] === undefined ? "dispatch-driver" : "dispatch-planner";
}

export interface OverseeCandidate {
  readonly threadId: ThreadId;
  readonly parentThreadId: ThreadId | null;
  readonly delegatedFromThreadId: ThreadId | null;
  /** The thread a run fork was taken from. */
  readonly launchedFromThreadId: ThreadId | null;
  readonly createdBy: OrchestrationV2Actor;
  readonly createdAt: IsoDateTime;
}

export const candidateOf = (
  thread: Pick<
    OrchestrationV2AppThread,
    "id" | "lineage" | "delegatedFrom" | "forkedFrom" | "createdBy" | "createdAt"
  >,
): OverseeCandidate => ({
  threadId: thread.id,
  parentThreadId: thread.lineage.parentThreadId,
  delegatedFromThreadId: thread.delegatedFrom?.threadId ?? null,
  launchedFromThreadId: thread.forkedFrom?.type === "run" ? thread.forkedFrom.threadId : null,
  createdBy: thread.createdBy,
  createdAt: DateTime.formatIso(thread.createdAt),
});

export interface OverseeState {
  readonly coordinatorThreadId: ThreadId | null;
  /** When that thread became the coordinator; null when unknown, which counts no lineage. */
  readonly coordinatorSince: IsoDateTime | null;
  /** Released links included: a released thread is never linked again automatically. */
  readonly linkOf: (threadId: ThreadId) => OverseenLink | undefined;
}

/**
 * Lineage only proves a launch for a thread the person did not create and that came into being after
 * its coordinator did: a person's fork of a launched thread, or a child of a thread that predates
 * the coordinator, has the same lineage and is still the person's.
 */
const createdByCoordinatorEra = (candidate: OverseeCandidate, state: OverseeState): boolean =>
  candidate.createdBy !== "user" &&
  state.coordinatorSince !== null &&
  Date.parse(candidate.createdAt) >= Date.parse(state.coordinatorSince);

/** The lineage triggers: launched by the coordinator or by a thread it launched, or a pair seat. */
export function lineageReason(
  candidate: OverseeCandidate,
  state: OverseeState,
): OverseenReason | null {
  const coordinator = state.coordinatorThreadId;
  if (coordinator === null || candidate.threadId === coordinator) return null;
  const launchers = createdByCoordinatorEra(candidate, state)
    ? [
        candidate.parentThreadId,
        candidate.delegatedFromThreadId,
        candidate.launchedFromThreadId,
      ].filter((id): id is ThreadId => id !== null)
    : [];
  for (const launcher of launchers) {
    if (launcher === coordinator) return "launched-by-coordinator";
    const link = state.linkOf(launcher);
    if (
      link !== undefined &&
      link.releasedAt === null &&
      link.overseerThreadId === coordinator &&
      link.reason === "launched-by-coordinator"
    ) {
      return "launched-by-coordinator";
    }
  }
  return isDispatchPairSeatThreadId(candidate.threadId) ? "dispatch-pair" : null;
}

/** The link an automatic trigger adds, or null when the thread already has one, released or not. */
export function autoLink(
  threadId: ThreadId,
  reason: OverseenReason,
  state: OverseeState,
  now: IsoDateTime,
): OverseenLink | null {
  const coordinator = state.coordinatorThreadId;
  if (coordinator === null || threadId === coordinator) return null;
  if (state.linkOf(threadId) !== undefined) return null;
  return {
    threadId,
    overseerThreadId: coordinator,
    reason,
    createdAt: now,
    createdBy: "auto",
    releasedAt: null,
  };
}
