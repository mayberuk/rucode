import { assert, describe, it } from "@effect/vitest";

import { turnPricingInput } from "./SpendMeter.ts";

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
      wholeTurn: true,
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
