import type { AccountPoolBook } from "@t3tools/contracts/accountPools";
import {
  DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
  type AccountSwitchingSettings,
} from "@t3tools/contracts/accountSwitching";
import type { AccountRegistrySnapshot } from "@t3tools/contracts/accounts";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UsageAccountReading } from "@t3tools/contracts/usageLedger";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { CLAUDE_ACCOUNT_SWITCH_NATIVE } from "@t3tools/shared/accountSwitching";
import { ProviderInstanceRegistryMutator } from "../../provider/ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import { forkParked, withoutParentSpan } from "../../serverActivation.ts";
import * as Settings from "../../serverSettings.ts";
import * as UsageInsights from "../../usage/ledger/UsageInsights.ts";
import * as AccountPoolStore from "../pools/AccountPoolStore.ts";
import * as ConfirmedLimits from "../../usage/ledger/ConfirmedLimits.ts";
import * as AccountRegistry from "../AccountRegistry.ts";
import * as ClaudeTranscriptOverlay from "./ClaudeTranscriptOverlay.ts";

export interface AccountSwitchingSnapshot {
  readonly registry: AccountRegistrySnapshot;
  readonly book: AccountPoolBook;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** This machine's account readings; empty until the ledger has answered once. */
  readonly readings: ReadonlyArray<UsageAccountReading>;
  readonly settings: AccountSwitchingSettings;
  /** When `readings` were last asked for, whether or not the ledger answered. */
  readonly readAt: DateTime.Utc;
  /** The pools are derived or read-only, so turning the machine's setting off never reached them. */
  readonly machineSwitchDecides?: boolean;
}

export type AccountSwitchingRefreshReason =
  | "start"
  | "registry"
  | "settings"
  | "confirmedLimit"
  | "usageLimits"
  | "stale";

export class AccountSwitchingState extends Context.Service<
  AccountSwitchingState,
  {
    /** The current state, refreshed first when its readings are more than a minute old. */
    readonly snapshot: Effect.Effect<AccountSwitchingSnapshot>;
    readonly refresh: (reason: AccountSwitchingRefreshReason) => Effect.Effect<void>;
  }
>()("t3/accounts/switching/AccountSwitchingState") {}

// Usage limits are polled often; a decision needs a reading at most this fresh.
const USAGE_REFRESH_SPACING_MS = 30_000;
const STALE_READINGS_MS = 60_000;

const usageLimitsKey = (providers: ReadonlyArray<ServerProvider>) =>
  JSON.stringify(providers.map((provider) => [provider.instanceId, provider.usageLimits ?? null]));

const make = Effect.gen(function* () {
  const registry = yield* AccountRegistry.AccountRegistry;
  const pools = yield* AccountPoolStore.AccountPoolStore;
  const limits = yield* Effect.serviceOption(ConfirmedLimits.ConfirmedLimits);
  const insights = yield* UsageInsights.UsageInsights;
  const settingsService = yield* Settings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const overlay = yield* ClaudeTranscriptOverlay.ClaudeTranscriptOverlay;
  const mutator = yield* ProviderInstanceRegistryMutator;
  const lock = yield* Semaphore.make(1);

  // The registry's stream starts with its current snapshot, so this never waits for a change.
  const initialRegistry = yield* Stream.runHead(registry.subscribe()).pipe(
    Effect.flatMap((head) =>
      Option.isSome(head)
        ? Effect.succeed(head.value)
        : Effect.die(new Error("The account registry published no snapshot.")),
    ),
  );
  const initialSettings = yield* settingsService.getSettings.pipe(Effect.option);
  const state = yield* Ref.make<Omit<AccountSwitchingSnapshot, "book" | "providers">>({
    registry: initialRegistry,
    readings: [],
    settings: Option.match(initialSettings, {
      onNone: () => DEFAULT_ACCOUNT_SWITCHING_SETTINGS,
      onSome: (current) => current.accountSwitching,
    }),
    readAt: DateTime.makeUnsafe(0),
  });

  const isStale = (current: Pick<AccountSwitchingSnapshot, "readAt">) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => now - DateTime.toEpochMillis(current.readAt) > STALE_READINGS_MS),
    );

  const readReadings = Effect.fnUntraced(function* (previous: ReadonlyArray<UsageAccountReading>) {
    const answer = yield* insights.read({ _tag: "accounts" }).pipe(Effect.option);
    if (Option.isNone(answer) || answer.value.body._tag !== "accounts") return previous;
    const readings = answer.value.body.result;
    return readings.length === 0 ? previous : readings;
  });

  const refresh = Effect.fn("AccountSwitchingState.refresh")(function* (
    reason: AccountSwitchingRefreshReason,
  ) {
    yield* Effect.annotateCurrentSpan({ "account_switching.refresh_reason": reason });
    const current = yield* Ref.get(state);
    if (reason === "stale" && !(yield* isStale(current))) return;
    const readings = yield* readReadings(current.readings);
    const settings = yield* settingsService.getSettings.pipe(
      Effect.map((value) => value.accountSwitching),
      Effect.orElseSucceed(() => current.settings),
    );
    const readAt = yield* DateTime.now;
    yield* Ref.update(state, (latest) => ({ ...latest, readings, settings, readAt }));
  }, lock.withPermit);

  const snapshot = Effect.gen(function* () {
    if (yield* isStale(yield* Ref.get(state))) yield* refresh("stale");
    const current = yield* Ref.get(state);
    const { book, state: poolState } = yield* pools.read;
    const snapshot = {
      ...current,
      book,
      machineSwitchDecides: poolState !== "ready",
      providers: yield* providers.getProviders,
    };
    if (Option.isNone(limits)) return snapshot;
    // The adapter may have recorded a limit since the last probe, even before the first reading.
    const active = yield* limits.value.list(yield* DateTime.now).pipe(Effect.option);
    if (
      Option.isNone(active) ||
      (active.value.length === 0 && !current.readings.some((r) => r.confirmedLimits?.length))
    )
      return snapshot;
    const readings = new Map(current.readings.map((reading) => [reading.accountKey, reading]));
    for (const reading of current.readings) {
      if (reading.confirmedLimits?.length)
        readings.set(reading.accountKey, { ...reading, confirmedLimits: [] });
    }
    for (const limit of active.value) {
      const { accountKey } = limit;
      const reading = readings.get(accountKey) ?? {
        accountKey,
        providerInstanceIds: [],
        windows: [],
        limitedUntil: null,
        activeSessions: 0,
        lastReadingAt: null,
      };
      readings.set(accountKey, {
        ...reading,
        confirmedLimits: [...(reading.confirmedLimits ?? []), limit],
      });
    }
    return { ...snapshot, readings: [...readings.values()] };
  }).pipe(Effect.withSpan("AccountSwitchingState.snapshot"));

  const linkHomes = Effect.fn("AccountSwitchingState.linkHomes")(
    function* (when: "startup" | "running") {
      if (!CLAUDE_ACCOUNT_SWITCH_NATIVE) return [];
      const pools = yield* overlay.ensure(when);
      return pools.flatMap((pool) => pool.changedInstanceIds);
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not share Claude account homes", { cause }).pipe(Effect.as([])),
    ),
  );
  // A Claude driver computes its continuation key when it is built, so a home linked or unlinked
  // just now is still matched by its old folder until its instance is rebuilt.
  const rebuild = (instanceIds: ReadonlyArray<ProviderInstanceId>) =>
    instanceIds.length > 0 ? mutator.rebuild(instanceIds) : Effect.void;

  const onRegistry = Effect.fn("AccountSwitchingState.onRegistry")(function* (
    next: AccountRegistrySnapshot,
  ) {
    yield* Ref.update(state, (latest) => ({ ...latest, registry: next }));
    yield* linkHomes("running").pipe(Effect.flatMap(rebuild));
    yield* refresh("registry");
  });

  let usageRefreshPending = false;
  const onUsageLimits = Effect.gen(function* () {
    if (usageRefreshPending) return;
    usageRefreshPending = true;
    const readAtMs = DateTime.toEpochMillis((yield* Ref.get(state)).readAt);
    const wait = Math.max(
      0,
      readAtMs + USAGE_REFRESH_SPACING_MS - (yield* Clock.currentTimeMillis),
    );
    yield* Effect.sleep(Duration.millis(wait)).pipe(
      Effect.andThen(
        Effect.sync(() => {
          usageRefreshPending = false;
        }),
      ),
      Effect.andThen(refresh("usageLimits")),
      forkParked,
    );
  });

  let poolState = (yield* pools.read).state;
  // Not parked: files move here, and once the server activates its sessions write to these homes.
  const linkedAtStartup = yield* linkHomes("startup");
  // Rebuilding can wait for a vault unlock, which must not hold up the start.
  yield* rebuild(linkedAtStartup).pipe(
    withoutParentSpan,
    Effect.forkScoped({ startImmediately: true }),
  );
  yield* refresh("start").pipe(forkParked);
  yield* registry.subscribe().pipe(
    Stream.filter((next) => next !== initialRegistry),
    Stream.runForEach(onRegistry),
    forkParked,
  );
  // The conversion changes which homes share their setup, and leaves the registry as it is.
  yield* pools.subscribe().pipe(
    Stream.filter(({ state: next }) => {
      const converted = next === "ready" && poolState !== "ready";
      poolState = next;
      return converted;
    }),
    Stream.runForEach(() => linkHomes("running").pipe(Effect.flatMap(rebuild))),
    forkParked,
  );
  yield* settingsService.streamChanges.pipe(
    Stream.map((value) => value.accountSwitching),
    Stream.filterEffect((next) =>
      Ref.get(state).pipe(Effect.map((latest) => !Equal.equals(next, latest.settings))),
    ),
    Stream.runForEach(() => refresh("settings")),
    forkParked,
  );
  let lastUsageLimits = usageLimitsKey(yield* providers.getProviders);
  yield* providers.streamChanges.pipe(
    Stream.map(usageLimitsKey),
    Stream.filter((next) => {
      const changed = next !== lastUsageLimits;
      lastUsageLimits = next;
      return changed;
    }),
    Stream.runForEach(() => onUsageLimits),
    forkParked,
  );

  return AccountSwitchingState.of({ snapshot, refresh });
});

export const layer = Layer.effect(AccountSwitchingState, make);
