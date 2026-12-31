import { assert, it } from "@effect/vitest";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";

import { usageTestLayer } from "../coordinator/CoordinatorUsage.testkit.ts";
import * as ChiefRpc from "./ChiefRpc.ts";

it.effect("prices a model switch as one uncached write of the whole context", () =>
  Effect.gen(function* () {
    const handlers = yield* ChiefRpc.makeHandlers;
    const cost = (model: string) =>
      handlers[WS_METHODS.chiefSwitchCost]({
        model,
        driver: ProviderDriverKind.make("claudeAgent"),
        contextTokens: 330_000,
      });
    // 330,000 x $3.75 / 1,000,000, the test rate for writing the cache.
    assert.closeTo((yield* cost("model-a")).usd ?? 0, 1.2375, 1e-9);
    assert.deepEqual(yield* cost("unlisted-model"), { usd: null });
  }).pipe(Effect.provide(usageTestLayer)),
);
