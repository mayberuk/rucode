import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AccountKey } from "@t3tools/contracts/accounts";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as ConfirmedLimits from "./ConfirmedLimits.ts";
import * as UsageLedgerStore from "./UsageLedgerStore.ts";

const main = AccountKey.make("main");
const spare = AccountKey.make("spare");
const until = DateTime.makeUnsafe("2026-12-03T12:00:00Z");
const confirmedAt = DateTime.makeUnsafe("2026-12-01T12:00:00Z");
const weekly = { accountKey: main, windowId: "seven_day", modelIds: null, until, confirmedAt };
const session = { ...weekly, windowId: "five_hour" };
const unnamed = { ...weekly, windowId: null };
const fable = { ...weekly, windowId: "seven_day_fable", modelIds: ["fable"] };
const opus = { ...weekly, windowId: "seven_day_opus", modelIds: ["opus"] };
const other = { ...session, accountKey: spare };

const layer = ConfirmedLimits.layer.pipe(
  Layer.provide(UsageLedgerStore.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-confirmed-limits-" })),
  Layer.provide(NodeServices.layer),
);

it.effect(
  "the slot reaches the live ledger and resets clear only the named account and windows",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(confirmedAt.epochMilliseconds);
      const slot = yield* ConfirmedLimits.ConfirmedLimitsSlot;
      yield* Effect.gen(function* () {
        const limits = yield* ConfirmedLimits.ConfirmedLimits;
        assert.strictEqual(slot.current, limits);
        for (const limit of [session, weekly, unnamed, fable, opus, other])
          yield* limits.record(limit);
        yield* limits.clear(
          main,
          ConfirmedLimits.clearedWindows({ credit: undefined, after: null }),
        );
        assert.deepStrictEqual(yield* limits.list(confirmedAt), [
          session,
          weekly,
          fable,
          opus,
          unnamed,
          other,
        ]);
        yield* limits.clear(
          main,
          ConfirmedLimits.clearedWindows({ credit: { clears: ["five_hour"] }, after: null }),
        );
        assert.deepStrictEqual(yield* limits.list(confirmedAt), [
          weekly,
          fable,
          opus,
          unnamed,
          other,
        ]);
        yield* limits.clear(
          main,
          ConfirmedLimits.clearedWindows({ credit: { clears: ["seven_day_fable"] }, after: null }),
        );
        assert.deepStrictEqual(yield* limits.list(confirmedAt), [weekly, opus, unnamed, other]);
        yield* limits.clear(
          main,
          ConfirmedLimits.clearedWindows({
            credit: { clears: ["seven_day", "five_hour"] },
            after: null,
          }),
        );
        assert.deepStrictEqual(yield* limits.list(confirmedAt), [opus, other]);
        assert.deepStrictEqual(yield* limits.list(until), []);
      }).pipe(Effect.provide(layer));
      assert.strictEqual(slot.current, null);
    }).pipe(Effect.provideService(ConfirmedLimits.ConfirmedLimitsSlot, { current: null })),
);

const checkedAt = "2026-12-01T12:00:00Z";
const primary = { id: "primary", kind: "session", label: "5-hour", usedPercent: 99.9 } as const;
const secondary = { id: "secondary", kind: "weekly", label: "Weekly", usedPercent: 100 } as const;
const healthy = { ...secondary, usedPercent: 0 };
it.effect.each<{
  name: string;
  credit?: { clears?: string[] };
  after: ServerProviderUsageLimits | null;
  windowIds: string[];
  unnamed: boolean;
}>([
  { name: "no later reading", after: null, windowIds: [], unnamed: false },
  {
    name: "no windows have allowance",
    after: { checkedAt, windows: [secondary] },
    windowIds: [],
    unnamed: false,
  },
  { name: "empty reading", after: { checkedAt, windows: [] }, windowIds: [], unnamed: false },
  {
    name: "stale fallback on probe failure",
    after: { checkedAt, windows: [primary], unavailable: { reason: "probeFailed" } },
    windowIds: [],
    unnamed: false,
  },
  {
    name: "some allowance",
    credit: {},
    after: { checkedAt, windows: [primary, secondary] },
    windowIds: ["primary"],
    unnamed: false,
  },
  {
    name: "all windows have allowance",
    after: { checkedAt, windows: [primary, healthy] },
    windowIds: ["primary", "secondary"],
    unnamed: true,
  },
  {
    name: "weekly alone",
    credit: { clears: ["seven_day"] },
    after: null,
    windowIds: ["seven_day"],
    unnamed: false,
  },
  {
    name: "grant takes precedence",
    credit: { clears: ["five_hour"] },
    after: { checkedAt, windows: [primary, secondary] },
    windowIds: ["five_hour"],
    unnamed: false,
  },
  {
    name: "both plan windows",
    credit: { clears: ["five_hour", "seven_day"] },
    after: null,
    windowIds: ["five_hour", "seven_day"],
    unnamed: true,
  },
])("cleared windows for $name", ({ credit, after, windowIds, unnamed }) =>
  Effect.sync(() => {
    assert.deepStrictEqual(ConfirmedLimits.clearedWindows({ credit, after }), {
      windowIds,
      unnamed,
    });
  }),
);
