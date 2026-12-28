import type {
  OrchestrationV2AppThread,
  OverseenLink,
  OverseenReason,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";

/** The oversight reasons that mean an agent runs the thread, not a person. */
export const RUN_BY_COORDINATOR: ReadonlySet<OverseenReason> = new Set([
  "launched-by-coordinator",
  "dispatch-driver",
  "dispatch-planner",
]);

type ThreadOrigin = Pick<OrchestrationV2AppThread, "id" | "createdBy" | "launchedFrom">;

/** The coordinator's own thread, or one it launched or oversees as an agent's run. */
export function isCoordinatorRunThread(
  thread: ThreadOrigin,
  coordinatorThreadId: ThreadId | null,
  link: Pick<OverseenLink, "reason" | "releasedAt"> | undefined,
): boolean {
  if (coordinatorThreadId !== null && thread.id === coordinatorThreadId) return true;
  if (thread.createdBy !== "agent") return false;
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
