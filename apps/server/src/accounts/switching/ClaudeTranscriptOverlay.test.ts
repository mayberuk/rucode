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
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";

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
    const home = path.join(root, id);
    homes[id] = home;
    yield* fs.makeDirectory(home);
    yield* fs.writeFileString(path.join(home, ".credentials.json"), `{"token":"${spec.label}"}`);
    if (spec.emptyProjects) yield* fs.makeDirectory(path.join(home, "projects"));
    for (const [relative, content] of Object.entries(spec.files ?? {})) {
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
  const ensure = ClaudeTranscriptOverlay.ClaudeTranscriptOverlay.pipe(
    Effect.flatMap((overlay) => overlay.ensure()),
    Effect.provide(layer),
    Effect.provideService(HostProcess.HomeDirectory, root),
  );
  return { homes, ensure };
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
          newlyLinkedInstanceIds: [id("claude_account_2")],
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
          newlyLinkedInstanceIds: [],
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
          newlyLinkedInstanceIds: [id("claude_account_1")],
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
            newlyLinkedInstanceIds: [id("claude_account_3")],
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
          newlyLinkedInstanceIds: [id("claude_account_4")],
          unlinkedInstanceIds: [],
        },
        {
          poolKey: personalPool,
          anchorInstanceId: id("claude_account_1"),
          linkedInstanceIds: [id("claude_account_2")],
          newlyLinkedInstanceIds: [id("claude_account_2")],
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
          newlyLinkedInstanceIds: [],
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
          newlyLinkedInstanceIds: [],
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
          newlyLinkedInstanceIds: [],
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
          newlyLinkedInstanceIds: [id("claude_account_1"), id("claude_account_2")],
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
          newlyLinkedInstanceIds: [id("claude_account_2")],
          unlinkedInstanceIds: [],
        },
      ]);
      expect((yield* readTree(homes.claude_account_2!)).projects).toEqual({
        type: "link",
        target: path.join(homes.claude_account_1!, "projects"),
      });
    }),
  );
});
