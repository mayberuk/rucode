import type {
  DispatchInitiativeCardData,
  PluginInitiativeBoard,
  PluginInitiativePart,
  PluginInitiativeWave,
} from "@t3tools/contracts/pluginCards";
import { mSource, msg, part as gtPart, plural } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import { phaseSummary, stepSummary } from "../live/board/board.logic";
import type { InitiativeBoardView } from "../live/liveAtoms";

type ProgressState = "merged" | "active" | "failed" | "waiting" | "backlog";

export interface InitiativeCardBranch {
  readonly id: string;
  readonly title: string;
  readonly state: string;
  readonly failed: boolean;
  readonly detail: string | null;
  readonly gateDetail: string | null;
}

export interface InitiativeCardStage {
  readonly number: number;
  readonly label: string;
  readonly state:
    | NonNullable<PluginInitiativeWave["stage"]>["state"]
    | PluginInitiativeWave["state"];
  readonly summary: string;
  readonly cells: ReadonlyArray<{
    readonly id: string;
    readonly state: ProgressState;
    readonly label: string;
  }>;
  readonly rows: readonly InitiativeCardBranch[];
}

export interface ReadyInitiativeCard {
  readonly mode: "review" | "running" | "done";
  readonly board: PluginInitiativeBoard;
  readonly stages: readonly InitiativeCardStage[];
  readonly activeStage: number | null;
  readonly showApproval: boolean;
  readonly merged: number;
  readonly total: number;
  readonly allMerged: boolean;
  readonly mergedLabel: string;
}

type InitiativeCardModel = ReadyInitiativeCard | { readonly mode: "loading" | "unavailable" };

function progressState(part: PluginInitiativePart, backlog: boolean): ProgressState {
  switch (part.status) {
    case "merged":
      return "merged";
    case "gate-fail":
      return "failed";
    case "running":
    case "gating":
    case "gate-pass":
    case "mr-open":
      return "active";
    default:
      return backlog ? "backlog" : "waiting";
  }
}

function branchState(
  part: PluginInitiativePart,
  review: boolean,
  backlog: boolean,
  resolve: MessageResolver,
): string {
  const drafting = part.status === "planned" || part.status === "briefed";
  if (review) return drafting ? resolve(msg("Plan drafting")) : resolve(msg("Plan written"));
  switch (part.status) {
    case "merged":
      return resolve(msg("Merged"));
    case "gate-fail":
      return resolve(msg("Gate failed"));
    case "running": {
      const step = stepSummary(part.phases);
      return step === null
        ? resolve(msg("Running"))
        : resolve(msg`Running · step ${{ current: step.current }} of ${{ total: step.total }}`);
    }
    case "gating":
    case "gate-pass":
    case "mr-open":
      return resolve(msg("Running"));
    case "specced":
    case "queued":
      return resolve(msg("Plan written"));
    case "briefed":
    case "planned":
      return backlog || part.status === "briefed"
        ? resolve(msg("Plan drafting"))
        : resolve(msg("Planned"));
  }
}

function branchDetail(
  { repo, plan }: PluginInitiativePart,
  resolve: MessageResolver,
): string | null {
  const detail = repo ? [repo] : [];
  if (plan !== undefined) {
    const { tasks, steps, risky } = plan;
    detail.push(
      resolve(
        msg`${plural({ tasks }, { one: gtPart`${{ tasks }} task`, other: gtPart`${{ tasks }} tasks` })}`,
      ),
      resolve(
        msg`${plural({ steps }, { one: gtPart`${{ steps }} step`, other: gtPart`${{ steps }} steps` })}`,
      ),
    );
    if (risky > 0) detail.push(resolve(msg`${{ risky }} risky`));
  }
  return detail.length === 0 ? null : detail.join(" · ");
}

function gateDetail(part: PluginInitiativePart, resolve: MessageResolver): string | null {
  const check = part.gate?.checks.find(({ state }) => state === "fail");
  const summary = check?.summary || check?.id;
  const { attempt } = phaseSummary(part.phases);
  if (attempt === null) return summary ?? null;
  return summary === undefined
    ? resolve(msg`Attempt ${{ attempt }}`)
    : resolve(msg`${{ summary }} · attempt ${{ attempt }}`);
}

function stageSummary(
  wave: PluginInitiativeWave,
  merged: number,
  resolve: MessageResolver,
): string {
  const {
    stage,
    parts: { length: total },
  } = wave;
  if (merged < total && stage?.state !== "merged") {
    if (stage?.approval?.actor === "coordinator") {
      return resolve(
        msg`${plural({ total }, { one: gtPart`${{ total }} branch`, other: gtPart`${{ total }} branches` })} · plans approved by the coordinator`,
      );
    }
    if (stage?.state === "drafting" || stage?.state === "backlog") {
      return resolve(
        msg`${plural({ total }, { one: gtPart`${{ total }} branch`, other: gtPart`${{ total }} branches` })} · plans drafting`,
      );
    }
  }
  return resolve(msg`${{ merged }} of ${{ total }} merged`);
}

export function initiativeCardModel(
  data: DispatchInitiativeCardData,
  { status, board }: InitiativeBoardView,
  resolve: MessageResolver = mSource,
): InitiativeCardModel {
  if (status === "loading") return { mode: "loading" };
  if (status === "unavailable" || board === null) return { mode: "unavailable" };

  const waves = board.waves.toSorted((a, b) => a.number - b.number);
  const hasStages = waves.some(({ stage }) => stage !== undefined);
  const reviewStage = waves.find(
    ({ number, stage }) => number === data.reviewStage && stage?.state === "review",
  );
  const stages = waves.map((wave): InitiativeCardStage => {
    const { number, parts, stage } = wave;
    const review = !board.closed && wave === reviewStage;
    const label = resolve(msg`Stage ${{ number }} in the initiative`);
    const branches = parts.map((part) => {
      const backlog = hasStages && part.backlog !== undefined;
      const progress = progressState(part, backlog);
      const title = part.title || part.id;
      const state = branchState(part, review, backlog, resolve);
      const failed = !review && progress === "failed";
      return {
        cell: { id: part.id, state: progress, label: resolve(msg`${{ title }} · ${{ state }}`) },
        row: {
          id: part.id,
          title,
          state,
          failed,
          detail: branchDetail(part, resolve),
          gateDetail: failed ? gateDetail(part, resolve) : null,
        },
      };
    });
    const cells = branches.map(({ cell }) => cell);
    return {
      number,
      label,
      state: stage?.state ?? wave.state,
      summary: stageSummary(wave, cells.filter(({ state }) => state === "merged").length, resolve),
      cells,
      rows: branches.map(({ row }) => row),
    };
  });
  const cells = stages.flatMap((stage) => stage.cells);
  const merged = cells.filter(({ state }) => state === "merged").length;
  const total = cells.length;
  const allMerged = total > 0 && merged === total;
  const done = board.closed || (allMerged && reviewStage === undefined);
  const mode = done ? "done" : reviewStage ? "review" : "running";
  const lowestUnmerged = waves.find(({ stage, parts }) =>
    stage === undefined
      ? parts.some(({ status }) => status !== "merged")
      : stage.state !== "merged",
  );
  const activeStage = done
    ? null
    : (reviewStage?.number ?? (hasStages ? lowestUnmerged?.number : board.currentWave) ?? null);
  const approval = reviewStage?.stage;
  return {
    mode,
    board,
    stages,
    activeStage,
    showApproval: mode === "review" && approval?.needsPerson === true && approval.approval === null,
    merged,
    total,
    allMerged,
    mergedLabel: resolve(msg`${{ merged }} of ${{ total }} merged`),
  };
}
