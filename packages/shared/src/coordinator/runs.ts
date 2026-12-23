import type { CoordinatorThreadRecord } from "@t3tools/contracts";

export const isRunFinished = (
  record: Pick<CoordinatorThreadRecord, "settledAt" | "stage">,
): boolean => {
  const stage = record.stage.value;
  // Dispatch calls a stage done when one part merges, which does not end the driver's work.
  return record.settledAt != null || (stage?.stage === "done" && stage.stageSource !== "dispatch");
};
