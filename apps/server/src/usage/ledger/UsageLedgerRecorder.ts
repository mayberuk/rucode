// oxlint-disable effecttsgo/node-builtin-import -- Ids are minted with node:crypto's synchronous randomUUID.
import * as NodeCrypto from "node:crypto";

import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as UsageService from "../UsageService.ts";
import { UsageLedgerRecorder, type NoFileRun } from "./noFileRun.ts";
import * as UsageLedgerStore from "./UsageLedgerStore.ts";

export { UsageLedgerRecorder, type NoFileRun };

const DRIVERS = {
  claude: ProviderDriverKind.make("claudeAgent"),
  codex: ProviderDriverKind.make("codex"),
};

// Provider drivers sit above this layer, so it must not depend on AccountRegistry.
const make = Effect.gen(function* () {
  const store = yield* UsageLedgerStore.UsageLedgerStore;
  const usage = yield* UsageService.UsageService;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;

  const price = Effect.fn("UsageLedgerRecorder.price")(function* (run: NoFileRun) {
    if (run.reportedCostUsd !== null) {
      return { costUsd: run.reportedCostUsd, costSource: "providerReported" as const };
    }
    const { input, cacheRead, cacheWrite5m, cacheWrite1h, output, reasoning } = run.tokens;
    const request = {
      driver: DRIVERS[run.provider],
      model: run.model,
      totals: {
        uncachedInputTokens: input,
        cachedInputTokens: cacheRead,
        cacheCreationTokens: cacheWrite5m + cacheWrite1h,
        outputTokens: output,
        reasoningTokens: reasoning,
      },
      // Not in priceTokens' input type, but it spreads its input into the priced record.
      cacheCreation1hTokens: cacheWrite1h,
    };
    const { costUsd, costSource, categoryCostUsd } = yield* usage.priceTokens(request);
    return { costUsd, costSource, categoryCostUsd };
  });

  const recordNoFileRun = Effect.fn("UsageLedgerRecorder.recordNoFileRun")(
    function* (run: NoFileRun) {
      const cost = yield* price(run);
      const accountKey = yield* store.bindingAt(run.providerInstanceId, run.at);
      yield* store.insertRecords([
        {
          provider: run.provider,
          requestId: `rucode:${NodeCrypto.randomUUID()}`,
          at: run.at,
          model: run.model,
          rateModel: null,
          speed: "standard",
          sessionId: null,
          accountKey,
          providerAccountHash: null,
          providerInstanceId: run.providerInstanceId,
          environmentId,
          origin: "sdkResult",
          source: "textGeneration",
          projectId: null,
          threadId: null,
          initiative: null,
          folder: null,
          tokens: run.tokens,
          ...cost,
        },
      ]);
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not record a text generation run", { cause }),
    ),
  );

  return { recordNoFileRun };
});

export const layer = Layer.effect(UsageLedgerRecorder, make);
