import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { CoordinatorThreadRecord, DispatchRunView } from "@t3tools/contracts/coordinator";
import { budgetState } from "@t3tools/shared/chief/budget";
import { isRunFinished, mergedWorkAt, saysDone } from "@t3tools/shared/coordinator";

type Condition = "nobody" | "unmerged" | "check-twice" | "past-plan" | "spending-faster";
interface Change {
  readonly threadId: ThreadId;
  readonly what: Condition;
  readonly detail: string;
}

export const NOBODY_MS = 10 * 60_000;
const MAX_IDLE_CHECK_DELAY_MS = 6 * 60 * 60_000;
const UNMERGED_MS = 30 * 60_000;
const stopped = new Set(["idle", "completed", "interrupted", "failed", "cancelled", "rolled_back"]);

export type BudgetRecord = CoordinatorThreadRecord & {
  readonly reportedNextExpected?: CoordinatorThreadRecord["nextExpected"];
  readonly watchDueAt?: number | undefined;
  readonly partsKnown?: boolean;
};

export function idleCheckDueAt(at: string | undefined, statedAt: string): number | undefined {
  if (at === undefined) return undefined;
  const dueAt = Date.parse(at);
  return dueAt <= Date.parse(statedAt) + MAX_IDLE_CHECK_DELAY_MS ? dueAt : undefined;
}

/** Names the helpers still spending, to end an alert about money. */
export function stillRunning({ helpers }: Pick<CoordinatorThreadRecord, "helpers">) {
  const running = helpers.value?.running ?? [];
  return running.length === 0 ? "" : `; still running: ${running.join(", ")}`;
}

function conditions(record: BudgetRecord, now: number) {
  const result = new Map<Condition, string>();
  const { status, stage, budget, hold } = record;
  const run = record.run.value;
  if (stage.value?.stage === "ready-to-merge") {
    const requests = record.pullRequests.value ?? [];
    const since = (at: string | null | undefined) =>
      Date.parse(at ?? "") > Date.parse(stage.observedAt);
    // Once something merged after the report, a request linked after it is later work. Before
    // that, the late one may be what was reported: a gate can pass before its request exists.
    const landed = requests.some((pr) => pr.state === "merged" && since(pr.mergedAt));
    const judged = requests.filter((pr) => !(landed && pr.state === "open" && since(pr.linkedAt)));
    const merged =
      judged.some((pr) => pr.state === "merged") && !judged.some((pr) => pr.state === "open");
    if (!merged && now - Date.parse(stage.observedAt) >= UNMERGED_MS) {
      result.set("unmerged", "ready to merge for at least 30 minutes and still unmerged");
    }
  } else if (
    stage.value?.stage !== "paused" &&
    !saysDone(record) &&
    mergedWorkAt(record) === null &&
    record.waitingOn.value === null &&
    record.group !== "needs-you" &&
    (status.value === null || status.value.needs === "nothing") &&
    run?.state !== "open" &&
    (record.idleSince !== undefined
      ? record.idleSince !== null
      : record.health === "failed" ||
        (run?.state === "silent" && run.silenceConfirmed === "gone") ||
        (status.value !== null && stopped.has(status.value.threadStatus)))
  ) {
    const expected = record.reportedNextExpected ?? record.nextExpected;
    const since = Math.max(
      record.watchDueAt ?? -Infinity,
      idleCheckDueAt(expected.value?.dueAt, expected.observedAt) ?? -Infinity,
      ...[
        record.idleSince,
        record.link.createdAt,
        record.lastHeardAt,
        run?.lastRowAt,
        status.value && status.observedAt,
        hold?.until,
      ].flatMap((at) => (at == null ? [] : [Date.parse(at)])),
    );
    if (now - since >= NOBODY_MS)
      result.set("nobody", "nobody has worked on this for at least 10 minutes");
  }
  if (budget !== undefined) {
    const state = budgetState({ ...budget, usedMinutes: budget.activeMinutes });
    const counted =
      record.spend.value?.since === undefined ? "since the chat began" : "on this job";
    const spent = `$${budget.spentUsd.toFixed(2)} spent ${counted}`;
    if (state.pastPlan) {
      const by = [];
      if (state.overMinutes > 0) by.push(`${Math.ceil(state.overMinutes)} min`);
      if (state.overUsd > 0) by.push(`$${state.overUsd.toFixed(2)}`);
      const money = state.overUsd > 0 ? ` (${spent})${stillRunning(record)}` : "";
      result.set("past-plan", `over plan by ${by.join(" and ")}${money}`);
    }
    if (
      state.spendingFaster &&
      budget.highUsd !== null &&
      (record.partsKnown ?? (run !== null || budget.finishedShare > 0))
    ) {
      result.set(
        "spending-faster",
        `${Math.round((100 * budget.spentUsd) / budget.highUsd)}% of budget spent with ${Math.round(100 * budget.finishedShare)}% of parts finished (${spent})${stillRunning(record)}`,
      );
    }
  }
  return result;
}

export function repeatedChecks(previous: DispatchRunView, current: DispatchRunView) {
  if (
    previous.gate?.outcome !== "failed" ||
    current.gate?.outcome !== "failed" ||
    previous.gate.reused ||
    current.gate.reused ||
    previous.outcome === "part-merged" ||
    current.outcome === "part-merged" ||
    previous.part !== current.part ||
    (previous.initiative ?? previous.dir) !== (current.initiative ?? current.dir) ||
    (previous.run === current.run &&
      previous.wave === current.wave &&
      previous.lastRowAt === current.lastRowAt)
  )
    return [];
  const failed = new Set(previous.gate.failed);
  return [...new Set(current.gate.failed)].filter((check) => failed.has(check));
}

export function budgetChanges(
  before: ReadonlyArray<BudgetRecord>,
  after: ReadonlyArray<BudgetRecord>,
  now: number,
): ReadonlyArray<Change> {
  const prior = new Map(before.map((record) => [record.threadId, record]));
  const changes: Change[] = [];
  for (const record of after) {
    if (
      record.helper != null ||
      record.link.reason === "evidence-helper" ||
      record.link.releasedAt !== null ||
      isRunFinished(record) ||
      (record.hold !== null && Date.parse(record.hold.until) > now)
    )
      continue;
    const { threadId } = record;
    const previous = prior.get(threadId);
    const was = previous && conditions(previous, now);
    for (const [what, detail] of conditions(record, now)) {
      if (!was?.has(what)) changes.push({ threadId, what, detail });
    }
    const earlier = previous?.run.value;
    const current = record.run.value;
    if (earlier && current) {
      const checks = repeatedChecks(earlier, current);
      if (checks.length > 0)
        changes.push({
          threadId,
          what: "check-twice",
          detail: `${checks.join(", ")} failed twice in a row in ${current.part}`,
        });
    }
  }
  return changes;
}
