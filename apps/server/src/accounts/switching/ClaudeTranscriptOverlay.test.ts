import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { DEFAULT_KEEP, type AccountPoolSnapshot } from "@t3tools/contracts/accountPools";
import {
  AccountKey,
  AccountPoolKey,
  type AccountRegistryEntry,
  type AccountSignIn,
  type AccountSignInOrigin,
} from "@t3tools/contracts/accounts";
import { EnvironmentId, ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { effectivePoolKey } from "@t3tools/shared/accountRegistry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as ClaudeAdapter from "../../orchestration-v2/Adapters/ClaudeAdapter.ts";
import { makeFakeClaudeQueryRunner } from "../../orchestration-v2/Adapters/ClaudeQueryFake.ts";
import * as Settings from "../../serverSettings.ts";
import * as UsageLedgerStore from "../../usage/ledger/UsageLedgerStore.ts";
import * as AccountRegistry from "../AccountRegistry.ts";
import * as AccountPoolStore from "../pools/AccountPoolStore.ts";
import * as ClaudePoolMemory from "../pools/ClaudePoolMemory.ts";
import * as ClaudeHomeUse from "./ClaudeHomeUse.ts";
import * as ClaudeTranscriptOverlay from "./ClaudeTranscriptOverlay.ts";

const decodeSettings = Schema.decodeEffect(ClaudeSettings);
const personalPool = AccountPoolKey.make("claudeAgent:personal");
const workPool = AccountPoolKey.make("claudeAgent:org:1");
const now = DateTime.makeUnsafe("2026-12-22T09:00:00Z");

interface HomeSpec {
  readonly label: string;
  readonly pool: "personal" | "work" | "otherWork";
  readonly origin: AccountSignInOrigin;
}

const account = (key: AccountKey, { label, pool }: HomeSpec): AccountRegistryEntry => ({
  key,
  provider: "claudeAgent",
  organizationId: pool === "personal" ? null : pool === "work" ? "1" : "2",
  planKind: pool === "personal" ? "individual" : "organization",
  plan: pool === "personal" ? "max" : "team",
  scope: pool === "personal" ? "personal" : "work",
  label,
  icon: pool === "personal" ? "house" : "briefcase",
  color: "#9a5bd8",
  poolOverride: null,
  createdAt: now,
  updatedAt: now,
});

const signIn = (
  instanceId: ProviderInstanceId,
  accountKey: AccountKey,
  origin: AccountSignInOrigin,
): AccountSignIn => ({
  instanceId,
  accountKey,
  origin,
  status: "signedIn",
  mismatchKind: null,
  observedAccountKey: accountKey,
  loginExpiresAt: null,
  boundaryOverride: false,
  eligibleForAutomatic: true,
  checkedAt: now,
});

type TreeEntry =
  | { readonly type: "file"; readonly content: string }
  | { readonly type: "directory" }
  | { readonly type: "link"; readonly target: string };

// Walks without following links, so a link into another home is recorded, not traversed.
const readTree = Effect.fn("test.readTree")(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tree: Record<string, TreeEntry> = {};
  const walk = (directory: string): Effect.Effect<void, PlatformError.PlatformError> =>
    Effect.gen(function* () {
      for (const name of (yield* fs.readDirectory(directory)).toSorted()) {
        const full = path.join(directory, name);
        const relative = path.relative(root, full);
        const info = yield* fs.lstat(full);
        if (info.type === "SymbolicLink") {
          tree[relative] = { type: "link", target: yield* fs.readLink(full) };
        } else if (info.type === "Directory") {
          tree[relative] = { type: "directory" };
          yield* walk(full);
        } else {
          tree[relative] = { type: "file", content: yield* fs.readFileString(full) };
        }
      }
    });
  yield* walk(root);
  return tree;
});

const setup = Effect.fn("test.setup")(function* (
  specs: Record<
    string,
    HomeSpec & {
      /** RuCode made this home, so it lives in the state folder's `accounts/homes`. */
      readonly created?: boolean;
      /** A path that ends in "/" is an empty folder. */
      readonly files?: Record<string, string>;
      readonly emptyProjects?: boolean;
      /** `projects` becomes a link to this path under the temp root. */
      readonly projectsLink?: string;
      /** The home is chosen by `CLAUDE_CONFIG_DIR=~/<id>` on the instance, with no `homePath`. */
      readonly homeFromEnvironment?: boolean;
    }
  >,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-overlay-" }),
  );
  const layerConfig = ServerConfig.layerTest(root, root);
  const { stateDir } = yield* ServerConfig.ServerConfig.pipe(Effect.provide(layerConfig));
  const homes: Record<string, string> = {};
  const accounts: AccountRegistryEntry[] = [];
  const signIns: AccountSignIn[] = [];
  const providerInstances: Record<
    string,
    {
      driver: ProviderDriverKind;
      config: { homePath: string };
      environment?: ReadonlyArray<{ name: string; value: string; sensitive: boolean }>;
    }
  > = {};
  let n = 0;
  for (const [id, spec] of Object.entries(specs)) {
    const home = path.join(spec.created ? path.join(stateDir, "accounts", "homes") : root, id);
    homes[id] = home;
    yield* fs.makeDirectory(home, { recursive: true });
    yield* fs.writeFileString(path.join(home, ".credentials.json"), `{"token":"${spec.label}"}`);
    if (spec.emptyProjects) yield* fs.makeDirectory(path.join(home, "projects"));
    for (const [relative, content] of Object.entries(spec.files ?? {})) {
      if (relative.endsWith("/")) {
        yield* fs.makeDirectory(path.join(home, relative), { recursive: true });
        continue;
      }
      yield* fs.makeDirectory(path.dirname(path.join(home, relative)), { recursive: true });
      yield* fs.writeFileString(path.join(home, relative), content);
    }
    const key = AccountKey.make(`claudeAgent:${String(++n).padStart(16, "0")}:none`);
    accounts.push(account(key, spec));
    signIns.push(signIn(ProviderInstanceId.make(id), key, spec.origin));
    providerInstances[id] = {
      driver: ProviderDriverKind.make("claudeAgent"),
      config: { homePath: spec.homeFromEnvironment ? "" : home },
      ...(spec.homeFromEnvironment
        ? { environment: [{ name: "CLAUDE_CONFIG_DIR", value: `~/${id}`, sensitive: false }] }
        : {}),
    };
  }
  for (const [id, spec] of Object.entries(specs)) {
    if (spec.projectsLink !== undefined) {
      yield* fs.symlink(path.join(root, spec.projectsLink), path.join(homes[id]!, "projects"));
    }
  }
  const environmentId = EnvironmentId.make("devbox");
  const stamp = { at: 0, by: environmentId };
  const existence = { removed: false, stamp };
  /** What the test changes between calls; the conversion gave every account its first pool. */
  const machine = {
    state: "ready" as AccountPoolSnapshot["state"],
    setupHomes: [] as ProviderInstanceId[],
    /** Homes with a running Claude process. */
    inUse: new Set<string>(),
    /** Gets a home each time the overlay asks whether it is in use. */
    asked: yield* Queue.unbounded<string>(),
    /** Pools an account is in, by instance, where they differ from the registry's one. */
    pools: {} as Record<string, ReadonlyArray<AccountPoolKey>>,
    /** The account the usage ledger has for each instance's earlier runs. */
    ranAs: new Map(signIns.map((entry) => [entry.instanceId, entry.accountKey])),
  };
  const firstPools = signIns.map(({ instanceId }, index) => ({
    environmentId,
    instanceId,
    accountKey: accounts[index]!.key,
    poolId: effectivePoolKey(accounts[index]!),
    sharesLoginOf: null,
    stamp,
  }));
  const poolSnapshot = Effect.sync((): AccountPoolSnapshot => {
    const memberships = firstPools.flatMap(({ instanceId, accountKey }) => {
      const entry = accounts.find(({ key }) => key === accountKey);
      const poolIds = machine.pools[instanceId] ?? (entry ? [effectivePoolKey(entry)] : []);
      return poolIds.map((poolId) => ({
        poolId,
        accountKey,
        existence: { ...existence, crossingAcceptedAt: null },
        settings: { backup: false, order: 0, keep: null, stamp },
      }));
    });
    return {
      state: machine.state,
      conversion: {
        at: 0,
        notes: [],
        canUndo: true,
        dismissed: false,
        setupHomes: machine.setupHomes,
      },
      book: {
        version: 1,
        accounts: accounts.map(({ key, label: name, icon, color }) => ({
          key,
          provider: "claudeAgent",
          kind: "plan",
          owner: "personal",
          existence,
          settings: { name, icon, color, stamp },
        })),
        pools: [...new Set(memberships.map(({ poolId }) => poolId))].map((id) => ({
          id,
          provider: "claudeAgent",
          existence: { ...existence, replacedBy: null },
          settings: {
            name: null,
            owner: null,
            switchAutomatically: true,
            keep: DEFAULT_KEEP,
            stamp,
          },
        })),
        memberships,
        machineDefaults: [],
        instances: firstPools,
      },
    };
  });
  const layer = ClaudeTranscriptOverlay.layerWithServices.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerConfig,
        Layer.mock(AccountPoolStore.AccountPoolStore)({ read: poolSnapshot }),
        Layer.mock(ClaudePoolMemory.ClaudePoolMemory)({}),
        Layer.mock(ClaudeHomeUse.ClaudeHomeUse)({
          isInUse: (home) =>
            Effect.gen(function* () {
              expect(Object.values(homes)).toContain(home);
              yield* Queue.offer(machine.asked, home);
              return machine.inUse.has(home);
            }),
        }),
        Settings.layerTest({ providerInstances }),
        Layer.mock(UsageLedgerStore.UsageLedgerStore)({
          bindingAt: (instanceId) => Effect.sync(() => machine.ranAs.get(instanceId) ?? null),
        }),
        Layer.mock(AccountRegistry.AccountRegistry)({
          recheck: () => Effect.void,
          subscribe: (...args: unknown[]) => {
            expect(args).toEqual([]);
            return Stream.make({
              environmentId,
              machineScope: "any" as const,
              accounts,
              pools: [],
              signIns,
            });
          },
        }),
      ),
    ),
  );
  // Each run builds the service again, like another server start.
  const withOverlay = <A, E, R>(
    use: (
      overlay: ClaudeTranscriptOverlay.ClaudeTranscriptOverlay["Service"],
      slot: typeof ClaudeHomeUse.ClaudeHomeSlot.Service,
    ) => Effect.Effect<A, E, R>,
    fileSystem = fs,
  ) =>
    Effect.gen(function* () {
      return yield* use(
        yield* ClaudeTranscriptOverlay.ClaudeTranscriptOverlay,
        yield* ClaudeHomeUse.ClaudeHomeSlot,
      );
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(HostProcess.HomeDirectory, root),
      // The process running the tests may itself have a Claude home.
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provideService(ClaudePoolMemory.SessionPools, { current: null }),
      Effect.provideService(ClaudeHomeUse.ClaudeHomeSlot, { current: null }),
    );
  const ensureWhen = (when: "startup" | "running", fileSystem = fs) =>
    withOverlay((overlay) => overlay.ensure(when), fileSystem);
  const accountOf = (instanceId: string) =>
    accounts.findIndex(
      ({ key }) => key === signIns.find((entry) => entry.instanceId === instanceId)?.accountKey,
    );
  const movePool = (instanceId: string, poolOverride: AccountPoolKey) => {
    const index = accountOf(instanceId);
    accounts[index] = { ...accounts[index]!, poolOverride };
  };
  const signInAs = (instanceId: string, accountKey: AccountKey) => {
    const index = signIns.findIndex((entry) => entry.instanceId === instanceId);
    signIns[index] = signIn(ProviderInstanceId.make(instanceId), accountKey, "addAccount");
  };
  const signOut = (instanceId: string) => {
    accounts.splice(accountOf(instanceId), 1);
    signIns.splice(
      signIns.findIndex((entry) => entry.instanceId === instanceId),
      1,
    );
  };
  return {
    root,
    stateDir,
    homes,
    machine,
    ensure: ensureWhen("startup"),
    ensureWhen,
    withOverlay,
    movePool,
    signInAs,
    signOut,
  };
});

const id = ProviderInstanceId.make;
const conversation = '{"type":"user","message":{"role":"user","content":"hello"}}\n';
const transcript = { "projects/-workspace/session-1.jsonl": '{"type":"user"}\n' };

it.layer(NodeServices.layer)("ClaudeTranscriptOverlay", (it) => {
  it.effect("links a home without projects to the anchor's folder and changes nothing else", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { homes, ensure } = yield* setup({
        claude_account_1: {
          label: "Main",
          pool: "personal",
          origin: "addAccount",
          files: {
            ...transcript,
            ".claude.json": '{"oauthAccount":"main"}',
          },
        },
        claude_account_2: { label: "Spare", pool: "personal", origin: "addAccount" },
      });
      const mainBefore = yield* readTree(homes.claude_account_1!);
      const spareBefore = yield* readTree(homes.claude_account_2!);

      expect(yield* ensure).toEqual([
        {
          poolKey: personalPool,
          anchorInstanceId: id("claude_account_1"),
          linkedInstanceIds: [id("claude_account_2")],
          changedInstanceIds: [id("claude_account_2")],
          unlinkedInstanceIds: [],
        },
      ]);
      const anchorProjects = path.join(homes.claude_account_1!, "projects");
      expect(yield* readTree(homes.claude_account_1!)).toEqual(mainBefore);
      expect(yield* readTree(homes.claude_account_2!)).toEqual({
        ...spareBefore,
        projects: { type: "link", target: anchorProjects },
      });
      expect(
        yield* fs.readFileString(
          path.join(homes.claude_account_2!, "projects/-workspace/session-1.jsonl"),
        ),
      ).toBe('{"type":"user"}\n');

      expect(yield* ensure).toEqual([
        {
          poolKey: personalPool,
          anchorInstanceId: id("claude_account_1"),
          linkedInstanceIds: [id("claude_account_2")],
          changedInstanceIds: [],
          unlinkedInstanceIds: [],
        },
      ]);
    }),
  );

  it.effect("replaces an empty projects folder with a link to the anchor's", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { homes, ensure } = yield* setup({
        claude_account_1: {
          label: "Main",
          pool: "personal",
          origin: "adopted",
          emptyProjects: true,
        },
        claude_account_2: {
          label: "Spare",
          pool: "personal",
          origin: "addAccount",
          files: transcript,
        },
      });
      const mainBefore = yield* readTree(homes.claude_account_1!);
      const spareBefore = yield* readTree(homes.claude_account_2!);

      expect(yield* ensure).toEqual([
        {
          poolKey: personalPool,
          anchorInstanceId: id("claude_account_2"),
          linkedInstanceIds: [id("claude_account_1")],
          changedInstanceIds: [id("claude_account_1")],
          unlinkedInstanceIds: [],
        },
      ]);
      expect(yield* readTree(homes.claude_account_2!)).toEqual(spareBefore);
      expect(yield* readTree(homes.claude_account_1!)).toEqual({
        ...mainBefore,
        projects: { type: "link", target: path.join(homes.claude_account_2!, "projects") },
      });
    }),
  );

  it.effect(
    "leaves a projects folder that holds transcripts alone and anchors on the adopted sign-in",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { homes, ensure } = yield* setup({
          claude_account_1: {
            label: "Main",
            pool: "personal",
            origin: "addAccount",
            files: transcript,
          },
          claude_account_2: {
            label: "Spare",
            pool: "personal",
            origin: "adopted",
            files: transcript,
          },
          claude_account_3: { label: "Pro", pool: "personal", origin: "addAccount" },
        });
        const before = {
          main: yield* readTree(homes.claude_account_1!),
          spare: yield* readTree(homes.claude_account_2!),
          pro: yield* readTree(homes.claude_account_3!),
        };

        expect(yield* ensure).toEqual([
          {
            poolKey: personalPool,
            anchorInstanceId: id("claude_account_2"),
            linkedInstanceIds: [id("claude_account_3")],
            changedInstanceIds: [id("claude_account_3")],
            unlinkedInstanceIds: [id("claude_account_1")],
          },
        ]);
        expect(yield* readTree(homes.claude_account_1!)).toEqual(before.main);
        expect(yield* readTree(homes.claude_account_2!)).toEqual(before.spare);
        expect(yield* readTree(homes.claude_account_3!)).toEqual({
          ...before.pro,
          projects: { type: "link", target: path.join(homes.claude_account_2!, "projects") },
        });
      }),
  );

  it.effect("never links homes in different pools and skips a pool with one account", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { homes, ensure } = yield* setup({
        claude_account_1: { label: "Main", pool: "personal", origin: "adopted", files: transcript },
        claude_account_2: { label: "Spare", pool: "personal", origin: "addAccount" },
        claude_account_3: { label: "Work", pool: "work", origin: "addAccount" },
        claude_account_4: { label: "Work org", pool: "work", origin: "addAccount" },
        claude_account_5: { label: "Other org", pool: "otherWork", origin: "addAccount" },
      });
      const loneBefore = yield* readTree(homes.claude_account_5!);
      const workBefore = yield* readTree(homes.claude_account_4!);

      expect(yield* ensure).toEqual([
        {
          poolKey: workPool,
          anchorInstanceId: id("claude_account_3"),
          linkedInstanceIds: [id("claude_account_4")],
          changedInstanceIds: [id("claude_account_4")],
          unlinkedInstanceIds: [],
        },
        {
          poolKey: personalPool,
          anchorInstanceId: id("claude_account_1"),
          linkedInstanceIds: [id("claude_account_2")],
          changedInstanceIds: [id("claude_account_2")],
          unlinkedInstanceIds: [],
        },
      ]);
      expect((yield* readTree(homes.claude_account_3!)).projects).toEqual({ type: "directory" });
      expect(yield* readTree(homes.claude_account_4!)).toEqual({
        ...workBefore,
        projects: { type: "link", target: path.join(homes.claude_account_3!, "projects") },
      });
      expect((yield* readTree(homes.claude_account_2!)).projects).toEqual({
        type: "link",
        target: path.join(homes.claude_account_1!, "projects"),
      });
      expect(yield* readTree(homes.claude_account_5!)).toEqual(loneBefore);
    }),
  );

  it.effect("never follows a link into another pool's home, and reports it instead", () =>
    Effect.gen(function* () {
      const { homes, ensure } = yield* setup({
        claude_account_1: { label: "Main", pool: "personal", origin: "adopted", files: transcript },
        claude_account_2: {
          label: "Moved",
          pool: "work",
          origin: "addAccount",
          projectsLink: "claude_account_1/projects",
        },
        claude_account_3: { label: "Work", pool: "work", origin: "addAccount" },
      });
      const personalBefore = yield* readTree(homes.claude_account_1!);
      const movedBefore = yield* readTree(homes.claude_account_2!);

      expect(yield* ensure).toEqual([
        {
          poolKey: workPool,
          anchorInstanceId: id("claude_account_3"),
          linkedInstanceIds: [],
          changedInstanceIds: [],
          unlinkedInstanceIds: [id("claude_account_2")],
        },
      ]);
      expect(yield* readTree(homes.claude_account_1!)).toEqual(personalBefore);
      expect(yield* readTree(homes.claude_account_2!)).toEqual(movedBefore);
      expect((yield* readTree(homes.claude_account_3!)).projects).toEqual({ type: "directory" });
    }),
  );

  it.effect("has no anchor when the only existing link points into another pool's home", () =>
    Effect.gen(function* () {
      const { homes, ensure } = yield* setup({
        claude_account_1: { label: "Main", pool: "personal", origin: "adopted", files: transcript },
        claude_account_2: {
          label: "Moved",
          pool: "work",
          origin: "addAccount",
          projectsLink: "claude_account_1/projects",
        },
        claude_account_3: {
          label: "Work",
          pool: "work",
          origin: "addAccount",
          files: { projects: "not a folder" },
        },
      });
      const before = {
        personal: yield* readTree(homes.claude_account_1!),
        moved: yield* readTree(homes.claude_account_2!),
        work: yield* readTree(homes.claude_account_3!),
      };

      expect(yield* ensure).toEqual([
        {
          poolKey: workPool,
          anchorInstanceId: null,
          linkedInstanceIds: [],
          changedInstanceIds: [],
          unlinkedInstanceIds: [id("claude_account_2"), id("claude_account_3")],
        },
      ]);
      expect(yield* readTree(homes.claude_account_1!)).toEqual(before.personal);
      expect(yield* readTree(homes.claude_account_2!)).toEqual(before.moved);
      expect(yield* readTree(homes.claude_account_3!)).toEqual(before.work);
    }),
  );

  it.effect("anchors on a link that points into a member's home when nothing else can", () =>
    Effect.gen(function* () {
      const { homes, ensure } = yield* setup({
        claude_account_1: {
          label: "Main",
          pool: "personal",
          origin: "addAccount",
          files: { projects: "not a folder", "store/-workspace/session-1.jsonl": "{}\n" },
        },
        claude_account_2: {
          label: "Spare",
          pool: "personal",
          origin: "addAccount",
          projectsLink: "claude_account_1/store",
        },
      });
      const before = {
        main: yield* readTree(homes.claude_account_1!),
        spare: yield* readTree(homes.claude_account_2!),
      };

      expect(yield* ensure).toEqual([
        {
          poolKey: personalPool,
          anchorInstanceId: id("claude_account_2"),
          linkedInstanceIds: [],
          changedInstanceIds: [],
          unlinkedInstanceIds: [id("claude_account_1")],
        },
      ]);
      expect(yield* readTree(homes.claude_account_1!)).toEqual(before.main);
      expect(yield* readTree(homes.claude_account_2!)).toEqual(before.spare);
    }),
  );

  it.effect("reports a home linked through the old anchor as newly linked to the new one", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { homes, ensure } = yield* setup({
        claude_account_1: {
          label: "Main",
          pool: "personal",
          origin: "addAccount",
          emptyProjects: true,
        },
        claude_account_2: {
          label: "Spare",
          pool: "personal",
          origin: "addAccount",
          projectsLink: "claude_account_1/projects",
        },
        claude_account_3: {
          label: "Pro",
          pool: "personal",
          origin: "adopted",
          files: transcript,
        },
      });
      const spareBefore = yield* readTree(homes.claude_account_2!);

      expect(yield* ensure).toEqual([
        {
          poolKey: personalPool,
          anchorInstanceId: id("claude_account_3"),
          linkedInstanceIds: [id("claude_account_1"), id("claude_account_2")],
          changedInstanceIds: [id("claude_account_1"), id("claude_account_2")],
          unlinkedInstanceIds: [],
        },
      ]);
      const anchorProjects = path.join(homes.claude_account_3!, "projects");
      expect((yield* readTree(homes.claude_account_1!)).projects).toEqual({
        type: "link",
        target: anchorProjects,
      });
      expect(yield* readTree(homes.claude_account_2!)).toEqual(spareBefore);
    }),
  );

  it.effect("expands a leading ~/ in an instance's CLAUDE_CONFIG_DIR like the driver", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { homes, ensure } = yield* setup({
        claude_account_1: {
          label: "Main",
          pool: "personal",
          origin: "addAccount",
          files: transcript,
          homeFromEnvironment: true,
        },
        claude_account_2: {
          label: "Spare",
          pool: "personal",
          origin: "addAccount",
          homeFromEnvironment: true,
        },
      });

      expect(yield* ensure).toEqual([
        {
          poolKey: personalPool,
          anchorInstanceId: id("claude_account_1"),
          linkedInstanceIds: [id("claude_account_2")],
          changedInstanceIds: [id("claude_account_2")],
          unlinkedInstanceIds: [],
        },
      ]);
      expect((yield* readTree(homes.claude_account_2!)).projects).toEqual({
        type: "link",
        target: path.join(homes.claude_account_1!, "projects"),
      });
    }),
  );

  const SET_ASIDE = "set-aside-1970-01-01T00-00-00.000Z";
  const mainFiles = {
    "CLAUDE.md": "instructions",
    "rules/style.md": "rule",
    "settings.json": '{"model":"opus"}',
    "settings.local.json": '{"env":{"EDITOR":"vi"}}',
    "keybindings.json": "keys",
    "agents/a.md": "agent",
    "commands/c.md": "command",
    "skills/s/SKILL.md": "skill",
    "output-styles/o.md": "style",
    "plugins/installed_plugins.json": "plugins",
    "file-history/session-1/a@v1": "snapshot",
    "tasks/session-1/1.json": "task",
    "todos/session-1.json": "todo",
    "plans/plan.md": "plan",
    "paste-cache/p.txt": "paste",
    "session-env/session-1/hook.sh": "env",
    "projects/-workspace/session-1.jsonl": "main session 1",
    "projects/-workspace/shared.jsonl": "main shared",
    "projects/-workspace/memory/MEMORY.md": "main memory",
  };
  const sharedNames = [...new Set(Object.keys(mainFiles).map((file) => file.split("/")[0]!))];
  const settingsNames = ["settings.json", "settings.local.json"];
  const historyNames = [
    "file-history",
    "tasks",
    "todos",
    "plans",
    "paste-cache",
    "session-env",
    "projects",
  ];
  const setupNames = sharedNames.filter((name) => !historyNames.includes(name));
  const main = {
    label: "Main",
    pool: "personal",
    origin: "adopted",
    files: mainFiles,
  } as const;
  const added = { label: "Added", pool: "personal", origin: "addAccount", created: true } as const;
  /** Shaped like a home Claude Code has used, with each kind of name clash. */
  const usedFiles = {
    ".claude.json": "added account",
    "plugins/synced/one/.marketplaces.json": "added plugins",
    "skills/synced/two/SKILL.md": "added skill",
    "sessions/": "",
    "file-history/session-3/b@v1": "added snapshot",
    "tasks/session-3/1.json": "added task",
    "tasks/session-1/2.json": "added task for a session both homes know",
    "todos/session-3.json": "added todo",
    "plans/added.md": "added plan",
    "paste-cache/added.txt": "added paste",
    "session-env/session-3/hook.sh": "added env",
    "projects/-tmp/memory/": "",
    "projects/-other/session-2.jsonl": "added session 2",
    "projects/-other/memory/": "",
    "projects/-workspace/session-3.jsonl": "added session 3",
    "projects/-workspace/session-3/subagents/agent-1.jsonl": "added subagent",
    "projects/-workspace/shared.jsonl": "added shared",
    "projects/-workspace/memory/MEMORY.md": "added memory",
    "projects/-workspace/memory/topic.md": "added topic",
  };
  const agentFile = "projects/-workspace/session-1/subagents/agent-1.jsonl";
  /** `session-1` in the main home, and the same conversation after the added one continued it. */
  const mainWithSession = { ...mainFiles, [agentFile]: "agent" };
  const continuedSession = {
    "projects/-workspace/session-1.jsonl": `${mainFiles["projects/-workspace/session-1.jsonl"]}, continued`,
    [agentFile]: "agent, continued",
    "projects/-workspace/session-1/subagents/agent-2.jsonl": "a later agent",
  };
  const contentsOf = (tree: Record<string, TreeEntry>) =>
    Object.values(tree).flatMap((entry) => (entry.type === "file" ? [entry.content] : []));
  const filesOf = (tree: Record<string, TreeEntry>) =>
    Object.fromEntries(
      Object.entries(tree).flatMap(([name, entry]) =>
        entry.type === "file" ? [[name, entry.content]] : [],
      ),
    );
  const linksTo = (home: string, names: ReadonlyArray<string>) =>
    Object.fromEntries(
      names.map((name) => [name, { type: "link", target: `${home}/${name}` } as const]),
    );
  const linksOf = (tree: Record<string, TreeEntry>) =>
    Object.fromEntries(Object.entries(tree).filter(([, entry]) => entry.type === "link"));

  it.effect("shares the listed entries with a fresh created home and never a private file", () =>
    Effect.gen(function* () {
      const privateFiles = {
        ".claude.json": "login",
        "policy-limits.json": "private",
        "policy-limits.json.stamp.json": "private",
        "remote-settings.json": "private",
        "remote-settings-consent.json": "private",
        "mcp-needs-auth-cache.json": "private",
        "sessions/1.json": "private",
        "daemon/state.json": "private",
        ".oauth_refresh.lock": "private",
        "a-file-nobody-listed.json": "private",
      };
      const { homes, ensure } = yield* setup({
        claudeAgent: { ...main, files: { ...mainFiles, ...privateFiles } },
        claudeAgent_account_1: added,
      });
      const mainBefore = yield* readTree(homes.claudeAgent!);
      const addedBefore = yield* readTree(homes.claudeAgent_account_1!);
      const linked = {
        poolKey: personalPool,
        anchorInstanceId: id("claudeAgent"),
        linkedInstanceIds: [id("claudeAgent_account_1")],
        changedInstanceIds: [id("claudeAgent_account_1")],
        unlinkedInstanceIds: [],
      };

      expect(yield* ensure).toEqual([linked]);
      const addedAfter = yield* readTree(homes.claudeAgent_account_1!);
      expect(addedAfter).toEqual({
        ...addedBefore,
        ...linksTo(homes.claudeAgent!, sharedNames),
      });
      expect(yield* readTree(homes.claudeAgent!)).toEqual(mainBefore);

      expect(yield* ensure).toEqual([{ ...linked, changedInstanceIds: [] }]);
      expect(yield* readTree(homes.claudeAgent_account_1!)).toEqual(addedAfter);
    }),
  );

  it.effect("keeps every file of a used home, and the main home's copy on a name clash", () =>
    Effect.gen(function* () {
      const { root, homes, ensure } = yield* setup({
        claudeAgent: main,
        claudeAgent_account_1: { ...added, files: usedFiles },
      });

      expect((yield* ensure)[0]?.changedInstanceIds).toEqual([id("claudeAgent_account_1")]);
      expect(filesOf(yield* readTree(homes.claudeAgent!))).toEqual({
        ...mainFiles,
        ".credentials.json": '{"token":"Main"}',
        "file-history/session-3/b@v1": "added snapshot",
        "tasks/session-3/1.json": "added task",
        "todos/session-3.json": "added todo",
        "plans/added.md": "added plan",
        "paste-cache/added.txt": "added paste",
        "session-env/session-3/hook.sh": "added env",
        "projects/-other/session-2.jsonl": "added session 2",
        "projects/-workspace/session-3.jsonl": "added session 3",
        "projects/-workspace/session-3/subagents/agent-1.jsonl": "added subagent",
        "projects/-workspace/memory/topic.md": "added topic",
      });
      const addedAfter = yield* readTree(homes.claudeAgent_account_1!);
      expect(filesOf(addedAfter)).toEqual({
        ".credentials.json": '{"token":"Added"}',
        ".claude.json": "added account",
        [`${SET_ASIDE}/plugins/synced/one/.marketplaces.json`]: "added plugins",
        [`${SET_ASIDE}/skills/synced/two/SKILL.md`]: "added skill",
        [`${SET_ASIDE}/tasks/session-1/2.json`]: "added task for a session both homes know",
        [`${SET_ASIDE}/projects/-workspace/shared.jsonl`]: "added shared",
        [`${SET_ASIDE}/projects/-workspace/memory/MEMORY.md`]: "added memory",
      });
      expect(linksOf(addedAfter)).toEqual(linksTo(homes.claudeAgent!, sharedNames));

      const settled = yield* readTree(root);
      expect((yield* ensure)[0]?.changedInstanceIds).toEqual([]);
      expect(yield* readTree(root)).toEqual(settled);
    }),
  );

  it.effect("moves nothing out of a used home while the server runs", () =>
    Effect.gen(function* () {
      const { homes, machine, ensureWhen } = yield* setup({
        claudeAgent: main,
        claudeAgent_account_1: { ...added, files: usedFiles },
        // Signing in leaves plugin files behind before the first conversation.
        claudeAgent_account_2: {
          ...added,
          files: { "plugins/store/p.json": "sign-in plugins", "projects/-tmp/memory/": "" },
        },
      });
      machine.inUse.add(homes.claudeAgent_account_1!);
      const usedBefore = yield* readTree(homes.claudeAgent_account_1!);

      expect(yield* ensureWhen("running")).toEqual([
        {
          poolKey: personalPool,
          anchorInstanceId: id("claudeAgent"),
          linkedInstanceIds: [id("claudeAgent_account_2")],
          changedInstanceIds: [id("claudeAgent_account_2")],
          unlinkedInstanceIds: [id("claudeAgent_account_1")],
        },
      ]);
      expect(yield* readTree(homes.claudeAgent_account_1!)).toEqual({
        // Settings would make Claude install every plugin into the home's own folder.
        ...linksTo(
          homes.claudeAgent!,
          sharedNames.filter((name) => !settingsNames.includes(name)),
        ),
        ...usedBefore,
      });
      const freshAfter = yield* readTree(homes.claudeAgent_account_2!);
      expect(linksOf(freshAfter)).toEqual(linksTo(homes.claudeAgent!, sharedNames));
      expect(filesOf(freshAfter)).toEqual({
        ".credentials.json": '{"token":"Added"}',
        [`${SET_ASIDE}/plugins/store/p.json`]: "sign-in plugins",
      });
    }),
  );

  it.effect(
    "changes only projects in a home the user set up, and shares only projects from a created one",
    () =>
      Effect.gen(function* () {
        const { homes, ensure } = yield* setup({
          claudeAgent: main,
          claude_own: { label: "Own", pool: "personal", origin: "adopted" },
          claude_own_used: {
            label: "Own used",
            pool: "personal",
            origin: "adopted",
            files: usedFiles,
          },
          claudeAgent_account_1: {
            ...added,
            pool: "work",
            files: { ...transcript, "CLAUDE.md": "instructions" },
          },
          claudeAgent_account_2: { ...added, pool: "work" },
        });
        const usedBefore = yield* readTree(homes.claude_own_used!);

        yield* ensure;
        expect(linksOf(yield* readTree(homes.claude_own!))).toEqual(
          linksTo(homes.claudeAgent!, ["projects"]),
        );
        expect(yield* readTree(homes.claude_own_used!)).toEqual(usedBefore);
        expect(linksOf(yield* readTree(homes.claudeAgent_account_2!))).toEqual({
          ...linksTo(homes.claudeAgent!, setupNames),
          ...linksTo(homes.claudeAgent_account_1!, ["projects"]),
        });
      }),
  );

  it.effect("prefers the user's home over a created one that holds the transcripts", () =>
    Effect.gen(function* () {
      const { homes, ensure } = yield* setup({
        claudeAgent: {
          ...main,
          files: { "CLAUDE.md": "instructions", "../store/-workspace/old.jsonl": "stored" },
          projectsLink: "store",
        },
        claudeAgent_account_1: { ...added, files: transcript },
      });
      const store = `${homes.claudeAgent!}/../store`;

      expect((yield* ensure)[0]).toMatchObject({
        anchorInstanceId: id("claudeAgent"),
        linkedInstanceIds: [id("claudeAgent_account_1")],
      });
      expect(filesOf(yield* readTree(store))).toEqual({
        "-workspace/old.jsonl": "stored",
        "-workspace/session-1.jsonl": '{"type":"user"}\n',
      });
    }),
  );

  it.effect("puts an entry back when it cannot be linked and still shares the others", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { homes, ensure, ensureWhen } = yield* setup({
        claudeAgent: { ...main, files: mainWithSession },
        claudeAgent_account_1: { ...added, files: { ...usedFiles, ...continuedSession } },
      });
      const failing = ["plugins", "tasks", "projects"];
      const mainBefore = yield* readTree(homes.claudeAgent!);
      const addedBefore = yield* readTree(homes.claudeAgent_account_1!);
      const failingPart = (tree: Record<string, TreeEntry>) =>
        Object.fromEntries(
          Object.entries(tree).filter(([name]) => failing.includes(name.split("/")[0]!)),
        );

      const refusing = FileSystem.FileSystem.of({
        ...fs,
        symlink: (target, link) =>
          failing.some((name) => link.endsWith(`/${name}`))
            ? fs.readFileString(`${homes.claudeAgent!}/missing`).pipe(Effect.asVoid)
            : fs.symlink(target, link),
      });
      expect((yield* ensureWhen("startup", refusing))[0]).toMatchObject({
        changedInstanceIds: [id("claudeAgent_account_1")],
        unlinkedInstanceIds: [id("claudeAgent_account_1")],
      });
      const addedAfter = yield* readTree(homes.claudeAgent_account_1!);
      expect(failingPart(yield* readTree(homes.claudeAgent!))).toEqual(failingPart(mainBefore));
      expect(failingPart(addedAfter)).toEqual(failingPart(addedBefore));
      expect(Object.keys(addedAfter).filter((name) => name.includes("/replaced"))).toEqual([]);
      expect(linksOf(addedAfter)).toEqual(
        linksTo(
          homes.claudeAgent!,
          sharedNames.filter((name) => ![...failing, ...settingsNames].includes(name)),
        ),
      );

      expect((yield* ensure)[0]?.linkedInstanceIds).toEqual([id("claudeAgent_account_1")]);
    }),
  );

  const pluginFiles = {
    "settings.json": "{}",
    "plugins/installed_plugins.json": "added plugins",
    "plugins/data/both/state.json": "added both",
    "plugins/data/only-added/state.json": "added only",
  };
  const mainWithPluginData = {
    ...main,
    files: { ...mainWithSession, "plugins/data/both/state.json": "main both" },
  };
  /** A server that stops at the given change to the disk. */
  const dyingAt = (steps: number, fs: FileSystem.FileSystem) => {
    let left = steps;
    const step = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.suspend(() => (left-- === 1 ? Effect.die("server died") : effect));
    return FileSystem.FileSystem.of({
      ...fs,
      link: (from, to) => step(fs.link(from, to)),
      rename: (from, to) => step(fs.rename(from, to)),
      remove: (target, options) => step(fs.remove(target, options)),
      symlink: (target, link) => step(fs.symlink(target, link)),
      copyFile: (from, to) => step(fs.copyFile(from, to)),
      makeDirectory: (target, options) => step(fs.makeDirectory(target, options)),
    });
  };

  it.effect("loses no file when the server dies at any step, and finishes at the next start", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let steps = 0;
      for (let died = true; died;) {
        steps += 1;
        const dying = dyingAt(steps, fs);
        const { root, homes, machine, ensure, ensureWhen } = yield* setup({
          claudeAgent: mainWithPluginData,
          claudeAgent_account_1: {
            ...added,
            files: { ...usedFiles, ...pluginFiles, ...continuedSession },
          },
        });
        machine.setupHomes = [id("claudeAgent_account_1")];
        const before = contentsOf(yield* readTree(root));

        died = (yield* ensureWhen("startup", dying).pipe(Effect.exit))._tag === "Failure";
        expect(contentsOf(yield* readTree(root))).toEqual(expect.arrayContaining(before));

        yield* ensure;
        const after = yield* readTree(root);
        expect(contentsOf(after)).toEqual(expect.arrayContaining(before));
        expect(linksOf(yield* readTree(homes.claudeAgent_account_1!))).toEqual(
          linksTo(homes.claudeAgent!, sharedNames),
        );
        expect(filesOf(yield* readTree(homes.claudeAgent!))).toMatchObject({
          ...mainFiles,
          ...continuedSession,
          "projects/-workspace/session-3.jsonl": "added session 3",
          "plugins/data/both/state.json": "main both",
          "plugins/data/only-added/state.json": "added only",
        });
      }
      expect(steps).toBeGreaterThan(sharedNames.length);
    }),
  );

  it.effect("shares no settings file that can choose the login or cannot be read as one", () =>
    Effect.gen(function* () {
      const { homes, ensure, ensureWhen } = yield* setup({
        claudeAgent: main,
        claudeAgent_account_1: added,
        claudeAgent_account_2: added,
      });
      const fs = yield* FileSystem.FileSystem;
      const settingsFile = `${homes.claudeAgent!}/settings.json`;
      const localFile = `${homes.claudeAgent!}/settings.local.json`;
      const logged: string[] = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") logged.push(JSON.stringify(message));
      });
      const logging = Effect.provide(Logger.layer([logger], { mergeWithExisting: false }));
      yield* ensure;
      const linkedBefore = yield* readTree(homes.claudeAgent_account_1!);
      yield* fs.remove(`${homes.claudeAgent_account_2!}/settings.json`);
      yield* fs.remove(`${homes.claudeAgent_account_2!}/settings.local.json`);
      yield* fs.writeFileString(settingsFile, '{"env":{"ANTHROPIC_API_KEY":"the-secret"}}');
      yield* fs.writeFileString(localFile, '{"apiKeyHelper":"the-secret"');
      const mainBefore = yield* readTree(homes.claudeAgent!);
      const {
        "settings.json": _settings,
        "settings.local.json": _local,
        ...withoutSettings
      } = linkedBefore;

      for (const when of ["running", "startup"] as const) {
        yield* ensureWhen(when).pipe(logging);
        expect(yield* readTree(homes.claudeAgent_account_1!)).toEqual(withoutSettings);
        expect(yield* readTree(homes.claudeAgent_account_2!)).toEqual(withoutSettings);
        expect(yield* readTree(homes.claudeAgent!)).toEqual(mainBefore);
      }
      const log = logged.join("\n");
      expect(log).toContain(settingsFile);
      expect(log).toContain("ANTHROPIC_API_KEY");
      expect(log).toContain(localFile);
      expect(log).not.toContain("the-secret");
    }),
  );

  it.effect(
    "ends the shared history of a home that left its pool at the next start, and keeps its setup",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { root, homes, ensure, ensureWhen, movePool } = yield* setup({
          claudeAgent: main,
          claude_own: { label: "Own", pool: "personal", origin: "adopted" },
          claudeAgent_account_1: added,
        });
        const home = homes.claudeAgent_account_1!;
        const fresh = yield* readTree(home);
        yield* ensure;
        yield* fs.writeFileString(
          `${home}/projects/-workspace/session-9.jsonl`,
          "written while shared",
        );
        movePool("claudeAgent_account_1", workPool);
        movePool("claude_own", AccountPoolKey.make("claudeAgent:org:2"));
        const before = yield* readTree(root);

        expect(yield* ensureWhen("running")).toEqual([]);
        expect(yield* readTree(root)).toEqual(before);

        const mainBefore = yield* readTree(homes.claudeAgent!);
        const ownBefore = yield* readTree(homes.claude_own!);
        expect(yield* ensure).toEqual([
          {
            poolKey: workPool,
            anchorInstanceId: null,
            linkedInstanceIds: [],
            changedInstanceIds: [id("claudeAgent_account_1")],
            unlinkedInstanceIds: [id("claudeAgent_account_1")],
          },
        ]);
        expect(yield* readTree(home)).toEqual({
          ...fresh,
          ...linksTo(homes.claudeAgent!, setupNames),
          projects: { type: "directory" },
        });
        expect(yield* readTree(homes.claudeAgent!)).toEqual(mainBefore);
        expect(yield* readTree(homes.claude_own!)).toEqual(ownBefore);

        yield* fs.makeDirectory(`${root}/dotfiles/rules`, { recursive: true });
        yield* fs.remove(`${home}/rules`);
        yield* fs.symlink(`${root}/dotfiles/rules`, `${home}/rules`);
        const settled = yield* readTree(root);
        expect(yield* ensure).toEqual([]);
        expect(yield* readTree(root)).toEqual(settled);
      }),
  );

  it.effect(
    "moves the history of a home that changed pools to its new pool only, at the next start",
    () =>
      Effect.gen(function* () {
        const { root, homes, ensure, ensureWhen, movePool } = yield* setup({
          claudeAgent: main,
          claudeAgent_account_1: added,
          claude_work: {
            label: "Work",
            pool: "work",
            origin: "adopted",
            files: { ...transcript, "CLAUDE.md": "work", "workflows/w.md": "work" },
          },
        });
        const fresh = yield* readTree(homes.claudeAgent_account_1!);
        yield* ensure;
        movePool("claudeAgent_account_1", workPool);
        const before = yield* readTree(root);
        const result = {
          poolKey: workPool,
          anchorInstanceId: id("claude_work"),
          linkedInstanceIds: [],
          changedInstanceIds: [],
          unlinkedInstanceIds: [id("claudeAgent_account_1")],
        };

        expect(yield* ensureWhen("running")).toEqual([result]);
        expect(yield* readTree(root)).toEqual(before);

        expect(yield* ensure).toEqual([
          {
            ...result,
            linkedInstanceIds: [id("claudeAgent_account_1")],
            changedInstanceIds: [id("claudeAgent_account_1")],
            unlinkedInstanceIds: [],
          },
        ]);
        expect(yield* readTree(homes.claudeAgent_account_1!)).toEqual({
          ...fresh,
          ...linksTo(homes.claudeAgent!, setupNames),
          ...linksTo(homes.claude_work!, ["projects"]),
        });
      }),
  );

  it.effect("keeps the setup and history of a main home that signed out", () =>
    Effect.gen(function* () {
      const { root, homes, ensure, signOut } = yield* setup({
        claudeAgent: {
          ...main,
          files: { "CLAUDE.md": "instructions", "../store/-workspace/old.jsonl": "stored" },
          projectsLink: "store",
        },
        claudeAgent_account_1: added,
        claudeAgent_account_2: added,
      });
      yield* ensure;
      const linked = yield* readTree(root);
      signOut("claudeAgent");

      expect(yield* ensure).toEqual([
        {
          poolKey: personalPool,
          anchorInstanceId: id("claudeAgent"),
          linkedInstanceIds: [id("claudeAgent_account_1"), id("claudeAgent_account_2")],
          changedInstanceIds: [],
          unlinkedInstanceIds: [],
        },
      ]);
      expect(yield* readTree(root)).toEqual(linked);
      expect(linksOf(yield* readTree(homes.claudeAgent_account_1!))).toEqual({
        ...linksTo(homes.claudeAgent!, ["CLAUDE.md"]),
        projects: { type: "link", target: `${root}/store` },
      });
    }),
  );

  const alone = { ...added, pool: "work" } as const;

  it.effect.each([
    { name: "alone in its pool", pools: undefined },
    { name: "in two pools", pools: [personalPool, workPool] },
    { name: "in no pool", pools: [] },
  ])("gives a created home $name the main home's setup and no history", ({ pools }) =>
    Effect.gen(function* () {
      const { root, homes, machine, ensure } = yield* setup({
        claudeAgent: main,
        claudeAgent_account_1: { ...alone, files: transcript },
      });
      if (pools) machine.pools.claudeAgent_account_1 = pools;
      const mainBefore = yield* readTree(homes.claudeAgent!);
      const before = yield* readTree(homes.claudeAgent_account_1!);

      const [result] = yield* ensure;
      expect(result?.changedInstanceIds).toEqual([id("claudeAgent_account_1")]);
      expect(result?.linkedInstanceIds).toEqual([]);
      expect(yield* readTree(homes.claudeAgent_account_1!)).toEqual({
        ...before,
        ...linksTo(homes.claudeAgent!, setupNames),
      });
      expect(yield* readTree(homes.claudeAgent!)).toEqual(mainBefore);

      const settled = yield* readTree(root);
      expect((yield* ensure).flatMap((pool) => pool.changedInstanceIds)).toEqual([]);
      expect(yield* readTree(root)).toEqual(settled);
    }),
  );

  it.effect(
    "takes the setup of the first home a person set up when RuCode made the default one",
    () =>
      Effect.gen(function* () {
        const own = { label: "Own", pool: "personal", origin: "adopted" } as const;
        const { homes, ensure } = yield* setup({
          claudeAgent: { ...added, files: { "CLAUDE.md": "created" } },
          claude_b: { ...own, files: { "CLAUDE.md": "second" } },
          claude_a: { ...own, files: { "CLAUDE.md": "first" } },
          claudeAgent_account_1: alone,
        });
        yield* ensure;
        for (const home of [homes.claudeAgent!, homes.claudeAgent_account_1!]) {
          expect((yield* readTree(home))["CLAUDE.md"]).toEqual({
            type: "link",
            target: `${homes.claude_a!}/CLAUDE.md`,
          });
        }
      }),
  );

  it.effect("shares no setup on a machine where RuCode made every home", () =>
    Effect.gen(function* () {
      const { homes, ensure } = yield* setup({
        claudeAgent: { ...added, files: { "CLAUDE.md": "created" } },
        claudeAgent_account_1: alone,
      });
      const before = yield* readTree(homes.claudeAgent_account_1!);
      expect(yield* ensure).toEqual([]);
      expect(yield* readTree(homes.claudeAgent_account_1!)).toEqual(before);
    }),
  );

  it.effect("moves a setup link into another Claude home to the main home, only at a start", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, homes, ensure, ensureWhen } = yield* setup({
        claudeAgent: main,
        claude_work: {
          label: "Work",
          pool: "work",
          origin: "adopted",
          files: {
            ...transcript,
            "rules/work.md": "work",
            "plugins/work.json": "work",
            "settings.json": "{}",
          },
        },
        claudeAgent_account_1: alone,
      });
      const home = homes.claudeAgent_account_1!;
      for (const name of ["rules", "plugins", "settings.json"]) {
        yield* fs.symlink(`${homes.claude_work!}/${name}`, `${home}/${name}`);
      }
      yield* fs.makeDirectory(`${root}/dotfiles`);
      yield* fs.symlink(`${root}/dotfiles`, `${home}/skills`);
      yield* fs.symlink(`${root}/dotfiles/gone`, `${home}/agents`);
      const own = {
        skills: { type: "link", target: `${root}/dotfiles` },
        agents: { type: "link", target: `${root}/dotfiles/gone` },
      } as const;
      const workBefore = yield* readTree(homes.claude_work!);

      yield* ensureWhen("running");
      const running = linksOf(yield* readTree(home));
      expect(running).toMatchObject({
        ...linksTo(homes.claude_work!, ["rules", "plugins", "settings.json"]),
        ...own,
      });
      expect(running).not.toHaveProperty(["settings.local.json"]);

      yield* ensure;
      expect(linksOf(yield* readTree(home))).toMatchObject({
        ...linksTo(homes.claudeAgent!, setupNames),
        ...own,
      });
      expect(yield* readTree(homes.claude_work!)).toEqual(workBefore);
    }),
  );

  /** A home that joined while RuCode ran: linked settings, and its own plugins kept so far. */
  const withOwnPlugins = Effect.fn("test.withOwnPlugins")(function* () {
    const fs = yield* FileSystem.FileSystem;
    const made = yield* setup({
      claudeAgent: mainWithPluginData,
      claudeAgent_account_1: { ...added, files: { ...transcript, ...pluginFiles } },
    });
    const home = made.homes.claudeAgent_account_1!;
    yield* fs.remove(`${home}/settings.json`);
    yield* fs.symlink(`${made.homes.claudeAgent!}/settings.json`, `${home}/settings.json`);
    made.machine.inUse.add(home);
    return { ...made, fs, home, plugins: `${home}/plugins`, mainHome: made.homes.claudeAgent! };
  });
  const pluginTree = (tree: Record<string, TreeEntry>) =>
    Object.fromEntries(Object.entries(tree).filter(([name]) => name.split("/")[0] === "plugins"));
  const pluginsMoved = Effect.fn("test.pluginsMoved")(function* (home: string, mainHome: string) {
    const tree = yield* readTree(home);
    expect(tree.plugins).toEqual({ type: "link", target: `${mainHome}/plugins` });
    expect(filesOf(pluginTree(yield* readTree(mainHome)))).toEqual({
      "plugins/installed_plugins.json": "plugins",
      "plugins/data/both/state.json": "main both",
      "plugins/data/only-added/state.json": "added only",
    });
    expect(
      Object.entries(filesOf(tree)).flatMap(([name, content]) =>
        /^set-aside-[^/]+\/plugins\//.test(name)
          ? [[name.split("/").slice(1).join("/"), content]]
          : [],
      ),
    ).toEqual([
      ["plugins/data/both/state.json", "added both"],
      ["plugins/installed_plugins.json", "added plugins"],
    ]);
  });

  it.effect("replaces a home's own plugins within a minute of its last session, and once", () =>
    Effect.gen(function* () {
      const { root, fs, home, mainHome, plugins, machine, withOverlay } = yield* withOwnPlugins();
      const links = yield* Queue.unbounded<string>();
      const watched = FileSystem.FileSystem.of({
        ...fs,
        symlink: (target, link) =>
          fs.symlink(target, link).pipe(Effect.tap(() => Queue.offer(links, link))),
      });
      const logged: string[] = [];
      const logger = Logger.make(({ message }) => logged.push(JSON.stringify(message)));
      const before = pluginTree(yield* readTree(home));

      yield* withOverlay(
        (overlay) =>
          Effect.gen(function* () {
            yield* overlay.ensure("running");
            expect(pluginTree(yield* readTree(home))).toEqual(before);
            expect(yield* readTree(home)).not.toHaveProperty(["settings.local.json"]);

            yield* Queue.clear(machine.asked);
            yield* TestClock.adjust("1 minute");
            expect(yield* Queue.take(machine.asked)).toBe(home);
            yield* overlay.ensure("running");
            expect(pluginTree(yield* readTree(home))).toEqual(before);

            yield* Queue.clear(links);
            machine.inUse.clear();
            yield* TestClock.adjust("1 minute");
            expect(yield* Queue.take(links)).toBe(plugins);
            expect(yield* Queue.take(links)).toBe(`${home}/settings.local.json`);
            yield* pluginsMoved(home, mainHome);
            expect(yield* fs.readDirectory(plugins)).toEqual(
              yield* fs.readDirectory(`${mainHome}/plugins`),
            );

            yield* overlay.ensure("running");
            const settled = yield* readTree(root);
            expect((yield* overlay.ensure("running"))[0]?.changedInstanceIds).toEqual([]);
            yield* Queue.clear(machine.asked);
            yield* TestClock.adjust("2 minutes");
            expect(yield* Queue.size(machine.asked)).toBe(0);
            expect(yield* readTree(root)).toEqual(settled);
          }),
        watched,
      ).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
      expect(logged.filter((line) => line.includes("plugins/data/both"))).toHaveLength(1);
      expect(logged.join()).not.toContain("only-added");
    }),
  );

  it.effect("replaces a home's own plugins before a session opens there, never under one", () =>
    Effect.gen(function* () {
      const { fs, home, mainHome, plugins, machine, withOverlay } = yield* withOwnPlugins();
      yield* withOverlay((overlay, slot) =>
        Effect.gen(function* () {
          yield* overlay.ensure("running");
          const before = pluginTree(yield* readTree(home));
          yield* Effect.scoped(slot.current!.claim(home));
          expect(pluginTree(yield* readTree(home))).toEqual(before);

          machine.inUse.clear();
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* slot.current!.claim(home);
              yield* pluginsMoved(home, mainHome);

              // The session has written no file yet, so only the claim tells that it runs.
              yield* fs.remove(plugins);
              yield* fs.makeDirectory(plugins);
              yield* fs.writeFileString(`${plugins}/new.json`, "new");
              yield* Effect.scoped(slot.current!.claim(home));
              yield* overlay.ensure("startup");
              expect((yield* readTree(home))["plugins/new.json"]).toEqual({
                type: "file",
                content: "new",
              });
            }),
          );
          yield* overlay.ensure("running");
          expect((yield* readTree(home)).plugins).toMatchObject({ type: "link" });
        }),
      );
    }),
  );

  it.effect("copies plugin data to a main home on another disk and sets the original aside", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { homes, ensureWhen } = yield* setup({
        claudeAgent: mainWithPluginData,
        claudeAgent_account_1: { ...alone, files: pluginFiles },
      });
      const home = homes.claudeAgent_account_1!;
      const mainHome = homes.claudeAgent!;
      const twoDisks = FileSystem.FileSystem.of({
        ...fs,
        rename: (from, to) =>
          from.startsWith(home) && to.startsWith(mainHome)
            ? fs.readFileString(`${mainHome}/missing`).pipe(Effect.asVoid)
            : fs.rename(from, to),
      });
      yield* ensureWhen("startup", twoDisks);
      const tree = yield* readTree(home);
      expect(tree.plugins).toEqual({ type: "link", target: `${mainHome}/plugins` });
      expect(filesOf(yield* readTree(`${mainHome}/plugins`))).toEqual({
        "installed_plugins.json": "plugins",
        "data/both/state.json": "main both",
        "data/only-added/state.json": "added only",
      });
      expect(contentsOf(tree)).toEqual(expect.arrayContaining(Object.values(pluginFiles)));
    }),
  );

  it.effect("gives a main home without plugins the folder, so settings do not wait for it", () =>
    Effect.gen(function* () {
      const { homes, ensure } = yield* setup({
        claudeAgent: { ...main, files: { "settings.json": "{}" } },
        claudeAgent_account_1: { ...alone, files: { "plugins/data/one/state.json": "one" } },
      });
      yield* ensure;
      expect(linksOf(yield* readTree(homes.claudeAgent_account_1!))).toEqual(
        linksTo(homes.claudeAgent!, ["plugins", "settings.json"]),
      );
      expect(filesOf(yield* readTree(homes.claudeAgent!))).toMatchObject({
        "plugins/data/one/state.json": "one",
      });
    }),
  );

  it.effect(
    "keeps a shared history while the account is in its pool, and joins none from two",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { root, stateDir, homes, machine, ensure, ensureWhen } = yield* setup({
          claudeAgent: main,
          claudeAgent_account_1: added,
          claudeAgent_account_2: added,
          claude_work: { label: "Work", pool: "work", origin: "adopted", files: transcript },
        });
        const joined = homes.claudeAgent_account_1!;
        const setupLinks = linksTo(homes.claudeAgent!, setupNames);
        const result = {
          poolKey: personalPool,
          anchorInstanceId: id("claudeAgent"),
          linkedInstanceIds: [id("claudeAgent_account_1")],
          changedInstanceIds: [],
          unlinkedInstanceIds: [id("claudeAgent_account_2")],
        };
        machine.pools.claudeAgent_account_2 = [workPool, personalPool];
        expect(yield* ensure).toEqual([
          {
            ...result,
            changedInstanceIds: [id("claudeAgent_account_1"), id("claudeAgent_account_2")],
          },
        ]);
        expect(linksOf(yield* readTree(joined))).toEqual(linksTo(homes.claudeAgent!, sharedNames));
        expect(linksOf(yield* readTree(homes.claudeAgent_account_2!))).toEqual(setupLinks);

        machine.pools.claudeAgent_account_1 = [workPool, personalPool];
        // An earlier version saved no pool for the homes it joined.
        yield* fs.remove(`${stateDir}/accounts/claude-setup-links.json`);
        const homesOnly = () => readTree(`${stateDir}/accounts/homes`);
        const before = yield* homesOnly();
        for (const when of ["running", "startup"] as const) {
          expect(yield* ensureWhen(when)).toEqual([result]);
          expect(yield* homesOnly()).toEqual(before);
        }

        const mainBefore = yield* readTree(homes.claudeAgent!);
        machine.pools.claudeAgent_account_1 = [workPool, AccountPoolKey.make("claudeAgent:org:2")];
        yield* ensureWhen("running");
        expect(yield* homesOnly()).toEqual(before);
        yield* ensure;
        const left = yield* readTree(joined);
        expect(linksOf(left)).toEqual(setupLinks);
        expect(left.projects).toEqual({ type: "directory" });
        expect(yield* readTree(homes.claudeAgent!)).toEqual(mainBefore);
        const settled = yield* readTree(root);
        expect((yield* ensure).flatMap((pool) => pool.changedInstanceIds)).toEqual([]);
        expect(yield* readTree(root)).toEqual(settled);
      }),
  );

  it.effect("restores a home exactly after Undo, whichever step the server died at", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let steps = 0;
      for (let died = true; died;) {
        steps += 1;
        const { root, homes, machine, ensure, ensureWhen } = yield* setup({
          claudeAgent: mainWithPluginData,
          claudeAgent_account_1: {
            ...alone,
            files: { ...pluginFiles, "CLAUDE.md": "added", "agents/": "", ...transcript },
          },
        });
        const home = homes.claudeAgent_account_1!;
        yield* fs.symlink(`${homes.claudeAgent!}/skills`, `${home}/skills`);
        yield* fs.symlink(`${root}/dotfiles`, `${home}/rules`);
        machine.setupHomes = [id("claudeAgent_account_1")];
        const before = yield* readTree(home);
        yield* ensure;
        expect(linksOf(yield* readTree(home))).toMatchObject(
          linksTo(
            homes.claudeAgent!,
            setupNames.filter((name) => name !== "rules"),
          ),
        );
        const contents = contentsOf(yield* readTree(root));

        machine.state = "undone";
        const linked = yield* readTree(root);
        expect((yield* ensureWhen("running")).flatMap((pool) => pool.changedInstanceIds)).toEqual(
          [],
        );
        expect(yield* readTree(root)).toEqual(linked);
        died =
          (yield* ensureWhen("startup", dyingAt(steps, fs)).pipe(Effect.exit))._tag === "Failure";
        expect(contentsOf(yield* readTree(root))).toEqual(
          expect.arrayContaining(contents.filter((one) => !one.startsWith('{"version"'))),
        );
        yield* ensure;
        const { ...after } = yield* readTree(home);
        for (const [name, entry] of Object.entries(after)) {
          if (name.startsWith("set-aside-")) {
            expect(entry).toEqual({ type: "directory" });
            delete after[name];
          }
        }
        expect(after).toEqual(before);
        expect(filesOf(yield* readTree(homes.claudeAgent!))).toMatchObject({
          ...mainWithPluginData.files,
          "plugins/data/only-added/state.json": "added only",
        });
        const settled = yield* readTree(root);
        expect(yield* ensure).toEqual([]);
        expect(yield* readTree(root)).toEqual(settled);
      }
      expect(steps).toBeGreaterThan(setupNames.length);
    }),
  );

  it.effect("keeps a link the person changed, and every link the conversion did not add", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, homes, machine, ensure } = yield* setup({
        claudeAgent: main,
        claudeAgent_account_1: alone,
        claudeAgent_account_2: { ...added, pool: "otherWork", files: pluginFiles },
      });
      machine.setupHomes = [id("claudeAgent_account_1")];
      const original = yield* readTree(homes.claudeAgent_account_1!);
      yield* ensure;
      const changed = `${homes.claudeAgent_account_1!}/skills`;
      yield* fs.remove(changed);
      yield* fs.symlink(`${root}/dotfiles`, changed);
      const other = yield* readTree(homes.claudeAgent_account_2!);

      machine.state = "undone";
      expect(yield* ensure).toEqual([
        {
          poolKey: workPool,
          anchorInstanceId: null,
          linkedInstanceIds: [],
          changedInstanceIds: [id("claudeAgent_account_1")],
          unlinkedInstanceIds: [id("claudeAgent_account_1")],
        },
      ]);
      expect(yield* readTree(homes.claudeAgent_account_1!)).toEqual({
        ...original,
        skills: { type: "link", target: `${root}/dotfiles` },
      });
      expect(yield* readTree(homes.claudeAgent_account_2!)).toEqual(other);
      expect(other.plugins).toMatchObject({ type: "link" });
    }),
  );

  it.effect("adds no setup link before the conversion has run", () =>
    Effect.gen(function* () {
      const { root, machine, ensure, ensureWhen } = yield* setup({
        claudeAgent: main,
        claudeAgent_account_1: alone,
      });
      const before = yield* readTree(root);
      for (const state of ["notConverted", "converting"] as const) {
        machine.state = state;
        expect(yield* ensureWhen("running")).toEqual([]);
        expect(yield* ensure).toEqual([]);
        expect(yield* readTree(root)).toEqual(before);
      }
    }),
  );

  /** An account that ran a conversation in a pool, left it, and had its link cut by a restart. */
  const leftPool = Effect.fn("test.leftPool")(function* (
    nextPool: Parameters<typeof setup>[0] = {},
  ) {
    const fs = yield* FileSystem.FileSystem;
    const test = yield* setup({
      claudeAgent: {
        ...main,
        files: {
          "projects/-workspace/session-10.jsonl": "another conversation",
          "projects/-workspace/memory/MEMORY.md": "the pool's memory",
          "projects/-stale/session-9.jsonl": "{}",
        },
      },
      ...nextPool,
      claudeAgent_account_1: added,
    });
    for (const other of Object.keys(nextPool)) test.movePool(other, workPool);
    const instanceId = id("claudeAgent_account_1");
    const home = test.homes[instanceId]!;
    yield* test.ensure;
    yield* fs.makeDirectory(`${home}/projects/-workspace/session-9/subagents`, { recursive: true });
    yield* fs.writeFileString(`${home}/projects/-workspace/session-9.jsonl`, conversation);
    yield* fs.writeFileString(
      `${home}/projects/-workspace/session-9/subagents/agent-1.jsonl`,
      "its subagent",
    );
    test.movePool(instanceId, workPool);
    yield* test.ensure;
    expect(yield* readTree(`${home}/projects`)).toEqual({});

    const bring = (fileSystem?: FileSystem.FileSystem) =>
      test.withOverlay(
        (_, slot) =>
          slot.current!.bringConversation({
            instanceId,
            home,
            nativeThreadId: "session-9",
            ranAt: now,
          }),
        fileSystem,
      );
    const resumeWith = (evidence: {
      readonly sameAccountRanAt?: DateTime.Utc;
      readonly importedNativeSession?: boolean;
    }) =>
      test.withOverlay(() =>
        Effect.gen(function* () {
          const modelSelection = { instanceId, model: "claude-sonnet-4-6" };
          const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: "/workspace",
          });
          const adapter = yield* ClaudeAdapter.makeClaudeAdapter({
            instanceId,
            settings: yield* decodeSettings({ homePath: home }),
            environment: { CLAUDE_CONFIG_DIR: home },
            attachmentsDir: test.root,
            fileSystem: fs,
            path: yield* Path.Path,
            random: yield* SecureRandom.SecureRandom,
            idAllocator: yield* IdAllocator.IdAllocatorV2,
            queryRunner: (yield* makeFakeClaudeQueryRunner({ sessionId: "session-9" })).runner,
          });
          const threadId = ThreadId.make("thread-left-pool");
          const session = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-left-pool"),
            modelSelection,
            runtimePolicy,
          });
          const thread = yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          return yield* session.resumeThread({
            threadId,
            modelSelection,
            runtimePolicy,
            providerThread: {
              ...thread,
              nativeThreadRef: {
                driver: ClaudeAdapter.CLAUDE_PROVIDER,
                nativeId: "session-9",
                strength: "strong",
              },
            },
            ...evidence,
          });
        }).pipe(Effect.provide(AdapterHarness.testLayer())),
      );
    return { ...test, instanceId, home, bring, resumeWith };
  });

  it.effect("resumes what an account ran itself in the pool it left before a restart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { homes, home, resumeWith } = yield* leftPool();
      const mainBefore = yield* readTree(homes.claudeAgent!);

      expect((yield* resumeWith({ sameAccountRanAt: now })).nativeThreadRef?.nativeId).toBe(
        "session-9",
      );
      expect(yield* readTree(`${home}/projects`)).toEqual({
        "-workspace": { type: "directory" },
        "-workspace/session-9.jsonl": { type: "file", content: conversation },
        "-workspace/session-9": { type: "directory" },
        "-workspace/session-9/subagents": { type: "directory" },
        "-workspace/session-9/subagents/agent-1.jsonl": { type: "file", content: "its subagent" },
      });
      expect(yield* readTree(homes.claudeAgent!)).toEqual(mainBefore);
      const modeOf = (name: string) =>
        Effect.map(fs.stat(`${home}/projects/-workspace/${name}`), ({ mode }) => mode & 0o777);
      expect(yield* modeOf("")).toBe(0o700);
      expect(yield* modeOf("session-9")).toBe(0o700);
      expect(yield* modeOf("session-9.jsonl")).toBe(0o600);
    }),
  );

  it.effect.each([
    { name: "keeps the turns it ran in between", inPool: conversation, warnings: 0 },
    { name: "keeps the pool's when both went on", inPool: `${conversation}pool`, warnings: 1 },
  ])("an account that moves to another pool and back $name", ({ inPool, warnings }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { homes, home, instanceId, ensure, movePool, resumeWith } = yield* leftPool();
      yield* resumeWith({ sameAccountRanAt: now });
      const session = "projects/-workspace/session-9";
      const longer = `${conversation}a turn in the other pool`;
      yield* fs.writeFileString(`${home}/${session}.jsonl`, longer);
      yield* fs.writeFileString(`${home}/${session}/subagents/agent-2.jsonl`, "a later agent");
      yield* fs.writeFileString(`${homes.claudeAgent!}/${session}.jsonl`, inPool);
      const logged: unknown[] = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") logged.push(message);
      });

      movePool(instanceId, personalPool);
      yield* ensure.pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
      expect((yield* resumeWith({ sameAccountRanAt: now })).nativeThreadRef?.nativeId).toBe(
        "session-9",
      );
      const pool = filesOf(yield* readTree(homes.claudeAgent!));
      const after = yield* readTree(home);
      const setAside = (name: string) =>
        Object.entries(filesOf(after)).flatMap(([file, content]) =>
          file.startsWith("set-aside-") && file.endsWith(name) ? [content] : [],
        );
      expect(linksOf(after)).toMatchObject(linksTo(homes.claudeAgent!, ["projects"]));
      expect(logged).toHaveLength(warnings);
      expect([pool[`${session}.jsonl`], ...setAside("session-9.jsonl")]).toEqual(
        warnings === 0 ? [longer, conversation] : [inPool, longer],
      );
      const later = "session-9/subagents/agent-2.jsonl";
      expect([pool[`projects/-workspace/${later}`], ...setAside(later)]).toEqual(
        warnings === 0 ? ["a later agent"] : [undefined, "a later agent"],
      );
    }),
  );

  it.effect.each([
    { name: "went on", elsewhere: `${conversation}a later turn`, resumes: false },
    { name: "is shorter", elsewhere: conversation.slice(0, 20), resumes: true },
    { name: "is different", elsewhere: `another start\n${conversation}`, resumes: true },
  ])("back in its pool, resumes $resumes when the copy left elsewhere $name", (testCase) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { homes, home, instanceId, ensure, movePool, resumeWith } = yield* leftPool({
        claudeAgent_account_0: added,
      });
      yield* resumeWith({ sameAccountRanAt: now });
      const file = "projects/-workspace/session-9.jsonl";
      const other = homes.claudeAgent_account_0!;
      expect(yield* fs.realPath(`${home}/projects`)).toBe(`${other}/projects`);
      yield* fs.writeFileString(`${other}/${file}`, testCase.elsewhere);
      movePool(instanceId, personalPool);
      yield* ensure;
      const before = [yield* readTree(homes.claudeAgent!), yield* readTree(other)];

      const logged: unknown[] = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") logged.push(message);
      });
      const resumed = yield* resumeWith({ sameAccountRanAt: now }).pipe(
        Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        Effect.result,
      );
      expect(resumed).toMatchObject(
        testCase.resumes
          ? { _tag: "Success" }
          : { _tag: "Failure", failure: { _tag: "ProviderAdapterResumeThreadError" } },
      );
      expect(logged).toHaveLength(testCase.resumes ? 0 : 1);
      expect([yield* readTree(homes.claudeAgent!), yield* readTree(other)]).toEqual(before);
    }),
  );

  it.effect.each([
    {
      name: "another account is signed in to the folder now",
      signedInAs: "claudeAgent:other:none",
    },
    { name: "nothing recorded which account ran it", unrecorded: true },
    { name: "another account ran it last", evidence: {} },
    {
      name: "the session was imported",
      evidence: { sameAccountRanAt: now, importedNativeSession: true },
    },
  ])("copies nothing when $name", ({ signedInAs, unrecorded, evidence }) =>
    Effect.gen(function* () {
      const { home, instanceId, machine, resumeWith, signInAs } = yield* leftPool();
      if (signedInAs !== undefined) signInAs(instanceId, AccountKey.make(signedInAs));
      if (unrecorded) machine.ranAs.delete(instanceId);
      const error = yield* Effect.flip(resumeWith(evidence ?? { sameAccountRanAt: now }));
      expect(error._tag).toBe("ProviderAdapterResumeThreadError");
      expect(yield* readTree(`${home}/projects`)).toEqual({});
    }),
  );

  it.effect("never overwrites a conversation, and a copy cut short is not one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { home, bring } = yield* leftPool();
      const cutShort: FileSystem.FileSystem = {
        ...fs,
        copyFile: (from, to) =>
          from.endsWith("session-9.jsonl")
            ? fs
                .writeFileString(to, conversation.slice(0, 20))
                .pipe(Effect.andThen(fs.copyFile(`${from}.gone`, to)))
            : fs.copyFile(from, to),
      };
      expect(yield* bring(cutShort)).toBe("copy failed: NotFound");
      const left = Object.keys(yield* readTree(`${home}/projects`));
      expect(left.filter((name) => /session-9\.jsonl|partial/.test(name))).toEqual([]);

      yield* fs.writeFileString(`${home}/projects/-workspace/session-9.jsonl`, "own");
      const own = yield* readTree(`${home}/projects`);
      expect(yield* bring()).toBe("copy failed: AlreadyExists");
      expect(yield* readTree(`${home}/projects`)).toEqual(own);
    }),
  );

  it.effect.each(["unreadable link record", "read-only pools"] as const)(
    "changes no home with an %s",
    (fault) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { root, stateDir, machine, ensure } = yield* setup({
          claudeAgent: main,
          claudeAgent_account_1: { ...alone, files: pluginFiles },
          claudeAgent_account_2: added,
        });
        yield* fs.makeDirectory(`${stateDir}/accounts`, { recursive: true });
        if (fault === "read-only pools") machine.state = "readOnly";
        else yield* fs.writeFileString(`${stateDir}/accounts/claude-setup-links.json`, "{");
        const before = yield* readTree(root);
        expect(yield* ensure).toEqual([]);
        expect(yield* readTree(root)).toEqual(before);
      }),
  );
});
