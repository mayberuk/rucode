import { underWay } from "@t3tools/client-runtime/state/chief/view";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  CoordinatorSnapshot,
  CoordinatorThreadRecord,
  OverseenReason,
  RemoteThread,
} from "@t3tools/contracts/coordinator";
import { budgetState } from "@t3tools/shared/chief/budget";

import { showFact, type SettledFeed, type ShownFact } from "./coordinatorView.logic";

export interface PlanMeasure {
  readonly used: number;
  readonly planned: number;
  /** The share of the plan that is left, 0 to 1. */
  readonly left: number;
  readonly over: number;
}

export interface DriverBudget {
  /** In minutes. */
  readonly time: PlanMeasure | null;
  /** In dollars. */
  readonly cost: PlanMeasure | null;
  readonly workLeft: number;
}

export interface Driver {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly name: string;
  /** Null for a thread on a linked machine, which reports only `remote`. */
  readonly record: CoordinatorThreadRecord | null;
  readonly remote: RemoteThread | null;
  readonly troubled: boolean;
  /** Null when the driver has no plan. */
  readonly budget: DriverBudget | null;
  /** How long it has run, set only without a planned time and where something reports it. */
  readonly ranMinutes: number | null;
  readonly spentUsd: number | null;
}

function budgetOf(record: CoordinatorThreadRecord | null): DriverBudget | null {
  const budget = record?.budget;
  if (budget === undefined || (budget.highMinutes === null && budget.highUsd === null)) return null;
  const state = budgetState({
    usedMinutes: budget.activeMinutes,
    highMinutes: budget.highMinutes,
    spentUsd: budget.spentUsd,
    highUsd: budget.highUsd,
    finishedShare: budget.finishedShare,
  });
  const measure = (used: number, planned: number | null, left: number | null, over: number) =>
    planned === null || left === null ? null : { used, planned, left, over };
  return {
    time: measure(budget.activeMinutes, budget.highMinutes, state.timeLeft, state.overMinutes),
    cost: measure(budget.spentUsd, budget.highUsd, state.moneyLeft, state.overUsd),
    workLeft: state.workLeft,
  };
}

/** The coordinator's drivers, in the order `underWay` ranks them. */
export function deskDrivers(
  environmentId: EnvironmentId,
  snapshot: CoordinatorSnapshot,
  now: string,
): ReadonlyArray<Driver> {
  const [workspace] = underWay({
    workspaces: [{ workspaceId: environmentId, environmentId, snapshot }],
    now,
  });
  return (workspace?.items ?? []).map(({ progress, ...item }) => {
    const record =
      item.environmentId === environmentId
        ? (snapshot.threads.find((entry) => entry.threadId === item.threadId) ?? null)
        : null;
    const remote =
      record !== null
        ? null
        : (snapshot.remoteThreads?.find(
            (thread) =>
              thread.environmentId === item.environmentId && thread.threadId === item.threadId,
          ) ?? null);
    const budget = budgetOf(record);
    return {
      ...item,
      record,
      remote,
      budget,
      ranMinutes:
        progress.kind === "running"
          ? progress.minutes
          : budget?.time
            ? null
            : (record?.budget?.activeMinutes ?? null),
      spentUsd:
        record === null
          ? (remote?.spendUsd ?? null)
          : (record.budget?.spentUsd ?? record.spend.value?.usd ?? null),
    };
  });
}

export interface DriverStop {
  /** True while the driver has yet to finish the step it is on. */
  readonly finishing: boolean;
  readonly step: { readonly part: number; readonly parts: number } | null;
}

// Mirrors the server's RUN_BY_COORDINATOR: the stop switch holds no other thread.
const STOPPABLE: ReadonlySet<OverseenReason> = new Set([
  "launched-by-coordinator",
  "dispatch-driver",
  "dispatch-planner",
]);

/** Null while the driver is free to work, or is waiting on a person anyway. */
export function driverStop(
  driver: Driver,
  runState: CoordinatorSnapshot["runState"],
  now: string,
): DriverStop | null {
  const record = driver.record;
  if (record === null || !STOPPABLE.has(record.link.reason)) return null;
  if (runState === undefined || runState === "on") return null;
  if (record.waitingOn.value?.kind === "person" || record.stage.value?.stage === "in-review") {
    return null;
  }
  // The stop switch holds a driver only once its step is over.
  const held =
    record.hold?.setBy === "coordinator" && Date.parse(record.hold.until) > Date.parse(now);
  const phases = record.run.value?.phases;
  return {
    finishing: runState === "stopping" && !held,
    step:
      phases === undefined || phases.total < 2
        ? null
        : { part: Math.min(phases.passed + 1, phases.total), parts: phases.total },
  };
}

export type TodaysSpend =
  | Extract<ShownFact<never>, { kind: "unknown" }>
  | { readonly kind: "known"; readonly usd: number; readonly budgetUsd: number };

export function todaysSpend(feed: SettledFeed, now: Date): TodaysSpend {
  const { spend, spentTodayUsd, profile } = feed.snapshot;
  // A lost server keeps its last reading; a live one that stopped measuring says so.
  if (feed.kind !== "lost" || spend.value === null) {
    const shown = showFact(spend, feed, now);
    if (shown.kind === "unknown") return shown;
  }
  const value = spend.value!;
  return {
    kind: "known",
    usd: spentTodayUsd ?? value.usd,
    budgetUsd: profile?.dailyBudgetUsd ?? value.dailyBudgetUsd,
  };
}
