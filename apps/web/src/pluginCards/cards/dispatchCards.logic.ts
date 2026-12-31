import {
  DISPATCH_RUN_CHILDREN_PER_PHASE,
  type DispatchPlanCardData,
  type DispatchRunChild,
  type DispatchRunProgressCardData,
  type PluginCardAction,
  type PluginCheckState,
  type PluginStepState,
} from "@t3tools/contracts/pluginCards";
import { mSource, msg, plural, part } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import { phaseNameWithoutNumber } from "../live/board/board.logic";
import { cardAction } from "./shared/cardFormat.logic";

type PlanPhase = DispatchPlanCardData["phases"][number];

export type CardTone = "success" | "destructive" | "warning" | "muted";
export type CheckIconName = "check" | "x" | "history" | "dashed" | "circle" | "minus";

const compareIds = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true });

export function phasesByWave(
  phases: ReadonlyArray<PlanPhase>,
): ReadonlyArray<{ wave: number; phases: ReadonlyArray<PlanPhase> }> {
  const byWave = new Map<number, PlanPhase[]>();
  for (const phase of phases) {
    const group = byWave.get(phase.wave);
    if (group) group.push(phase);
    else byWave.set(phase.wave, [phase]);
  }
  return [...byWave.entries()]
    .toSorted(([a], [b]) => a - b)
    .map(([wave, group]) => ({
      wave,
      phases: group.toSorted((a, b) => compareIds(a.id, b.id)),
    }));
}

export function planSummary(
  data: { readonly phases: ReadonlyArray<PlanPhase> },
  resolve: MessageResolver = mSource,
): string {
  if (data.phases.length === 0) return resolve(msg("No tasks yet"));
  const steps = new Set(data.phases.map((phase) => phase.wave)).size;
  return resolve(
    msg`${plural({ tasks: data.phases.length }, { one: part`${{ tasks: data.phases.length }} task`, other: part`${{ tasks: data.phases.length }} tasks` })} in ${plural({ steps }, { one: part`${{ steps }} step`, other: part`${{ steps }} steps` })}`,
  );
}

export function tierLabel(tier: string): string {
  return tier.charAt(0).toUpperCase() + tier.slice(1);
}

export function isDraftPlan(data: { readonly status: string }): boolean {
  return data.status === "draft";
}

export function phaseStatus(
  status: string,
  resolve: MessageResolver = mSource,
): {
  icon: CheckIconName;
  tone: CardTone;
  label: string;
} {
  switch (status) {
    case "done":
    case "complete":
      return {
        icon: "check",
        tone: "success",
        label: resolve(msg({ context: "status of a check, phase or run" })`Done`),
      };
    case "failed":
      return {
        icon: "x",
        tone: "destructive",
        label: resolve(msg({ context: "status of a check, phase or run" })`Failed`),
      };
    case "running":
    case "executing":
      return checkTone("running", resolve);
    case "pending":
      return checkTone("pending", resolve);
    default:
      return { icon: "minus", tone: "muted", label: status };
  }
}

export function hasPlanFooter(card: {
  readonly actions: ReadonlyArray<PluginCardAction>;
}): boolean {
  return cardAction(card, "request-changes") !== null || cardAction(card, "approve") !== null;
}

export function checkTone(
  state: PluginCheckState,
  resolve: MessageResolver = mSource,
): {
  icon: CheckIconName;
  tone: CardTone;
  label: string;
} {
  switch (state) {
    case "pass":
      return {
        icon: "check",
        tone: "success",
        label: resolve(msg({ context: "status of a check, phase or run" })`Pass`),
      };
    case "fail":
      return {
        icon: "x",
        tone: "destructive",
        label: resolve(msg({ context: "status of a check, phase or run" })`Fail`),
      };
    case "stale":
      return {
        icon: "history",
        tone: "warning",
        label: resolve(msg({ context: "status of a check, phase or run" })`Stale`),
      };
    case "running":
      return {
        icon: "dashed",
        tone: "muted",
        label: resolve(msg({ context: "status of a check, phase or run" })`Running`),
      };
    case "pending":
      return {
        icon: "circle",
        tone: "muted",
        label: resolve(msg({ context: "status of a check, phase or run" })`Pending`),
      };
    case "skipped":
      return {
        icon: "minus",
        tone: "muted",
        label: resolve(msg({ context: "status of a check, phase or run" })`Skipped`),
      };
  }
}

export function runSummary(
  data: Pick<DispatchRunProgressCardData, "phases" | "phasesTotal">,
  resolve: MessageResolver = mSource,
): string {
  const done = data.phases.filter((phase) => phase.state === "done").length;
  return resolve(
    msg`${{ done }} of ${plural({ total: data.phasesTotal }, { one: part`${{ total: data.phasesTotal }} task`, other: part`${{ total: data.phasesTotal }} tasks` })}`,
  );
}

/** A run started without a branch arrives named `wave-N`, which only repeats the step. */
export function runTarget(
  { part: branch, wave: step }: Pick<DispatchRunProgressCardData, "part" | "wave">,
  resolve: MessageResolver = mSource,
): string {
  const label = resolve(msg`step ${{ step }}`);
  return branch === `wave-${step}` ? label : `${branch} · ${label}`;
}

export function taskName(
  { id, name }: { readonly id: string; readonly name: string },
  resolve: MessageResolver = mSource,
): string {
  return phaseNameWithoutNumber(name, Number(id)) || resolve(msg`Task ${{ number: id }}`);
}

type RunOutcome = DispatchRunProgressCardData["outcome"];

// A card with an outcome this build does not know reads as Aborted: showing Running would
// hide a run that has already ended.
export function outcomeLabel(outcome: RunOutcome, resolve: MessageResolver = mSource): string {
  switch (outcome) {
    case "running":
      return resolve(msg({ context: "status of a check, phase or run" })`Running`);
    case "passed":
      return resolve(msg({ context: "status of a check, phase or run" })`Passed`);
    case "failed":
      return resolve(msg({ context: "status of a check, phase or run" })`Failed`);
    default:
      return resolve(msg({ context: "status of a check, phase or run" })`Aborted`);
  }
}

export function outcomeTone(outcome: RunOutcome): CardTone {
  switch (outcome) {
    case "running":
      return "muted";
    case "passed":
      return "success";
    case "failed":
      return "destructive";
    default:
      return "warning";
  }
}

export function settledReason(
  data: Pick<DispatchRunProgressCardData, "outcome" | "reason">,
): string | null {
  if (data.outcome === "running") return null;
  const reason = data.reason?.trim() ?? "";
  return reason === "" ? null : reason;
}

export function attemptLabel(
  attempt: number | null,
  resolve: MessageResolver = mSource,
): string | null {
  return attempt !== null && attempt > 1 ? resolve(msg`attempt ${{ attempt }}`) : null;
}

export function runStepTrailing(
  phase: Pick<DispatchRunProgressCardData["phases"][number], "state" | "attempt">,
  resolve: MessageResolver = mSource,
): string | null {
  const parts = [
    phase.state === "stale" ? resolve(msg("no heartbeat")) : null,
    attemptLabel(phase.attempt, resolve),
  ];
  const label = parts.filter((part) => part !== null).join(" · ");
  return label === "" ? null : label;
}

export function toneClassName(tone: CardTone): string {
  switch (tone) {
    case "destructive":
      return "text-destructive-foreground";
    case "warning":
      return "text-warning-foreground";
    case "success":
      return "text-success-foreground";
    case "muted":
      return "text-secondary-label";
  }
}

const NO_CHILDREN: ReadonlyArray<DispatchRunChild> = [];

export function childrenByPhase(
  children: ReadonlyArray<DispatchRunChild> | undefined,
): ReadonlyMap<string, ReadonlyArray<DispatchRunChild>> {
  const byPhase = new Map<string, DispatchRunChild[]>();
  for (const child of children ?? NO_CHILDREN) {
    const group = byPhase.get(child.phase);
    if (group) group.push(child);
    else byPhase.set(child.phase, [child]);
  }
  return byPhase;
}

/** Children come oldest first; a server that predates the cap sends them all, so the cap applies here too. */
export function visibleChildren(
  children: ReadonlyArray<DispatchRunChild> | undefined,
  hiddenByServer = 0,
): { readonly shown: ReadonlyArray<DispatchRunChild>; readonly hidden: number } {
  const all = children ?? NO_CHILDREN;
  const shown = all.slice(-DISPATCH_RUN_CHILDREN_PER_PHASE);
  return { shown, hidden: hiddenByServer + all.length - shown.length };
}

export function childOverflowLabel(hidden: number, resolve: MessageResolver = mSource): string {
  return resolve(
    msg`${plural(
      { hidden },
      { one: part`${{ hidden }} earlier agent`, other: part`${{ hidden }} earlier agents` },
    )}`,
  );
}

export function isLiveChild(state: PluginStepState): boolean {
  return state === "running" || state === "stale";
}

export function childElapsedMs(
  child: Pick<DispatchRunChild, "state" | "startedAt" | "settledAt">,
  nowMs: number,
): number | null {
  if (child.startedAt === null) return null;
  const end =
    child.settledAt !== null
      ? Date.parse(child.settledAt)
      : isLiveChild(child.state)
        ? nowMs
        : Number.NaN;
  const elapsed = end - Date.parse(child.startedAt);
  return Number.isFinite(elapsed) ? elapsed : null;
}

export function childDotClassName(state: PluginStepState): string {
  switch (state) {
    case "running":
      return "bg-info";
    case "failed":
      return "bg-destructive";
    case "stale":
      return "bg-warning";
    case "done":
    case "pending":
      return "bg-muted-foreground/40";
  }
}

export function childStateLabel(
  state: PluginStepState,
  resolve: MessageResolver = mSource,
): string {
  switch (state) {
    case "done":
      return resolve(msg({ context: "status of a check, phase or run" })`Done`);
    case "failed":
      return resolve(msg({ context: "status of a check, phase or run" })`Failed`);
    case "running":
      return resolve(msg({ context: "status of a check, phase or run" })`Running`);
    case "pending":
      return resolve(msg({ context: "status of a check, phase or run" })`Pending`);
    case "stale":
      return resolve(msg({ context: "status of a check, phase or run" })`Not responding`);
  }
}

export function childRoleLabel(role: DispatchRunChild["role"], resolve: MessageResolver = mSource) {
  switch (role) {
    case "executor":
      return resolve(msg("Executor"));
    case "reviewer":
      return resolve(msg("Reviewer"));
    case "fixer":
      return resolve(msg("Fixer"));
    case "judge":
      return resolve(msg("Judge"));
    default:
      return resolve(msg("Agent"));
  }
}

export function childTurnsLabel(turns: number, resolve: MessageResolver = mSource): string {
  return resolve(
    msg`${plural({ turns }, { one: part`${{ turns }} turn`, other: part`${{ turns }} turns` })}`,
  );
}
