import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { UsageService } from "../usage/UsageService.ts";
import { createOverrideRateTable, priceUsage } from "../usage/usagePricing.ts";

/** Per-million-token rates a spend test can compute its expected cost from. */
export const TEST_RATES = {
  "model-a": {
    inputCostPerMillionTokens: 3,
    outputCostPerMillionTokens: 15,
    cacheReadCostPerMillionTokens: 0.3,
    cacheWriteCostPerMillionTokens: 3.75,
  },
} as const;

const rates = createOverrideRateTable(TEST_RATES);

/** A pricing service that prices from `TEST_RATES`, so a model it does not list is unpriced. */
export const usageTestLayer = Layer.mock(UsageService)({
  priceTokens: (input) =>
    Effect.succeed(
      priceUsage(rates, { ...input, speed: input.speed ?? "standard", reportedCostUsd: null }),
    ),
});
