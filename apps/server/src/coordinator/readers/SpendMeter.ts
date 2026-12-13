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
