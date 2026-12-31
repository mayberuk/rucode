// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's file info omits ctime and rounds mtime to milliseconds.
import * as NodeFSP from "node:fs/promises";
import type { AccountPoolBook } from "@t3tools/contracts/accountPools";
import { AccountPoolKey } from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceConfigMap,
  type ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import {
  runtimePolicyEnvironment,
  type ProviderAdapterRuntimePolicy,
} from "@t3tools/provider-core/server/ProviderAdapter";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { poolResolver } from "@t3tools/shared/accountPoolBook";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isSameOrInsideProjectPath } from "@t3tools/shared/path";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { readClaudeLaunchArgSettings } from "../../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { parseGitfileTarget } from "../../project/worktreeContainer.ts";
import { resolveClaudeSdkExecutablePath } from "../../provider/Drivers/ClaudeExecutable.ts";
import { resolveClaudeHomePath } from "../../provider/Drivers/ClaudeHome.ts";
import { claudeManagedSettingsPaths } from "../../provider/Drivers/ClaudeSkills.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { removeEmptyDirectory } from "../../vcs/removeEmptyDirectory.ts";

export interface PoolMemoryLaunch {
  readonly projectMemoryDirectory: string;
  readonly agentMemoryRoot: string;
}

interface PrepareInput {
  readonly book: AccountPoolBook;
  readonly environmentId: EnvironmentId;
  readonly poolId: AccountPoolKey;
  readonly instanceId: ProviderInstanceId;
  readonly cwd: string;
  readonly settingsPath?: string | null | undefined;
  readonly executable: string;
  readonly launchSettings?: ClaudeSettings;
  readonly remoteMemoryDirectory?: string | undefined;
}

const messages = {
  pool: "The thread's Claude memory pool is unavailable.",
  folder: "The Claude memory folder cannot be created or written.",
  record:
    "Cannot establish Claude memory ownership. Check claude-memory.json, claude-memory-copy.json and claude-memory-started.",
  settingsFile: "Cannot read the Claude settings file.",
  program:
    "The installed Claude program cannot confirm support for a separate subagent memory folder.",
};

export class PoolMemoryUnavailable extends Schema.TaggedError<PoolMemoryUnavailable>()(
  "PoolMemoryUnavailable",
  {
    reason: Schema.Literals(["pool", "folder", "record", "settingsFile", "program"]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message() {
    return messages[this.reason];
  }
}

export class ClaudePoolMemory extends Context.Service<
  ClaudePoolMemory,
  {
    readonly prepare: (
      input: PrepareInput,
    ) => Effect.Effect<PoolMemoryLaunch | null, PoolMemoryUnavailable>;
  }
>()("t3/accounts/pools/ClaudePoolMemory") {}

// Session management starts below the registry. The transcript overlay publishes its live book here.
export class SessionPools extends Context.Reference<{
  current: {
    readonly environmentId: EnvironmentId;
    readonly book: Effect.Effect<AccountPoolBook>;
    readonly memory: ClaudePoolMemory["Service"];
  } | null;
}>("t3/accounts/pools/ClaudePoolMemory/SessionPools", {
  defaultValue: () => ({ current: null }),
}) {}

const poolChangedSince = (opened: AccountPoolKey | undefined) =>
  Effect.fn("ClaudePoolMemory.poolChanged")(function* (poolId: AccountPoolKey | undefined) {
    if (opened === undefined || poolId === undefined) return opened !== poolId;
    const pools = (yield* SessionPools).current;
    return !pools || poolResolver(yield* pools.book)(poolId)?.id !== opened;
  });

export const prepareSession = Effect.fn("ClaudePoolMemory.prepareSession")(function* ({
  instanceId,
  poolId,
  runtimePolicy,
  settings,
  remoteMemoryDirectory,
}: {
  readonly instanceId: ProviderInstanceId;
  readonly poolId: AccountPoolKey | undefined;
  readonly runtimePolicy: ProviderAdapterRuntimePolicy;
  readonly settings: ClaudeSettings;
  readonly remoteMemoryDirectory?: string | undefined;
}) {
  const pools = (yield* SessionPools).current;
  if (!pools) {
    if (poolId !== undefined) return yield* new PoolMemoryUnavailable({ reason: "record" });
    return { session: {}, poolChanged: poolChangedSince(undefined) };
  }
  const { environmentId, memory } = pools;
  const book = yield* pools.book;
  const binding = (id: ProviderInstanceId) =>
    book.instances.find((row) => row.environmentId === environmentId && row.instanceId === id);
  const instance = binding(instanceId);
  const accountKey = instance?.sharesLoginOf
    ? binding(instance.sharesLoginOf)?.accountKey
    : instance?.accountKey;
  const resolved = poolId === undefined ? undefined : poolResolver(book)(poolId)?.id;
  if (poolId !== undefined && resolved === undefined)
    return yield* new PoolMemoryUnavailable({ reason: "pool" });
  const poolMemory =
    resolved === undefined
      ? null
      : yield* memory.prepare({
          book,
          environmentId,
          poolId: resolved,
          instanceId,
          cwd: runtimePolicy.cwd ?? (yield* HostProcess.WorkingDirectory),
          executable: settings.binaryPath,
          launchSettings: settings,
          remoteMemoryDirectory:
            runtimePolicyEnvironment(runtimePolicy)[remoteMemory] ?? remoteMemoryDirectory,
        });
  return {
    session: { ...(accountKey && { accountKey }), ...(poolMemory && { poolMemory }) },
    poolChanged: poolChangedSince(resolved),
  };
});

const driver = ProviderDriverKind.make("claudeAgent");
const defaultId = defaultInstanceIdForDriver(driver);
const remoteMemory = "CLAUDE_CODE_REMOTE_MEMORY_DIR";
const projectVariable = "CLAUDE_CODE_PROJECT_DIR_NAME";
const memoryVariables = new Set(["HOME", "CLAUDE_CONFIG_DIR", remoteMemory, projectVariable]);
const overlayDirectories = ["projects", "agent-memory"];
const decodeInstances = Schema.decodeEffect(
  fromLenientJson(
    Schema.Struct({
      providerInstances: Schema.optionalKey(ProviderInstanceConfigMap),
    }),
  ),
);
const decodeConfig = Schema.decodeUnknownEffect(ClaudeSettings);
const memorySettings = Schema.Struct({
  autoMemoryDirectory: Schema.optionalKey(Schema.String),
  env: Schema.optionalKey(Schema.Struct({ [remoteMemory]: Schema.optionalKey(Schema.String) })),
});
const decodeLaunchSettings = Schema.decodeUnknownEffect(memorySettings);
const decodeSettings = Schema.decodeEffect(fromLenientJson(memorySettings));
const ownership = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    owners: Schema.Record(Schema.String, AccountPoolKey),
  }),
);
const decodeOwners = Schema.decodeOption(ownership);
const encodeOwners = Schema.encodeEffect(ownership);

// Claude Code's “Name the project directory yourself” rules exclude Windows device names on every OS.
function configuredProjectName(config: ClaudeSettings, env: NodeJS.ProcessEnv) {
  const name = env[projectVariable];
  if (!name || !(config.homePath.trim() || env.CLAUDE_CONFIG_DIR)) return undefined;
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name))
    return undefined;
  return name;
}

// Claude's SDK caps the sanitized project name at 200 characters and appends a base-36 hash.
function projectName(cwd: string) {
  const name = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  if (name.length <= 200) return name;
  let hash = 0;
  for (let index = 0; index < cwd.length; index++) hash = (31 * hash + cwd.charCodeAt(index)) | 0;
  return name.slice(0, 200) + "-" + Math.abs(hash).toString(36);
}

function candidates({ book, environmentId, poolId }: PrepareInput) {
  const resolve = poolResolver(book);
  const pool = resolve(poolId);
  if (pool?.provider !== driver || pool.id !== poolId) return [];
  const members = new Set(
    book.memberships
      .filter((m) => !m.existence.removed && resolve(m.poolId) === pool)
      .map((m) => m.accountKey),
  );
  const keys = new Set(
    book.accounts
      .filter(
        (a) =>
          a.provider === driver &&
          a.kind === "plan" &&
          !a.existence.removed &&
          a.owner === pool.settings.owner &&
          members.has(a.key),
      )
      .map((a) => a.key),
  );
  return book.instances
    .filter(
      (i) =>
        i.environmentId === environmentId &&
        i.sharesLoginOf === null &&
        i.accountKey !== null &&
        keys.has(i.accountKey),
    )
    .toSorted((a, b) => {
      if (a.instanceId === defaultId) return -1;
      if (b.instanceId === defaultId) return 1;
      if (a.accountKey === b.accountKey) return a.instanceId < b.instanceId ? -1 : 1;
      return a.accountKey! < b.accountKey! ? -1 : 1;
    });
}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir, settingsPath } = yield* ServerConfig.ServerConfig;
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const accounts = path.join(stateDir, "accounts");
  const record = path.join(accounts, "claude-memory.json");
  const copy = path.join(accounts, "claude-memory-copy.json");
  const marker = path.join(stateDir, "claude-memory-started");
  const lock = yield* Semaphore.make(1);
  const programs = new Map<string, boolean>();

  const getInstances = Effect.fn("ClaudePoolMemory.getInstances")(
    function* () {
      if (Option.isSome(serverSettings))
        return (yield* serverSettings.value.getSettings).providerInstances;
      const settings = yield* fs.readFileString(settingsPath).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed("{}"),
        ),
        Effect.flatMap(decodeInstances),
      );
      return settings.providerInstances ?? {};
    },
    Effect.mapError((cause) => new PoolMemoryUnavailable({ reason: "settingsFile", cause })),
  );

  const checkProgram = Effect.fn("ClaudePoolMemory.checkProgram")(function* (
    executable: string,
    environment: NodeJS.ProcessEnv,
  ) {
    const env = yield* withVendorCliInstallPath(environment);
    const programError = (cause: unknown) =>
      new PoolMemoryUnavailable({ reason: "program", cause });
    const command = yield* resolveClaudeSdkExecutablePath(
      expandHomePath(executable, yield* HostProcess.HomeDirectory),
      env,
    );
    const resolve = yield* SpawnExecutableResolution;
    const platform = yield* HostProcess.Platform;
    const resolved = path.isAbsolute(command)
      ? command
      : yield* Effect.tryPromise({
          try: async () => resolve(command, platform, env),
          catch: programError,
        });
    if (!resolved) return false;
    const file = yield* fs.realPath(resolved).pipe(Effect.mapError(programError));
    const info = yield* Effect.tryPromise({
      try: () => NodeFSP.stat(file, { bigint: true }),
      catch: programError,
    });
    if (!info.isFile()) return false;
    const key = [file, info.size, info.ctimeNs, info.mtimeNs].join("\0");
    const cached = programs.get(key);
    if (cached !== undefined) return cached;
    let tail = Buffer.alloc(0);
    const found = yield* fs.stream(file, { chunkSize: 1024 * 1024 }).pipe(
      Stream.filter((bytes) => {
        const chunk = Buffer.concat([tail, bytes]);
        tail = chunk.subarray(1 - remoteMemory.length);
        return chunk.includes(remoteMemory);
      }),
      Stream.runHead,
      Effect.map(Option.isSome),
      Effect.mapError(programError),
    );
    programs.set(key, found);
    return found;
  });

  const entry = (file: string) =>
    fs.lstat(file).pipe(
      Effect.map((info) => info.type),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );

  const read = Effect.fn("ClaudePoolMemory.read")(
    function* (file: string) {
      const type = yield* entry(file);
      if (type === null) return null;
      if (type !== "File") return undefined;
      const text = yield* fs.readFileString(file);
      const decoded = Option.getOrUndefined(decodeOwners(text));
      if (!decoded) return undefined;
      const pairs = Object.entries(decoded.owners);
      if (
        pairs.length === 0 ||
        pairs.some(
          ([root, id]) =>
            !path.isAbsolute(root) || path.resolve(root) !== root || root.includes("\0") || !id,
        ) ||
        new Set(Object.values(decoded.owners)).size !== pairs.length
      )
        return undefined;
      return { owners: decoded.owners, text };
    },
    Effect.orElseSucceed(() => undefined),
  );

  const write = Effect.fn("ClaudePoolMemory.write")(function* (filePath: string, contents: string) {
    // The atomic writer follows links. A repair must never replace the target of one.
    const type = yield* entry(filePath).pipe(
      Effect.mapError((cause) => new PoolMemoryUnavailable({ reason: "record", cause })),
    );
    if (type !== null && type !== "File")
      return yield* new PoolMemoryUnavailable({ reason: "record" });
    yield* writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError((cause) => new PoolMemoryUnavailable({ reason: "record", cause })),
    );
  });

  const load = Effect.fn("ClaudePoolMemory.load")(function* () {
    const primary = yield* read(record);
    const backup = yield* read(copy);
    const started = yield* entry(marker).pipe(
      Effect.mapError((cause) => new PoolMemoryUnavailable({ reason: "record", cause })),
    );
    const saved = primary ?? backup;
    if (!saved) {
      if (primary === null && backup === null && started === null) return {};
      return yield* new PoolMemoryUnavailable({ reason: "record" });
    }
    if (backup?.text !== saved.text) yield* write(copy, saved.text);
    if (!primary) yield* write(record, saved.text);
    if (started !== "File") yield* write(marker, "1\n");
    return saved.owners;
  });

  const instanceHome = Effect.fn("ClaudePoolMemory.instanceHome")(function* (
    instances: ProviderInstanceConfigMap,
    id: ProviderInstanceId,
  ) {
    const instance = instances[id];
    if (instance === undefined ? id !== defaultId : instance.driver !== driver) return null;
    if (
      instance?.environment?.some(
        ({ name, value, valueRedacted }) =>
          memoryVariables.has(name.toUpperCase()) &&
          (typeof value !== "string" || (valueRedacted && !value.trim())),
      )
    )
      return yield* new PoolMemoryUnavailable({ reason: "settingsFile" });
    const config = yield* decodeConfig(instance?.config ?? {}).pipe(
      Effect.mapError((cause) => new PoolMemoryUnavailable({ reason: "settingsFile", cause })),
    );
    const env = yield* mergeProviderInstanceEnvironment(
      instance?.environment,
      yield* HostProcess.Environment,
    );
    const home =
      env.HOME && !config.homePath.trim() && !env.CLAUDE_CONFIG_DIR?.trim()
        ? path.resolve(env.HOME, ".claude")
        : yield* resolveClaudeHomePath(config, env).pipe(Effect.provideService(Path.Path, path));
    return { home, env, config, project: configuredProjectName(config, env) };
  });

  const projectPath = (dir: string) =>
    fs.realPath(dir).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(path.resolve(dir)),
      ),
      Effect.mapError((cause) => new PoolMemoryUnavailable({ reason: "folder", cause })),
    );

  const projectRoot = Effect.fn("ClaudePoolMemory.projectRoot")(function* (cwd: string) {
    const start = yield* projectPath(cwd);
    for (let dir = start; ; dir = path.dirname(dir)) {
      const git = path.join(dir, ".git");
      const type = yield* entry(git).pipe(Effect.orElseSucceed(() => null));
      if (
        type === "Directory" &&
        (yield* fs.exists(path.join(git, "HEAD")).pipe(Effect.orElseSucceed(() => false)))
      )
        return dir;
      if (type === "File") {
        const target = yield* fs.readFileString(git).pipe(
          Effect.map(parseGitfileTarget),
          Effect.orElseSucceed(() => undefined),
        );
        if (!target) return dir;
        const admin = yield* projectPath(path.resolve(dir, target));
        const common = yield* fs.readFileString(path.join(admin, "commondir")).pipe(
          Effect.map((value) => path.resolve(admin, value.trim())),
          Effect.orElseSucceed(() => undefined),
        );
        if (!common) return dir;
        const gitDir = yield* projectPath(common);
        return path.basename(gitDir) === ".git" ? path.dirname(gitDir) : dir;
      }
      if (path.dirname(dir) === dir) return start;
    }
  });

  const removeOnFailure = (dir: string, exit: Exit.Exit<unknown, unknown>) =>
    Exit.isFailure(exit) ? removeEmptyDirectory(dir).pipe(Effect.ignore) : Effect.void;

  const layout = (root: string, name: string, temporary = false) => {
    const project = path.join("projects", name);
    const memory = path.join(project, "memory");
    return { root, memory, temporary, directories: ["projects", project, memory, "agent-memory"] };
  };

  const usedByAnotherPool = Effect.fn("ClaudePoolMemory.usedByAnotherPool")(function* (
    target: string,
    owners: Readonly<Record<string, AccountPoolKey>>,
    poolId: AccountPoolKey,
  ) {
    for (const [root, owner] of Object.entries(owners)) {
      if (owner === poolId) continue;
      if (isSameOrInsideProjectPath(root, target)) return true;
      for (const name of overlayDirectories) {
        const dir = path.join(root, name);
        if ((yield* entry(dir)) !== "SymbolicLink") continue;
        const linked = yield* projectPath(dir);
        if (isSameOrInsideProjectPath(linked, target) || isSameOrInsideProjectPath(target, linked))
          return true;
      }
    }
    return false;
  });

  const checkOverlay = Effect.fn("ClaudePoolMemory.checkOverlay")(function* (
    dir: string,
    input: PrepareInput,
    instances: ProviderInstanceConfigMap,
    owners: Readonly<Record<string, AccountPoolKey>>,
  ) {
    const target = yield* fs.realPath(dir);
    if (
      (yield* fs.stat(target)).type !== "Directory" ||
      (yield* usedByAnotherPool(target, owners, input.poolId))
    )
      return yield* new PoolMemoryUnavailable({ reason: "folder" });

    // A different login's pool may not have launched and recorded its home yet.
    const members = new Set(candidates(input).map((member) => member.instanceId));
    for (const { environmentId, instanceId, sharesLoginOf } of input.book.instances) {
      if (environmentId !== input.environmentId || members.has(sharesLoginOf ?? instanceId))
        continue;
      const instance = yield* instanceHome(instances, instanceId);
      if (instance && isSameOrInsideProjectPath(yield* projectPath(instance.home), target))
        return yield* new PoolMemoryUnavailable({ reason: "folder" });
    }
  });

  const choose = Effect.fn("ClaudePoolMemory.choose")(function* (
    input: PrepareInput,
    instances: ProviderInstanceConfigMap,
    owners: Readonly<Record<string, AccountPoolKey>>,
    saved: string | undefined,
    defaultName: string,
  ) {
    if (saved) {
      yield* fs.makeDirectory(saved, { recursive: true, mode: 0o700 });
      if ((yield* fs.realPath(saved)) !== saved)
        return yield* new PoolMemoryUnavailable({ reason: "folder" });

      // The login that names the saved home's project may have moved to another pool.
      const inherited = (yield* HostProcess.Environment)[projectVariable];
      for (const { environmentId, instanceId } of input.book.instances) {
        if (environmentId !== input.environmentId) continue;
        const env = instances[instanceId]?.environment;
        if (!inherited && !env?.some((v) => v.name.toUpperCase() === projectVariable)) continue;
        const instance = yield* instanceHome(instances, instanceId);
        if (!instance?.project) continue;
        const home = yield* fs.realPath(instance.home).pipe(Effect.option);
        if (Option.contains(home, saved)) return layout(saved, instance.project);
      }
      return layout(saved, defaultName);
    }
    for (const { instanceId } of candidates(input)) {
      const instance = yield* instanceHome(instances, instanceId);
      if (!instance) continue;
      yield* fs.makeDirectory(instance.home, { recursive: true, mode: 0o700 });
      const root = yield* fs.realPath(instance.home);
      if (yield* usedByAnotherPool(root, owners, input.poolId)) continue;
      const candidate = layout(root, instance.project ?? defaultName);
      let linked = false;
      for (const relative of candidate.directories) {
        const type = yield* entry(path.join(root, relative));
        if (type === "SymbolicLink") {
          linked = true;
          break;
        }
      }
      if (!linked) return candidate;
    }
    yield* fs.makeDirectory(accounts, { recursive: true, mode: 0o700 });
    const root = yield* Effect.acquireRelease(
      fs.makeTempDirectory({ directory: accounts, prefix: "claude-memory-" }),
      removeOnFailure,
    );
    return layout(yield* fs.realPath(root), defaultName, true);
  });

  const folder = Effect.fn("ClaudePoolMemory.folder")(
    function* (
      input: PrepareInput,
      instances: ProviderInstanceConfigMap,
      owners: Readonly<Record<string, AccountPoolKey>>,
      name: string,
    ) {
      const saved = Object.keys(owners).find((root) => owners[root] === input.poolId);
      const { root, memory, temporary, directories } = yield* choose(
        input,
        instances,
        owners,
        saved,
        name,
      );
      for (const relative of directories) {
        const dir = path.join(root, relative);
        const type = yield* entry(dir);
        if (type === null) {
          const create = fs.makeDirectory(dir, { mode: 0o700 });
          if (temporary) yield* Effect.acquireRelease(create.pipe(Effect.as(dir)), removeOnFailure);
          else yield* create;
        } else if (saved && type === "SymbolicLink" && overlayDirectories.includes(relative)) {
          yield* checkOverlay(dir, input, instances, owners);
        } else if (type !== "Directory")
          return yield* new PoolMemoryUnavailable({ reason: "folder" });
        if (type === "SymbolicLink" || relative === memory || relative === "agent-memory")
          yield* fs.access(dir, { writable: true });
      }
      return { projectMemoryDirectory: path.join(root, memory), agentMemoryRoot: root };
    },
    Effect.mapError((cause) =>
      cause._tag === "PoolMemoryUnavailable"
        ? cause
        : new PoolMemoryUnavailable({ reason: "folder", cause }),
    ),
  );

  const needsOverride = Effect.fn("ClaudePoolMemory.needsOverride")(
    function* (
      input: PrepareInput,
      launch: PoolMemoryLaunch,
      running: Effect.Success<ReturnType<typeof instanceHome>>,
      repository: string,
    ) {
      const { cwd } = input;
      const user = yield* HostProcess.HomeDirectory;
      const redirectsAgents = (value: string | undefined) =>
        !!value && path.resolve(cwd, value) !== launch.agentMemoryRoot;
      const redirects = (settings: typeof memorySettings.Type) =>
        (!!settings.autoMemoryDirectory &&
          path.resolve(cwd, expandHomePath(settings.autoMemoryDirectory, user)) !==
            launch.projectMemoryDirectory) ||
        redirectsAgents(settings.env?.[remoteMemory]);
      const launchSettings = input.launchSettings ?? running?.config;
      if (input.settingsPath) {
        const file = path.resolve(cwd, expandHomePath(input.settingsPath, user));
        if (redirects(yield* fs.readFileString(file).pipe(Effect.flatMap(decodeSettings))))
          return true;
      } else if (launchSettings?.launchArgs) {
        const settings = yield* readClaudeLaunchArgSettings({
          settings: launchSettings,
          fileSystem: fs,
          path,
          cwd,
        });
        if (settings && redirects(yield* decodeLaunchSettings(settings))) return true;
      }
      if (!running || redirectsAgents(input.remoteMemoryDirectory ?? running.env[remoteMemory]))
        return true;
      const own = yield* fs.realPath(running.home).pipe(Effect.option);
      if (!Option.contains(own, launch.agentMemoryRoot)) return true;
      const platform = yield* HostProcess.Platform;
      const local = platform === "win32" || repository === user ? cwd : repository;
      const files = new Set([
        path.join(running.home, "settings.json"),
        path.join(running.home, "settings.local.json"),
        path.join(cwd, ".claude", "settings.json"),
        path.join(cwd, ".claude", "settings.local.json"),
        path.join(local, ".claude", "settings.local.json"),
        ...claudeManagedSettingsPaths(path, platform, running.env),
      ]);
      for (const file of files) {
        const settings = yield* fs.readFileString(file).pipe(
          Effect.flatMap(decodeSettings),
          Effect.orElseSucceed(() => undefined),
        );
        if (settings && redirects(settings)) return true;
      }
      return false;
    },
    Effect.mapError((cause) => new PoolMemoryUnavailable({ reason: "settingsFile", cause })),
  );

  const prepare = Effect.fn("ClaudePoolMemory.prepare")(
    function* (request: PrepareInput) {
      const pool = poolResolver(request.book)(request.poolId);
      if (pool?.provider !== driver) return yield* new PoolMemoryUnavailable({ reason: "pool" });
      const input = { ...request, poolId: pool.id };
      const owners = yield* load();
      const instances = yield* getInstances();
      const running = yield* instanceHome(instances, input.instanceId);
      const repository = yield* projectRoot(input.cwd);
      const launch = yield* folder(input, instances, owners, projectName(repository));
      const override = yield* needsOverride(input, launch, running, repository);
      if (
        override &&
        !(yield* checkProgram(input.executable, running?.env ?? (yield* HostProcess.Environment)))
      ) {
        return yield* new PoolMemoryUnavailable({ reason: "program" });
      }
      if (!Object.hasOwn(owners, launch.agentMemoryRoot)) {
        const text = yield* encodeOwners({
          version: 1,
          owners: { ...owners, [launch.agentMemoryRoot]: input.poolId },
        }).pipe(Effect.mapError((cause) => new PoolMemoryUnavailable({ reason: "record", cause })));
        yield* write(copy, text);
        yield* write(record, text);
        yield* write(marker, "1\n");
      }
      return override ? launch : null;
    },
    Effect.scoped,
    lock.withPermit,
  );
  return ClaudePoolMemory.of({ prepare });
});

export const layer = Layer.effect(ClaudePoolMemory, make);
