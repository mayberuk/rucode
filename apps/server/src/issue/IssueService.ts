// A project bound to a standalone tracker (Linear) in settings lists it beside its git host's.
// References outside the project's own repositories (upstream and fork) may be read on the host,
// but every write must pass through requireWritable.
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Hash from "effect/Hash";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import { IssueOperationError, IssueTrackerKind, IssueUnavailableError, issueTrackerBindingScopes, type IssueTrackerAccountId, type IssueCandidates, type IssueCandidatesInput, type IssueCommentInput, type IssueCommentsPage, type IssueCommentsPageInput, type IssueCreateInput, type IssueCreateResult, type IssueDetail, type IssueDetailInput, type IssueError, type IssueListEntry, type IssueListInput, type IssueListProjectError, type IssueListResult, type IssueReactionInput, type IssueRef, type IssueScopeRef, type IssueSetStateInput, type IssueSummariesInput, type IssueSummary, type IssueTemplateList, type IssueTrackerSummary, type IssueTrackerProjectBinding, type IssueUpdateInput, type IssueSnapshotAttachment, type IssueSnapshotInput, type IssueSnapshotResult, type IssueSnapshotSkippedFile } from "@t3tools/contracts/issue";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import { IssueTrackerError, isStandaloneIssueTracker, type IssueInvolvementFilter, type IssueTrackerApi, type StandaloneIssueTrackerApi, type TrackerIssueDetail, type TrackerIssueLink, type TrackerAttachmentFile } from "@t3tools/source-control-core/server/IssueTracker";
import { asIssueTrackerAccount } from "@t3tools/source-control-core/server/IssueTrackerHost";
import { parseUrl } from "@t3tools/shared/url";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import {
  type ListSlice,
  mergeListSlices,
  parseResumePoint,
} from "../sourceControl/mergedListPage.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";
import * as FileSystem from "effect/FileSystem";
import * as Mime from "effect/http/Mime";
import * as Path from "effect/Path";
import { isProviderSendTurnSupportedImageMimeType, PROVIDER_SEND_TURN_MAX_FILE_BYTES, PROVIDER_SEND_TURN_MAX_IMAGE_BYTES, PROVIDER_SEND_TURN_MAX_TOTAL_IMAGE_BYTES } from "@t3tools/contracts/chatAttachment";
import { isGeneratedNoteKey, NOTES_HOST, NOTES_SCOPE, NOTES_TRACKER_KIND } from "@t3tools/issue-tracker-notes/server/driver";
import { attachmentFileExtension, createPendingAttachmentId, parseAttachmentUuid, parseThreadSegmentFromAttachmentId, PENDING_ATTACHMENT_THREAD_SEGMENT, resolveAttachmentPathById } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { inferImageExtension, SAFE_IMAGE_FILE_EXTENSIONS } from "../imageMime.ts";


const DEFAULT_LIST_LIMIT = 50;
const SCOPE_CONCURRENCY = 4;
// Every client polls linked issues; one shared read per window keeps them off the tracker's quota.
const DETAIL_CACHE_TTL = Duration.seconds(30);
const DETAIL_CACHE_CAPACITY = 512;

/** Equal by `key` alone, so the cache can run the read it carries on a miss. */
class DetailRead implements Equal.Equal {
  readonly key: string;
  readonly lookup: Effect.Effect<TrackerIssueDetail, IssueError>;
  constructor(key: string, lookup: Effect.Effect<TrackerIssueDetail, IssueError>) {
    this.key = key;
    this.lookup = lookup;
  }
  [Equal.symbol](that: unknown): boolean {
    return that instanceof DetailRead && that.key === this.key;
  }
  [Hash.symbol](): number {
    return Hash.string(this.key);
  }
}

/** One issue as one tracker account sees it; the host's credential is the server's own. */
function detailCacheKey(project: ProjectTrackerBinding, key: string, brief: boolean): string {
  return [project.tracker, project.requestHost, project.accountId ?? "", project.scope, key]
    .map((part) => part.toLowerCase())
    .concat(brief ? "brief" : [])
    .join(" ");
}

const interactive =
  <I, A>(call: (input: I) => Effect.Effect<A, IssueError>) =>
  (input: I) =>
    call(input).pipe(Effect.provideService(SourceControlRateLimit.Interactive, true));

const traced =
  <I, A>(operation: string, call: (input: I) => Effect.Effect<A, IssueError>) =>
  (input: I) =>
    call(input).pipe(Effect.withSpan(`IssueService.${operation}`));

/** A tracker may fail with no detail; the wire errors carry a non-empty one. */
export function trackerDetail(error: IssueTrackerError): string {
  return error.detail.trim() || "The issue tracker request failed.";
}

/** One project's resolved tracker: which driver, where it is served from, and its container. */
interface ProjectTrackerBinding {
  readonly tracker: IssueTrackerKind;
  readonly host: string;
  /** The host[:port] sent to the tracker driver; differs from `host` when an HTTP remote names a port. */
  readonly requestHost: string;
  readonly scope: string;
  /** The standalone tracker account the scope is read with; null for git hosts and first accounts. */
  readonly accountId: IssueTrackerAccountId | null;
}

/** A project the registry has a tracker for, ready to serve reads and writes. */
interface SupportedProject extends ProjectTrackerBinding {
  readonly project: OrchestrationProjectShell;
  readonly api: IssueTrackerApi;
}

/** An HTTP remote or web URL names its server's web host, port included. */
function httpRemoteHost(value: string | undefined): string | null {
  const url = value === undefined ? null : parseUrl(value);
  return url !== null && (url.protocol === "http:" || url.protocol === "https:")
    ? url.host.toLowerCase()
    : null;
}

/**
 * The git-host path of resolution: the tracker is the host's own, named like the remote's
 * provider kind. A fork reads its upstream and its own repository.
 */
function resolveGitHostBindings(
  project: OrchestrationProjectShell,
): ReadonlyArray<ProjectTrackerBinding> {
  const remoteHost =
    httpRemoteHost(project.repositoryIdentity?.webUrl) ??
    httpRemoteHost(project.repositoryIdentity?.locator.remoteUrl);
  return sourceControlDefinitions.issueBindings(project.repositoryIdentity).map((binding) => ({
    ...binding,
    requestHost:
      remoteHost !== null && remoteHost.startsWith(`${binding.host}:`) ? remoteHost : binding.host,
    tracker: IssueTrackerKind.make(binding.tracker),
    accountId: null,
  }));
}

function findStandaloneIssueUrl(trackers: ReadonlyArray<StandaloneIssueTrackerApi>, value: string) {
  const url = parseUrl(value);
  if (url === null) return null;
  for (const api of trackers) {
    const link = api.parseIssueUrl(url);
    if (link !== null) return { api, tracker: api.kind, link };
  }
  return null;
}

function bindingQualifier(project: ProjectTrackerBinding): ReadonlyArray<string> {
  return [
    ...(project.requestHost === project.host ? [] : [project.requestHost]),
    ...(project.accountId === null ? [] : [project.accountId]),
  ];
}

/** Lower case, so a scope keeps its cursor whichever project's spelling is read. Clients group by the leading host. */
function listCursorKey(project: ProjectTrackerBinding): string {
  return `${project.host} ${[...bindingQualifier(project), project.scope.toLowerCase()].join("/")}`;
}

function viewerKey(project: ProjectTrackerBinding): string {
  const qualifier = bindingQualifier(project).join("/");
  return qualifier.length === 0 ? project.host : `${project.host} ${qualifier}`;
}

function isTrackerUnusable(error: IssueTrackerError): boolean {
  return error.reason === "missing-tool" || error.reason === "unauthenticated";
}

function toIssueError(operation: string): (error: IssueTrackerError) => IssueError {
  return (error) =>
    isTrackerUnusable(error)
      ? new IssueUnavailableError({
          reason: error.reason === "missing-tool" ? "tool-missing" : "unauthenticated",
          tracker: error.tracker,
          cause: error,
        })
      : new IssueOperationError({
          operation,
          detail: trackerDetail(error),
          ...(error.reason === "not-found" || error.reason === "rate-limited"
            ? { reason: error.reason }
            : {}),
          ...(error.retryAt === undefined ? {} : { retryAt: error.retryAt }),
          cause: error,
        });
}

/** A key naming its team or project, like ENG-7; git hosts number their issues. */
const PREFIXED_KEY = /^[a-z][a-z0-9_]*-\d+$/i;

const isNotFound = (error: IssueError) =>
  error._tag === "IssueOperationError" && error.reason === "not-found";

const readOnly = (operation: string) =>
  new IssueOperationError({
    operation,
    reason: "read-only",
    detail:
      "This issue belongs to a repository outside the selected project and cannot be changed from here.",
  });

const NOTES_KIND = IssueTrackerKind.make(NOTES_TRACKER_KIND);

/** The file name an upload keeps in a note: one path segment, no control characters or leading dots. */
function uploadFileName(raw: string): string | null {
  const name = (raw.split(/[/\\]/u).at(-1) ?? "")
    .replace(/\p{Cc}/gu, "")
    .replace(/^[.\s]+/u, "")
    .trim();
  return name === "" ? null : name;
}

/** The key of a note named by its `file://` URL, which the tracker confirms against its own folder. */
function noteKeyOfFileUrl(value: string): string | null {
  const url = parseUrl(value);
  if (url === null || url.protocol !== "file:") return null;
  try {
    const file = decodeURIComponent(url.pathname).split("/").at(-1) ?? "";
    return file.endsWith(".md") && file.length > ".md".length ? file.slice(0, -".md".length) : null;
  } catch {
    return null;
  }
}

/**
 * Splits a note's files into those a message can carry and those it cannot, by the limits the
 * message's attachment schemas enforce, so a file that would fail the send is never copied.
 */
function partitionSendableFiles(files: ReadonlyArray<TrackerAttachmentFile>) {
  const sendable: TrackerAttachmentFile[] = [];
  const skipped: IssueSnapshotSkippedFile[] = [];
  let imageBytes = 0;
  for (const file of files) {
    const isImage = isProviderSendTurnSupportedImageMimeType(file.mimeType);
    const reason: IssueSnapshotSkippedFile["reason"] | null =
      file.sizeBytes === 0
        ? "empty"
        : isImage
          ? file.sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
            ? "image-too-large"
            : imageBytes + file.sizeBytes > PROVIDER_SEND_TURN_MAX_TOTAL_IMAGE_BYTES
              ? "images-total-too-large"
              : null
          : file.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES
            ? "file-too-large"
            : null;
    if (reason === null) {
      if (isImage) imageBytes += file.sizeBytes;
      sendable.push(file);
    } else {
      skipped.push({ name: file.name, sizeBytes: file.sizeBytes, reason });
    }
  }
  return { sendable, skipped };
}

const unsupported = (operation: string, what: string) =>
  new IssueOperationError({ operation, detail: `This tracker does not support ${what}.` });

export class IssueService extends Context.Service<
  IssueService,
  {
    readonly list: (
      input: IssueListInput & {
        /** Holds the merged list to `limit`, which otherwise bounds each scope. */
        readonly cutToLimit?: boolean;
      },
    ) => Effect.Effect<
      IssueListResult & {
        /** Scopes with more rows that `nextCursors` cannot reach. */
        readonly ended?: ReadonlyArray<{
          readonly projectId: ProjectId;
          readonly host: string;
          readonly scope: string;
        }>;
      },
      IssueError
    >;
    readonly summaries: (
      input: IssueSummariesInput,
    ) => Effect.Effect<ReadonlyArray<IssueSummary>, IssueError>;
<<<<<<< ours
    readonly detail: (input: IssueDetailInput) => Effect.Effect<IssueDetail, IssueError>;
    readonly attachmentFile: (ref: IssueRef, name: string) => Effect.Effect<string, IssueError>;
||||||| base
    readonly detail: (input: IssueDetailInput) => Effect.Effect<IssueDetail, IssueError>;
=======
    /** A `brief` detail may lack reactions, events and permissions, for a faster answer. */
    readonly detail: (
      input: IssueDetailInput & { readonly brief?: boolean },
    ) => Effect.Effect<IssueDetail, IssueError>;
>>>>>>> theirs
    readonly linkMetadata: (input: IssueRef) => Effect.Effect<TrackerIssueLink, IssueError>;
    readonly comments: (
      input: IssueCommentsPageInput,
    ) => Effect.Effect<IssueCommentsPage, IssueError>;
    readonly templates: (input: IssueScopeRef) => Effect.Effect<IssueTemplateList, IssueError>;
    readonly candidates: (
      input: IssueCandidatesInput,
    ) => Effect.Effect<IssueCandidates, IssueError>;
    readonly create: (input: IssueCreateInput) => Effect.Effect<IssueCreateResult, IssueError>;
    /**
     * The issue as it is now, with each attachment copied into the pending attachment store under a
     * fresh id, so the message that carries it owns files the issue can no longer change.
     */
    readonly snapshot: (
      input: IssueSnapshotInput,
    ) => Effect.Effect<IssueSnapshotResult, IssueError>;
    readonly comment: (input: IssueCommentInput) => Effect.Effect<void, IssueError>;
    readonly update: (input: IssueUpdateInput) => Effect.Effect<void, IssueError>;
    readonly setState: (input: IssueSetStateInput) => Effect.Effect<void, IssueError>;
    readonly react: (input: IssueReactionInput) => Effect.Effect<void, IssueError>;
    /**
     * The tracker and container a project's own issues live in: the bound `scope` when named, else
     * the one `key`'s prefix names, else the project's default.
     */
    readonly projectScope: (
      projectId: ProjectId,
      select?: { readonly key?: string | undefined; readonly scope?: string | undefined },
    ) => Effect.Effect<IssueScopeRef & { readonly host: string }, IssueError>;
    /**
     * Resolve through a matching project, preferring `preferredProjectId`; other scopes are read-only.
     * A standalone link with no project bound to its tracker resolves through `preferredProjectId`,
     * and must match the workspace in the issue's canonical URL from the connected tracker; that
     * read comes back as `issue`, so callers need not read it again.
     */
    readonly resolveUrl: (
      url: string,
      preferredProjectId?: ProjectId,
    ) => Effect.Effect<
      IssueRef & {
        readonly host: string;
        readonly writable: boolean;
        readonly issue?: IssueDetail;
      },
      IssueError
    >;
  }
>()("t3/issue/IssueService") {}

const make = Effect.gen(function* () {
  const registry = yield* IssueTrackerRegistry.IssueTrackerRegistry;
  const projects = yield* ProjectService.ProjectService;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const details = yield* Cache.makeWith((read: DetailRead) => read.lookup, {
    capacity: DETAIL_CACHE_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? DETAIL_CACHE_TTL : Duration.zero),
  });
  /** After a write, the next read must see it. */
  const invalidateDetail = (project: ProjectTrackerBinding, key: string) =>
    Effect.forEach(
      [false, true],
      (brief) =>
        Cache.invalidate(
          details,
          new DetailRead(detailCacheKey(project, key, brief), Effect.never),
        ),
      { discard: true },
    );

  const resolveStandaloneBindings = Effect.fn("IssueService.resolveStandaloneBindings")(function* (
    binding: IssueTrackerProjectBinding | undefined,
  ) {
    if (binding === undefined) return [];
    const api = yield* registry.get(binding.tracker);
    if (api === null || !isStandaloneIssueTracker(api)) return [];
    const host = api.standalone.host;
    const accountId = binding.accountId ?? null;
    return issueTrackerBindingScopes(binding).map((scope) => ({
      tracker: binding.tracker,
      host,
      requestHost: host,
      scope,
      accountId,
    }));
  });

  /** Every project has notes, after its real trackers so a default scope never lands there. */
  const notesBinding: ReadonlyArray<ProjectTrackerBinding> =
    (yield* registry.get(NOTES_KIND)) === null
      ? []
      : [{ tracker: NOTES_KIND, host: NOTES_HOST, scope: NOTES_SCOPE, accountId: null }];

  /**
   * Where a project's issues live: its bound standalone tracker, its git host's, or both, then
   * notes. The tracker bound in Settings leads, as the one the user chose for the project.
   */
  const resolveProjectTracker = (
    project: OrchestrationProjectShell,
    binding: IssueTrackerProjectBinding | undefined,
  ) =>
    (project.repositoryIdentity != null
      ? Effect.succeed(project.repositoryIdentity)
      : repositoryIdentities.resolve(project.workspaceRoot).pipe(Effect.orElseSucceed(() => null))
    ).pipe(
      Effect.zipWith(resolveStandaloneBindings(binding), (repositoryIdentity, standalone) => [
        ...standalone,
        ...resolveGitHostBindings({ ...project, repositoryIdentity }),
        ...notesBinding,
      ]),
    );

  const listProjects = (filter: {
    readonly projectId?: IssueListInput["projectId"];
    readonly excludeProjectIds?: IssueListInput["excludeProjectIds"];
    readonly host?: string | undefined;
    /** The link's `host:port`, for a host whose binding keeps its port. */
    readonly authority?: string | undefined;
  }) =>
    (filter.projectId === undefined
      ? projects.listShells()
      : projects.getShell(filter.projectId).pipe(Effect.map(Option.toArray))
    ).pipe(
      Effect.mapError(
        (cause) =>
          new IssueOperationError({
            operation: "listProjects",
            detail: "The project list could not be read.",
            cause,
          }),
      ),
      Effect.flatMap(
        Effect.fnUntraced(function* (allShells) {
          const shells = allShells.filter(
            (project) => !filter.excludeProjectIds?.includes(project.id),
          );
          if (shells.length === 0) return [];
          // One read per listing, not per project, and never cached so Settings changes apply.
          const bound = yield* bindings.list(filter.projectId).pipe(
            // A failed read is not an unbound project: that would list the git host's issues alone.
            Effect.mapError(
              (cause) =>
                new IssueOperationError({
                  operation: "listProjects",
                  detail: "The project's issue tracker binding could not be read.",
                  cause,
                }),
            ),
          );
          return yield* Effect.forEach(
            shells,
            (project) =>
              resolveProjectTracker(project, bound.get(project.id)).pipe(
                Effect.map((candidates) =>
                  candidates.map((candidate) => ({ project, ...candidate })),
                ),
              ),
            { concurrency: SCOPE_CONCURRENCY },
          );
        }),
      ),
      Effect.flatMap(
        Effect.fnUntraced(function* (bound) {
          const host = filter.host?.trim().toLowerCase();
          const supported: SupportedProject[] = [];
          const unimplemented = new Map<
            string,
            { tracker: IssueTrackerKind; projectIds: Set<ProjectId> }
          >();
          for (const candidate of bound.flat()) {
            if (
              host !== undefined &&
              candidate.host !== host &&
              candidate.host !== filter.authority
            )
              continue;
            const api = yield* registry.get(candidate.tracker);
            if (api === null) {
              const counted = unimplemented.get(candidate.host);
              if (counted === undefined)
                unimplemented.set(candidate.host, {
                  tracker: candidate.tracker,
                  projectIds: new Set([candidate.project.id]),
                });
              else counted.projectIds.add(candidate.project.id);
              continue;
            }
            supported.push({ ...candidate, api: asIssueTrackerAccount(api, candidate.accountId) });
          }
          return { supported, unimplemented };
        }),
      ),
    );

  /**
   * A project with no binding for a standalone tracker, the No project included, serves its
   * references with the environment's credential. The tracker decides what the account may change.
   */
  const requireStandaloneProject = (
    ref: IssueScopeRef,
    api: StandaloneIssueTrackerApi,
  ): Effect.Effect<SupportedProject & { readonly writable: boolean }, IssueError> => {
    const host = ref.host?.trim().toLowerCase();
    if (host !== undefined && host !== api.standalone.host) {
      return Effect.fail(new IssueUnavailableError({ reason: "tracker-unsupported" }));
    }
    return projects.getShell(ref.projectId).pipe(
      Effect.mapError(
        (cause) =>
          new IssueOperationError({
            operation: "listProjects",
            detail: "The project list could not be read.",
            cause,
          }),
      ),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new IssueUnavailableError({ reason: "tracker-unsupported" })),
          onSome: (project) =>
            Effect.succeed({
              project,
              api,
              // No binding names an account, so the tracker's first one serves.
              accountId: null,
              tracker: ref.tracker,
              host: api.standalone.host,
              requestHost: api.standalone.host,
              scope: ref.scope.trim(),
              writable: true,
            }),
        }),
      ),
    );
  };

  /**
   * The project whose checkout and credentials serve a reference, and whether the reference is
   * one of the project's own scopes. A reference naming another scope on the same tracker and
   * host is served by the project but marked read-only. A project with two trackers serves the
   * one the reference names, and one with no binding for a standalone tracker still serves it.
   */
  const requireProject = (
    ref: IssueScopeRef,
  ): Effect.Effect<SupportedProject & { readonly writable: boolean }, IssueError> =>
    listProjects({ projectId: ref.projectId }).pipe(
      Effect.flatMap(
        Effect.fnUntraced(function* ({ supported }) {
          const host = ref.host?.trim().toLowerCase();
          const onTracker = supported.filter((candidate) => candidate.tracker === ref.tracker);
          const api = yield* registry.get(ref.tracker);
          if (onTracker.length === 0 && api !== null && isStandaloneIssueTracker(api)) {
            return yield* requireStandaloneProject(ref, api);
          }
          const onHost = onTracker.filter(
            (candidate) =>
              host === undefined || candidate.host === host || candidate.requestHost === host,
          );
          const scope = ref.scope.trim();
          const own = onHost.find(
            (candidate) => candidate.scope.toLowerCase() === scope.toLowerCase(),
          );
          const served = own ?? onHost[0];
          if (served === undefined) {
            return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
          }
          return { ...served, scope, writable: own !== undefined };
        }),
      ),
    );

  const requireWritable = (ref: IssueScopeRef, operation: string) =>
    requireProject(ref).pipe(
      Effect.filterOrFail(
        (project) => project.writable,
        () => readOnly(operation),
      ),
    );

  const list: IssueService["Service"]["list"] = Effect.fn("IssueService.list")(function* (input) {
    if (Object.values(input.cursors ?? {}).some((cursor) => parseResumePoint(cursor) === null)) {
      return yield* new IssueOperationError({
        operation: "list",
        detail: "The list could not be carried on from where it left off.",
      });
    }
    // Trackers name every host so a client narrowed to one can switch to another; only the
    // narrowed host's scopes are read.
    const { supported, unimplemented } = yield* listProjects({
      projectId: input.projectId,
      excludeProjectIds: input.excludeProjectIds,
    });
    const host = input.host?.trim().toLowerCase();
    const limit = input.limit ?? DEFAULT_LIST_LIMIT;
    // Worktrees of one repository are separate projects, and every repository of an Azure
    // DevOps project shares its work items; read each scope once.
    const scopes = new Map<string, SupportedProject>();
    for (const project of supported) {
      if (host !== undefined && project.host !== host) continue;
      const key = listCursorKey(project);
      if (!scopes.has(key)) scopes.set(key, project);
    }
    const continuing = input.cursors;
    const viewers = new Map<string, string>();
    const trackers = new Map<string, IssueTrackerSummary>();
    const slices: ListSlice<IssueListEntry>[] = [];
    const errors: IssueListProjectError[] = [];
    const nextCursors: Record<string, string> = {};

    const involvement = input.involvement ?? "all";
    const sort = input.sort ?? "updated";
    // Only a narrowed listing compares against the signed-in account; `all` never reads it.
    const viewerRequests = new Map<string, Effect.Effect<string, IssueTrackerError>>();
    for (const project of involvement === "all" ? [] : scopes.values()) {
      const key = viewerKey(project);
      if (viewerRequests.has(key)) continue;
      const request = yield* Effect.cached(
        project.api
          .getViewer({ cwd: project.project.workspaceRoot, host: project.requestHost })
          .pipe(Effect.tap((viewer) => Effect.sync(() => viewers.set(key, viewer)))),
      );
      viewerRequests.set(key, request);
    }

    // Every project counts once, including worktrees of a scope read once below and forks.
    const counted = new Set<string>();
    for (const project of supported) {
      const countKey = `${project.host} ${project.project.id}`;
      if (counted.has(countKey)) continue;
      counted.add(countKey);
      const existing = trackers.get(project.host);
      trackers.set(
        project.host,
        existing === undefined
          ? {
              tracker: project.tracker,
              host: project.host,
              projectCount: 1,
              capabilities: project.api.capabilities,
              configured: true,
              detail: null,
            }
          : { ...existing, projectCount: existing.projectCount + 1 },
      );
    }
    // Accounts of one tracker share its host: the host is unusable only when every account read
    // failed for want of a tool or credential. Otherwise a failure stays its projects' error.
    const hostAccounts = new Map<string, Set<string>>();
    for (const project of scopes.values()) {
      const accounts = hostAccounts.get(project.host) ?? new Set();
      hostAccounts.set(project.host, accounts.add(viewerKey(project)));
    }
    const unusable = new Map<string, string>();
    const usable = new Set<string>();
    const recordFailure = (project: SupportedProject, failure: IssueTrackerError) => {
      if (isTrackerUnusable(failure)) unusable.set(viewerKey(project), trackerDetail(failure));
      else usable.add(project.host);
    };

    yield* Effect.forEach(
      scopes.values(),
      (project) =>
        Effect.gen(function* () {
          const key = listCursorKey(project);
          // A continuation names the scopes it wants; one not named has nothing to add.
          if (continuing !== undefined && continuing[key] === undefined) return;
          const from = parseResumePoint(continuing?.[key])!;
          const filter: Effect.Effect<IssueInvolvementFilter, IssueTrackerError> =
            involvement === "all"
              ? Effect.succeed({ involvement })
              : viewerRequests
                  .get(viewerKey(project))!
                  .pipe(Effect.map((viewer) => ({ involvement, viewer })));
          const page = yield* filter.pipe(
            Effect.flatMap((filter) =>
              project.api.listIssues({
                ...filter,
                cwd: project.project.workspaceRoot,
                host: project.requestHost,
                scope: project.scope,
                state: input.state,
                limit,
                query: input.query,
                labels: input.labels,
                assignee: input.assignee,
                sort,
                cursor: from.cursor,
                refresh: input.refresh,
              }),
            ),
            Effect.result,
          );
          if (page._tag === "Failure") {
            if (continuing?.[key] !== undefined) nextCursors[key] = continuing[key];
            recordFailure(project, page.failure);
            // A fork or a multi-team binding reads several scopes; the failure names its own.
            const forked = supported.some(
              (other) => other.project.id === project.project.id && other.scope !== project.scope,
            );
            errors.push({
              projectId: project.project.id,
              projectTitle: forked
                ? `${project.project.title} (${project.scope})`
                : project.project.title,
              message: trackerDetail(page.failure),
            });
            return;
          }
          usable.add(project.host);
          slices.push({
            key,
            from,
            rows: page.success.items.map((item) => ({
              ...item,
              tracker: project.tracker,
              host: project.host,
              scope: project.scope,
              projectId: project.project.id,
              projectTitle: project.project.title,
            })),
            nextCursor: page.success.nextCursor,
          });
        }),
      { concurrency: SCOPE_CONCURRENCY, discard: true },
    );

    for (const [host, accounts] of hostAccounts) {
      const details = [...accounts].map((account) => unusable.get(account));
      const existing = trackers.get(host);
      if (existing === undefined || usable.has(host) || details.includes(undefined)) continue;
      trackers.set(host, { ...existing, configured: false, detail: details[0] ?? null });
    }
    for (const [host, { tracker, projectIds }] of unimplemented) {
      trackers.set(host, {
        tracker,
        host,
        projectCount: projectIds.size,
        capabilities: null,
        configured: false,
        detail: "Issues cannot be browsed for this host yet.",
      });
    }
    const sortField = sort === "created" ? "createdAt" : "updatedAt";
    const parseSortTime = (iso: string) => {
      const time = Date.parse(iso);
      return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
    };
    const merged = mergeListSlices(slices, {
      limit: input.cutToLimit === true ? limit : undefined,
      idOf: (entry) => entry.key,
      compare: (a, b) => {
        const aTime = parseSortTime(a[sortField]);
        const bTime = parseSortTime(b[sortField]);
        if (aTime !== bTime) return bTime > aTime ? 1 : -1;
        return b[sortField].localeCompare(a[sortField]);
      },
    });
    Object.assign(nextCursors, merged.nextCursors);
    return {
      viewers: Object.fromEntries(viewers),
      trackers: [...trackers.values()],
      entries: merged.rows,
      errors,
      nextCursors,
      scopes: [...scopes.values()].map((project) => ({
        projectId: project.project.id,
        tracker: project.tracker,
        host: project.host,
        scope: project.scope,
      })),
      ...(merged.ended.length === 0
        ? {}
        : {
            ended: merged.ended.map((key) => {
              const { project, host, scope } = scopes.get(key)!;
              return { projectId: project.id, host, scope };
            }),
          }),
    };
  });

  const toDetail = (
    project: SupportedProject & { readonly writable: boolean },
    issue: TrackerIssueDetail,
  ): IssueDetail => ({
    ...issue,
    tracker: project.tracker,
    host: project.host,
    scope: project.scope,
    projectId: project.project.id,
    projectTitle: project.project.title,
    writable: project.writable,
    capabilities: project.api.capabilities,
  });

  /** Names and sizes only; a listing that fails leaves the issue readable without its files. */
  const listFiles = (
    project: SupportedProject,
    target: Parameters<IssueTrackerApi["getIssue"]>[0],
  ) => {
    const { listAttachments } = project.api;
    if (listAttachments === undefined || project.api.capabilities.attachments !== true) {
      return Effect.undefined;
    }
    return listAttachments(target).pipe(
      Effect.map((files) =>
        files.map(({ name, mimeType, sizeBytes }) => ({ name, mimeType, sizeBytes })),
      ),
      Effect.catch((error) =>
        Effect.logWarning("Could not list an issue's files.", { error }).pipe(Effect.as(undefined)),
      ),
    );
  };
  const summaries = Effect.fn("IssueService.summaries")(function* (input: IssueSummariesInput) {
    const project = yield* requireProject(input);
    const read = project.api.getIssueSummaries;
    if (!read) return yield* unsupported("summaries", "reading linked issues together");
    const { tracker, host, requestHost, scope } = project;
    const items = yield* read({
      cwd: project.project.workspaceRoot,
      host: requestHost,
      scope,
      keys: input.keys,
    }).pipe(Effect.mapError(toIssueError("summaries")));
    return items.map((item) => ({ ...item, tracker, host, scope }));
  });

  const detail: IssueService["Service"]["detail"] = (input) =>
    requireProject(input).pipe(
      Effect.tap((project) =>
        input.refresh === true ? invalidateDetail(project, input.key) : Effect.void,
      ),
      Effect.flatMap((project) => {
<<<<<<< ours
        const target = {
          cwd: project.project.workspaceRoot,
          host: project.host,
          scope: project.scope,
          key: input.key,
        };
        const read = project.api.getIssue(target).pipe(Effect.mapError(toIssueError("detail")));
        // A note is edited outside the app and a save writes the whole body back, so a cached read
        // would overwrite that edit with older text.
        const issue =
          project.tracker === NOTES_KIND
            ? read
            : Cache.get(details, new DetailRead(detailCacheKey(project, input.key), read));
        return issue.pipe(
          Effect.zipWith(listFiles(project, target), (found, attachments) => ({
            ...toDetail(project, found),
            ...(attachments === undefined ? {} : { attachments }),
          })),
        );
      }),
    );

  const attachmentFile: IssueService["Service"]["attachmentFile"] = Effect.fn(
    "IssueService.attachmentFile",
  )(function* (ref, name) {
    const project = yield* requireProject(ref);
    const { attachmentPath } = project.api;
    if (attachmentPath === undefined || project.api.capabilities.attachments !== true) {
      return yield* unsupported("attachmentFile", "attachment reads");
    }
    const target = {
      cwd: project.project.workspaceRoot,
      host: project.host,
      scope: project.scope,
      key: ref.key,
    };
    yield* project.api.getIssue(target).pipe(Effect.mapError(toIssueError("attachmentFile")));
    return yield* attachmentPath({ ...target, name }).pipe(
      Effect.mapError(toIssueError("attachmentFile")),
||||||| base
      Effect.flatMap((project) =>
        Cache.get(
          details,
          new DetailRead(
            detailCacheKey(project, input.key),
            project.api
              .getIssue({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
                key: input.key,
              })
              .pipe(Effect.mapError(toIssueError("detail"))),
          ),
        ).pipe(Effect.map((issue) => toDetail(project, issue))),
      ),
=======
        const read = (brief: boolean) =>
          new DetailRead(
            detailCacheKey(project, input.key, brief),
            project.api
              .getIssue({
                cwd: project.project.workspaceRoot,
                host: project.requestHost,
                scope: project.scope,
                key: input.key,
                brief,
              })
              .pipe(Effect.mapError(toIssueError("detail"))),
          );
        const whole = read(false);
        // A whole detail already here serves a brief one too.
        return (input.brief === true ? Cache.has(details, whole) : Effect.succeed(true)).pipe(
          Effect.flatMap((useWhole) => Cache.get(details, useWhole ? whole : read(true))),
          Effect.map((issue) => toDetail(project, issue)),
        );
      }),
>>>>>>> theirs
    );
  });

  const linkMetadata: IssueService["Service"]["linkMetadata"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) => {
        const read = project.api.getIssueLink ?? project.api.getIssue;
        return read({
          cwd: project.project.workspaceRoot,
          host: project.requestHost,
          scope: project.scope,
          key: input.key,
        }).pipe(
          Effect.map(({ title, url, displayKey }) => ({ title, url, displayKey })),
          Effect.mapError(toIssueError("detail")),
        );
      }),
    );

  const comments: IssueService["Service"]["comments"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) =>
        project.api
          .getComments({
            cwd: project.project.workspaceRoot,
            host: project.requestHost,
            scope: project.scope,
            key: input.key,
            cursor: input.cursor,
          })
          .pipe(Effect.mapError(toIssueError("comments"))),
      ),
    );

  const templates: IssueService["Service"]["templates"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) =>
        project.api.listTemplates === undefined || !project.api.capabilities.templates
          ? Effect.fail(unsupported("templates", "issue templates"))
          : project.api
              .listTemplates({
                cwd: project.project.workspaceRoot,
                host: project.requestHost,
                scope: project.scope,
              })
              .pipe(Effect.mapError(toIssueError("templates"))),
      ),
    );

  const candidates: IssueService["Service"]["candidates"] = (input) =>
    requireProject(input).pipe(
      Effect.flatMap((project) =>
        project.api.listCandidates === undefined ||
        !(project.api.capabilities.labels || project.api.capabilities.assignees)
          ? Effect.fail(unsupported("candidates", "labels or assignees"))
          : project.api
              .listCandidates({
                cwd: project.project.workspaceRoot,
                host: project.requestHost,
                scope: project.scope,
                ...(input.query?.trim() ? { query: input.query.trim() } : {}),
              })
              .pipe(Effect.mapError(toIssueError("candidates"))),
      ),
    );

  /**
   * A pending upload's file, or why the id cannot be used. The stored file is named for its id,
   * so the name the user gave it comes from `names`.
   */
  const resolvePendingUploads = (
    operation: "create" | "update",
    ids: ReadonlyArray<string>,
    names: ReadonlyArray<string>,
  ) => {
    if (names.length > 0 && names.length !== ids.length) {
      return Effect.fail(
        new IssueOperationError({
          operation,
          detail: "Each attachment needs exactly one file name.",
        }),
      );
    }
    return Effect.forEach(ids, (attachmentId, index) => {
      const filePath =
        parseAttachmentUuid(attachmentId) !== null &&
        parseThreadSegmentFromAttachmentId(attachmentId) === PENDING_ATTACHMENT_THREAD_SEGMENT
          ? resolveAttachmentPathById({ attachmentsDir, attachmentId })
          : null;
      if (filePath === null) {
        return Effect.fail(
          new IssueOperationError({
            operation,
            detail: `Attachment ${attachmentId} is not a pending upload, or it expired.`,
          }),
        );
      }
      const name = uploadFileName(names[index] ?? "") ?? path.basename(filePath);
      return Effect.succeed({
        name,
        mimeType: Option.getOrElse(Mime.getType(name), () => "application/octet-stream"),
        path: filePath,
      });
    });
  };

  const create: IssueService["Service"]["create"] = (input) =>
    requireWritable(input, "create").pipe(
<<<<<<< ours
      Effect.flatMap((project) => {
        if (project.api.create === undefined || !project.api.capabilities.create) {
          return Effect.fail(unsupported("create", "filing issues"));
        }
        const createInTracker = project.api.create;
        const attachmentIds = input.attachmentIds ?? [];
        if (attachmentIds.length > 0 && project.api.capabilities.attachments !== true) {
          return Effect.fail(unsupported("create", "attachments"));
        }
        return resolvePendingUploads("create", attachmentIds, input.attachmentNames ?? []).pipe(
          Effect.flatMap((attachments) =>
            createInTracker({
              cwd: project.project.workspaceRoot,
              host: project.host,
              scope: project.scope,
              title: input.title,
              body: input.body,
              labels: input.labels,
              assignees: input.assignees,
              repository: input.repository,
              attachments,
            }).pipe(Effect.mapError(toIssueError("create"))),
          ),
        );
      }),
||||||| base
      Effect.flatMap((project) =>
        project.api.create === undefined || !project.api.capabilities.create
          ? Effect.fail(unsupported("create", "filing issues"))
          : project.api
              .create({
                cwd: project.project.workspaceRoot,
                host: project.host,
                scope: project.scope,
                title: input.title,
                body: input.body,
                labels: input.labels,
                assignees: input.assignees,
              })
              .pipe(Effect.mapError(toIssueError("create"))),
      ),
=======
      Effect.flatMap((project) =>
        project.api.create === undefined || !project.api.capabilities.create
          ? Effect.fail(unsupported("create", "filing issues"))
          : project.api
              .create({
                cwd: project.project.workspaceRoot,
                host: project.requestHost,
                scope: project.scope,
                title: input.title,
                body: input.body,
                labels: input.labels,
                assignees: input.assignees,
              })
              .pipe(Effect.mapError(toIssueError("create"))),
      ),
>>>>>>> theirs
    );

  const snapshot: IssueService["Service"]["snapshot"] = Effect.fn("IssueService.snapshot")(
    function* (input) {
      const project = yield* requireProject(input);
      const { listAttachments } = project.api;
      if (listAttachments === undefined || project.api.capabilities.attachments !== true) {
        return yield* unsupported("snapshot", "attachments");
      }
      const target = {
        cwd: project.project.workspaceRoot,
        host: project.host,
        scope: project.scope,
        key: input.key,
      };
      // Not `detail`: its cache can serve a body up to half a minute old, and a snapshot is the
      // note as it is at send time.
      const issue = yield* project.api
        .getIssue(target)
        .pipe(Effect.mapError(toIssueError("snapshot")));
      const listed = yield* listAttachments(target).pipe(Effect.mapError(toIssueError("snapshot")));
      const { sendable, skipped } = partitionSendableFiles(listed);
      const copied: string[] = [];
      const attachments = yield* Effect.forEach(sendable, (file) =>
        Effect.gen(function* () {
          const imageExtension = inferImageExtension({
            mimeType: file.mimeType,
            fileName: file.name,
          });
          // Mirrors an upload: an image's id carries no extension and its file the inferred one.
          const kind: IssueSnapshotAttachment["kind"] =
            file.mimeType.startsWith("image/") &&
            file.mimeType !== "image/svg+xml" &&
            SAFE_IMAGE_FILE_EXTENSIONS.has(imageExtension)
              ? "image"
              : "file";
          const extension = kind === "image" ? imageExtension : attachmentFileExtension(file.name);
          const attachmentId = createPendingAttachmentId(kind === "file" ? extension : undefined);
          const destination = path.join(attachmentsDir, `${attachmentId}${extension}`);
          yield* fs.makeDirectory(attachmentsDir, { recursive: true });
          yield* fs.copyFile(file.path, destination);
          copied.push(destination);
          return {
            attachmentId,
            name: file.name,
            mimeType: file.mimeType,
            sizeBytes: file.sizeBytes,
            kind,
          } satisfies IssueSnapshotAttachment;
        }),
      ).pipe(
        Effect.onError(() =>
          Effect.forEach(copied, (copy) => fs.remove(copy, { force: true }).pipe(Effect.ignore), {
            discard: true,
          }),
        ),
        Effect.mapError(
          (cause) =>
            new IssueOperationError({
              operation: "snapshot",
              detail: "The attachments could not be copied.",
              cause,
            }),
        ),
      );
      return {
        title: issue.title,
        state: issue.state,
        repository: issue.repository ?? null,
        body: issue.body,
        url: issue.url,
        attachments,
        ...(skipped.length > 0 ? { skipped } : {}),
      };
    },
  );

  const comment: IssueService["Service"]["comment"] = (input) =>
    requireWritable(input, "comment").pipe(
      Effect.flatMap((project) => {
        if (input.body.trim().length === 0) {
          return Effect.fail(
            new IssueOperationError({ operation: "comment", detail: "A comment needs some text." }),
          );
        }
        if (input.audience === "internal" && project.api.capabilities.internalComments !== true) {
          return Effect.fail(unsupported("comment", "internal notes"));
        }
        return project.api.comment === undefined || !project.api.capabilities.comment
          ? Effect.fail(unsupported("comment", "comments"))
          : project.api
              .comment({
                cwd: project.project.workspaceRoot,
                host: project.requestHost,
                scope: project.scope,
                key: input.key,
                body: input.body,
                audience: input.audience,
              })
              .pipe(
                Effect.mapError(toIssueError("comment")),
                Effect.ensuring(invalidateDetail(project, input.key)),
              );
      }),
    );

<<<<<<< ours
  const update: IssueService["Service"]["update"] = Effect.fn("IssueService.update")(
    function* (input) {
      const project = yield* requireWritable(input, "update");
      const { capabilities } = project.api;
      const wantsWords =
        input.title !== undefined || input.body !== undefined || input.repository !== undefined;
      const wantsAttachments =
        input.addAttachmentIds !== undefined ||
        input.addAttachmentNames !== undefined ||
        input.removeAttachmentNames !== undefined;
      if (
        !wantsWords &&
        !wantsAttachments &&
        input.labels === undefined &&
        input.assignees === undefined
      ) {
        return yield* new IssueOperationError({
          operation: "update",
          detail: "Nothing to change.",
        });
      }
      if (wantsAttachments && capabilities.attachments !== true)
        return yield* unsupported("update", "attachments");
      if (project.api.update === undefined) return yield* unsupported("update", "edits");
      if (wantsWords && !capabilities.edit)
        return yield* unsupported("update", "editing the title or body");
      if (input.labels !== undefined && !capabilities.labels)
        return yield* unsupported("update", "labels");
      if (input.assignees !== undefined && !capabilities.assignees)
        return yield* unsupported("update", "assignees");
      const attachmentChanges = wantsAttachments
        ? {
            addAttachments: yield* resolvePendingUploads(
              "update",
              input.addAttachmentIds ?? [],
              input.addAttachmentNames ?? [],
            ),
            removeAttachmentNames: input.removeAttachmentNames,
          }
        : {};
      yield* project.api
        .update({
          cwd: project.project.workspaceRoot,
          host: project.host,
          scope: project.scope,
          key: input.key,
          title: input.title,
          body: input.body,
          labels: input.labels,
          assignees: input.assignees,
          repository: input.repository,
          ...attachmentChanges,
        })
        .pipe(
          Effect.mapError(toIssueError("update")),
          Effect.ensuring(invalidateDetail(project, input.key)),
        );
    },
  );
||||||| base
  const update: IssueService["Service"]["update"] = (input) =>
    requireWritable(input, "update").pipe(
      Effect.flatMap((project) => {
        const { capabilities } = project.api;
        const wantsWords = input.title !== undefined || input.body !== undefined;
        if (!wantsWords && input.labels === undefined && input.assignees === undefined) {
          return Effect.fail(
            new IssueOperationError({ operation: "update", detail: "Nothing to change." }),
          );
        }
        if (project.api.update === undefined) return Effect.fail(unsupported("update", "edits"));
        if (wantsWords && !capabilities.edit)
          return Effect.fail(unsupported("update", "editing the title or body"));
        if (input.labels !== undefined && !capabilities.labels)
          return Effect.fail(unsupported("update", "labels"));
        if (input.assignees !== undefined && !capabilities.assignees)
          return Effect.fail(unsupported("update", "assignees"));
        return project.api
          .update({
            cwd: project.project.workspaceRoot,
            host: project.host,
            scope: project.scope,
            key: input.key,
            title: input.title,
            body: input.body,
            labels: input.labels,
            assignees: input.assignees,
          })
          .pipe(
            Effect.mapError(toIssueError("update")),
            Effect.ensuring(invalidateDetail(project, input.key)),
          );
      }),
    );
=======
  const update: IssueService["Service"]["update"] = (input) =>
    requireWritable(input, "update").pipe(
      Effect.flatMap((project) => {
        const { capabilities } = project.api;
        const wantsWords = input.title !== undefined || input.body !== undefined;
        if (!wantsWords && input.labels === undefined && input.assignees === undefined) {
          return Effect.fail(
            new IssueOperationError({ operation: "update", detail: "Nothing to change." }),
          );
        }
        if (project.api.update === undefined) return Effect.fail(unsupported("update", "edits"));
        if (wantsWords && !capabilities.edit)
          return Effect.fail(unsupported("update", "editing the title or body"));
        if (input.labels !== undefined && !capabilities.labels)
          return Effect.fail(unsupported("update", "labels"));
        if (input.assignees !== undefined && !capabilities.assignees)
          return Effect.fail(unsupported("update", "assignees"));
        return project.api
          .update({
            cwd: project.project.workspaceRoot,
            host: project.requestHost,
            scope: project.scope,
            key: input.key,
            title: input.title,
            body: input.body,
            labels: input.labels,
            assignees: input.assignees,
          })
          .pipe(
            Effect.mapError(toIssueError("update")),
            Effect.ensuring(invalidateDetail(project, input.key)),
          );
      }),
    );
>>>>>>> theirs

  const setState: IssueService["Service"]["setState"] = (input) =>
    requireWritable(input, "setState").pipe(
      Effect.flatMap((project) => {
        if (project.api.setState === undefined)
          return Effect.fail(unsupported("setState", "changing an issue's state"));
        return project.api
          .setState({
            cwd: project.project.workspaceRoot,
            host: project.requestHost,
            scope: project.scope,
            key: input.key,
            state: input.state,
          })
          .pipe(
            Effect.mapError(toIssueError("setState")),
            Effect.ensuring(invalidateDetail(project, input.key)),
          );
      }),
    );

  const react: IssueService["Service"]["react"] = (input) =>
    requireWritable(input, "react").pipe(
      Effect.flatMap((project) =>
        project.api.setReaction === undefined || !project.api.capabilities.reactions
          ? Effect.fail(unsupported("react", "reactions"))
          : project.api
              .setReaction({
                cwd: project.project.workspaceRoot,
                host: project.requestHost,
                scope: project.scope,
                key: input.key,
                subjectId: input.subjectId,
                content: input.content,
                reacted: input.reacted,
              })
              .pipe(
                Effect.mapError(toIssueError("react")),
                Effect.ensuring(invalidateDetail(project, input.key)),
              ),
      ),
    );

  const projectScope: IssueService["Service"]["projectScope"] = Effect.fn(
    "IssueService.projectScope",
  )(function* (projectId, select) {
    const { supported } = yield* listProjects({ projectId });
    if (supported.length === 0) {
      return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
    }
    const named = select?.scope?.trim().toLowerCase();
    const key = select?.key?.trim();
    const prefix = key?.toLowerCase();
    const prefixed = key !== undefined && PREFIXED_KEY.test(key);
    // Notes are bound last, so a note's key would otherwise land on the project's first tracker.
    // Notes leading means they are the only tracker, where a note named by hand can look prefixed.
    const noteBinding =
      prefix !== undefined && (isGeneratedNoteKey(prefix) || supported[0]?.tracker === NOTES_KIND)
        ? supported.find((candidate) => candidate.tracker === NOTES_KIND)
        : undefined;
    const own =
      named === undefined
        ? (supported.find((candidate) => prefix?.startsWith(`${candidate.scope.toLowerCase()}-`)) ??
          noteBinding ??
          (prefixed
            ? supported.find((candidate) => registry.standaloneKinds.includes(candidate.tracker))
            : supported[0]))
        : supported.find((candidate) => candidate.scope.toLowerCase() === named);
    if (own === undefined && named === undefined) {
      return yield* new IssueOperationError({
        operation: "scope",
        reason: "not-found",
        detail: `This project does not track ${key}. Name the project bound to its team, or pass the issue's URL.`,
      });
    }
    if (own === undefined) {
      return yield* new IssueOperationError({
        operation: "scope",
        reason: "not-found",
        detail: `This project does not track ${select?.scope?.trim()}. Use one of: ${[...new Set(supported.map((candidate) => candidate.scope))].join(", ")}.`,
      });
    }
    return { projectId, tracker: own.tracker, host: own.host, scope: own.scope };
  });

  /** A host whose hostname does not name it, such as GitHub Enterprise Server, is vouched for by a project on it. */
  const parseOnProjectHost = (value: string) => {
    const url = parseUrl(value);
    if (url === null) return Effect.succeed(null);
    return listProjects({ host: url.hostname, authority: url.host.toLowerCase() }).pipe(
      Effect.map(({ supported }) => {
        for (const project of supported) {
          const parsed = sourceControlDefinitions.parseIssueUrl(
            value,
            SourceControlProviderKind.make(project.tracker),
          );
          if (parsed !== null) return parsed;
        }
        return null;
      }),
    );
  };

  /** A note's own `file://` URL, which only the notes tracker can vouch for: it names its folder. */
  const resolveNoteUrl = Effect.fn("IssueService.resolveNoteUrl")(function* (
    url: string,
    key: string,
    preferredProjectId: ProjectId | undefined,
  ) {
    const { supported } = yield* listProjects({ projectId: preferredProjectId });
    const served = supported.find((candidate) => candidate.tracker === NOTES_KIND);
    if (served === undefined) {
      return yield* new IssueOperationError({
        operation: "resolveUrl",
        reason: "not-found",
        detail: "This is not a recognised issue URL.",
      });
    }
    const issue = yield* served.api
      .getIssue({
        cwd: served.project.workspaceRoot,
        host: served.host,
        scope: served.scope,
        key,
      })
      .pipe(Effect.mapError(toIssueError("resolveUrl")));
    if (parseUrl(issue.url)?.href !== parseUrl(url)?.href) {
      return yield* new IssueOperationError({
        operation: "resolveUrl",
        reason: "not-found",
        detail: "This file is not in the notes folder.",
      });
    }
    return {
      projectId: served.project.id,
      tracker: served.tracker,
      host: served.host,
      scope: served.scope,
      key,
      writable: true,
      issue: toDetail({ ...served, writable: true }, issue),
    };
  });

  const resolveUrl: IssueService["Service"]["resolveUrl"] = Effect.fn("IssueService.resolveUrl")(
    function* (url, preferredProjectId) {
      const noteKey = noteKeyOfFileUrl(url);
      if (noteKey !== null) return yield* resolveNoteUrl(url, noteKey, preferredProjectId);
      const recognized = sourceControlDefinitions.parseIssueUrl(url);
      const standalone =
        recognized === null ? findStandaloneIssueUrl(yield* registry.standalone, url) : null;
      const gitHost = recognized ?? (standalone === null ? yield* parseOnProjectHost(url) : null);
      const parsed =
        gitHost === null
          ? standalone
          : { tracker: IssueTrackerKind.make(gitHost.definition.kind), link: gitHost.link };
      if (parsed === null) {
        return yield* new IssueOperationError({
          operation: "resolveUrl",
          reason: "not-found",
          detail: "This is not a recognised issue URL.",
        });
      }
      const { tracker, link } = parsed;
      // A link names its server's port; a binding does only when its remote or web URL did.
      const authority = new URL(url).host.toLowerCase();
      const { supported } = yield* listProjects({ host: link.host, authority });
      const onHost = supported.filter((project) => project.tracker === tracker);
      const onAuthority = onHost.filter((project) => project.requestHost === authority);
      const onTracker = onAuthority.length > 0 ? onAuthority : onHost;
      const preferFirst = (projects: ReadonlyArray<SupportedProject>) =>
        projects.find((project) => project.project.id === preferredProjectId) ?? projects[0];
      const scope = link.scope.toLowerCase();
      const serve = (candidates: ReadonlyArray<SupportedProject>) => {
        const own =
          preferFirst(candidates.filter((project) => project.scope.toLowerCase() === scope)) ??
          preferFirst(
            candidates.filter(
              (project) => project.scope.toLowerCase() === gitHost?.link.scopeAlias,
            ),
          );
        const lender = own ?? preferFirst(candidates);
        if (lender === undefined) return null;
        const served = {
          ...lender,
          scope: own === undefined ? link.scope : lender.scope,
          writable: own !== undefined,
        };
        const resolved = {
          projectId: lender.project.id,
          tracker: lender.tracker,
          host: lender.host,
          scope: served.scope,
          key: link.key,
          writable: served.writable,
        };
        return { lender, served, resolved };
      };
      if (standalone === null) {
        const found = serve(onTracker);
        if (found === null) {
          return yield* new IssueOperationError({
            operation: "resolveUrl",
            detail: `No project in RuCode is on ${link.host}. Add any ${link.host} project to read its issues.`,
          });
        }
        return found.resolved;
      }
      // Team keys repeat across workspaces, and each account reaches one: try the accounts in
      // preference order, and keep the one whose canonical issue URL names the link's workspace.
      // The exact team before a fallback, as `serve` and the client resolver pick it.
      const exact = onTracker.filter((project) => project.scope.toLowerCase() === scope);
      const preferred = (projects: ReadonlyArray<SupportedProject>) => [
        ...projects.filter((project) => project.project.id === preferredProjectId),
        ...projects,
      ];
      const ordered = [...preferred(exact), ...preferred(onTracker)];
      const accounts = [...new Set(ordered.map((project) => project.accountId))];
      if (accounts.length === 0) {
        // No project is bound to the tracker: the caller's project, the No project included,
        // reads the link with the environment's credential.
        if (preferredProjectId === undefined) {
          return yield* new IssueUnavailableError({ reason: "tracker-unsupported" });
        }
        const served = yield* requireStandaloneProject(
          { projectId: preferredProjectId, tracker, scope: link.scope },
          standalone.api,
        );
        const issue = yield* served.api
          .getIssue({
            cwd: served.project.workspaceRoot,
            host: served.host,
            scope: link.scope,
            key: link.key,
          })
          .pipe(Effect.mapError(toIssueError("resolveUrl")));
        const canonicalUrl = parseUrl(issue.url);
        const canonical = canonicalUrl === null ? null : standalone.api.parseIssueUrl(canonicalUrl);
        if (canonical === null || canonical.workspace !== standalone.link.workspace) {
          return yield* new IssueOperationError({
            operation: "resolveUrl",
            reason: "not-found",
            detail: "This issue URL does not belong to the connected workspace.",
          });
        }
        return {
          projectId: served.project.id,
          tracker: served.tracker,
          host: served.host,
          scope: served.scope,
          key: link.key,
          writable: served.writable,
          issue: toDetail(served, issue),
        };
      }
      let failure: IssueError | null = null;
      for (const accountId of accounts) {
        const found = serve(onTracker.filter((project) => project.accountId === accountId));
        if (found === null) continue;
        const read = yield* found.lender.api
          .getIssue({
            cwd: found.lender.project.workspaceRoot,
            host: found.lender.host,
            scope: link.scope,
            key: link.key,
          })
          .pipe(Effect.mapError(toIssueError("resolveUrl")), Effect.result);
        if (read._tag === "Failure") {
          // Another workspace's account not having the key is a miss, not why the link failed.
          if (failure === null || isNotFound(failure)) failure = read.failure;
          continue;
        }
        const canonicalUrl = parseUrl(read.success.url);
        const canonical = canonicalUrl === null ? null : standalone.api.parseIssueUrl(canonicalUrl);
        if (canonical !== null && canonical.workspace === standalone.link.workspace) {
          return { ...found.resolved, issue: toDetail(found.served, read.success) };
        }
      }
      return yield* (
        failure ??
        new IssueOperationError({
          operation: "resolveUrl",
          reason: "not-found",
          detail: "This issue URL does not belong to the connected workspace.",
        })
      );
    },
  );

  return IssueService.of({
    list,
    summaries,
    detail: traced("detail", detail),
    attachmentFile,
    linkMetadata: traced("linkMetadata", linkMetadata),
    comments: traced("comments", comments),
    templates: traced("templates", templates),
    candidates: interactive(traced("candidates", candidates)),
    create: interactive(traced("create", create)),
    snapshot: interactive(snapshot),
    comment: interactive(traced("comment", comment)),
    update: interactive(update),
    setState: interactive(traced("setState", setState)),
    react: interactive(traced("react", react)),
    projectScope,
    resolveUrl,
  });
});

export const layer = Layer.effect(IssueService, make);
