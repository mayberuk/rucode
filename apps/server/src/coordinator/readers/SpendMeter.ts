import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { UsageTokenTotals } from "@t3tools/contracts/usage";

export interface TurnPricingInput {
  /** Undefined when the turn names no model, so it cannot be priced and counts as unpriced. */
  readonly model: string | undefined;
  readonly totals: UsageTokenTotals;
  readonly wholeTurn: true;
}

/** What to price for one provider turn, or null when the turn carries no token usage. */
export function turnPricingInput(
  turn: Pick<OrchestrationV2ProviderTurn, "turnTokenUsage" | "model">,
  run?: Pick<OrchestrationV2Run, "modelSelection">,
): TurnPricingInput | null {
  const usage = turn.turnTokenUsage;
  if (usage === undefined || usage.usageStatus === "unavailable") return null;
  const inputTokens = usage.inputTokens ?? 0;
  const cachedInputTokens = usage.cachedInputTokens ?? 0;
  const cacheCreationTokens = usage.cacheCreationTokens ?? 0;
  return {
    model: usage.models?.[0] ?? turn.model ?? run?.modelSelection.model,
    totals: {
      uncachedInputTokens: Math.max(0, inputTokens - cachedInputTokens - cacheCreationTokens),
      cachedInputTokens,
      cacheCreationTokens,
      outputTokens: usage.outputTokens ?? 0,
      reasoningTokens: usage.reasoningTokens ?? 0,
    },
    wholeTurn: true,
  };
}
