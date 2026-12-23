import {
  isListedThreadLineage,
  type EnvironmentId,
  isProviderNativeSubagentThread,
  type OrchestrationV2ThreadShell,
  type PluginRun,
  type PluginRunAttention,
  type Project,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  backgroundWorkHoldsCompletion,
  backgroundWorkNeedsUserAction,
  monitorHoldsWakeCompletion,
} from "./orchestrationV2PendingBackgroundWork.ts";

export type AgentAwarenessPhase =
  | "starting"
  | "running"
  | "waiting_for_approval"
  | "waiting_for_input"
  | "completed"
  | "failed"
  | "stale";

/** Starts the request id of a question recorded from a final message or a call card. */
const RECORDED_QUESTION_PREFIX = "question:";

export interface SubagentRequestAwareness {
  /** Stable for one wait, so each wait alerts once. */
  readonly requestId: string;
  /** The child's own update time, which moves whenever its request changes. */
  readonly updatedAt: DateTime.Utc;
  /** A card only the user can answer, rather than an approval. */
  readonly waitsForInput?: boolean;
}

/**
 * Turn items that can start or end a subagent's user-only wait: its secret or link card,
 * or a user message that moves past a link card. Filters that drop subagent transcript
 * updates must keep these, or the parent's "Input needed" never appears or never clears.
 */
export const turnItemCanChangeUserWait = (item: { readonly type: string }) =>
  item.type === "secret_request" || item.type === "link_request" || item.type === "user_message";

/**
 * A link card still asks the user after the run that posted it ends. So does a background agent
 * that waits for an approval.
 */
export function requestOutlivesRun(
  thread: Pick<OrchestrationV2ThreadShell, "pendingRuntimeRequest" | "runningSubagentCount">,
): boolean {
  const request = thread.pendingRuntimeRequest;
  if (request === null) return false;
  return (
    request.userOnly === true ||
    (request.kind !== "user_input" && (thread.runningSubagentCount ?? 0) > 0)
  );
}

/**
 * What a T3 subagent or side chat waits on the user for, keyed so each wait alerts once. The
 * coordinator answers child questions, but not user-only cards. A wait only the user can end
 * has no card and outlives the run, so it skips the live-run gate; it is all a side chat sends.
 */
export function subagentUserWait(
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "activityRunStatus"
    | "creationSource"
    | "lineage"
    | "pendingBackgroundTasks"
    | "pendingRuntimeRequest"
    | "runningSubagentCount"
  >,
): { readonly id: string; readonly waitsForInput: boolean } | null {
  const subagent =
    thread.lineage.relationshipToParent === "subagent" && !isProviderNativeSubagentThread(thread);
  if (!subagent && thread.lineage.sideChat !== true) return null;
  const request = thread.pendingRuntimeRequest;
  if (
    subagent &&
    request !== null &&
    request.kind !== "auth_refresh" &&
    (request.kind !== "user_input" || request.userOnly === true) &&
    // The activity run stays set when a follow-up is queued behind a blocked run.
    (thread.activityRunStatus != null || requestOutlivesRun(thread))
  ) {
    return { id: request.id, waitsForInput: request.kind === "user_input" };
  }
  // The newest mark wins, ties by task id, so roster order never changes the wait. The mark time
  // is in the id so a re-mark alerts again; undated marks keep their older id.
  let task: { readonly taskId: string; readonly at: string } | null = null;
  for (const candidate of thread.pendingBackgroundTasks ?? []) {
    if (candidate.needsUserAction !== true) continue;
    const at = candidate.needsUserActionAt ?? "";
    if (task === null || at > task.at || (at === task.at && candidate.taskId > task.taskId)) {
      task = { taskId: candidate.taskId, at };
    }
  }
  if (task === null) return null;
  return {
    id: task.at === "" ? `background:${task.taskId}` : `background:${task.taskId}@${task.at}`,
    waitsForInput: true,
  };
}

export interface AgentAwarenessState {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly projectTitle: string;
  readonly threadTitle: string;
  readonly phase: AgentAwarenessPhase;
  readonly headline: string;
  readonly detail?: string;
  readonly modelTitle: string;
  readonly updatedAt: string;
  readonly deepLink: string;
}

function buildAgentAwarenessDeepLink(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}): string {
  return `/threads/${encodeURIComponent(input.environmentId)}/${encodeURIComponent(input.threadId)}`;
}

export interface RunAttentionAwarenessInput {
  readonly environmentId: EnvironmentId;
  readonly attention: PluginRunAttention;
  readonly run: PluginRun;
  readonly initiativeTitle: string | null;
  readonly projectTitle: string;
}

/** Phone alert state for a run that needs a person or degraded; null for done or when the run has no role thread to open. */
export function projectRunAttentionAwareness(
  input: RunAttentionAwarenessInput,
): AgentAwarenessState | null {
  const { environmentId, attention, run, initiativeTitle, projectTitle } = input;
  if (attention.kind === "done") return null;
  const threadId = attention.threadId ?? currentRunRoleThreadId(run);
  if (threadId === null) return null;
  const needsPerson = attention.kind === "needs-you";
  return {
    environmentId,
    threadId,
    projectTitle,
    threadTitle: `${initiativeTitle ?? run.slug} ${needsPerson ? "needs you" : "degraded"}`,
    phase: "waiting_for_input",
    headline: needsPerson ? "Run needs you" : "Run degraded",
    detail: needsPerson ? "A decision is waiting for you." : "The run reported a problem.",
    modelTitle: run.roles.supervisor.model ?? "Claude",
    updatedAt: attention.at,
    deepLink: buildAgentAwarenessDeepLink({ environmentId, threadId }),
  };
}

function currentRunRoleThreadId(run: PluginRun): ThreadId | null {
  return run.roles.supervisor.threadId ?? run.roles.driver.threadId;
}

export function runNeedsAttention(run: PluginRun): boolean {
  return run.state !== "closed" && (run.needsPersonCount > 0 || run.state === "degraded");
}

export function runAttentionClearedSlugs(
  alertedSlugs: Iterable<string>,
  next: ReadonlyArray<PluginRun>,
): ReadonlyArray<string> {
  const stillNeedAttention = new Set(next.filter(runNeedsAttention).map((run) => run.slug));
  return [...alertedSlugs].filter((slug) => !stillNeedAttention.has(slug));
}

export interface ProjectThreadAwarenessV2Input {
  readonly environmentId: EnvironmentId;
  readonly project: Pick<Project, "title">;
  readonly thread: Pick<
    OrchestrationV2ThreadShell,
    | "activityRunStartedAt"
    | "activityRunStatus"
    | "delegatedFrom"
    | "id"
    | "lineage"
    | "latestRunBackgroundWake"
<<<<<<< HEAD
    | "latestRunCompletedAt"
    | "latestRunQuietWake"
    | "latestRunRequestedAt"
    | "latestRunStartedAt"
=======
    | "latestRunQuiet"
>>>>>>> refs/upstream-sync/pin
    | "latestRunStopRequested"
    | "latestUserAuthoredMessageAt"
    | "modelSelection"
    | "overseenByThreadId"
    | "pendingBackgroundTasks"
    | "pendingRuntimeRequest"
    | "settledOverride"
    | "status"
    | "title"
    | "updatedAt"
  >;
  /** What a live subagent below this thread is waiting on the user for. */
  readonly pendingSubagentRequest?: SubagentRequestAwareness | null;
}

/** Whether the thread waits for the person, not only for a question its coordinator can answer. */
function waitsForPerson(thread: ProjectThreadAwarenessV2Input["thread"]): boolean {
  const request = thread.pendingRuntimeRequest;
  return (
    (request !== null &&
      request.kind !== "auth_refresh" &&
      !request.id.startsWith(RECORDED_QUESTION_PREFIX)) ||
    backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? [])
  );
}

/** Whether the latest run took up the person's own message, not a wake's or another agent's. */
function startedByPerson(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "latestRunBackgroundWake" | "latestRunRequestedAt" | "latestUserAuthoredMessageAt"
  >,
): boolean {
  return (
    thread.latestRunBackgroundWake !== true &&
    thread.latestRunRequestedAt != null &&
    thread.latestUserAuthoredMessageAt != null &&
    !DateTime.isGreaterThan(thread.latestRunRequestedAt, thread.latestUserAuthoredMessageAt)
  );
}

/**
 * Whether the latest run speaks for the thread although a call card is open. A phone shows one
 * state per thread, so only a later failure or a later run of the person's may hide the card.
 */
export function runFollowsCards(
  thread: Pick<
    OrchestrationV2ThreadShell,
    | "activityRunStartedAt"
    | "activityRunStatus"
    | "latestRunBackgroundWake"
    | "latestRunCompletedAt"
    | "latestRunRequestedAt"
    | "latestRunStartedAt"
    | "latestRunStopRequested"
    | "latestUserAuthoredMessageAt"
    | "pendingRuntimeRequest"
    | "status"
  >,
): boolean {
  const request = thread.pendingRuntimeRequest;
  if (request?.callCardsOnly !== true) return false;
  const afterCard = (at: DateTime.Utc | null | undefined) =>
    at != null && DateTime.isGreaterThan(at, request.createdAt);
  if (thread.activityRunStatus != null) {
    return startedByPerson(thread) && afterCard(thread.activityRunStartedAt);
  }
  if (thread.status === "failed") return afterCard(thread.latestRunCompletedAt);
  return (
    thread.status === "completed" &&
    thread.latestRunStopRequested !== true &&
    startedByPerson(thread) &&
    afterCard(thread.latestRunStartedAt)
  );
}

export function projectThreadAwarenessV2(
  input: ProjectThreadAwarenessV2Input,
): AgentAwarenessState | null {
  const { environmentId, project, thread } = input;
  if (!isListedThreadLineage(thread.lineage)) return null;
  const subagentRequest = input.pendingSubagentRequest ?? null;
  if (thread.overseenByThreadId != null && subagentRequest === null && !waitsForPerson(thread)) {
    return null;
  }
  const phase = resolveThreadAwarenessPhaseV2(thread, subagentRequest);
  if (phase === null) {
    return null;
  }
<<<<<<< HEAD
  if (
    phase === "completed" &&
    (thread.latestRunStopRequested === true || thread.latestRunQuietWake === true)
=======
  // A stopped run, or a scheduled check that said nothing, has no result to announce.
  if (
    phase === "completed" &&
    (thread.latestRunStopRequested === true || thread.latestRunQuiet === true)
>>>>>>> refs/upstream-sync/pin
  ) {
    return null;
  }
  // Like a local subagent's, a linked environment's task outcome reaches the user through its parent.
  if (thread.delegatedFrom != null && (phase === "completed" || phase === "failed")) {
    return null;
  }
  // Resolve the phase first so live or waiting work stays visible after settlement.
  const runStatus = thread.activityRunStatus ?? thread.status;
  if (
    thread.settledOverride === "settled" &&
    (phase === "completed" ||
      phase === "failed" ||
      (phase === "running" && runStatus === "completed")) &&
    !backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])
  ) {
    return null;
  }
  const detail =
    phase === "completed"
      ? "Review the completed task."
      : phase === "failed"
        ? "The agent run failed."
        : undefined;
  return {
    environmentId,
    threadId: thread.id,
    projectTitle: project.title,
    threadTitle: thread.title,
    phase,
    headline: headlineForPhase(phase),
    ...(detail === undefined ? {} : { detail }),
    modelTitle: thread.modelSelection.model,
    // A child's request leaves the parent's own timestamp alone. Alerts are
    // keyed by phase and time, so a second wait needs the child's time.
    updatedAt: DateTime.formatIso(
      subagentRequest === null
        ? thread.updatedAt
        : DateTime.max(thread.updatedAt, subagentRequest.updatedAt),
    ),
    deepLink: buildAgentAwarenessDeepLink({ environmentId, threadId: thread.id }),
  };
}

function resolveThreadAwarenessPhaseV2(
  thread: ProjectThreadAwarenessV2Input["thread"],
  subagentRequest: SubagentRequestAwareness | null,
): AgentAwarenessPhase | null {
  const request = runFollowsCards(thread) ? null : thread.pendingRuntimeRequest;
  if (request?.kind === "user_input") return "waiting_for_input";
  if (request !== null && request.kind !== "auth_refresh") return "waiting_for_approval";
  if (backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? [])) {
    return "waiting_for_input";
  }
  // The parent can finish its own turn while a delegated child keeps working,
  // so a child's request outranks the parent's run status.
  if (subagentRequest !== null) {
    return subagentRequest.waitsForInput === true ? "waiting_for_input" : "waiting_for_approval";
  }
  switch (thread.activityRunStatus ?? thread.status) {
    case "preparing":
    case "starting":
      return "starting";
    case "running":
    case "waiting":
      return "running";
    case "completed":
      return backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? []) ||
        monitorHoldsWakeCompletion(thread)
        ? "running"
        : "completed";
    case "failed":
      return "failed";
    case "idle":
    case "queued":
    case "interrupted":
    case "cancelled":
    case "rolled_back":
      return null;
  }
}

function headlineForPhase(phase: AgentAwarenessPhase): string {
  switch (phase) {
    case "starting":
      return "Starting agent";
    case "running":
      return "Agent is working";
    case "waiting_for_approval":
      return "Approval needed";
    case "waiting_for_input":
      return "Waiting for input";
    case "completed":
      return "Agent finished";
    case "failed":
      return "Agent failed";
    case "stale":
      return "Update delayed";
  }
}
