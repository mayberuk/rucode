// oxlint-disable effecttsgo/node-builtin-import -- Ids come from node:crypto's synchronous randomUUID, and the OS temp root from node:os.
import type { EnvironmentId, IsoDateTime, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorError,
  GrantEntryId,
  CreationId,
  type Creation,
  type CreationTarget,
  type GrantAction,
  type GrantEntry,
  type GrantFacts,
  type GrantRequest,
  type GrantVerdict,
  PeerRestartStatus,
} from "@t3tools/contracts/coordinator";
import { evaluateGrant, normalizePath } from "@t3tools/shared/coordinator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { MCP_COMMAND_PREFIX } from "../mcp/threadAccess.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { PeerLinks } from "../peer/PeerLinks.ts";
import { PeerMcpClient } from "../peer/PeerMcpClient.ts";
import * as CoordinatorStore from "../persistence/CoordinatorStore.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import { candidateOf, isLaunchedAlone, lineageReason } from "./autoOversee.ts";
import { CoordinatorRegistry } from "./CoordinatorRegistry.ts";
import { FIRST_MERGE_REPOSITORIES, GRANT_SEED, MERGE_SEED } from "./grantSeed.ts";

export type GrantCaller =
  | { readonly kind: "person" }
  | { readonly kind: "thread"; readonly threadId: ThreadId };

/** What one environment answered, for the request that named it. */
export interface EnvironmentReading {
  readonly environmentId: EnvironmentId;
  readonly state: "self" | "idle" | "not-idle";
  /** What the link calls it; absent when nothing is linked under that id. */
  readonly label?: string;
}

type GrantEntryInput = Omit<GrantEntry, "id" | "updatedAt" | "retiredAt" | "usedToday"> & {
  readonly id?: GrantEntryId;
};

export class CoordinatorGrant extends Context.Service<
  CoordinatorGrant,
  {
    /** The seeded grant and every edit of it, retired entries included, in listing order. */
    readonly entries: Effect.Effect<ReadonlyArray<GrantEntry>, CoordinatorError>;
    /** With `record`, an allowed verdict counts one use; a refusal never does. */
    readonly check: (
      caller: GrantCaller,
      request: GrantRequest,
      record: boolean,
      reading?: EnvironmentReading,
    ) => Effect.Effect<GrantVerdict, CoordinatorError>;
    /**
     * Asks the environment a restart names, over the network. A caller that checks inside a
     * transaction reads this first and passes it to `check`.
     */
    readonly readNamedEnvironment: (
      caller: GrantCaller,
      request: GrantRequest,
    ) => Effect.Effect<EnvironmentReading | undefined, CoordinatorError>;
    /** Person only. Editing a retired entry brings it back. */
    readonly upsert: (
      caller: GrantCaller,
      input: GrantEntryInput,
    ) => Effect.Effect<GrantEntry, CoordinatorError>;
    /** Person only. The entry stays listed as retired, so the seed never runs again. */
    readonly retire: (
      caller: GrantCaller,
      id: GrantEntryId,
    ) => Effect.Effect<void, CoordinatorError>;
    /** Only the coordinator thread or a thread it oversees may record; the path must be one it could have made. */
    readonly recordCreation: (
      caller: GrantCaller,
      input: {
        readonly kind: Creation["kind"];
        readonly path: string;
        readonly threadId?: ThreadId;
      },
    ) => Effect.Effect<Creation, CoordinatorError>;
    /** Same callers as `recordCreation`. Call it once the delete has happened; an allowed check does not mark it. */
    readonly completeDeletion: (
      caller: GrantCaller,
      target: CreationTarget,
    ) => Effect.Effect<void, CoordinatorError>;
    readonly isOwnCreation: (target: CreationTarget) => Effect.Effect<boolean, CoordinatorError>;
  }
>()("t3/coordinator/CoordinatorGrant") {}

export const truncate = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;

export const storeFailed = (cause: CoordinatorStore.CoordinatorStoreError) =>
  new CoordinatorError({ reason: "store_failed", detail: truncate(cause.message, 500) });

export const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

/** The server's local midnight, which is when daily counts reset. */
export const startOfLocalDay = (now: Date): Date =>
  DateTime.toDateUtc(
    DateTime.startOf(DateTime.setZone(DateTime.makeUnsafe(now), DateTime.zoneMakeLocal()), "day"),
  );

const LISTING_LIMIT = 500;
const USES_LIMIT = 5000;
const LEDGER_LIMIT = 2000;

/** Lower case: a case-insensitive checkout resolves `Main` to `main`, so every branch comparison is too. */
const PROTECTED_BRANCHES = new Set(["main", "master", "head", "develop", "staging", "production"]);
const BRANCH_NAME = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;
/** `git update-ref -d refs/heads/main` and its short forms act on the branch they name. */
const REF_PREFIXES = ["refs/", "heads/", "remotes/"];

const acceptableBranch = (name: string): boolean => {
  const key = name.toLowerCase();
  return (
    BRANCH_NAME.test(name) &&
    !name.includes("..") &&
    !name.endsWith("/") &&
    !name.endsWith(".lock") &&
    !REF_PREFIXES.some((prefix) => key.startsWith(prefix)) &&
    !PROTECTED_BRANCHES.has(key)
  );
};

const hasParentSegment = (path: string): boolean =>
  path.replaceAll("\\", "/").split("/").includes("..");

const isAbsolutePath = (path: string): boolean => path.replaceAll("\\", "/").startsWith("/");

const listingRank = (entry: GrantEntry) => (entry.section === "without-asking" ? 0 : 1);

const make = Effect.gen(function* () {
  const store = yield* CoordinatorStore.CoordinatorStore;
  const registry = yield* CoordinatorRegistry;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const fileSystem = yield* FileSystem.FileSystem;
  const nodePath = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const home = yield* HostProcess.HomeDirectory;
  const workingDirectory = yield* HostProcess.WorkingDirectory;
  const peers = yield* PeerMcpClient;
  const links = yield* PeerLinks;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const isManagedWorktreePath = yield* makeIsManagedWorktreePath;

  const unreadable = (cause: ProjectionStore.ProjectionStoreV2Error) =>
    new CoordinatorError({ reason: "source_unreadable", detail: truncate(cause.message, 500) });

  const widenUneditedMerge = Effect.gen(function* () {
    const stored = yield* store.getRecord("grant-entry", MERGE_SEED.id);
    if (Option.isNone(stored)) return;
    const { body, createdAt } = stored.value;
    const repositories = body.limits.repositories ?? [];
    // Every edit, retirement and this update moves updatedAt, so none of them is overwritten later.
    const unedited = body.updatedAt === createdAt;
    const firstScope =
      repositories.length === FIRST_MERGE_REPOSITORIES.length &&
      FIRST_MERGE_REPOSITORIES.every((repository) => repositories.includes(repository));
    if (!unedited || !firstScope) return;
    const now = yield* nowIso;
    yield* store.putRecord({
      ...stored.value,
      updatedAt: now,
      body: { ...body, ...MERGE_SEED, updatedAt: now },
    });
  });

  const seed = Effect.gen(function* () {
    const existing = yield* store.listRecords({ kind: "grant-entry", limit: 1 });
    if (existing.length > 0) return yield* widenUneditedMerge;
    const now = yield* nowIso;
    for (const entry of GRANT_SEED) {
      yield* store.putRecord({
        kind: "grant-entry",
        id: entry.id,
        status: "active",
        threadId: null,
        createdAt: now,
        updatedAt: now,
        body: { ...entry, enabled: true, updatedAt: now, retiredAt: null, usedToday: 0 },
      });
    }
  });
  yield* store.inTransaction(seed).pipe(Effect.mapError(storeFailed));

  const usesToday = Effect.gen(function* () {
    const now = yield* DateTime.nowAsDate;
    const uses = yield* store.listRecords({
      kind: "grant-use",
      createdFrom: startOfLocalDay(now).toISOString(),
      limit: USES_LIMIT,
    });
    const counts = new Map<string, number>();
    for (const use of uses) counts.set(use.body.entryId, (counts.get(use.body.entryId) ?? 0) + 1);
    return counts;
  }).pipe(Effect.mapError(storeFailed));

  const entries = Effect.gen(function* () {
    const records = yield* store
      .listRecords({ kind: "grant-entry", limit: LISTING_LIMIT })
      .pipe(Effect.mapError(storeFailed));
    const counts = yield* usesToday;
    return records
      .map(({ body }): GrantEntry => ({ ...body, usedToday: counts.get(body.id) ?? 0 }))
      .toSorted(
        (left, right) =>
          listingRank(left) - listingRank(right) ||
          (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
      );
  });

  const requirePerson = (caller: GrantCaller) =>
    caller.kind === "person"
      ? Effect.void
      : Effect.fail(
          new CoordinatorError({
            reason: "grant_refused",
            detail: "only the person edits the grant",
          }),
        );

  const activeLinks = store.listLinks().pipe(
    Effect.map((links) => links.filter((link) => link.releasedAt === null)),
    Effect.mapError(storeFailed),
  );

  const realLocation = (target: string): Effect.Effect<string> =>
    fileSystem.realPath(target).pipe(
      Effect.catch(() => {
        const parent = nodePath.dirname(target);
        return parent === target
          ? Effect.succeed(target)
          : Effect.map(realLocation(parent), (real) =>
              nodePath.join(real, nodePath.basename(target)),
            );
      }),
    );

  const isStrictlyInside = (candidate: string, root: string) => {
    const relative = nodePath.relative(root, candidate);
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${nodePath.sep}`) &&
      !nodePath.isAbsolute(relative)
    );
  };

  /** The home directory, the server's checkout and everything above them are never deletable. */
  const isProtectedPath = (canonical: string) =>
    [home, config.cwd, workingDirectory].some((guarded) => {
      const normalized = normalizePath(guarded);
      return (
        canonical === "/" || normalized === canonical || normalized.startsWith(`${canonical}/`)
      );
    });

  const creatablePath = Effect.fn("CoordinatorGrant.creatablePath")(function* (
    kind: "worktree" | "folder",
    raw: string,
  ) {
    if (raw.trim() === "" || !isAbsolutePath(raw) || hasParentSegment(raw)) return null;
    const canonical = normalizePath(raw);
    if (isProtectedPath(canonical)) return null;
    if (kind === "worktree") return (yield* isManagedWorktreePath(canonical)) ? canonical : null;
    // A symlink inside the temporary directory must not lead out of it, so the real location decides.
    const root = yield* realLocation(NodeOS.tmpdir());
    const real = yield* realLocation(canonical);
    return isStrictlyInside(real, root) && !isProtectedPath(normalizePath(real)) ? canonical : null;
  });

  /**
   * A shell is the coordinator's while its link says so, or, before the ingest links it, while its
   * lineage does and the person did not create it. Anything unclear is the person's, and so is the
   * checkout of a thread launched on its own: Retry can bind a folder the person picked.
   */
  const belongsToPersonThread = Effect.fn("CoordinatorGrant.belongsToPersonThread")(function* (
    kind: CreationTarget["kind"],
    path: string,
  ) {
    const links = new Map(
      (yield* store.listLinks().pipe(Effect.mapError(storeFailed))).map((link) => [
        link.threadId,
        link,
      ]),
    );
    // A shell does not say who launched it, so the linked threads themselves are read.
    const launchedAlone = new Set<ThreadId>();
    for (const link of links.values()) {
      if (link.releasedAt !== null || link.reason !== "launched-by-coordinator") continue;
      const thread = yield* projections.findThread(link.threadId).pipe(Effect.mapError(unreadable));
      if (thread === null || isLaunchedAlone(thread)) launchedAlone.add(link.threadId);
    }
    const state = {
      coordinatorThreadId: yield* registry.coordinatorThreadId,
      coordinatorSince: yield* registry.coordinatorSince,
      linkOf: (threadId: ThreadId) => links.get(threadId),
      launchedAlone: (threadId: ThreadId) => launchedAlone.has(threadId),
    };
    const launchedByCoordinator = (shell: Parameters<typeof candidateOf>[0]) => {
      const link = links.get(shell.id);
      return link === undefined
        ? lineageReason(candidateOf(shell), state) === "launched-by-coordinator"
        : link.releasedAt === null && link.reason === "launched-by-coordinator";
    };
    const snapshot = yield* projections.getShellSnapshot().pipe(Effect.mapError(unreadable));
    const wanted =
      kind === "branch" ? path.toLowerCase() : normalizePath(yield* realLocation(path));
    // Deleting a folder also takes a checkout inside it, or a part of one around it.
    const sharesFiles = (checkout: string) =>
      checkout === wanted ||
      (kind === "folder" &&
        (isStrictlyInside(checkout, wanted) || isStrictlyInside(wanted, checkout)));
    for (const shell of [...snapshot.threads, ...snapshot.archivedThreads]) {
      const opens =
        kind === "branch"
          ? shell.branch?.toLowerCase() === wanted
          : shell.worktreePath !== null &&
            sharesFiles(normalizePath(yield* realLocation(shell.worktreePath)));
      if (!opens) continue;
      if (launchedAlone.has(shell.id) || !launchedByCoordinator(shell)) return true;
    }
    return false;
  });

  /**
   * Runs on every read as well as on record: a recorded path can later be swapped for a symlink, and
   * a thread the person owns can later open the same branch, worktree or folder.
   */
  const ownership = Effect.fn("CoordinatorGrant.ownership")(function* (
    kind: CreationTarget["kind"],
    path: string,
  ) {
    const canonical =
      kind === "branch" ? (acceptableBranch(path) ? path : null) : yield* creatablePath(kind, path);
    if (canonical === null) return { refusal: "unownable" } as const;
    if (yield* belongsToPersonThread(kind, canonical)) {
      return { refusal: "person-thread" } as const;
    }
    return { path: canonical } as const;
  });

  const ownable = (kind: CreationTarget["kind"], path: string) =>
    Effect.map(ownership(kind, path), (result) => "path" in result);

  const matchesCreation = Effect.fn("CoordinatorGrant.matchesCreation")(function* (
    target: CreationTarget,
  ) {
    const ledger = yield* store
      .listRecords({ kind: "creation", status: "live", limit: LEDGER_LIMIT })
      .pipe(Effect.mapError(storeFailed));
    if (target.kind !== "branch" && !isAbsolutePath(target.path)) return false;
    const key = (path: string) => (target.kind === "branch" ? path : normalizePath(path));
    const wanted = key(target.path);
    if (ledger.some(({ body }) => body.kind === target.kind && key(body.path) === wanted))
      return true;
    if (target.kind === "folder") return false;
    for (const link of yield* activeLinks) {
      if (link.reason !== "launched-by-coordinator") continue;
      if (link.workdir === null) continue;
      const thread = yield* projections.findThread(link.threadId).pipe(Effect.mapError(unreadable));
      if (thread === null || isLaunchedAlone(thread)) continue;
      if (
        target.kind === "branch"
          ? thread.branch === target.path
          : normalizePath(link.workdir) === wanted
      )
        return true;
    }
    return false;
  });

  const isOwnCreation = Effect.fn("CoordinatorGrant.isOwnCreation")(function* (
    target: CreationTarget,
  ) {
    if (target.path.trim() === "") return false;
    return (yield* matchesCreation(target)) && (yield* ownable(target.kind, target.path));
  });

  // The other server reports what its restart would cut off; anything short of that is not idle.
  const readNamedEnvironment = Effect.fn("CoordinatorGrant.readNamedEnvironment")(function* (
    caller: GrantCaller,
    request: GrantRequest,
  ) {
    if (request.action !== "restart-rucode" || request.environmentId === undefined) return;
    const { environmentId } = request;
    const reading = (state: EnvironmentReading["state"]) => ({ environmentId, state });
    if (environmentId === (yield* environment.getEnvironmentId)) return reading("self");
    const link = Option.flatten(yield* links.get(environmentId).pipe(Effect.option));
    const named = (state: EnvironmentReading["state"]) => ({
      ...reading(state),
      ...(Option.isSome(link) ? { label: link.value.label } : {}),
    });
    const modes =
      caller.kind === "person"
        ? ({ runtimeMode: "full-access", interactionMode: "default" } as const)
        : yield* projections.getThreadShell(caller.threadId).pipe(Effect.mapError(unreadable));
    if (modes === null) return named("not-idle");
    const status = yield* peers
      .call({
        environmentId,
        tool: "t3_environment_restart",
        arguments: { action: "status" },
        limits: { runtimeMode: modes.runtimeMode, interactionMode: modes.interactionMode },
        success: PeerRestartStatus,
      })
      .pipe(Effect.timeout("30 seconds"), Effect.option);
    const cutOff = Option.getOrUndefined(status)?.cutOff;
    return named(
      cutOff !== undefined && cutOff.blockers.length === 0 && cutOff.unreadable.length === 0
        ? "idle"
        : "not-idle",
    );
  });

  const gatherFacts = Effect.fn("CoordinatorGrant.gatherFacts")(function* (
    request: GrantRequest,
    reading: EnvironmentReading | undefined,
  ) {
    const facts: GrantFacts = {
      pendingWaits: 0,
      pendingSubagents: 0,
      runsMidStep: 0,
      ownCreation: false,
      overseenWorktrees: [],
    };
    switch (request.action) {
      case "restart-rucode": {
        const namedEnvironment =
          request.environmentId === undefined
            ? undefined
            : reading?.environmentId === request.environmentId
              ? reading.state
              : "not-idle";
        const named = namedEnvironment === undefined ? {} : { namedEnvironment };
        if (namedEnvironment !== undefined && namedEnvironment !== "self") {
          return { ...facts, ...named };
        }
        const records = yield* registry.records;
        // Restart checks include active subagents outside the coordinator's links.
        const subagentIds = yield* projections
          .listActiveSubagentThreadIds()
          .pipe(Effect.mapError(unreadable));
        const subagentShells = yield* Effect.forEach(subagentIds, (threadId) =>
          projections.getThreadShell(threadId).pipe(Effect.mapError(unreadable)),
        );
        const runs = yield* store
          .listDispatchRuns({ state: "open" })
          .pipe(Effect.mapError(storeFailed));
        return {
          ...facts,
          ...named,
          pendingWaits: records.filter((record) => {
            const kind = record.waitingOn.value?.kind;
            return kind === "background-work" || kind === "thread";
          }).length,
          pendingSubagents: subagentShells.filter((shell) => shell?.activeRunId != null).length,
          runsMidStep: runs.length,
        };
      }
      case "delete":
        return { ...facts, ownCreation: yield* isOwnCreation(request.target) };
      case "edit-files": {
        const links = yield* activeLinks;
        return {
          ...facts,
          overseenWorktrees: links.flatMap((link) => (link.workdir === null ? [] : [link.workdir])),
        };
      }
      case "raise-spend-ceiling": {
        const run = yield* projections
          .getThreadShell(request.run)
          .pipe(Effect.mapError(unreadable));
        // Any other name for the run would hide its earlier raises. A driver on a linked machine has
        // no thread here, so only the form of its id can be checked.
        if (run === null && !request.run.startsWith(MCP_COMMAND_PREFIX))
          return yield* new CoordinatorError({
            reason: "not_found",
            detail: `no thread ${request.run}; run is the driver's thread id`,
          });
        const uses = yield* store
          .listRecords({ kind: "grant-use", limit: USES_LIMIT })
          .pipe(Effect.mapError(storeFailed));
        return {
          ...facts,
          raisedFromUsd: uses
            .flatMap(({ body: { raise } }) => (raise?.run === request.run ? [raise.fromUsd] : []))
            .toReversed(),
        };
      }
      default:
        return facts;
    }
  });

  const markCreationDeleted = Effect.fn("CoordinatorGrant.markCreationDeleted")(function* (
    target: CreationTarget,
    now: IsoDateTime,
  ) {
    const ledger = yield* store.listRecords({
      kind: "creation",
      status: "live",
      limit: LEDGER_LIMIT,
    });
    for (const record of ledger) {
      const same =
        record.body.kind === target.kind &&
        (target.kind === "branch"
          ? record.body.path === target.path
          : normalizePath(record.body.path) === normalizePath(target.path));
      if (!same) continue;
      yield* store.putRecord({
        ...record,
        status: "deleted",
        updatedAt: now,
        body: { ...record.body, deletedAt: now },
      });
    }
  }, Effect.mapError(storeFailed));

  const recordUse = Effect.fn("CoordinatorGrant.recordUse")(function* (
    caller: GrantCaller,
    entryId: GrantEntryId,
    action: GrantAction,
    detail: Pick<CoordinatorStore.GrantUse, "environmentId" | "raise">,
  ) {
    const now = yield* nowIso;
    const threadId = caller.kind === "thread" ? caller.threadId : null;
    yield* store
      .putRecord({
        kind: "grant-use",
        id: `use_${NodeCrypto.randomUUID()}`,
        status: entryId,
        threadId,
        createdAt: now,
        updatedAt: now,
        body: {
          entryId,
          action,
          at: now,
          threadId,
          ...detail,
        },
      })
      .pipe(Effect.mapError(storeFailed));
  });

  const check = Effect.fn("CoordinatorGrant.check")(function* (
    caller: GrantCaller,
    request: GrantRequest,
    record: boolean,
    reading?: EnvironmentReading,
  ) {
    if (request.action === "delete" && request.target.kind === "worktree") {
      return {
        allowed: false,
        reason: "still-yours",
        entryId: null,
        needsCallCard: false,
      } satisfies GrantVerdict;
    }
    const all = yield* entries;
    const facts = yield* gatherFacts(
      request,
      reading ?? (yield* readNamedEnvironment(caller, request)),
    );
    const verdict = evaluateGrant(request, all, facts);
    if (record && verdict.allowed) {
      const entry = all.find((candidate) => candidate.id === verdict.entryId);
      const detail =
        request.action === "raise-spend-ceiling"
          ? { raise: { run: request.run, fromUsd: request.currentUsd, toUsd: request.newUsd } }
          : request.action === "restart-rucode" &&
              request.environmentId !== undefined &&
              facts.namedEnvironment !== "self"
            ? { environmentId: request.environmentId }
            : {};
      if (entry !== undefined) yield* recordUse(caller, entry.id, entry.action, detail);
    }
    return verdict;
  });

  const upsert = Effect.fn("CoordinatorGrant.upsert")(function* (
    caller: GrantCaller,
    input: GrantEntryInput,
  ) {
    yield* requirePerson(caller);
    const now = yield* nowIso;
    const { id: requestedId, ...fields } = input;
    const id = requestedId ?? GrantEntryId.make(`grant_${NodeCrypto.randomUUID()}`);
    const existing = yield* store.getRecord("grant-entry", id).pipe(Effect.mapError(storeFailed));
    if (requestedId !== undefined && Option.isNone(existing)) {
      return yield* new CoordinatorError({ reason: "not_found", detail: `no grant entry ${id}` });
    }
    const body: GrantEntry = { ...fields, id, updatedAt: now, retiredAt: null, usedToday: 0 };
    yield* store
      .putRecord({
        kind: "grant-entry",
        id,
        status: "active",
        threadId: null,
        createdAt: Option.match(existing, {
          onNone: () => now,
          onSome: (record) => record.createdAt,
        }),
        updatedAt: now,
        body,
      })
      .pipe(Effect.mapError(storeFailed));
    const counts = yield* usesToday;
    return { ...body, usedToday: counts.get(id) ?? 0 };
  });

  const retire = Effect.fn("CoordinatorGrant.retire")(function* (
    caller: GrantCaller,
    id: GrantEntryId,
  ) {
    yield* requirePerson(caller);
    const existing = yield* store.getRecord("grant-entry", id).pipe(Effect.mapError(storeFailed));
    if (Option.isNone(existing)) {
      return yield* new CoordinatorError({ reason: "not_found", detail: `no grant entry ${id}` });
    }
    if (existing.value.body.retiredAt !== null) return;
    const now = yield* nowIso;
    yield* store
      .putRecord({
        ...existing.value,
        status: "retired",
        updatedAt: now,
        body: { ...existing.value.body, retiredAt: now, updatedAt: now },
      })
      .pipe(Effect.mapError(storeFailed));
  });

  const requireCoordinatorSide = Effect.fn("CoordinatorGrant.requireCoordinatorSide")(function* (
    caller: GrantCaller,
  ) {
    const coordinatorThreadId = yield* registry.coordinatorThreadId;
    if (caller.kind === "thread" && coordinatorThreadId !== null) {
      if (caller.threadId === coordinatorThreadId) return;
      // A marked or dispatch thread is the person's own; only what the server launched may record.
      const ownThread = (yield* activeLinks).some(
        (link) =>
          link.threadId === caller.threadId &&
          link.overseerThreadId === coordinatorThreadId &&
          (link.reason === "launched-by-coordinator" || link.reason === "evidence-helper"),
      );
      if (ownThread) return;
    }
    return yield* new CoordinatorError({
      reason: "grant_refused",
      detail: "only the coordinator or a thread it launched records what it created",
    });
  });

  const recordCreation = Effect.fn("CoordinatorGrant.recordCreation")(function* (
    caller: GrantCaller,
    input: {
      readonly kind: Creation["kind"];
      readonly path: string;
      readonly threadId?: ThreadId;
    },
  ) {
    yield* requireCoordinatorSide(caller);
    const refusedPath = (detail: string) =>
      new CoordinatorError({ reason: "grant_refused", detail: truncate(detail, 500) });
    const owned = yield* ownership(input.kind, input.path);
    if ("refusal" in owned) {
      return yield* refusedPath(
        owned.refusal === "person-thread"
          ? `${input.path} belongs to a thread the coordinator did not launch`
          : `${input.path} is not a ${input.kind} the coordinator can own`,
      );
    }
    const recorded = owned.path;
    const ledger = yield* store
      .listRecords({ kind: "creation", status: "live", limit: LEDGER_LIMIT })
      .pipe(Effect.mapError(storeFailed));
    const known = ledger.find(
      ({ body }) =>
        body.kind === input.kind &&
        (input.kind === "branch" ? body.path : normalizePath(body.path)) === recorded,
    );
    if (known !== undefined) return known.body;
    const now = yield* nowIso;
    const creation: Creation = {
      id: CreationId.make(`made_${NodeCrypto.randomUUID()}`),
      kind: input.kind,
      path: recorded,
      threadId: input.threadId ?? null,
      createdAt: now,
      deletedAt: null,
    };
    yield* store
      .putRecord({
        kind: "creation",
        id: creation.id,
        status: "live",
        threadId: creation.threadId,
        createdAt: now,
        updatedAt: now,
        body: creation,
      })
      .pipe(Effect.mapError(storeFailed));
    return creation;
  });

  const completeDeletion = Effect.fn("CoordinatorGrant.completeDeletion")(function* (
    caller: GrantCaller,
    target: CreationTarget,
  ) {
    yield* requireCoordinatorSide(caller);
    yield* markCreationDeleted(target, yield* nowIso);
  });

  return {
    entries,
    check,
    readNamedEnvironment,
    upsert,
    retire,
    recordCreation,
    completeDeletion,
    isOwnCreation,
  };
});

export const layer = Layer.effect(CoordinatorGrant, make);
