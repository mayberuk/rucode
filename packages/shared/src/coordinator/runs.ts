import type { CoordinatorThreadRecord } from "@t3tools/contracts";

export const isRunFinished = (
  record: Pick<CoordinatorThreadRecord, "settledAt" | "stage">,
): boolean => {
  const stage = record.stage.value;
  return record.settledAt != null || (stage?.stage === "done" && stage.stageSource !== "dispatch");
};
