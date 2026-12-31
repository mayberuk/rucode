import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { forkParked } from "../../serverActivation.ts";
import * as UsageLedgerStore from "./UsageLedgerStore.ts";

const SAMPLED_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set([
  ProviderDriverKind.make("claudeAgent"),
  ProviderDriverKind.make("codex"),
]);
const MIN_SAMPLE_GAP_MS = Duration.toMillis(Duration.minutes(1));
// How long the ledger keeps samples, so this reaches any stored one.
const SAMPLE_LOOKBACK = Duration.days(35);

export class UsageLimitSampler extends Context.Service<
  UsageLimitSampler,
  {
    readonly record: (providers: ReadonlyArray<ServerProvider>) => Effect.Effect<void>;
  }
>()("t3/usage/ledger/UsageLimitSampler") {}

const make = Effect.gen(function* () {
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const store = yield* UsageLedgerStore.UsageLedgerStore;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  // Keyed by account and window: two instances of one account read the same allowance.
  const newest = new Map<string, UsageLedgerStore.LedgerLimitSample>();

  const record = Effect.fn("UsageLimitSampler.record")(
    function* (providers: ReadonlyArray<ServerProvider>) {
      const now = yield* DateTime.now;
      const fresh = new Map<string, UsageLedgerStore.LedgerLimitSample>();
      for (const provider of providers) {
        const limits = provider.usageLimits;
        if (!SAMPLED_DRIVERS.has(provider.driver) || !limits || limits.unavailable) continue;
        const accountKey = yield* store.bindingAt(provider.instanceId, now);
        if (accountKey === null) continue;
        // When the limits were read, so a cached reading published again is not dated as new.
        const observedAt = DateTime.makeUnsafe(limits.checkedAt);
        for (const window of limits.windows) {
          const key = `${accountKey}\0${window.id}`;
          const resetsAt =
            window.resetsAt === undefined ? null : DateTime.makeUnsafe(window.resetsAt);
          let last = fresh.get(key) ?? newest.get(key);
          if (last === undefined) {
            last = (yield* store.limitSamples({
              accountKey,
              windowId: window.id,
              since: DateTime.subtractDuration(observedAt, SAMPLE_LOOKBACK),
            })).at(-1);
            if (last !== undefined) newest.set(key, last);
          }
          if (
            last &&
            ((last.usedPercent === window.usedPercent &&
              last.resetsAt?.epochMilliseconds === resetsAt?.epochMilliseconds) ||
              observedAt.epochMilliseconds - last.observedAt.epochMilliseconds < MIN_SAMPLE_GAP_MS)
          ) {
            continue;
          }
          fresh.set(key, {
            accountKey,
            windowId: window.id,
            ...(window.modelIds || window.providerIds ? {} : { kind: window.kind }),
            observedAt,
            usedPercent: window.usedPercent,
            resetsAt,
            environmentId,
          });
        }
      }
      if (fresh.size === 0) return;
      yield* store.insertLimitSamples([...fresh.values()]);
      for (const [key, sample] of fresh) newest.set(key, sample);
    },
    Effect.catchCause((cause) => Effect.logWarning("Could not sample usage limits", { cause })),
  );

  yield* registry.streamChanges.pipe(Stream.runForEach(record), forkParked);

  return UsageLimitSampler.of({ record });
});

export const layer = Layer.effect(UsageLimitSampler, make);
