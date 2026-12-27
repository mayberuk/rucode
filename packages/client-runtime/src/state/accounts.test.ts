import { describe, expect, it } from "@effect/vitest";
import {
  AccountFleetCommands,
  createAccountEnvironmentAtoms,
  renamePoolEverywhere,
  updateAccountEverywhere,
} from "@t3tools/client-runtime/state/accounts";
import {
  AccountKey,
  AccountPoolKey,
  AccountRegistryError,
  AuthProvidersManageScope,
  EnvironmentId,
  ProviderInstanceId,
  WS_METHODS,
  type AccountRegistryEntry,
  type AccountRegistrySnapshot,
  type AuthSessionState,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import { BearerConnectionTarget } from "../connection/model.ts";
import { EnvironmentNotRegisteredError, EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type {
  EnvironmentRpcInput,
  EnvironmentRpcSuccess,
  EnvironmentUnaryRpcTag,
} from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));

const sessions = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(AsyncResult.initial()),
);

const devbox = EnvironmentId.make("devbox-biruk");
const work = EnvironmentId.make("devbox-work");
const macbook = EnvironmentId.make("macbook");
const instanceId = ProviderInstanceId.make("codex_account_1");
const accountKey = AccountKey.make("codex:0123456789abcdef:none");
const poolKey = AccountPoolKey.make("codex:personal");
const at = DateTime.makeUnsafe("2026-12-20T00:00:00Z");
const account = {
  key: accountKey,
  provider: "codex",
  organizationId: null,
  planKind: "individual",
  plan: "plus",
  scope: "personal",
  label: "Main",
  icon: "star",
  color: "#4f7ee0",
  poolOverride: null,
  createdAt: at,
  updatedAt: at,
} satisfies AccountRegistryEntry;

const authSession = {
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: [AuthProvidersManageScope],
  permissions: [AuthProvidersManageScope],
} satisfies AuthSessionState;

type AccountTestClient = {
  [
    Tag in Exclude<Extract<EnvironmentUnaryRpcTag, `accounts.${string}`>, `accounts.pools${string}`>
  ]?: (
    input: EnvironmentRpcInput<Tag>,
  ) => Effect.Effect<EnvironmentRpcSuccess<Tag>, AccountRegistryError>;
} & {
  [WS_METHODS.accountsSubscribe]?: (
    input: EnvironmentRpcInput<typeof WS_METHODS.accountsSubscribe>,
  ) => Stream.Stream<AccountRegistrySnapshot, AccountRegistryError>;
};

const setup = Effect.fnUntraced(function* (
  clients: ReadonlyArray<readonly [EnvironmentId, AccountTestClient]>,
) {
  const supervisors = new Map<EnvironmentId, EnvironmentSupervisor["Service"]>();
  for (const [environmentId, client] of clients) {
    const session = yield* SubscriptionRef.make(Option.some({ client } as RpcSession));
    supervisors.set(environmentId, {
      target: new BearerConnectionTarget({
        environmentId,
        label: environmentId,
        connectionId: environmentId,
      }),
      session,
    } as EnvironmentSupervisor["Service"]);
  }
  const environments = {
    run: (environmentId, effect) => {
      const supervisor = supervisors.get(environmentId);
      return supervisor === undefined
        ? Effect.fail(new EnvironmentNotRegisteredError({ environmentId }))
        : Effect.provideService(effect, EnvironmentSupervisor, supervisor);
    },
    followStream: (environmentId, stream) => {
      const supervisor = supervisors.get(environmentId);
      if (supervisor === undefined) throw new Error(`Unexpected subscription for ${environmentId}`);
      return Stream.provideService(stream, EnvironmentSupervisor, supervisor);
    },
  } as EnvironmentRegistry["Service"];
  const atoms = createAccountEnvironmentAtoms(
    Atom.runtime(Layer.succeed(EnvironmentRegistry, environments)),
  );
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  for (const [environmentId] of clients) {
    yield* AtomRegistry.mount(registry, sessions(environmentId));
    registry.set(sessions(environmentId), AsyncResult.success(authSession));
  }
  return { atoms, registry };
});

describe("account snapshots", () => {
  it.effect("shares one subscription per environment and exposes its latest snapshot", () =>
    Effect.gen(function* () {
      const initial: AccountRegistrySnapshot = {
        environmentId: devbox,
        machineScope: "any",
        accounts: [],
        pools: [],
        signIns: [],
      };
      const latest: AccountRegistrySnapshot = {
        ...initial,
        machineScope: "personal",
        accounts: [account],
      };
      const other: AccountRegistrySnapshot = {
        ...initial,
        environmentId: work,
        machineScope: "work",
      };
      const next = yield* Deferred.make<AccountRegistrySnapshot>();
      const snapshots = vi.fn((input: unknown) => {
        expect(input).toEqual({});
        return Stream.make(initial).pipe(
          Stream.concat(Stream.fromEffect(Deferred.await(next))),
          Stream.concat(Stream.never),
        );
      });
      const otherSnapshots = vi.fn((input: unknown) => {
        expect(input).toEqual({});
        return Stream.make(other).pipe(Stream.concat(Stream.never));
      });
      const { atoms, registry } = yield* setup([
        [devbox, { [WS_METHODS.accountsSubscribe]: snapshots }],
        [work, { [WS_METHODS.accountsSubscribe]: otherSnapshots }],
      ]);
      const atom = atoms.snapshot(devbox);
      expect(atoms.snapshot(devbox)).toBe(atom);
      yield* AtomRegistry.mount(registry, atom);
      expect(yield* AtomRegistry.getResult(registry, atom)).toEqual(initial);
      expect(yield* AtomRegistry.getResult(registry, atoms.snapshot(work))).toEqual(other);

      const published = yield* Queue.unbounded<AccountRegistrySnapshot>();
      const unsubscribe = registry.subscribe(atoms.snapshot(devbox), (result) => {
        if (AsyncResult.isSuccess(result)) Queue.offerUnsafe(published, result.value);
      });
      yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
      yield* Deferred.succeed(next, latest);
      expect(yield* Queue.take(published)).toEqual(latest);
      expect(yield* AtomRegistry.getResult(registry, atom)).toEqual(latest);
      expect(yield* AtomRegistry.getResult(registry, atoms.snapshot(work))).toEqual(other);
      expect(snapshots.mock.calls).toEqual([[{}]]);
      expect(otherSnapshots.mock.calls).toEqual([[{}]]);
    }),
  );

  it.effect("exposes a rejected subscription as a failed snapshot", () =>
    Effect.gen(function* () {
      const rejection = new AccountRegistryError({
        reason: "probeFailed",
        message: "Probe failed.",
      });
      const snapshots = vi.fn((input: unknown) => {
        expect(input).toEqual({});
        return Stream.fail(rejection);
      });
      const { atoms, registry } = yield* setup([
        [devbox, { [WS_METHODS.accountsSubscribe]: snapshots }],
      ]);
      expect(yield* Effect.flip(AtomRegistry.getResult(registry, atoms.snapshot(devbox)))).toEqual(
        rejection,
      );
      expect(snapshots.mock.calls).toEqual([[{}]]);
    }),
  );
});

const patch = {
  label: null,
  icon: "leaf",
  color: "#9a5bd8",
  poolKey,
  poolOverride: false,
} as const;
const environmentIds = [devbox, work, macbook];
const instance = { instanceId };

describe("account commands", () => {
  it.effect.each([
    [
      "prepareSignIn",
      WS_METHODS.accountsPrepareSignIn,
      { provider: "codex" },
      { instanceId, homePath: "/accounts/homes/codex_account_1" },
    ],
    [
      "readBack",
      WS_METHODS.accountsReadBack,
      instance,
      {
        instanceId,
        identity: {
          provider: "codex",
          accountKey,
          organizationId: null,
          planKind: "individual",
          plan: "plus",
          loginExpiresAt: null,
        },
        registered: account,
        derivedPoolKey: poolKey,
        machineVerdict: "allowed",
      },
    ],
    [
      "confirm",
      WS_METHODS.accountsConfirm,
      {
        instanceId,
        accountKey,
        label: "Main",
        icon: "star",
        color: "#4f7ee0",
        poolKey,
        poolOverride: false,
        boundaryOverride: false,
      },
      account,
    ],
    ["discardSignIn", WS_METHODS.accountsDiscardSignIn, instance, undefined],
    ["update", WS_METHODS.accountsUpdate, { accountKey, label: "Main" }, account],
    ["renamePool", WS_METHODS.accountsRenamePool, { poolKey, name: "Work" }, undefined],
    ["setMachineScope", WS_METHODS.accountsSetMachineScope, { scope: "personal" }, undefined],
    [
      "resolveMismatch",
      WS_METHODS.accountsResolveMismatch,
      { instanceId, resolution: "registerAsNew" },
      account,
    ],
    ["signOut", WS_METHODS.accountsSignOut, instance, undefined],
    ["recheck", WS_METHODS.accountsRecheck, {}, undefined],
  ] as const)(
    "%s gates access and forwards its payload to %s",
    ([name, method, payload, response]) =>
      Effect.gen(function* () {
        const rpc = vi.fn((input: unknown) =>
          Effect.sync(() => {
            expect(input).toEqual(payload);
            return response;
          }),
        );
        const { atoms, registry } = yield* setup([[devbox, { [method]: rpc }]]);
        const command = atoms[name];
        const run = () => command.run(registry, { environmentId: devbox, input: payload as never });
        registry.set(
          sessions(devbox),
          AsyncResult.success({ ...authSession, scopes: [], permissions: [] }),
        );
        expect(registry.get(command.permissionAtom(devbox))).toBe(false);
        expect(yield* Effect.flip(run())).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthProvidersManageScope,
        });
        expect(rpc.mock.calls).toEqual([]);

        registry.set(sessions(devbox), AsyncResult.success(authSession));
        expect(registry.get(command.permissionAtom(devbox))).toBe(true);
        expect(yield* run()).toEqual(response);
        expect(rpc.mock.calls).toEqual([[payload]]);
      }),
  );

  it.effect("serializes different account writes on the same environment", () =>
    Effect.gen(function* () {
      const updateStarted = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const rename = vi.fn((input: unknown) =>
        Effect.sync(() => {
          expect(input).toEqual({ poolKey, name: "Work" });
        }),
      );
      const { atoms, registry } = yield* setup([
        [
          devbox,
          {
            [WS_METHODS.accountsUpdate]: (input) =>
              Effect.gen(function* () {
                expect(input).toEqual({ accountKey, label: "Main" });
                yield* Deferred.succeed(updateStarted, undefined);
                yield* Deferred.await(release);
                return account;
              }),
            [WS_METHODS.accountsRenamePool]: rename,
          },
        ],
        [work, { [WS_METHODS.accountsRenamePool]: rename }],
      ]);
      const update = yield* atoms.update
        .run(registry, { environmentId: devbox, input: { accountKey, label: "Main" } })
        .pipe(Effect.forkChild);
      yield* Deferred.await(updateStarted);
      const renameOn = (environmentId: EnvironmentId) =>
        atoms.renamePool.run(registry, { environmentId, input: { poolKey, name: "Work" } });
      const queued = yield* Effect.forkChild(renameOn(devbox), { startImmediately: true });
      yield* renameOn(work);
      expect(rename.mock.calls).toEqual([[{ poolKey, name: "Work" }]]);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(update);
      yield* Fiber.join(queued);
      expect(rename.mock.calls).toEqual([[{ poolKey, name: "Work" }], [{ poolKey, name: "Work" }]]);
    }),
  );
});

describe("account fleet writes", () => {
  it.effect.each([
    {
      name: "updates the account",
      method: WS_METHODS.accountsUpdate,
      payload: { ...patch, accountKey },
      response: { ...account, label: null, icon: "leaf", color: "#9a5bd8" },
      run: () => updateAccountEverywhere({ accountKey, patch, environmentIds }),
      rejection: new AccountRegistryError({
        reason: "unknownAccount",
        message: "Unknown account.",
      }),
    },
    {
      name: "clears the pool name",
      method: WS_METHODS.accountsRenamePool,
      payload: { poolKey, name: null },
      response: undefined,
      run: () => renamePoolEverywhere({ poolKey, name: null, environmentIds }),
      rejection: new AccountRegistryError({ reason: "unknownPool", message: "Unknown pool." }),
    },
  ] as const)("$name on all three machines once and reports the rejected write", (test) =>
    Effect.gen(function* () {
      const started = yield* Queue.unbounded<EnvironmentId>();
      const release = yield* Deferred.make<void>();
      const applied: EnvironmentId[] = [];
      const clients = environmentIds.map((environmentId) => {
        const write = vi.fn((input: unknown) =>
          Effect.gen(function* () {
            expect(input).toEqual(test.payload);
            yield* Queue.offer(started, environmentId);
            yield* Deferred.await(release);
            if (environmentId === work) return yield* test.rejection;
            applied.push(environmentId);
            return test.response;
          }),
        );
        return { environmentId, write };
      });
      const { atoms, registry } = yield* setup(
        clients.map(({ environmentId, write }) => [environmentId, { [test.method]: write }]),
      );
      const fiber = yield* test
        .run()
        .pipe(
          Effect.provideService(AccountFleetCommands, atoms),
          Effect.provideService(AtomRegistry.AtomRegistry, registry),
          Effect.forkChild,
        );
      const inFlight = [
        yield* Queue.take(started),
        yield* Queue.take(started),
        yield* Queue.take(started),
      ];
      expect(inFlight.sort()).toEqual([devbox, work, macbook].sort());
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(fiber)).toEqual({ failed: [work] });
      expect(applied.sort()).toEqual([devbox, macbook].sort());
      for (const { write } of clients) expect(write.mock.calls).toEqual([[test.payload]]);
    }),
  );

  it.effect("attempts a repeated environment once and reports its failure once", () =>
    Effect.gen(function* () {
      const write = vi.fn((input: unknown) => {
        expect(input).toEqual({ poolKey, name: "Work" });
        return Effect.fail(
          new AccountRegistryError({ reason: "unknownPool", message: "Unknown pool." }),
        );
      });
      const { atoms, registry } = yield* setup([
        [work, { [WS_METHODS.accountsRenamePool]: write }],
      ]);
      const result = yield* renamePoolEverywhere({
        poolKey,
        name: "Work",
        environmentIds: [work, work],
      }).pipe(
        Effect.provideService(AccountFleetCommands, atoms),
        Effect.provideService(AtomRegistry.AtomRegistry, registry),
      );
      expect(result).toEqual({ failed: [work] });
      expect(write.mock.calls).toEqual([[{ poolKey, name: "Work" }]]);
    }),
  );

  it.effect("reports an unexpected RPC failure without cancelling other writes", () =>
    Effect.gen(function* () {
      const expected = { accountKey, label: "Spare" };
      const rejected = vi.fn((input: unknown) => {
        expect(input).toEqual(expected);
        return Effect.die(new Error("Unexpected RPC failure"));
      });
      const applied = vi.fn((input: unknown) =>
        Effect.sync(() => {
          expect(input).toEqual(expected);
          return { ...account, label: "Spare" };
        }),
      );
      const { atoms, registry } = yield* setup([
        [work, { [WS_METHODS.accountsUpdate]: rejected }],
        [macbook, { [WS_METHODS.accountsUpdate]: applied }],
      ]);
      const result = yield* updateAccountEverywhere({
        accountKey,
        patch: { label: "Spare" },
        environmentIds: [work, macbook],
      }).pipe(
        Effect.provideService(AccountFleetCommands, atoms),
        Effect.provideService(AtomRegistry.AtomRegistry, registry),
      );
      expect(result).toEqual({ failed: [work] });
      expect(rejected.mock.calls).toEqual([[expected]]);
      expect(applied.mock.calls).toEqual([[expected]]);
    }),
  );
});
