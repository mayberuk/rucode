import { describe, expect, it } from "@effect/vitest";
import { createAccountEnvironmentAtoms } from "@t3tools/client-runtime/state/accounts";
import {
  AccountKey,
  AccountPoolKey,
  AccountRegistryError,
  type AccountRegistryEntry,
  type AccountRegistrySnapshot,
} from "@t3tools/contracts/accounts";
import { AuthProvidersManageScope, type AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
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
