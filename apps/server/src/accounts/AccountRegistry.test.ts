import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it, vi } from "@effect/vitest";
import { DEFAULT_ACCOUNT_SWITCHING_SETTINGS } from "@t3tools/contracts/accountSwitching";
import {
  AccountKey,
  AccountPoolKey,
  type AccountRegistrySnapshot,
} from "@t3tools/contracts/accounts";
import { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { ProviderSetupError, type ProviderAuthState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { primaryPools } from "@t3tools/shared/accountPoolBook";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { makeClaudeEnvironment } from "../provider/Drivers/ClaudeHome.ts";
import * as ProviderAuthService from "../provider/ProviderAuthService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ProviderInstanceRegistryMutator } from "../provider/ProviderInstanceRegistryMutator.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";
import * as UsageInsights from "../usage/ledger/UsageInsights.ts";
import * as UsageLedgerStore from "../usage/ledger/UsageLedgerStore.ts";
import * as AccountRegistry from "./AccountRegistry.ts";
import * as AccountRegistryStore from "./AccountRegistryStore.ts";
import * as AccountPoolStore from "./pools/AccountPoolStore.ts";
import * as PoolConversionRun from "./pools/poolConversionRun.ts";
import * as ProviderLoginIdentity from "./ProviderLoginIdentity.ts";
import * as ClaudePoolMemory from "./pools/ClaudePoolMemory.ts";
import * as AccountSwitchingState from "./switching/AccountSwitchingState.ts";
import * as AccountTurnPlanner from "./switching/AccountTurnPlanner.ts";
import * as ClaudeTranscriptOverlay from "./switching/ClaudeTranscriptOverlay.ts";

const instanceId = ProviderInstanceId.make("claudeAgent_account_1");
const codexId = ProviderInstanceId.make("codex");
const environmentId = EnvironmentId.make("devbox");
const accountKey = AccountKey.make("claudeAgent:0123456789abcdef:none");
const otherKey = AccountKey.make("claudeAgent:0000000000000000:none");
const workKey = AccountKey.make("codex:1111111111111111:1");
const poolKey = AccountPoolKey.make("claudeAgent:personal");
const workPool = AccountPoolKey.make("claudeAgent:org:1");
const login = {
  _tag: "signedIn",
  provider: "claudeAgent",
  accountKey,
  organizationId: null,
  plan: "max",
  loginExpiresAt: null,
} as const;
const confirm = {
  instanceId,
  accountKey,
  icon: "star",
  label: "Main",
  color: "#1597a6",
  poolKey,
  poolOverride: false,
  boundaryOverride: false,
} as const;
const now = DateTime.makeUnsafe(0);
const entry = {
  key: accountKey,
  provider: "claudeAgent",
  organizationId: null,
  planKind: "individual",
  plan: "max",
  scope: "personal",
  label: "Main",
  icon: "star",
  color: "#1597a6",
  poolOverride: null,
  createdAt: now,
  updatedAt: now,
} as const;
const binding = { accountKey, origin: "addAccount", boundaryOverride: false, boundAt: now };
const provider = (id: ProviderInstanceId): ServerProvider => ({
  instanceId: id,
  driver: ProviderDriverKind.make(id === codexId ? "codex" : "claudeAgent"),
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-20T00:00:00Z",
  models: [],
  slashCommands: [],
  skills: [],
});
const authState = (phase: ProviderAuthState["phase"], id = instanceId): ProviderAuthState => ({
  instanceId: id,
  phase,
  flowId: phase === "idle" ? null : "flow",
  authorizationUrl: null,
  expiresAt: null,
  message: null,
});
const layer = ServerConfig.layerTest(process.cwd(), { prefix: "account-registry-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const start = Effect.fn("test.start")(function* (
  initial: readonly ServerProvider[] = [],
  configuredInstances: ServerSettings["providerInstances"] = {},
  logout?: ProviderAuthService.ProviderAuthService["Service"]["logout"],
  convertOnStart = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const providers = yield* SubscriptionRef.make(initial);
  const changes = yield* Queue.unbounded<readonly ServerProvider[]>();
  const states = yield* SubscriptionRef.make(authState("idle"));
  const listening = yield* Deferred.make<void>();
  const unavailable = yield* Deferred.make<void>();
  const stopped = yield* Deferred.make<void>();
  const calls: string[] = [];
  const fail = new Set<string>();
  const subscriptionFailure = new ProviderSetupError({
    instanceId,
    operation: "subscribe",
    detail: "Unavailable.",
  });
  const probes: ProviderInstanceId[] = [];
  const results = new Map<ProviderInstanceId, ProviderLoginIdentity.ProviderLoginProbe>([
    [instanceId, login],
    [
      codexId,
      { ...login, provider: "codex", accountKey: workKey, organizationId: "1", plan: "team" },
    ],
  ]);
  const started = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  let pause: boolean | ProviderInstanceId = false;
  let active = 0;
  let afterLogout: Effect.Effect<void> = Effect.void;
  const context = yield* Layer.build(
    AccountRegistry.layer({ convertOnStart }).pipe(
      Layer.provide(PoolConversionRun.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          Settings.layerTest({
            providerInstances: {
              [codexId]: {
                driver: ProviderDriverKind.make("codex"),
                config: { homePath: "/shared" },
              },
              ...configuredInstances,
            },
          }),
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(environmentId),
          }),
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: SubscriptionRef.get(providers),
            streamChanges: Stream.fromQueue(changes),
          }),
          Layer.succeed(ProviderLoginIdentity.ProviderLoginIdentity, {
            read: (id) =>
              Effect.gen(function* () {
                const result = results.get(id);
                if (!result) throw new Error("Unexpected provider instance");
                probes.push(id);
                if (pause === true || pause === id) {
                  expect(++active).toBe(1);
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(release);
                  active--;
                }
                return result;
              }),
          }),
          Layer.mock(ProviderAuthService.ProviderAuthService)({
            subscribe: (target, owner) => {
              expect(results.has(target.instanceId)).toBe(true);
              expect(owner).toBe("account-registry");
              if (fail.has("subscribe")) {
                expect(target).toEqual({ instanceId });
                return Stream.fail(subscriptionFailure).pipe(
                  Stream.ensuring(Deferred.succeed(unavailable, undefined)),
                );
              }
              if (target.instanceId !== instanceId)
                return Stream.succeed(authState("idle", target.instanceId));
              return SubscriptionRef.changes(states).pipe(
                Stream.tap(() => Deferred.succeed(listening, undefined)),
                Stream.ensuring(Deferred.succeed(stopped, undefined)),
              );
            },
            logout:
              logout ??
              ((input) => {
                expect(results.has(input.instanceId)).toBe(true);
                calls.push("logout");
                if (fail.has("logout"))
                  return Effect.fail(
                    new ProviderSetupError({ instanceId, operation: "logout", detail: "Failed." }),
                  );
                results.set(input.instanceId, { _tag: "signedOut" });
                const state = { ...authState("idle"), message: "Signed out." };
                return SubscriptionRef.set(states, state).pipe(
                  Effect.andThen(Effect.suspend(() => afterLogout)),
                  Effect.as(state),
                );
              }),
          }),
        ),
      ),
    ),
  );
  const registry = Context.get(context, AccountRegistry.AccountRegistry);
  const settings = Context.get(context, Settings.ServerSettingsService);
  const snapshot = (accept: (s: AccountRegistrySnapshot) => boolean = () => true) =>
    registry.subscribe().pipe(Stream.filter(accept), Stream.runHead, Effect.map(Option.getOrThrow));
  return {
    context,
    registry,
    pools: Context.get(context, AccountPoolStore.AccountPoolStore),
    settings,
    results,
    probes,
    calls,
    fail,
    states,
    listening,
    unavailable,
    stopped,
    fs,
    path,
    stateDir,
    snapshot,
    disk: AccountRegistryStore.open().pipe(Effect.map((s) => s.initial)),
    prepare: registry.prepareSignIn({ provider: "claudeAgent" }),
    publish: (batch: readonly ServerProvider[]) =>
      SubscriptionRef.set(providers, batch).pipe(Effect.andThen(Queue.offer(changes, batch))),
    pause: (id?: ProviderInstanceId) => {
      pause = id ?? true;
    },
    afterLogout: (effect: Effect.Effect<void>) => {
      afterLogout = effect;
    },
    started,
    release,
  };
});

it.effect("prepares isolated homes, skips retained folders and never adopts a pending login", () =>
  Effect.gen(function* () {
    const t = yield* start();
    const homePath = t.path.join(t.stateDir, "accounts", "homes", "claudeAgent_account_1");
    expect(yield* t.prepare).toEqual({ instanceId, homePath });
    const instance = (yield* t.settings.getSettings).providerInstances[instanceId]!;
    expect(instance).toEqual({
      driver: "claudeAgent",
      enabled: true,
      displayName: "Claude account",
      config: { homePath },
    });
    expect(
      (yield* makeClaudeEnvironment(instance.config as { homePath: string }, {})).CLAUDE_CONFIG_DIR,
    ).toBe(homePath);
    expect(yield* t.fs.readDirectory(homePath)).toEqual([]);
    expect((yield* t.disk).pending).toEqual({
      [instanceId]: { provider: "claudeAgent", createdAt: now },
    });
    yield* t.publish([provider(instanceId)]);
    yield* t.registry.recheck({});
    expect(yield* t.registry.readBack({ instanceId })).toEqual({
      instanceId,
      identity: {
        provider: "claudeAgent",
        accountKey,
        organizationId: null,
        planKind: "individual",
        plan: "max",
        loginExpiresAt: null,
      },
      registered: null,
      derivedPoolKey: poolKey,
      machineVerdict: "allowed",
    });
    expect((yield* t.snapshot()).accounts).toEqual([]);
    yield* t.registry.discardSignIn({ instanceId });
    expect(t.calls).toEqual(["logout"]);
    expect((yield* t.settings.getSettings).providerInstances[instanceId]).toBeUndefined();
    expect((yield* t.disk).pending).toEqual({});
    expect(yield* t.fs.readDirectory(homePath)).toEqual([]);
    expect((yield* t.prepare).instanceId).toBe("claudeAgent_account_2");
    const codex = yield* t.registry.prepareSignIn({ provider: "codex" });
    const shadowHomePath = t.path.join(t.stateDir, "accounts", "homes", "codex_account_1");
    expect(codex).toEqual({ instanceId: "codex_account_1", homePath: shadowHomePath });
    expect(yield* t.fs.readDirectory(shadowHomePath)).toEqual([]);
    expect((yield* t.settings.getSettings).providerInstances[codex.instanceId]).toEqual({
      driver: "codex",
      enabled: true,
      displayName: "Codex account",
      config: { homePath: "/shared", shadowHomePath },
    });
    yield* t.settings.updateProviderInstance({ operation: "remove", instanceId: codexId });
    const next = yield* t.registry.prepareSignIn({ provider: "codex" });
    expect((yield* t.settings.getSettings).providerInstances[next.instanceId]?.config).toEqual({
      homePath: "",
      shadowHomePath: t.path.join(t.stateDir, "accounts", "homes", "codex_account_2"),
    });
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["claudeAgent", "codex"] as const)(
  "prepares %s sign-in with the default instance's binary path",
  (driver) =>
    Effect.gen(function* () {
      const defaultId = ProviderInstanceId.make(driver);
      const binaryPath = `/opt/custom/bin/${driver}`;
      const t = yield* start([], {
        [defaultId]: {
          driver: ProviderDriverKind.make(driver),
          config: { binaryPath, homePath: "/default-home" },
        },
      });
      const prepared = yield* t.registry.prepareSignIn({ provider: driver });
      const { providerInstances } = yield* t.settings.getSettings;
      expect(providerInstances[prepared.instanceId]?.config).toEqual(
        driver === "claudeAgent"
          ? { binaryPath, homePath: prepared.homePath }
          : { binaryPath, homePath: "/default-home", shadowHomePath: prepared.homePath },
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "prepares a codex sign-in on the home the default instance sets through its environment",
  () =>
    Effect.gen(function* () {
      const t = yield* start([], {
        [codexId]: {
          driver: ProviderDriverKind.make("codex"),
          config: {},
          environment: [
            {
              name: ProviderInstanceEnvironmentVariableName.make("CODEX_HOME"),
              value: "/env-home",
              sensitive: false,
            },
          ],
        },
      });
      const prepared = yield* t.registry.prepareSignIn({ provider: "codex" });
      expect(
        (yield* t.settings.getSettings).providerInstances[prepared.instanceId]?.config,
      ).toEqual({ homePath: "/env-home", shadowHomePath: prepared.homePath });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "publishes the saved binding and pool once, mirrors edits and drops the last signed-out entry",
  () =>
    Effect.gen(function* () {
      const t = yield* start();
      yield* t.prepare;
      const stream = yield* t.registry.subscribe().pipe(Stream.toQueue({ capacity: 8 }));
      expect(yield* Queue.take(stream)).toEqual({
        environmentId,
        machineScope: "any",
        accounts: [],
        pools: [],
        signIns: [],
      });
      expect(yield* t.registry.confirm(confirm)).toEqual(entry);
      const pool = {
        key: poolKey,
        provider: "claudeAgent",
        scope: "personal",
        organizationId: null,
        name: null,
        nameUpdatedAt: null,
        accountKeys: [accountKey],
      };
      expect(yield* Queue.take(stream)).toEqual({
        environmentId,
        machineScope: "any",
        accounts: [entry],
        pools: [pool],
        signIns: [
          {
            instanceId,
            accountKey,
            origin: "addAccount",
            status: "signedIn",
            eligibleForAutomatic: true,
            boundaryOverride: false,
            checkedAt: now,
            observedAccountKey: accountKey,
            loginExpiresAt: null,
            mismatchKind: null,
          },
        ],
      });
      expect(yield* t.disk).toEqual({
        version: 1,
        machineScope: "any",
        accounts: { [accountKey]: entry },
        bindings: { [instanceId]: binding },
        pending: {},
        poolNames: {},
      });
      const instance = (yield* t.settings.getSettings).providerInstances[instanceId]!;
      expect([instance.displayName, instance.accentColor]).toEqual(["Main", "#1597a6"]);
      expect((yield* t.registry.readBack({ instanceId })).registered).toEqual(entry);
      yield* TestClock.adjust("1 minute");
      yield* t.registry.recheck({ instanceId });
      yield* t.registry.renamePool({ poolKey, name: "Pro" });
      expect((yield* Queue.take(stream)).pools).toEqual([
        { ...pool, name: "Pro", nameUpdatedAt: DateTime.makeUnsafe(60000) },
      ]);
      const patch = { label: "Spare", color: "#4f7ee0", icon: "leaf" } as const;
      expect(yield* t.registry.update({ accountKey, ...patch })).toEqual({
        ...entry,
        ...patch,
        updatedAt: DateTime.makeUnsafe(60000),
      });
      expect((yield* t.settings.getSettings).providerInstances[instanceId]).toEqual({
        ...instance,
        displayName: "Spare",
        accentColor: "#4f7ee0",
      });
      expect(yield* Deferred.isDone(t.stopped)).toBe(false);
      const before = (yield* t.pools.read).book;
      expect(before.accounts[0]?.settings).toEqual({
        name: "Spare",
        icon: "leaf",
        color: "#4f7ee0",
        stamp: { at: 60000, by: environmentId },
      });
      expect(before.pools[0]?.settings.name).toBe("Pro");
      yield* t.registry.signOut({ instanceId });
      const after = (yield* t.pools.read).book;
      expect(after.accounts).toEqual(before.accounts);
      expect(after.memberships).toEqual(before.memberships);
      expect(after.instances.map((row) => row.accountKey)).toEqual([null]);
      expect(yield* Deferred.isDone(t.stopped)).toBe(true);
      expect(t.calls).toEqual(["logout"]);
      expect((yield* t.settings.getSettings).providerInstances[instanceId]?.displayName).toBe(
        "Spare",
      );
      expect(yield* t.snapshot()).toEqual({
        environmentId,
        machineScope: "any",
        accounts: [],
        pools: [],
        signIns: [],
      });
      expect((yield* t.disk).accounts).toEqual({});
      expect((yield* t.disk).bindings).toEqual({});
    }).pipe(Effect.provide(layer)),
);

it.effect("rejects changed identity even with both overrides", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    expect((yield* t.registry.readBack({ instanceId })).identity.accountKey).toBe(accountKey);
    const before = yield* t.disk;
    t.results.set(instanceId, { ...login, accountKey: otherKey });
    expect(
      (yield* Effect.flip(
        t.registry.confirm({ ...confirm, boundaryOverride: true, poolOverride: true }),
      )).reason,
    ).toBe("identityChanged");
    expect(yield* t.disk).toEqual(before);
    expect((yield* t.registry.confirm({ ...confirm, accountKey: otherKey })).key).toBe(otherKey);
  }).pipe(Effect.provide(layer)),
);

it.effect("requires the machine override independently of the chosen pool and records it", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    yield* t.registry.setMachineScope({ scope: "work" });
    expect((yield* t.registry.readBack({ instanceId })).machineVerdict).toBe("outsideBoundary");
    const before = yield* t.disk;
    expect((yield* Effect.flip(t.registry.confirm(confirm))).reason).toBe("outsideMachineBoundary");
    expect(yield* t.disk).toEqual(before);
    expect(
      (yield* Effect.flip(
        t.registry.confirm({ ...confirm, poolKey: workPool, poolOverride: true }),
      )).reason,
    ).toBe("outsideMachineBoundary");
    expect(yield* t.disk).toEqual(before);
    expect((yield* t.settings.getSettings).providerInstances[instanceId]?.displayName).toBe(
      "Claude account",
    );
    expect(yield* t.registry.confirm({ ...confirm, boundaryOverride: true })).toEqual(entry);
    expect((yield* t.disk).bindings).toEqual({
      [instanceId]: { ...binding, boundaryOverride: true },
    });
    expect((yield* t.snapshot()).signIns.map((s) => s.boundaryOverride)).toEqual([true]);
  }).pipe(Effect.provide(layer)),
);

const custom = AccountPoolKey.make("opaque");
const localStamp = { at: 0, by: environmentId };
const ownerPool = {
  id: custom,
  provider: "claudeAgent",
  existence: { removed: false, replacedBy: null, stamp: localStamp },
  settings: {
    name: "Personal",
    owner: "personal",
    switchAutomatically: true,
    keep: { _tag: "percent", left: 2 },
    stamp: localStamp,
  },
} as const;
const companyPool = {
  ...ownerPool,
  id: workPool,
  settings: { ...ownerPool.settings, name: "Work", owner: "org:1" },
};
const oldKey = AccountPoolKey.make("retired");
const replaced = {
  ...ownerPool,
  id: oldKey,
  existence: { removed: true, replacedBy: custom, stamp: localStamp },
};
const member = {
  poolId: poolKey,
  accountKey,
  existence: { removed: false, crossingAcceptedAt: null, stamp: localStamp },
  settings: { backup: false, order: 0, keep: null, stamp: localStamp },
};

it.effect("pool regression follows replacements and stops at a cycle", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    yield* t.registry.confirm(confirm);
    const { book } = yield* t.pools.read;
    const first = {
      ...replaced,
      id: poolKey,
      existence: { ...replaced.existence, replacedBy: oldKey },
    };
    const select = (end: typeof custom) =>
      primaryPools({
        ...book,
        pools: [
          first,
          { ...replaced, existence: { ...replaced.existence, replacedBy: end } },
          ownerPool,
        ],
      }).get(accountKey)?.id;
    expect(select(custom)).toBe(custom);
    expect(select(poolKey)).toBeUndefined();
  }).pipe(Effect.provide(layer)),
);

it.effect("pool regression imports a login added by an older server", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.pools.merge({ ...(yield* t.pools.read).book, pools: [ownerPool] });
    const store = yield* AccountRegistryStore.open();
    yield* store.write({
      ...store.initial,
      accounts: {
        [accountKey]: {
          ...entry,
          provider: "claudeAgent",
          planKind: "individual",
          icon: "star",
          scope: "personal",
        },
      },
      bindings: { [instanceId]: { ...binding, origin: "adopted" } },
    });
    const again = yield* start();
    const { book } = yield* again.pools.read;
    expect(primaryPools(book).get(accountKey)?.id).toBe(custom);
    expect(book.instances).toMatchObject([{ instanceId, accountKey, poolId: custom }]);
    yield* again.registry.update({ accountKey, label: "Edited" });
    expect((yield* again.pools.read).book.accounts[0]?.settings.name).toBe("Edited");
  }).pipe(Effect.provide(layer)),
);

it.effect("pool regression signs out on the first external file change", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    yield* t.registry.confirm(confirm);
    const file = t.path.join(t.stateDir, "accounts", "pools.json");
    yield* t.fs.writeFileString(file, "{");
    yield* t.registry.signOut({ instanceId });
    expect((yield* t.disk).bindings).toEqual({});
    expect((yield* t.pools.read).state).toBe("readOnly");
    expect(yield* t.fs.readFileString(file)).toBe("{");
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["confirm", "update"] as const)(
  "%s follows replacement keys and never treats the legacy override as crossing consent",
  (method) =>
    Effect.gen(function* () {
      const t = yield* start();
      yield* t.prepare;
      yield* t.pools.merge({
        ...(yield* t.pools.read).book,
        pools: [companyPool, replaced, ownerPool],
      });
      if (method === "update") yield* t.registry.confirm({ ...confirm, poolKey: custom });
      const move = (target: typeof poolKey, poolOverride: boolean) =>
        method === "confirm"
          ? t.registry.confirm({ ...confirm, poolKey: target, poolOverride })
          : t.registry.update({ accountKey, poolKey: target, poolOverride });
      for (const [target, override] of [
        [workPool, true],
        [workPool, false],
        [oldKey, true],
      ] as const) {
        expect(yield* move(target, override)).toEqual(entry);
        expect((yield* t.disk).accounts).toEqual({ [accountKey]: entry });
        expect((yield* t.pools.read).book.memberships).toEqual([
          {
            ...member,
            poolId: custom,
            existence: { ...member.existence, stamp: { ...localStamp, at: 1 } },
            settings: { ...member.settings, stamp: { ...localStamp, at: 1 } },
          },
        ]);
      }
      const disk = JSON.parse(
        yield* t.fs.readFileString(t.path.join(t.stateDir, "accounts", "registry.json")),
      );
      expect(Object.keys(disk).sort()).toEqual([
        "accounts",
        "bindings",
        "machineScope",
        "pending",
        "poolNames",
        "version",
      ]);
      expect(disk.poolNames).toEqual({});
      expect((yield* t.snapshot()).pools.map((p) => p.key)).toEqual([poolKey]);
      yield* t.registry.renamePool({ poolKey: oldKey, name: "New" });
      expect((yield* t.pools.read).book.pools.find((p) => p.id === custom)?.settings.name).toBe(
        "New",
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "uses the login's own organization for missing and cross-company targets despite matching work scopes",
  () =>
    Effect.gen(function* () {
      const t = yield* start();
      yield* t.prepare;
      t.results.set(instanceId, { ...login, plan: "team", organizationId: "2" });
      const own = { ...ownerPool, settings: { ...ownerPool.settings, owner: "org:2" } };
      yield* t.pools.merge({ ...(yield* t.pools.read).book, pools: [companyPool, own] });
      yield* t.registry.confirm({ ...confirm, poolKey: workPool, poolOverride: true });
      yield* t.registry.update({
        accountKey,
        poolKey: AccountPoolKey.make("missing"),
        poolOverride: true,
      });
      const book = (yield* t.pools.read).book;
      expect(book.accounts.map((a) => a.owner)).toEqual(["org:2"]);
      expect(
        book.memberships.map((m) => [m.poolId, m.accountKey, m.existence.crossingAcceptedAt]),
      ).toEqual([[custom, accountKey, null]]);
    }).pipe(Effect.provide(layer)),
);

it.effect("a legacy label change cannot bring back an account removed on another machine", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    yield* t.registry.confirm(confirm);
    const { book } = yield* t.pools.read;
    const existence = { removed: true, stamp: { at: 42, by: EnvironmentId.make("other") } };
    yield* t.pools.merge({ ...book, accounts: [{ ...book.accounts[0]!, existence }] });
    expect((yield* Effect.flip(t.registry.update({ accountKey, label: "New" }))).reason).toBe(
      "unknownAccount",
    );
    expect((yield* t.pools.read).book.accounts).toEqual([{ ...book.accounts[0]!, existence }]);
    expect((yield* t.disk).accounts).toEqual({ [accountKey]: entry });
    yield* t.registry.confirm(confirm);
    expect((yield* t.pools.read).book.accounts[0]?.existence).toEqual({
      removed: false,
      stamp: { at: 43, by: environmentId },
    });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "refuses a mirrored edit before saving either file if the registry changed outside the server",
  () =>
    Effect.gen(function* () {
      const t = yield* start();
      yield* t.prepare;
      yield* t.registry.confirm(confirm);
      const file = t.path.join(t.stateDir, "accounts", "registry.json");
      yield* t.fs.writeFileString(file, "{");
      const result = yield* Effect.flip(
        t.pools.edit(
          { _tag: "updateAccount", accountKey, name: "Other", icon: "gem", color: "#112233" },
          "person",
        ),
      );
      expect(result.reason).toBe("bookReadOnly");
      expect(yield* t.fs.readFileString(file)).toBe("{");
      expect(yield* t.fs.exists(t.path.join(t.stateDir, "accounts", "pools.json"))).toBe(false);
      expect((yield* t.pools.read).book.accounts[0]?.settings).toEqual({
        name: "Main",
        color: entry.color,
        icon: "star",
        stamp: localStamp,
      });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "derives a previously moved organization login from its plan and preserves its old group",
  () =>
    Effect.gen(function* () {
      const store = yield* AccountRegistryStore.open();
      yield* store.write({
        ...store.initial,
        accounts: {
          [accountKey]: {
            ...entry,
            provider: "claudeAgent",
            icon: "star",
            scope: "personal",
            planKind: "organization",
            organizationId: "acme",
            plan: "team",
            poolOverride: poolKey,
            updatedAt: DateTime.makeUnsafe(99),
          },
        },
        poolNames: { [poolKey]: { name: "Home", updatedAt: now } },
      });
      const t = yield* start();
      const { book, state } = yield* t.pools.read;
      expect(state).toBe("notConverted");
      expect(book.accounts.map((a) => a.owner)).toEqual(["org:acme"]);
      expect(book.pools).toEqual([
        { ...ownerPool, id: poolKey, settings: { ...ownerPool.settings, name: "Home" } },
      ]);
      expect(book.memberships).toEqual([
        {
          ...member,
          existence: { ...member.existence, crossingAcceptedAt: 99 },
          settings: { ...member.settings, backup: true, keep: { _tag: "percent", left: 30 } },
        },
      ]);
    }).pipe(Effect.provide(layer)),
);

it.effect("creates a safe fallback when only another owner has a pool", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    yield* t.pools.merge({ ...(yield* t.pools.read).book, pools: [companyPool] });
    yield* t.registry.confirm({ ...confirm, poolKey: workPool, poolOverride: true });
    const book = (yield* t.pools.read).book;
    expect(book.pools.map((p) => p.settings.owner)).toEqual(["org:1", "personal"]);
    expect(
      book.memberships.map((m) => [m.poolId, m.accountKey, m.existence.crossingAcceptedAt]),
    ).toEqual([[book.pools[1]!.id, accountKey, null]]);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "follows an old pool key on sign-in and move, keeping a known account in all its pools on return",
  () =>
    Effect.gen(function* () {
      const t = yield* start();
      yield* t.prepare;
      const first = AccountPoolKey.make("aaa");
      yield* t.pools.merge({
        ...(yield* t.pools.read).book,
        pools: [ownerPool, replaced, { ...ownerPool, id: first }],
      });
      yield* t.registry.confirm({ ...confirm, poolKey: oldKey });
      const active = Effect.map(t.pools.read, ({ book }) =>
        book.memberships
          .filter((m) => !m.existence.removed)
          .map((m) => m.poolId)
          .sort(),
      );
      expect(yield* active).toEqual([custom]);
      yield* t.registry.update({ accountKey, poolKey: first });
      expect(yield* active).toEqual([first]);
      yield* t.registry.update({ accountKey, poolKey: oldKey });
      expect(yield* active).toEqual([custom]);
      yield* t.pools.edit({ _tag: "addMember", accountKey, poolId: first, backup: true }, "person");
      yield* t.registry.signOut({ instanceId });
      const before = (yield* t.pools.read).book.memberships;
      expect(yield* active).toEqual([first, custom]);
      const next = yield* t.prepare;
      t.results.set(next.instanceId, login);
      expect((yield* t.registry.readBack(next)).registered).toEqual({
        ...entry,
        updatedAt: DateTime.makeUnsafe(1),
      });
      yield* t.registry.confirm({ ...confirm, instanceId: next.instanceId });
      expect((yield* t.pools.read).book.memberships).toEqual(before);
      expect((yield* t.disk).accounts).toEqual({ [accountKey]: entry });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "serves today's grouping until a file exists and keeps the last membership across a restart",
  () =>
    Effect.gen(function* () {
      const t = yield* start();
      yield* t.prepare;
      yield* t.registry.confirm(confirm);
      const account = {
        key: accountKey,
        provider: "claudeAgent",
        kind: "plan",
        owner: "personal",
        existence: { removed: false, stamp: localStamp },
        settings: { name: "Main", color: entry.color, icon: entry.icon, stamp: localStamp },
      };
      const book = {
        version: 1,
        accounts: [account],
        pools: [{ ...ownerPool, id: poolKey, settings: { ...ownerPool.settings, name: null } }],
        memberships: [member],
        machineDefaults: [],
        instances: [
          {
            environmentId,
            instanceId,
            accountKey,
            poolId: poolKey,
            sharesLoginOf: null,
            stamp: localStamp,
          },
        ],
      };
      expect(yield* t.pools.read).toEqual({ state: "notConverted", book, conversion: null });
      expect(yield* t.fs.exists(t.path.join(t.stateDir, "accounts", "pools.json"))).toBe(false);
      yield* t.registry.signOut({ instanceId });
      const again = yield* start();
      expect((yield* again.pools.read).book).toEqual({
        ...book,
        instances: [
          {
            environmentId,
            instanceId,
            accountKey: null,
            poolId: null,
            sharesLoginOf: null,
            stamp: { ...localStamp, at: 1 },
          },
        ],
      });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "keeps the login owner over a remote copy, mirrors appearance and protects a bound account",
  () =>
    Effect.gen(function* () {
      const t = yield* start();
      yield* t.prepare;
      yield* t.registry.confirm(confirm);
      const { book } = yield* t.pools.read;
      const stamp = { at: 500, by: EnvironmentId.make("other") };
      const settings = { name: "Remote", color: "#aaaaaa", icon: "moon", stamp } as const;
      yield* t.pools.merge({
        ...book,
        accounts: [{ ...book.accounts[0]!, owner: "personal", settings }],
      });
      expect((yield* t.disk).accounts[accountKey]).toEqual({
        ...entry,
        label: "Remote",
        icon: "moon",
        color: "#aaaaaa",
        updatedAt: DateTime.makeUnsafe(500),
      });
      t.results.set(instanceId, { ...login, plan: "team", organizationId: "company" });
      yield* t.registry.recheck({ instanceId });
      yield* t.pools.merge({
        ...book,
        accounts: [
          { ...book.accounts[0]!, owner: "personal", existence: { removed: false, stamp } },
        ],
      });
      expect((yield* t.pools.read).book.accounts[0]?.owner).toBe("org:company");
      expect(
        (yield* Effect.flip(t.pools.edit({ _tag: "removeAccount", accountKey }, "person"))).reason,
      ).toBe("stillSignedIn");
      yield* t.pools.edit(
        { _tag: "updateAccount", accountKey, name: "Here", icon: "sun", color: "#112233" },
        "person",
      );
      expect((yield* t.disk).accounts[accountKey]).toEqual({
        ...entry,
        plan: "team",
        planKind: "organization",
        organizationId: "company",
        label: "Here",
        icon: "sun",
        color: "#112233",
        updatedAt: DateTime.makeUnsafe(501),
      });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "adopts both providers once across a machine boundary and preserves their display names",
  () =>
    Effect.gen(function* () {
      const store = yield* AccountRegistryStore.open();
      yield* store.write({ ...store.initial, machineScope: "personal" });
      const t = yield* start([provider(instanceId), provider(codexId)]);
      const initial = yield* t.snapshot((s) => s.accounts.length === 2);
      expect(initial.accounts).toEqual([
        { ...entry, icon: "house", color: "#9a5bd8", label: null },
        {
          ...entry,
          key: workKey,
          provider: "codex",
          organizationId: "1",
          plan: "team",
          planKind: "organization",
          scope: "work",
          icon: "briefcase",
          color: "#4f7ee0",
          label: null,
        },
      ]);
      expect(initial.pools.map((p) => [p.key, p.accountKeys])).toEqual([
        [poolKey, [accountKey]],
        ["codex:org:1", [workKey]],
      ]);
      expect((yield* t.disk).bindings).toEqual({
        [instanceId]: { ...binding, origin: "adopted" },
        [codexId]: { ...binding, origin: "adopted", accountKey: workKey },
      });
      yield* TestClock.adjust("1 minute");
      yield* t.registry.recheck({});
      expect(yield* t.snapshot()).toEqual(initial);
      t.results.set(codexId, { _tag: "expired" });
      yield* t.publish([
        provider(instanceId),
        { ...provider(codexId), auth: { status: "unauthenticated" } },
      ]);
      const changed = yield* t.snapshot((s) => s.signIns.some((si) => si.status === "expired"));
      expect(
        changed.signIns.map((si) => [si.instanceId, si.status, si.eligibleForAutomatic]),
      ).toEqual([
        [instanceId, "signedIn", true],
        [codexId, "expired", false],
      ]);
      expect(t.probes.filter((id) => id === instanceId)).toHaveLength(2);
      expect(t.probes.filter((id) => id === codexId)).toHaveLength(3);
      yield* t.registry.update({ accountKey: workKey, label: "Work", color: "#1597a6" });
      expect((yield* t.settings.getSettings).providerInstances[codexId]).toEqual({
        driver: "codex",
        config: { homePath: "/shared" },
      });
    }).pipe(Effect.provide(layer)),
);

it.effect("mirrors a shared account on both added instances and keeps it after one signs out", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    yield* t.registry.confirm(confirm);
    const second = yield* t.prepare;
    t.results.set(second.instanceId, login);
    const edits = { label: "Spare", icon: "leaf", color: "#4f7ee0" } as const;
    yield* t.registry.confirm({ ...confirm, instanceId: second.instanceId, ...edits });
    const { providerInstances } = yield* t.settings.getSettings;
    expect(
      [instanceId, second.instanceId].map((id) => [
        providerInstances[id]?.displayName,
        providerInstances[id]?.accentColor,
      ]),
    ).toEqual([
      ["Spare", "#4f7ee0"],
      ["Spare", "#4f7ee0"],
    ]);
    expect((yield* t.snapshot()).pools.map((p) => [p.key, p.accountKeys])).toEqual([
      [poolKey, [accountKey]],
    ]);
    yield* t.registry.signOut({ instanceId });
    expect((yield* t.disk).accounts).toEqual({ [accountKey]: { ...entry, ...edits } });
    expect((yield* t.disk).bindings).toEqual({ [second.instanceId]: binding });
    yield* t.registry.update({ accountKey, label: null });
    const updated = (yield* t.settings.getSettings).providerInstances;
    expect([updated[instanceId]?.displayName, updated[second.instanceId]?.displayName]).toEqual([
      "Spare",
      "Claude account",
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a removed instance out of edits to a shared account", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    yield* t.registry.confirm(confirm);
    yield* t.settings.updateProviderInstance({ operation: "remove", instanceId });
    const second = yield* t.prepare;
    t.results.set(second.instanceId, login);
    yield* t.registry.confirm({ ...confirm, instanceId: second.instanceId, label: "Spare" });
    yield* t.registry.update({ accountKey, label: "Work", color: "#4f7ee0" });
    const { providerInstances } = yield* t.settings.getSettings;
    expect(providerInstances[instanceId]).toBeUndefined();
    expect(providerInstances[second.instanceId]).toMatchObject({
      displayName: "Work",
      accentColor: "#4f7ee0",
    });
    expect((yield* t.disk).accounts).toEqual({
      [accountKey]: { ...entry, label: "Work", color: "#4f7ee0" },
    });
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["config change", "removal"] as const)(
  "preserves a concurrent instance %s while mirroring an account edit",
  (change) =>
    Effect.gen(function* () {
      const t = yield* start();
      yield* t.prepare;
      yield* t.registry.confirm(confirm);
      const { providerInstances } = yield* t.settings.getSettings;
      const config = { homePath: "/changed-home" };
      const updateProviderInstance = t.settings.updateProviderInstance;
      using _update = vi
        .spyOn(t.settings, "updateProviderInstance")
        .mockImplementationOnce((...args) =>
          updateProviderInstance(
            change === "removal"
              ? { operation: "remove", instanceId }
              : {
                  operation: "upsert",
                  instanceId,
                  instance: { ...providerInstances[instanceId]!, config },
                },
          ).pipe(Effect.andThen(updateProviderInstance(...args))),
        );

      yield* t.registry.update({ accountKey, label: "Work", color: "#4f7ee0" });

      const current = (yield* t.settings.getSettings).providerInstances[instanceId];
      if (change === "removal") expect(current).toBeUndefined();
      else expect(current?.config).toEqual(config);
    }).pipe(Effect.provide(layer)),
);

it.effect("mirrors an account edit onto an instance whose config changed concurrently", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    yield* t.registry.confirm(confirm);
    const { providerInstances } = yield* t.settings.getSettings;
    const config = { homePath: "/changed-home" };
    const updateProviderInstance = t.settings.updateProviderInstance;
    using _update = vi
      .spyOn(t.settings, "updateProviderInstance")
      .mockImplementationOnce((...args) =>
        updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: { ...providerInstances[instanceId]!, config },
        }).pipe(Effect.andThen(updateProviderInstance(...args))),
      );

    yield* t.registry.update({ accountKey, label: "Work", color: "#4f7ee0" });

    expect((yield* t.settings.getSettings).providerInstances[instanceId]).toMatchObject({
      displayName: "Work",
      accentColor: "#4f7ee0",
      config,
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses an account edit whose instance mirror keeps losing to concurrent changes", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    yield* t.registry.confirm(confirm);
    const { providerInstances } = yield* t.settings.getSettings;
    const updateProviderInstance = t.settings.updateProviderInstance;
    let changes = 0;
    using _update = vi.spyOn(t.settings, "updateProviderInstance").mockImplementation((...args) =>
      updateProviderInstance({
        operation: "upsert",
        instanceId,
        instance: {
          ...providerInstances[instanceId]!,
          config: { homePath: `/changed-home-${++changes}` },
        },
      }).pipe(Effect.andThen(updateProviderInstance(...args))),
    );

    const result = yield* Effect.result(
      t.registry.update({ accountKey, label: "Work", color: "#4f7ee0" }),
    );

    expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "probeFailed" } });
    expect((yield* t.disk).accounts[accountKey]?.label).toBe("Main");
  }).pipe(Effect.provide(layer)),
);

it.effect("records a changed plan when a bound account is observed again", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    yield* t.registry.confirm(confirm);
    t.results.set(instanceId, { ...login, plan: "team" });

    yield* t.registry.recheck({ instanceId });

    expect((yield* t.snapshot()).accounts[0]).toMatchObject({
      plan: "team",
      planKind: "organization",
    });
    expect((yield* t.disk).accounts[accountKey]).toMatchObject({
      plan: "team",
      planKind: "organization",
    });
  }).pipe(Effect.provide(layer)),
);

it.effect("mirrors account appearance when the stored instance environment is redacted", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    yield* t.registry.confirm(confirm);
    const { providerInstances } = yield* t.settings.getSettings;
    const variable = {
      name: ProviderInstanceEnvironmentVariableName.make("ACCOUNT_TEST_TOKEN"),
      value: "materialized-test-value",
      sensitive: true,
      valueRedacted: true,
    };
    const instance = { ...providerInstances[instanceId]!, environment: [variable] };
    const environment = [{ ...variable, value: "" }];
    const updateProviderInstance = t.settings.updateProviderInstance;
    yield* updateProviderInstance({ operation: "upsert", instanceId, instance });
    using _update = vi
      .spyOn(t.settings, "updateProviderInstance")
      .mockImplementationOnce((...args) =>
        updateProviderInstance({
          operation: "upsert",
          instanceId,
          instance: { ...instance, environment },
        }).pipe(Effect.andThen(updateProviderInstance(...args))),
      );

    yield* t.registry.update({ accountKey, label: "Work", color: "#4f7ee0" });

    expect((yield* t.settings.getSettings).providerInstances[instanceId]).toMatchObject({
      displayName: "Work",
      accentColor: "#4f7ee0",
      environment,
    });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "detects drift at 15 minutes and on auth changes, restores eligibility and rebinds a new login",
  () =>
    Effect.gen(function* () {
      const t = yield* start();
      yield* t.prepare;
      yield* t.registry.confirm(confirm);
      yield* Deferred.await(t.listening);
      t.results.set(instanceId, { ...login, accountKey: otherKey });
      yield* TestClock.adjust("899999 millis");
      expect(t.probes).toEqual([instanceId]);
      yield* TestClock.adjust("1 millis");
      const changed = yield* t.snapshot((s) => s.signIns[0]?.status === "mismatch");
      expect(changed.signIns).toEqual([
        {
          instanceId,
          accountKey,
          origin: "addAccount",
          status: "mismatch",
          mismatchKind: "otherAccount",
          observedAccountKey: otherKey,
          checkedAt: DateTime.makeUnsafe(900000),
          loginExpiresAt: null,
          boundaryOverride: false,
          eligibleForAutomatic: false,
        },
      ]);
      t.results.set(instanceId, { _tag: "signedOut" });
      yield* t.publish([{ ...provider(instanceId), auth: { status: "unauthenticated" } }]);
      const signedOut = yield* t.snapshot((s) => s.signIns[0]?.status === "signedOut");
      expect(signedOut.signIns.map((s) => s.eligibleForAutomatic)).toEqual([false]);
      t.results.set(instanceId, login);
      yield* SubscriptionRef.set(t.states, authState("waiting"));
      yield* SubscriptionRef.set(t.states, authState("succeeded"));
      const restored = yield* t.snapshot((s) => s.signIns[0]?.status === "signedIn");
      expect(restored.signIns.map((s) => s.eligibleForAutomatic)).toEqual([true]);
      t.results.set(instanceId, { _tag: "expired" });
      yield* t.registry.recheck({ instanceId });
      expect((yield* t.snapshot()).signIns.map((s) => [s.status, s.eligibleForAutomatic])).toEqual([
        ["expired", false],
      ]);
      t.results.set(instanceId, { ...login, accountKey: otherKey });
      yield* t.registry.recheck({ instanceId });
      const replacement = yield* t.registry.resolveMismatch({
        instanceId,
        resolution: "registerAsNew",
      });
      expect(replacement).toEqual({
        ...entry,
        key: otherKey,
        label: null,
        icon: "house",
        color: "#9a5bd8",
        createdAt: DateTime.makeUnsafe(900000),
        updatedAt: DateTime.makeUnsafe(900000),
      });
      expect((yield* t.disk).bindings).toEqual({
        [instanceId]: { ...binding, accountKey: otherKey, boundAt: DateTime.makeUnsafe(900000) },
      });
      expect((yield* t.snapshot()).accounts).toEqual([replacement]);
      expect(
        (yield* t.snapshot()).signIns.map((s) => [s.status, s.accountKey, s.eligibleForAutomatic]),
      ).toEqual([["signedIn", otherKey, true]]);
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["idle", "cancelled", "failed"] as const)(
  "rechecks when provider authentication settles in %s without a provider status change",
  (phase) =>
    Effect.gen(function* () {
      const t = yield* start();
      yield* t.prepare;
      yield* t.registry.confirm(confirm);
      yield* Deferred.await(t.listening);
      t.results.set(instanceId, { _tag: "signedOut" });
      if (phase !== "idle") yield* SubscriptionRef.set(t.states, authState("waiting"));
      yield* SubscriptionRef.set(t.states, { ...authState(phase), message: "Signed out." });
      const changed = yield* t.snapshot((s) => s.signIns[0]?.status === "signedOut");
      expect(changed.signIns).toEqual([
        {
          instanceId,
          accountKey,
          origin: "addAccount",
          status: "signedOut",
          mismatchKind: null,
          observedAccountKey: null,
          checkedAt: now,
          loginExpiresAt: null,
          boundaryOverride: false,
          eligibleForAutomatic: false,
        },
      ]);
      expect(t.probes).toEqual([instanceId, instanceId]);
    }).pipe(Effect.provide(layer)),
);

it.effect("suspends a missing provider and rechecks it on return with the same status", () =>
  Effect.gen(function* () {
    const t = yield* start([provider(instanceId)]);
    yield* t.snapshot((s) => s.signIns[0]?.status === "signedIn");
    t.results.set(instanceId, { _tag: "failed", message: "Unavailable." });
    yield* t.publish([]);
    const missing = yield* t.snapshot((s) => s.signIns[0]?.status === "unknown");
    expect(missing.signIns.map((s) => [s.accountKey, s.eligibleForAutomatic])).toEqual([
      [accountKey, false],
    ]);
    t.results.set(instanceId, { ...login, accountKey: otherKey });
    yield* t.publish([provider(instanceId)]);
    const restored = yield* t.snapshot((s) => s.signIns[0]?.status === "mismatch");
    expect(
      restored.signIns.map((s) => [s.accountKey, s.observedAccountKey, s.eligibleForAutomatic]),
    ).toEqual([[accountKey, otherKey, false]]);
    expect(t.probes).toEqual([instanceId, instanceId, instanceId]);
  }).pipe(Effect.provide(layer)),
);

it.effect("resumes watching auth flows after a bound provider becomes available", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    t.fail.add("subscribe");
    yield* t.registry.confirm(confirm);
    yield* Deferred.await(t.unavailable);
    t.fail.delete("subscribe");
    t.results.set(instanceId, { _tag: "signedOut" });
    yield* t.publish([provider(instanceId)]);
    yield* t.snapshot((s) => s.signIns[0]?.status === "signedOut");
    yield* Deferred.await(t.listening);
    t.results.set(instanceId, { _tag: "expired" });
    yield* SubscriptionRef.set(t.states, authState("waiting"));
    yield* SubscriptionRef.set(t.states, authState("succeeded"));
    const changed = yield* t.snapshot((s) => s.signIns[0]?.status === "expired");
    expect(changed.signIns.map((s) => [s.accountKey, s.eligibleForAutomatic])).toEqual([
      [accountKey, false],
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("serializes a direct read with a running background check of the same instance", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    yield* t.registry.confirm(confirm);
    t.pause();
    const first = yield* t.registry
      .recheck({ instanceId })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(t.started);
    const second = yield* t.registry
      .readBack({ instanceId })
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.succeed(t.release, undefined);
    yield* Fiber.join(first);
    expect((yield* Fiber.join(second)).identity.accountKey).toBe(accountKey);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  { name: "signed out", probe: { _tag: "signedOut" }, reason: "notSignedIn" },
  { name: "expired", probe: { _tag: "expired" }, reason: "notSignedIn" },
  {
    name: "managed",
    probe: { _tag: "unsupported", reason: "managed" },
    reason: "unsupportedLogin",
  },
  {
    name: "API key",
    probe: { _tag: "unsupported", reason: "apiKey" },
    reason: "unsupportedLogin",
  },
  { name: "failed", probe: { _tag: "failed", message: "Timed out" }, reason: "probeFailed" },
] as const)("refuses a $name read-back without registering the login", ({ probe, reason }) =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    t.results.set(instanceId, probe);
    const before = yield* t.disk;
    expect((yield* Effect.flip(t.registry.readBack({ instanceId }))).reason).toBe(reason);
    expect((yield* Effect.flip(t.registry.confirm(confirm))).reason).toBe(reason);
    expect(yield* t.disk).toEqual(before);
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["managed", "apiKey"] as const)("does not adopt a %s login", (reason) =>
  Effect.gen(function* () {
    const t = yield* start();
    t.results.set(codexId, { _tag: "unsupported", reason });
    yield* t.publish([provider(codexId)]);
    yield* t.registry.recheck({ instanceId: codexId });
    expect(t.probes).toContain(codexId);
    expect(yield* t.snapshot()).toEqual({
      environmentId,
      machineScope: "any",
      accounts: [],
      pools: [],
      signIns: [],
    });
    expect((yield* t.disk).bindings).toEqual({});
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses discard after confirmation without cancelling or signing out", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    yield* t.registry.confirm(confirm);
    expect((yield* Effect.flip(t.registry.discardSignIn({ instanceId }))).reason).toBe(
      "notPending",
    );
    expect(t.calls).toEqual([]);
    expect((yield* t.disk).bindings).toEqual({ [instanceId]: binding });
  }).pipe(Effect.provide(layer)),
);

it.effect("cleans up expired pending sign-ins when the registry starts", () =>
  Effect.gen(function* () {
    const store = yield* AccountRegistryStore.open();
    yield* store.write({
      ...store.initial,
      pending: { [instanceId]: { provider: "claudeAgent", createdAt: now } },
    });
    yield* TestClock.setTime(3_600_001);
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const t = yield* start([provider(codexId)], {
      [instanceId]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        config: { homePath: `${stateDir}/accounts/homes/${instanceId}` },
      },
    });
    yield* t.snapshot((s) => s.signIns.some((signIn) => signIn.instanceId === codexId));

    expect(t.calls).toEqual(["logout"]);
    expect((yield* t.settings.getSettings).providerInstances[instanceId]).toBeUndefined();
    expect((yield* t.disk).pending).toEqual({});
  }).pipe(Effect.provide(layer)),
);

it.effect("leaves a replacement instance with another home alone when sweeping at startup", () =>
  Effect.gen(function* () {
    const store = yield* AccountRegistryStore.open();
    yield* store.write({
      ...store.initial,
      pending: { [instanceId]: { provider: "claudeAgent", createdAt: now } },
    });
    yield* TestClock.setTime(3_600_001);
    const replacement = {
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      config: {},
    };
    const t = yield* start([provider(codexId)], { [instanceId]: replacement });
    yield* t.snapshot((s) => s.signIns.some((signIn) => signIn.instanceId === codexId));

    expect(t.calls).toEqual([]);
    expect((yield* t.settings.getSettings).providerInstances[instanceId]).toEqual(replacement);
    expect((yield* t.disk).pending).toEqual({});
  }).pipe(Effect.provide(layer)),
);

const preparedHomes = [
  {
    provider: "claudeAgent" as const,
    id: instanceId,
    config: (home: string) => ({ homePath: home }),
  },
  {
    provider: "codex" as const,
    id: ProviderInstanceId.make("codex_account_1"),
    config: (home: string) => ({ homePath: "/shared", shadowHomePath: home }),
  },
] as const;

it.effect.each(preparedHomes)(
  "discard skips a $provider replacement with a different home",
  (row) =>
    Effect.gen(function* () {
      const t = yield* start();
      const prepared = yield* t.registry.prepareSignIn({ provider: row.provider });
      expect(prepared.instanceId).toBe(row.id);
      yield* t.settings.updateProviderInstance({ operation: "remove", instanceId: row.id });
      const replacement = {
        driver: ProviderDriverKind.make(row.provider),
        enabled: true,
        config: row.config("/elsewhere"),
      };
      yield* t.settings.updateProviderInstance({
        operation: "create",
        instanceId: row.id,
        instance: replacement,
      });

      yield* t.registry.discardSignIn({ instanceId: row.id });

      expect(t.calls).toEqual([]);
      expect((yield* t.settings.getSettings).providerInstances[row.id]).toEqual(replacement);
      expect((yield* t.disk).pending).toEqual({});
    }).pipe(Effect.provide(layer)),
);

it.effect("discard retires the pending record so a replacement instance is observed", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    const replacement = {
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      config: { homePath: "/elsewhere" },
    };
    yield* t.settings.updateProviderInstance({
      operation: "upsert",
      instanceId,
      instance: replacement,
    });

    yield* t.registry.discardSignIn({ instanceId });
    yield* t.publish([provider(instanceId)]);
    yield* t.registry.recheck({ instanceId });

    expect(t.calls).toEqual([]);
    expect((yield* t.settings.getSettings).providerInstances[instanceId]).toEqual(replacement);
    expect((yield* t.disk).pending).toEqual({});
    expect(
      (yield* t.snapshot()).signIns.map((signIn) => [signIn.instanceId, signIn.origin]),
    ).toEqual([[instanceId, "adopted"]]);
  }).pipe(Effect.provide(layer)),
);

it.effect.each(preparedHomes)("discard cleans up a $provider sign-in through a home alias", (row) =>
  Effect.gen(function* () {
    const t = yield* start();
    const prepared = yield* t.registry.prepareSignIn({ provider: row.provider });
    expect(prepared.instanceId).toBe(row.id);
    const alias = t.path.join(t.stateDir, "prepared-home-alias");
    yield* t.fs.symlink(prepared.homePath, alias);
    yield* t.settings.updateProviderInstance({
      operation: "upsert",
      instanceId: row.id,
      instance: {
        driver: ProviderDriverKind.make(row.provider),
        enabled: true,
        config: row.config("~/prepared-home-alias"),
      },
    });
    t.results.set(row.id, { _tag: "signedOut" });
    yield* t.registry
      .discardSignIn({ instanceId: row.id })
      .pipe(
        Effect.provideService(HostProcess.HomeDirectory, t.stateDir),
        Effect.provideService(HostProcess.Platform, "linux"),
      );

    expect(t.calls).toEqual(["logout"]);
    expect((yield* t.settings.getSettings).providerInstances[row.id]).toBeUndefined();
    expect((yield* t.disk).pending).toEqual({});
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "discard leaves a claude home alias alone on macOS, where the login follows the literal path",
  () =>
    Effect.gen(function* () {
      const t = yield* start();
      const prepared = yield* t.prepare;
      const alias = t.path.join(t.stateDir, "prepared-home-alias");
      yield* t.fs.symlink(prepared.homePath, alias);
      const aliased = {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        config: { homePath: alias },
      };
      yield* t.settings.updateProviderInstance({
        operation: "upsert",
        instanceId,
        instance: aliased,
      });

      yield* t.registry
        .discardSignIn({ instanceId })
        .pipe(Effect.provideService(HostProcess.Platform, "darwin"));

      expect(t.calls).toEqual([]);
      expect((yield* t.settings.getSettings).providerInstances[instanceId]).toEqual(aliased);
      expect((yield* t.disk).pending).toEqual({});
    }).pipe(Effect.provide(layer)),
);

it.effect("discard leaves an instance of another driver alone", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    yield* t.settings.updateProviderInstance({
      operation: "upsert",
      instanceId,
      instance: {
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        config: { homePath: t.path.join(t.stateDir, "accounts", "homes", instanceId) },
      },
    });

    yield* t.registry.discardSignIn({ instanceId });

    expect(t.calls).toEqual([]);
    expect((yield* t.settings.getSettings).providerInstances[instanceId]?.driver).toBe("codex");
    expect((yield* t.disk).pending).toEqual({});
  }).pipe(Effect.provide(layer)),
);

it.effect("discard keeps the pending sign-in when the controller is replaced before lookup", () =>
  Effect.gen(function* () {
    const replacement = {
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      config: { homePath: "/replacement" },
    };
    let installReplacement: Effect.Effect<void> = Effect.void;
    const calls: string[] = [];
    const auth = yield* ProviderAuthService.makeProviderAuthService.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            getInstance: () =>
              Effect.suspend(() => installReplacement).pipe(
                Effect.as({
                  instanceId,
                  driverKind: replacement.driver,
                  enabled: true,
                  displayName: undefined,
                  continuationIdentity: {
                    driverKind: replacement.driver,
                    continuationKey: "claude:home:/replacement",
                  },
                  get snapshot(): never {
                    throw new Error("Unexpected snapshot read");
                  },
                  get orchestrationAdapter(): never {
                    throw new Error("Unexpected adapter read");
                  },
                  get textGeneration(): never {
                    throw new Error("Unexpected text generation read");
                  },
                  auth: {
                    credentialBinding: {
                      owner: "provider" as const,
                      key: "claude:home:/replacement",
                    },
                    start: () => Effect.die("Unexpected start"),
                    complete: () => Effect.die("Unexpected complete"),
                    cancel: () => Effect.die("Unexpected cancel"),
                    subscribe: () => Stream.die("Unexpected subscribe"),
                    logout: (stopSessions) =>
                      stopSessions.pipe(
                        Effect.andThen(Effect.sync(() => calls.push("logout"))),
                        Effect.as(authState("idle")),
                      ),
                  },
                }),
              ),
            listInstances: Effect.succeed([]),
          }),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getRecoveryThreadIds: () => Effect.succeed([]),
          }),
          Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
        ),
      ),
    );
    const t = yield* start([], {}, auth.logout);
    yield* t.prepare;
    const before = yield* t.disk;
    installReplacement = t.settings
      .updateProviderInstance({ operation: "upsert", instanceId, instance: replacement })
      .pipe(Effect.asVoid, Effect.orDie);

    const discarded = yield* Effect.result(t.registry.discardSignIn({ instanceId }));

    expect(calls).toEqual([]);
    expect((yield* t.settings.getSettings).providerInstances[instanceId]).toEqual(replacement);
    expect((yield* t.disk).pending).toEqual(before.pending);
    expect(discarded).toMatchObject({ _tag: "Failure", failure: { reason: "probeFailed" } });
  }).pipe(Effect.provide(layer)),
);

it.effect("discard does not remove a replacement that appears during logout", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    const replacement = {
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      config: { homePath: "/elsewhere" },
    };
    t.afterLogout(
      t.settings.updateProviderInstance({ operation: "remove", instanceId }).pipe(
        Effect.andThen(
          t.settings.updateProviderInstance({
            operation: "create",
            instanceId,
            instance: replacement,
          }),
        ),
        Effect.orDie,
        Effect.asVoid,
      ),
    );

    yield* t.registry.discardSignIn({ instanceId });

    expect(t.calls).toEqual(["logout"]);
    expect((yield* t.settings.getSettings).providerInstances[instanceId]).toEqual(replacement);
    expect((yield* t.disk).pending).toEqual({});
  }).pipe(Effect.provide(layer)),
);

it.effect("discard logs out and removes a prepared codex sign-in", () =>
  Effect.gen(function* () {
    const t = yield* start();
    const codexSignIn = ProviderInstanceId.make("codex_account_1");
    yield* t.registry.prepareSignIn({ provider: "codex" });
    t.results.set(codexSignIn, { _tag: "signedOut" });
    yield* t.registry.discardSignIn({ instanceId: codexSignIn });
    expect(t.calls).toEqual(["logout"]);
    expect((yield* t.settings.getSettings).providerInstances[codexSignIn]).toBeUndefined();
    expect((yield* t.disk).pending).toEqual({});
  }).pipe(Effect.provide(layer)),
);

it.effect("retries expired pending sign-ins on periodic checks and leaves younger ones alone", () =>
  Effect.gen(function* () {
    const t = yield* start([provider(codexId)]);
    yield* t.snapshot((s) => s.signIns.some((signIn) => signIn.instanceId === codexId));
    yield* t.prepare;
    yield* TestClock.adjust("1 hour");
    expect(t.calls).toEqual([]);
    const younger = yield* t.prepare;
    t.fail.add("logout");
    const codexLogin = t.results.get(codexId)!;
    t.results.set(codexId, { _tag: "signedOut" });

    yield* TestClock.adjust("15 minutes");
    yield* t.snapshot((s) => s.signIns.some((signIn) => signIn.status === "signedOut"));

    expect(t.calls).toEqual(["logout"]);
    expect(Object.keys((yield* t.disk).pending)).toEqual([instanceId, younger.instanceId]);
    t.fail.delete("logout");
    t.results.set(codexId, codexLogin);

    yield* TestClock.adjust("15 minutes");
    yield* t.snapshot((s) => s.signIns.some((signIn) => signIn.status === "signedIn"));

    expect(t.calls).toEqual(["logout", "logout"]);
    expect(Object.keys((yield* t.disk).pending)).toEqual([younger.instanceId]);
    const { providerInstances } = yield* t.settings.getSettings;
    expect(providerInstances[instanceId]).toBeUndefined();
    expect(providerInstances[younger.instanceId]?.enabled).toBe(true);
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses unknown targets before contacting a provider", () =>
  Effect.gen(function* () {
    const t = yield* start();
    expect((yield* Effect.flip(t.registry.update({ accountKey, label: "Main" }))).reason).toBe(
      "unknownAccount",
    );
    expect((yield* Effect.flip(t.registry.renamePool({ poolKey, name: "Main" }))).reason).toBe(
      "unknownPool",
    );
    expect((yield* Effect.flip(t.registry.readBack({ instanceId }))).reason).toBe(
      "unknownInstance",
    );
    expect((yield* Effect.flip(t.registry.signOut({ instanceId }))).reason).toBe("unknownInstance");
    expect((yield* Effect.flip(t.registry.recheck({ instanceId }))).reason).toBe("unknownInstance");
    expect(
      (yield* Effect.flip(t.registry.resolveMismatch({ instanceId, resolution: "registerAsNew" })))
        .reason,
    ).toBe("unknownInstance");
    expect(
      (yield* Effect.flip(
        t.registry.discardSignIn({ instanceId: ProviderInstanceId.make("constructor") }),
      )).reason,
    ).toBe("notPending");
    expect(t.calls).toEqual([]);
    expect(t.probes).toEqual([]);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "read-back suspends a drifting login and resolution checks the observed key and scope again",
  () =>
    Effect.gen(function* () {
      const t = yield* start();
      yield* t.prepare;
      yield* t.registry.confirm(confirm);
      t.results.set(instanceId, { ...login, accountKey: otherKey });
      expect((yield* t.registry.readBack({ instanceId })).identity.accountKey).toBe(otherKey);
      expect(
        (yield* t.snapshot()).signIns.map((s) => [
          s.status,
          s.accountKey,
          s.observedAccountKey,
          s.eligibleForAutomatic,
        ]),
      ).toEqual([["mismatch", accountKey, otherKey, false]]);
      const resolve = t.registry.resolveMismatch({ instanceId, resolution: "registerAsNew" });
      yield* t.registry.setMachineScope({ scope: "work" });
      expect((yield* Effect.flip(resolve)).reason).toBe("outsideMachineBoundary");
      t.results.set(instanceId, login);
      expect((yield* Effect.flip(resolve)).reason).toBe("identityChanged");
      expect((yield* t.disk).bindings).toEqual({ [instanceId]: binding });
    }).pipe(Effect.provide(layer)),
);

it.effect("keeps a pending instance available for retry after a failed logout", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    const before = yield* t.disk;
    t.fail.add("logout");
    expect((yield* Effect.flip(t.registry.discardSignIn({ instanceId }))).reason).toBe(
      "probeFailed",
    );
    expect(t.calls).toEqual(["logout"]);
    expect(yield* t.disk).toEqual(before);
    expect((yield* t.settings.getSettings).providerInstances[instanceId]?.displayName).toBe(
      "Claude account",
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses cross-provider pools and preserves the binding when provider logout fails", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    expect(
      (yield* Effect.flip(
        t.registry.confirm({ ...confirm, poolKey: AccountPoolKey.make("codex:personal") }),
      )).reason,
    ).toBe("unknownPool");
    expect((yield* t.settings.getSettings).providerInstances[instanceId]?.displayName).toBe(
      "Claude account",
    );
    yield* t.registry.confirm(confirm);
    t.fail.add("logout");
    expect((yield* Effect.flip(t.registry.signOut({ instanceId }))).reason).toBe("probeFailed");
    expect((yield* t.disk).bindings).toEqual({ [instanceId]: binding });
  }).pipe(Effect.provide(layer)),
);

it.effect("signs out a binding after its provider instance is removed from settings", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    yield* t.registry.confirm(confirm);
    yield* t.settings.updateProviderInstance({ operation: "remove", instanceId });
    expect((yield* t.snapshot()).accounts).toEqual([entry]);
    t.fail.add("logout");

    yield* t.registry.signOut({ instanceId });

    expect(t.calls).toEqual([]);
    expect(yield* t.snapshot()).toMatchObject({ accounts: [], pools: [], signIns: [] });
  }).pipe(Effect.provide(layer)),
);

it.effect("discards a pending sign-in after its provider instance is removed from settings", () =>
  Effect.gen(function* () {
    const t = yield* start();
    yield* t.prepare;
    yield* t.settings.updateProviderInstance({ operation: "remove", instanceId });
    expect((yield* t.disk).pending).toEqual({
      [instanceId]: { provider: "claudeAgent", createdAt: now },
    });
    const before = yield* t.snapshot();
    t.fail.add("subscribe");

    expect((yield* Effect.flip(t.registry.confirm(confirm))).reason).toBe("unknownInstance");
    expect((yield* t.settings.getSettings).providerInstances[instanceId]).toBeUndefined();
    yield* t.registry.discardSignIn({ instanceId });

    expect(t.calls).toEqual([]);
    expect((yield* t.disk).pending).toEqual({});
    expect(yield* t.snapshot()).toEqual(before);
    expect((yield* Effect.flip(t.registry.discardSignIn({ instanceId }))).reason).toBe(
      "notPending",
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("rechecks saved bindings on restart without adopting the observed replacement", () =>
  Effect.gen(function* () {
    const store = yield* AccountRegistryStore.open();
    yield* store.write({
      ...store.initial,
      accounts: {
        [otherKey]: {
          ...entry,
          key: otherKey,
          provider: "claudeAgent",
          planKind: "individual",
          scope: "personal",
          icon: "star",
        },
      },
      bindings: { [instanceId]: { ...binding, accountKey: otherKey, origin: "adopted" } },
      poolNames: { [poolKey]: { name: "Main", updatedAt: now } },
    });
    const t = yield* start([provider(instanceId)]);
    const snapshot = yield* t.snapshot((s) => s.signIns[0]?.checkedAt !== null);
    expect(snapshot.signIns).toEqual([
      {
        instanceId,
        accountKey: otherKey,
        origin: "adopted",
        status: "mismatch",
        mismatchKind: "otherAccount",
        observedAccountKey: accountKey,
        loginExpiresAt: null,
        boundaryOverride: false,
        eligibleForAutomatic: false,
        checkedAt: now,
      },
    ]);
    expect(snapshot.accounts).toEqual([{ ...entry, key: otherKey }]);
    expect(snapshot.pools).toEqual([
      {
        key: poolKey,
        provider: "claudeAgent",
        scope: "personal",
        organizationId: null,
        name: "Main",
        nameUpdatedAt: now,
        accountKeys: [otherKey],
      },
    ]);
    expect(t.probes).toEqual([instanceId]);
  }).pipe(Effect.provide(layer)),
);

const ready = (t: Effect.Success<ReturnType<typeof start>>) =>
  t.pools.subscribe().pipe(
    Stream.filter((s) => s.state === "ready"),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

it.effect(
  "parks the first pass, serves existing bindings and keeps failed and stalled checks at 60 seconds",
  () =>
    Effect.gen(function* () {
      const store = yield* AccountRegistryStore.open();
      const old = {
        ...store.initial,
        accounts: {
          [accountKey]: {
            ...entry,
            provider: "claudeAgent",
            icon: "star",
            planKind: "individual",
            scope: "personal",
          },
          [workKey]: {
            ...entry,
            key: workKey,
            provider: "codex",
            icon: "star",
            planKind: "organization",
            scope: "work",
            organizationId: "1",
            plan: "team",
          },
        },
        bindings: {
          [instanceId]: { ...binding, origin: "addAccount" },
          [codexId]: { ...binding, origin: "adopted", accountKey: workKey },
        },
      } as const;
      yield* store.write(old);
      const activate = yield* Deferred.make<void>();
      const t = yield* start([provider(instanceId), provider(codexId)], {}, undefined, true).pipe(
        Effect.provideService(ServerActivation, Deferred.await(activate)),
      );
      const before = yield* t.pools.read;
      expect(before.state).toBe("notConverted");
      expect(before.book.memberships.map((m) => [m.accountKey, m.poolId])).toEqual([
        [accountKey, poolKey],
        [workKey, "codex:org:1"],
      ]);
      expect(t.probes).toEqual([]);
      t.results.set(codexId, { _tag: "failed", message: "Unavailable" });
      t.pause(instanceId);
      yield* Deferred.succeed(activate, undefined);
      yield* Deferred.await(t.started);
      yield* t.snapshot((s) =>
        s.signIns.some((si) => si.instanceId === codexId && si.checkedAt !== null),
      );
      expect(yield* t.pools.read).toEqual({ ...before, state: "converting" });
      expect(
        (yield* Effect.flip(t.pools.merge({ ...before.book, pools: [ownerPool] }))).reason,
      ).toBe("bookReadOnly");
      yield* t.registry.setMachineScope({ scope: "personal" });
      yield* TestClock.adjust("59999 millis");
      expect(yield* t.pools.read).toEqual({ ...before, state: "converting" });
      yield* TestClock.adjust("1 milli");
      const converted = yield* ready(t);
      expect(converted.conversion?.at).toBe(60000);
      expect(converted.book.accounts).toEqual(before.book.accounts);
      expect(converted.book.memberships).toEqual(before.book.memberships);
      expect(yield* t.disk).toEqual({ ...old, machineScope: "personal" });
      expect(t.probes).toEqual([instanceId, codexId]);
    }).pipe(Effect.provide(layer)),
);

it.effect("registry moves and renames persist without a pool file until reconversion", () =>
  Effect.gen(function* () {
    const store = yield* AccountRegistryStore.open();
    yield* store.write({
      ...store.initial,
      accounts: { [accountKey]: { ...entry, scope: "work", poolOverride: workPool } },
      bindings: { [instanceId]: { ...binding, origin: "adopted" } },
    });
    const activate = yield* Deferred.make<void>();
    const t = yield* start([provider(instanceId)], {}, undefined, true).pipe(
      Effect.provideService(ServerActivation, Deferred.await(activate)),
    );
    yield* t.registry.renamePool({ poolKey: workPool, name: "Office" });
    expect((yield* t.pools.read).book.pools[0]?.settings.name).toBe("Office");
    yield* Deferred.succeed(activate, undefined);
    yield* ready(t);
    yield* t.pools.undoConversion();
    expect((yield* t.snapshot()).pools[0]?.name).toBe("Office");
    const moved = yield* t.registry.update({ accountKey, poolKey, poolOverride: false });
    expect(moved.poolOverride).toBeNull();
    expect(moved.scope).toBe("personal");
    yield* t.registry.renamePool({ poolKey, name: "Home" });
    expect((yield* t.disk).poolNames[poolKey]?.name).toBe("Home");
    expect((yield* t.disk).accounts[accountKey]?.poolOverride).toBeNull();
    expect((yield* t.snapshot()).pools[0]).toMatchObject({ key: poolKey, name: "Home" });
    const undone = yield* t.pools.read;
    expect(undone.state).toBe("undone");
    expect(undone.book.pools[0]).toMatchObject({ id: poolKey, settings: { name: "Home" } });
    expect(yield* t.fs.exists(t.path.join(t.stateDir, "accounts", "pools.json"))).toBe(false);
    yield* t.pools.convertAgain();
    expect((yield* t.pools.read).book.pools.find((p) => p.id === poolKey)?.settings.name).toBe(
      "Home",
    );
  }).pipe(Effect.provide(layer)),
);

const spareId = ProviderInstanceId.make("claudeAgent_account_2");
const claudeWorkKey = AccountKey.make("claudeAgent:2222222222222222:1");
const workLogin = {
  ...login,
  accountKey: claudeWorkKey,
  organizationId: "1",
  plan: "team",
} as const;

/** Two signed-in Claude accounts and the real planner; `used` can change between readings. */
const plannerWhilePoolsAre = Effect.fnUntraced(function* (
  state: "undone" | "notConverted" | "readOnly" | "ready",
  second: typeof workLogin | (typeof login & { readonly accountKey: AccountKey }),
  used: Record<AccountKey, number>,
) {
  const t = yield* start([provider(instanceId)], {}, undefined, state !== "notConverted");
  if (state !== "notConverted") yield* ready(t);
  t.results.set(spareId, second);
  yield* t.publish([provider(instanceId), provider(spareId)]);
  yield* t.snapshot((s) => s.signIns.filter((i) => i.status === "signedIn").length === 2);
  if (state === "undone") yield* t.pools.undoConversion();
  if (state === "readOnly") {
    yield* t.fs.writeFileString(t.path.join(t.stateDir, "accounts", "pools.json"), "{");
    const edit = { _tag: "setPoolSwitch", poolId: poolKey, switchAutomatically: true } as const;
    yield* Effect.flip(t.pools.edit(edit, "person"));
  }
  expect((yield* t.pools.read).state).toBe(state);
  const reading = (key: AccountKey) => ({
    accountKey: key,
    providerInstanceIds: [],
    windows: [
      {
        windowId: "session",
        kind: "session" as const,
        label: "5-hour",
        usedPercent: used[key]!,
        resetsAt: null,
        windowDurationMins: 300,
        observedAt: now,
        stale: false,
        pointsPerHour: null,
        pace: null,
        runsOutAt: null,
        unusedAtResetPercent: null,
      },
    ],
    limitedUntil: null,
    activeSessions: 0,
    lastReadingAt: now,
  });
  const services = yield* Layer.build(
    AccountTurnPlanner.layerWithServices.pipe(
      Layer.provide(AccountSwitchingState.layer),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeedContext(t.context),
          Layer.mock(UsageInsights.UsageInsights)({
            read: () =>
              Effect.sync(() => ({
                environmentId,
                asOf: now,
                status: { state: "ready", reason: null, lastIngestAt: null, otelReceiver: "off" },
                body: {
                  _tag: "accounts",
                  result: [reading(accountKey), reading(second.accountKey)],
                },
              })),
          }),
          Layer.mock(ClaudeTranscriptOverlay.ClaudeTranscriptOverlay)({
            ensure: () => Effect.succeed([]),
          }),
          Layer.mock(ProviderInstanceRegistryMutator)({ rebuild: () => Effect.void }),
          Layer.mock(ProjectStore.ProjectStoreV2)({}),
          Layer.mock(ProjectionStore.ProjectionStoreV2)({}),
          Layer.mock(UsageLedgerStore.UsageLedgerStore)({}),
          Layer.mock(ClaudePoolMemory.ClaudePoolMemory)({
            prepare: () => Effect.succeed(null),
          }),
          SecureRandom.layerWebCrypto,
        ),
      ),
    ),
  );
  // Past the age at which the switching state reads usage again.
  const readUsageAgain = TestClock.adjust("2 minutes");
  yield* readUsageAgain;
  const planner = Context.get(services, AccountTurnPlanner.AccountTurnPlanner);
  const isInstanceDisabled = () => false;
  return {
    readUsageAgain,
    switchOff: t.settings.updateSettings({
      accountSwitching: { ...DEFAULT_ACCOUNT_SWITCHING_SETTINGS, automatic: false },
    }),
    create: (
      input: Partial<Parameters<typeof planner.planThreadCreate>[0]> = {},
      on: ProviderInstanceId = instanceId,
    ) =>
      planner.planThreadCreate({
        modelSelection: { instanceId: on, model: "opus" },
        accountMode: undefined,
        isInstanceDisabled,
        ...input,
      }),
    firstTurn: (
      thread: Partial<AccountTurnPlanner.TurnStartInput["thread"]["thread"]> = {},
      on: ProviderInstanceId = instanceId,
    ) =>
      planner.planTurnStart({
        thread: {
          thread: {
            id: ThreadId.make("thread"),
            worktreePath: "/project",
            title: "Thread",
            ...thread,
          },
          runs: [],
          messages: [],
          providerThreads: [],
          providerTurns: [],
          turnItems: [],
        } as unknown as AccountTurnPlanner.TurnStartInput["thread"],
        run: {
          id: RunId.make("run"),
          modelSelection: { instanceId: on, model: "opus" },
          message: { text: "Keep going" },
        },
        isInstanceDisabled,
      }),
  };
});

const withPlannerSlot = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provide(layer),
    Effect.provideService(AccountTurnPlanner.AccountTurnPlannerSlot, { current: null }),
  );

it.effect.each([
  ["undone", "stay", instanceId],
  ["notConverted", "stay", instanceId],
  ["readOnly", "stay", instanceId],
  ["ready", "move", spareId],
] as const)(
  "while pools are %s, switching the machine off makes a turn %s",
  ([state, turn, runsOn]) =>
    Effect.gen(function* () {
      const machine = yield* plannerWhilePoolsAre(
        state,
        { ...login, accountKey: otherKey },
        { [accountKey]: 100, [otherKey]: 10 },
      );
      expect(yield* machine.firstTurn()).toMatchObject({
        _tag: "move",
        modelSelection: { instanceId: spareId },
      });
      expect((yield* machine.create()).modelSelection.instanceId).toBe(spareId);
      yield* machine.switchOff;
      expect((yield* machine.firstTurn())._tag).toBe(turn);
      expect((yield* machine.create()).modelSelection.instanceId).toBe(runsOn);
    }).pipe(withPlannerSlot),
);

const machineSwitchStates = ["undone", "notConverted", "readOnly"] as const;

it.effect.each(
  machineSwitchStates.flatMap((state) => [
    { state, work: "available", workUsed: 10 },
    { state, work: "used up", workUsed: 100 },
  ]),
)(
  "while pools are $state and the switch is off, a personal login needs a yes for work with work $work",
  ({ state, workUsed }) =>
    Effect.gen(function* () {
      const machine = yield* plannerWhilePoolsAre(state, workLogin, {
        [accountKey]: 10,
        [claudeWorkKey]: workUsed,
      });
      yield* machine.switchOff;
      const { modelSelection, accountPool } = yield* machine.create({
        projectPoolId: workPool,
        person: true,
      });
      expect(modelSelection.instanceId).toBe(instanceId);
      expect(accountPool).toEqual({ poolId: workPool, from: "project" });
      expect(yield* machine.firstTurn({ accountPool })).toMatchObject({
        _tag: "refuse",
        error: { reason: "crossingNotAccepted" },
      });
      const yes = {
        target: { _tag: "account", accountKey },
        fromOwner: "org:1",
        toOwner: "personal",
        at: now,
      } as const;
      expect(yield* machine.firstTurn({ accountPool, acceptedCrossings: [yes] })).toEqual({
        _tag: "stay",
      });
      const own = { poolId: poolKey, from: "project" } as const;
      expect(yield* machine.firstTurn({ accountPool: own })).toEqual({ _tag: "stay" });
    }).pipe(withPlannerSlot),
);

it.effect.each(
  machineSwitchStates.flatMap((state) => [
    { state, copy: "picked", on: spareId },
    { state, copy: "other", on: instanceId },
  ]),
)(
  "while pools are $state and the switch is off, a new thread on the $copy login waits for its used-up pick",
  ({ state, on }) =>
    Effect.gen(function* () {
      const used = { [accountKey]: 10, [otherKey]: 100 };
      const machine = yield* plannerWhilePoolsAre(state, { ...login, accountKey: otherKey }, used);
      yield* machine.switchOff;
      const accountChoice = { _tag: "picked", accountKey: otherKey } as const;
      const wait = {
        reason: "pinnedLimit",
        accountKey: otherKey,
        until: null,
        canSpendKept: false,
      };
      const created = yield* machine.create({ accountChoice, person: true }, on);
      expect(created).toMatchObject({ modelSelection: { instanceId: spareId }, wait });
      expect(created.accountChoice).toEqual(accountChoice);
      const thread = { accountChoice, accountPool: created.accountPool };
      expect(yield* machine.firstTurn(thread, spareId)).toEqual({ _tag: "wait", wait });
      const repicked = { ...thread, accountChoice: { _tag: "picked", accountKey } as const };
      expect(yield* machine.firstTurn(repicked, spareId)).toMatchObject({
        _tag: "move",
        modelSelection: { instanceId },
        record: { cause: "picked" },
      });
      used[otherKey] = 10;
      yield* machine.readUsageAgain;
      expect(yield* machine.firstTurn(thread, spareId)).toEqual({ _tag: "stay" });
    }).pipe(withPlannerSlot),
);

it.effect("Undo keeps a pending sign-in and refuses unsupported pool moves", () =>
  Effect.gen(function* () {
    const t = yield* start([], {}, undefined, true);
    yield* ready(t);
    yield* t.prepare;
    yield* t.pools.undoConversion();
    expect((yield* t.disk).pending).toEqual({
      [instanceId]: { provider: "claudeAgent", createdAt: now },
    });
    expect((yield* t.pools.read).conversion?.notes).toContain("Kept 1 new sign-in.");
    const refused = yield* Effect.flip(t.registry.confirm({ ...confirm, poolKey: workPool }));
    expect(refused.reason).toBe("probeFailed");
    yield* t.registry.confirm(confirm);
    const saved = yield* t.disk;
    expect(saved.bindings[instanceId]?.origin).toBe("addAccount");
    expect(saved.pending).toEqual({});
    expect(
      (yield* Effect.flip(t.registry.update({ accountKey, poolKey: workPool, poolOverride: true })))
        .reason,
    ).toBe("probeFailed");
    expect(yield* t.disk).toEqual(saved);
    expect((yield* t.pools.read).state).toBe("undone");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "Undo publishes the restored registry, keeps new sign-ins and accepts another immediately",
  () =>
    Effect.gen(function* () {
      const t = yield* start([provider(instanceId)], {}, undefined, true);
      const converted = yield* ready(t);
      expect(t.probes).toEqual([instanceId]);
      expect(converted.book.accounts.map((a) => a.key)).toEqual([accountKey]);
      yield* t.registry.setMachineScope({ scope: "work" });
      yield* t.publish([provider(instanceId), provider(codexId)]);
      yield* t.snapshot((s) => s.accounts.length === 2);
      const changes = yield* t.registry.subscribe().pipe(Stream.toQueue({ capacity: 4 }));
      const previous = yield* Queue.take(changes);
      expect(previous.machineScope).toBe("work");
      yield* t.pools.undoConversion();
      expect(yield* Queue.take(changes)).toEqual({ ...previous, machineScope: "any" });
      const added = { ...binding, origin: "adopted", accountKey: workKey };
      expect(yield* t.disk).toEqual({
        version: 1,
        machineScope: "any",
        pending: {},
        poolNames: {},
        accounts: {
          [accountKey]: { ...entry, icon: "house", color: "#9a5bd8", label: null },
          [workKey]: {
            ...entry,
            key: workKey,
            provider: "codex",
            organizationId: "1",
            planKind: "organization",
            plan: "team",
            scope: "work",
            icon: "briefcase",
            color: "#4f7ee0",
            label: null,
          },
        },
        bindings: { [instanceId]: { ...binding, origin: "adopted" }, [codexId]: added },
      });
      const undone = yield* t.pools.read;
      expect(undone.state).toBe("undone");
      expect(undone.conversion?.notes).toEqual([
        "Kept 1 new sign-in.",
        "Restart RuCode to restore Claude setup.",
      ]);
      t.results.set(instanceId, { ...login, accountKey: otherKey });
      yield* t.registry.confirm({ ...confirm, accountKey: otherKey });
      const saved = yield* t.disk;
      expect(saved.bindings).toEqual({
        [instanceId]: { ...binding, origin: "adopted", accountKey: otherKey },
        [codexId]: added,
      });
      expect(saved.accounts[otherKey]).toEqual({ ...entry, key: otherKey });
      expect((yield* t.pools.read).state).toBe("undone");
      expect(yield* t.fs.exists(t.path.join(t.stateDir, "accounts", "pools.json"))).toBe(false);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "settles a failed login check without waiting for the deadline or dropping the binding",
  () =>
    Effect.gen(function* () {
      const store = yield* AccountRegistryStore.open();
      const saved = {
        ...store.initial,
        accounts: {
          [accountKey]: {
            ...entry,
            provider: "claudeAgent",
            icon: "star",
            planKind: "individual",
            scope: "personal",
          },
        },
        bindings: { [instanceId]: { ...binding, origin: "addAccount" } },
      } as const;
      yield* store.write(saved);
      const activate = yield* Deferred.make<void>();
      const t = yield* start([provider(instanceId)], {}, undefined, true).pipe(
        Effect.provideService(ServerActivation, Deferred.await(activate)),
      );
      const settings = yield* t.settings.getSettings;
      t.results.set(instanceId, { _tag: "failed", message: "Unavailable" });
      yield* Deferred.succeed(activate, undefined);
      const converted = yield* ready(t);
      expect(t.probes).toEqual([instanceId]);
      expect(converted.conversion?.at).toBe(0);
      expect(converted.book.memberships).toEqual([member]);
      expect(yield* t.disk).toEqual(saved);
      expect(yield* t.settings.getSettings).toEqual(settings);
      expect(t.calls).toEqual([]);
      expect(yield* t.fs.exists(t.path.join(t.stateDir, "accounts", "homes"))).toBe(false);
    }).pipe(Effect.provide(layer)),
);
