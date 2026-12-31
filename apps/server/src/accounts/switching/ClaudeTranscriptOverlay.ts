import type { AccountPoolBook, AccountPoolSnapshot } from "@t3tools/contracts/accountPools";
import {
  AccountPoolKey,
  type AccountRegistryEntry,
  type AccountSignInOrigin,
} from "@t3tools/contracts/accounts";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { ClaudeSettings, type ServerSettings } from "@t3tools/contracts/settings";
import { expandHomeVariable } from "@t3tools/provider-core/server/pathExpansion";
import { poolResolver } from "@t3tools/shared/accountPoolBook";
import { effectivePoolKey } from "@t3tools/shared/accountRegistry";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { resolveClaudeHomePath } from "../../provider/Drivers/ClaudeHome.ts";
import { symlinkOrJunction } from "../../provider/Drivers/CodexHomeLayout.ts";
import { loginSettingInText } from "../../provider/launchSettings.ts";
import { withoutParentSpan } from "../../serverActivation.ts";
import * as Settings from "../../serverSettings.ts";
import * as UsageLedgerStore from "../../usage/ledger/UsageLedgerStore.ts";
import * as AccountRegistry from "../AccountRegistry.ts";
import * as AccountPoolStore from "../pools/AccountPoolStore.ts";
import * as ClaudePoolMemory from "../pools/ClaudePoolMemory.ts";
import * as ClaudeHomeUse from "./ClaudeHomeUse.ts";

export interface ClaudeTranscriptPoolOverlay {
  readonly poolKey: AccountPoolKey;
  readonly anchorInstanceId: ProviderInstanceId | null;
  /** Instances other than the anchor whose `projects` resolves to the anchor's folder. */
  readonly linkedInstanceIds: ReadonlyArray<ProviderInstanceId>;
  /** Instances whose home this call linked or unlinked, so their drivers were built from the home as it was before. */
  readonly changedInstanceIds: ReadonlyArray<ProviderInstanceId>;
  /** Instances whose transcripts stay apart, so their switches use the summary handoff. */
  readonly unlinkedInstanceIds: ReadonlyArray<ProviderInstanceId>;
}

export class ClaudeTranscriptOverlay extends Context.Service<
  ClaudeTranscriptOverlay,
  {
    /**
     * Links created homes to the main home's `SETUP_ENTRIES`, and a pool's homes to one `projects`
     * and its `HISTORY_ENTRIES`. While `running`, a used home moves only an idle `plugins` folder,
     * and one that left its pool stays linked until the next `startup`. Before the conversion and
     * after Undo, only pools of two or more homes share, both kinds from their anchor.
     */
    readonly ensure: (
      when: "startup" | "running",
    ) => Effect.Effect<ReadonlyArray<ClaudeTranscriptPoolOverlay>>;
  }
>()("t3/accounts/switching/ClaudeTranscriptOverlay") {}

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const DEFAULT_CLAUDE_INSTANCE = defaultInstanceIdForDriver(CLAUDE_DRIVER);
const PROJECTS = "projects";
const PLUGINS = "plugins";
/**
 * Allow-lists, because an entry nobody listed may hold a login or another account's state.
 * `plugins` comes before the settings files: Claude installs every plugin that settings name into a
 * home that has none.
 */
const SETUP_ENTRIES = [
  PLUGINS,
  "CLAUDE.md",
  "rules",
  "settings.json",
  "settings.local.json",
  "keybindings.json",
  "agents",
  "commands",
  "skills",
  "output-styles",
  "workflows",
] as const;
const HISTORY_ENTRIES = [
  "file-history",
  "tasks",
  "todos",
  "plans",
  "session-env",
  "paste-cache",
  "agent-memory",
] as const;
const SETTINGS_FILES: ReadonlySet<string> = new Set(["settings.json", "settings.local.json"]);
/** Entries named after single conversations, so two homes' names can live side by side. */
const CONVERSATION_ENTRIES: ReadonlySet<string> = new Set([
  "file-history",
  "tasks",
  "todos",
  "plans",
  "session-env",
  "paste-cache",
]);
const TRANSCRIPT = ".jsonl";
const COMPARE_BYTES = 256 * 1024;
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);

/** What a link replaced: moved to `at`, or a link to `to`. Null when there was nothing. */
const Replaced = Schema.Union([
  Schema.TaggedStruct("content", { at: Schema.String }),
  Schema.TaggedStruct("link", { to: Schema.String }),
  Schema.TaggedStruct("emptyFolder", {}),
]);
type Replaced = typeof Replaced.Type;

/** Homes are named by their real path. */
const LinkRecord = Schema.Struct({
  version: Schema.Literal(1),
  /** The pool each home shares its history with. It counts only while the home shares a folder. */
  joinedPools: Schema.Record(Schema.String, AccountPoolKey),
  /** What Undo takes away again, oldest first. */
  links: Schema.Array(
    Schema.Struct({
      home: Schema.String,
      name: Schema.String,
      targets: Schema.Array(Schema.String),
      before: Schema.NullOr(Replaced),
    }),
  ),
  /** Plugin data that moved out of a home into the `data` folder `into`. */
  pluginData: Schema.Array(
    Schema.Struct({ home: Schema.String, name: Schema.String, into: Schema.String }),
  ),
});
type LinkRecord = typeof LinkRecord.Type;
type RecordedLink = LinkRecord["links"][number];
const recordFile = Schema.fromJsonString(LinkRecord);
const decodeRecord = Schema.decodeEffect(recordFile);
const encodeRecord = Schema.encodeEffect(recordFile);
const emptyRecord: LinkRecord = { version: 1, joinedPools: {}, links: [], pluginData: [] };

type When = "startup" | "running";

type ProjectsEntry =
  | { readonly _tag: "missing" }
  | { readonly _tag: "folder"; readonly realPath: string; readonly empty: boolean }
  | { readonly _tag: "link"; readonly realPath: string }
  | { readonly _tag: "other"; readonly foreignLink?: true; readonly realPath?: string };

interface Home {
  readonly instanceId: ProviderInstanceId;
  readonly origin: AccountSignInOrigin;
  readonly home: string;
  /** Null while the folder does not exist. */
  readonly realHome: string | null;
  readonly projectsPath: string;
  /** RuCode made this home for an added account, so it may move what the home holds. */
  readonly created: boolean;
}

interface Member extends Home {
  readonly account: AccountRegistryEntry;
}

/** One created home during one call. */
interface HomeState {
  readonly home: Member;
  readonly realHome: string;
  readonly inUse: boolean;
  readonly mayMove: boolean;
  readonly mayMovePlugins: boolean;
  /** Undo has to be able to take this home's new setup links away. */
  readonly recorded: boolean;
  /** Opens the folder on first use. */
  readonly setAsideFolder: Effect.Effect<string, PlatformError.PlatformError>;
  readonly removeEmptySetAside: Effect.Effect<void>;
}

/**
 * "kept" is an entry with content of its own that this call may not move, "waiting" a link to
 * another home that changes at the next start, "foreign" a link the person made.
 */
type LinkOutcome = "already" | "linked" | "kept" | "waiting" | "foreign" | "failed";

/** Which names a merge may look inside when both sides have them; "names" looks inside none. */
type MergeLevel = "projects" | "project" | "memory" | "names";

type Undo = Effect.Effect<void, PlatformError.PlatformError>;

interface PoolHomes {
  readonly members: ReadonlyArray<Home>;
  /** Every home outside the pool. */
  readonly others: ReadonlyArray<Home>;
}

interface PoolGroup extends PoolHomes {
  readonly poolKey: AccountPoolKey;
  readonly members: ReadonlyArray<Member>;
  /** Homes of this pool that share no history in this call. */
  readonly apart: ReadonlyArray<Member>;
  /** A signed-out home whose folder the members already share. */
  readonly signedOutAnchor?: Home | undefined;
}

interface Pass {
  readonly when: When;
  readonly state: AccountPoolSnapshot["state"];
  /** Follow the pools the person set up, and the main home's setup. */
  readonly converted: boolean;
  readonly environmentId: EnvironmentId;
  readonly book: AccountPoolBook;
  readonly members: ReadonlyArray<Member>;
  /** Claude homes of instances without a login. */
  readonly signedOut: ReadonlyArray<Home>;
  /** The created homes among the members, by home. */
  readonly states: ReadonlyMap<string, HomeState>;
  readonly createdHomes: string;
  /** Null when the default instance is no Claude one. */
  readonly defaultHome: string | null;
}

const byInstanceId = (left: Home, right: Home) =>
  left.instanceId < right.instanceId ? -1 : left.instanceId > right.instanceId ? 1 : 0;

const make = Effect.gen(function* () {
  const registry = yield* AccountRegistry.AccountRegistry;
  const pools = yield* AccountPoolStore.AccountPoolStore;
  const homeUse = yield* ClaudeHomeUse.ClaudeHomeUse;
  const ledger = yield* UsageLedgerStore.UsageLedgerStore;
  const first = yield* Stream.runHead(registry.subscribe());
  if (Option.isSome(first)) {
    const slot = yield* ClaudePoolMemory.SessionPools;
    const previous = slot.current;
    const environmentId = first.value.environmentId;
    const book = pools.read.pipe(Effect.map((current) => current.book));
    const memory = yield* ClaudePoolMemory.ClaudePoolMemory;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        slot.current = { environmentId, book, memory };
      }),
      () =>
        Effect.sync(() => {
          slot.current = previous;
        }),
    );
  }
  const settings = yield* Settings.ServerSettingsService;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lock = yield* Semaphore.make(1);
  const reportedUnlinked = new Set<ProviderInstanceId>();
  const reportedEntries = new Map<string, string>();
  const recordPath = path.join(stateDir, "accounts", "claude-setup-links.json");
  const createdHomesPath = path.join(stateDir, "accounts", "homes");
  /** Null while the file cannot be read: a link nobody can record could never be undone. */
  let record: LinkRecord | null = null;
  /** Sessions opened through the slot, by real home. */
  const claims = new Map<string, number>();
  /** Created homes whose own `plugins` folder still has to give way to the main home's. */
  const unfinished = new Set<string>();

  const realPath = (target: string) => fs.realPath(target).pipe(Effect.option);
  const isInside = (folder: string, target: string) => {
    const relative = path.relative(folder, target);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };

  // The per-instance helpers below are untraced: `ensure` owns the span. This one reads only the
  // entry and, for a real folder, whether it has any names in it, never a file.
  const inspect = Effect.fnUntraced(function* (projectsPath: string) {
    const info = yield* fs.lstat(projectsPath).pipe(Effect.result);
    if (info._tag === "Failure") {
      return info.failure.reason._tag === "NotFound"
        ? ({ _tag: "missing" } as const)
        : ({ _tag: "other" } as const);
    }
    const resolved = yield* realPath(projectsPath);
    if (Option.isNone(resolved)) return { _tag: "other" } as const;
    if (info.success.type === "Directory") {
      const names = yield* fs.readDirectory(projectsPath).pipe(Effect.option);
      if (Option.isNone(names)) return { _tag: "other" } as const;
      return { _tag: "folder", realPath: resolved.value, empty: names.value.length === 0 } as const;
    }
    if (info.success.type !== "SymbolicLink") return { _tag: "other" } as const;
    const target = yield* fs.stat(projectsPath).pipe(Effect.option);
    return Option.isSome(target) && target.value.type === "Directory"
      ? ({ _tag: "link", realPath: resolved.value } as const)
      : ({ _tag: "other" } as const);
  });

  const claudeHome = Effect.fnUntraced(function* (
    instanceId: ProviderInstanceId,
    current: ServerSettings,
  ) {
    const instance = current.providerInstances[instanceId];
    if (
      instance === undefined
        ? instanceId !== DEFAULT_CLAUDE_INSTANCE
        : instance.driver !== CLAUDE_DRIVER
    )
      return null;
    const config = decodeClaudeSettings(instance?.config ?? {});
    if (Option.isNone(config)) return null;
    const configured = instance?.environment?.findLast(
      (variable) => variable.name === "CLAUDE_CONFIG_DIR",
    )?.value;
    const configDir =
      typeof configured === "string"
        ? expandHomeVariable("CLAUDE_CONFIG_DIR", configured, yield* HostProcess.HomeDirectory)
        : (yield* HostProcess.Environment).CLAUDE_CONFIG_DIR;
    return yield* resolveClaudeHomePath(
      config.value,
      configDir === undefined ? {} : { CLAUDE_CONFIG_DIR: configDir },
    ).pipe(Effect.provideService(Path.Path, path));
  });

  const reportUnlinked = Effect.fnUntraced(function* (
    poolKey: AccountPoolKey,
    instanceId: ProviderInstanceId,
    reason: string,
  ) {
    if (reportedUnlinked.has(instanceId)) return;
    reportedUnlinked.add(instanceId);
    yield* Effect.logInfo("A Claude account home keeps its own transcripts", {
      poolKey,
      instanceId,
      reason,
    });
  });

  const entryType = (target: string) =>
    fs.lstat(target).pipe(
      Effect.map((info) => Option.some(info.type)),
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeedNone,
      ),
    );

  const holdsFile = Effect.fnUntraced(function* (
    folder: string,
  ): Effect.fn.Return<boolean, PlatformError.PlatformError> {
    for (const name of yield* fs.readDirectory(folder)) {
      const child = path.join(folder, name);
      const type = yield* entryType(child);
      if (Option.isNone(type)) continue;
      if (type.value !== "Directory" || (yield* holdsFile(child))) return true;
    }
    return false;
  });

  const removeEmptyFolders = Effect.fnUntraced(function* (
    folder: string,
  ): Effect.fn.Return<void, PlatformError.PlatformError> {
    for (const name of yield* fs.readDirectory(folder)) {
      const child = path.join(folder, name);
      if (Option.contains(yield* entryType(child), "Directory")) yield* removeEmptyFolders(child);
    }
    // Without `recursive` this is rmdir, which refuses a folder that still holds something.
    yield* fs.remove(folder).pipe(Effect.ignore);
  });

  const loadRecord = fs.readFileString(recordPath).pipe(
    Effect.flatMap(decodeRecord),
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.succeed(emptyRecord),
    ),
    Effect.catch(() =>
      Effect.logWarning("Claude home links are not changed, because their record is unreadable", {
        file: recordPath,
      }).pipe(Effect.as(null)),
    ),
    Effect.map((loaded) => {
      record = loaded;
    }),
  );
  const saveRecord = Effect.fnUntraced(function* (next: LinkRecord) {
    const contents = yield* encodeRecord(next).pipe(Effect.orDie);
    yield* writeFileStringAtomically({ filePath: recordPath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    record = next;
  });

  const exists = (target: string) => fs.exists(target).pipe(Effect.orElseSucceed(() => false));

  /** Saves what a new setup link replaces before the link is made. */
  const recordLink = Effect.fnUntraced(function* (
    { realHome, recorded }: HomeState,
    name: string,
    target: string,
    before: Replaced | null,
  ) {
    if (!recorded || record === null) return;
    const saved = record.links.find((link) => link.home === realHome && link.name === name);
    if (saved === undefined) {
      const link = { home: realHome, name, targets: [target], before };
      return yield* saveRecord({ ...record, links: [...record.links, link] });
    }
    // A stop between this record and the move leaves a place that never came to exist.
    const stale = saved.before?._tag === "content" && !(yield* fs.exists(saved.before.at));
    if (!stale && saved.targets.includes(target)) return;
    const link: RecordedLink = {
      ...saved,
      targets: saved.targets.includes(target) ? saved.targets : [...saved.targets, target],
      before: stale ? before : saved.before,
    };
    yield* saveRecord({
      ...record,
      links: record.links.map((other) => (other === saved ? link : other)),
    });
  });

  // `fs.copy` would point a relative link inside the folder at the original.
  const copyTree = Effect.fnUntraced(function* (
    from: string,
    to: string,
  ): Effect.fn.Return<void, PlatformError.PlatformError> {
    const type = (yield* fs.lstat(from)).type;
    if (type === "SymbolicLink") return yield* fs.symlink(yield* fs.readLink(from), to);
    if (type === "File") return yield* fs.copyFile(from, to);
    if (type !== "Directory") return;
    yield* fs.makeDirectory(to);
    for (const name of yield* fs.readDirectory(from)) {
      yield* copyTree(path.join(from, name), path.join(to, name));
    }
  });
  /** Renamed into place, so a stop halfway never leaves a partial copy under the real name. */
  const copyEntry = Effect.fnUntraced(function* (from: string, to: string) {
    const partial = `${to}.rucode-partial`;
    yield* fs.remove(partial, { recursive: true, force: true });
    yield* copyTree(from, partial);
    yield* fs.rename(partial, to);
  });

  /** Copies the plugin data a home used in the main folder into the folder it uses next. */
  const bringPluginData = Effect.fnUntraced(function* (realHome: string, plugins: string) {
    const data = path.join(plugins, "data");
    for (const { home, name, into } of record?.pluginData ?? []) {
      if (home !== realHome) continue;
      const from = path.join(into, name);
      const to = path.join(data, name);
      if (Option.isSome(yield* entryType(to)) || Option.isNone(yield* entryType(from))) continue;
      yield* fs.makeDirectory(data, { recursive: true });
      yield* copyEntry(from, to);
    }
  });

  // A hard link fails when the name is taken, where a rename would replace the file silently.
  const moveFile = (from: string, to: string) =>
    fs
      .link(from, to)
      .pipe(
        Effect.andThen(
          fs.remove(from).pipe(Effect.tapError(() => fs.remove(to).pipe(Effect.ignore))),
        ),
      );

  const startsWith = Effect.fnUntraced(function* (file: string, start: string) {
    const { size } = yield* fs.stat(start);
    if ((yield* fs.stat(file)).size < size) return false;
    const whole = yield* fs.open(file);
    const part = yield* fs.open(start);
    for (let position = 0n; position < size;) {
      const left = Option.getOrNull(yield* whole.readAlloc(COMPARE_BYTES, { position }));
      const right = Option.getOrNull(yield* part.readAlloc(COMPARE_BYTES, { position }));
      if (left === null || right === null) return false;
      const length = Math.min(left.length, right.length);
      if (Buffer.compare(left.subarray(0, length), right.subarray(0, length)) !== 0) return false;
      position += BigInt(length);
    }
    return true;
  }, Effect.scoped);

  /** Puts `source` in the place of `target`, which stays at `replaced`. The name is never empty. */
  const replaceFile = Effect.fnUntraced(function* (
    source: string,
    target: string,
    replaced: string,
    undo: Undo[],
  ) {
    yield* fs.makeDirectory(path.dirname(replaced), { recursive: true, mode: 0o700 });
    yield* fs.link(target, replaced);
    yield* fs
      .rename(source, target)
      .pipe(Effect.tapError(() => fs.remove(replaced).pipe(Effect.ignore)));
    undo.push(fs.link(target, source).pipe(Effect.andThen(fs.rename(replaced, target))));
  });

  /** Brings a conversation's own folder up to the one in `from`; what only `into` has stays. */
  const replaceFolder = Effect.fnUntraced(function* (
    from: string,
    into: string,
    replaced: string,
    undo: Undo[],
  ): Effect.fn.Return<void, PlatformError.PlatformError> {
    for (const name of yield* fs.readDirectory(from)) {
      const [source, target, old] = [from, into, replaced].map((folder) => path.join(folder, name));
      const type = Option.getOrUndefined(yield* entryType(source!));
      if (type !== "Directory" && type !== "File") continue;
      const taken = Option.getOrUndefined(yield* entryType(target!));
      if (taken === undefined) {
        const move = type === "File" ? moveFile : fs.rename;
        yield* move(source!, target!);
        undo.push(move(target!, source!));
      } else if (type === taken) {
        yield* (type === "File" ? replaceFile : replaceFolder)(source!, target!, old!, undo);
      }
    }
  });

  /** One transcript in both homes: the one that continues the other takes the name. */
  const mergeTranscript = Effect.fnUntraced(function* (
    source: string,
    target: string,
    replaced: string,
    undo: Undo[],
  ) {
    if (!(yield* startsWith(source, target))) {
      if (yield* startsWith(target, source)) return;
      return yield* Effect.logWarning("Two Claude homes continued one conversation differently", {
        nativeThreadId: path.basename(source, TRANSCRIPT),
      });
    }
    const [own, pools, old] = [source, target, replaced].map((file) =>
      file.slice(0, -TRANSCRIPT.length),
    );
    // Before the transcript: after a stop, the next start finds the pair again and goes on.
    if (
      Option.contains(yield* entryType(own!), "Directory") &&
      Option.contains(yield* entryType(pools!), "Directory")
    )
      yield* replaceFolder(own!, pools!, old!, undo);
    yield* replaceFile(source, target, replaced, undo);
  });

  /**
   * Moves what `into` lacks and leaves every name it already has where it is, except a transcript
   * that the one in `from` continues. What that replaces goes to `replaced`.
   */
  const mergeFolder = Effect.fnUntraced(function* (
    from: string,
    into: string,
    level: MergeLevel,
    replaced: string,
    undo: Undo[],
  ): Effect.fn.Return<void, PlatformError.PlatformError> {
    for (const name of yield* fs.readDirectory(from)) {
      const source = path.join(from, name);
      const target = path.join(into, name);
      const type = Option.getOrUndefined(yield* entryType(source));
      if (type !== "Directory" && type !== "File") continue;
      if (Option.isNone(yield* entryType(target))) {
        const move = type === "File" ? moveFile : fs.rename;
        yield* move(source, target);
        undo.push(move(target, source));
        continue;
      }
      if (level === "project" && type === "File" && name.endsWith(TRANSCRIPT)) {
        if (Option.contains(yield* entryType(target), "File")) {
          yield* mergeTranscript(source, target, path.join(replaced, name), undo);
        }
        continue;
      }
      const inner =
        level === "projects"
          ? "project"
          : level === "memory" || (level === "project" && name === "memory")
            ? "memory"
            : null;
      if (type !== "Directory" || inner === null) continue;
      if ((yield* fs.stat(target)).type !== "Directory") continue;
      yield* mergeFolder(source, target, inner, path.join(replaced, name), undo);
    }
  });

  /** Moves the plugin data the main folder lacks. The rest is set aside with the old folder. */
  const movePluginData = Effect.fnUntraced(function* (
    { home, realHome }: HomeState,
    plugins: string,
    target: string,
    undo: Undo[],
  ) {
    const from = path.join(plugins, "data");
    if (!Option.contains(yield* entryType(from), "Directory")) return;
    const names = yield* fs.readDirectory(from);
    if (names.length === 0) return;
    const into = path.join(target, "data");
    yield* fs.makeDirectory(into, { recursive: true });
    const moving: Array<{ readonly name: string; readonly file: boolean }> = [];
    const used: string[] = [];
    for (const name of names) {
      const type = Option.getOrUndefined(yield* entryType(path.join(from, name)));
      if (type !== "Directory" && type !== "File") continue;
      used.push(name);
      if (Option.isSome(yield* entryType(path.join(into, name)))) {
        yield* reportEntry("Info", home, `plugins/data/${name}`, "mainHomeHasItsOwn");
      } else {
        moving.push({ name, file: type === "File" });
      }
    }
    // Names both homes have count too: from here on this home uses the main home's copy.
    if (record !== null) {
      const isNew = (name: string) =>
        !record?.pluginData.some(
          (moved) => moved.home === realHome && moved.name === name && moved.into === into,
        );
      const rows = used.filter(isNew).map((name) => ({ home: realHome, name, into }));
      if (rows.length > 0) {
        yield* saveRecord({ ...record, pluginData: [...record.pluginData, ...rows] });
      }
    }
    for (const { name, file } of moving) {
      const source = path.join(from, name);
      const destination = path.join(into, name);
      const move = file ? moveFile : fs.rename;
      const moved = yield* move(source, destination).pipe(Effect.result);
      if (moved._tag === "Success") {
        undo.push(move(destination, source));
        continue;
      }
      // The main home may be on another disk. The original is then set aside with its folder.
      if (Option.isSome(yield* entryType(destination))) return yield* moved.failure;
      yield* copyEntry(source, destination);
    }
  });

  const replaceEntry = Effect.fnUntraced(function* (
    state: HomeState,
    name: string,
    target: string,
    merge: MergeLevel | "plugins" | null,
  ) {
    const entryPath = path.join(state.home.home, name);
    const undo: Undo[] = [];
    yield* Effect.gen(function* () {
      const setAsideFolder = yield* state.setAsideFolder;
      if (merge === "plugins") {
        yield* movePluginData(state, entryPath, target, undo);
        yield* bringPluginData(state.realHome, target);
      } else if (merge !== null) {
        const replaced = path.join(setAsideFolder, "replaced");
        undo.push(
          exists(replaced).pipe(
            Effect.flatMap((made) => (made ? removeEmptyFolders(replaced) : Effect.void)),
          ),
        );
        yield* mergeFolder(entryPath, target, merge, path.join(replaced, name), undo);
      }
      const setAside = path.join(setAsideFolder, name);
      yield* recordLink(state, name, target, { _tag: "content", at: setAside });
      yield* fs.rename(entryPath, setAside);
      undo.push(
        entryType(entryPath).pipe(
          Effect.flatMap((type) =>
            Option.isNone(type) ? fs.rename(setAside, entryPath) : Effect.void,
          ),
        ),
      );
      yield* symlinkOrJunction(fs, target, entryPath);
      if (merge !== null && merge !== "plugins")
        yield* removeEmptyFolders(setAside).pipe(Effect.ignore);
    }).pipe(
      Effect.tapError(() =>
        Effect.forEach(undo.toReversed(), (step) => step.pipe(Effect.ignore({ log: "Warn" })), {
          discard: true,
        }),
      ),
    );
  });

  const openSetAsideFolder = Effect.fnUntraced(function* (home: string) {
    const stamp = DateTime.formatIso(yield* DateTime.now).replaceAll(":", "-");
    for (let n = 1; ; n++) {
      const folder = path.join(home, `set-aside-${stamp}${n === 1 ? "" : `-${n}`}`);
      const created = yield* fs.makeDirectory(folder, { mode: 0o700 }).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => error.reason._tag === "AlreadyExists",
          () => Effect.succeed(false),
        ),
      );
      if (created) return folder;
    }
  });

  const reportEntry = Effect.fnUntraced(function* (
    level: "Info" | "Warn",
    { instanceId }: Home,
    entry: string,
    reason: string,
    details: { readonly file?: string; readonly setting?: string } = {},
  ) {
    const key = `${instanceId}\0${entry}`;
    const state = `${reason}\0${details.setting ?? ""}`;
    if (reportedEntries.get(key) === state) return;
    reportedEntries.set(key, state);
    yield* Effect.logWithLevel(level)("An entry is not shared with a Claude account home", {
      instanceId,
      entry,
      reason,
      ...details,
    });
  });

  /** Why a settings file must stay with its own account, or undefined when it may be shared. */
  const loginRisk = Effect.fnUntraced(function* (file: string) {
    const setting = Option.flatMap(
      yield* fs.readFileString(file).pipe(Effect.option),
      loginSettingInText,
    );
    if (Option.isNone(setting)) return { reason: "unreadableSettings", details: { file } };
    return setting.value === undefined
      ? undefined
      : { reason: "choosesLogin", details: { file, setting: setting.value } };
  });

  /**
   * Whose entry a link in a created home shares: its pool's, that of a known home outside the pool,
   * or that of some other Claude home. Undefined for anything else, such as a link into the
   * person's dotfiles.
   */
  const sharedFrom = Effect.fnUntraced(function* (
    home: Home,
    name: string,
    { members, others }: PoolHomes,
  ): Effect.fn.Return<"pool" | "outside" | "elsewhere" | undefined> {
    const entryPath = path.join(home.home, name);
    const written = yield* fs.readLink(entryPath).pipe(Effect.option);
    if (Option.isNone(written)) return undefined;
    const parent = path.dirname(path.resolve(home.home, written.value));
    const folder = Option.getOrElse(yield* realPath(parent), () => parent);
    const isIn = (homes: ReadonlyArray<Home>) =>
      homes.some(({ realHome }) => realHome !== null && isInside(realHome, folder));
    if (isIn([home])) return undefined;
    if (isIn(members)) return "pool";
    if (isIn(others)) return "outside";
    const resolved = Option.getOrUndefined(yield* realPath(entryPath));
    // A home the user set up may itself link to a folder kept elsewhere, which the pool then shares.
    for (const other of members) {
      if (other.created || resolved === undefined) continue;
      const real = yield* realPath(path.join(other.home, name));
      if (Option.contains(real, resolved)) return "pool";
    }
    if (name === PROJECTS) {
      // That folder may be on a disk that is not mounted yet, so a dead link waits for it.
      const mayComeBack = resolved === undefined && members.some((other) => !other.created);
      return mayComeBack ? "pool" : "elsewhere";
    }
    // The home of an account that signed out is in no pool; its `projects` still tells it apart.
    return (yield* exists(path.join(folder, PROJECTS))) ? "elsewhere" : undefined;
  });

  const shareEntry = Effect.fnUntraced(function* (
    state: HomeState,
    name: string,
    target: string,
    homes: PoolHomes,
    mayRelink: boolean,
  ): Effect.fn.Return<LinkOutcome, PlatformError.PlatformError> {
    const { home, realHome, mayMove } = state;
    const entryPath = path.join(home.home, name);
    const type = Option.getOrUndefined(yield* entryType(entryPath));
    const resolved = Option.getOrUndefined(yield* realPath(entryPath));
    if (resolved !== undefined && resolved === (yield* fs.realPath(target))) return "already";
    const link = Effect.gen(function* () {
      if (name === PLUGINS) yield* bringPluginData(realHome, target);
      yield* symlinkOrJunction(fs, target, entryPath);
    });
    if (type === undefined) {
      yield* recordLink(state, name, target, null);
      yield* link;
      return "linked";
    }
    if (type === "SymbolicLink") {
      if ((yield* sharedFrom(home, name, homes)) === undefined) return "foreign";
      if (!mayRelink && (resolved !== undefined || !mayMove)) return "waiting";
      const previous = yield* fs.readLink(entryPath);
      yield* recordLink(state, name, target, { _tag: "link", to: previous });
      yield* fs.remove(entryPath);
      yield* link.pipe(
        Effect.tapError(() => fs.symlink(previous, entryPath).pipe(Effect.ignore({ log: "Warn" }))),
      );
      return "linked";
    }
    const mayReplace = name === PLUGINS ? state.mayMovePlugins : mayMove;
    const isFolder = type === "Directory";
    if (
      isFolder &&
      (name !== PLUGINS || !state.inUse) &&
      (yield* fs.readDirectory(entryPath)).length === 0
    ) {
      yield* recordLink(state, name, target, { _tag: "emptyFolder" });
      yield* fs.remove(entryPath);
      yield* link;
      return "linked";
    }
    if (!mayReplace) return "kept";
    const merge = !isFolder
      ? null
      : name === PROJECTS
        ? "projects"
        : name === PLUGINS
          ? "plugins"
          : CONVERSATION_ENTRIES.has(name)
            ? "names"
            : null;
    yield* replaceEntry(state, name, target, merge);
    return "linked";
  });

  const removeLink = Effect.fnUntraced(function* (member: Home, name: string) {
    const entryPath = path.join(member.home, name);
    return yield* Effect.gen(function* () {
      if (!Option.contains(yield* entryType(entryPath), "SymbolicLink")) return false;
      yield* fs.remove(entryPath);
      return true;
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not remove a link from a Claude account home", {
          instanceId: member.instanceId,
          entry: name,
          reason: error.reason._tag,
        }).pipe(Effect.as(false)),
      ),
    );
  });

  const removeLoginLinks = Effect.fnUntraced(function* (member: Home, homes: PoolHomes) {
    let removed = false;
    for (const name of SETTINGS_FILES) {
      if ((yield* sharedFrom(member, name, homes)) === undefined) continue;
      const file = yield* realPath(path.join(member.home, name));
      if (Option.isNone(file)) continue;
      const risk = yield* loginRisk(file.value);
      if (risk === undefined || !(yield* removeLink(member, name))) continue;
      removed = true;
      yield* reportEntry("Warn", member, name, risk.reason, risk.details);
    }
    return removed;
  });

  const leaveOldPool = Effect.fnUntraced(function* (member: Member, names: ReadonlyArray<string>) {
    const removed: string[] = [];
    for (const name of names) if (yield* removeLink(member, name)) removed.push(name);
    if (removed.includes(PROJECTS)) {
      yield* fs.makeDirectory(member.projectsPath).pipe(Effect.ignore({ log: "Warn" }));
    }
    if (removed.length === 0) return removed;
    yield* Effect.logInfo("Unlinked a Claude account home from a pool it left", {
      instanceId: member.instanceId,
      entries: removed,
    });
    return removed;
  }, Effect.uninterruptible);

  /** Puts back what one setup link replaced, unless the person changed the link since. */
  const restoreLink = Effect.fnUntraced(function* ({
    home,
    name,
    targets,
    before,
  }: RecordedLink): Effect.fn.Return<boolean, PlatformError.PlatformError> {
    if (!(yield* fs.exists(home))) return false;
    const entryPath = path.join(home, name);
    const occupied = Option.isSome(yield* entryType(entryPath));
    const written = yield* fs.readLink(entryPath).pipe(Effect.option);
    const added = Option.isSome(written) && targets.includes(path.resolve(home, written.value));
    if (occupied && !added) return false;
    const setAside = before?._tag === "content" && (yield* fs.exists(before.at)) ? before.at : null;
    if (added) yield* fs.remove(entryPath);
    if (setAside !== null) {
      yield* fs.rename(setAside, entryPath);
      // Without `recursive` this only removes a folder that holds nothing else.
      yield* fs.remove(path.dirname(setAside)).pipe(Effect.ignore);
    }
    if (before?._tag === "link") yield* fs.symlink(before.to, entryPath);
    if (before?._tag === "emptyFolder") yield* fs.makeDirectory(entryPath);
    return true;
  });

  /** Takes away the setup links the conversion added. False when some have to wait for a retry. */
  const undoSetup = Effect.fnUntraced(function* (changedHomes: Set<string>) {
    let finished = true;
    const attempt = <E extends PlatformError.PlatformError>(
      home: string,
      entry: string,
      step: Effect.Effect<void, E>,
    ) =>
      step.pipe(
        Effect.catch((error) => {
          finished = false;
          return Effect.logWarning("Could not restore an entry of a Claude account home", {
            home,
            entry,
            reason: error.reason._tag,
          });
        }),
      );
    const update = (change: (current: LinkRecord) => LinkRecord) =>
      Effect.suspend(() => (record === null ? Effect.void : saveRecord(change(record))));
    // The newest first, so shared settings are gone before a home gets its own plugins back.
    for (const link of record?.links.toReversed() ?? []) {
      const restore = Effect.gen(function* () {
        if (yield* restoreLink(link)) changedHomes.add(link.home);
        yield* update((current) => ({
          ...current,
          links: current.links.filter((other) => other !== link),
        }));
      });
      yield* attempt(link.home, link.name, restore);
    }
    for (const realHome of new Set(record?.pluginData.map(({ home }) => home))) {
      const plugins = path.join(realHome, PLUGINS);
      const restore = Effect.gen(function* () {
        if (!Option.contains(yield* entryType(plugins), "Directory")) return;
        yield* bringPluginData(realHome, plugins);
        yield* update((current) => ({
          ...current,
          pluginData: current.pluginData.filter(({ home }) => home !== realHome),
        }));
      });
      yield* attempt(realHome, PLUGINS, restore);
    }
    return finished;
  }, Effect.uninterruptible);

  const homeState = Effect.fnUntraced(function* (
    home: Member,
    realHome: string,
    when: When,
    machineSetup: boolean,
    recorded: boolean,
  ): Effect.fn.Return<HomeState> {
    const projectsType = yield* entryType(home.projectsPath).pipe(Effect.option);
    const neverUsed =
      Option.isSome(projectsType) &&
      (Option.isNone(projectsType.value) ||
        (projectsType.value.value === "Directory" &&
          !(yield* holdsFile(home.projectsPath).pipe(Effect.orElseSucceed(() => true)))));
    const inUse = claims.has(realHome) || (yield* homeUse.isInUse(realHome));
    const mayMove = !inUse && (when === "startup" || neverUsed);
    let folder: string | undefined;
    return {
      home,
      realHome,
      inUse,
      mayMove,
      mayMovePlugins: !inUse && (machineSetup || mayMove),
      recorded,
      setAsideFolder: Effect.suspend(() =>
        folder === undefined
          ? openSetAsideFolder(home.home).pipe(
              Effect.tap((opened) => Effect.sync(() => (folder = opened))),
            )
          : Effect.succeed(folder),
      ),
      removeEmptySetAside: Effect.suspend(() =>
        folder === undefined ? Effect.void : fs.remove(folder).pipe(Effect.ignore),
      ),
    };
  });

  const share = Effect.fnUntraced(function* (
    state: HomeState,
    name: string,
    target: string,
    homes: PoolHomes,
    mayRelink: boolean,
  ) {
    const { home, inUse } = state;
    const outcome = yield* shareEntry(state, name, target, homes, mayRelink).pipe(
      Effect.catch((error) =>
        reportEntry("Warn", home, name, error.reason._tag).pipe(Effect.as("failed" as LinkOutcome)),
      ),
    );
    if (outcome === "kept") {
      yield* reportEntry("Info", home, name, inUse ? "homeInUse" : "holdsOwnContent");
    }
    if (outcome === "linked" || outcome === "already") {
      reportedEntries.delete(`${home.instanceId}\0${name}`);
    }
    return outcome;
  });

  const shareSetup = Effect.fnUntraced(function* (
    state: HomeState,
    source: Home,
    homes: PoolHomes,
    when: When,
  ) {
    const { home } = state;
    let linked = false;
    let plugins: LinkOutcome = "already";
    for (const name of SETUP_ENTRIES) {
      const target = path.join(source.home, name);
      if (!(yield* exists(target))) continue;
      if (SETTINGS_FILES.has(name)) {
        const risk = yield* loginRisk(target);
        if (risk !== undefined) {
          yield* reportEntry("Warn", home, name, risk.reason, risk.details);
          continue;
        }
        if (plugins === "kept" || plugins === "waiting" || plugins === "failed") {
          const type = yield* entryType(path.join(home.home, name)).pipe(Effect.option);
          if (!Option.contains(Option.flatten(type), "SymbolicLink")) {
            yield* reportEntry("Info", home, name, "waitsForPlugins");
          }
          continue;
        }
      }
      const outcome = yield* share(state, name, target, homes, when === "startup");
      if (name === PLUGINS) plugins = outcome;
      if (outcome === "linked") linked = true;
    }
    return { linked, pluginsLeft: plugins === "kept" || plugins === "failed" };
  }, Effect.uninterruptible);

  const shareHistory = Effect.fnUntraced(function* (
    state: HomeState,
    anchor: Home,
    anchorProjects: string,
    homes: PoolHomes,
    when: When,
  ) {
    const mayRelink = when === "startup" && !anchor.created;
    let entriesLinked = false;
    // `projects` goes last: once it is shared, a conversation may move here and needs the rest.
    if (!anchor.created) {
      for (const name of HISTORY_ENTRIES) {
        const target = path.join(anchor.home, name);
        if (!(yield* exists(target))) continue;
        if ((yield* share(state, name, target, homes, mayRelink)) === "linked") {
          entriesLinked = true;
        }
      }
    }
    const projects = yield* share(state, PROJECTS, anchorProjects, homes, mayRelink);
    return { entriesLinked, projects };
  }, Effect.uninterruptible);

  const overlayPool = Effect.fnUntraced(function* (
    { poolKey, members, others, apart, signedOutAnchor }: PoolGroup,
    pass: Pass,
  ) {
    const { when } = pass;
    const known = signedOutAnchor === undefined ? members : [...members, signedOutAnchor];
    const homes: PoolHomes = { members: known, others };
    const realHomes = (of: ReadonlyArray<Home>) =>
      of.flatMap(({ realHome }) => (realHome === null ? [] : [realHome]));
    const memberHomes = realHomes(known);
    const otherHomes = realHomes(others);
    const hasCreatedHome = members.some((member) => member.created);
    // A link that leaves this pool's homes may be another pool's folder: never follow it. The one
    // exception is a main home whose owner keeps `projects` elsewhere, which created homes share.
    const mayFollow = (member: Home, target: string) =>
      memberHomes.some((home) => isInside(home, target)) ||
      (hasCreatedHome && !member.created && !otherHomes.some((home) => isInside(home, target)));
    const inspectMember = Effect.fnUntraced(function* (
      member: Home,
    ): Effect.fn.Return<ProjectsEntry> {
      const entry = yield* inspect(member.projectsPath);
      return entry._tag === "link" && !mayFollow(member, entry.realPath)
        ? ({ _tag: "other", foreignLink: true, realPath: entry.realPath } as const)
        : entry;
    });
    const entries = new Map<ProviderInstanceId, ProjectsEntry>();
    for (const member of known) {
      entries.set(member.instanceId, yield* inspectMember(member));
    }
    const entryOf = (member: Home) => entries.get(member.instanceId)!;
    const pickAnchor = (candidates: ReadonlyArray<Home>) => {
      const holdingTranscripts = candidates.filter((member) => {
        const entry = entryOf(member);
        return entry._tag === "folder" && !entry.empty;
      });
      return (
        holdingTranscripts.find((member) => member.origin === "adopted") ??
        holdingTranscripts[0] ??
        candidates.find((member) => entryOf(member)._tag !== "other")
      );
    };
    const anchor =
      signedOutAnchor ??
      pickAnchor(members.filter((member) => !member.created)) ??
      pickAnchor(members);

    const unlinkedAll = Effect.fnUntraced(function* (reason: string) {
      for (const member of members) yield* reportUnlinked(poolKey, member.instanceId, reason);
      return {
        poolKey,
        anchorInstanceId: null,
        linkedInstanceIds: [],
        changedInstanceIds: [],
        unlinkedInstanceIds: [...members, ...apart].map((member) => member.instanceId),
      } satisfies ClaudeTranscriptPoolOverlay;
    });
    if (anchor === undefined) return yield* unlinkedAll("noUsableProjectsFolder");

    const anchorEntry = entryOf(anchor);
    const anchorProjects =
      anchorEntry._tag === "missing"
        ? yield* fs
            .makeDirectory(anchor.projectsPath)
            .pipe(Effect.andThen(fs.realPath(anchor.projectsPath)), Effect.option)
        : anchorEntry._tag === "other"
          ? Option.none<string>()
          : Option.some(anchorEntry.realPath);
    if (Option.isNone(anchorProjects)) return yield* unlinkedAll("anchorUnavailable");
    if (pass.converted && known.length > 1 && record !== null) {
      const joinedPools = { ...record.joinedPools };
      for (const home of memberHomes) joinedPools[home] = poolKey;
      const saved =
        memberHomes.every((home) => record?.joinedPools[home] === poolKey) ||
        (yield* saveRecord({ ...record, joinedPools }).pipe(Effect.isSuccess));
      if (!saved) return yield* unlinkedAll("joinNotSaved");
    }
    reportedUnlinked.delete(anchor.instanceId);

    const linked: ProviderInstanceId[] = [];
    const changed: ProviderInstanceId[] = [];
    const unlinked: ProviderInstanceId[] = [];
    const link = (member: Member) =>
      fs.symlink(anchorProjects.value, member.projectsPath).pipe(
        Effect.as(true),
        Effect.catch((cause) =>
          Effect.logWarning("Could not link a Claude account home's transcripts", {
            poolKey,
            instanceId: member.instanceId,
            reason: cause.reason._tag,
          }).pipe(Effect.as(false)),
        ),
      );

    // A link is inspected again once the folders have changed, because it may resolve through one.
    const ordered = [
      ...members.filter((member) => entryOf(member)._tag !== "link"),
      ...members.filter((member) => entryOf(member)._tag === "link"),
    ];
    const sharedHomes = new Map<
      string,
      { readonly projects: LinkOutcome; readonly entriesLinked: boolean }
    >();
    for (const member of ordered) {
      if (member === anchor) continue;
      const before = entryOf(member);
      const state = pass.states.get(member.home);
      if (state !== undefined) {
        // Several instances can use one home; each of them has to hear that it changed.
        let shared = sharedHomes.get(member.home);
        if (shared === undefined) {
          const setup =
            pass.converted || anchor.created
              ? { linked: false }
              : yield* shareSetup(state, anchor, homes, when);
          const history = yield* shareHistory(state, anchor, anchorProjects.value, homes, when);
          shared = { ...history, entriesLinked: history.entriesLinked || setup.linked };
        }
        sharedHomes.set(member.home, shared);
        const isLinked = shared.projects === "linked" || shared.projects === "already";
        const wasLinked = "realPath" in before && before.realPath === anchorProjects.value;
        // A rebuild ends the instance's sessions, so later it waits for a changed continuation key.
        if ((isLinked && !wasLinked) || (when === "startup" && shared.entriesLinked)) {
          changed.push(member.instanceId);
        }
        (isLinked ? linked : unlinked).push(member.instanceId);
        continue;
      }
      const entry = before._tag === "link" ? yield* inspectMember(member) : before;
      if (
        (entry._tag === "folder" || entry._tag === "link") &&
        entry.realPath === anchorProjects.value
      ) {
        reportedUnlinked.delete(member.instanceId);
        linked.push(member.instanceId);
        if (before._tag === "link" && before.realPath !== anchorProjects.value) {
          changed.push(member.instanceId);
        }
        continue;
      }
      const replaceable = entry._tag === "missing" || (entry._tag === "folder" && entry.empty);
      // Removing without `recursive` is rmdir, which refuses a folder that gained a file meanwhile.
      const cleared =
        replaceable &&
        (entry._tag === "missing" ||
          (yield* fs.remove(member.projectsPath).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          )));
      if (cleared && (yield* link(member))) {
        reportedUnlinked.delete(member.instanceId);
        linked.push(member.instanceId);
        changed.push(member.instanceId);
        yield* Effect.logInfo("Linked a Claude account home's transcripts to its pool's", {
          poolKey,
          instanceId: member.instanceId,
          anchorInstanceId: anchor.instanceId,
        });
        continue;
      }
      unlinked.push(member.instanceId);
      yield* reportUnlinked(
        poolKey,
        member.instanceId,
        entry._tag === "other" && entry.foreignLink
          ? "linkOutsidePool"
          : replaceable
            ? "linkFailed"
            : "holdsOwnTranscripts",
      );
    }

    return {
      poolKey,
      anchorInstanceId: anchor.instanceId,
      linkedInstanceIds: linked,
      changedInstanceIds: changed,
      unlinkedInstanceIds: [...unlinked, ...apart.map((member) => member.instanceId)],
    } satisfies ClaudeTranscriptPoolOverlay;
  });

  /** The Claude homes on this machine and what this call may do to them. */
  const readPass = Effect.fnUntraced(function* (
    when: When,
    only: (realHome: string) => boolean = () => true,
  ) {
    const snapshot = yield* Stream.runHead(registry.subscribe());
    if (Option.isNone(snapshot)) return null;
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) {
      yield* Effect.logWarning("Could not read provider settings to share Claude transcripts");
      return null;
    }
    const { book, state, conversion } = yield* pools.read;
    yield* loadRecord;
    const createdHomes = Option.getOrElse(
      yield* realPath(createdHomesPath),
      () => createdHomesPath,
    );
    const homeOf = Effect.fnUntraced(function* (
      instanceId: ProviderInstanceId,
      origin: AccountSignInOrigin,
    ) {
      const home = yield* claudeHome(instanceId, current.value);
      if (home === null) return null;
      const realHome = Option.getOrNull(yield* realPath(home));
      return {
        instanceId,
        origin,
        home,
        realHome,
        projectsPath: path.join(home, PROJECTS),
        created: realHome !== null && realHome !== createdHomes && isInside(createdHomes, realHome),
      } satisfies Home;
    });
    const accounts = new Map(snapshot.value.accounts.map((entry) => [entry.key, entry]));
    const members: Member[] = [];
    for (const signIn of snapshot.value.signIns) {
      const account = accounts.get(signIn.accountKey);
      if (account?.provider !== "claudeAgent") continue;
      const home = yield* homeOf(signIn.instanceId, signIn.origin);
      if (home !== null) members.push({ ...home, account });
    }
    members.sort(byInstanceId);
    const signedIn = new Set(members.map((member) => member.home));
    const signedOut: Home[] = [];
    const instanceIds = new Set([
      DEFAULT_CLAUDE_INSTANCE,
      ...Object.keys(current.value.providerInstances).map((id) => ProviderInstanceId.make(id)),
    ]);
    for (const instanceId of instanceIds) {
      const home = yield* homeOf(instanceId, "adopted");
      if (home !== null && !signedIn.has(home.home)) signedOut.push(home);
    }
    signedOut.sort(byInstanceId);

    const converted = state === "ready";
    const setupHomes = new Set(converted ? conversion?.setupHomes : []);
    const states = new Map<string, HomeState>();
    for (const member of members) {
      const { home, realHome, created } = member;
      if (!created || realHome === null || states.has(home) || !only(realHome)) continue;
      const recorded = members.some(
        (other) => other.home === home && setupHomes.has(other.instanceId),
      );
      states.set(home, yield* homeState(member, realHome, when, converted, recorded));
    }
    return {
      when,
      state,
      converted,
      environmentId: snapshot.value.environmentId,
      book,
      members,
      signedOut,
      states,
      createdHomes,
      defaultHome: yield* claudeHome(DEFAULT_CLAUDE_INSTANCE, current.value),
    } satisfies Pass;
  });

  /** The home whose setup every created home uses: one the person set up, signed in or not. */
  const mainHome = ({ members, signedOut, createdHomes, defaultHome }: Pass) => {
    const own = [...members, ...signedOut]
      .filter(
        ({ home, created }) =>
          !created && !isInside(createdHomes, home) && !isInside(createdHomesPath, home),
      )
      .toSorted(byInstanceId);
    return own.find(({ home }) => home === defaultHome) ?? own[0];
  };

  /** Gives created homes the main home's setup. Returns the ones that need a rebuild. */
  const shareMachineSetup = Effect.fnUntraced(function* (pass: Pass) {
    const changed = new Set<string>();
    const main = mainHome(pass);
    if (main === undefined) return changed;
    const homes: PoolHomes = {
      members: [main],
      others: [...pass.members, ...pass.signedOut].filter(({ home }) => home !== main.home),
    };
    const mainPlugins = path.join(main.home, PLUGINS);
    for (const state of pass.states.values()) {
      const own = yield* inspect(path.join(state.home.home, PLUGINS));
      // Settings wait for `plugins`, so a main home that never had a plugin gets the folder.
      if (
        own._tag === "folder" &&
        !own.empty &&
        (yield* exists(main.home)) &&
        !(yield* exists(mainPlugins))
      ) {
        yield* fs.makeDirectory(mainPlugins).pipe(Effect.ignore({ log: "Warn" }));
      }
      const { linked, pluginsLeft } = yield* shareSetup(state, main, homes, pass.when);
      if (pluginsLeft) unfinished.add(state.realHome);
      else unfinished.delete(state.realHome);
      // A rebuild ends the instance's sessions, and those that run have loaded their setup already.
      if (linked && (pass.when === "startup" || !state.inUse)) changed.add(state.home.home);
    }
    return changed;
  });

  /** Which pool's history each home shares, read from the pools the person set up. */
  const groupByPool = Effect.fnUntraced(function* (pass: Pass, changedHomes: Set<string>) {
    const { when, book, members, signedOut } = pass;
    const everyone: ReadonlyArray<Home> = [...members, ...signedOut];
    const resolve = poolResolver(book);
    const known = new Set(
      book.accounts.flatMap(({ key, existence }) => (existence.removed ? [] : [key])),
    );
    const realProjects = new Map<string, string | undefined>();
    for (const { home, projectsPath } of everyone) {
      realProjects.set(home, Option.getOrUndefined(yield* realPath(projectsPath)));
    }

    interface Assignment {
      readonly member: Member;
      readonly poolKey: AccountPoolKey;
      /** Shares the history of a pool its account is still in. */
      readonly joined: boolean;
      /** Shares the history of a pool its account left. */
      readonly leaving: boolean;
      readonly mayJoin: boolean;
    }
    const assignments = new Map<string, Assignment>();
    for (const member of members) {
      if (assignments.has(member.home)) continue;
      const { account, home, realHome, created } = member;
      const memberOf = new Set<AccountPoolKey>();
      for (const { accountKey, poolId, existence } of book.memberships) {
        if (existence.removed || accountKey !== account.key || !known.has(accountKey)) continue;
        const pool = resolve(poolId);
        if (pool?.provider === "claudeAgent") memberOf.add(pool.id);
      }
      const converted = book.instances.find(
        (row) => row.environmentId === pass.environmentId && row.instanceId === member.instanceId,
      )?.poolId;
      const type = yield* entryType(member.projectsPath).pipe(Effect.orElseSucceed(Option.none));
      const real = realProjects.get(home);
      const shares =
        (created && Option.contains(type, "SymbolicLink")) ||
        (real !== undefined &&
          everyone.some((other) => other.home !== home && realProjects.get(other.home) === real));
      // Homes joined by an earlier version have no saved pool. The conversion named theirs.
      const saved = record?.joinedPools[realHome ?? home] ?? converted ?? effectivePoolKey(account);
      const joined = shares ? resolve(saved)?.id : undefined;
      const mayJoin = memberOf.size === 1;
      if (joined !== undefined && memberOf.has(joined)) {
        assignments.set(home, { member, poolKey: joined, joined: true, leaving: false, mayJoin });
        continue;
      }
      const [firstPool] = [...memberOf].toSorted();
      const poolKey =
        (converted && memberOf.has(converted) ? converted : firstPool) ?? effectivePoolKey(account);
      assignments.set(home, { member, poolKey, joined: false, leaving: shares, mayJoin });
    }

    const joinedPools = { ...record?.joinedPools };
    let unsaved = false;
    for (const { member, poolKey, joined } of assignments.values()) {
      const home = member.realHome;
      if (!joined || home === null || joinedPools[home] === poolKey) continue;
      joinedPools[home] = poolKey;
      unsaved = true;
    }
    if (unsaved && record !== null) {
      yield* saveRecord({ ...record, joinedPools }).pipe(Effect.ignore({ log: "Warn" }));
    }

    const homesOf = (poolKey: AccountPoolKey): PoolHomes => {
      const isMember = ({ home }: Home) => {
        const assigned = assignments.get(home);
        return assigned?.poolKey === poolKey && (assigned.joined || assigned.mayJoin);
      };
      return {
        members: members.filter(isMember),
        others: members.filter((member) => !isMember(member)),
      };
    };
    const apart = new Map<string, string>();
    for (const { member, poolKey, joined, leaving, mayJoin } of assignments.values()) {
      if (!joined && !mayJoin) apart.set(member.home, "accountInSeveralPools");
      if (when === "running" && leaving) apart.set(member.home, "linkedToOldPoolUntilRestart");
      if (!member.created) continue;
      const homes = homesOf(poolKey);
      const ending = yield* Effect.filter([...HISTORY_ENTRIES, PROJECTS], (name) =>
        Effect.gen(function* () {
          const source = yield* sharedFrom(member, name, homes);
          if (source === undefined) return false;
          if (!joined) return leaving || !mayJoin || source !== "pool";
          // The folder of a signed-out home still holds this pool's history while it exists.
          if (source !== "elsewhere") return source === "outside";
          return Option.isNone(yield* realPath(path.join(member.home, name)));
        }),
      );
      if (when === "running") {
        if (ending.length > 0) apart.set(member.home, "linkedToOldPoolUntilRestart");
        continue;
      }
      const removed = yield* leaveOldPool(member, ending);
      if (removed.length > 0) changedHomes.add(member.home);
      if (removed.includes(PROJECTS) && !mayJoin) {
        apart.set(member.home, "accountInSeveralPools");
      }
    }

    const groups: PoolGroup[] = [];
    for (const poolKey of new Set([...assignments.values()].map((one) => one.poolKey))) {
      const inPool = members.filter(({ home }) => assignments.get(home)?.poolKey === poolKey);
      const sharing = inPool.filter(({ home }) => !apart.has(home));
      const folders = new Set(
        sharing.flatMap(({ home }) => {
          const real = realProjects.get(home);
          return assignments.get(home)?.joined && real !== undefined ? [real] : [];
        }),
      );
      const isShared = ({ home }: Home) => folders.has(realProjects.get(home) ?? "");
      const isOwner = ({ home, realHome }: Home) =>
        realHome !== null && isInside(realHome, realProjects.get(home) ?? "");
      const signedOutAnchor =
        signedOut.find((home) => isShared(home) && isOwner(home)) ??
        (sharing.some((home) => isShared(home) && (!home.created || isOwner(home)))
          ? undefined
          : signedOut.find((home) => isShared(home) && !home.created));
      const left = inPool.filter(({ home }) => apart.has(home));
      for (const { home, instanceId } of left) {
        yield* reportUnlinked(poolKey, instanceId, apart.get(home)!);
      }
      groups.push({
        poolKey,
        members: sharing,
        others: members.filter((member) => !sharing.includes(member)),
        apart: left,
        signedOutAnchor,
      });
    }
    return groups;
  });

  /** The pools of the time before the conversion, which every account has exactly one of. */
  const groupByLogin = ({ members }: Pass): ReadonlyArray<PoolGroup> => {
    const poolOf = ({ account }: Member) => effectivePoolKey(account);
    return [...new Set(members.map(poolOf))].map((poolKey) => ({
      poolKey,
      members: members.filter((member) => poolOf(member) === poolKey),
      others: members.filter((member) => poolOf(member) !== poolKey),
      apart: [],
    }));
  };

  const leaveOldPools = Effect.fnUntraced(function* (pass: Pass, changedHomes: Set<string>) {
    const groups: PoolGroup[] = [];
    for (const group of groupByLogin(pass)) {
      const leaving = new Set<string>();
      for (const { home } of group.members) {
        const state = pass.states.get(home);
        if (state === undefined) continue;
        const elsewhere = yield* Effect.filter([...HISTORY_ENTRIES, PROJECTS], (name) =>
          sharedFrom(state.home, name, group).pipe(
            Effect.map((source) => source === "outside" || source === "elsewhere"),
          ),
        );
        if (elsewhere.length === 0) continue;
        if (pass.when === "running") leaving.add(home);
        else if ((yield* leaveOldPool(state.home, elsewhere)).length > 0) changedHomes.add(home);
      }
      const apart = group.members.filter(({ home }) => leaving.has(home));
      for (const { instanceId } of apart) {
        yield* reportUnlinked(group.poolKey, instanceId, "linkedToOldPoolUntilRestart");
      }
      groups.push({
        ...group,
        members: group.members.filter(({ home }) => !leaving.has(home)),
        others: [...group.others, ...apart],
        apart,
      });
    }
    return groups;
  });

  /** Homes whose shared settings gained a login since they were linked. */
  const dropLoginLinks = Effect.fnUntraced(function* (pass: Pass) {
    const lost = new Set<string>();
    for (const { home } of pass.states.values()) {
      const members = [...pass.members, ...pass.signedOut].filter(
        (other) => other.home !== home.home,
      );
      if (yield* removeLoginLinks(home, { members, others: [] })) lost.add(home.home);
    }
    return lost;
  });

  const ensurePass = Effect.fnUntraced(function* (when: When) {
    const pass = yield* readPass(when);
    if (pass === null) return [];
    const { state, converted, states } = pass;
    const lostLogin = yield* dropLoginLinks(pass);
    const changedHomes = when === "startup" ? lostLogin : new Set<string>();
    let settled = record !== null && state !== "readOnly";
    if (state === "undone" && record !== null) {
      if (when === "running") settled = record.links.length === 0;
      else {
        const restored = new Set<string>();
        settled = yield* undoSetup(restored);
        for (const { home, realHome } of states.values()) {
          if (restored.has(realHome)) changedHomes.add(home.home);
        }
        if (!Record.isEmptyRecord(record.joinedPools)) {
          yield* saveRecord({ ...record, joinedPools: {} }).pipe(Effect.ignore({ log: "Warn" }));
        }
      }
    }
    if (settled && converted) {
      for (const home of yield* shareMachineSetup(pass)) changedHomes.add(home);
    } else {
      unfinished.clear();
    }
    const groups = !settled
      ? groupByLogin(pass)
      : converted
        ? yield* groupByPool(pass, changedHomes)
        : yield* leaveOldPools(pass, changedHomes);

    const results: ClaudeTranscriptPoolOverlay[] = [];
    for (const group of groups.toSorted((a, b) => (a.poolKey < b.poolKey ? -1 : 1))) {
      const inPool = [...group.members, ...group.apart];
      const changed = inPool
        .toSorted(byInstanceId)
        .flatMap(({ home, instanceId }) => (changedHomes.has(home) ? [instanceId] : []));
      if (settled && inPool.length > 1 && group.members.length > 0) {
        const overlay = yield* overlayPool(group, pass);
        results.push({
          ...overlay,
          changedInstanceIds: [...new Set([...overlay.changedInstanceIds, ...changed])],
        });
      } else if (changed.length > 0) {
        results.push({
          poolKey: group.poolKey,
          anchorInstanceId: null,
          linkedInstanceIds: [],
          changedInstanceIds: changed,
          unlinkedInstanceIds: changed,
        });
      }
    }
    for (const home of states.values()) yield* home.removeEmptySetAside;
    return results;
  });

  /** Gives homes that could not take the main home's `plugins` before another try. */
  const finishSetup = Effect.fnUntraced(function* (only: (realHome: string) => boolean) {
    const pass = yield* readPass("running", only);
    if (pass === null || record === null) return;
    if (!pass.converted) return unfinished.clear();
    yield* dropLoginLinks(pass);
    yield* shareMachineSetup(pass);
    for (const state of pass.states.values()) yield* state.removeEmptySetAside;
    for (const home of unfinished) {
      if (!pass.members.some(({ realHome }) => realHome === home)) unfinished.delete(home);
    }
  });
  const tryFinishSetup = (only: (realHome: string) => boolean) =>
    finishSetup(only).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not finish the setup of a Claude account home", { cause }),
      ),
    );

  const scope = yield* Effect.scope;
  let looking = false;
  const lookAgain = Effect.suspend(() => {
    if (looking || unfinished.size === 0) return Effect.void;
    looking = true;
    return Effect.sleep("1 minute").pipe(
      Effect.andThen(lock.withPermit(tryFinishSetup((home) => unfinished.has(home)))),
      Effect.repeat({ while: () => (looking = unfinished.size > 0) }),
      withoutParentSpan,
      Effect.forkIn(scope),
      Effect.asVoid,
    );
  });

  const claim = Effect.fn("ClaudeTranscriptOverlay.claim")(function* (home: string) {
    const target = Option.getOrElse(yield* realPath(home), () => home);
    const createdHomes = Option.getOrElse(
      yield* realPath(createdHomesPath),
      () => createdHomesPath,
    );
    if (!isInside(createdHomes, target)) return;
    yield* tryFinishSetup((other) => other === target).pipe(
      Effect.andThen(
        Effect.acquireRelease(
          Effect.sync(() => claims.set(target, (claims.get(target) ?? 0) + 1)),
          () =>
            Effect.sync(() => {
              const left = (claims.get(target) ?? 1) - 1;
              if (left > 0) claims.set(target, left);
              else claims.delete(target);
            }),
        ),
      ),
      lock.withPermit,
    );
    yield* lookAgain;
  });

  const homesExcept = Effect.fnUntraced(function* (home: string) {
    const current = yield* settings.getSettings;
    const homes = new Set<string>();
    for (const instanceId of [
      DEFAULT_CLAUDE_INSTANCE,
      ...Object.keys(current.providerInstances).map((id) => ProviderInstanceId.make(id)),
    ]) {
      const other = yield* claudeHome(instanceId, current);
      if (other !== null) homes.add(other);
    }
    // A removed account leaves its folder behind.
    for (const name of yield* fs
      .readDirectory(createdHomesPath)
      .pipe(Effect.orElseSucceed(() => []))) {
      homes.add(path.join(createdHomesPath, name));
    }
    homes.delete(home);
    return homes;
  });

  /** The largest copy of a transcript in these homes; transcripts only grow, so it holds the most. */
  const findConversation = Effect.fnUntraced(function* (
    homes: Iterable<string>,
    transcript: string,
  ) {
    let found: { projects: string; folder: string; size: bigint } | undefined;
    for (const other of homes) {
      const projects = path.join(other, PROJECTS);
      for (const folder of yield* fs.readDirectory(projects).pipe(Effect.orElseSucceed(() => []))) {
        const info = yield* fs.stat(path.join(projects, folder, transcript)).pipe(Effect.option);
        if (Option.isNone(info) || info.value.type !== "File") continue;
        const { size } = info.value;
        if (found === undefined || size > found.size) found = { projects, folder, size };
      }
    }
    return found;
  });

  const bringConversation = Effect.fn("ClaudeTranscriptOverlay.bringConversation")(
    function* ({
      instanceId,
      home,
      nativeThreadId,
      ranAt,
    }: Parameters<
      NonNullable<typeof ClaudeHomeUse.ClaudeHomeSlot.Service.current>["bringConversation"]
    >[0]) {
      const ranAs = yield* ledger.bindingAt(instanceId, ranAt);
      if (ranAs === null) return "no account recorded for its last run";
      // After a restart the registry may not have read this login yet.
      yield* registry.recheck({ instanceId });
      const signedInAs = Option.getOrUndefined(
        yield* Stream.runHead(registry.subscribe()),
      )?.signIns.find((signIn) => signIn.instanceId === instanceId)?.observedAccountKey;
      if (signedInAs !== ranAs) return "not signed in to the account that ran it";
      // Finishing the home's setup can replace its `projects` folder.
      yield* claim(home);
      const transcript = `${nativeThreadId}.jsonl`;
      const found = yield* findConversation(yield* homesExcept(home), transcript);
      if (found === undefined) return "no other home has it";
      const from = path.join(found.projects, found.folder);
      const to = path.join(home, PROJECTS, found.folder);
      yield* fs.makeDirectory(to, { recursive: true, mode: 0o700 });
      const partial = yield* fs.makeTempDirectoryScoped({
        directory: to,
        prefix: ".rucode-partial-",
      });
      const sidecar = path.join(to, nativeThreadId);
      if ((yield* fs.exists(path.join(from, nativeThreadId))) && !(yield* fs.exists(sidecar))) {
        const copy = path.join(partial, nativeThreadId);
        yield* copyTree(path.join(from, nativeThreadId), copy);
        yield* fs.chmod(copy, 0o700);
        yield* fs.rename(copy, sidecar);
      }
      const copy = path.join(partial, transcript);
      yield* fs.copyFile(path.join(from, transcript), copy);
      yield* fs.chmod(copy, 0o600);
      // Unlike a rename, a link fails when the target exists.
      yield* fs.link(copy, path.join(to, transcript));
      return null;
    },
    Effect.scoped,
    Effect.catch((error) =>
      Effect.succeed(
        `copy failed: ${error._tag === "PlatformError" ? error.reason._tag : error._tag}`,
      ),
    ),
  );

  const isOutdated = Effect.fn("ClaudeTranscriptOverlay.isOutdated")(
    function* (home: string, nativeThreadId: string) {
      const transcript = `${nativeThreadId}${TRANSCRIPT}`;
      const own = yield* findConversation([home], transcript);
      if (own === undefined) return false;
      const ownFile = path.join(own.projects, own.folder, transcript);
      const goesOn = Effect.fnUntraced(function* (file: string) {
        const { size } = yield* fs.stat(file);
        // Through a shared folder it can be the same file, still being written.
        if (size <= own.size || (yield* fs.realPath(file)) === (yield* fs.realPath(ownFile)))
          return false;
        return yield* startsWith(file, ownFile);
      });
      for (const other of yield* homesExcept(home)) {
        const file = path.join(other, PROJECTS, own.folder, transcript);
        if (yield* goesOn(file).pipe(Effect.orElseSucceed(() => false))) return true;
      }
      return false;
    },
    Effect.orElseSucceed(() => false),
  );

  const homeSlot = yield* ClaudeHomeUse.ClaudeHomeSlot;
  const previousSlot = homeSlot.current;
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      homeSlot.current = { claim, bringConversation, isOutdated };
    }),
    () =>
      Effect.sync(() => {
        homeSlot.current = previousSlot;
      }),
  );

  const ensure = Effect.fn("ClaudeTranscriptOverlay.ensure")(function* (when: When) {
    const results = yield* lock.withPermit(ensurePass(when));
    yield* lookAgain;
    return results;
  });

  return ClaudeTranscriptOverlay.of({ ensure });
});

export const layerWithServices = Layer.effect(ClaudeTranscriptOverlay, make);
export const layer = layerWithServices.pipe(
  Layer.provide(Layer.merge(ClaudePoolMemory.layer, ClaudeHomeUse.layer)),
);
