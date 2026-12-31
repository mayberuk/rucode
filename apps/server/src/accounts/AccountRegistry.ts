import type { AccountPoolError } from "@t3tools/contracts/accountPools";
import {
  AccountKey,
  AccountRegistryError,
  type AccountIdentity,
  type AccountPoolKey,
  type AccountProvider,
  type AccountReadBack,
  type AccountRegistryEntry,
  type AccountRegistryErrorReason,
  type AccountRegistrySnapshot,
  type AccountSignIn,
} from "@t3tools/contracts/accounts";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import type { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import type { ServerProvider } from "@t3tools/contracts/server";
import { CodexSettings } from "@t3tools/contracts/settings";
import {
  derivedPoolKey,
  machineVerdict,
  pickUnusedAccountColor,
  planKindFor,
  poolScopeOf,
} from "@t3tools/shared/accountRegistry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as RcMap from "effect/RcMap";
import * as Record from "effect/Record";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as Rpc from "effect/rpc/Rpc";
import type * as RpcGroup from "effect/rpc/RpcGroup";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked, withoutParentSpan } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import type * as AccountRegistryStore from "./AccountRegistryStore.ts";
import { signInStatusFor } from "./accountSignInStatus.ts";
import * as AccountPoolStore from "./pools/AccountPoolStore.ts";
import * as PoolConversionRun from "./pools/poolConversionRun.ts";
import * as ProviderLoginIdentity from "./ProviderLoginIdentity.ts";

type Input<K extends keyof typeof WS_METHODS> = Rpc.Payload<
  Rpc.ExtractTag<RpcGroup.Rpcs<typeof WsRpcGroup>, (typeof WS_METHODS)[K]>
>;
type Operation<A = void> = Effect.Effect<A, AccountRegistryError>;
type Target = { readonly instanceId: ProviderInstanceId };
type Registry = AccountRegistryStore.Registry;
type Login = Extract<ProviderLoginIdentity.ProviderLoginProbe, { _tag: "signedIn" }>;

export class AccountRegistry extends Context.Service<
  AccountRegistry,
  {
    readonly subscribe: () => Stream.Stream<AccountRegistrySnapshot>;
    readonly prepareSignIn: (
      input: Input<"accountsPrepareSignIn">,
    ) => Operation<Target & { readonly homePath: string }>;
    readonly readBack: (input: Target) => Operation<AccountReadBack>;
    readonly confirm: (input: Input<"accountsConfirm">) => Operation<AccountRegistryEntry>;
    readonly discardSignIn: (input: Target) => Operation;
    readonly update: (input: Input<"accountsUpdate">) => Operation<AccountRegistryEntry>;
    readonly renamePool: (input: Input<"accountsRenamePool">) => Operation;
    readonly setMachineScope: (input: Input<"accountsSetMachineScope">) => Operation;
    readonly resolveMismatch: (
      input: Input<"accountsResolveMismatch">,
    ) => Operation<AccountRegistryEntry>;
    readonly signOut: (input: Target) => Operation;
    readonly recheck: (input: Input<"accountsRecheck">) => Operation;
  }
>()("t3/accounts/AccountRegistry") {}

const messages = {
  notSignedIn: "Sign in to the provider first.",
  unsupportedLogin: "This login cannot be registered.",
  probeFailed: "Could not check the provider login.",
  identityChanged: "The login changed. Check it again before registering.",
  outsideMachineBoundary: "This account is outside the machine's scope.",
  outsidePoolBoundary: "The pool has a different scope from this account.",
  notPending: "This instance has no pending sign-in.",
  unknownInstance: "The provider instance is unavailable.",
  unknownAccount: "The account is not registered.",
  unknownPool: "The pool is unavailable.",
};
const failure = (reason: AccountRegistryErrorReason) =>
  new AccountRegistryError({ reason, message: messages[reason] });
const settingsError = () =>
  new AccountRegistryError({
    reason: "probeFailed",
    message: "Could not access provider settings.",
  });
const logoutError = () =>
  new AccountRegistryError({
    reason: "probeFailed",
    message: "Could not sign out of the provider.",
  });
const displayName = (provider: AccountProvider) =>
  provider === "codex" ? "Codex account" : "Claude account";
const defaultAccountInstanceIds = new Set([
  defaultInstanceIdForDriver(ProviderDriverKind.make("claudeAgent")),
  defaultInstanceIdForDriver(ProviderDriverKind.make("codex")),
]);
const codexHome = Schema.decodeUnknownOption(Schema.Struct({ homePath: Schema.String }));
const hasBinaryPath = Schema.is(Schema.Struct({ binaryPath: Schema.String }));
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);
// Provider sign-in flows time out well before this, leaving time to confirm a completed login.
const PENDING_SIGN_IN_MAX_AGE = "1 hour";
// Each retry re-reads an instance whose settings changed between the read and the guarded write.
const MIRROR_ATTEMPTS = 3;

function identityFor({
  provider,
  accountKey,
  organizationId,
  plan,
  loginExpiresAt,
}: Login): AccountIdentity {
  return {
    provider,
    accountKey: AccountKey.make(accountKey),
    organizationId,
    plan,
    loginExpiresAt,
    planKind: planKindFor(provider, plan),
  };
}

function defaultEntry(
  data: Registry,
  identity: AccountIdentity,
  now: DateTime.Utc,
): AccountRegistryEntry {
  const { accountKey, provider, organizationId, plan, planKind } = identity;
  const scope = poolScopeOf(derivedPoolKey(identity));
  return (
    data.accounts[accountKey] ?? {
      key: accountKey,
      provider,
      organizationId,
      planKind,
      plan,
      scope,
      label: null,
      icon: scope === "personal" ? "house" : "briefcase",
      color: pickUnusedAccountColor(Object.values(data.accounts).map((entry) => entry.color)),
      poolOverride: null,
      createdAt: now,
      updatedAt: now,
    }
  );
}

function unbind(data: Registry, instanceId: ProviderInstanceId): Registry {
  const binding = data.bindings[instanceId];
  if (!Object.hasOwn(data.bindings, instanceId) || !binding) return data;
  const bindings = { ...data.bindings };
  delete bindings[instanceId];
  const accounts = { ...data.accounts };
  if (!Object.values(bindings).some((b) => b.accountKey === binding.accountKey))
    delete accounts[binding.accountKey];
  return { ...data, bindings, accounts };
}

const registryError = (error: AccountPoolError) => {
  if (error.reason === "accountNotFound") return failure("unknownAccount");
  return failure(
    error.reason === "poolNotFound" || error.reason === "providerMismatch"
      ? "unknownPool"
      : "probeFailed",
  );
};

const make = Effect.fn("AccountRegistry.make")(function* (convertOnStart: boolean) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const settings = yield* Settings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const auth = yield* ProviderAuthService.ProviderAuthService;
  const identity = yield* ProviderLoginIdentity.ProviderLoginIdentity;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const storage = yield* PoolConversionRun.Storage;
  const { store } = storage;
  const changes = yield* Semaphore.make(1);
  const probes = yield* RcMap.make({ lookup: (_id: ProviderInstanceId) => Semaphore.make(1) });
  const watchers = yield* FiberMap.make<ProviderInstanceId, void, never>();
  let data = storage.initial;
  const readings = new Map<ProviderInstanceId, AccountSignIn>();
  const snapshot = (): AccountRegistrySnapshot => ({
    environmentId,
    machineScope: data.machineScope,
    accounts: Object.values(data.accounts),
    pools: [...AccountPoolStore.registryPools(data).values()],
    signIns: Record.keys(data.bindings).map((instanceId) => {
      const { accountKey, origin, boundaryOverride } = data.bindings[instanceId]!;
      return (
        readings.get(instanceId) ?? {
          instanceId,
          accountKey,
          origin,
          boundaryOverride,
          checkedAt: null,
          status: "unknown",
          loginExpiresAt: null,
          observedAccountKey: null,
          mismatchKind: null,
          eligibleForAutomatic: false,
        }
      );
    }),
  });
  const snapshots = yield* SubscriptionRef.make(snapshot());
  const subscribe = Effect.fn("AccountRegistry.subscribe")(
    () => Effect.succeed(SubscriptionRef.changes(snapshots).pipe(Stream.changes)),
    Stream.unwrap,
  );

  const publishRegistry = Effect.fn("AccountRegistry.publishRegistry")(function* (
    next: Registry,
    reading?: AccountSignIn,
  ) {
    data = next;
    for (const [id, previous] of readings) {
      const binding = data.bindings[id];
      if (
        !binding ||
        binding.accountKey !== previous.accountKey ||
        binding.origin !== previous.origin ||
        binding.boundaryOverride !== previous.boundaryOverride
      )
        readings.delete(id);
    }
    if (reading) readings.set(reading.instanceId, reading);
    yield* SubscriptionRef.set(snapshots, snapshot());
  }, Effect.uninterruptible);

  const saveRegistry = Effect.fn("AccountRegistry.saveRegistry")(function* (
    next: Registry,
    reading?: AccountSignIn,
  ) {
    yield* store.write(next);
    yield* publishRegistry(next, reading);
  }, Effect.uninterruptible);

  const pools = yield* AccountPoolStore.open({
    environmentId,
    changes,
    registry: () => data,
    storage,
    onRestore: publishRegistry,
    ...(convertOnStart
      ? {
          conversion: {
            check: Effect.suspend((): Effect.Effect<void> => refresh()),
            settings: settings.getSettings,
          },
        }
      : {}),
    saveRegistry,
  });
  const save = Effect.fn("AccountRegistry.save")(function* (
    next: Registry,
    change?: Parameters<typeof pools.prepare>[1],
    beforeSave: Operation = Effect.void,
    reading?: AccountSignIn,
  ) {
    if (change || data.accounts !== next.accounts) yield* store.writable;
    const commitPools = yield* pools.prepare(next, change).pipe(Effect.mapError(registryError));
    yield* beforeSave;
    yield* commitPools.pipe(Effect.mapError(registryError));
    yield* saveRegistry(next, reading);
  }, Effect.uninterruptible);

  const knownEntry = Effect.fn("AccountRegistry.knownEntry")(function* (
    identity: AccountIdentity,
    now: DateTime.Utc,
  ) {
    const entry = defaultEntry(data, identity, now);
    if (data.accounts[identity.accountKey]) return entry;
    const account = (yield* pools.service.read).book.accounts.find(
      (a) => a.key === identity.accountKey && !a.existence.removed,
    );
    if (!account) return null;
    const { name: label, icon, color, stamp } = account.settings;
    return { ...entry, label, icon, color, updatedAt: DateTime.makeUnsafe(stamp.at) };
  });

  const bind = Effect.fn("AccountRegistry.bind")(function* (
    instanceId: ProviderInstanceId,
    entry: AccountRegistryEntry,
    login: Login,
    origin: AccountSignIn["origin"],
    boundaryOverride: boolean,
    now: DateTime.Utc,
    poolKey?: AccountPoolKey,
  ) {
    const current = unbind(data, instanceId);
    const pending = { ...current.pending };
    delete pending[instanceId];
    const binding = { accountKey: entry.key, origin, boundaryOverride };
    yield* save(
      {
        ...current,
        pending,
        accounts: { ...current.accounts, [entry.key]: entry },
        bindings: { ...current.bindings, [instanceId]: { ...binding, boundAt: now } },
      },
      { kind: "bind", instanceId, ...(poolKey !== undefined ? { poolKey } : {}) },
      origin === "addAccount" || poolKey !== undefined
        ? renameAddedInstances(entry, origin === "addAccount" ? instanceId : undefined)
        : Effect.void,
      { instanceId, ...binding, ...signInStatusFor(binding, login, now), checkedAt: now },
    );
    yield* watchAuth(instanceId);
    return entry;
  });

  const prepareSignIn = Effect.fn("AccountRegistry.prepareSignIn")(
    function* ({ provider }: Input<"accountsPrepareSignIn">) {
      yield* store.writable;
      const { providerInstances } = yield* settings.getSettings.pipe(
        Effect.mapError(settingsError),
      );
      const driver = ProviderDriverKind.make(provider);
      const defaultInstance = providerInstances[defaultInstanceIdForDriver(driver)];
      const defaultConfig = defaultInstance?.config;
      const binaryPath =
        defaultInstance?.driver === driver && hasBinaryPath(defaultConfig)
          ? defaultConfig.binaryPath
          : undefined;
      const environmentHome = defaultInstance?.environment
        ?.map(({ name, value, valueRedacted }) =>
          name === "CODEX_HOME" && !valueRedacted && typeof value === "string" ? value.trim() : "",
        )
        .find((value) => value !== "");
      const homes = path.join(stateDir, "accounts", "homes");
      const homeFailure = () =>
        new AccountRegistryError({
          reason: "probeFailed",
          message: "Could not create the sign-in folder.",
        });
      yield* fs.makeDirectory(homes, { recursive: true }).pipe(Effect.mapError(homeFailure));
      for (let n = 1; ; n++) {
        const instanceId = ProviderInstanceId.make(`${provider}_account_${n}`);
        if (providerInstances[instanceId] || data.pending[instanceId] || data.bindings[instanceId])
          continue;
        const homePath = path.join(homes, instanceId);
        const created = yield* fs.makeDirectory(homePath, { mode: 0o700 }).pipe(
          Effect.as(true),
          Effect.catchIf(
            (error) => error.reason._tag === "AlreadyExists",
            () => Effect.succeed(false),
          ),
          Effect.mapError(homeFailure),
        );
        if (!created) continue;
        const shared = codexHome(defaultConfig);
        const configuredHome = Option.isSome(shared) ? shared.value.homePath : "";
        const config =
          provider === "claudeAgent"
            ? { homePath }
            : {
                homePath: configuredHome.trim() ? configuredHome : (environmentHome ?? ""),
                shadowHomePath: homePath,
              };
        const previous = data;
        yield* save({
          ...data,
          pending: { ...data.pending, [instanceId]: { provider, createdAt: yield* DateTime.now } },
        });
        yield* settings
          .updateProviderInstance({
            operation: "create",
            instanceId,
            instance: {
              driver,
              enabled: true,
              displayName: displayName(provider),
              config: binaryPath === undefined ? config : { ...config, binaryPath },
            },
          })
          .pipe(
            Effect.mapError(settingsError),
            Effect.tapError(() => save(previous)),
          );
        return { instanceId, homePath };
      }
    },
    Effect.uninterruptible,
    changes.withPermit,
  );

  const renameAddedInstances = Effect.fn("AccountRegistry.renameAddedInstances")(function* (
    entry: AccountRegistryEntry,
    requiredInstanceId?: ProviderInstanceId,
  ) {
    const ids = new Set<ProviderInstanceId>();
    if (requiredInstanceId !== undefined) ids.add(requiredInstanceId);
    for (const id of Record.keys(data.bindings)) {
      const binding = data.bindings[id]!;
      if (binding.accountKey === entry.key && binding.origin === "addAccount") ids.add(id);
    }
    const name = entry.label ?? displayName(entry.provider);
    for (const instanceId of ids) {
      for (let attempt = 0; ; attempt++) {
        const instance = (yield* settings.getSettings.pipe(Effect.mapError(settingsError)))
          .providerInstances[instanceId];
        if (!instance) {
          if (instanceId === requiredInstanceId) return yield* failure("unknownInstance");
          break;
        }
        if (instance.displayName === name && instance.accentColor === entry.color) break;
        const mutation = { operation: "upsert" as const, instanceId, instance };
        let skipped = false;
        const updated = yield* settings
          .updateProviderInstance(
            mutation,
            {},
            {
              onlyIf: (current) =>
                Effect.sync(() => {
                  if (
                    current === undefined ||
                    current.driver !== instance.driver ||
                    current.enabled !== instance.enabled ||
                    !Equal.equals(current.config, instance.config)
                  ) {
                    skipped = true;
                    return false;
                  }
                  // The upsert reads this after the guard, under the same write lock.
                  mutation.instance = { ...current, displayName: name, accentColor: entry.color };
                  return true;
                }),
            },
          )
          .pipe(Effect.mapError(settingsError));
        if (!skipped) {
          if (
            instanceId === requiredInstanceId &&
            !Object.hasOwn(updated.providerInstances, instanceId)
          )
            return yield* failure("unknownInstance");
          break;
        }
        if (attempt === MIRROR_ATTEMPTS - 1) return yield* settingsError();
      }
    }
  });

  const withInstance = <A, E, R>(effect: Effect.Effect<A, E, R>, { instanceId }: Target) =>
    RcMap.get(probes, instanceId).pipe(
      Effect.flatMap((lock) => lock.withPermit(effect)),
      Effect.scoped,
    );

  const observe = Effect.fn("AccountRegistry.observe")(function* (
    instanceId: ProviderInstanceId,
    probe: ProviderLoginIdentity.ProviderLoginProbe,
  ) {
    const binding = data.bindings[instanceId];
    if (!binding) return;
    const now = yield* DateTime.now;
    const { accountKey, origin, boundaryOverride } = binding;
    const account = data.accounts[accountKey];
    if (probe._tag === "signedIn" && probe.accountKey === accountKey && account) {
      const planKind = planKindFor(probe.provider, probe.plan);
      if (
        account.plan !== probe.plan ||
        account.planKind !== planKind ||
        account.organizationId !== probe.organizationId
      ) {
        yield* save({
          ...data,
          accounts: {
            ...data.accounts,
            [accountKey]: {
              ...account,
              plan: probe.plan,
              organizationId: probe.organizationId,
              planKind,
              updatedAt: now,
            },
          },
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not record a changed plan", { reason: error.reason }),
          ),
        );
      }
    }
    const previous = readings.get(instanceId);
    const next = {
      instanceId,
      accountKey,
      origin,
      boundaryOverride,
      ...signInStatusFor(binding, probe, now),
      checkedAt: previous?.checkedAt ?? null,
    };
    if (Equal.equals(previous, next)) return;
    readings.set(instanceId, { ...next, checkedAt: now });
    yield* SubscriptionRef.set(snapshots, snapshot());
  }, changes.withPermit);

  const refreshBound = Effect.fn("AccountRegistry.refreshBound")(function* ({
    instanceId,
  }: Target) {
    if (!Object.hasOwn(data.bindings, instanceId)) return;
    yield* observe(instanceId, yield* identity.read(instanceId));
  }, withInstance);

  const watchAuth = Effect.fn("AccountRegistry.watchAuth")(function* (
    instanceId: ProviderInstanceId,
  ) {
    // Logout and shared-login invalidation can both publish idle while already idle.
    yield* Stream.suspend(() => auth.subscribe({ instanceId }, "account-registry")).pipe(
      Stream.drop(1),
      Stream.filter(
        ({ phase }) =>
          phase === "succeeded" || phase === "failed" || phase === "cancelled" || phase === "idle",
      ),
      Stream.runForEach(() => refreshBound({ instanceId })),
      Effect.ignore,
      Effect.interruptible,
      withoutParentSpan,
      FiberMap.run(watchers, instanceId, { onlyIfMissing: true }),
    );
  });

  const readLogin = Effect.fn("AccountRegistry.readLogin")(function* (
    instanceId: ProviderInstanceId,
  ) {
    if (
      !Object.hasOwn(data.bindings, instanceId) &&
      !Object.hasOwn(data.pending, instanceId) &&
      !(yield* providers.getProviders).some((p) => p.instanceId === instanceId)
    )
      return yield* failure("unknownInstance");
    const probe = yield* identity.read(instanceId);
    if (Object.hasOwn(data.bindings, instanceId)) yield* observe(instanceId, probe);
    switch (probe._tag) {
      case "signedIn":
        return probe;
      case "expired":
      case "signedOut":
        return yield* failure("notSignedIn");
      case "unsupported":
        return yield* failure("unsupportedLogin");
      case "failed":
        return yield* failure("probeFailed");
    }
  });
  const readBack = Effect.fn("AccountRegistry.readBack")(function* ({ instanceId }: Target) {
    const observed = identityFor(yield* readLogin(instanceId));
    const poolKey = derivedPoolKey(observed);
    return {
      instanceId,
      identity: observed,
      registered: yield* knownEntry(observed, yield* DateTime.now),
      derivedPoolKey: poolKey,
      machineVerdict: machineVerdict(data.machineScope, poolScopeOf(poolKey)),
    };
  }, withInstance);

  const registryPlacement = Effect.fn("AccountRegistry.registryPlacement")(function* (
    entry: AccountRegistryEntry,
    poolKey: AccountPoolKey | undefined,
  ) {
    if (!convertOnStart || poolKey === undefined || poolKey !== derivedPoolKey(entry)) return entry;
    const { state } = yield* pools.service.read;
    if (state === "ready" || state === "readOnly") return entry;
    return { ...entry, scope: poolScopeOf(poolKey), poolOverride: null };
  });

  const confirm = Effect.fn("AccountRegistry.confirm")(function* (input: Input<"accountsConfirm">) {
    const { instanceId, accountKey, label, color, icon, poolKey, boundaryOverride } = input;
    const login = yield* readLogin(instanceId);
    if (login.accountKey !== accountKey) return yield* failure("identityChanged");
    const observed = identityFor(login);
    return yield* changes.withPermit(
      Effect.gen(function* () {
        if (
          !boundaryOverride &&
          machineVerdict(data.machineScope, poolScopeOf(derivedPoolKey(observed))) ===
            "outsideBoundary"
        )
          return yield* failure("outsideMachineBoundary");
        const now = yield* DateTime.now;
        const entry = yield* registryPlacement(
          {
            ...defaultEntry(data, observed, now),
            label,
            icon,
            color,
            plan: observed.plan,
            organizationId: observed.organizationId,
            planKind: observed.planKind,
            updatedAt: now,
          },
          poolKey,
        );
        const origin = Object.hasOwn(data.pending, instanceId)
          ? "addAccount"
          : (data.bindings[instanceId]?.origin ?? "adopted");
        return yield* bind(instanceId, entry, login, origin, boundaryOverride, now, poolKey);
      }).pipe(Effect.uninterruptible),
    );
  }, withInstance);

  const update = Effect.fn("AccountRegistry.update")(
    function* (input: Input<"accountsUpdate">) {
      const { accountKey, label, icon, color, poolKey } = input;
      const current = data.accounts[accountKey];
      if (!current || !Object.hasOwn(data.accounts, accountKey))
        return yield* failure("unknownAccount");
      const entry = {
        ...(yield* registryPlacement(current, poolKey)),
        label: label === undefined ? current.label : label,
        icon: icon ?? current.icon,
        color: color ?? current.color,
        updatedAt: yield* DateTime.now,
      };
      yield* save(
        { ...data, accounts: { ...data.accounts, [accountKey]: entry } },
        { kind: "update", accountKey, ...(poolKey === undefined ? {} : { poolKey }) },
        label !== undefined || icon !== undefined || color !== undefined
          ? renameAddedInstances(entry)
          : Effect.void,
      );
      return entry;
    },
    Effect.uninterruptible,
    changes.withPermit,
  );

  const renamePool = Effect.fn("AccountRegistry.renamePool")(function* ({
    poolKey,
    name,
  }: Input<"accountsRenamePool">) {
    yield* pools.rename(poolKey, name).pipe(Effect.mapError(registryError));
  });

  const setMachineScope = Effect.fn("AccountRegistry.setMachineScope")(function* ({
    scope,
  }: Input<"accountsSetMachineScope">) {
    yield* save({ ...data, machineScope: scope });
  }, changes.withPermit);

  const hasConfiguredProviderInstance = Effect.fn("AccountRegistry.hasConfiguredProviderInstance")(
    function* (instanceId: ProviderInstanceId) {
      if (defaultAccountInstanceIds.has(instanceId)) return true;
      const { providerInstances } = yield* settings.getSettings.pipe(
        Effect.mapError(settingsError),
      );
      return Object.hasOwn(providerInstances, instanceId);
    },
  );

  const realHome = (home: string) => fs.realPath(home).pipe(Effect.orElseSucceed(() => home));

  const isPreparedSignIn = Effect.fn("AccountRegistry.isPreparedSignIn")(
    function* (
      instance: ProviderInstanceConfig | undefined,
      provider: AccountProvider,
      preparedHome: string,
    ) {
      if (instance?.driver !== provider) return false;
      if (provider === "claudeAgent") {
        const config = codexHome(instance.config);
        if (Option.isNone(config) || !config.value.homePath.trim()) return false;
        const home = yield* resolveClaudeHomePath(config.value);
        // The macOS Keychain login is named after the literal CLAUDE_CONFIG_DIR, so a symlink
        // to the prepared home would sign out a different login.
        if ((yield* HostProcess.Platform) === "darwin") return home === preparedHome;
        return (yield* realHome(home)) === (yield* realHome(preparedHome));
      }
      const config = decodeCodexSettings(instance.config);
      if (Option.isNone(config) || config.value.setupMode === "managed") return false;
      const layout = yield* resolveCodexHomeLayout(config.value);
      return (
        layout.mode === "authOverlay" &&
        layout.effectiveHomePath !== undefined &&
        (yield* realHome(layout.effectiveHomePath)) === (yield* realHome(preparedHome))
      );
    },
    Effect.provideService(Path.Path, path),
  );

  const discardSignIn = Effect.fn("AccountRegistry.discardSignIn")(
    function* ({ instanceId, expiredBefore }: Target & { readonly expiredBefore?: DateTime.Utc }) {
      if (!Object.hasOwn(data.pending, instanceId)) {
        if (expiredBefore === undefined) return yield* failure("notPending");
        return;
      }
      if (
        expiredBefore !== undefined &&
        !DateTime.isLessThan(data.pending[instanceId]!.createdAt, expiredBefore)
      )
        return;
      yield* store.writable;
      const { provider } = data.pending[instanceId]!;
      const { providerInstances } = yield* settings.getSettings.pipe(
        Effect.mapError(settingsError),
      );
      if (Object.hasOwn(providerInstances, instanceId)) {
        const prepared = path.resolve(stateDir, "accounts", "homes", instanceId);
        const home = yield* realHome(prepared);
        if (yield* isPreparedSignIn(providerInstances[instanceId], provider, prepared)) {
          yield* auth
            .logout(
              { instanceId },
              {
                owner: "provider",
                key: provider === "claudeAgent" ? `claude:home:${home}` : `codex:${home}`,
              },
            )
            .pipe(Effect.mapError(logoutError));
          yield* settings
            .updateProviderInstance(
              { operation: "remove", instanceId },
              {},
              { onlyIf: (instance) => isPreparedSignIn(instance, provider, prepared) },
            )
            .pipe(Effect.mapError(settingsError));
        } else {
          yield* Effect.logWarning(
            "Left a replaced provider instance alone and retired its pending sign-in",
            { instanceId },
          );
        }
      }
      const pending = { ...data.pending };
      delete pending[instanceId];
      yield* save({ ...data, pending });
      yield* FiberMap.remove(watchers, instanceId);
    },
    Effect.uninterruptible,
    changes.withPermit,
    withInstance,
  );

  const sweepPendingSignIns = Effect.fn("AccountRegistry.sweepPendingSignIns")(function* () {
    const cutoff = DateTime.subtractDuration(yield* DateTime.now, PENDING_SIGN_IN_MAX_AGE);
    yield* Effect.forEach(
      Record.keys(data.pending),
      (instanceId) =>
        discardSignIn({ instanceId, expiredBefore: cutoff }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not discard an expired sign-in", {
              reason: error.reason,
              instanceId,
            }),
          ),
        ),
      { discard: true },
    );
  });

  const signOut = Effect.fn("AccountRegistry.signOut")(
    function* ({ instanceId }: Target) {
      if (!Object.hasOwn(data.bindings, instanceId)) return yield* failure("unknownInstance");
      yield* save(
        unbind(data, instanceId),
        { kind: "signOut", instanceId },
        (yield* hasConfiguredProviderInstance(instanceId))
          ? auth.logout({ instanceId }).pipe(Effect.mapError(logoutError))
          : Effect.void,
      );
      yield* FiberMap.remove(watchers, instanceId);
    },
    Effect.uninterruptible,
    changes.withPermit,
    withInstance,
  );

  const resolveMismatch = Effect.fn("AccountRegistry.resolveMismatch")(function* ({
    instanceId,
  }: Input<"accountsResolveMismatch">) {
    const binding = data.bindings[instanceId];
    if (!Object.hasOwn(data.bindings, instanceId) || !binding)
      return yield* failure("unknownInstance");
    const expected = readings.get(instanceId)?.observedAccountKey;
    const login = yield* readLogin(instanceId);
    const observed = identityFor(login);
    if (observed.accountKey === binding.accountKey || observed.accountKey !== expected)
      return yield* failure("identityChanged");
    return yield* changes.withPermit(
      Effect.gen(function* () {
        if (
          machineVerdict(data.machineScope, poolScopeOf(derivedPoolKey(observed))) ===
          "outsideBoundary"
        )
          return yield* failure("outsideMachineBoundary");
        const now = yield* DateTime.now;
        const entry = (yield* knownEntry(observed, now)) ?? defaultEntry(data, observed, now);
        return yield* bind(instanceId, entry, login, binding.origin, false, now);
      }).pipe(Effect.uninterruptible),
    );
  }, withInstance);

  const check = Effect.fn("AccountRegistry.check")(function* ({ instanceId }: Target) {
    if (Object.hasOwn(data.pending, instanceId)) return;
    if (Object.hasOwn(data.bindings, instanceId)) yield* watchAuth(instanceId);
    const probe = yield* identity.read(instanceId);
    if (Object.hasOwn(data.bindings, instanceId)) return yield* observe(instanceId, probe);
    if (probe._tag !== "signedIn") return;
    yield* changes.withPermit(
      Effect.gen(function* () {
        if (Object.hasOwn(data.pending, instanceId)) return;
        const now = yield* DateTime.now;
        const observed = identityFor(probe);
        const entry = (yield* knownEntry(observed, now)) ?? defaultEntry(data, observed, now);
        yield* bind(instanceId, entry, probe, "adopted", false, now);
      }),
    );
  }, withInstance);

  const supported = (provider: ServerProvider) =>
    provider.driver === "claudeAgent" || provider.driver === "codex";
  const checkableInstances = Effect.gen(function* () {
    const instances = new Set(Record.keys(data.bindings));
    for (const p of yield* providers.getProviders) if (supported(p)) instances.add(p.instanceId);
    return instances;
  });
  const recheck = Effect.fn("AccountRegistry.recheck")(function* ({
    instanceId,
  }: Input<"accountsRecheck">) {
    const instances = yield* checkableInstances;
    if (instanceId !== undefined) {
      if (!instances.has(instanceId) && !Object.hasOwn(data.pending, instanceId))
        return yield* failure("unknownInstance");
      return yield* check({ instanceId });
    }
    yield* Effect.forEach(instances, (id) => check({ instanceId: id }), {
      concurrency: 4,
      discard: true,
    });
  });

  const report = (error: AccountRegistryError) =>
    Effect.logWarning("Could not refresh accounts", { reason: error.reason });
  const refresh = Effect.fn("AccountRegistry.refresh")(function* () {
    const instances = yield* checkableInstances;
    yield* Effect.forEach(
      instances,
      (instanceId) => check({ instanceId }).pipe(Effect.catch(report)),
      {
        concurrency: 4,
        discard: true,
      },
    );
  });
  const authStatuses = (batch: readonly ServerProvider[]) =>
    new Map(batch.filter(supported).map((p) => [p.instanceId, p.auth.status] as const));
  let previous = authStatuses(yield* providers.getProviders);
  yield* providers.streamChanges.pipe(
    Stream.runForEach((batch) => {
      const current = authStatuses(batch);
      const changed = new Set<ProviderInstanceId>();
      for (const [id, status] of current) {
        if (previous.get(id) !== status) changed.add(id);
      }
      for (const id of previous.keys()) {
        if (!current.has(id) && Object.hasOwn(data.bindings, id)) changed.add(id);
      }
      previous = current;
      return Effect.forEach(
        changed,
        (instanceId) => check({ instanceId }).pipe(Effect.catch(report)),
        { concurrency: 4, discard: true },
      );
    }),
    forkParked,
  );
  const firstPass = convertOnStart
    ? pools.startup.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not convert account pools", {
            reason: error.reason,
            message: error.message,
          }),
        ),
      )
    : refresh();
  yield* sweepPendingSignIns().pipe(
    Effect.andThen(firstPass),
    Effect.andThen(
      sweepPendingSignIns().pipe(
        Effect.andThen(refresh()),
        Effect.schedule(Schedule.spaced("15 minutes")),
      ),
    ),
    forkParked,
  );

  const registry = AccountRegistry.of({
    subscribe,
    prepareSignIn,
    readBack,
    confirm,
    discardSignIn,
    update,
    renamePool,
    setMachineScope,
    resolveMismatch,
    signOut,
    recheck,
  });
  return Context.make(AccountRegistry, registry).pipe(
    Context.add(AccountPoolStore.AccountPoolStore, pools.service),
  );
});

export const layer = ({ convertOnStart }: { convertOnStart: boolean }) =>
  Layer.effectContext(make(convertOnStart));
