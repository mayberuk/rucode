import * as DateTime from "effect/DateTime";
import {
  type IsoDateTime,
  type OrchestrationV2Actor,
  type OrchestrationV2AppThread,
  type RemoteOversight,
  type OverseenLink,
  type OverseenReason,
  type ThreadId,
} from "@t3tools/contracts";

import { isPairSeatThreadId } from "../pairSeatThreadId.ts";
import type { Resolution } from "./CoordinatorDirectory.ts";

/**
 * The `dp initiative` verbs are the ones a driver runs; the rest only read or are a coordinator's.
 * The second group is the rest of that shell command, where a help flag can sit.
 */
const DISPATCH_COMMAND =
  /(?:^|[\s;&|(`/])(?:dp\s+(?:wave\s+(?:run|gate)|initiative\s+(?:init|from-spec|resume|reopen|append|probe|sweep|close))|\/dispatch:(?:(plan)|initiative|execute))(?![\w-])([^;&|)\n]*)/g;
const HELP_FLAG = /(?:^|\s)(?:--help|-h)(?![\w-])/;

/** Whether a command or message starts a dispatch run (driver) or a dispatch plan (planner). */
export function dispatchCommandReason(
  text: string,
): Extract<OverseenReason, "dispatch-driver" | "dispatch-planner"> | null {
  for (const [, plan, rest = ""] of text.matchAll(DISPATCH_COMMAND)) {
    if (!HELP_FLAG.test(rest)) return plan === undefined ? "dispatch-driver" : "dispatch-planner";
  }
  return null;
}

export interface OverseeCandidate {
  readonly threadId: ThreadId;
  readonly parentThreadId: ThreadId | null;
  readonly relationshipToParent: OrchestrationV2AppThread["lineage"]["relationshipToParent"];
  readonly delegatedFromThreadId: ThreadId | null;
  /** Only a launch from this machine; another machine's thread ids mean nothing here. */
  readonly launchedFromThreadId: ThreadId | null;
  readonly createdBy: OrchestrationV2Actor;
  readonly createdAt: IsoDateTime;
}

type LaunchOrigin = Pick<OrchestrationV2AppThread, "lineage" | "delegatedFrom"> &
  Partial<Pick<OrchestrationV2AppThread, "launchedFrom">>;

const localLauncher = ({ launchedFrom }: LaunchOrigin): ThreadId | null =>
  launchedFrom === undefined || launchedFrom.environmentId !== undefined
    ? null
    : launchedFrom.threadId;

/** Launched as a top-level thread of its own, so its link passes nothing down. */
export const isLaunchedAlone = (thread: LaunchOrigin): boolean =>
  localLauncher(thread) !== null &&
  thread.lineage.parentThreadId === null &&
  thread.delegatedFrom === undefined;

export const candidateOf = (
  thread: LaunchOrigin & Pick<OrchestrationV2AppThread, "id" | "createdBy" | "createdAt">,
): OverseeCandidate => ({
  threadId: thread.id,
  parentThreadId: thread.lineage.parentThreadId,
  relationshipToParent: thread.lineage.relationshipToParent,
  delegatedFromThreadId: thread.delegatedFrom?.threadId ?? null,
  launchedFromThreadId: localLauncher(thread),
  createdBy: thread.createdBy,
  createdAt: DateTime.formatIso(thread.createdAt),
});

export interface OverseeState {
  readonly coordinatorThreadId: ThreadId | null;
  /** When that thread became the coordinator; null when unknown, which counts no lineage. */
  readonly coordinatorSince: IsoDateTime | null;
  /** Released links included: a released thread is never linked again automatically. */
  readonly linkOf: (threadId: ThreadId) => OverseenLink | undefined;
  readonly launchedAlone: (threadId: ThreadId) => boolean;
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

/**
 * The lineage triggers: launched by the coordinator or by a thread it launched.
 * A fork never proves a launch: any caller, the person's own thread or their MCP client, can make
 * one, and the server cannot tell who asked.
 */
export function lineageReason(
  candidate: OverseeCandidate,
  state: OverseeState,
): OverseenReason | null {
  const coordinator = state.coordinatorThreadId;
  if (coordinator === null || candidate.threadId === coordinator) return null;
  if (isPairSeatThreadId(candidate.threadId)) return null;
  if (createdByCoordinatorEra(candidate, state) && candidate.launchedFromThreadId === coordinator)
    return "launched-by-coordinator";
  const launchers = createdByCoordinatorEra(candidate, state)
    ? [
        candidate.relationshipToParent === "fork" ? null : candidate.parentThreadId,
        candidate.delegatedFromThreadId,
      ].filter((id): id is ThreadId => id !== null)
    : [];
  for (const launcher of launchers) {
    if (launcher === coordinator) return "launched-by-coordinator";
    const link = state.linkOf(launcher);
    if (
      link !== undefined &&
      link.releasedAt === null &&
      link.overseerThreadId === coordinator &&
      link.reason === "launched-by-coordinator" &&
      !state.launchedAlone(launcher)
    ) {
      return "launched-by-coordinator";
    }
  }
  return null;
}

/**
 * The link an automatic trigger adds, or null for Chief, when the thread already has one, released
 * or not, or when the coordinator its scope names is unreachable: a later event on the thread tries again.
 */
export function autoLink(
  threadId: ThreadId,
  reason: OverseenReason,
  state: OverseeState & { readonly chiefThreadId: ThreadId | null },
  now: IsoDateTime,
  resolution: Resolution,
): OverseenLink | RemoteOversight | null {
  const coordinator = state.coordinatorThreadId;
  if (
    threadId === coordinator ||
    threadId === state.chiefThreadId ||
    state.linkOf(threadId) !== undefined ||
    resolution.kind === "unreachable" ||
    (resolution.kind === "none" && reason !== "launched-by-coordinator")
  )
    return null;
  if (resolution.kind === "peer")
    return {
      environmentId: resolution.peer.environmentId,
      coordinatorName: resolution.peer.name,
      matchedBy: reason === "launched-by-coordinator" ? "scope" : "dispatch",
      createdAt: now,
      releasedAt: null,
    };
  if (coordinator === null) return null;
  return {
    threadId,
    overseerThreadId: coordinator,
    reason,
    createdAt: now,
    createdBy: "auto",
    releasedAt: null,
  };
}
