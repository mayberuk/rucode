// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's file info omits ctime and rounds mtime to milliseconds.
import * as NodeFSP from "node:fs/promises";
import {
  AccountPoolKey,
  ClaudeSettings,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceConfigMap,
  type AccountPoolBook,
  type EnvironmentId,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromLenientJson } from "@t3tools/shared/schemaJson";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { readClaudeLaunchArgSettings } from "../../orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import { resolveClaudeSdkExecutablePath } from "../../provider/Drivers/ClaudeExecutable.ts";
import {
  claudeLocalSettingsDirectory,
  resolveClaudeHomePath,
} from "../../provider/Drivers/ClaudeHome.ts";
import { claudeManagedSettingsPaths } from "../../provider/Drivers/ClaudeSkills.ts";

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
}

const messages = {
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
    reason: Schema.Literals(["folder", "record", "settingsFile", "program"]),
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

const driver = ProviderDriverKind.make("claudeAgent");
const defaultId = defaultInstanceIdForDriver(driver);
const remoteMemory = "CLAUDE_CODE_REMOTE_MEMORY_DIR";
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

// Claude's SDK caps the sanitized project name at 200 characters and appends a base-36 hash.
function projectName(cwd: string) {
  const name = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  if (name.length <= 200) return name;
  let hash = 0;
  for (let index = 0; index < cwd.length; index++) hash = (31 * hash + cwd.charCodeAt(index)) | 0;
  return name.slice(0, 200) + "-" + Math.abs(hash).toString(36);
}

function candidates({ book, environmentId, poolId }: PrepareInput) {
  const pool = book.pools.find(
    (p) => p.id === poolId && p.provider === driver && !p.existence.removed,
  );
  const members = new Set(
    book.memberships
      .filter((m) => m.poolId === poolId && !m.existence.removed)
      .map((m) => m.accountKey),
  );
  const keys = new Set(
    book.accounts
      .filter(
        (a) =>
          a.provider === driver &&
          a.kind === "plan" &&
          !a.existence.removed &&
          a.owner === pool?.settings.owner &&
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
  const accounts = path.join(stateDir, "accounts");
  const record = path.join(accounts, "claude-memory.json");
  const copy = path.join(accounts, "claude-memory-copy.json");
  const marker = path.join(stateDir, "claude-memory-started");
  const lock = yield* Semaphore.make(1);
  const programs = new Map<string, boolean>();

  const checkProgram = Effect.fn("ClaudePoolMemory.checkProgram")(function* (
    executable: string,
    environment: NodeJS.ProcessEnv,
  ) {
    const env = yield* withVendorCliInstallPath(environment);
    const programError = (cause: unknown) =>
      new PoolMemoryUnavailable({ reason: "program", cause });
    const command = yield* resolveClaudeSdkExecutablePath(executable, env);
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

  const instanceHome = Effect.fn("ClaudePoolMemory.instanceHome")(
    function* (instances: ProviderInstanceConfigMap, id: ProviderInstanceId) {
      const instance = instances[id];
      if (instance === undefined ? id !== defaultId : instance.driver !== driver) return null;
      const config = yield* decodeConfig(instance?.config ?? {});
      const env = yield* mergeProviderInstanceEnvironment(
        instance?.environment,
        yield* HostProcess.Environment,
      );
      const home = yield* resolveClaudeHomePath(config, env).pipe(
        Effect.provideService(Path.Path, path),
      );
      return { home, env, config };
    },
    Effect.mapError((cause) => new PoolMemoryUnavailable({ reason: "settingsFile", cause })),
  );

  const choose = Effect.fn("ClaudePoolMemory.choose")(function* (
    input: PrepareInput,
    instances: ProviderInstanceConfigMap,
    owners: Readonly<Record<string, AccountPoolKey>>,
    directories: string[],
  ) {
    for (const { instanceId } of candidates(input)) {
      const instance = yield* instanceHome(instances, instanceId);
      if (!instance) continue;
      const root = yield* fs.realPath(instance.home).pipe(
        Effect.catchIf(
          (e) => e.reason._tag === "NotFound",
          () => Effect.succeed(instance.home),
        ),
        Effect.mapError((cause) => new PoolMemoryUnavailable({ reason: "folder", cause })),
      );
      if (Object.hasOwn(owners, root)) continue;
      let linked = false;
      for (const relative of directories) {
        const type = yield* entry(path.join(root, relative)).pipe(
          Effect.mapError((cause) => new PoolMemoryUnavailable({ reason: "folder", cause })),
        );
        if (type === "SymbolicLink") {
          linked = true;
          break;
        }
      }
      if (!linked) return root;
    }
    return yield* fs.makeDirectory(accounts, { recursive: true, mode: 0o700 }).pipe(
      Effect.andThen(fs.makeTempDirectory({ directory: accounts, prefix: "claude-memory-" })),
      Effect.flatMap(fs.realPath),
      Effect.mapError((cause) => new PoolMemoryUnavailable({ reason: "folder", cause })),
    );
  });

  const folder = Effect.fn("ClaudePoolMemory.folder")(
    function* (
      input: PrepareInput,
      instances: ProviderInstanceConfigMap,
      owners: Readonly<Record<string, AccountPoolKey>>,
    ) {
      const project = path.join("projects", projectName(input.cwd));
      const memory = path.join(project, "memory");
      const directories = ["projects", project, memory, "agent-memory"];
      const saved = Object.keys(owners).find((root) => owners[root] === input.poolId);
      const root = saved ?? (yield* choose(input, instances, owners, directories));
      yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 });
      if ((yield* fs.realPath(root)) !== root)
        return yield* new PoolMemoryUnavailable({ reason: "folder" });
      for (const relative of directories) {
        const dir = path.join(root, relative);
        const type = yield* entry(dir);
        if (type === null) yield* fs.makeDirectory(dir, { mode: 0o700 });
        else if (type !== "Directory")
          return yield* new PoolMemoryUnavailable({ reason: "folder" });
        if (relative === memory || relative === "agent-memory")
          yield* fs.access(dir, { writable: true });
      }
      if (!saved) {
        const text = yield* encodeOwners({
          version: 1,
          owners: { ...owners, [root]: input.poolId },
        }).pipe(Effect.mapError((cause) => new PoolMemoryUnavailable({ reason: "record", cause })));
        yield* write(copy, text);
        yield* write(record, text);
        yield* write(marker, "1\n");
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
    ) {
      const { cwd } = input;
      const user = yield* HostProcess.HomeDirectory;
      const differs = (value: string | undefined, expected: string) =>
        !!value && path.resolve(cwd, expandHomePath(value, user)) !== expected;
      const redirects = (settings: typeof memorySettings.Type) =>
        differs(settings.autoMemoryDirectory, launch.projectMemoryDirectory) ||
        differs(settings.env?.[remoteMemory], launch.agentMemoryRoot);
      if (input.settingsPath) {
        const file = path.resolve(cwd, expandHomePath(input.settingsPath, user));
        if (redirects(yield* fs.readFileString(file).pipe(Effect.flatMap(decodeSettings))))
          return true;
      } else if (running?.config.launchArgs) {
        const settings = yield* readClaudeLaunchArgSettings({
          settings: running.config,
          fileSystem: fs,
          path,
          cwd,
        });
        if (settings && redirects(yield* decodeLaunchSettings(settings))) return true;
      }
      if (!running || differs(running.env[remoteMemory], launch.agentMemoryRoot)) return true;
      const own = yield* fs.realPath(running.home).pipe(Effect.option);
      if (!Option.contains(own, launch.agentMemoryRoot)) return true;
      const local = yield* claudeLocalSettingsDirectory(cwd).pipe(
        Effect.provideService(Path.Path, path),
        Effect.provideService(FileSystem.FileSystem, fs),
      );
      const files = new Set([
        path.join(running.home, "settings.json"),
        path.join(running.home, "settings.local.json"),
        path.join(cwd, ".claude", "settings.json"),
        path.join(cwd, ".claude", "settings.local.json"),
        path.join(local, ".claude", "settings.local.json"),
        ...claudeManagedSettingsPaths(path, yield* HostProcess.Platform, running.env),
      ]);
      for (const file of files) {
        if ((yield* entry(file)) === null) continue;
        if (redirects(yield* fs.readFileString(file).pipe(Effect.flatMap(decodeSettings))))
          return true;
      }
      return false;
    },
    Effect.mapError((cause) => new PoolMemoryUnavailable({ reason: "settingsFile", cause })),
  );

  const prepare = Effect.fn("ClaudePoolMemory.prepare")(function* (input: PrepareInput) {
    const owners = yield* load();
    const settings = yield* fs.readFileString(settingsPath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed("{}"),
      ),
      Effect.flatMap(decodeInstances),
      Effect.mapError((cause) => new PoolMemoryUnavailable({ reason: "settingsFile", cause })),
    );
    const instances = settings.providerInstances ?? {};
    const running = yield* instanceHome(instances, input.instanceId);
    const launch = yield* folder(input, instances, owners);
    if (!(yield* needsOverride(input, launch, running))) return null;
    if (
      !(yield* checkProgram(input.executable, running?.env ?? (yield* HostProcess.Environment)))
    ) {
      return yield* new PoolMemoryUnavailable({ reason: "program" });
    }
    return launch;
  }, lock.withPermit);
  return ClaudePoolMemory.of({ prepare });
});

export const layer = Layer.effect(ClaudePoolMemory, make);
