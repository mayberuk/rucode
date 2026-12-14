import { assert, describe, it } from "@effect/vitest";

import { createOverrideRateTable, type PricedRecord } from "../../usage/usagePricing.ts";
import { priceTurns, turnPricingInput } from "./SpendMeter.ts";

const rates = createOverrideRateTable({
  "model-a": {
    inputCostPerMillionTokens: 3,
    outputCostPerMillionTokens: 15,
    cacheReadCostPerMillionTokens: 0.3,
    cacheWriteCostPerMillionTokens: 3.75,
  },
  "model-b": { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 5 },
});

const turn = (
  model: string,
  tokens: Partial<PricedRecord["totals"]>,
  reportedCostUsd: number | null = null,
): PricedRecord => ({
  model,
  totals: {
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    ...tokens,
  },
  speed: "standard",
  reportedCostUsd,
});

describe("priceTurns", () => {
  it("prices input and output tokens at the model's per-million rates", () => {
    // 1M input at $3/M + 200k output at $15/M.
    const spend = priceTurns(
      [turn("model-a", { uncachedInputTokens: 1_000_000, outputTokens: 200_000 })],
      rates,
    );
    assert.closeTo(spend.usd, 6, 1e-9);
    assert.strictEqual(spend.unpricedTurns, 0);
  });

  it("prices cache reads and cache writes at their own rates", () => {
    const spend = priceTurns(
      [turn("model-a", { cachedInputTokens: 1_000_000, cacheCreationTokens: 1_000_000 })],
      rates,
    );
    assert.closeTo(spend.usd, 0.3 + 3.75, 1e-9);
  });

  it("sums every turn across models", () => {
    const spend = priceTurns(
      [
        turn("model-a", { uncachedInputTokens: 1_000_000 }),
        turn("model-b", { outputTokens: 2_000_000 }),
        turn("model-a", { outputTokens: 1_000_000 }),
      ],
      rates,
    );
    assert.closeTo(spend.usd, 3 + 10 + 15, 1e-9);
    assert.strictEqual(spend.unpricedTurns, 0);
  });

  it("counts a turn whose model has no price and adds nothing for it", () => {
    const spend = priceTurns(
      [
        turn("model-a", { uncachedInputTokens: 1_000_000 }),
        turn("model-unknown", { uncachedInputTokens: 5_000_000, outputTokens: 5_000_000 }),
      ],
      rates,
    );
    assert.closeTo(spend.usd, 3, 1e-9);
    assert.strictEqual(spend.unpricedTurns, 1);
  });

  it("counts every unpriced turn, not only the first", () => {
    const spend = priceTurns(
      [
        turn("model-unknown", { outputTokens: 1_000_000 }),
        turn("model-a", { outputTokens: 1_000_000 }),
        turn("other-unknown", { outputTokens: 1_000_000 }),
      ],
      rates,
    );
    assert.closeTo(spend.usd, 15, 1e-9);
    assert.strictEqual(spend.unpricedTurns, 2);
  });

  it("does not price a turn from a cost the provider reported when the model has no rate", () => {
    const spend = priceTurns([turn("model-unknown", { outputTokens: 1_000 }, 5)], rates);
    assert.strictEqual(spend.usd, 0);
    assert.strictEqual(spend.unpricedTurns, 1);
  });

  it("is zero for no turns", () => {
    assert.deepStrictEqual(priceTurns([], rates), { usd: 0, unpricedTurns: 0 });
  });
});

describe("turnPricingInput", () => {
  const usage = {
    usageScope: "main_agent",
    usageStatus: "complete",
    hasSubagents: false,
    inputTokens: 1_000,
    cachedInputTokens: 300,
    cacheCreationTokens: 100,
    outputTokens: 50,
  } as const;

  it("splits input into uncached, cached and cache-write tokens", () => {
    assert.deepStrictEqual(turnPricingInput({ turnTokenUsage: usage, model: "model-a" }), {
      model: "model-a",
      totals: {
        uncachedInputTokens: 600,
        cachedInputTokens: 300,
        cacheCreationTokens: 100,
        outputTokens: 50,
        reasoningTokens: 0,
      },
    });
  });

  it("names the model from the usage, then the turn, then the run, else none", () => {
    const run = { modelSelection: { instanceId: "i", model: "from-run" } } as never;
    assert.strictEqual(
      turnPricingInput({ turnTokenUsage: { ...usage, models: ["from-usage"] }, model: "t" })?.model,
      "from-usage",
    );
    assert.strictEqual(
      turnPricingInput({ turnTokenUsage: usage, model: "from-turn" }, run)?.model,
      "from-turn",
    );
    assert.strictEqual(turnPricingInput({ turnTokenUsage: usage }, run)?.model, "from-run");
    assert.strictEqual(turnPricingInput({ turnTokenUsage: usage })?.model, undefined);
  });

  it("returns null for a turn with no usable usage", () => {
    assert.isNull(turnPricingInput({}));
    assert.isNull(turnPricingInput({ turnTokenUsage: { ...usage, usageStatus: "unavailable" } }));
  });
});
