import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

export function isSameSwitchTarget(
  selection: Pick<ModelSelection, "instanceId" | "model">,
  other: Pick<ModelSelection, "instanceId" | "model">,
): boolean {
  return selection.instanceId === other.instanceId && selection.model === other.model;
}

/** How the compaction that `messageId` asked for ended, or "waiting" while it has not. */
export function compactionOutcome(
  messageId: MessageId,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "userMessageId" | "status">>,
  items: ReadonlyArray<{
    readonly item: Pick<OrchestrationV2TurnItem, "type" | "runId" | "status">;
  }>,
): "waiting" | "done" | "failed" {
  const run = runs.find((candidate) => candidate.userMessageId === messageId);
  if (run === undefined) return "waiting";
  const stopped = items.some(
    ({ item }) =>
      item.type === "compaction" &&
      item.runId === run.id &&
      (item.status === "failed" || item.status === "interrupted" || item.status === "cancelled"),
  );
  if (stopped) return "failed";
  if (run.status === "completed") return "done";
  return run.status === "failed" ||
    run.status === "interrupted" ||
    run.status === "cancelled" ||
    run.status === "rolled_back"
    ? "failed"
    : "waiting";
}
