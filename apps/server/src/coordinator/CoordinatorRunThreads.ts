import type {
  OrchestrationV2AppThread,
  OverseenLink,
  OverseenReason,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";

/** The link reasons that mean an agent is doing a run: the stop switch and daily budget count these. */
export const RUN_BY_COORDINATOR: ReadonlySet<OverseenReason> = new Set([
  "launched-by-coordinator",
  "dispatch-driver",
  "dispatch-planner",
]);

/**
 * Whether the coordinator runs a chat it follows. A person's chat (one they marked or started, or
 * wrote in before the link) stays theirs unless they hand it over themselves: a coordinator can
 * record "marked-by-person" too, so only who made the link proves the hand-over.
 */
export const runsFollowedChat = (
  link: Pick<OverseenLink, "createdBy">,
  isPersonsChat: boolean,
): boolean => link.createdBy === "person" || !isPersonsChat;

type ThreadOrigin = Pick<OrchestrationV2AppThread, "id" | "createdBy" | "launchedFrom">;

/** The coordinator's own thread, or one it launched or oversees as an agent's run. */
export function isCoordinatorRunThread(
  thread: ThreadOrigin,
  coordinatorThreadId: ThreadId | null,
  link: Pick<OverseenLink, "reason" | "releasedAt"> | undefined,
  isPersonsChat: boolean,
): boolean {
  if (coordinatorThreadId !== null && thread.id === coordinatorThreadId) return true;
  if (thread.createdBy !== "agent" || isPersonsChat) return false;
  if (link !== undefined) {
    return (
      coordinatorThreadId !== null &&
      link.releasedAt === null &&
      RUN_BY_COORDINATOR.has(link.reason)
    );
  }
  // A linked machine's coordinator runs it, whether or not this machine has one.
  if (thread.launchedFrom?.coordinates === true) return true;
  // A thread the coordinator launched as a new top-level thread has no link at its first start.
  return coordinatorThreadId !== null && thread.launchedFrom?.threadId === coordinatorThreadId;
}

/**
 * Provider adapters are built below the coordinator, so they ask it through this slot, which the
 * registry fills. Null means no registry is running.
 */
export class CoordinatorRunThreadsSlot extends Context.Reference<{
  current: ((thread: ThreadOrigin) => boolean) | null;
}>("t3/coordinator/CoordinatorRunThreadsSlot", { defaultValue: () => ({ current: null }) }) {}
