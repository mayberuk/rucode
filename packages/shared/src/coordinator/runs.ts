import type { CoordinatorStage, CoordinatorThreadRecord } from "@t3tools/contracts/coordinator";

export const isRunFinished = (
  record: Pick<CoordinatorThreadRecord, "settledAt" | "stage">,
): boolean => {
  const stage = record.stage.value;
  // Dispatch calls a stage done when one part merges, which does not end the driver's work.
  return record.settledAt != null || (stage?.stage === "done" && stage.stageSource !== "dispatch");
};

/** Stages that say nobody works on it now, so they do not expire while the chat is idle. */
export const holdsStage = (
  stage: CoordinatorStage | null | undefined,
): stage is "done" | "blocked" | "paused" =>
  stage === "done" || stage === "blocked" || stage === "paused";

/** Its last word is that it is done, whether or not the evidence for that was found. */
export const saysDone = ({
  stage,
  stageClaim,
}: Pick<CoordinatorThreadRecord, "stage" | "stageClaim">): boolean =>
  isRunFinished({ stage }) ||
  (stageClaim?.stage === "done" && Date.parse(stageClaim.at) >= Date.parse(stage.observedAt));

/**
 * When the last request of an idle chat merged, or null while its work goes on. A driver can merge
 * one part and start the next, so a stage or wait it told after that merge outranks the merge.
 * Dispatch records "done" for a merged part just after the merge, which is no later stage.
 */
export const mergedWorkAt = (
  record: Pick<CoordinatorThreadRecord, "pullRequests" | "stage" | "stageClaim" | "waitingOn">,
): string | null => {
  const requests = record.pullRequests.value ?? [];
  const last = requests
    .flatMap(({ mergedAt }) => mergedAt ?? [])
    .sort((a, b) => Date.parse(a) - Date.parse(b))
    .at(-1);
  if (last === undefined || requests.some(({ state }) => state === "open")) return null;
  const after = (at: string) => Date.parse(at) > Date.parse(last);
  if (record.waitingOn.value !== null && after(record.waitingOn.observedAt)) return null;
  const partDone = record.stage.value?.stage === "done";
  return after(record.stage.observedAt) && !partDone && !saysDone(record) ? null : last;
};
