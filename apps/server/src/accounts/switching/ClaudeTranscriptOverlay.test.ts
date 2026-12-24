import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AccountKey,
  AccountPoolKey,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type AccountRegistryEntry,
  type AccountSignIn,
  type AccountSignInOrigin,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as Settings from "../../serverSettings.ts";
import * as AccountRegistry from "../AccountRegistry.ts";
import * as ClaudeTranscriptOverlay from "./ClaudeTranscriptOverlay.ts";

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
  observedAccountKey: null,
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
  const layer = ClaudeTranscriptOverlay.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerConfig,
        Settings.layerTest({ providerInstances }),
        Layer.mock(AccountRegistry.AccountRegistry)({
          subscribe: (...args: unknown[]) => {
            expect(args).toEqual([]);
            return Stream.make({
              environmentId: EnvironmentId.make("devbox"),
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
  const ensureWhen = (when: "startup" | "running", fileSystem = fs) =>
    ClaudeTranscriptOverlay.ClaudeTranscriptOverlay.pipe(
      Effect.flatMap((overlay) => overlay.ensure(when)),
      Effect.provide(layer),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(HostProcess.HomeDirectory, root),
    );
  const accountOf = (instanceId: string) =>
    accounts.findIndex(
      ({ key }) => key === signIns.find((entry) => entry.instanceId === instanceId)?.accountKey,
    );
  const movePool = (instanceId: string, poolOverride: AccountPoolKey) => {
    const index = accountOf(instanceId);
    accounts[index] = { ...accounts[index]!, poolOverride };
  };
  const signOut = (instanceId: string) => {
    accounts.splice(accountOf(instanceId), 1);
    signIns.splice(
      signIns.findIndex((entry) => entry.instanceId === instanceId),
      1,
    );
  };
  return { root, homes, ensure: ensureWhen("startup"), ensureWhen, movePool, signOut };
});

const id = ProviderInstanceId.make;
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
      const { homes, ensureWhen } = yield* setup({
        claudeAgent: main,
        claudeAgent_account_1: { ...added, files: usedFiles },
        // Signing in leaves plugin files behind before the first conversation.
        claudeAgent_account_2: {
          ...added,
          files: { "plugins/store/p.json": "sign-in plugins", "projects/-tmp/memory/": "" },
        },
      });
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
        ...linksTo(homes.claudeAgent!, sharedNames),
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

  it.effect("shares only projects with a home the user set up, or from a created one", () =>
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
      expect(linksOf(yield* readTree(homes.claudeAgent_account_2!))).toEqual(
        linksTo(homes.claudeAgent_account_1!, ["projects"]),
      );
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
        claudeAgent: main,
        claudeAgent_account_1: { ...added, files: usedFiles },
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
      expect(linksOf(addedAfter)).toEqual(
        linksTo(
          homes.claudeAgent!,
          sharedNames.filter((name) => !failing.includes(name)),
        ),
      );

      expect((yield* ensure)[0]?.linkedInstanceIds).toEqual([id("claudeAgent_account_1")]);
    }),
  );

  it.effect("loses no file when the server dies at any step, and finishes at the next start", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let steps = 0;
      for (let died = true; died;) {
        steps += 1;
        let left = steps;
        const step = <A, E>(effect: Effect.Effect<A, E>) =>
          Effect.suspend(() => (left-- === 1 ? Effect.die("server died") : effect));
        const dying = FileSystem.FileSystem.of({
          ...fs,
          link: (from, to) => step(fs.link(from, to)),
          rename: (from, to) => step(fs.rename(from, to)),
          remove: (target, options) => step(fs.remove(target, options)),
          symlink: (target, link) => step(fs.symlink(target, link)),
          makeDirectory: (target, options) => step(fs.makeDirectory(target, options)),
        });
        const { root, homes, ensure, ensureWhen } = yield* setup({
          claudeAgent: main,
          claudeAgent_account_1: { ...added, files: usedFiles },
        });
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
          "projects/-workspace/session-3.jsonl": "added session 3",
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
    "unlinks a home from the pool it left at the next start, and no conversation moves",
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
        expect(yield* readTree(home)).toEqual({ ...fresh, projects: { type: "directory" } });
        expect(yield* readTree(homes.claudeAgent!)).toEqual(mainBefore);
        expect(yield* readTree(homes.claude_own!)).toEqual(ownBefore);

        yield* fs.makeDirectory(`${root}/dotfiles/rules`, { recursive: true });
        yield* fs.symlink(`${root}/dotfiles/rules`, `${home}/rules`);
        const settled = yield* readTree(root);
        expect(yield* ensure).toEqual([]);
        expect(yield* readTree(root)).toEqual(settled);
      }),
  );

  it.effect("links a home that changed pools to its new pool only, at the next start", () =>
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
        ...linksTo(homes.claude_work!, ["CLAUDE.md", "workflows", "projects"]),
      });
    }),
  );

  it.effect("unlinks created homes from a main home that signed out", () =>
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
      signOut("claudeAgent");
      const mainBefore = yield* readTree(homes.claudeAgent!);
      const storeBefore = yield* readTree(`${root}/store`);

      expect(yield* ensure).toEqual([
        {
          poolKey: personalPool,
          anchorInstanceId: id("claudeAgent_account_1"),
          linkedInstanceIds: [id("claudeAgent_account_2")],
          changedInstanceIds: [id("claudeAgent_account_2"), id("claudeAgent_account_1")],
          unlinkedInstanceIds: [],
        },
      ]);
      expect(linksOf(yield* readTree(homes.claudeAgent_account_1!))).toEqual({});
      expect(linksOf(yield* readTree(homes.claudeAgent_account_2!))).toEqual(
        linksTo(homes.claudeAgent_account_1!, ["projects"]),
      );
      expect(yield* readTree(homes.claudeAgent!)).toEqual(mainBefore);
      expect(yield* readTree(`${root}/store`)).toEqual(storeBefore);
      expect((yield* ensure)[0]?.changedInstanceIds).toEqual([]);
    }),
  );
});
