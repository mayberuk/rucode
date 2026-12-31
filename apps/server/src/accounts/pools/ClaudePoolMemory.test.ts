import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_KEEP,
  type AccountPoolBook,
  type PoolBookAccount,
  type PoolBookPool,
} from "@t3tools/contracts/accountPools";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import { verifyClaudeMemory } from "../../../scripts/verify-claude-memory-live.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as Memory from "./ClaudePoolMemory.ts";

const environmentId = EnvironmentId.make("here");
const stamp = { at: 0, by: environmentId };
const existence = { removed: false, stamp };
const provider = "claudeAgent";
const main = ProviderInstanceId.make(provider);
const other = ProviderInstanceId.make("claude_other");
const spare = ProviderInstanceId.make("claude_spare");
const personal = AccountPoolKey.make("one");
const work = AccountPoolKey.make("two");
const next = AccountPoolKey.make("three");
const pool = (id: AccountPoolKey, owner: string): PoolBookPool => ({
  id,
  provider,
  existence: { ...existence, replacedBy: null },
  settings: { owner, name: null, keep: DEFAULT_KEEP, switchAutomatically: true, stamp },
});
const account = (id: string, owner: string): PoolBookAccount => ({
  key: AccountKey.make(id),
  owner,
  provider,
  kind: "plan",
  existence,
  settings: { name: null, icon: "house", color: "#9a5bd8", stamp },
});
const company = account("z", "org:1");
const mine = account("b", "personal");
const first = account("a", "personal");
const member = (poolId: AccountPoolKey, { key: accountKey }: PoolBookAccount) => ({
  poolId,
  accountKey,
  existence: { ...existence, crossingAcceptedAt: null },
  settings: { backup: false, order: 0, keep: null, stamp },
});
const instance = (instanceId: ProviderInstanceId, { key: accountKey }: PoolBookAccount) => ({
  environmentId,
  instanceId,
  accountKey,
  poolId: null,
  sharesLoginOf: null,
  stamp,
});
const book: AccountPoolBook = {
  version: 1,
  machineDefaults: [],
  pools: [pool(personal, "personal"), pool(work, "org:1"), pool(next, "personal")],
  accounts: [company, mine, first],
  instances: [instance(main, company), instance(other, mine), instance(spare, first)],
  memberships: [member(personal, company), member(personal, mine), member(work, company)],
};
const moved = {
  ...book,
  memberships: [
    {
      ...member(personal, mine),
      existence: { ...existence, removed: true, crossingAcceptedAt: null },
    },
    member(next, mine),
    member(personal, first),
  ],
};
const variable = "CLAUDE_CODE_REMOTE_MEMORY_DIR";
const layer = ServerConfig.layerTest(".", { prefix: "pool-memory-" });
const setup = Effect.fn("test.setup")(function* (launchArgs = "") {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const { baseDir, stateDir, settingsPath } = config;
  const home = path.join(baseDir, ".claude");
  const second = path.join(baseDir, "second");
  const third = path.join(baseDir, "third");
  for (const dir of [home, second, third]) yield* fs.makeDirectory(dir);
  yield* fs.writeFileString(
    settingsPath,
    JSON.stringify({
      providerInstances: {
        [other]: { driver: provider, config: { homePath: second, launchArgs } },
        [spare]: {
          driver: provider,
          environment: [{ name: "CLAUDE_CONFIG_DIR", value: "~/third" }],
        },
      },
    }),
  );
  const executable = path.join(baseDir, "claude");
  yield* fs.writeFileString(executable, variable, { mode: 0o700 });
  const accounts = path.join(stateDir, "accounts");
  const record = path.join(accounts, "claude-memory.json");
  const copy = path.join(accounts, "claude-memory-copy.json");
  const marker = path.join(stateDir, "claude-memory-started");
  const input = {
    book,
    environmentId,
    poolId: personal,
    instanceId: main,
    cwd: "/repo.one",
    executable,
    settingsPath: null,
  };
  const launch = (root: string, project = "-repo-one") => ({
    projectMemoryDirectory: path.join(root, "projects", project, "memory"),
    agentMemoryRoot: root,
  });
  const open = (fileSystem = fs) =>
    Memory.ClaudePoolMemory.pipe(
      Effect.provide(Memory.layer),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
    );
  const prepare = (
    overrides: Partial<Parameters<Memory.ClaudePoolMemory["Service"]["prepare"]>[0]> = {},
  ) => open().pipe(Effect.flatMap((service) => service.prepare({ ...input, ...overrides })));
  return {
    fs,
    path,
    home,
    second,
    third,
    accounts,
    record,
    copy,
    marker,
    executable,
    input,
    launch,
    open,
    prepare,
  };
});

const fixture = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const { baseDir } = yield* ServerConfig.ServerConfig;
    return yield* effect.pipe(
      Effect.scoped,
      Effect.provideService(HostProcess.HomeDirectory, baseDir),
      Effect.provideService(HostProcess.Environment, {}),
    );
  }).pipe(Effect.provide(layer));

it.layer(NodeServices.layer)("Claude pool memory", (it) => {
  it.effect("reserves the default company login for its owner even when personal runs first", () =>
    Effect.gen(function* () {
      const { prepare, launch, home, second, fs, record, copy, marker, open, input } =
        yield* setup();
      const service = yield* open();
      for (const file of [record, copy, marker]) expect(yield* fs.exists(file)).toBe(false);
      expect(yield* service.prepare(input)).toEqual(launch(second));
      expect(yield* prepare({ poolId: work })).toBeNull();
      expect(yield* prepare({ poolId: work, instanceId: other })).toEqual(launch(home));
      expect(yield* prepare({ cwd: "/repo_two", book: moved })).toEqual(
        launch(second, "-repo-two"),
      );
      expect(yield* fs.readFileString(copy)).toBe(yield* fs.readFileString(record));
      expect(yield* fs.exists(marker)).toBe(true);
    }).pipe(fixture),
  );

  it.effect("resolves a sensitive config directory to its real folder", () =>
    Effect.gen(function* () {
      const { fs, third, input, open, launch } = yield* setup();
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      const directory = { name: "CLAUDE_CONFIG_DIR", sensitive: true };
      const settings = (value: { value: string; valueRedacted?: boolean }) => ({
        providerInstances: {
          [spare]: { driver: provider, environment: [{ ...directory, ...value }] },
        },
      });
      yield* fs.writeFileString(
        settingsPath,
        JSON.stringify(settings({ value: "", valueRedacted: true })),
      );
      const service = yield* open().pipe(
        Effect.provide(ServerSettings.layerTest(settings({ value: third }))),
      );

      expect(
        yield* service.prepare({
          ...input,
          poolId: next,
          book: { ...book, memberships: [member(next, first)] },
        }),
      ).toEqual(launch(third));
    }).pipe(fixture),
  );

  it.effect("still launches when a saved home shares projects with its pool", () =>
    Effect.gen(function* () {
      const { fs, path, second, third, prepare, launch } = yield* setup();
      expect(yield* prepare()).toEqual(launch(second));
      const shared = path.join(third, "projects");
      yield* fs.rename(path.join(second, "projects"), shared);
      yield* fs.symlink(shared, path.join(second, "projects"));
      const joined = { ...book, memberships: [...book.memberships, member(personal, first)] };
      expect(yield* prepare({ book: joined })).toEqual(launch(second));
    }).pipe(fixture),
  );

  it.effect("resolves an instance that only sets HOME under that HOME", () =>
    Effect.gen(function* () {
      const { fs, path, second, prepare, launch } = yield* setup();
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      yield* fs.writeFileString(
        settingsPath,
        JSON.stringify({
          providerInstances: {
            [other]: { driver: provider, environment: [{ name: "HOME", value: second }] },
          },
        }),
      );
      expect(yield* prepare()).toEqual(launch(path.join(second, ".claude")));
    }).pipe(fixture),
  );

  it.effect("considers members that arrived through a deleted pool's replacement", () =>
    Effect.gen(function* () {
      const { second, prepare, launch } = yield* setup();
      const deleted = AccountPoolKey.make("deleted");
      const replaced = {
        ...book,
        pools: [
          ...book.pools,
          {
            ...pool(deleted, "personal"),
            existence: { ...existence, removed: true, replacedBy: personal },
          },
        ],
        memberships: [member(deleted, mine)],
      };
      expect(yield* prepare({ book: replaced })).toEqual(launch(second));
    }).pipe(fixture),
  );

  it.effect("leaves no new memory folder behind a refused launch", () =>
    Effect.gen(function* () {
      const { fs, accounts, prepare } = yield* setup();
      const error = yield* Effect.flip(prepare({ poolId: next, executable: "absent" }));
      expect(error.reason).toBe("program");
      expect(yield* fs.readDirectory(accounts)).toEqual([]);
    }).pipe(fixture),
  );

  it.effect("shares project memory across subdirectories, worktrees and symlinks", () =>
    Effect.gen(function* () {
      const { fs, path, prepare } = yield* setup();
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const repository = path.join(baseDir, "repository");
      const subdirectory = path.join(repository, "packages", "app");
      const worktree = path.join(baseDir, "worktree");
      const admin = path.join(repository, ".git", "worktrees", "worktree");
      for (const dir of [subdirectory, worktree, admin]) {
        yield* fs.makeDirectory(dir, { recursive: true });
      }
      yield* fs.writeFileString(path.join(repository, ".git", "HEAD"), "ref: refs/heads/main\n");
      yield* fs.writeFileString(path.join(admin, "commondir"), "../..\n");
      yield* fs.writeFileString(path.join(worktree, ".git"), `gitdir: ${admin}\n`);

      const shared = yield* prepare({ cwd: repository });
      expect(shared).not.toBeNull();
      expect(yield* prepare({ cwd: worktree })).toEqual(shared);
      expect(yield* prepare({ cwd: subdirectory })).toEqual(shared);
      const alias = path.join(baseDir, "alias");
      yield* fs.symlink(repository, alias);
      expect(yield* prepare({ cwd: alias })).toEqual(shared);
    }).pipe(fixture),
  );

  it.effect.each([true, false])(
    "prefers the default, then smallest local active member (default eligible %s)",
    (eligible) =>
      Effect.gen(function* () {
        const { prepare, home, third, launch } = yield* setup();
        const local = {
          ...book,
          accounts: [mine, first, { ...company, owner: "personal" }],
          memberships: [...book.memberships, member(personal, first)],
          instances: [
            { ...instance(main, company), environmentId: EnvironmentId.make("elsewhere") },
            ...book.instances.filter((entry) => eligible || entry.instanceId !== main),
          ],
        };
        expect(yield* prepare({ book: local, instanceId: other })).toEqual(
          launch(eligible ? home : third),
        );
      }).pipe(fixture),
  );

  it.effect("keeps the history join when a company login later joins its own pool", () =>
    Effect.gen(function* () {
      const { fs, path, home, second, accounts, prepare, launch } = yield* setup();
      const before = { ...book, memberships: [member(personal, company), member(personal, mine)] };
      expect(yield* prepare({ book: before })).toEqual(launch(second));
      for (const dir of ["projects", "agent-memory"]) {
        yield* fs.symlink(path.join(second, dir), path.join(home, dir));
      }
      const result = yield* prepare({ poolId: work });
      expect(path.dirname(result!.agentMemoryRoot)).toBe(accounts);
      expect(result).toEqual(launch(result!.agentMemoryRoot));
      expect(yield* prepare()).toEqual(launch(second));
      for (const dir of ["projects", "agent-memory"]) {
        expect(yield* fs.readLink(path.join(home, dir))).toBe(path.join(second, dir));
      }
    }).pipe(fixture),
  );

  it.effect.each(["projects", "agent-memory", "projects/-repo-one/memory", "home"])(
    "a company login joined through %s cannot claim the personal folder",
    (entry) =>
      Effect.gen(function* () {
        const { fs, path, home, second, accounts, prepare, launch } = yield* setup();
        if (entry === "home") {
          yield* fs.remove(home);
          yield* fs.symlink(second, home);
          expect(yield* prepare()).toBeNull();
        } else {
          yield* fs.makeDirectory(path.join(second, entry), { recursive: true });
          yield* fs.makeDirectory(path.dirname(path.join(home, entry)), { recursive: true });
          yield* fs.symlink(path.join(second, entry), path.join(home, entry));
        }
        const result = yield* prepare({ poolId: work });
        const root = result!.agentMemoryRoot;
        expect(path.relative(accounts, root).split(path.sep)[0]).toMatch(/^claude-memory-/);
        expect(result).toEqual(launch(root));
        expect(yield* fs.realPath(root)).toBe(root);
        expect(
          yield* fs.stat(path.join(root, "agent-memory")).pipe(Effect.map((s) => s.type)),
        ).toBe("Directory");
        expect(yield* prepare({ instanceId: other })).toBeNull();
        expect(yield* prepare({ poolId: work, cwd: "/two" })).toEqual(launch(root, "-two"));
      }).pipe(fixture),
  );

  it.effect.each([
    "intact",
    "bad record",
    "missing record",
    "bad copy",
    "missing copy",
    "stale copy",
  ])("keeps the old pool's home after a move and repairs the marker and files with %s", (damage) =>
    Effect.gen(function* () {
      const { fs, path, record, copy, marker, second, accounts, prepare, launch } = yield* setup();
      expect(yield* prepare({ instanceId: other })).toBeNull();
      const saved = yield* fs.readFileString(record);
      if (damage === "stale copy") {
        yield* prepare({ poolId: work });
        yield* fs.writeFileString(copy, saved);
      }
      const expected = yield* fs.readFileString(record);
      yield* fs.remove(marker);
      if (damage === "bad record") yield* fs.writeFileString(record, "{");
      if (damage === "bad copy") yield* fs.writeFileString(copy, "{}");
      if (damage === "missing record") yield* fs.remove(record);
      if (damage === "missing copy") yield* fs.remove(copy);
      expect(yield* prepare({ book: moved, instanceId: spare })).toEqual(launch(second));
      expect(yield* fs.readFileString(record)).toBe(expected);
      expect(yield* fs.readFileString(copy)).toBe(expected);
      expect(yield* fs.exists(marker)).toBe(true);
      const result = yield* prepare({ book: moved, poolId: next, instanceId: other });
      expect(path.dirname(result!.agentMemoryRoot)).toBe(accounts);
      expect(result).toEqual(launch(result!.agentMemoryRoot));
      expect(yield* prepare({ book: moved, instanceId: spare })).toEqual(launch(second));
      expect(yield* prepare({ book: moved, poolId: next, instanceId: other })).toEqual(result);
    }).pipe(fixture),
  );

  it.effect.each([
    { primary: "{", backup: "{}" },
    { primary: null, backup: "bad" },
    { primary: "bad", backup: null },
    { primary: null, backup: null },
  ])(
    "refuses all pools after a move with record $primary and copy $backup",
    ({ primary, backup }) =>
      Effect.gen(function* () {
        const { fs, prepare, record, copy, marker, accounts } = yield* setup();
        yield* prepare({ instanceId: other });
        const set = (file: string, content: string | null) =>
          content === null ? fs.remove(file) : fs.writeFileString(file, content);
        yield* set(record, primary);
        yield* set(copy, backup);
        const before = yield* fs.readDirectory(accounts);
        for (const poolId of [personal, next, work]) {
          const error = yield* Effect.flip(prepare({ book: moved, poolId, instanceId: other }));
          expect(error).toBeInstanceOf(Memory.PoolMemoryUnavailable);
          expect(error.reason).toBe("record");
          for (const name of [
            "claude-memory.json",
            "claude-memory-copy.json",
            "claude-memory-started",
          ])
            expect(error.message).toContain(name);
        }
        expect(yield* fs.readDirectory(accounts)).toEqual(before);
        expect(yield* fs.exists(marker)).toBe(true);
        for (const [file, expected] of [
          [record, primary],
          [copy, backup],
        ] as const) {
          expect((yield* fs.exists(file)) ? yield* fs.readFileString(file) : null).toBe(expected);
        }
      }).pipe(fixture),
  );

  it.effect.each(["copy", "record", "marker"])(
    "refuses to launch when saving the %s fails",
    (stage) =>
      Effect.gen(function* () {
        const { fs, record, copy, marker, open, input } = yield* setup();
        const writes: string[] = [];
        const service = yield* open(
          FileSystem.FileSystem.of({
            ...fs,
            rename: (from, to) => {
              expect(to).toBe([copy, record, marker][writes.length]);
              writes.push(to);
              return to === { copy, record, marker }[stage]
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "rename",
                    }),
                  )
                : fs.rename(from, to);
            },
          }),
        );
        expect((yield* Effect.flip(service.prepare(input))).reason).toBe("record");
        expect(writes).toEqual(
          stage === "copy" ? [copy] : stage === "record" ? [copy, record] : [copy, record, marker],
        );
      }).pipe(fixture),
  );

  it.effect("does not repair an ownership file through a link into someone else's data", () =>
    Effect.gen(function* () {
      const { fs, path, second, prepare, copy } = yield* setup();
      yield* prepare();
      const file = path.join(second, "notes");
      yield* fs.writeFileString(file, "keep");
      yield* fs.remove(copy);
      yield* fs.symlink(file, copy);
      expect((yield* Effect.flip(prepare())).reason).toBe("record");
      expect(yield* fs.readFileString(file)).toBe("keep");
    }).pipe(fixture),
  );

  it.effect("serializes concurrent first launches for two pools with one home", () =>
    Effect.gen(function* () {
      const { open, input, prepare, launch, second, path, accounts } = yield* setup();
      const service = yield* open();
      const shared = { ...book, memberships: [...book.memberships, member(next, mine)] };
      const results = yield* Effect.forEach(
        [personal, next],
        (poolId) => service.prepare({ ...input, poolId, book: shared }),
        { concurrency: 2 },
      );
      expect(results.filter((result) => result?.agentMemoryRoot === second)).toEqual([
        launch(second),
      ]);
      expect(
        results.filter((result) => path.dirname(result!.agentMemoryRoot) === accounts),
      ).toHaveLength(1);
      expect([
        yield* prepare({ poolId: personal, book: shared }),
        yield* prepare({ poolId: next, book: shared }),
      ]).toEqual(results);
    }).pipe(fixture),
  );

  it.effect.each([
    { file: "settings.json", settings: { autoMemoryDirectory: "/foreign" } },
    { file: "settings.local.json", settings: { env: { [variable]: "/foreign" } } },
    { file: "custom.json", settings: { env: { [variable]: "/foreign" } } },
  ])("overrides another home's memory setting in $file", ({ file, settings }) =>
    Effect.gen(function* () {
      const { fs, path, home, second, prepare, launch } = yield* setup();
      const source = path.join(home, file);
      yield* fs.writeFileString(source, JSON.stringify(settings));
      const settingsPath = file === "custom.json" ? source : null;
      if (!settingsPath) yield* fs.symlink(source, path.join(second, file));
      expect(yield* prepare({ instanceId: other, settingsPath })).toEqual(launch(second));
      expect(yield* fs.readFileString(source)).toBe(JSON.stringify(settings));
      yield* fs.writeFileString(
        source,
        JSON.stringify({
          autoMemoryDirectory: launch(second).projectMemoryDirectory,
          env: { [variable]: second },
        }),
      );
      expect(yield* prepare({ instanceId: other, settingsPath, executable: "absent" })).toBeNull();
    }).pipe(fixture),
  );

  it.effect("checks --settings from the running instance when no custom path is passed", () =>
    Effect.gen(function* () {
      const { fs, path, home, second, prepare, launch } = yield* setup(
        "--settings ~/.claude/shared.json",
      );
      expect((yield* Effect.flip(prepare({ instanceId: other }))).reason).toBe("settingsFile");
      yield* fs.writeFileString(path.join(home, "shared.json"), '{"autoMemoryDirectory":"/other"}');
      expect(yield* prepare({ instanceId: other })).toEqual(launch(second));
    }).pipe(fixture),
  );

  it.effect.each([null, "{"])(
    "rejects missing or invalid custom settings (%s) even on a redirect",
    (contents) =>
      Effect.gen(function* () {
        const { fs, path, home, prepare } = yield* setup();
        const settingsPath = path.join(home, "custom.json");
        if (contents !== null) yield* fs.writeFileString(settingsPath, contents);
        expect((yield* Effect.flip(prepare({ settingsPath }))).reason).toBe("settingsFile");
      }).pipe(fixture),
  );

  it.effect("refuses an invalid memory path in inline settings", () =>
    Effect.gen(function* () {
      const { prepare } = yield* setup(`--settings '{"autoMemoryDirectory":42}'`);
      expect((yield* Effect.flip(prepare({ instanceId: other }))).reason).toBe("settingsFile");
    }).pipe(fixture),
  );

  it.effect.each(["project creation", "project write", "subagent write", "redirected home"])(
    "never replaces a saved folder after failed %s",
    (failure) =>
      Effect.gen(function* () {
        const { fs, path, second, third, record, prepare } = yield* setup();
        const saved = (yield* prepare())!;
        const before = yield* fs.readFileString(record);
        let cwd = "/repo.one";
        if (failure === "project creation") {
          cwd = "/blocked";
          yield* fs.writeFileString(path.join(second, "projects", "-blocked"), "file");
        } else if (failure === "redirected home") {
          yield* fs.rename(second, second + "-moved");
          yield* fs.symlink(third, second);
        } else {
          const folder =
            failure === "project write"
              ? saved.projectMemoryDirectory
              : path.join(second, "agent-memory");
          yield* fs.chmod(folder, 0o500);
          yield* Effect.addFinalizer(() => fs.chmod(folder, 0o700).pipe(Effect.orDie));
        }
        expect((yield* Effect.flip(prepare({ instanceId: other, cwd }))).reason).toBe("folder");
        expect(yield* fs.readFileString(record)).toBe(before);
      }).pipe(fixture),
  );

  it.effect("checks installed program changes and caches both answers only for that version", () =>
    Effect.gen(function* () {
      const { fs, executable, open, input, launch, second } = yield* setup();
      const scans: string[] = [];
      const service = yield* open(
        FileSystem.FileSystem.of({
          ...fs,
          stream: (file, options) => {
            expect([executable, executable + "-other"]).toContain(file);
            scans.push(file);
            return fs.stream(file, { ...options, chunkSize: 8 });
          },
        }),
      );
      const unsupported = "x".repeat(variable.length);
      yield* fs.writeFileString(executable, unsupported);
      expect(yield* service.prepare({ ...input, instanceId: other })).toBeNull();
      expect(scans).toEqual([]);
      for (let n = 0; n < 2; n++)
        expect((yield* Effect.flip(service.prepare(input))).reason).toBe("program");
      expect(scans).toEqual([executable]);
      yield* fs.writeFileString(executable, variable);
      yield* fs.utimes(executable, 1, 1);
      for (let n = 0; n < 2; n++) expect(yield* service.prepare(input)).toEqual(launch(second));
      const { baseDir } = yield* ServerConfig.ServerConfig;
      expect(
        yield* service.prepare({ ...input, executable: executable.replace(baseDir, "~") }),
      ).toEqual(launch(second));
      expect(scans).toEqual([executable, executable]);
      yield* fs.writeFileString(executable + "-other", unsupported, { mode: 0o700 });
      yield* fs.utimes(executable + "-other", 1, 1);
      expect(
        (yield* Effect.flip(service.prepare({ ...input, executable: executable + "-other" })))
          .reason,
      ).toBe("program");
      yield* fs.writeFileString(executable, "unsupported");
      yield* fs.utimes(executable, 1, 1);
      expect((yield* Effect.flip(service.prepare(input))).reason).toBe("program");
      expect(scans).toEqual([executable, executable, executable + "-other", executable]);
      yield* fs.remove(executable);
      expect((yield* Effect.flip(service.prepare(input))).reason).toBe("program");
    }).pipe(fixture),
  );

  it.effect.each([
    { failure: "project", wrongContent: false },
    { failure: "subagent", wrongContent: false },
    { failure: "subagent", wrongContent: true },
    { failure: null, wrongContent: false },
  ])(
    "checks live destinations with failure $failure and wrong content $wrongContent",
    ({ failure, wrongContent }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const calls: string[] = [];
        const probe = verifyClaudeMemory("test-claude", ({ prompt, options }) =>
          Effect.gen(function* () {
            const kind = calls.length === 0 ? "project" : "subagent";
            calls.push(kind);
            expect(options.pathToClaudeCodeExecutable).toBe("test-claude");
            expect(options.model).toBe("haiku");
            expect(options.systemPrompt).toEqual({ type: "preset", preset: "claude_code" });
            expect(options.tools).toEqual(kind === "project" ? ["Write"] : ["Agent", "Write"]);
            const root = path.dirname(options.cwd!);
            expect(options.cwd).toBe(path.join(root, "workspace"));
            expect(options.env?.HOME).toBe(root);
            expect(options.env?.CLAUDE_CONFIG_DIR).toBe(path.join(root, "home"));
            expect(options.settings).toEqual({
              autoMemoryEnabled: true,
              autoMemoryDirectory: path.join(root, "project"),
            });
            expect(options.env?.[variable]).toBe(path.join(root, "agents"));
            if (kind === "subagent")
              expect(options.agents?.archivist).toMatchObject({
                memory: "user",
                model: "haiku",
                tools: ["Write"],
              });
            expect(prompt).toContain("pool-" + kind + "-probe");
            expect(prompt).not.toContain(root);
            const target =
              kind === failure && !wrongContent
                ? path.join(root, "wrong")
                : kind === "project"
                  ? path.join(root, "project")
                  : path.join(root, "agents", "agent-memory", "archivist");
            yield* fs.makeDirectory(target, { recursive: true });
            yield* fs.writeFileString(
              path.join(target, "MEMORY.md"),
              kind === failure && wrongContent ? "unrelated" : "pool-" + kind + "-probe",
            );
          }).pipe(Effect.orDie),
        );
        if (failure === null) yield* probe;
        else
          expect(yield* Effect.flip(probe)).toMatchObject({
            _tag: "MemoryProbeError",
            probe: failure,
          });
        expect(calls).toEqual(failure === "project" ? ["project"] : ["project", "subagent"]);
      }).pipe(Effect.provideService(HostProcess.Environment, {})),
  );
});
