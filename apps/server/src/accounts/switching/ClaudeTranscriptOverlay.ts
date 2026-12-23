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
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { resolveClaudeHomePath } from "../../provider/Drivers/ClaudeHome.ts";
import * as Settings from "../../serverSettings.ts";
import * as AccountRegistry from "../AccountRegistry.ts";

export interface ClaudeTranscriptPoolOverlay {
  readonly poolKey: AccountPoolKey;
  readonly anchorInstanceId: ProviderInstanceId | null;
  /** Instances other than the anchor whose `projects` resolves to the anchor's folder. */
  readonly linkedInstanceIds: ReadonlyArray<ProviderInstanceId>;
  /** The subset of `linkedInstanceIds` this call linked; their drivers hold a stale continuation key. */
  readonly newlyLinkedInstanceIds: ReadonlyArray<ProviderInstanceId>;
  /** Instances whose transcripts stay apart, so their switches use the summary handoff. */
  readonly unlinkedInstanceIds: ReadonlyArray<ProviderInstanceId>;
}

export class ClaudeTranscriptOverlay extends Context.Service<
  ClaudeTranscriptOverlay,
  {
    /**
     * Shares one `projects` folder among this machine's Claude account homes in each pool. The
     * only change it makes is a `projects` symlink where a home's entry is missing or an empty folder.
     */
    readonly ensure: () => Effect.Effect<ReadonlyArray<ClaudeTranscriptPoolOverlay>>;
  }
>()("t3/accounts/switching/ClaudeTranscriptOverlay") {}

const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const DEFAULT_CLAUDE_INSTANCE = defaultInstanceIdForDriver(CLAUDE_DRIVER);
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);

type ProjectsEntry =
  | { readonly _tag: "missing" }
  | { readonly _tag: "folder"; readonly realPath: string; readonly empty: boolean }
  | { readonly _tag: "link"; readonly realPath: string }
  | { readonly _tag: "other"; readonly foreignLink?: true };

interface Member {
  readonly instanceId: ProviderInstanceId;
  readonly origin: AccountSignInOrigin;
  readonly projectsPath: string;
}

const byInstanceId = (left: Member, right: Member) =>
  left.instanceId < right.instanceId ? -1 : left.instanceId > right.instanceId ? 1 : 0;

const make = Effect.gen(function* () {
  const registry = yield* AccountRegistry.AccountRegistry;
  const settings = yield* Settings.ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lock = yield* Semaphore.make(1);
  const reportedUnlinked = new Set<ProviderInstanceId>();

  const realPath = (target: string) => fs.realPath(target).pipe(Effect.option);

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

  const overlayPool = Effect.fnUntraced(function* (
    poolKey: AccountPoolKey,
    members: ReadonlyArray<Member>,
  ) {
    const memberHomes: string[] = [];
    for (const member of members) {
      const home = yield* realPath(path.dirname(member.projectsPath));
      if (Option.isSome(home)) memberHomes.push(home.value);
    }
    const insideMemberHome = (target: string) =>
      memberHomes.some((home) => {
        const relative = path.relative(home, target);
        return (
          relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
        );
      });
    // A link that leaves this pool's homes is another pool's folder, or none of ours: never follow it.
    const inspectMember = Effect.fnUntraced(function* (
      member: Member,
    ): Effect.fn.Return<ProjectsEntry> {
      const entry = yield* inspect(member.projectsPath);
      return entry._tag === "link" && !insideMemberHome(entry.realPath)
        ? ({ _tag: "other", foreignLink: true } as const)
        : entry;
    });
    const entries = new Map<ProviderInstanceId, ProjectsEntry>();
    for (const member of members) {
      entries.set(member.instanceId, yield* inspectMember(member));
    }
    const entryOf = (member: Member) => entries.get(member.instanceId)!;
    const holdingTranscripts = members.filter((member) => {
      const entry = entryOf(member);
      return entry._tag === "folder" && !entry.empty;
    });
    const anchor =
      holdingTranscripts.find((member) => member.origin === "adopted") ??
      holdingTranscripts[0] ??
      members.find((member) => entryOf(member)._tag !== "other");

    const unlinkedAll = Effect.fnUntraced(function* (reason: string) {
      for (const member of members) yield* reportUnlinked(poolKey, member.instanceId, reason);
      return {
        poolKey,
        anchorInstanceId: null,
        linkedInstanceIds: [],
        newlyLinkedInstanceIds: [],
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
    const newlyLinked: ProviderInstanceId[] = [];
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
    for (const member of ordered) {
      if (member === anchor) continue;
      const before = entryOf(member);
      const entry = before._tag === "link" ? yield* inspectMember(member) : before;
      if (
        (entry._tag === "folder" || entry._tag === "link") &&
        entry.realPath === anchorProjects.value
      ) {
        reportedUnlinked.delete(member.instanceId);
        linked.push(member.instanceId);
        if (before._tag === "link" && before.realPath !== anchorProjects.value) {
          newlyLinked.push(member.instanceId);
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
        newlyLinked.push(member.instanceId);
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
      newlyLinkedInstanceIds: newlyLinked,
      unlinkedInstanceIds: unlinked,
    } satisfies ClaudeTranscriptPoolOverlay;
  });

  const ensure = Effect.fn("ClaudeTranscriptOverlay.ensure")(function* () {
    const snapshot = yield* Stream.runHead(registry.subscribe());
    if (Option.isNone(snapshot)) return [];
    const current = yield* settings.getSettings.pipe(Effect.option);
    if (Option.isNone(current)) {
      yield* Effect.logWarning("Could not read provider settings to share Claude transcripts");
      return [];
    }
    const accounts = new Map(snapshot.value.accounts.map((entry) => [entry.key, entry]));
    const pools = new Map<AccountPoolKey, Member[]>();
    for (const signIn of snapshot.value.signIns) {
      const account = accounts.get(signIn.accountKey);
      if (account?.provider !== "claudeAgent") continue;
      const home = yield* claudeHome(signIn.instanceId, current.value);
      if (home === null) continue;
      const poolKey = effectivePoolKey(account);
      const member = {
        instanceId: signIn.instanceId,
        origin: signIn.origin,
        projectsPath: path.join(home, "projects"),
      };
      const members = pools.get(poolKey);
      if (members) members.push(member);
      else pools.set(poolKey, [member]);
    }
    const results: ClaudeTranscriptPoolOverlay[] = [];
    for (const poolKey of [...pools.keys()].toSorted()) {
      const members = pools.get(poolKey)!;
      if (members.length < 2) continue;
      results.push(yield* overlayPool(poolKey, members.toSorted(byInstanceId)));
    }
    return results;
  }, lock.withPermit);

  return ClaudeTranscriptOverlay.of({ ensure });
});

export const layer = Layer.effect(ClaudeTranscriptOverlay, make);
