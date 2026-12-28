import type {
  EnvironmentId,
  PluginInitiativeBoard,
  PluginInitiativeHeadline,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages, part as gtPart, plural } from "gt-react";
import { CloudOffIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { formatElapsedDurationLabel } from "~/timestampFormat";

import { useAgentModelCatalog } from "../agentModels.logic";
import { useBoardEnvironments } from "../liveAtoms";
import {
  currentStage,
  headlineWithoutDecisions,
  nextBranchStopped,
  partTitle,
  runStartsNext,
  spendValue,
  stageAwaitingApproval,
} from "./board.logic";
import { PartsBar, RunningNow, RunsSoFar } from "./InitiativeSummary";

export interface OpenDecisions {
  readonly count: number;
  readonly oldestPart: string | null;
}

function headlineText(
  board: PluginInitiativeBoard,
  headline: PluginInitiativeHeadline,
  decisions: OpenDecisions,
  chatKnown: boolean,
  gt: ReturnType<typeof useGT>,
): string {
  switch (headline.kind) {
    case "closed":
      return gt`This initiative is closed.`;
    case "needs-you":
      return decisions.oldestPart === null
        ? gt`${plural({ count: decisions.count }, { "=1": "A decision needs your answer.", other: gtPart`${{ count: decisions.count }} decisions need your answer.` })}`
        : gt`${plural({ count: decisions.count }, { "=1": gtPart`A decision from ${{ part: decisions.oldestPart }} needs your answer.`, other: gtPart`${{ count: decisions.count }} decisions need your answer, the oldest from ${{ part: decisions.oldestPart }}.` })}`;
    case "failing": {
      const part = partTitle(board, headline.part);
      return headline.failedChecks === 0
        ? gt`${{ part }} failed its gate.`
        : gt`${{ part }} failed its gate with ${plural({ count: headline.failedChecks }, { "=1": "one failing check", other: gtPart`${{ count: headline.failedChecks }} failing checks` })}.`;
    }
    case "gating":
      return gt`${{ part: partTitle(board, headline.part) }} is running its gate.`;
    case "running": {
      const part = partTitle(board, headline.part);
      const running =
        headline.phase === null
          ? gt`${{ part }} is running.`
          : gt`${{ part }} is on task ${{ index: headline.phase.index }} of ${{ total: headline.phase.total }}.`;
      return headline.nextPart === null || nextBranchStopped(board, headline.nextPart)
        ? running
        : gt`${{ running }} ${{ next: partTitle(board, headline.nextPart) }} is next.`;
    }
    case "waiting": {
      const stage = stageAwaitingApproval(board);
      if (stage !== null) return gt`Approve stage ${{ stage }} in the initiative's chat.`;
      if (headline.nextPart === null) return gt`Waiting for the next stage to open.`;
      const part = partTitle(board, headline.nextPart);
      if (nextBranchStopped(board, headline.nextPart)) {
        return chatKnown
          ? gt`${{ part }} started but isn't running. Open the initiative's chat to go on.`
          : gt`${{ part }} started but isn't running.`;
      }
      return runStartsNext(board, headline.nextPart)
        ? gt`${{ part }} starts next.`
        : gt`${{ part }} is next.`;
    }
    case "done":
      return gt`Every branch is settled.`;
  }
}

export function BoardHeader({
  environmentId,
  board,
  decisions,
  answered,
  now,
  paused,
}: {
  readonly environmentId: EnvironmentId;
  readonly board: PluginInitiativeBoard;
  readonly decisions: OpenDecisions;
  readonly answered: ReadonlySet<string>;
  readonly now: string;
  readonly paused: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const catalog = useAgentModelCatalog(environmentId);
  const nowMs = Date.parse(now);
  const started =
    board.startedAt === null ? "" : formatElapsedDurationLabel(board.startedAt, nowMs, m);
  const updated = formatElapsedDurationLabel(board.asOf, nowMs, m);
  const justNow = gt`just now`;
  const stage = currentStage(board);
  const merged = board.waves.reduce(
    (count, { parts }) => count + parts.filter(({ status }) => status === "merged").length,
    0,
  );
  const spend = spendValue(board.spend) ?? gt`Spend unknown`;
  const beforeSpend = [
    stage === null
      ? null
      : stage.total === null
        ? gt`Stage ${{ current: stage.number }}`
        : gt`Stage ${{ current: stage.number }} of ${{ total: stage.total }}`,
    gt`${{ merged }} of ${{ total: board.parts.total }} merged`,
  ]
    .filter(Boolean)
    .join(" · ");
  const afterSpend = [
    started === ""
      ? null
      : started === justNow
        ? gt`started just now`
        : gt`started ${{ age: started }} ago`,
    updated === ""
      ? null
      : updated === justNow
        ? gt`updated just now`
        : gt`updated ${{ age: updated }} ago`,
  ]
    .filter(Boolean)
    .join(" · ");
  const agents = board.agents;
  const chatThreadId = useBoardEnvironments([environmentId])
    .find((environment) => environment.environmentId === environmentId)
    ?.state?.initiatives.find(({ slug }) => slug === board.slug)?.orchestratorThreadId;
  const headline =
    board.headline.kind === "needs-you" && decisions.count === 0
      ? headlineWithoutDecisions(board)
      : board.headline;
  const continuesInChat =
    headline.kind === "waiting" &&
    (stageAwaitingApproval(board) !== null || nextBranchStopped(board, headline.nextPart));

  return (
    <header className="flex flex-col gap-3 px-2.5">
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <h2 className="text-sm leading-relaxed font-medium text-foreground">
            {headlineText(board, headline, decisions, chatThreadId != null, gt)}
          </h2>
          {continuesInChat && chatThreadId ? (
            <Button
              variant="outline"
              size="xs"
              render={
                <Link
                  to="/$environmentId/$threadId"
                  params={{ environmentId, threadId: chatThreadId }}
                />
              }
            >
              {gt`Open chat`}
            </Button>
          ) : null}
        </div>
        <p className="text-xs text-muted-foreground tabular-nums">
          {beforeSpend} · {spend}
          {afterSpend === "" ? null : ` · ${afterSpend}`}
        </p>
        {paused ? (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <CloudOffIcon aria-hidden className="size-3.5 shrink-0" />
            {updated === justNow
              ? gt`Updates paused: showing the board as of just now`
              : updated === ""
                ? gt`Updates paused: showing the last board`
                : gt`Updates paused: showing the board as of ${{ age: updated }} ago`}
          </p>
        ) : null}
      </div>
      <div className="flex max-w-2xl flex-col gap-2.5 empty:hidden">
        <PartsBar board={board} answered={answered} paused={paused} />
        {agents ? (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <RunningNow running={agents.running} waves={board.waves} catalog={catalog} />
            {agents.soFar === null ? null : <RunsSoFar soFar={agents.soFar} catalog={catalog} />}
          </div>
        ) : null}
      </div>
    </header>
  );
}
