import type {
  ServerProviderResetCreditOption,
  ServerProviderUsageLimits,
} from "@t3tools/contracts/providerUsageLimits";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as UsageLedgerStore from "./UsageLedgerStore.ts";

export function clearedWindows(input: {
  readonly credit: Pick<ServerProviderResetCreditOption, "clears"> | null | undefined;
  readonly after: ServerProviderUsageLimits | null | undefined;
}) {
  const clears = input.credit?.clears;
  if (clears !== undefined) {
    return {
      windowIds: clears,
      unnamed: clears.includes("five_hour") && clears.includes("seven_day"),
    };
  }
  const windows = input.after?.unavailable ? [] : (input.after?.windows ?? []);
  const windowIds = windows.filter((window) => window.usedPercent < 100).map((window) => window.id);
  return { windowIds, unnamed: windows.length > 0 && windowIds.length === windows.length };
}

type Store = UsageLedgerStore.UsageLedgerStore["Service"];

export class ConfirmedLimits extends Context.Service<
  ConfirmedLimits,
  {
    readonly record: Store["recordConfirmedLimit"];
    readonly clear: Store["clearConfirmedLimits"];
    readonly list: Store["confirmedLimits"];
  }
>()("t3/usage/ledger/ConfirmedLimits") {}

export class ConfirmedLimitsSlot extends Context.Reference<{
  current: ConfirmedLimits["Service"] | null;
}>("t3/usage/ledger/ConfirmedLimitsSlot", { defaultValue: () => ({ current: null }) }) {}

const make = Effect.gen(function* () {
  const store = yield* UsageLedgerStore.UsageLedgerStore;
  const service = ConfirmedLimits.of({
    record: store.recordConfirmedLimit,
    clear: store.clearConfirmedLimits,
    list: store.confirmedLimits,
  });
  const slot = yield* ConfirmedLimitsSlot;
  const previous = slot.current;
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      slot.current = service;
    }),
    () =>
      Effect.sync(() => {
        slot.current = previous;
      }),
  );
  return service;
});

export const layer = Layer.effect(ConfirmedLimits, make);
