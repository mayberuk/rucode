import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { AccountPoolError } from "@t3tools/contracts/accountPools";
import {
  AccountKey,
  AccountPoolKey,
  type AccountRegistryEntry,
  type AccountSignIn,
} from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as Settings from "../../serverSettings.ts";
import * as UsageLedgerStore from "../../usage/ledger/UsageLedgerStore.ts";
import * as AccountRegistry from "../AccountRegistry.ts";
import * as AccountRegistryStore from "../AccountRegistryStore.ts";
import * as AccountPoolStore from "../pools/AccountPoolStore.ts";
import * as ClaudePoolMemory from "../pools/ClaudePoolMemory.ts";
import * as PoolConversionRun from "../pools/poolConversionRun.ts";
import * as ClaudeHomeUse from "./ClaudeHomeUse.ts";
import * as ClaudeTranscriptOverlay from "./ClaudeTranscriptOverlay.ts";

const environmentId = EnvironmentId.make("Desk");
const now = DateTime.makeUnsafe("2026-12-22T09:00:00Z");
const personal = AccountPoolKey.make("claudeAgent:personal");
const side = AccountPoolKey.make("side");
const id = ProviderInstanceId.make;

type Files = Record<string, string>;
const setupFiles = {
  "CLAUDE.md": "instructions",
  "settings.json": "{}",
  "skills/s/SKILL.md": "skill",
  "plugins/installed_plugins.json": "main plugins",
  "plugins/data/both/state.json": "main both",
};
const setupNames = ["CLAUDE.md", "plugins", "settings.json", "skills"];
const transcript = (text: string) => ({ "projects/-workspace/session-1.jsonl": text });
const ownPlugins = {
  "plugins/installed_plugins.json": "own plugins",
  "plugins/data/both/state.json": "own both",
  "plugins/data/only-own/state.json": "only own",
};

/** Every path below a home, without following links. */
const readHome = Effect.fn("test.readHome")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const tree: Files = {};
  const walk = (directory: string): Effect.Effect<void, PlatformError.PlatformError> =>
    Effect.gen(function* () {
      for (const name of yield* fs.readDirectory(directory)) {
        const full = `${directory}/${name}`;
        const relative = full.slice(root.length + 1);
        const { type } = yield* fs.lstat(full);
        if (type === "SymbolicLink") tree[relative] = `-> ${yield* fs.readLink(full)}`;
        else if (type === "Directory") {
          tree[`${relative}/`] = "";
          yield* walk(full);
        } else tree[relative] = yield* fs.readFileString(full);
      }
    });
  yield* walk(root);
  return tree;
});
const linksOf = (tree: Files) =>
  Object.fromEntries(Object.entries(tree).filter(([, content]) => content.startsWith("-> ")));
const linksTo = (home: string, names: ReadonlyArray<string>) =>
  Object.fromEntries(names.map((name) => [name, `-> ${home}/${name}`]));

/**
 * A machine before the conversion: the person's main home, a second home of theirs, a company home
 * alone in its pool, and a home that already shares the main home's pool.
 */
const setup = Effect.fn("test.setup")(function* (options: { readonly secondHome: boolean }) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-lifecycle-" }),
  );
  const configLayer = ServerConfig.layerTest(root, root);
  const { stateDir } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(configLayer));
  const created = path.join(stateDir, "accounts", "homes");
  const main = path.join(root, "claudeAgent");
  const second = path.join(root, "claude_second");
  const company = path.join(created, "claude_company");
  const shared = path.join(created, "claude_shared");
  /** The home the rule before the conversion links to: the one that holds the transcripts. */
  const anchor = options.secondHome ? second : main;
  const homes: Array<readonly [string, string, "adopted" | "addAccount", string | null, Files]> = [
    [
      "claudeAgent",
      main,
      "adopted",
      null,
      options.secondHome ? setupFiles : { ...setupFiles, ...transcript("main") },
    ],
    [
      "claude_company",
      company,
      "addAccount",
      "acme",
      { ...ownPlugins, "settings.json": "{}", ...transcript("company") },
    ],
    ["claude_shared", shared, "addAccount", null, ownPlugins],
  ];
  if (options.secondHome) {
    homes.push([
      "claude_second",
      second,
      "adopted",
      null,
      {
        "settings.json": "{}",
        "plugins/installed_plugins.json": "second plugins",
        ...transcript("second"),
      },
    ]);
  }
  const accounts: AccountRegistryEntry[] = [];
  const signIns: AccountSignIn[] = [];
  for (const [instanceId, home, origin, organizationId, files] of homes) {
    for (const [file, content] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(home, file)), { recursive: true });
      yield* fs.writeFileString(path.join(home, file), content);
    }
    const accountKey = AccountKey.make(`${instanceId}-account`);
    accounts.push({
      key: accountKey,
      provider: "claudeAgent",
      organizationId,
      planKind: organizationId === null ? "individual" : "organization",
      plan: organizationId === null ? "max" : "team",
      scope: organizationId === null ? "personal" : "work",
      label: instanceId,
      icon: "house",
      color: "#9a5bd8",
      poolOverride: null,
      createdAt: now,
      updatedAt: now,
    });
    signIns.push({
      instanceId: id(instanceId),
      accountKey,
      origin,
      status: "signedIn",
      mismatchKind: null,
      observedAccountKey: null,
      loginExpiresAt: null,
      boundaryOverride: false,
      eligibleForAutomatic: true,
      checkedAt: now,
    });
  }
  // An older version linked this home while it was in use, so it kept its own plugins folder.
  yield* fs.symlink(`${anchor}/settings.json`, `${shared}/settings.json`);
  yield* fs.symlink(`${anchor}/projects`, `${shared}/projects`);

  const registryStore = yield* AccountRegistryStore.open().pipe(Effect.provide(configLayer));
  yield* registryStore.write({
    ...registryStore.initial,
    accounts: Object.fromEntries(accounts.map((entry) => [entry.key, entry])),
    bindings: Object.fromEntries(
      signIns.map(({ instanceId, accountKey, origin }) => [
        instanceId,
        { accountKey, origin, boundaryOverride: false, boundAt: now },
      ]),
    ),
  });
  const settingsLayer = Settings.layerTest({
    providerInstances: Object.fromEntries(
      homes.map(([instanceId, homePath]) => [
        instanceId,
        { driver: ProviderDriverKind.make("claudeAgent"), config: { homePath } },
      ]),
    ),
  });
  const inUse = new Set<string>();

  /** One run of the server: the store opens first, which also finishes an Undo that stopped. */
  const serve = <A, E, R>(
    use: (server: {
      readonly pools: AccountPoolStore.AccountPoolStore["Service"];
      readonly convert: Effect.Effect<void, AccountPoolError>;
      readonly overlay: ClaudeTranscriptOverlay.ClaudeTranscriptOverlay["Service"];
    }) => Effect.Effect<A, E, R>,
    fileSystem = fs,
  ) =>
    Effect.gen(function* () {
      const storage = yield* PoolConversionRun.open();
      let registry = storage.initial;
      const settings = yield* Settings.ServerSettingsService;
      const store = yield* AccountPoolStore.open({
        environmentId,
        changes: yield* Semaphore.make(1),
        storage,
        registry: () => registry,
        saveRegistry: () => Effect.die("no test step edits the registry"),
        onRestore: (next) =>
          Effect.sync(() => {
            registry = next;
          }),
        conversion: { settings: settings.getSettings, check: Effect.void },
      });
      const overlayLayer = ClaudeTranscriptOverlay.layerWithServices.pipe(
        Layer.provide(
          Layer.mergeAll(
            configLayer,
            settingsLayer,
            Layer.succeed(AccountPoolStore.AccountPoolStore, store.service),
            ClaudePoolMemory.layer.pipe(Layer.provide(configLayer)),
            Layer.succeed(
              ClaudeHomeUse.ClaudeHomeUse,
              ClaudeHomeUse.ClaudeHomeUse.of({
                isInUse: (home) => {
                  expect([company, shared]).toContain(home);
                  return Effect.succeed(inUse.has(home));
                },
              }),
            ),
            UsageLedgerStore.layer.pipe(Layer.provide(configLayer)),
            // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the real registry reads the signed-in accounts on this machine.
            Layer.mock(AccountRegistry.AccountRegistry)({
              subscribe: () =>
                Stream.make({
                  environmentId,
                  machineScope: "any" as const,
                  accounts,
                  pools: [],
                  signIns,
                }),
            }),
          ),
        ),
      );
      return yield* Effect.gen(function* () {
        const overlay = yield* ClaudeTranscriptOverlay.ClaudeTranscriptOverlay;
        return yield* use({ pools: store.service, convert: store.startup, overlay });
      }).pipe(Effect.provide(overlayLayer));
    }).pipe(
      Effect.provide(Layer.mergeAll(configLayer, settingsLayer)),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(HostProcess.HomeDirectory, root),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(ClaudePoolMemory.SessionPools, { current: null }),
      Effect.provideService(ClaudeHomeUse.ClaudeHomeSlot, { current: null }),
    );
  const restart = serve(({ overlay }) => overlay.ensure("startup"));
  /** The first run after the update, with a session on the shared home until it has started. */
  const firstRun = serve(({ convert, overlay, pools }) =>
    Effect.gen(function* () {
      inUse.add(shared);
      const before = yield* readHome(company);
      yield* overlay.ensure("startup");
      expect(yield* readHome(company)).toEqual(before);
      inUse.clear();
      yield* convert;
      expect((yield* pools.read).state).toBe("ready");
      return (yield* overlay.ensure("running")).flatMap((pool) => pool.changedInstanceIds);
    }),
  );
  return { root, fs, main, second, anchor, company, shared, serve, restart, firstRun };
});

/** A home's plugin folder, read through its link, and the copies that were set aside. */
const pluginsOf = Effect.fn("test.pluginsOf")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const tree = yield* readHome(home);
  return {
    folder: yield* fs.realPath(`${home}/plugins`),
    data: {
      both: yield* fs.readFileString(`${home}/plugins/data/both/state.json`),
      onlyOwn: yield* fs.readFileString(`${home}/plugins/data/only-own/state.json`),
    },
    setAside: Object.entries(tree).flatMap(([name, content]) =>
      /^set-aside-[^/]+\/plugins\/data\/.*[^/]$/.test(name) ? [content] : [],
    ),
  };
});

it.layer(NodeServices.layer)("a Claude home over the life of the pools", (it) => {
  it.effect.each([
    { name: "the main home holds the transcripts", secondHome: false },
    { name: "a second home of the person's holds the transcripts", secondHome: true },
  ])("converts, restarts and undoes when $name", ({ secondHome }) =>
    Effect.gen(function* () {
      const machine = yield* setup({ secondHome });
      const { root, fs, main, second, anchor, company, shared, serve, restart } = machine;
      const companyBefore = yield* readHome(company);
      const mainPlugins = {
        folder: `${main}/plugins`,
        data: { both: "main both", onlyOwn: "only own" },
        setAside: ["own both"],
      };

      const changed = yield* machine.firstRun;
      expect(changed).toEqual(expect.arrayContaining([id("claude_company"), id("claude_shared")]));
      // Its own settings file is only set aside at a start.
      expect(linksOf(yield* readHome(company))).toEqual(
        linksTo(main, ["CLAUDE.md", "plugins", "skills"]),
      );
      expect(yield* pluginsOf(company)).toEqual(mainPlugins);
      // The main folder had this entry already, from the company home.
      const sharedPlugins = { ...mainPlugins, setAside: ["own both", "only own"] };
      expect(yield* pluginsOf(shared)).toEqual(sharedPlugins);

      yield* restart;
      expect(linksOf(yield* readHome(company))).toEqual(linksTo(main, setupNames));
      expect(linksOf(yield* readHome(shared))).toEqual({
        ...linksTo(main, setupNames),
        ...linksTo(anchor, ["projects"]),
      });
      expect(yield* pluginsOf(shared)).toEqual(sharedPlugins);
      const settled = yield* readHome(root);
      expect((yield* restart).flatMap((pool) => pool.changedInstanceIds)).toEqual([]);
      expect(yield* readHome(root)).toEqual(settled);

      yield* serve(({ pools, overlay }) =>
        Effect.gen(function* () {
          yield* overlay.ensure("startup");
          yield* pools.undoConversion();
          const undone = linksOf(yield* readHome(root));
          yield* overlay.ensure("running");
          expect(linksOf(yield* readHome(root))).toEqual(undone);
        }),
      );
      yield* restart;
      expect(yield* readHome(company)).toEqual(companyBefore);
      const after = yield* pluginsOf(shared);
      if (secondHome) {
        expect(after.folder).toBe(`${second}/plugins`);
        expect(yield* fs.readFileString(`${main}/plugins/data/both/state.json`)).toBe("main both");
      } else {
        expect(after).toEqual(sharedPlugins);
      }
      expect(after.data.onlyOwn).toBe("only own");
      expect(after.setAside).toEqual(["own both", "only own"]);
      const undone = yield* readHome(root);
      expect((yield* restart).flatMap((pool) => pool.changedInstanceIds)).toEqual([]);
      expect(yield* readHome(root)).toEqual(undone);
    }),
  );

  it.effect("follows pool membership: history ends at the start after a home left, not setup", () =>
    Effect.gen(function* () {
      const { root, main, shared, company, serve, restart, firstRun } = yield* setup({
        secondHome: false,
      });
      yield* firstRun;
      yield* restart;
      const joined = { ...linksTo(main, setupNames), ...linksTo(main, ["projects"]) };
      const accountKey = AccountKey.make("claude_shared-account");
      yield* serve(({ pools, overlay }) =>
        Effect.gen(function* () {
          const edit = Effect.fnUntraced(function* (change: Parameters<typeof pools.edit>[0]) {
            yield* pools.edit(change, "person");
            const before = yield* readHome(root);
            yield* overlay.ensure("running");
            const { ...after } = yield* readHome(root);
            expect(linksOf(after)).toEqual(linksOf(before));
          });
          yield* edit({ _tag: "createPool", poolId: side, provider: "claudeAgent", name: "Side" });
          yield* edit({ _tag: "addMember", poolId: side, accountKey });
          yield* overlay.ensure("startup");
          expect(linksOf(yield* readHome(shared))).toEqual(joined);
          yield* edit({ _tag: "removeMember", poolId: personal, accountKey });
        }),
      );
      yield* restart;
      expect(linksOf(yield* readHome(shared))).toEqual(linksTo(main, setupNames));
      expect(linksOf(yield* readHome(company))).toEqual(linksTo(main, setupNames));
    }),
  );

  it.effect.each([
    { step: "removing the pools", change: "pools.json" },
    { step: "noting that it finished", change: "pool-conversion.json" },
  ])("finishes an Undo that stopped at $step before it links any home", ({ change }) =>
    Effect.gen(function* () {
      const { fs, root, main, company, shared, serve, restart, firstRun } = yield* setup({
        secondHome: false,
      });
      const companyBefore = yield* readHome(company);
      yield* firstRun;
      yield* restart;
      yield* TestClock.adjust("1 second");

      const interrupted = PlatformError.systemError({
        _tag: "Unknown",
        module: "FileSystem",
        method: "rename",
        description: "Server stopped",
      });
      let undoing = false;
      const stopping = FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) => {
          if (undoing && to.endsWith(`/accounts/${change}`)) return Effect.fail(interrupted);
          // The first journal write only says that an Undo began.
          if (to.endsWith("/accounts/pool-conversion.json")) undoing = true;
          return fs.rename(from, to);
        },
        remove: (target, options) =>
          undoing && target.endsWith(`/accounts/${change}`)
            ? Effect.fail(interrupted)
            : fs.remove(target, options),
      });
      const linked = linksOf(yield* readHome(root));
      const refused = yield* serve(({ pools }) => Effect.flip(pools.undoConversion()), stopping);
      expect(refused.reason).toBe("bookReadOnly");
      expect(linksOf(yield* readHome(root))).toEqual(linked);

      // This start finishes the Undo, then stops again on its third change to a home.
      let left = 3;
      const dying = FileSystem.FileSystem.of({
        ...fs,
        remove: (target, options) =>
          target.startsWith(`${company}/`) && --left === 0
            ? Effect.die("server stopped")
            : fs.remove(target, options),
      });
      const died = yield* serve(
        ({ pools, overlay }) =>
          Effect.gen(function* () {
            expect((yield* pools.read).state).toBe("undone");
            return yield* Effect.exit(overlay.ensure("startup"));
          }),
        dying,
      );
      expect(died._tag).toBe("Failure");
      expect(linksOf(yield* readHome(shared))).toEqual({
        ...linksTo(main, setupNames),
        ...linksTo(main, ["projects"]),
      });

      yield* restart;
      expect(yield* readHome(company)).toEqual(companyBefore);
      expect((yield* pluginsOf(shared)).folder).toBe(`${main}/plugins`);
    }),
  );
});
