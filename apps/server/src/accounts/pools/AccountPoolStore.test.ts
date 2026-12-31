import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as AccountRegistryStore from "../AccountRegistryStore.ts";
import * as AccountPoolStore from "./AccountPoolStore.ts";
import * as PoolConversionRun from "./poolConversionRun.ts";

const layer = ServerConfig.layerTest(process.cwd(), { prefix: "account-pools-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const environmentId = EnvironmentId.make("here");
const poolId = AccountPoolKey.make("opaque");
const stamp = { at: 100, by: EnvironmentId.make("there") };
const empty = {
  version: 1,
  accounts: [],
  pools: [],
  memberships: [],
  machineDefaults: [],
  instances: [],
} as const;
const pool = {
  id: poolId,
  provider: "codex",
  existence: { removed: false, replacedBy: null, stamp },
  settings: {
    owner: null,
    name: "Home",
    switchAutomatically: true,
    keep: { _tag: "percent", left: 9 },
    stamp,
    future: "retained",
  },
} as const;
const remote = { ...empty, pools: [pool], future: { setting: 1 } };
const rename = { _tag: "renamePool", poolId, name: "Main" } as const;
const open = Effect.fn("test.open")(function* () {
  const storage = yield* PoolConversionRun.open();
  const { store } = storage;
  let registry = storage.initial;
  const pools = yield* AccountPoolStore.open({
    environmentId,
    changes: yield* Semaphore.make(1),
    registry: () => registry,
    storage,
    onRestore: (next) =>
      Effect.sync(() => {
        registry = next;
      }),
    saveRegistry: (next) =>
      store.write(next).pipe(
        Effect.map(() => {
          registry = next;
        }),
      ),
  });
  return { ...pools.service, prepare: pools.prepare };
});
const accountKey = AccountKey.make("account:main");
const instanceId = ProviderInstanceId.make("codex");
const entry = {
  key: accountKey,
  label: "Home",
  icon: "leaf",
  color: "#123abc",
  provider: "codex",
  planKind: "individual",
  organizationId: null,
  plan: "pro",
  scope: "personal",
  poolOverride: null,
  createdAt: DateTime.makeUnsafe(100),
  updatedAt: DateTime.makeUnsafe(100),
} as const;
const binding = {
  accountKey,
  origin: "addAccount",
  boundaryOverride: false,
  boundAt: DateTime.makeUnsafe(100),
} as const;
const account = {
  key: accountKey,
  owner: "personal",
  provider: "codex",
  kind: "plan",
  existence: { removed: false, stamp },
  settings: { name: "Home", icon: "leaf", color: "#123abc", stamp },
} as const;
const seedRegistry = Effect.fn("test.seedRegistry")(function* (bound: boolean) {
  const store = yield* AccountRegistryStore.open();
  const registry = {
    ...store.initial,
    accounts: { [accountKey]: entry },
    bindings: bound ? { [instanceId]: binding } : {},
  };
  yield* store.write(registry);
  return registry;
});
const files = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const dir = path.join(stateDir, "accounts");
  yield* fs.makeDirectory(dir, { recursive: true });
  return { fs, file: path.join(dir, "pools.json") };
});

it.effect("merges and publishes once, skipping identical and stale copies on disk and stream", () =>
  Effect.gen(function* () {
    const { fs, file } = yield* files;
    const store = yield* open();
    const stream = yield* store.subscribe().pipe(Stream.toQueue({ capacity: 8 }));
    expect(yield* Queue.take(stream)).toEqual({
      state: "notConverted",
      conversion: null,
      book: empty,
    });
    yield* store.merge(empty);
    expect(yield* fs.exists(file)).toBe(false);
    yield* store.merge(remote);
    const saved = { state: "ready", conversion: null, book: remote };
    expect(yield* Queue.take(stream)).toEqual(saved);
    expect(JSON.parse(yield* fs.readFileString(file))).toEqual(remote);
    expect(yield* (yield* open()).read).toEqual(saved);
    const ino = (yield* fs.stat(file)).ino;
    yield* store.merge(remote);
    yield* store.merge({
      ...remote,
      pools: [
        { ...pool, settings: { ...pool.settings, name: "Old", stamp: { ...stamp, at: 99 } } },
      ],
    });
    expect((yield* fs.stat(file)).ino).toEqual(ino);
    yield* store.edit(rename, "person");
    const renamed = {
      ...pool,
      settings: { ...pool.settings, name: "Main", stamp: { by: environmentId, at: 101 } },
    };
    expect(yield* Queue.take(stream)).toEqual({ ...saved, book: { ...remote, pools: [renamed] } });
    expect(JSON.parse(yield* fs.readFileString(file))).toEqual({ ...remote, pools: [renamed] });
  }).pipe(Effect.provide(layer)),
);

it.effect("lets an account an older server signed out be removed", () =>
  Effect.gen(function* () {
    const { fs, file } = yield* files;
    yield* seedRegistry(false);
    // An older server removes the registry binding and leaves the pool file as it was.
    yield* fs.writeFileString(
      file,
      JSON.stringify({
        ...empty,
        accounts: [account],
        instances: [
          {
            environmentId,
            instanceId,
            accountKey,
            poolId: null,
            sharesLoginOf: null,
            stamp,
          },
        ],
      }),
    );
    const store = yield* open();
    yield* store.edit({ _tag: "removeAccount", accountKey }, "person");
    expect((yield* store.read).book.accounts.map((row) => row.existence.removed)).toEqual([true]);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a rename made before the pool file exists over an older unedited copy", () =>
  Effect.gen(function* () {
    const registry = yield* seedRegistry(true);
    const store = yield* open();
    const before = (yield* store.read).book;
    const rename = yield* store.prepare(
      { ...registry, accounts: { [accountKey]: { ...entry, label: "Main" } } },
      { kind: "bind", instanceId },
    );
    yield* rename;
    // "there" sorts after "here", so it wins unless the rename carries a newer time.
    yield* store.merge({
      ...before,
      accounts: before.accounts.map((row) => ({
        ...row,
        settings: { ...row.settings, stamp: { at: 0, by: stamp.by } },
      })),
    });
    expect((yield* store.read).book.accounts.map((row) => row.settings.name)).toEqual(["Main"]);
  }).pipe(Effect.provide(layer)),
);

it.effect("creates an organization's first pool under its derived key", () =>
  Effect.gen(function* () {
    const { fs, file } = yield* files;
    yield* fs.writeFileString(file, JSON.stringify(empty));
    const registry = (yield* AccountRegistryStore.open()).initial;
    const store = yield* open();
    const company = AccountPoolKey.make("codex:org:acme");
    const confirm = yield* store.prepare(
      {
        ...registry,
        accounts: {
          [accountKey]: {
            ...entry,
            planKind: "organization",
            organizationId: "acme",
            scope: "work",
          },
        },
        bindings: { [instanceId]: binding },
      },
      { kind: "bind", instanceId, poolKey: company },
    );
    yield* confirm;
    expect((yield* store.read).book.pools.map((row) => [row.id, row.settings.owner])).toEqual([
      [company, "org:acme"],
    ]);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps a Backup membership when its pool is sent again with a new label", () =>
  Effect.gen(function* () {
    const { fs, file } = yield* files;
    const registry = yield* seedRegistry(false);
    const company = AccountPoolKey.make("codex:org:acme");
    const member = {
      poolId: company,
      accountKey,
      existence: { removed: false, crossingAcceptedAt: 100, stamp },
      settings: { backup: true, order: 1, keep: { _tag: "percent", left: 30 }, stamp },
    } as const;
    yield* fs.writeFileString(
      file,
      JSON.stringify({
        ...empty,
        accounts: [account],
        pools: [{ ...pool, id: company, settings: { ...pool.settings, owner: "org:acme" } }],
        memberships: [member],
      }),
    );
    const store = yield* open();
    const update = yield* store.prepare(
      {
        ...registry,
        accounts: { [accountKey]: { ...entry, label: "Main", poolOverride: company } },
      },
      { kind: "update", accountKey, poolKey: company },
    );
    yield* update;
    const { book } = yield* store.read;
    expect(book.accounts.map((row) => row.settings.name)).toEqual(["Main"]);
    expect(book.memberships).toEqual([member]);
  }).pipe(Effect.provide(layer)),
);

it.effect("leaves an account in its own pool when asked to move it to another owner's", () =>
  Effect.gen(function* () {
    const { fs, file } = yield* files;
    const registry = yield* seedRegistry(false);
    const second = AccountPoolKey.make("second");
    const company = AccountPoolKey.make("codex:org:acme");
    const owned = (id: AccountPoolKey, owner: string) => ({
      ...pool,
      id,
      settings: { ...pool.settings, owner },
    });
    const member = {
      poolId: second,
      accountKey,
      existence: { removed: false, crossingAcceptedAt: null, stamp },
      settings: { backup: false, order: 0, keep: null, stamp },
    };
    yield* fs.writeFileString(
      file,
      JSON.stringify({
        ...empty,
        accounts: [account],
        pools: [owned(poolId, "personal"), owned(second, "personal"), owned(company, "org:acme")],
        memberships: [member],
      }),
    );
    const store = yield* open();
    const move = yield* store.prepare(
      { ...registry, accounts: { [accountKey]: { ...entry, poolOverride: company } } },
      { kind: "update", accountKey, poolKey: company },
    );
    yield* move;
    expect((yield* store.read).book.memberships).toEqual([member]);
  }).pipe(Effect.provide(layer)),
);

it.effect("does not rewrite locally appended pools just to sort them on merge", () =>
  Effect.gen(function* () {
    const { fs, file } = yield* files;
    const store = yield* open();
    yield* store.merge(remote);
    yield* store.edit(
      { _tag: "createPool", poolId: AccountPoolKey.make("a"), provider: "codex", name: "First" },
      "person",
    );
    const before = yield* fs.readFileString(file);
    const ino = (yield* fs.stat(file)).ino;
    yield* store.merge(remote);
    expect(yield* fs.readFileString(file)).toBe(before);
    expect((yield* fs.stat(file)).ino).toEqual(ino);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps an unreadable path untouched and refuses writes", () =>
  Effect.gen(function* () {
    const { fs, file } = yield* files;
    yield* fs.makeDirectory(file);
    const store = yield* open();
    expect((yield* store.read).state).toBe("readOnly");
    expect((yield* Effect.flip(store.edit(rename, "person"))).reason).toBe("bookReadOnly");
    expect((yield* fs.stat(file)).type).toBe("Directory");
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["before", "after"] as const)(
  "recovers the actual disk state when a write fails %s rename",
  (when) =>
    Effect.gen(function* () {
      const { fs, file } = yield* files;
      yield* fs.writeFileString(file, JSON.stringify(remote));
      const failure = PlatformError.systemError({
        _tag: "Unknown",
        module: "FileSystem",
        method: "rename",
        description: "I/O failure",
      });
      const flaky = FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) => {
          expect(to).toBe(file);
          expect(from).toMatch(/t3-write-[^/]+\/contents.tmp$/);
          return when === "before"
            ? Effect.fail(failure)
            : fs.rename(from, to).pipe(Effect.andThen(Effect.fail(failure)));
        },
      });
      const store = yield* open().pipe(Effect.provideService(FileSystem.FileSystem, flaky));
      const edit = store.edit(rename, "person");
      if (when === "before") expect((yield* Effect.flip(edit)).reason).toBe("bookReadOnly");
      else yield* edit;
      const expected =
        when === "before"
          ? remote
          : {
              ...remote,
              pools: [
                {
                  ...pool,
                  settings: {
                    ...pool.settings,
                    name: "Main",
                    stamp: { at: 101, by: environmentId },
                  },
                },
              ],
            };
      expect((yield* store.read).book).toEqual(expected);
      expect(JSON.parse(yield* fs.readFileString(file))).toEqual(expected);
    }).pipe(Effect.provide(layer)),
);

it.effect("serializes concurrent edits and stamps both with the local clock", () =>
  Effect.gen(function* () {
    const store = yield* open();
    yield* store.merge(remote);
    yield* TestClock.adjust("1 second");
    yield* Effect.all(
      [
        store.edit(rename, "person"),
        store.edit({ _tag: "setPoolSwitch", poolId, switchAutomatically: false }, "person"),
      ],
      { concurrency: "unbounded" },
    );
    expect((yield* (yield* open()).read).book).toEqual({
      ...remote,
      pools: [
        {
          ...pool,
          settings: {
            ...pool.settings,
            name: "Main",
            switchAutomatically: false,
            stamp: { by: environmentId, at: 1001 },
          },
        },
      ],
    });
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  { name: "invalid JSON", contents: "{" },
  { name: "invalid records", contents: JSON.stringify({ ...remote, accounts: [null] }) },
  { name: "unsupported version", contents: JSON.stringify({ ...remote, version: 2 }) },
])(
  "protects a file containing $name both at startup and after an external change",
  ({ contents }) =>
    Effect.gen(function* () {
      const { fs, file } = yield* files;
      const running = yield* open();
      yield* fs.writeFileString(file, contents);
      const reopened = yield* open();
      expect((yield* reopened.read).state).toBe("readOnly");
      for (const store of [running, reopened]) {
        expect(
          (yield* Effect.flip(
            store.edit({ _tag: "createPool", poolId, provider: "codex", name: "Main" }, "person"),
          )).reason,
        ).toBe("bookReadOnly");
        expect((yield* Effect.flip(store.merge(remote))).reason).toBe("bookReadOnly");
        expect(yield* store.read).toEqual({ state: "readOnly", conversion: null, book: empty });
        expect(yield* fs.readFileString(file)).toBe(contents);
      }
    }).pipe(Effect.provide(layer)),
);

it.effect("refuses agents and invalid edits without mutating a valid book", () =>
  Effect.gen(function* () {
    const store = yield* open();
    yield* store.merge(remote);
    expect((yield* Effect.flip(store.edit(rename, "agent"))).reason).toBe("personRequired");
    expect(
      (yield* Effect.flip(
        store.edit({ ...rename, poolId: AccountPoolKey.make("missing") }, "person"),
      )).reason,
    ).toBe("poolNotFound");
    expect((yield* store.read).book).toEqual(remote);
  }).pipe(Effect.provide(layer)),
);

it.effect("has nothing to undo, repeat or dismiss before conversion", () =>
  Effect.gen(function* () {
    const store = yield* open();
    expect((yield* Effect.flip(store.undoConversion())).reason).toBe("nothingToUndo");
    expect((yield* Effect.flip(store.convertAgain())).reason).toBe("nothingToUndo");
    yield* store.dismissNotice();
    expect(yield* store.read).toEqual({ state: "notConverted", conversion: null, book: empty });
    const { fs, file } = yield* files;
    expect(yield* fs.exists(file)).toBe(false);
  }).pipe(Effect.provide(layer)),
);

it.effect("refuses Undo for a pool book without a backup", () =>
  Effect.gen(function* () {
    const { fs, file } = yield* files;
    yield* fs.writeFileString(file, JSON.stringify(remote));
    const store = yield* open();
    expect((yield* Effect.flip(store.undoConversion())).reason).toBe("nothingToUndo");
    expect(yield* fs.readFileString(file)).toBe(JSON.stringify(remote));
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "recognizes a launch-only copy that signed in to a different account on an older server",
  () =>
    Effect.gen(function* () {
      const { fs, file } = yield* files;
      const second = AccountKey.make("account:second");
      const copy = ProviderInstanceId.make("codex-copy");
      const store = yield* AccountRegistryStore.open();
      yield* store.write({
        ...store.initial,
        accounts: { [accountKey]: entry, [second]: { ...entry, key: second } },
        bindings: { [instanceId]: binding, [copy]: { ...binding, accountKey: second } },
      });
      const main = {
        environmentId,
        instanceId,
        accountKey,
        poolId: null,
        sharesLoginOf: null,
        stamp,
      };
      yield* fs.writeFileString(
        file,
        JSON.stringify({
          ...empty,
          accounts: [account, { ...account, key: second }],
          instances: [
            main,
            { ...main, instanceId: copy, accountKey: null, sharesLoginOf: instanceId },
          ],
        }),
      );
      expect((yield* (yield* open()).read).book.instances).toEqual([
        main,
        { ...main, instanceId: copy, accountKey: second, stamp: { at: 101, by: environmentId } },
      ]);
    }).pipe(Effect.provide(layer)),
);
