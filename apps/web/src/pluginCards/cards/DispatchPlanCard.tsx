import { useGT, useMessages } from "gt-react";

import { PlanEstimateCard, usePlanCard } from "~/components/plan/PlanEstimateCard";
import { matchesDispatchPlan } from "~/components/plan/planCard.logic";
import { Badge } from "~/components/ui/badge";
import { PluginCardShell } from "../core/PluginCardShell";
import type { PluginCardRendererProps } from "../core/types";
import {
  hasPlanFooter,
  isDraftPlan,
  phaseStatus,
  phasesByWave,
  planSummary,
  taskName,
  tierLabel,
} from "./dispatchCards.logic";
import { CardStatusLabel } from "./shared/CardStatusLabel";
import { PluginCardActionButton } from "./shared/PluginCardActionButton";
import { withUniqueKeys } from "./shared/cardFormat.logic";

export function DispatchPlanCard({
  card,
  environmentId,
  threadRef,
}: PluginCardRendererProps<"dispatch.plan">) {
  const gt = useGT();
  const messages = useMessages();
  const data = card.data;
  const showStatus = !isDraftPlan(data);
  const plan = usePlanCard(
    environmentId,
    threadRef.threadId,
    // Past draft there is nothing left to start unless this plan's Start was already pressed.
    (state) =>
      matchesDispatchPlan(state, data) && (isDraftPlan(data) || state.start.state !== "idle"),
  );
  const startState = plan.tied?.start.state;
  const awaitsDecision =
    startState === undefined || startState === "idle" || startState === "stopped";
  return (
    <PluginCardShell
      label={gt({ context: "noun, an agent's work plan" })`Plan`}
      title={
        <span className="inline-flex min-w-0 items-center gap-x-3">
          <span className="shrink-0">{gt({ context: "noun, an agent's work plan" })`Plan`}</span>
          <span className="min-w-0 truncate font-mono font-normal">{data.task}</span>
          <span className="shrink-0 font-normal text-muted-foreground">
            {planSummary(data, messages)}
          </span>
        </span>
      }
    >
      {plan.shown ? (
        <div className="px-3 pb-2.5">
          <PlanEstimateCard environmentId={environmentId} plan={plan} />
        </div>
      ) : null}
      {plan.tied !== null ? null : (
        <div className="flex flex-col gap-3 px-3 pb-2.5">
          {phasesByWave(data.phases).map((group) => (
            <div key={group.wave}>
              <h4 className="mb-1 text-xs font-medium text-muted-foreground">
                {gt`Step ${{ step: group.wave }}`}
              </h4>
              <ul>
                {withUniqueKeys(group.phases, (phase) => phase.id).map(({ key, item: phase }) => (
                  <li key={key} className="flex items-center gap-2 py-1 text-sm">
                    <span className="min-w-0 truncate text-foreground/85">
                      {taskName(phase, messages)}
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground">
                      {tierLabel(phase.tier)}
                    </span>
                    {phase.risk ? (
                      <Badge variant="warning" size="sm">
                        {gt({ context: "badge on a plan phase marked risky" })`Risk`}
                      </Badge>
                    ) : null}
                    {showStatus ? (
                      <span className="ml-auto shrink-0 text-xs">
                        <CardStatusLabel {...phaseStatus(phase.status, messages)} />
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
      {awaitsDecision && hasPlanFooter(card) ? (
        <div className="flex justify-end gap-2 px-3 pb-2.5">
          <PluginCardActionButton
            card={card}
            actionId="request-changes"
            threadRef={threadRef}
            variant="outline"
            size="sm"
          />
          {plan.tied !== null ? null : (
            <PluginCardActionButton
              card={card}
              actionId="approve"
              threadRef={threadRef}
              variant="default"
              size="sm"
            />
          )}
        </div>
      ) : null}
    </PluginCardShell>
  );
}
