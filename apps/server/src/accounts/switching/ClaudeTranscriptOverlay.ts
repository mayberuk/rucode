import {
  ClaudeSettings,
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type AccountPoolKey,
  type AccountSignInOrigin,
  type ProviderInstanceId,
  type ServerSettings,
} from "@t3tools/contracts";
import { expandHomeVariable } from "@t3tools/provider-core/server/pathExpansion";
import { effectivePoolKey } from "@t3tools/shared/accountRegistry";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import { resolveClaudeHomePath } from "../../provider/Drivers/ClaudeHome.ts";
import { symlinkOrJunction } from "../../provider/Drivers/CodexHomeLayout.ts";
import { loginSettingInText } from "../../provider/launchSettings.ts";
import * as Settings from "../../serverSettings.ts";
import * as AccountRegistry from "../AccountRegistry.ts";
import * as AccountPoolStore from "../pools/AccountPoolStore.ts";
import * as ClaudePoolMemory from "../pools/ClaudePoolMemory.ts";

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
     * Links each pool's Claude homes on this machine to one `projects`, and created homes to the
     * anchor's `SHARED_ENTRIES` too. While `running`, sessions may have files open: a home with
     * transcripts moves nothing, and one that left its pool stays linked until the next `startup`.
     */
    readonly ensure: (
      when: "startup" | "running",
    ) => Effect.Effect<ReadonlyArray<ClaudeTranscriptPoolOverlay>>;
  }
>()("t3/accounts/switching/ClaudeTranscriptOverlay") {}

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const DEFAULT_CLAUDE_INSTANCE = defaultInstanceIdForDriver(CLAUDE_DRIVER);
const PROJECTS = "projects";
/** An allow-list, because an entry nobody listed may hold a login or another account's state. */
const SHARED_ENTRIES = [
  "CLAUDE.md",
  "rules",
  "settings.json",
  "settings.local.json",
  "keybindings.json",
  "agents",
  "commands",
  "skills",
  "output-styles",
  "plugins",
  "file-history",
  "tasks",
  "todos",
  "plans",
  "paste-cache",
  "session-env",
  "workflows",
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
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);

type ProjectsEntry =
  | { readonly _tag: "missing" }
  | { readonly _tag: "folder"; readonly realPath: string; readonly empty: boolean }
  | { readonly _tag: "link"; readonly realPath: string }
  | { readonly _tag: "other"; readonly foreignLink?: true };

interface Member {
  readonly instanceId: ProviderInstanceId;
  readonly origin: AccountSignInOrigin;
  readonly home: string;
  /** Null while the folder does not exist. */
  readonly realHome: string | null;
  readonly projectsPath: string;
  /** RuCode made this home for an added account, so it may move what the home holds. */
  readonly created: boolean;
}

/** "kept" is an entry with content of its own that this call may not move. */
type LinkOutcome = "already" | "linked" | "kept" | "failed";

/** Which names a merge may look inside when both sides have them; "names" looks inside none. */
type MergeLevel = "projects" | "project" | "memory" | "names";

type Undo = Effect.Effect<void, PlatformError.PlatformError>;

interface PoolHomes {
  readonly members: ReadonlyArray<Member>;
  /** Every other pool's members. */
  readonly otherPools: ReadonlyArray<Member>;
}

const byInstanceId = (left: Member, right: Member) =>
  left.instanceId < right.instanceId ? -1 : left.instanceId > right.instanceId ? 1 : 0;

const make = Effect.gen(function* () {
  const registry = yield* AccountRegistry.AccountRegistry;
  const pools = yield* Effect.serviceOption(AccountPoolStore.AccountPoolStore);
  if (Option.isSome(pools)) {
    const snapshot = yield* Stream.runHead(registry.subscribe());
    if (Option.isSome(snapshot)) {
      const slot = yield* ClaudePoolMemory.SessionPools;
      const previous = slot.current;
      const environmentId = snapshot.value.environmentId;
      const book = pools.value.read.pipe(Effect.map((current) => current.book));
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
  }
  const settings = yield* Settings.ServerSettingsService;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lock = yield* Semaphore.make(1);
  const reportedUnlinked = new Set<ProviderInstanceId>();
  const reportedEntries = new Map<string, string>();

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

  // A hard link fails when the name is taken, where a rename would replace the file silently.
  const moveFile = (from: string, to: string) =>
    fs
      .link(from, to)
      .pipe(
        Effect.andThen(
          fs.remove(from).pipe(Effect.tapError(() => fs.remove(to).pipe(Effect.ignore))),
        ),
      );

  /** Moves what `into` lacks and leaves every name it already has where it is. */
  const mergeFolder = Effect.fnUntraced(function* (
    from: string,
    into: string,
    level: MergeLevel,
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
      const inner =
        level === "projects"
          ? "project"
          : level === "memory" || (level === "project" && name === "memory")
            ? "memory"
            : null;
      if (type !== "Directory" || inner === null) continue;
      if ((yield* fs.stat(target)).type !== "Directory") continue;
      yield* mergeFolder(source, target, inner, undo);
    }
  });

  const replaceEntry = Effect.fnUntraced(function* (input: {
    readonly entryPath: string;
    readonly target: string;
    readonly merge: MergeLevel | null;
    readonly setAsideFolder: Effect.Effect<string, PlatformError.PlatformError>;
  }) {
    const { entryPath, target, merge } = input;
    const undo: Undo[] = [];
    yield* Effect.gen(function* () {
      if (merge !== null) yield* mergeFolder(entryPath, target, merge, undo);
      const setAside = path.join(yield* input.setAsideFolder, path.basename(entryPath));
      yield* fs.rename(entryPath, setAside);
      undo.push(
        entryType(entryPath).pipe(
          Effect.flatMap((type) =>
            Option.isNone(type) ? fs.rename(setAside, entryPath) : Effect.void,
          ),
        ),
      );
      yield* symlinkOrJunction(fs, target, entryPath);
      if (merge !== null) yield* removeEmptyFolders(setAside).pipe(Effect.ignore);
    }).pipe(
      Effect.tapError(() =>
        Effect.forEach(undo.toReversed(), (step) => step.pipe(Effect.ignore({ log: "Warn" })), {
          discard: true,
        }),
      ),
    );
  });

  const shareEntry = Effect.fnUntraced(function* (input: {
    readonly home: string;
    readonly name: string;
    readonly target: string;
    readonly mayMove: boolean;
    readonly mayRelink: boolean;
    readonly setAsideFolder: Effect.Effect<string, PlatformError.PlatformError>;
  }): Effect.fn.Return<LinkOutcome, PlatformError.PlatformError> {
    const { target } = input;
    const entryPath = path.join(input.home, input.name);
    const type = Option.getOrUndefined(yield* entryType(entryPath));
    if (type !== undefined) {
      const resolved = Option.getOrUndefined(yield* realPath(entryPath));
      if (resolved !== undefined && resolved === (yield* fs.realPath(target))) return "already";
      const isFolder = type === "Directory";
      if (isFolder && (yield* fs.readDirectory(entryPath)).length === 0) {
        yield* fs.remove(entryPath);
      } else {
        const liveLink = type === "SymbolicLink" && resolved !== undefined;
        if (!input.mayMove || (liveLink && !input.mayRelink)) return "kept";
        yield* replaceEntry({
          entryPath,
          target,
          merge: !isFolder
            ? null
            : input.name === PROJECTS
              ? "projects"
              : CONVERSATION_ENTRIES.has(input.name)
                ? "names"
                : null,
          setAsideFolder: input.setAsideFolder,
        });
        return "linked";
      }
    }
    yield* symlinkOrJunction(fs, target, entryPath);
    return "linked";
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
    { instanceId }: Member,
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
   * Whose entry a link in a created home shares: its pool's, or that of a Claude home outside the
   * pool. Undefined for anything else, such as a link into the person's dotfiles.
   */
  const sharedFrom = Effect.fnUntraced(function* (
    member: Member,
    name: string,
    { members, otherPools }: PoolHomes,
  ): Effect.fn.Return<"pool" | "elsewhere" | undefined> {
    const entryPath = path.join(member.home, name);
    const written = yield* fs.readLink(entryPath).pipe(Effect.option);
    if (Option.isNone(written)) return undefined;
    const parent = path.dirname(path.resolve(member.home, written.value));
    const folder = Option.getOrElse(yield* realPath(parent), () => parent);
    const isIn = (homes: ReadonlyArray<Member>) =>
      homes.some(({ realHome }) => realHome !== null && isInside(realHome, folder));
    if (isIn([member])) return undefined;
    if (isIn(members)) return "pool";
    if (isIn(otherPools)) return "elsewhere";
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
    const isClaudeHome = yield* fs
      .exists(path.join(folder, PROJECTS))
      .pipe(Effect.orElseSucceed(() => false));
    return isClaudeHome ? "elsewhere" : undefined;
  });

  const removeLink = Effect.fnUntraced(function* (member: Member, name: string) {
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

  const removeLoginLinks = Effect.fnUntraced(function* (member: Member, homes: PoolHomes) {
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

  const linksElsewhere = (member: Member, homes: PoolHomes) =>
    Effect.filter([...SHARED_ENTRIES, PROJECTS], (name) =>
      sharedFrom(member, name, homes).pipe(Effect.map((source) => source === "elsewhere")),
    );

  const leaveOldPool = Effect.fnUntraced(function* (member: Member, names: ReadonlyArray<string>) {
    const removed: string[] = [];
    for (const name of names) if (yield* removeLink(member, name)) removed.push(name);
    if (removed.includes(PROJECTS)) {
      yield* fs.makeDirectory(member.projectsPath).pipe(Effect.ignore({ log: "Warn" }));
    }
    if (removed.length === 0) return false;
    yield* Effect.logInfo("Unlinked a Claude account home from a pool it left", {
      instanceId: member.instanceId,
      entries: removed,
    });
    return true;
  }, Effect.uninterruptible);

  const shareHome = Effect.fnUntraced(function* (
    member: Member,
    anchor: Member,
    anchorProjects: string,
    when: "startup" | "running",
  ) {
    const { home, instanceId } = member;
    const projectsType = yield* entryType(member.projectsPath).pipe(Effect.option);
    const neverUsed =
      Option.isSome(projectsType) &&
      (Option.isNone(projectsType.value) ||
        (projectsType.value.value === "Directory" &&
          !(yield* holdsFile(member.projectsPath).pipe(Effect.orElseSucceed(() => true)))));
    let folder: string | undefined;
    const setAsideFolder = Effect.suspend(() =>
      folder === undefined
        ? openSetAsideFolder(home).pipe(
            Effect.tap((opened) => Effect.sync(() => (folder = opened))),
          )
        : Effect.succeed(folder),
    );
    const share = Effect.fnUntraced(function* (name: string, target: string) {
      const outcome = yield* shareEntry({
        home,
        name,
        target,
        mayMove: when === "startup" || neverUsed,
        mayRelink: !anchor.created,
        setAsideFolder,
      }).pipe(
        Effect.catch((error) =>
          reportEntry("Warn", member, name, error.reason._tag).pipe(
            Effect.as("failed" as LinkOutcome),
          ),
        ),
      );
      if (outcome === "kept") yield* reportEntry("Info", member, name, "holdsOwnContent");
      if (outcome === "linked" || outcome === "already") {
        reportedEntries.delete(`${instanceId}\0${name}`);
      }
      return outcome;
    });

    let entriesLinked = false;
    // `projects` goes last: once it is shared, a conversation may move here and needs the rest.
    if (!anchor.created) {
      for (const name of SHARED_ENTRIES) {
        const target = path.join(anchor.home, name);
        if (!(yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false)))) continue;
        const risk = SETTINGS_FILES.has(name) ? yield* loginRisk(target) : undefined;
        if (risk !== undefined) {
          yield* reportEntry("Warn", member, name, risk.reason, risk.details);
          continue;
        }
        if ((yield* share(name, target)) === "linked") entriesLinked = true;
      }
    }
    const projects = yield* share(PROJECTS, anchorProjects);
    if (folder !== undefined) yield* fs.remove(folder).pipe(Effect.ignore);
    return { entriesLinked, projects };
  }, Effect.uninterruptible);

  const overlayPool = Effect.fnUntraced(function* (
    poolKey: AccountPoolKey,
    { members, otherPools }: PoolHomes,
    /** Homes whose links to an old pool wait for the next start. */
    leaving: ReadonlySet<string>,
    when: "startup" | "running",
  ) {
    const realHomes = (of: ReadonlyArray<Member>) =>
      of.flatMap(({ realHome }) => (realHome === null ? [] : [realHome]));
    const memberHomes = realHomes(members);
    const otherHomes = realHomes(otherPools);
    const hasCreatedHome = members.some((member) => member.created);
    // A link that leaves this pool's homes may be another pool's folder: never follow it. The one
    // exception is a main home whose owner keeps `projects` elsewhere, which created homes share.
    const mayFollow = (member: Member, target: string) =>
      memberHomes.some((home) => isInside(home, target)) ||
      (hasCreatedHome && !member.created && !otherHomes.some((home) => isInside(home, target)));
    const inspectMember = Effect.fnUntraced(function* (
      member: Member,
    ): Effect.fn.Return<ProjectsEntry> {
      const entry = yield* inspect(member.projectsPath);
      return entry._tag === "link" && !mayFollow(member, entry.realPath)
        ? ({ _tag: "other", foreignLink: true } as const)
        : entry;
    });
    const entries = new Map<ProviderInstanceId, ProjectsEntry>();
    for (const member of members) {
      entries.set(member.instanceId, yield* inspectMember(member));
    }
    const entryOf = (member: Member) => entries.get(member.instanceId)!;
    const pickAnchor = (candidates: ReadonlyArray<Member>) => {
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
    const anchor = pickAnchor(members.filter((member) => !member.created)) ?? pickAnchor(members);

    const unlinkedAll = Effect.fnUntraced(function* (reason: string) {
      for (const member of members) yield* reportUnlinked(poolKey, member.instanceId, reason);
      return {
        poolKey,
        anchorInstanceId: null,
        linkedInstanceIds: [],
        changedInstanceIds: [],
        unlinkedInstanceIds: members.map((member) => member.instanceId),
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
    const sharedHomes = new Map<string, Effect.Success<ReturnType<typeof shareHome>>>();
    for (const member of ordered) {
      if (member === anchor) continue;
      const before = entryOf(member);
      if (leaving.has(member.home)) {
        unlinked.push(member.instanceId);
        yield* reportUnlinked(poolKey, member.instanceId, "linkedToOldPoolUntilRestart");
        continue;
      }
      if (member.created) {
        // Several instances can use one home; each of them has to hear that it changed.
        const shared =
          sharedHomes.get(member.home) ??
          (yield* shareHome(member, anchor, anchorProjects.value, when));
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
      unlinkedInstanceIds: unlinked,
    } satisfies ClaudeTranscriptPoolOverlay;
  });

  const ensure = Effect.fn("ClaudeTranscriptOverlay.ensure")(function* (
    when: "startup" | "running",
  ) {
    const snapshot = yield* Stream.runHead(registry.subscribe());
    if (Option.isNone(snapshot)) return [];
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) {
      yield* Effect.logWarning("Could not read provider settings to share Claude transcripts");
      return [];
    }
    const accounts = new Map(snapshot.value.accounts.map((entry) => [entry.key, entry]));
    const createdHomes = yield* realPath(path.join(stateDir, "accounts", "homes"));
    const pools = new Map<AccountPoolKey, Member[]>();
    for (const signIn of snapshot.value.signIns) {
      const account = accounts.get(signIn.accountKey);
      if (account?.provider !== "claudeAgent") continue;
      const home = yield* claudeHome(signIn.instanceId, current.value);
      if (home === null) continue;
      const realHome = Option.getOrNull(yield* realPath(home));
      const poolKey = effectivePoolKey(account);
      const member = {
        instanceId: signIn.instanceId,
        origin: signIn.origin,
        home,
        realHome,
        projectsPath: path.join(home, PROJECTS),
        created:
          Option.isSome(createdHomes) &&
          realHome !== null &&
          realHome !== createdHomes.value &&
          isInside(createdHomes.value, realHome),
      };
      const members = pools.get(poolKey);
      if (members) members.push(member);
      else pools.set(poolKey, [member]);
    }
    const results: ClaudeTranscriptPoolOverlay[] = [];
    for (const poolKey of [...pools.keys()].toSorted()) {
      const homes: PoolHomes = {
        members: pools.get(poolKey)!.toSorted(byInstanceId),
        otherPools: [...pools].flatMap(([key, others]) => (key === poolKey ? [] : others)),
      };
      const leaving = new Set<string>();
      const unlinkedHomes = new Set<string>();
      for (const member of homes.members) {
        if (!member.created) continue;
        const lostLogin = yield* removeLoginLinks(member, homes);
        const elsewhere = yield* linksElsewhere(member, homes);
        if (when === "running") {
          if (elsewhere.length > 0) leaving.add(member.home);
          continue;
        }
        if ((yield* leaveOldPool(member, elsewhere)) || lostLogin) unlinkedHomes.add(member.home);
      }
      const changed = homes.members.flatMap(({ home, instanceId }) =>
        unlinkedHomes.has(home) ? [instanceId] : [],
      );
      if (homes.members.length > 1) {
        const overlay = yield* overlayPool(poolKey, homes, leaving, when);
        results.push({
          ...overlay,
          changedInstanceIds: [...new Set([...overlay.changedInstanceIds, ...changed])],
        });
      } else if (changed.length > 0) {
        results.push({
          poolKey,
          anchorInstanceId: null,
          linkedInstanceIds: [],
          changedInstanceIds: changed,
          unlinkedInstanceIds: changed,
        });
      }
    }
    return results;
  }, lock.withPermit);

  return ClaudeTranscriptOverlay.of({ ensure });
});

export const layer = Layer.effect(ClaudeTranscriptOverlay, make).pipe(
  Layer.provide(ClaudePoolMemory.layer),
);
