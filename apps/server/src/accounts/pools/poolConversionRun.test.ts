import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_SERVER_SETTINGS,
  ServerSettingsError,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as AccountPoolStore from "./AccountPoolStore.ts";
import * as PoolConversionRun from "./poolConversionRun.ts";

const layer = ServerConfig.layerTest(process.cwd(), { prefix: "pool-conversion-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const environmentId = EnvironmentId.make("Desk");
const instanceId = ProviderInstanceId.make("spare");
const key = AccountKey.make("work");
const poolId = AccountPoolKey.make("claudeAgent:org:office");
const at = "2026-01-01T00:00:00.000Z";
const original =
  JSON.stringify(
    {
      version: 1,
      machineScope: "any",
      accounts: {
        work: {
          key,
          label: "Office",
          icon: "leaf",
          color: "#123abc",
          provider: "claudeAgent",
          planKind: "organization",
          organizationId: "office",
          plan: "team",
          scope: "work",
          poolOverride: null,
          createdAt: at,
          updatedAt: at,
        },
      },
      bindings: {
        spare: { accountKey: key, origin: "addAccount", boundaryOverride: false, boundAt: at },
      },
      pending: {},
      poolNames: {},
    },
    null,
    2,
  ) + "\r\n";
const notice = {
  at: 1000,
  dismissed: false,
  canUndo: true,
  setupHomes: [instanceId],
  notes: ["Office on Desk will use your plugins, rules and settings"],
};
const undone = { ...notice, canUndo: false, notes: ["Restart RuCode to restore Claude setup."] };
const rename = { _tag: "renamePool", poolId, name: "Changed" } as const;
const seed = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const dir = path.join(stateDir, "accounts");
  yield* fs.makeDirectory(dir, { recursive: true });
  const registry = path.join(dir, "registry.json");
  const pools = path.join(dir, "pools.json");
  const journal = path.join(dir, "pool-conversion.json");
  yield* fs.writeFileString(registry, original);
  yield* TestClock.adjust("1 second");
  const backups = fs
    .readDirectory(dir)
    .pipe(
      Effect.map((files) =>
        files.filter((name) => name.startsWith("registry-")).map((name) => path.join(dir, name)),
      ),
    );
  return { fs, dir, registry, pools, journal, backups };
});

const open = Effect.fn("test.open")(function* (
  settings: Effect.Effect<ServerSettings, ServerSettingsError> = Effect.succeed(
    DEFAULT_SERVER_SETTINGS,
  ),
) {
  const storage = yield* PoolConversionRun.open();
  let registry = storage.initial;
  let checks = 0;
  const { service, startup, prepare } = yield* AccountPoolStore.open({
    environmentId,
    changes: yield* Semaphore.make(1),
    storage,
    registry: () => registry,
    saveRegistry: (next) =>
      storage.store.write(next).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            registry = next;
          }),
        ),
      ),
    onRestore: (next) =>
      Effect.sync(() => {
        registry = next;
      }),
    conversion: {
      settings,
      check: Effect.sync(() => {
        checks++;
      }),
    },
  });
  return { ...service, startup, prepare, registry: () => registry, checks: () => checks };
});

const failWrite = (
  files: Effect.Success<typeof seed>,
  sequence: readonly string[],
  failAt = sequence.length,
) => {
  const { fs, dir, pools } = files;
  const writes: string[] = [];
  const fail = (name: string) => {
    writes.push(name);
    expect(name).toBe(sequence[writes.length - 1]);
    return writes.length === failAt;
  };
  const error = PlatformError.systemError({
    _tag: "Unknown",
    module: "FileSystem",
    method: "rename",
    description: "Interrupted write",
  });
  const flaky = FileSystem.FileSystem.of({
    ...fs,
    rename: (from, to) => {
      expect(from).toMatch(/t3-write-[^/]+\/contents.tmp$/);
      expect(to.startsWith(dir + "/")).toBe(true);
      const name = to.slice(dir.length + 1);
      return fail(/^registry-1970-01-01T00-00-01.*\.json$/.test(name) ? "backup" : name)
        ? Effect.fail(error)
        : fs.rename(from, to);
    },
    remove: (file, options) => {
      if (file === pools && fail("remove")) return Effect.fail(error);
      return fs.remove(file, options);
    },
  });
  return { flaky, writes };
};

const conversionWrites = [
  "backup",
  "pool-conversion.json",
  "pool-conversion.json",
  "pools.json",
  "pool-conversion.json",
];
it.effect.each(
  ["backup", "intent", "notice", "book", "completion"].map((step, i) => ({ step, length: i + 1 })),
)("recovers conversion after failing the $step write", ({ length }) =>
  Effect.gen(function* () {
    const files = yield* seed;
    const { fs, registry, pools, journal, backups } = files;
    const sequence = conversionWrites.slice(0, length);
    const { flaky, writes } = failWrite(files, sequence);
    const first = yield* open().pipe(Effect.provideService(FileSystem.FileSystem, flaky));
    const before = yield* first.read;
    expect((yield* Effect.flip(first.startup)).reason).toBe("bookReadOnly");
    expect(writes).toEqual(sequence);
    expect(yield* fs.readFileString(registry)).toBe(original);
    expect(yield* fs.exists(pools)).toBe(length === 5);
    expect(yield* fs.exists(journal)).toBe(length >= 3);
    if (length === 1) {
      expect((yield* first.read).conversion).toEqual({
        at: 1000,
        dismissed: false,
        setupHomes: [],
        canUndo: false,
        notes: ["Could not back up the account registry. Your account groups are unchanged."],
      });
    }
    if (length < 5) {
      expect((yield* first.read).book).toEqual(before.book);
      expect((yield* first.read).state).toBe("notConverted");
      expect((yield* first.read).conversion?.canUndo).toBe(false);
      expect((yield* Effect.flip(first.merge({ ...before.book, pools: [] }))).reason).toBe(
        "bookReadOnly",
      );
      expect((yield* Effect.flip(first.edit(rename, "person"))).reason).toBe("bookReadOnly");
      expect(yield* fs.exists(pools)).toBe(false);
    } else {
      const blocked = failWrite(files, ["pool-conversion.json"]);
      const readOnly = yield* open().pipe(
        Effect.provideService(FileSystem.FileSystem, blocked.flaky),
      );
      expect((yield* readOnly.read).state).toBe("readOnly");
      expect(JSON.parse(yield* fs.readFileString(journal)).step).toBe("converting");
    }
    const restarted = yield* open();
    if (length === 5) {
      expect((yield* restarted.read).conversion).toEqual(notice);
      expect(JSON.parse(yield* fs.readFileString(journal)).step).toBe("done");
    }
    yield* restarted.startup;
    const ready = yield* restarted.read;
    expect(ready.state).toBe("ready");
    expect(ready.conversion).toEqual(notice);
    const stamp = { by: environmentId, at: 0 };
    const existence = { removed: false, stamp };
    const personal = "claudeAgent:personal";
    const settings = {
      stamp,
      name: null,
      switchAutomatically: true,
      keep: { _tag: "percent", left: 2 },
    };
    const pool = { provider: "claudeAgent", existence: { ...existence, replacedBy: null } };
    const expected = {
      version: 1,
      accounts: [
        {
          key,
          provider: "claudeAgent",
          kind: "plan",
          owner: "org:office",
          existence,
          settings: { stamp, name: "Office", icon: "leaf", color: "#123abc" },
        },
      ],
      pools: [
        { ...pool, id: poolId, settings: { ...settings, owner: "org:office" } },
        { ...pool, id: personal, settings: { ...settings, owner: "personal" } },
      ],
      memberships: [
        {
          poolId,
          accountKey: key,
          existence: { ...existence, crossingAcceptedAt: null },
          settings: { stamp, backup: false, keep: null, order: 0 },
        },
      ],
      machineDefaults: [{ environmentId, provider: "claudeAgent", poolId: personal, stamp }],
      instances: [
        {
          environmentId,
          instanceId: "claudeAgent",
          accountKey: null,
          poolId: personal,
          sharesLoginOf: null,
          stamp,
        },
        { environmentId, instanceId, accountKey: key, poolId, sharesLoginOf: null, stamp },
      ],
    };
    expect(ready.book).toEqual(expected);
    expect(JSON.parse(yield* fs.readFileString(pools))).toEqual(expected);
    expect(JSON.parse(yield* fs.readFileString(journal)).step).toBe("done");
    for (const file of yield* backups) expect(yield* fs.readFileString(file)).toBe(original);
    const copies = yield* backups;
    expect(copies).toHaveLength(length === 1 || length === 5 ? 1 : 2);
    const inodes = yield* Effect.forEach([registry, journal, pools], (file) =>
      fs.stat(file).pipe(Effect.map((s) => s.ino)),
    );
    const again = yield* open();
    yield* again.startup;
    expect(yield* again.read).toEqual(ready);
    expect(yield* backups).toEqual(copies);
    expect(
      yield* Effect.forEach([registry, journal, pools], (file) =>
        fs.stat(file).pipe(Effect.map((s) => s.ino)),
      ),
    ).toEqual(inodes);
  }).pipe(Effect.provide(layer)),
);

const undoWrites = ["pool-conversion.json", "registry.json", "remove", "pool-conversion.json"];
it.effect.each(
  ["intent", "restore", "removal", "completion"].map((step, i) => ({ step, length: i + 1 })),
)("recovers Undo before startup after failing $step", ({ length }) =>
  Effect.gen(function* () {
    const files = yield* seed;
    const { fs, registry, pools, journal } = files;
    const first = yield* open();
    const before = yield* first.read;
    yield* first.startup;
    yield* first.edit(rename, "person");
    const changed = yield* fs.readFileString(registry);
    expect(JSON.parse(changed).poolNames[poolId].name).toBe("Changed");
    const sequence = undoWrites.slice(0, length);
    const { flaky, writes } = failWrite(files, sequence);
    const running = yield* open().pipe(Effect.provideService(FileSystem.FileSystem, flaky));
    expect((yield* Effect.flip(running.undoConversion())).reason).toBe("bookReadOnly");
    expect(writes).toEqual(sequence);
    expect(yield* fs.readFileString(registry)).toBe(length >= 3 ? original : changed);
    expect(yield* fs.exists(pools)).toBe(length !== 4);
    const restarted = yield* open();
    if (length === 1) {
      expect((yield* restarted.read).state).toBe("ready");
      expect(yield* fs.readFileString(registry)).toBe(changed);
      yield* restarted.undoConversion();
    }
    expect(yield* restarted.read).toEqual({ ...before, state: "undone", conversion: undone });
    expect(yield* fs.readFileString(registry)).toBe(original);
    expect(yield* fs.exists(pools)).toBe(false);
    expect(JSON.parse(yield* fs.readFileString(journal)).step).toBe("undone");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "persists dismissal and Undo, refusing remote books and local pool writes until convertAgain",
  () =>
    Effect.gen(function* () {
      const { fs, pools, registry, backups } = yield* seed;
      const first = yield* open();
      const before = yield* first.read;
      yield* first.startup;
      expect(first.checks()).toBe(1);
      expect((yield* first.read).conversion).toEqual(notice);
      yield* first.dismissNotice();
      const running = yield* open();
      expect((yield* running.read).conversion).toEqual({ ...notice, dismissed: true });
      yield* running.edit(rename, "person");
      const remote = (yield* running.read).book;
      yield* running.undoConversion();
      expect(yield* fs.readFileString(registry)).toBe(original);
      const next = yield* open();
      yield* next.startup;
      expect((yield* Effect.flip(next.merge(remote))).reason).toBe("bookReadOnly");
      expect((yield* Effect.flip(next.edit(rename, "person"))).reason).toBe("bookReadOnly");
      expect((yield* Effect.flip(next.undoConversion())).reason).toBe("nothingToUndo");
      expect(yield* next.read).toEqual({ ...before, state: "undone", conversion: undone });
      expect(yield* fs.exists(pools)).toBe(false);
      yield* TestClock.adjust("1 second");
      yield* next.convertAgain();
      expect((yield* next.read).conversion).toEqual({ ...notice, at: 2000 });
      expect((yield* backups).length).toBe(2);
      yield* next.merge(remote);
      expect((yield* next.read).book.pools.find((p) => p.id === poolId)?.settings.name).toBe(
        "Changed",
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("dismissing a failed reconversion keeps Undo in effect across a restart", () =>
  Effect.gen(function* () {
    const files = yield* seed;
    const first = yield* open();
    yield* first.startup;
    yield* first.undoConversion();
    const { flaky } = failWrite(files, [...conversionWrites, "pool-conversion.json"], 4);
    const retry = yield* open().pipe(Effect.provideService(FileSystem.FileSystem, flaky));
    expect((yield* Effect.flip(retry.convertAgain())).reason).toBe("bookReadOnly");
    const failed = yield* retry.read;
    expect(failed.state).toBe("undone");
    expect(failed.conversion?.canUndo).toBe(false);
    expect(yield* (yield* open()).read).toEqual(failed);
    yield* retry.dismissNotice();
    const dismissed = { ...failed, conversion: { ...failed.conversion, dismissed: true } };
    expect(yield* retry.read).toEqual(dismissed);
    const restarted = yield* open();
    yield* restarted.startup;
    expect(yield* restarted.read).toEqual(dismissed);
  }).pipe(Effect.provide(layer)),
);

it.effect.each(["corrupt journal", "missing Undo backup"] as const)(
  "opens read-only and preserves the files after a %s",
  (fault) =>
    Effect.gen(function* () {
      const { fs, pools, registry, journal, backups } = yield* seed;
      const first = yield* open();
      yield* first.startup;
      const intent =
        fault === "corrupt journal"
          ? "{"
          : JSON.stringify({
              ...JSON.parse(yield* fs.readFileString(journal)),
              step: "undoing",
            });
      yield* fs.writeFileString(journal, intent);
      if (fault === "missing Undo backup") yield* fs.remove((yield* backups)[0]!);
      const saved = yield* fs.readFileString(pools);
      const restarted = yield* open();
      yield* restarted.startup;
      const snapshot = yield* restarted.read;
      expect(snapshot.state).toBe("readOnly");
      expect(snapshot.conversion?.canUndo).toBe(false);
      expect(snapshot.conversion?.notes).toHaveLength(1);
      expect((yield* Effect.flip(restarted.edit(rename, "person"))).reason).toBe("bookReadOnly");
      expect(yield* fs.readFileString(journal)).toBe(intent);
      expect(yield* fs.readFileString(pools)).toBe(saved);
      expect(yield* fs.readFileString(registry)).toBe(original);
    }).pipe(Effect.provide(layer)),
);

it.effect("refuses Undo when the saved backup has gone missing", () =>
  Effect.gen(function* () {
    const { fs, backups, pools } = yield* seed;
    const store = yield* open();
    yield* store.startup;
    const saved = yield* fs.readFileString(pools);
    yield* fs.remove((yield* backups)[0]!);
    expect((yield* Effect.flip(store.undoConversion())).reason).toBe("nothingToUndo");
    expect(yield* fs.readFileString(pools)).toBe(saved);
    expect((yield* (yield* open()).read).conversion).toEqual({ ...notice, canUndo: false });
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps the main login inferred from a launch-only copy across restart", () =>
  Effect.gen(function* () {
    const { fs, registry, pools } = yield* seed;
    yield* fs.writeFileString(registry, original.replace("addAccount", "adopted"));
    const settings = Effect.succeed({
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [instanceId]: { driver: ProviderDriverKind.make("claudeAgent") } },
    });
    const first = yield* open(settings);
    yield* first.startup;
    const stamp = { at: 0, by: environmentId };
    const expected = [
      {
        environmentId,
        instanceId: "claudeAgent",
        accountKey: key,
        poolId,
        sharesLoginOf: null,
        stamp,
      },
      { environmentId, instanceId, accountKey: null, poolId, sharesLoginOf: "claudeAgent", stamp },
    ];
    expect((yield* first.read).book.instances).toEqual(expected);
    const data = first.registry();
    const next = { ...data, accounts: { [key]: { ...data.accounts[key]!, label: "Renamed" } } };
    const commit = yield* first.prepare(next, { kind: "update", accountKey: key });
    yield* commit;
    expect((yield* first.read).book.accounts[0]?.settings.name).toBe("Renamed");
    expect((yield* first.read).book.instances).toEqual(expected);
    const before = yield* fs.stat(pools);
    const again = yield* open(settings);
    yield* again.startup;
    expect((yield* again.read).book.instances).toEqual(expected);
    expect((yield* fs.stat(pools)).ino).toEqual(before.ino);
  }).pipe(Effect.provide(layer)),
);

it.effect("rejects a corrupt backup before committing an unrecoverable Undo", () =>
  Effect.gen(function* () {
    const { fs, registry, backups, journal } = yield* seed;
    const store = yield* open();
    yield* store.startup;
    yield* fs.writeFileString((yield* backups)[0]!, "{");
    expect((yield* Effect.flip(store.undoConversion())).reason).toBe("bookReadOnly");
    expect(JSON.parse(yield* fs.readFileString(journal)).step).toBe("done");
    expect(yield* fs.readFileString(registry)).toBe(original);
    expect((yield* (yield* open()).read).state).toBe("ready");
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps the registry grouping if settings cannot be read", () =>
  Effect.gen(function* () {
    const { fs, pools, registry, backups } = yield* seed;
    const store = yield* open(
      Effect.fail(
        new ServerSettingsError({ operation: "read-file", settingsPath: "settings.json" }),
      ),
    );
    const previous = yield* store.read;
    expect((yield* Effect.flip(store.startup)).reason).toBe("bookReadOnly");
    expect(yield* store.read).toEqual({
      ...previous,
      conversion: {
        at: 1000,
        notes: ["The account pools are read-only."],
        canUndo: false,
        dismissed: false,
        setupHomes: [],
      },
    });
    expect(yield* fs.readFileString(registry)).toBe(original);
    expect(yield* backups).toEqual([]);
    expect(yield* fs.exists(pools)).toBe(false);
  }).pipe(Effect.provide(layer)),
);
