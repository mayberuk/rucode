import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  UsageTokenTotals,
} from "@t3tools/contracts";

import { priceUsage, type PricedRecord, type RateTable } from "../../usage/usagePricing.ts";

/** Sums the cost of provider turns; a turn whose model has no rate is counted, never priced. */
export function priceTurns(
  turns: ReadonlyArray<PricedRecord>,
  rates: RateTable,
): { readonly usd: number; readonly unpricedTurns: number } {
  let usd = 0;
  let unpricedTurns = 0;
  for (const turn of turns) {
    // A provider-reported cost is not a price: spend is rates times tokens, or unknown.
    const priced = priceUsage(rates, { ...turn, reportedCostUsd: null });
    if (priced.costSource === "unpriced") unpricedTurns++;
    else usd += priced.costUsd;
  }
  return { usd, unpricedTurns };
}

export interface TurnPricingInput {
  /** Undefined when the turn names no model, so it cannot be priced and counts as unpriced. */
  readonly model: string | undefined;
  readonly totals: UsageTokenTotals;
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
  };
}
