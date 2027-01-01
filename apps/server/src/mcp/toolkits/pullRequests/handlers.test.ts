import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  GitRefName,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  CoordinatorError,
  type GrantEntry,
  GrantEntryId,
  type GrantRequest,
} from "@t3tools/contracts/coordinator";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { GitManagerError } from "@t3tools/contracts/git";
import type { OrchestrationProjectShell } from "@t3tools/contracts/orchestrationProject";
import type { OrchestrationV2ServerCommand as OrchestrationCommand } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  PullRequestOperationError,
  type PullRequestActionInput,
  type PullRequestActivity,
  type PullRequestDetail,
  type PullRequestDiffResult,
  type PullRequestListInput,
  type PullRequestRef,
  type PullRequestSubmitReviewInput,
  type PullRequestSummary,
  type PullRequestThreadComment,
} from "@t3tools/contracts/pullRequest";
import type { PullRequestReviewGuideResult } from "@t3tools/contracts/pullRequestReviewGuide";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { describe, expect, it } from "@effect/vitest";
import { evaluateGrant } from "@t3tools/shared/coordinator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { fakeSourceControlProvider } from "@t3tools/source-control-testing/fakeSourceControlDriver";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import type * as Tool from "effect/ai/Tool";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import {
  gitManagerTestLayer,
  pullRequestServiceTestLayer,
  type PullRequestTestThread,
  v2PullRequestThread,
} from "../../../../testkit/PullRequestFixtures.ts";
import { CoordinatorService } from "../../../coordinator/CoordinatorService.ts";
import * as GitManager from "../../../git/GitManager.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as PullRequestSyncReactor from "../../../orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as PullRequestReviewGuideService from "../../../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../../../pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../../../pullRequest/PullRequestWatchService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../../sourceControl/SourceControlProviderRegistry.ts";
import * as WorkspaceFolders from "../../../workspace/WorkspaceFolders.ts";
import * as McpClientInput from "../../McpClientInput.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as PullRequestsHandlers from "./handlers.ts";
import { PullRequestsToolkit } from "./tools.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
  inThread = true,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: inThread
    ? {
        threadId: THREAD_ID,
        providerSessionId: "provider-session-1",
        providerInstanceId: ProviderInstanceId.make("codex"),
      }
    : undefined,
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

function makeProject(
  repositoryIdentity: OrchestrationProjectShell["repositoryIdentity"] = {
    canonicalKey: "github.com/t3tools/t3code",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "git@github.com:T3Tools/T3Code.git",
    },
    provider: SourceControlProviderKind.make("github"),
    displayName: "T3Tools/T3Code",
    owner: "T3Tools",
    name: "T3Code",
  },
): OrchestrationProjectShell {
  return {
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace/project",
    defaultModelSelection: null,
    scripts: [],
    repositoryIdentity,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
  };
}

function makeThread(pullRequests: ReadonlyArray<ThreadPullRequestLink>): PullRequestTestThread {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-20T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    latestUserMessageAt: "2026-08-20T00:00:00.000Z",
  };
}

function makeLink(
  number: number,
  overrides: Partial<ThreadPullRequestLink> & {
    readonly headBranch?: string;
    readonly baseBranch?: string;
  } = {},
): ThreadPullRequestLink {
  const { headBranch, baseBranch, ...rest } = overrides;
  return {
    host: "github.com",
    repository: "t3tools/t3code",
    number,
    url: `https://github.com/t3tools/t3code/pull/${number}`,
    source: "manual",
    linkedAt: "2026-08-10T00:00:00.000Z",
    snapshot:
      headBranch === undefined
        ? null
        : {
            state: "open",
            title: `PR ${number}`,
            headBranch,
            baseBranch: baseBranch ?? "main",
            isDraft: false,
            updatedAt: null,
            syncedAt: "2026-08-27T00:00:00.000Z",
          },
    stack: null,
    ...rest,
  };
}

interface HarnessOptions {
  readonly thread?: PullRequestTestThread;
  readonly project?: OrchestrationProjectShell;
  readonly reject?: (command: OrchestrationCommand) => string | null;
  readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
  readonly pullRequests?: Partial<PullRequestService.PullRequestService["Service"]>;
  readonly git?: Partial<GitManager.GitManager["Service"]>;
  readonly managedPolicy?: Parameters<typeof ServerSettings.layerTest>[1];
  readonly resolveIdentity?: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]["resolve"];
  readonly forge?: Layer.Layer<
    | SourceControlHost.SourceControlHost
    | SourceControlProviderRegistry.SourceControlProviderRegistry,
    never,
    SourceControlProviderRegistry.SourceControlProviderRegistry
  >;
  readonly coordinator?: Layer.Layer<CoordinatorService>;
}

const NO_GUIDE: PullRequestReviewGuideResult = { guide: null, run: null, currentHeadSha: "head-1" };

const layerBaseSupport = WorkspaceFolders.layer.pipe(
  Layer.provideMerge(
    McpToolkitSupport.makeMcpTestBaseLayer({
      prefix: "t3-mcp-prs-",
      name: "mcp-pull-requests",
      environmentDescriptor: {
        environmentId: EnvironmentId.make("environment-1"),
        label: "Test",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0",
        capabilities: { repositoryIdentity: false },
      },
    }),
  ),
);

/** A forge the handlers cannot ask for a destination, so the checkout's own identity stands. */
const layerForgeWithoutDestination = Layer.effect(
  SourceControlProviderRegistry.SourceControlProviderRegistry,
  Effect.map(SourceControlProviderRegistry.SourceControlProviderRegistry, (real) =>
    SourceControlProviderRegistry.SourceControlProviderRegistry.of({
      ...real,
      resolveHandle: () =>
        Effect.succeed({ provider: fakeSourceControlProvider("unknown"), context: null }),
    }),
  ),
);

const makeHarness = Effect.fn("makePullRequestsToolkitHarness")(function* (
  options: HarnessOptions = {},
) {
  const realProjects = yield* ProjectService.ProjectService;
  const realOrchestrator = yield* Orchestrator.OrchestratorV2;
  const realThreads = yield* ThreadManagement.ThreadManagementService;
  const realIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const realWorkspaceFolders = yield* WorkspaceFolders.WorkspaceFolders;
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
  const guideRequests = yield* Ref.make<ReadonlyArray<PullRequestRef>>([]);
  const syncRequests = yield* Ref.make<ReadonlyArray<number>>([]);
  const thread = options.thread ?? makeThread([]);
  const project = options.project ?? makeProject();
  const dispatch: Orchestrator.OrchestratorV2Shape["dispatch"] = (command) =>
    Effect.gen(function* () {
      const rejection = options.reject?.(command) ?? null;
      if (rejection !== null)
        return yield* new Orchestrator.OrchestratorDispatchError({
          commandId: command.commandId,
          commandType: command.type,
          cause: rejection,
        });
      yield* Ref.update(commands, (recorded) => [...recorded, command]);
      return { sequence: 1, storedEvents: [] };
    });
  const layerDependencies = Layer.mergeAll(
    Layer.succeed(
      PullRequestSyncReactor.PullRequestSyncReactor,
      PullRequestSyncReactor.PullRequestSyncReactor.of({
        start: () => Effect.die("unused"),
        drain: Effect.void,
        requestSync: (key) => Ref.update(syncRequests, (recorded) => [...recorded, key.number]),
      }),
    ),
    Layer.succeed(
      PullRequestWatchService.PullRequestWatchService,
      PullRequestWatchService.PullRequestWatchService.of({
        setWatching: () => Effect.die("unused"),
      }),
    ),
    Layer.succeed(
      ProjectService.ProjectService,
      ProjectService.ProjectService.of({
        ...realProjects,
        getShell: () => Effect.succeedSome(project),
        listShells: () => Effect.succeed(options.projects ?? [project]),
      }),
    ),
    Layer.succeed(
      RepositoryIdentityResolver.RepositoryIdentityResolver,
      RepositoryIdentityResolver.RepositoryIdentityResolver.of({
        ...realIdentities,
        resolve:
          options.resolveIdentity ?? (() => Effect.succeed(project.repositoryIdentity ?? null)),
      }),
    ),
    options.forge ?? layerForgeWithoutDestination,
    options.coordinator ?? Layer.empty,
    Layer.succeed(
      PullRequestReviewGuideService.PullRequestReviewGuideService,
      PullRequestReviewGuideService.PullRequestReviewGuideService.of({
        get: () => Effect.succeed(NO_GUIDE),
        generate: (input) =>
          Ref.update(guideRequests, (recorded) => [...recorded, input]).pipe(
            Effect.as({
              ...NO_GUIDE,
              run: {
                _tag: "Running" as const,
                headSha: "head-1",
                startedAt: "2026-10-11T00:00:00.000Z",
              },
              started: true,
            }),
          ),
      }),
    ),
    Layer.succeed(
      Orchestrator.OrchestratorV2,
      Orchestrator.OrchestratorV2.of({
        ...realOrchestrator,
        getThreadShell: (id) =>
          Effect.succeed(id === thread.id ? v2PullRequestThread(thread) : null),
        dispatch,
      }),
    ),
    pullRequestServiceTestLayer({
      addressedProject: () => Effect.succeed(project),
      ...options.pullRequests,
    }),
    gitManagerTestLayer({
      pullRequestDetail: ({ reference }) =>
        options.pullRequests?.detail?.({ ...reference, allowStale: false }) ??
        Effect.die("pullRequests.detail is not mocked"),
      pullRequestRead: ({ reference, diff }) =>
        Effect.gen(function* () {
          const detail = yield* (
            options.pullRequests?.detail?.({
              ...reference,
              allowStale: false,
            }) ?? Effect.die("pullRequests.detail is not mocked")
          );
          const activity = yield* (
            options.pullRequests?.activity?.(reference, "conversation") ??
            Effect.die("pullRequests.activity is not mocked")
          );
          const diffResult =
            diff === undefined
              ? Option.none()
              : Option.some(
                  yield* (
                    options.pullRequests?.diff?.({
                      ...reference,
                      ...(diff.cursor === undefined ? {} : { cursor: diff.cursor }),
                    }) ?? Effect.die("pullRequests.diff is not mocked")
                  ),
                );
          return { detail, activity, diff: diffResult };
        }),
      hasReadyPullRequest: () => Effect.succeed(false),
      ...options.git,
    }),
    Layer.succeed(
      WorkspaceFolders.WorkspaceFolders,
      WorkspaceFolders.WorkspaceFolders.of({
        ...realWorkspaceFolders,
        forThread: () =>
          Effect.succeed({
            folders: (project.trackedFolders ?? []).map((folder) => ({
              name: folder.name,
              path: folder.path,
              isGitRepository: true,
            })),
            extraRoots: [],
          }),
      }),
    ),
    NodeServices.layer,
    ServerSettings.layerTest({}, options.managedPolicy),
    Layer.succeed(
      ThreadManagement.ThreadManagementService,
      ThreadManagement.ThreadManagementService.of({
        ...realThreads,
        getThreadShell: (id) =>
          Effect.succeed(
            id === thread.id
              ? {
                  ...v2PullRequestThread(thread),
                  activeRunId: RunId.make("run:pr-test"),
                  status: "running",
                }
              : McpToolAccessTestkit.liveThreadShell(id),
          ),
      }),
    ),
  );
  const toolkit = yield* PullRequestsToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(PullRequestsHandlers.layer).pipe(
        Layer.provide(layerDependencies),
      ),
    ),
  );
  const call = <Name extends keyof typeof PullRequestsToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["pull-requests"],
    inThread = true,
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof PullRequestsToolkit.tools)[Name]>,
      ),
      Effect.provideService(
        McpInvocationContext.McpInvocationContext,
        invocation(capabilities, inThread),
      ),
      Effect.provide(layerDependencies),
    );
  return { commands, guideRequests, syncRequests, call };
});

it.layer(layerBaseSupport)("pull requests toolkit", (it) => {
  describe("pull request toolkit handlers", () => {
    it.effect("refuses a credential without the pull-requests capability", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const error = yield* harness
          .call("list_thread_pull_requests", {}, ["preview"])
          .pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "McpCapabilityUnavailableError",
          capability: "pull-requests",
          threadId: THREAD_ID,
        });
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    );

    it.effect("asks a thread-less client for threadId only where the tool takes one", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const direct = yield* harness
          .call("pull_request_read", {}, ["pull-requests"], false)
          .pipe(Effect.flip);
        expect(direct.message).toBe(
          "This tool requires a RuCode thread: this MCP client is not running inside one.",
        );
        const threaded = yield* harness
          .call("list_thread_pull_requests", {}, ["pull-requests"], false)
          .pipe(Effect.flip);
        expect(threaded.message).toBe(
          "Pass threadId: this MCP client is not running inside a RuCode thread.",
        );
      }),
    );

    it.effect("links by URL with source agent on the token's thread", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const result = yield* harness.call("link_pull_request", {
          url: "https://github.com/T3Tools/T3Code/pull/123/files",
        });
        expect(result).toEqual({
          host: "github.com",
          repository: "t3tools/t3code",
          number: 123,
          url: "https://github.com/T3Tools/T3Code/pull/123/files",
          alreadyLinked: false,
        });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          {
            type: "thread.pull-request.link",
            threadId: THREAD_ID,
            host: "github.com",
            repository: "t3tools/t3code",
            number: 123,
            source: "agent",
          },
        ]);
      }),
    );

    it.effect.each([
      {
        url: "https://VCS.example.com/review/123456?view=files#comments",
        host: "vcs.example.com",
      },
      { url: "http://VCS.example.com:8080/review/123456", host: "vcs.example.com:8080" },
    ])(
      "preserves an unrecognised URL $url with an explicit repository and number",
      ({ url, host }) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({ project: makeProject(null) });
          const result = yield* harness.call("link_pull_request", {
            url,
            repository: "Team/Project",
            number: 123456,
            host: "ignored.example.com",
          });
          expect(result).toEqual({
            host,
            repository: "team/project",
            number: 123456,
            url,
            alreadyLinked: false,
          });
          expect(yield* Ref.get(harness.commands)).toMatchObject([
            { type: "thread.pull-request.link", host, repository: "team/project", url },
          ]);
        }),
    );

    it.effect("keeps recognised URL fields authoritative over explicit target fields", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const result = yield* harness.call("link_pull_request", {
          url: "https://github.com/T3Tools/T3Code/pull/123",
          host: "vcs.example.com",
          repository: "team/project",
          number: 456,
        });
        expect(result).toMatchObject({
          host: "github.com",
          repository: "t3tools/t3code",
          number: 123,
        });
      }),
    );

    it.effect("deduplicates and unlinks an unrecognised URL by its explicit key", () =>
      Effect.gen(function* () {
        const url = "https://vcs.example.com/review/123456";
        const harness = yield* makeHarness({
          thread: makeThread([
            makeLink(123456, { host: "vcs.example.com", repository: "team/project", url }),
          ]),
        });
        const input = { url, repository: "Team/Project", number: 123456 };
        expect(yield* harness.call("link_pull_request", input)).toMatchObject({
          alreadyLinked: true,
        });
        // Never watched, so the orchestrator is asked to claim it; it keeps the one link.
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.link", source: "agent" },
        ]);
        expect(yield* harness.call("unlink_pull_request", input)).toMatchObject({
          host: "vcs.example.com",
          repository: "team/project",
          number: 123456,
          wasLinked: true,
        });
      }),
    );

    it.effect.each([
      { url: "https://vcs.example.com/review/123456", repository: "team/project" },
      { url: "https://vcs.example.com/review/123456", number: 123456 },
      { url: "file:///review/123456", repository: "team/project", number: 123456 },
      { url: "https://github.com/team/project/issues/5", repository: "team/project", number: 5 },
      {
        url: "https://gitlab.acme.com/team/project/-/issues/5",
        repository: "team/project",
        number: 5,
      },
    ])("rejects an invalid or incomplete URL target %j", (input) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const error = yield* harness.call("link_pull_request", input).pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "PullRequestUrlInvalidError" });
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    );

    it.effect("rejects a non-PR URL on the project's own self-hosted forge", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          project: makeProject({
            canonicalKey: "code.acme.com/team/project",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@code.acme.com:team/project.git",
            },
            provider: SourceControlProviderKind.make("gitlab"),
            displayName: "team/project",
          }),
        });
        const error = yield* harness
          .call("link_pull_request", {
            url: "https://code.acme.com/team/project/-/issues/5",
            repository: "team/project",
            number: 5,
          })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "PullRequestUrlInvalidError" });
      }),
    );

    it.effect("builds the URL in the project host's own shape", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          project: makeProject({
            canonicalKey: "gitlab.com/group/sub/project",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@gitlab.com:group/sub/project.git",
            },
            provider: SourceControlProviderKind.make("gitlab"),
            displayName: "group/sub/project",
          }),
        });
        const result = yield* harness.call("link_pull_request", {
          repository: "group/sub/project",
          number: 42,
        });
        expect(result.url).toBe("https://gitlab.com/group/sub/project/-/merge_requests/42");
        expect(result.host).toBe("gitlab.com");
        const other = yield* harness.call("link_pull_request", {
          host: "gitlab.example.test",
          repository: "team/repo",
          number: 7,
        });
        expect(other.url).toBe("https://gitlab.example.test/team/repo/-/merge_requests/7");
        const onGitHub = yield* harness.call("link_pull_request", {
          host: "github.com",
          repository: "acme/web",
          number: 9,
        });
        expect(onGitHub.url).toBe("https://github.com/acme/web/pull/9");
      }),
    );

    it.effect("treats a duplicate link as alreadyLinked and refreshes its state", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(123)]),
          reject: (command) =>
            command.type === "thread.pull-request.link" ? "already linked" : null,
        });
        const result = yield* harness.call("link_pull_request", {
          url: "https://github.com/t3tools/t3code/pull/123",
        });
        expect(result.alreadyLinked).toBe(true);
        // regression: #58810 a settled thread's link kept the state it had at settle time
        expect(yield* Ref.get(harness.syncRequests)).toEqual([123]);
      }),
    );

    it.effect("unlinks a linked pull request and reports a missing one as wasLinked=false", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(5)]),
          reject: (command) =>
            command.type === "thread.pull-request.unlink" && command.number !== 5
              ? "not linked"
              : null,
        });
        const linked = yield* harness.call("unlink_pull_request", {
          repository: "t3tools/t3code",
          number: 5,
        });
        expect(linked).toEqual({
          host: "github.com",
          repository: "t3tools/t3code",
          number: 5,
          wasLinked: true,
          next: expect.stringContaining("settleThread:false"),
        });
        const missing = yield* harness.call("unlink_pull_request", {
          url: "https://github.com/t3tools/t3code/pull/9",
        });
        expect(missing.wasLinked).toBe(false);
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.unlink", number: 5 },
        ]);
      }),
    );

    it.effect("unlinks a PR named by number alone in the project's repository", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ thread: makeThread([makeLink(5)]) });
        expect(yield* harness.call("unlink_pull_request", { number: 5 })).toEqual({
          host: "github.com",
          repository: "t3tools/t3code",
          number: 5,
          wasLinked: true,
          next: expect.stringContaining("settleThread:false"),
        });
        expect(
          yield* harness
            .call("unlink_pull_request", { host: "gitlab.com", number: 5 })
            .pipe(Effect.flip),
        ).toMatchObject({ _tag: "PullRequestTargetIncompleteError" });
      }),
    );

    it.effect("unlinks a PR linked by URL when named by its Bitbucket web path", () =>
      Effect.gen(function* () {
        const url = "https://acme.test/bitbucket/projects/WEB/repos/shop/pull-requests/7";
        const project = makeProject({
          canonicalKey: "acme.test/web/shop",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://acme.test/bitbucket/scm/web/shop.git",
          },
          provider: SourceControlProviderKind.make("bitbucket-data-center"),
          displayName: "WEB/shop",
          webUrl: "https://acme.test/bitbucket/projects/WEB/repos/shop",
        });
        const linking = yield* makeHarness({ project });
        const { host, repository } = yield* linking.call("link_pull_request", { url });
        const harness = yield* makeHarness({
          project,
          thread: makeThread([{ ...makeLink(7), host, repository, url }]),
        });
        expect(
          yield* harness.call("unlink_pull_request", {
            repository: "bitbucket/projects/WEB/repos/shop",
            number: 7,
          }),
        ).toMatchObject({ host: "acme.test", repository: "web/shop", wasLinked: true });
      }),
    );

    it.effect("links several pull requests in one call", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([makeLink(1), { ...makeLink(2), source: "stack-dismissed" }]),
        });
        const url = (number: number) => `https://github.com/t3tools/t3code/pull/${number}`;
        const result = yield* harness.call("link_pull_requests", {
          urls: [url(1), url(2), url(3), url(3), "https://example.com/not-a-pr"],
        });
        expect(result).toEqual({
          linked: [{ host: "github.com", repository: "t3tools/t3code", numbers: [2, 3] }],
          alreadyLinked: [{ host: "github.com", repository: "t3tools/t3code", numbers: [1] }],
          linkedCount: 3,
          invalidUrls: ["https://example.com/not-a-pr"],
        });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.link", number: 2, source: "agent" },
          { type: "thread.pull-request.link", number: 3, source: "agent" },
          // Held but never watched, so the orchestrator is asked to claim it.
          { type: "thread.pull-request.link", number: 1, source: "agent" },
        ]);
        expect(yield* Ref.get(harness.syncRequests)).toEqual([1]);
      }),
    );

    it.effect("unlinks every visible pull request in the given states in one call", () =>
      Effect.gen(function* () {
        const withState = (number: number, state: "open" | "closed" | "merged") => {
          const link = makeLink(number, { headBranch: `branch-${number}` });
          return { ...link, snapshot: { ...link.snapshot!, state } };
        };
        const harness = yield* makeHarness({
          thread: makeThread([
            withState(1, "merged"),
            withState(2, "open"),
            withState(3, "closed"),
            makeLink(4),
            { ...withState(5, "merged"), source: "stack-dismissed" },
          ]),
        });
        const result = yield* harness.call("unlink_pull_requests", {
          states: ["closed", "merged"],
        });
        expect(result).toEqual({
          unlinked: [
            { host: "github.com", repository: "t3tools/t3code", state: "merged", numbers: [1] },
            { host: "github.com", repository: "t3tools/t3code", state: "closed", numbers: [3] },
          ],
          unlinkedCount: 2,
          remaining: 2,
        });
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.unlink", number: 1 },
          { type: "thread.pull-request.unlink", number: 3 },
        ]);
      }),
    );

    it.effect("lists visible links with host state and derived chain order", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: makeThread([
            makeLink(3, { headBranch: "feat-c", baseBranch: "feat-b", source: "agent" }),
            makeLink(1, { headBranch: "feat-a", baseBranch: "main", source: "created" }),
            makeLink(2, { headBranch: "feat-b", baseBranch: "feat-a", source: "agent" }),
            makeLink(9, { source: "stack-dismissed" }),
            makeLink(10),
          ]),
        });
        const result = yield* harness.call("list_thread_pull_requests", {});
        expect(result.pullRequests.map((entry) => entry.number)).toEqual([1, 2, 3, 10]);
        expect(result.pullRequests[2]).toEqual({
          host: "github.com",
          repository: "t3tools/t3code",
          number: 3,
          url: "https://github.com/t3tools/t3code/pull/3",
          source: "agent",
          watching: false,
          state: "open",
          title: "PR 3",
          headBranch: "feat-c",
          baseBranch: "feat-b",
          isDraft: false,
          stack: { kind: "derived", position: 3, size: 3 },
        });
        expect(result.pullRequests[3]).toMatchObject({
          number: 10,
          state: null,
          title: null,
          headBranch: null,
          stack: null,
        });
        expect(result.chains).toEqual([
          { kind: "derived", numbers: [1, 2, 3] },
          { kind: "derived", numbers: [10] },
        ]);
      }),
    );
  });

  describe("pull request guide tools", () => {
    it.effect(
      "writes guides through the project whose checkout is each pull request's repository",
      () =>
        Effect.gen(function* () {
          const other = {
            ...makeProject({
              canonicalKey: "github.com/acme/web",
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: "git@github.com:acme/web.git",
              },
              provider: SourceControlProviderKind.make("github"),
              displayName: "acme/web",
              owner: "acme",
              name: "web",
            }),
            id: ProjectId.make("project-web"),
          };
          // A fork's canonical key follows its upstream; its own repository is `origin`.
          const fork = {
            ...makeProject({
              canonicalKey: "github.com/acme/web",
              locator: {
                source: "git-remote",
                remoteName: "upstream",
                remoteUrl: "https://github.com/acme/web.git",
              },
              origin: {
                canonicalKey: "github.com/someone/web",
                remoteUrl: "https://github.com/someone/web.git",
              },
              provider: SourceControlProviderKind.make("github"),
              displayName: "acme/web",
              owner: "acme",
              name: "web",
            }),
            id: ProjectId.make("project-fork"),
          };
          const harness = yield* makeHarness({ projects: [makeProject(), other, fork] });
          const result = yield* harness.call("write_pull_request_guides", {
            pullRequests: [
              { url: "https://github.com/acme/web/pull/7" },
              { repository: "t3tools/t3code", number: 12 },
              { url: "https://github.com/someone/else/pull/1" },
              { url: "https://github.com/someone/web/pull/3" },
            ],
          });
          expect(
            result.guides.map((guide) => [guide.repository, guide.number, guide.outcome]),
          ).toEqual([
            ["acme/web", 7, "started"],
            ["t3tools/t3code", 12, "started"],
            ["someone/else", 1, "failed"],
            ["someone/web", 3, "started"],
          ]);
          expect(result.guides[2]?.detail).toContain("No project in this environment");
          expect(
            (yield* Ref.get(harness.guideRequests)).map((ref) => [ref.projectId, ref.number]),
          ).toEqual([
            ["project-web", 7],
            [PROJECT_ID, 12],
            ["project-fork", 3],
          ]);
        }),
    );
  });

  describe("source control tools", () => {
    const branchThread = {
      ...makeThread([]),
      worktreePath: "/workspace/worktree",
      branchPullRequest: {
        projectId: PROJECT_ID,
        repository: "t3tools/t3code",
        number: 42,
        url: "https://github.com/t3tools/t3code/pull/42",
      },
    };
    const makeSummary = (
      overrides: Partial<PullRequestSummary> & { readonly state: PullRequestSummary["state"] },
    ): PullRequestSummary => ({
      provider: SourceControlProviderKind.make("github"),
      projectId: PROJECT_ID,
      repository: "t3tools/t3code",
      number: 42,
      title: "Add tools",
      url: "https://github.com/t3tools/t3code/pull/42",
      headBranch: GitRefName.make("tools"),
      baseBranch: GitRefName.make("main"),
      updatedAt: "2026-08-02T00:00:00.000Z",
      ...overrides,
    });
    const detail: PullRequestDetail = {
      provider: SourceControlProviderKind.make("github"),
      capabilities: {
        artifacts: true,
        diff: true,
        comment: true,
        actions: ["merge", "close", "reopen", "enable-auto-merge"],
        mergeMethods: ["merge", "squash", "rebase"],
        search: true,
        review: {
          inlineComment: true,
          rangeComment: true,
          reply: true,
          resolve: true,
          verdicts: ["comment", "approve", "request-changes"],
        },
        reviewers: { request: true, listCandidates: true },
      },
      viewerPermissions: {
        actions: ["merge", "close", "reopen", "enable-auto-merge"],
        comment: true,
        resolve: true,
        verdicts: ["comment", "approve", "request-changes"],
        requestReviewers: true,
      },
      projectId: PROJECT_ID,
      projectTitle: "Project",
      workspaceRoot: "/workspace/project",
      repository: "t3tools/t3code",
      number: 42,
      title: "Add tools",
      body: "Adds tools.",
      url: "https://github.com/t3tools/t3code/pull/42",
      state: "open",
      isDraft: false,
      visibility: "private",
      author: null,
      headBranch: GitRefName.make("tools"),
      baseBranch: GitRefName.make("main"),
      headSha: "abc123",
      mergeability: "mergeable",
      additions: 1,
      deletions: 0,
      changedFiles: 1,
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-02T00:00:00.000Z",
      mergedAt: null,
      closedAt: null,
      labels: [],
      reviewers: [],
      mergeCapabilities: { merge: true, squash: true, rebase: true },
      checks: [
        { name: "CI", status: "success", description: null, url: null },
        { name: "Lint", status: "failure", description: "2 errors", url: null },
        { name: "E2E", status: "cancelled", description: null, url: null },
        { name: "Deploy", status: "pending", description: null, url: null },
        {
          name: "Approval",
          status: "action-required",
          description: null,
          url: null,
          placeholder: true,
        },
        { name: "Docs", status: "skipped", description: null, url: null },
        { name: "Preview", status: "neutral", description: null, url: null },
      ],
    };
    const reviewThread = (id: string, isResolved: boolean) => ({
      id,
      path: "a.ts",
      line: 1,
      side: "right" as const,
      isResolved,
      isOutdated: false,
      comments: [],
    });
    const activity: PullRequestActivity = {
      comments: [],
      commentCount: 0,
      commentsTruncated: false,
      reviewThreads: [reviewThread("open-thread", false), reviewThread("done-thread", true)],
      commits: [],
    };

    it.effect("reads the thread's branch PR compactly, adding only the sections asked", () =>
      Effect.gen(function* () {
        const asked: Array<PullRequestRef> = [];
        const edited = {
          id: "edited",
          author: null,
          body: "Review completed",
          createdAt: "2026-11-01T00:00:00Z",
          editedAt: "2026-11-01T00:03:00Z",
          url: null,
        };
        const meta = { type: "generic", commitSha: detail.headSha!, updatedAt: detail.updatedAt };
        const reports = [7, 8].map((number) => ({ ...meta, number, name: "Coverage" }));
        const body = "All lines covered";
        const preview = { author: null, markdown: body, body, truncated: false };
        const pages: number[] = [];
        const collapsed = `Over budget.<!-- run:1 -->\n<details><summary><img alt="Failed"> 2 checks</summary>${"row\n".repeat(200)}</details>`;
        const bot = { login: "reporter", name: null, avatarUrl: null, isBot: true };
        let reviewThreadsTruncated = false;
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            detail: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as(detail)),
            artifacts: ({ page, headSha }) => {
              expect(headSha).toBe(detail.headSha);
              pages.push(page);
              const rows = page === 1 ? [{ ...meta, number: 1, name: "Build" }] : reports;
              return Effect.succeed({
                items: rows.map((row) => ({ ...row, ...preview })),
                hasNextPage: page === 1,
              });
            },
            activity: () =>
              Effect.sync(() => ({
                ...activity,
                comments: [
                  { ...edited, kind: "issue-comment" as const, path: null, reviewState: null },
                  {
                    ...edited,
                    id: "reset",
                    kind: "review" as const,
                    path: null,
                    reviewState: "APPROVED",
                    approvalConfirmed: false,
                  },
                  ...[
                    { id: "status", author: bot, kind: "issue-comment" as const },
                    { id: "finding", author: bot, kind: "review" as const },
                    { id: "human", author: null, kind: "issue-comment" as const },
                  ].map((comment) => ({
                    ...edited,
                    ...comment,
                    body: collapsed,
                    path: null,
                    reviewState: null,
                  })),
                ],
                commentCount: 5,
                currentApprovers: [{ login: "julius", name: null, avatarUrl: null }],
                reviewThreads: activity.reviewThreads.map((thread) => ({
                  ...thread,
                  comments: [edited],
                })),
                reviewThreadsTruncated,
              })),
          },
        });
        const compact = yield* harness.call("pull_request_read", {});
        expect(compact).toMatchObject({
          visibility: "private",
          headSha: "abc123",
          checks: {
            passed: 1,
            skipped: 1,
            neutral: 1,
            pending: 1,
            failed: ["Lint", "E2E"],
            incomplete: true,
          },
          unresolvedThreads: 1,
        });
        expect(compact.body).toBeUndefined();
        expect(compact.checkRuns).toBeUndefined();
        expect(compact.conversation).toBeUndefined();
        expect(compact.unresolvedThreadsTruncated).toBeUndefined();
        const result = yield* harness.call("pull_request_read", { include: ["body", "threads"] });
        expect(asked[1]).toEqual({
          projectId: PROJECT_ID,
          host: "github.com",
          repository: "t3tools/t3code",
          number: 42,
          allowStale: false,
        });
        expect(result.body).toBe("Adds tools.");
        expect(result.checkRuns).toBeUndefined();
        expect(result.conversation?.comments).toBeUndefined();
        expect(result.conversation?.reviewThreads?.map((thread) => thread.id)).toEqual([
          "open-thread",
        ]);
        // Unfetched threads may be unresolved, so the compact count says it is partial.
        reviewThreadsTruncated = true;
        expect(yield* harness.call("pull_request_read", {})).toMatchObject({
          unresolvedThreads: 1,
          unresolvedThreadsTruncated: true,
        });
        const commentsOnly = yield* harness.call("pull_request_read", { include: ["comments"] });
        expect(commentsOnly.conversation?.truncated).toBe(false);
        expect(commentsOnly.conversation?.currentApprovers).toEqual(["julius"]);
        const timestamps = { createdAt: edited.createdAt, editedAt: edited.editedAt };
        expect(commentsOnly.conversation?.comments?.[0]).toMatchObject(timestamps);
        expect(
          commentsOnly.conversation?.comments?.find((comment) => comment.id === "reset"),
        ).toMatchObject({ reviewState: "APPROVED", approvalConfirmed: false });
        expect(result.conversation?.reviewThreads?.[0]?.comments[0]).toMatchObject(timestamps);
        // Only a bot's status report is shortened; its reviews and people's comments are not.
        const [status, ...whole] = commentsOnly.conversation!.comments!.slice(2);
        expect(status!.body).toBe(
          "Over budget.\n[Failed 2 checks: 865 characters left out, read with fullTextCursor]",
        );
        expect(whole).toMatchObject([{ body: collapsed }, { body: collapsed }]);
        const full = yield* harness.call("pull_request_read", { cursor: status!.fullTextCursor! });
        expect(full.conversation?.comments).toMatchObject([{ id: "status", body: collapsed }]);
        const open = yield* harness.call("pull_request_read", { include: ["checks"] });
        expect(open.checkRuns?.map((check) => check.name)).toEqual([
          "Lint",
          "E2E",
          "Deploy",
          "Approval",
        ]);
        const all = yield* harness.call("pull_request_read", {
          cursor: open.passedAndSkippedRunsCursor!,
        });
        expect(all.checkRuns).toHaveLength(detail.checks.length);
        expect(all.checkRuns?.slice(0, 2)).toEqual([
          { name: "CI", status: "success", url: null },
          { name: "Lint", status: "failure", description: "2 errors", url: null },
        ]);
        const threadsOnly = yield* harness.call("pull_request_read", { include: ["threads"] });
        expect(threadsOnly.conversation?.truncated).toBe(true);
        expect(pages).toEqual([]);
        const first = yield* harness.call("pull_request_read", { include: ["artifacts"] });
        const last = yield* harness.call("pull_request_read", {
          cursor: first.artifacts!.nextCursor!,
        });
        expect(last.artifacts).toEqual({ items: reports, nextCursor: null });
        const search = yield* harness.call("pull_request_read", { artifact: "Coverage" });
        const match = yield* harness.call("pull_request_read", {
          cursor: search.artifacts!.nextCursor!,
        });
        expect(match.artifacts?.items).toEqual([{ ...reports[0], body }]);
        expect(pages).toEqual([1, 2, 1, 2]);
      }),
    );

    it.effect("keeps a bot's open details blocks and shortens the collapsed ones in them", () =>
      Effect.gen(function* () {
        const collapsed = `<details class="open" open-x="1" title= open><summary>Log</summary>${"x".repeat(500)}</details>`;
        const body = ['<details class="files" open>', '<details title="1 < 2 > 0" open>']
          .map((tag) => `${tag}\nNeeds approval: **pkg/proxy/OWNERS**\n\n${collapsed}\n</details>`)
          .join("\n\n");
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            detail: () => Effect.succeed(detail),
            activity: () =>
              Effect.succeed({
                ...activity,
                comments: [
                  {
                    id: "status",
                    kind: "issue-comment",
                    author: { login: "prow", name: null, avatarUrl: null, isBot: true },
                    body,
                    createdAt: "2026-07-01T00:00:00Z",
                    url: null,
                    path: null,
                    reviewState: null,
                  },
                ],
                commentCount: 1,
              }),
          },
        });
        const read = yield* harness.call("pull_request_read", { include: ["comments"] });
        const marker = `[Log: ${collapsed.length} characters left out, read with fullTextCursor]`;
        expect(read.conversation?.comments?.[0]?.body).toBe(body.replaceAll(collapsed, marker));
      }),
    );

    it.effect("reads an Azure DevOps PR by number at its organization and project", () =>
      Effect.gen(function* () {
        const asked: Array<PullRequestRef> = [];
        const harness = yield* makeHarness({
          project: makeProject({
            canonicalKey: "dev.azure.com/contoso/project/_git/repo",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://contoso@dev.azure.com/contoso/project/_git/repo",
            },
            provider: SourceControlProviderKind.make("azure-devops"),
            displayName: "contoso/project/_git/repo",
            owner: "contoso",
            name: "repo",
          }),
          pullRequests: {
            detail: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as(detail)),
            activity: () => Effect.succeed(activity),
          },
        });
        const result = yield* harness.call("pull_request_read", { number: 123 });
        expect(result).toMatchObject({
          host: "dev.azure.com",
          repository: "contoso/project/_git/repo",
          number: 123,
          url: "https://dev.azure.com/contoso/project/_git/repo/pullrequest/123",
        });
        expect(asked).toMatchObject([
          { host: "dev.azure.com", repository: "contoso/project/_git/repo", number: 123 },
        ]);
      }),
    );

    it.effect("reads a linked PR by number, keeping a recognised project host", () =>
      Effect.gen(function* () {
        const asked: Array<PullRequestRef> = [];
        const linked = {
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 55282,
          url: "https://github.com/pingdotgg/t3code/pull/55282",
          source: "agent" as const,
          linkedAt: "2026-12-13T00:00:00Z",
          snapshot: null,
          stack: null,
        };
        const dismissed = {
          host: "github.com",
          repository: "other/repo",
          number: 55282,
          url: "https://github.com/other/repo/pull/55282",
          source: "stack-dismissed" as const,
          linkedAt: "2026-12-12T00:00:00Z",
          snapshot: null,
          stack: null,
        };
        const harness = yield* makeHarness({
          project: { ...makeProject(), repositoryIdentity: null },
          thread: makeThread([dismissed, linked]),
          pullRequests: {
            detail: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as(detail)),
            activity: () => Effect.succeed(activity),
          },
        });
        const byRepoAndNumber = yield* harness.call("pull_request_read", {
          repository: "pingdotgg/t3code",
          number: 55282,
        });
        expect(byRepoAndNumber).toMatchObject({
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 55282,
          url: linked.url,
        });
        const byNumberOnly = yield* harness.call("pull_request_read", { number: 55282 });
        expect(byNumberOnly).toMatchObject({
          host: "github.com",
          repository: "pingdotgg/t3code",
          number: 55282,
        });
        expect(asked).toMatchObject([
          { host: "github.com", repository: "pingdotgg/t3code", number: 55282 },
          { host: "github.com", repository: "pingdotgg/t3code", number: 55282 },
        ]);

        // A recognised project host wins over a link to the same repository and number elsewhere.
        const projectAsked: Array<PullRequestRef> = [];
        const onGitHub = yield* makeHarness({
          thread: makeThread([
            {
              ...linked,
              host: "gitlab.com",
              repository: "t3tools/t3code",
              url: "https://gitlab.com/t3tools/t3code/-/merge_requests/55282",
            },
          ]),
          pullRequests: {
            detail: (ref) => Effect.sync(() => projectAsked.push(ref)).pipe(Effect.as(detail)),
            activity: () => Effect.succeed(activity),
          },
        });
        yield* onGitHub.call("pull_request_read", { number: 55282 });
        expect(projectAsked).toMatchObject([
          { host: "github.com", repository: "t3tools/t3code", number: 55282 },
        ]);
      }),
    );

    it.effect("pages a long conversation and the PR list through the cursors they return", () =>
      Effect.gen(function* () {
        const comment = (body: string): PullRequestThreadComment => ({
          id: body.slice(0, 8),
          author: null,
          body,
          createdAt: "2026-11-01T00:00:00Z",
          url: null,
        });
        const long = (id: string) => ({
          ...reviewThread(id, false),
          comments: [comment("x".repeat(20_000))],
        });
        const listed: Array<PullRequestListInput> = [];
        let firstResolved = false;
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            detail: () => Effect.succeed(detail),
            activity: () =>
              Effect.sync(() => ({
                ...activity,
                reviewThreads: [
                  {
                    ...long("first"),
                    isResolved: firstResolved,
                    nextCommentsCursor: "later",
                  },
                  long("second"),
                  reviewThread("done-thread", true),
                ],
              })),
            threadComments: (input) =>
              Effect.succeed(
                input.cursor === "later"
                  ? { comments: [comment("reply")], nextCursor: null }
                  : { comments: [], nextCursor: null },
              ),
            list: (input) =>
              Effect.sync(() => listed.push(input)).pipe(
                Effect.as({
                  viewers: {},
                  providers: [],
                  entries: [],
                  errors: [],
                  truncated: input.cursors === undefined,
                  nextCursors: input.cursors === undefined ? { "t3tools/t3code": "page-2" } : {},
                }),
              ),
          },
        });
        const first = yield* harness.call("pull_request_read", { include: ["threads"] });
        expect(first.conversation?.reviewThreads).toMatchObject([
          { id: "first", moreComments: false, comments: [{}, { body: "reply" }] },
        ]);
        const cursor = first.conversation?.nextCursor;
        expect(cursor).toEqual(expect.any(String));
        // The agent resolves what it read; the next page still starts at the next thread.
        firstResolved = true;
        const second = yield* harness.call("pull_request_read", { cursor: cursor! });
        expect(second.conversation?.comments).toBeUndefined();
        expect(second.conversation?.reviewThreads?.map((thread) => thread.id)).toEqual(["second"]);
        expect(second.conversation?.nextCursor).toBeNull();
        // A cursor past the current end finishes instead of repeating an empty page.
        const stale = Base64Url.encode(
          JSON.stringify({ threads: 99, comments: null, includeResolved: false }),
        );
        const past = yield* harness.call("pull_request_read", { cursor: stale });
        expect(past.conversation).toMatchObject({ reviewThreads: [], nextCursor: null });

        const page = yield* harness.call("pull_request_list", {});
        yield* harness.call("pull_request_list", { cursor: page.nextCursor! });
        expect(listed.map((input) => input.cursors)).toEqual([
          undefined,
          { "t3tools/t3code": "page-2" },
        ]);
        const invalid = yield* harness
          .call("pull_request_read", { cursor: "not-a-cursor" })
          .pipe(Effect.flip);
        expect(invalid._tag).toBe("PullRequestCursorInvalidError");
      }),
    );

    it.effect("does not pass off unsearched PRs as matches on a host without text search", () =>
      Effect.gen(function* () {
        const listWith = Effect.fn(function* (searchesOnHost: boolean) {
          const harness = yield* makeHarness({
            thread: branchThread,
            pullRequests: {
              list: () =>
                Effect.succeed({
                  viewers: {},
                  providers: [
                    {
                      host: "dev.azure.com",
                      kind: SourceControlProviderKind.make("azure-devops"),
                      searchesOnHost,
                      actions: [],
                      projectCount: 1,
                      configured: true,
                      detail: null,
                    },
                  ],
                  entries: [
                    {
                      provider: SourceControlProviderKind.make("azure-devops"),
                      host: "dev.azure.com",
                      projectId: branchThread.projectId,
                      projectTitle: "Project",
                      repository: "org/project/repo",
                      number: 7,
                      title: "Unrelated change",
                      url: "https://dev.azure.com/org/project/_git/repo/pullrequest/7",
                      author: null,
                      headBranch: "unrelated",
                      baseBranch: "main",
                      state: "open",
                      isDraft: false,
                      mergeability: "unknown",
                      additions: 0,
                      deletions: 0,
                      createdAt: "2026-11-01T00:00:00Z",
                      updatedAt: "2026-11-01T00:00:00Z",
                      viewerReviewRequested: false,
                      labels: [],
                    },
                  ],
                  errors: [],
                  truncated: true,
                  nextCursors: {},
                }),
            },
          });
          return yield* harness.call("pull_request_list", { query: "TICKET-4711", limit: 1 });
        });
        // Dropping the row or saying the host did not search both satisfy this.
        expect(yield* listWith(false)).not.toEqual(yield* listWith(true));
      }),
    );

    it.effect("reads the branch PR's guide when the call names none", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ thread: branchThread });
        expect(yield* harness.call("read_pull_request_guide", {})).toMatchObject({
          repository: "t3tools/t3code",
          number: 42,
        });

        const none = yield* makeHarness();
        expect(yield* none.call("read_pull_request_guide", {}).pipe(Effect.flip)).toMatchObject({
          _tag: "PullRequestBranchHasNoneError",
        });

        // Unlinking and starting a run must not guess, and a client outside a thread has no branch.
        const unlink = yield* harness.call("unlink_pull_request", {}).pipe(Effect.flip);
        const outside = yield* harness
          .call("read_pull_request_guide", {}, ["pull-requests"], false)
          .pipe(Effect.flip);
        expect(outside.message).toBe(unlink.message);
        const { guides } = yield* harness.call("write_pull_request_guides", { pullRequests: [{}] });
        expect(guides).toMatchObject([{ outcome: "failed", detail: unlink.message }]);
        expect(yield* Ref.get(harness.commands)).toEqual([]);
        expect(yield* Ref.get(harness.guideRequests)).toEqual([]);
      }),
    );

    it.effect("reads the PR this thread opened before status sync reports it", () =>
      Effect.gen(function* () {
        const asked: Array<PullRequestRef> = [];
        const opened = (headBranch: string) =>
          makeHarness({
            thread: { ...makeThread([makeLink(43, { source: "created" })]), branch: "tools" },
            pullRequests: {
              summary: () =>
                Effect.succeed(
                  makeSummary({ state: "open", headBranch: GitRefName.make(headBranch) }),
                ),
              detail: (ref) => Effect.sync(() => asked.push(ref)).pipe(Effect.as(detail)),
              activity: () => Effect.succeed(activity),
            },
          });
        const harness = yield* opened("tools");
        yield* harness.call("pull_request_read", {});
        expect(asked).toMatchObject([{ number: 43 }]);

        // Before sync, the host says which branch it came from; another branch's is not this one.
        const moved = yield* opened("old");
        const unsynced = yield* moved.call("pull_request_read", {}).pipe(Effect.flip);
        expect(unsynced._tag).toBe("PullRequestBranchHasNoneError");

        // After a switch to another branch, the PR opened from the old one is not the branch's.
        const switched = yield* makeHarness({
          thread: {
            ...makeThread([makeLink(43, { source: "created", headBranch: "old" })]),
            branch: "new",
          },
        });
        const error = yield* switched
          .call("pull_request_update", { title: "New title" })
          .pipe(Effect.flip);
        expect(error._tag).toBe("PullRequestBranchHasNoneError");
      }),
    );

    it.effect("merges pinned to the head the agent checked", () =>
      Effect.gen(function* () {
        const actions: Array<PullRequestActionInput> = [];
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            runAction: (input) => Effect.sync(() => void actions.push(input)),
            summary: () => Effect.succeed(makeSummary({ state: "open" })),
          },
        });
        const result = yield* harness.call("pull_request_merge", {
          expectedHeadSha: "abc123",
          method: "squash",
          auto: true,
        });
        expect(result).toMatchObject({ number: 42, state: "open" });
        expect(actions).toMatchObject([
          {
            number: 42,
            action: "enable-auto-merge",
            expectedHeadSha: "abc123",
            mergeMethod: "squash",
          },
        ]);
      }),
    );

    it.effect("a settlement write defect never turns an accepted merge into a failed merge", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            runAction: () => Effect.succeed(makeSummary({ state: "merged" })),
          },
          reject: () => {
            throw new Error("Settlement write failed");
          },
        });
        const result = yield* harness.call("pull_request_merge", {
          expectedHeadSha: "abc123",
          settleThread: true,
        });
        expect(result.state).toBe("merged");
        expect(result.next).toContain("Do not merge again");
        expect(result.next).not.toContain("unsettle");
      }),
    );

    it.effect("a stack merge pins every open layer up to the PR", () =>
      Effect.gen(function* () {
        const actions: Array<PullRequestActionInput> = [];
        let landsStack = false;
        let lowerHead: string | undefined = "bbb";
        let targetHead = "stale";
        const layer = (number: number, state: "open" | "merged", headSha: string | undefined) => ({
          number,
          state,
          ...(headSha === undefined ? {} : { headSha }),
          headBranch: `layer-${number}`,
        });
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            mergeLandsStack: () => Effect.succeed(landsStack),
            stack: (_input, options) =>
              options?.bypassCache !== true
                ? Effect.die("a merge must not pin heads from the cache")
                : Effect.succeed({
                    id: "stack-1",
                    number: 7,
                    url: "https://github.com/acme/app/stacks/7",
                    base: "main",
                    layers: [
                      layer(40, "merged", "aaa"),
                      layer(41, "open", lowerHead),
                      layer(42, "open", targetHead),
                      layer(43, "open", "ddd"),
                    ],
                  }),
            runAction: (input) =>
              Effect.sync(() => {
                actions.push(input);
                return input.replyWithSummary ? makeSummary({ state: "merged" }) : undefined;
              }),
            summary: () => Effect.die("the merge was already confirmed"),
          },
        });
        const result = yield* harness.call("pull_request_merge", {
          expectedHeadSha: "ccc",
          stack: true,
          settleThread: false,
        });
        expect(result).toMatchObject({ number: 42, state: "merged" });
        expect(result.next).toBeUndefined();
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          {
            type: "thread.pull-request.merge-settlement",
            settleThread: false,
            pullRequests: [{ number: 41 }, { number: 42 }],
          },
        ]);
        expect(actions).toMatchObject([
          {
            number: 42,
            action: "merge",
            stackNumber: 7,
            expectedStackHeads: [
              { number: 41, headSha: "bbb" },
              { number: 42, headSha: "ccc" },
            ],
          },
        ]);
        const fullHead = "c0ffee1234567890abcdef1234567890abcdef12";
        targetHead = fullHead;
        yield* harness.call("pull_request_merge", { expectedHeadSha: "c0ffee1", stack: true });
        expect(actions[1]?.expectedStackHeads).toEqual([
          { number: 41, headSha: "bbb" },
          { number: 42, headSha: fullHead },
        ]);
        lowerHead = undefined;
        const unpinned = yield* harness
          .call("pull_request_merge", { expectedHeadSha: "ccc", stack: true })
          .pipe(Effect.flip);
        expect(unpinned._tag).toBe("PullRequestForgeError");
        expect(actions).toHaveLength(2);

        landsStack = true;
        yield* harness.call("pull_request_merge", {
          expectedHeadSha: fullHead,
          settleThread: false,
        });
        expect(actions[2]?.expectedStackHeads).toBeUndefined();
        expect((yield* Ref.get(harness.commands)).at(-1)).toMatchObject({
          pullRequests: [{ number: 41 }, { number: 42 }],
        });

        yield* harness.call("pull_request_merge", { expectedHeadSha: fullHead });
        expect((yield* Ref.get(harness.commands)).at(-1)).toMatchObject({
          settleThread: null,
          pullRequests: [{ number: 41 }, { number: 42 }],
        });
      }),
    );

    it.effect("re-running checks reopens a watch that saw its checks finish", () =>
      Effect.gen(function* () {
        const watch = {
          startedAt: "2026-08-20T00:00:00.000Z",
          headSha: "abc123",
          failedChecks: ["test"],
          passed: false,
          passedChecks: [],
          remarksThrough: "2026-08-20T00:00:00.000Z",
          remarkIds: [],
          conflicting: false,
          wakes: 0,
        };
        const rerun = (checksPending: boolean | undefined, reran: boolean) =>
          Effect.gen(function* () {
            const harness = yield* makeHarness({
              thread: {
                ...branchThread,
                pullRequests: [
                  makeLink(42, {
                    watch: checksPending === undefined ? watch : { ...watch, checksPending },
                  }),
                ],
              },
              pullRequests: {
                rerunChecks: () => Effect.succeed([{ name: "test", rerun: reran, detail: null }]),
              },
            });
            yield* harness.call("ci_rerun", {});
            return yield* Ref.get(harness.commands);
          });
        expect(yield* rerun(false, true)).toMatchObject([
          { type: "thread.pull-request-watch.checks-reopen", threadId: THREAD_ID },
        ]);
        // Nothing re-ran, or the watch has no answer to clear.
        expect(yield* rerun(false, false)).toEqual([]);
        expect(yield* rerun(undefined, true)).toEqual([]);
      }),
    );

    it.effect("opens a PR from the thread's worktree and links it even if dismissed", () =>
      Effect.gen(function* () {
        const opened: Array<{
          readonly cwd: string;
          readonly draft: boolean | undefined;
          readonly private: boolean | undefined;
        }> = [];
        const harness = yield* makeHarness({
          thread: {
            ...makeThread([makeLink(43, { source: "stack-dismissed" })]),
            worktreePath: "/workspace/worktree",
          },
          git: {
            createPullRequest: (input) =>
              Effect.sync(() =>
                opened.push({ cwd: input.cwd, draft: input.draft, private: input.private }),
              ).pipe(
                Effect.as({
                  status: "created" as const,
                  url: "https://github.com/t3tools/t3code/pull/43",
                  number: 43,
                  baseBranch: "main",
                  headBranch: "tools",
                  title: input.title,
                }),
              ),
          },
        });
        const result = yield* harness.call("pull_request_create", {
          title: "Add tools",
          body: "Adds tools.",
          draft: true,
          private: true,
        });
        expect(result).toMatchObject({
          number: 43,
          created: true,
          next: expect.stringContaining("unlink_pull_request"),
        });
        expect(opened).toEqual([{ cwd: "/workspace/worktree", draft: true, private: true }]);
        expect(yield* Ref.get(harness.commands)).toMatchObject([
          { type: "thread.pull-request.link", number: 43, source: "created" },
        ]);
      }),
    );

    describe("with a checkout of another repository", () => {
      const identity = {
        ...makeProject().repositoryIdentity!,
        canonicalKey: "github.com/acme/app",
        displayName: "acme/app",
        owner: "acme",
        name: "app",
      };
      const opened = (title: string) => ({
        status: "created" as const,
        url: "https://github.com/acme/app/pull/43",
        number: 43,
        baseBranch: "main",
        headBranch: "tools",
        title,
      });
      /** Real directories, since a checkout is resolved on disk; `link` points at `worktree`. */
      const checkouts = Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-pr-checkout-" }),
        );
        const [project, other, worktree, unknown, link] = [
          "project",
          "other",
          "worktree",
          "unknown",
          "link",
        ].map((name) => `${root}/${name}`) as [string, string, string, string, string];
        yield* Effect.forEach([project, other, worktree, unknown], (directory) =>
          fs.makeDirectory(directory),
        );
        yield* fs.symlink(worktree, link);
        const repositories: Record<string, string> = {
          [project]: `${project}/.git`,
          [other]: `${other}/.git`,
          [worktree]: `${other}/.git`,
          [link]: `${other}/.git`,
          [unknown]: `${root}/elsewhere/.git`,
        };
        return {
          project,
          other,
          worktree,
          unknown,
          link,
          repositories,
          repositoryDirectory: (checkout: string) => Effect.succeed(repositories[checkout] ?? null),
          projects: [
            { ...makeProject(), workspaceRoot: project },
            { ...makeProject(identity), id: ProjectId.make("project-other"), workspaceRoot: other },
          ],
        };
      });

      it.effect("opens the PR there, as that project's, from the path a symlink resolved to", () =>
        Effect.gen(function* () {
          const { link, worktree, projects, repositoryDirectory } = yield* checkouts;
          const pushed: Array<unknown> = [];
          const harness = yield* makeHarness({
            projects,
            forge: Layer.mergeAll(
              TestSourceControlHost.layer({
                git: {
                  execute: ({ cwd }) =>
                    Effect.sync(() => {
                      expect(cwd).toBe(worktree);
                      return TestSourceControlHost.processOutput(
                        `refs/heads/tools\0${worktree}\0\n`,
                      );
                    }),
                },
              }),
              layerForgeWithoutDestination,
            ),
            resolveIdentity: (cwd) => Effect.succeed(cwd === worktree ? identity : null),
            git: {
              repositoryDirectory,
              createPullRequest: (input) =>
                Effect.sync(() => pushed.push([input.cwd, input.projectId, input.headBranch])).pipe(
                  Effect.as(opened(input.title)),
                ),
            },
          });
          const result = yield* harness.call("pull_request_create", {
            checkout: link,
            head: "tools",
            title: "Add tools",
            body: "Adds tools.",
          });
          expect(result).toMatchObject({ repository: "acme/app", number: 43 });
          expect(pushed).toEqual([[worktree, ProjectId.make("project-other"), "tools"]]);
          expect(yield* Ref.get(harness.commands)).toMatchObject([
            { type: "thread.pull-request.link", repository: "acme/app", number: 43 },
          ]);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      );

      it.effect("takes a repository inside a project folder that is not one", () =>
        Effect.gen(function* () {
          const { other, repositoryDirectory } = yield* checkouts;
          const holder = {
            ...makeProject(null),
            trackedFolders: [{ path: other, name: "other", discovered: true }],
          };
          const pushed: Array<string> = [];
          const harness = yield* makeHarness({
            project: holder,
            resolveIdentity: () => Effect.succeed(identity),
            git: {
              repositoryDirectory,
              createPullRequest: (input) =>
                Effect.sync(() => pushed.push(input.cwd)).pipe(Effect.as(opened(input.title))),
            },
          });
          yield* harness.call("pull_request_create", {
            checkout: other,
            title: "Add tools",
            body: "Adds tools.",
          });
          expect(pushed).toEqual([other]);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      );

      it.effect.each(["unknown", "a missing directory", "a relative path"] as const)(
        "refuses %s before pushing",
        (kind) =>
          Effect.gen(function* () {
            const { unknown, projects, repositoryDirectory } = yield* checkouts;
            const checkout = {
              unknown,
              "a missing directory": `${unknown}/gone`,
              "a relative path": "other",
            }[kind];
            const harness = yield* makeHarness({
              projects,
              git: { repositoryDirectory, createPullRequest: () => Effect.die("must not push") },
            });
            const error = yield* harness
              .call("pull_request_create", { checkout, title: "Add tools", body: "Adds tools." })
              .pipe(Effect.flip);
            expect(error).toMatchObject({
              _tag: "PullRequestForgeError",
              detail: `checkout must be an absolute path in the repository of a project on this machine, and ${checkout} is not. Nothing was pushed.`,
            });
          }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      );

      it.effect("pushes nothing when the checkout changes repository before the push", () =>
        Effect.gen(function* () {
          const { other, projects, repositories, repositoryDirectory } = yield* checkouts;
          const harness = yield* makeHarness({
            projects,
            // Resolving the destination comes between the approval of the checkout and the push.
            resolveIdentity: () =>
              Effect.sync(() => {
                repositories[other] = "/elsewhere/.git";
                return identity;
              }),
            git: { repositoryDirectory, createPullRequest: () => Effect.die("must not push") },
          });
          const error = yield* harness
            .call("pull_request_create", {
              checkout: other,
              title: "Add tools",
              body: "Adds tools.",
            })
            .pipe(Effect.flip);
          expect(error.message).toBe(
            `${other} is no longer in the repository it was checked in. Nothing was pushed.`,
          );
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      );
    });

    it.effect("opens a PR from the one repository inside a project folder that is not one", () =>
      Effect.gen(function* () {
        const opened: Array<string> = [];
        const harness = yield* makeHarness({
          project: {
            ...makeProject(null),
            trackedFolders: [{ path: "/workspace/project/site", name: "site", discovered: true }],
          },
          git: {
            createPullRequest: (input) =>
              Effect.sync(() => opened.push(input.cwd)).pipe(
                Effect.as({
                  status: "created" as const,
                  url: "https://github.com/t3tools/t3code/pull/43",
                  number: 43,
                  baseBranch: "main",
                  headBranch: "tools",
                  title: input.title,
                }),
              ),
          },
        });
        yield* harness.call("pull_request_create", { title: "Add tools", body: "Adds tools." });
        expect(opened).toEqual(["/workspace/project/site"]);
      }),
    );

    it.effect("opens a PR from a project folder that is a repository without a remote", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-pr-root-" });
        yield* fs.makeDirectory(`${root}/.git`);
        const opened: Array<string> = [];
        const harness = yield* makeHarness({
          project: {
            ...makeProject(null),
            workspaceRoot: root,
            trackedFolders: [{ path: `${root}/site`, name: "site", discovered: true }],
          },
          git: {
            createPullRequest: (input) =>
              Effect.sync(() => opened.push(input.cwd)).pipe(
                Effect.as({
                  status: "created" as const,
                  url: "https://github.com/t3tools/t3code/pull/43",
                  number: 43,
                  baseBranch: "main",
                  headBranch: "tools",
                  title: input.title,
                }),
              ),
          },
        });
        yield* harness.call("pull_request_create", { title: "Add tools", body: "Adds tools." });
        expect(opened).toEqual([root]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("names the repositories when a project folder that is not one holds several", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          project: {
            ...makeProject(null),
            trackedFolders: [
              { path: "/workspace/project/site", name: "site", discovered: true },
              { path: "/workspace/project/api", name: "api", discovered: true },
            ],
          },
          git: { createPullRequest: () => Effect.die("must not push") },
        });
        const error = yield* Effect.flip(
          harness.call("pull_request_create", { title: "Add tools", body: "Adds tools." }),
        );
        expect(error.message).toContain("(site, api)");
      }),
    );

    describe("pull_request_create and the repository's push hooks", () => {
      const opened = (title: string) => ({
        status: "created" as const,
        url: "https://github.com/t3tools/t3code/pull/43",
        number: 43,
        baseBranch: "main",
        headBranch: "tools",
        title,
      });
      type PushHooks = Parameters<
        GitManager.GitManager["Service"]["createPullRequest"]
      >[0]["pushHooks"];
      const unapproved = (digest: string) =>
        new GitManager.GitPushHooksUnapprovedError({
          branch: "tools",
          files: ["/workspace/worktree/.husky/pre-push"],
          commands: [],
          digest,
        });
      /** A checkout whose push would run one hook holding `digest()`; records each attempt. */
      const hooked = (digest: () => string) => {
        const attempts: Array<PushHooks> = [];
        const createPullRequest: GitManager.GitManager["Service"]["createPullRequest"] = (input) =>
          Effect.suspend(() => {
            attempts.push(input.pushHooks);
            const hooks = input.pushHooks;
            return hooks === undefined || hooks === "off" || hooks.approvedDigest === digest()
              ? Effect.succeed(opened(input.title))
              : Effect.fail(unapproved(digest()));
          });
        return { attempts, createPullRequest };
      };
      const lowerThread = (runtimeMode: RuntimeMode = "auto-accept-edits") => ({
        ...makeThread([]),
        runtimeMode,
        worktreePath: "/workspace/worktree",
      });
      const args = { title: "Add tools", body: "Adds tools." };
      /** A sessionless client: it is asked by the call's answer and calls again with the reply. */
      const asClient = (
        elicitation: boolean,
        reply?: { readonly action: string; readonly state: string },
      ) => {
        const request = Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined);
        const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(McpClientInput.McpClientInput, { request }),
            Effect.provideService(
              McpSchema.McpRequestContext,
              McpSchema.McpRequestContext.of({
                clientId: 1,
                protocolVersion: "2026-07-28",
                clientCapabilities: new McpSchema.ClientCapabilities(
                  elicitation ? { elicitation: {} } : {},
                ),
                ...(reply === undefined
                  ? {}
                  : {
                      inputResponses: { "push-hooks": { action: reply.action } },
                      requestState: reply.state,
                    }),
              }),
            ),
          );
        return { request, provide };
      };

      it.effect("a Full access thread pushes as it always has", () =>
        Effect.gen(function* () {
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({
            thread: { ...lowerThread("full-access") },
            git,
          });
          const client = asClient(true);
          const result = yield* harness.call("pull_request_create", args).pipe(client.provide);
          expect(result).toMatchObject({ number: 43, created: true });
          expect(git.attempts).toEqual([undefined]);
          expect(Ref.getUnsafe(client.request)).toBeUndefined();
        }),
      );

      it.effect.each([
        ["a Supervised thread", { thread: lowerThread("approval-required") }],
        [
          "a Full access thread above the administrator's limit",
          {
            thread: lowerThread("full-access"),
            managedPolicy: {
              organization: "Example Corp",
              lockedSettings: [],
              limits: { maxRuntimeMode: "auto" },
            },
          },
        ],
      ] as const)("%s runs no hook before a person is asked", ([, options]) =>
        Effect.gen(function* () {
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ ...options, git });
          const client = asClient(true);
          yield* harness.call("pull_request_create", args).pipe(client.provide, Effect.flip);
          // The only attempt approved no hook, so it pushed nothing.
          expect(git.attempts).toEqual([{ approvedDigest: null }]);
          const asked = Ref.getUnsafe(client.request);
          expect(asked?.requestState).toBe("digest-1 1");
          expect(asked?.inputRequests).toEqual({
            "push-hooks": {
              method: "elicitation/create",
              params: {
                mode: "form",
                message:
                  "Push tools and run this repository's hook file .husky/pre-push (contents digest-1)?",
                requestedSchema: { type: "object", properties: {} },
              },
            },
          });
        }),
      );

      it.effect("pushes with the hooks a person approved", () =>
        Effect.gen(function* () {
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const client = asClient(true, { action: "accept", state: "digest-1 1" });
          const result = yield* harness.call("pull_request_create", args).pipe(client.provide);
          expect(result).toMatchObject({ number: 43, created: true });
          expect(result).not.toHaveProperty("note");
          expect(git.attempts).toEqual([{ approvedDigest: "digest-1" }]);
          expect(Ref.getUnsafe(client.request)).toBeUndefined();
        }),
      );

      it.effect("pushes nothing when the person declines", () =>
        Effect.gen(function* () {
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const client = asClient(true, { action: "decline", state: "digest-1 1" });
          const error = yield* harness
            .call("pull_request_create", args)
            .pipe(client.provide, Effect.flip);
          expect(error).toMatchObject({
            _tag: "PullRequestForgeError",
            message:
              "The person declined to run this repository's push hooks. Nothing was pushed and no PR was opened.",
          });
          expect(git.attempts).toEqual([]);
          expect(yield* Ref.get(harness.commands)).toEqual([]);
        }),
      );

      it.effect("asks again when the hooks are not the ones the person approved", () =>
        Effect.gen(function* () {
          // Edited after the question went out: the approval was for other contents.
          const git = hooked(() => "digest-2");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const client = asClient(true, { action: "accept", state: "digest-1 1" });
          yield* harness.call("pull_request_create", args).pipe(client.provide, Effect.flip);
          expect(git.attempts).toEqual([{ approvedDigest: "digest-1" }]);
          const asked = Ref.getUnsafe(client.request);
          expect(asked?.requestState).toBe("digest-2 2");
          expect(JSON.stringify(asked?.inputRequests)).toContain("(contents digest-2)");
        }),
      );

      /** A client with a session; `onAsk` runs when the server elicits approval. */
      const sessionClient = (onAsk: (message: string) => Effect.Effect<void>) => ({
        provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(
              McpSchema.McpRequestContext,
              McpSchema.McpRequestContext.of({
                clientId: 1,
                protocolVersion: "2025-06-18",
                clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
              }),
            ),
            Effect.provideService(
              McpSchema.McpServerClient,
              McpSchema.McpServerClient.of({
                clientId: 1,
                protocolVersion: "2025-06-18",
                clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
                clientInfo: { name: "pull-requests-test", version: "1" },
                initializePayload: {
                  protocolVersion: "2025-06-18",
                  capabilities: { elicitation: {} },
                  clientInfo: { name: "pull-requests-test", version: "1" },
                },
                getClient: Effect.succeed({
                  listRoots: () => Effect.die("unused"),
                  createMessage: () => Effect.die("unused"),
                  elicit: (request) =>
                    onAsk(request.message).pipe(
                      Effect.as({ action: "accept" as const, content: {} }),
                    ),
                }),
              }),
            ),
          ),
      });

      it.effect("pushes without a prompt when the push would run no hook", () =>
        Effect.gen(function* () {
          const attempts: Array<PushHooks> = [];
          const harness = yield* makeHarness({
            thread: lowerThread(),
            git: {
              createPullRequest: (input) =>
                Effect.sync(() => {
                  attempts.push(input.pushHooks);
                  return opened(input.title);
                }),
            },
          });
          const client = asClient(true);
          const result = yield* harness.call("pull_request_create", args).pipe(client.provide);
          expect(result).toMatchObject({ number: 43, created: true });
          expect(result).not.toHaveProperty("note");
          // Still not an unrestricted push: a hook that appears later needs the approval too.
          expect(attempts).toEqual([{ approvedDigest: null }]);
          expect(Ref.getUnsafe(client.request)).toBeUndefined();
        }),
      );

      it.effect(
        "pushes with hooks off for a client that did not declare elicitation, and says so",
        () =>
          Effect.gen(function* () {
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const result = yield* asClient(false).provide(
              harness.call("pull_request_create", args),
            );
            expect(result).toMatchObject({
              number: 43,
              created: true,
              note: "The repository's push hooks were not run, because this client cannot ask a person to approve them.",
            });
            expect(git.attempts).toEqual([{ approvedDigest: null }, "off"]);
          }),
      );

      describe("in a thread whose adapter shows the request to the person", () => {
        const UNCONFIRMED =
          "RuCode has no approval from the person for this repository's push hooks. Nothing was pushed and no PR was opened. Call again to ask.";
        const QUESTION =
          "Push tools and run this repository's hook file .husky/pre-push (contents digest-1)?";
        /** The thread's requests, kept for an adapter that passes on what the person answered. */
        const shown = Effect.gen(function* () {
          const sessions = yield* McpProviderSessions.McpProviderSessions;
          yield* sessions.showsApprovalRequests(ProviderInstanceId.make("codex"));
          const provide =
            (client: ReturnType<typeof asClient>) =>
            <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              effect.pipe(
                Effect.provideService(McpClientInput.McpClientInput, {
                  request: client.request,
                  sessions,
                }),
                client.provide,
              );
          return { sessions, provide };
        });
        /** One call that ends asking; returns the state its request went out with. */
        const ask = (
          harness: Effect.Success<ReturnType<typeof makeHarness>>,
          provide: Effect.Success<typeof shown>["provide"],
        ) =>
          Effect.gen(function* () {
            const client = asClient(true);
            yield* harness.call("pull_request_create", args).pipe(provide(client), Effect.flip);
            return Ref.getUnsafe(client.request)!.requestState!;
          });

        it.effect("a reply that accepts pushes nothing when the person approved nothing", () =>
          Effect.gen(function* () {
            const { provide } = yield* shown;
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const state = yield* ask(harness, provide);

            const error = yield* harness
              .call("pull_request_create", args)
              .pipe(provide(asClient(true, { action: "accept", state })), Effect.flip);
            expect(error).toMatchObject({ _tag: "PullRequestForgeError", message: UNCONFIRMED });
            // The attempt that asked, and none after the reply.
            expect(git.attempts).toEqual([{ approvedDigest: null }]);
            expect(yield* Ref.get(harness.commands)).toEqual([]);
          }).pipe(Effect.provide(McpProviderSessions.layer)),
        );

        it.effect("pushes once the person approved the request in the app", () =>
          Effect.gen(function* () {
            const { sessions, provide } = yield* shown;
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const state = yield* ask(harness, provide);
            yield* sessions.answerApprovalRequests(THREAD_ID, QUESTION, true);

            const result = yield* harness
              .call("pull_request_create", args)
              .pipe(provide(asClient(true, { action: "accept", state })));
            expect(result).toMatchObject({ number: 43, created: true });
            expect(git.attempts).toEqual([
              { approvedDigest: null },
              { approvedDigest: "digest-1" },
            ]);
            // One approval is one push: the same reply sent again is not one.
            const again = yield* harness
              .call("pull_request_create", args)
              .pipe(provide(asClient(true, { action: "accept", state })), Effect.flip);
            expect(again).toMatchObject({ message: UNCONFIRMED });
            expect(git.attempts).toHaveLength(2);
          }).pipe(Effect.provide(McpProviderSessions.layer)),
        );

        it.effect("over a session, a reply that accepts pushes nothing without the person", () =>
          Effect.gen(function* () {
            const { sessions } = yield* shown;
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const error = yield* harness.call("pull_request_create", args).pipe(
              Effect.provideService(McpClientInput.McpClientInput, {
                request: Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined),
                sessions,
              }),
              sessionClient(() => Effect.void).provide,
              Effect.flip,
            );
            expect(error).toMatchObject({ _tag: "PullRequestForgeError", message: UNCONFIRMED });
            expect(git.attempts).toEqual([{ approvedDigest: null }]);
            expect(yield* sessions.findApprovalRequest(THREAD_ID, QUESTION)).toBeUndefined();
          }).pipe(Effect.provide(McpProviderSessions.layer)),
        );

        it.effect("over a session, pushes once the person approved the request in the app", () =>
          Effect.gen(function* () {
            const { sessions } = yield* shown;
            const git = hooked(() => "digest-1");
            const harness = yield* makeHarness({ thread: lowerThread(), git });
            const result = yield* harness.call("pull_request_create", args).pipe(
              Effect.provideService(McpClientInput.McpClientInput, {
                request: Ref.makeUnsafe<McpSchema.InputRequired | undefined>(undefined),
                sessions,
              }),
              sessionClient((message) => sessions.answerApprovalRequests(THREAD_ID, message, true))
                .provide,
            );
            expect(result).toMatchObject({ number: 43, created: true });
            expect(git.attempts).toEqual([
              { approvedDigest: null },
              { approvedDigest: "digest-1" },
            ]);
          }).pipe(Effect.provide(McpProviderSessions.layer)),
        );
      });

      const askedWhileMarkedReady = (
        options: Parameters<typeof makeHarness>[0],
        identity: RepositoryIdentity,
      ) =>
        Effect.gen(function* () {
          let ready = false;
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({
            ...options,
            thread: lowerThread(),
            project: makeProject(identity),
            resolveIdentity: () => Effect.succeed(identity),
            git: {
              createPullRequest: git.createPullRequest,
              hasReadyPullRequest: () => Effect.sync(() => ready),
            },
          });
          const error = yield* harness.call("pull_request_create", args).pipe(
            sessionClient(() =>
              Effect.sync(() => {
                ready = true;
              }),
            ).provide,
            Effect.flip,
          );
          return { error: error as { readonly detail?: string }, attempts: git.attempts };
        });
      const appIdentity = {
        canonicalKey: "github.com/acme/app",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://github.com/acme/app.git",
        },
        owner: "acme",
        name: "app",
      } satisfies RepositoryIdentity;

      it.effect("asks to confirm a sibling's PR marked ready while the person was asked", () =>
        Effect.gen(function* () {
          const { error, attempts } = yield* askedWhileMarkedReady(
            {},
            { ...appIdentity, origin: { canonicalKey: "github.com/acme/app-fork" } },
          );
          expect(error.detail).toContain("confirmRepository");
          expect(attempts).toEqual([{ approvedDigest: null }]);
        }),
      );

      it.effect("checks the grant again for a PR marked ready while the person was asked", () =>
        Effect.gen(function* () {
          const drafts: Array<boolean> = [];
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the real coordinator needs a whole running server; only its grant answers matter here.
          const coordinator = Layer.mock(CoordinatorService)({
            isCoordinatorThread: () => Effect.succeed(true),
            checkGrant: (_caller, input) =>
              Effect.sync(() => {
                const draft = input.request.action === "open-pull-request" && input.request.draft;
                drafts.push(draft === true);
                return draft === true
                  ? ({ allowed: true } as never)
                  : ({ allowed: false, reason: "drafts only", needsCallCard: false } as never);
              }),
          });
          const { error, attempts } = yield* askedWhileMarkedReady({ coordinator }, appIdentity);
          expect(error.detail).toContain("outside_grant: drafts only");
          expect(drafts).toEqual([true, false]);
          expect(attempts).toEqual([{ approvedDigest: null }]);
        }),
      );

      it.effect("asks a client with a session over that session and waits for the answer", () =>
        Effect.gen(function* () {
          const asked: Array<string> = [];
          const git = hooked(() => "digest-1");
          const harness = yield* makeHarness({ thread: lowerThread(), git });
          const result = yield* harness
            .call("pull_request_create", args)
            .pipe(sessionClient((message) => Effect.sync(() => void asked.push(message))).provide);
          expect(result).toMatchObject({ number: 43, created: true });
          expect(asked).toEqual([
            "Push tools and run this repository's hook file .husky/pre-push (contents digest-1)?",
          ]);
          expect(git.attempts).toEqual([{ approvedDigest: null }, { approvedDigest: "digest-1" }]);
        }),
      );
    });

    it.effect("replies to and resolves a review thread, and refuses resolving without one", () =>
      Effect.gen(function* () {
        const calls: Array<object> = [];
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            respondToThread: ({ threadId, body, resolved }) =>
              Effect.sync(() => {
                calls.push({ threadId, body, resolved });
                return threadId === "locked-thread"
                  ? {
                      resolutionError: new PullRequestOperationError({
                        operation: "setThreadResolution",
                        detail: "Locked.",
                      }),
                    }
                  : {};
              }),
          },
        });
        const result = yield* harness.call("pull_request_respond", {
          reviewThreadId: "open-thread",
          body: "Fixed.",
          resolved: true,
        });
        expect(result).toMatchObject({ replied: true, resolved: true });
        expect(calls).toEqual([{ threadId: "open-thread", body: "Fixed.", resolved: true }]);
        const partial = yield* harness
          .call("pull_request_respond", {
            reviewThreadId: "locked-thread",
            body: "Fixed.",
            resolved: true,
          })
          .pipe(Effect.flip);
        expect(partial.message).toContain("The reply was posted");
        const error = yield* harness
          .call("pull_request_respond", { body: "Done", resolved: true })
          .pipe(Effect.flip);
        expect(error._tag).toBe("PullRequestNothingToDoError");
      }),
    );

    it.effect("saves a large diff to an owner-only file named by its head commit", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const small =
          "diff --git a/old.sql b/new.sql\nsimilarity index 90%\nrename from old.sql\nrename to new.sql\n--- a/old.sql\n+++ b/new.sql\n@@ -1,2 +1,2 @@\n kept\r+50%\r-10%\n--- a comment\n+++ b\n";
        const large = `${small}diff --git a/gen.ts b/gen.ts\n--- a/gen.ts\n+++ b/gen.ts\n@@ -0,0 +1,900 @@\n${"+export const generated = 1;\n".repeat(900)}`;
        // GitHub keeps a file's header when it withholds the hunks.
        const firstPatch =
          large +
          "diff --git a/empty b/empty\nnew file mode 100644\n" +
          "diff --git a/gone b/gone\ndeleted file mode 100644\n" +
          "diff --git a/run b/run\nold mode 100644\nnew mode 100755\n" +
          "diff --git a/old b/new\nsimilarity index 100%\nrename from old\nrename to new\n" +
          "diff --git a/logo b/logo\nBinary files a/logo and b/logo differ\n" +
          "diff --git a/old.csv b/new.csv\nrename from old.csv\nrename to new.csv\n--- a/old.csv\n+++ b/new.csv\n";
        const pages: Record<string, PullRequestDiffResult> = {
          first: {
            patch: firstPatch,
            truncated: true,
            nextCursor: "2",
            omittedFileStats: [
              { path: "new.csv", additions: 12, deletions: 3 },
              { path: "huge.json", additions: 7, deletions: 5 },
            ],
          },
          "2": { patch: large, truncated: false, nextCursor: "3" },
          "3": {
            patch: "diff --git a/unknown b/unknown\n",
            truncated: true,
            omittedFileStats: [{ path: "unknown", additions: 0, deletions: 0 }],
            nextCursor: "4",
          },
          "4": { patch: small, truncated: false, nextCursor: null },
        };
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            detail: () => Effect.succeed(detail),
            activity: () => Effect.succeed(activity),
            diff: (input) => Effect.succeed(pages[input.cursor ?? "first"]!),
          },
        });
        const first = (yield* harness.call("pull_request_read", { include: ["diff"] })).diff!;
        expect(first).toMatchObject({
          files: [
            "1\t1\told.sql => new.sql",
            "900\t0\tgen.ts",
            "0\t0\tempty (created)",
            "0\t0\tgone (deleted)",
            "0\t0\trun (mode 100644 => 100755)",
            "0\t0\told => new",
            "-\t-\tlogo (binary)",
            "12\t3\told.csv => new.csv (not in the patch)",
            "7\t5\thuge.json (not in the patch)",
          ].join("\n"),
          truncated: true,
        });
        expect(first.patch).toBeUndefined();
        expect(first.patchFile).toMatch(/t3tools-t3code-42-abc123\.patch$/);
        expect(yield* fs.readFileString(first.patchFile!)).toBe(firstPatch);
        expect((yield* fs.stat(first.patchFile!)).mode & 0o777).toBe(0o600);
        const second = (yield* harness.call("pull_request_read", { cursor: first.nextCursor! }))
          .diff!;
        expect(second.patchFile).toMatch(/t3tools-t3code-42-abc123-from-2\.patch$/);
        const third = (yield* harness.call("pull_request_read", { cursor: second.nextCursor! }))
          .diff!;
        expect(third.files).toBe("?\t?\tunknown (not in the patch)");
        const last = yield* harness.call("pull_request_read", { cursor: third.nextCursor! });
        expect(last.diff).toEqual({ patch: small, truncated: false, nextCursor: null });
      }),
    );

    it.effect("places review comments by the diff page that shows their line", () =>
      Effect.gen(function* () {
        const reviews: Array<PullRequestSubmitReviewInput> = [];
        const pages: Record<string, PullRequestDiffResult> = {
          first: {
            patch:
              "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n same\n",
            truncated: false,
            nextCursor: "second",
          },
          second: {
            patch:
              "diff --git a/b.ts b/b.ts\n--- a/b.ts\n+++ b/b.ts\n@@ -9,1 +9,2 @@\n kept\n+added\n" +
              "diff --git a/old.ts b/renamed.ts\n--- a/old.ts\n+++ b/renamed.ts\n@@ -1,2 +1,2 @@\n kept\n-before\n+after\n" +
              "diff --git a/ old.txt  b/ renamed.txt \n--- a/ old.txt \t\n+++ b/ renamed.txt \t\n@@ -1,2 +1,2 @@\n kept\n-before\n+after\n",
            truncated: false,
            nextCursor: null,
          },
        };
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            diff: (input) => Effect.succeed(pages[input.cursor ?? "first"]!),
            submitReview: (input) => Effect.sync(() => void reviews.push(input)),
          },
        });
        yield* harness.call("pull_request_review", {
          verdict: "request-changes",
          body: "Two things.",
          comments: [
            { path: "b.ts", line: 10, startLine: 9, body: "Why?" },
            { path: "a.ts", line: 1, side: "old", body: "Keep this." },
            { path: "renamed.ts", line: 2, startLine: 1, body: "Check rename." },
            { path: " renamed.txt ", line: 2, body: "Check spaced path." },
          ],
        });
        expect(reviews).toMatchObject([
          {
            number: 42,
            verdict: "request-changes",
            body: "Two things.",
            comments: [
              {
                path: "b.ts",
                position: { kind: "added", newLine: 10 },
                startPosition: { kind: "context", oldLine: 9, newLine: 9, side: "right" },
              },
              { path: "a.ts", position: { kind: "deleted", oldLine: 1 } },
              {
                path: "renamed.ts",
                oldPath: "old.ts",
                position: { kind: "added", newLine: 2 },
                startPosition: { kind: "context", oldLine: 1, newLine: 1, side: "right" },
              },
              {
                path: " renamed.txt ",
                oldPath: " old.txt ",
                position: { kind: "added", newLine: 2 },
              },
            ],
          },
        ]);
        expect(reviews[0]!.comments[0]).not.toHaveProperty("oldPath");
        expect(reviews[0]!.comments[1]).not.toHaveProperty("oldPath");

        // A line the diff never shows fails before anything is posted.
        const error = yield* harness
          .call("pull_request_review", {
            verdict: "comment",
            comments: [{ path: "a.ts", line: 40, body: "Here?" }],
          })
          .pipe(Effect.flip);
        expect(error.message).toContain("a.ts line 40 (new side) is not in this PR's diff");
        expect(reviews).toHaveLength(1);

        // A range whose start the diff shows names its end, the line that is missing.
        const rangeError = yield* harness
          .call("pull_request_review", {
            verdict: "comment",
            comments: [{ path: "b.ts", line: 40, startLine: 9, body: "Here?" }],
          })
          .pipe(Effect.flip);
        expect(rangeError.message).toContain("b.ts line 40 (new side) is not in this PR's diff");

        // A range whose end the diff shows still names its start.
        const startError = yield* harness
          .call("pull_request_review", {
            verdict: "comment",
            comments: [{ path: "b.ts", line: 10, startLine: 2, body: "Here?" }],
          })
          .pipe(Effect.flip);
        expect(startError.message).toContain("b.ts line 2 (new side) is not in this PR's diff");
        expect(reviews).toHaveLength(1);
      }),
    );

    it.effect("pins a review to the head the caller read, and approves only with one", () =>
      Effect.gen(function* () {
        const reviews: Array<PullRequestSubmitReviewInput> = [];
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            submitReview: (input) => Effect.sync(() => void reviews.push(input)),
          },
        });
        yield* harness.call("pull_request_review", {
          verdict: "approve",
          expectedHeadSha: "abc1234def5678",
        });
        expect(reviews).toMatchObject([{ verdict: "approve", expectedHeadSha: "abc1234def5678" }]);

        const error = yield* harness
          .call("pull_request_review", { verdict: "approve" })
          .pipe(Effect.flip);
        expect(error.message).toContain("expectedHeadSha");
        expect(reviews).toHaveLength(1);

        yield* harness.call("pull_request_review", { verdict: "comment", body: "A question." });
        expect(reviews).toHaveLength(2);
        expect(reviews[1]).not.toHaveProperty("expectedHeadSha");
      }),
    );

    it.effect("stores a review mark only for the current head of a review that found nothing", () =>
      Effect.gen(function* () {
        const head = "0123456789abcdef0123456789abcdef01234567";
        const done: Array<object> = [];
        let withdrawFails = false;
        // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the real coordinator needs a whole running server; only what it is given to keep matters here.
        const coordinator = Layer.mock(CoordinatorService)({
          markReviewed: (caller, mark) => Effect.sync(() => void done.push({ mark, caller })),
          withdrawMark: (_caller, pullRequest) =>
            withdrawFails
              ? Effect.fail(new CoordinatorError({ reason: "store_failed", detail: "disk full" }))
              : Effect.sync(() => void done.push({ withdraw: pullRequest })),
        });
        const harness = yield* makeHarness({
          thread: branchThread,
          coordinator,
          pullRequests: {
            detail: () => Effect.succeed({ ...detail, headSha: head }),
            submitReview: (input) => Effect.sync(() => void done.push({ post: input.verdict })),
          },
        });
        const stored = {
          mark: {
            repository: "github.com/t3tools/t3code",
            number: 42,
            commit: head,
            reviewedBy: "Codex reviewer",
          },
          caller: { kind: "thread", threadId: THREAD_ID },
        };
        const marking = {
          verdict: "comment",
          reviewedBy: "Codex reviewer",
          expectedHeadSha: head,
        } as const;

        yield* harness.call("pull_request_review", marking);
        expect(done.splice(0)).toEqual([stored]);

        const refused = [
          [{ ...marking, expectedHeadSha: "f".repeat(40) }, "The head is now"],
          [{ ...marking, expectedHeadSha: head.slice(0, 12) }, "The head is now"],
          [
            { verdict: "comment", reviewedBy: "Codex reviewer" },
            "reviewedBy needs expectedHeadSha: the headSha pull_request_read reported for the commits that were reviewed.",
          ],
          [
            { ...marking, verdict: "request-changes", body: "No." },
            "reviewedBy is for a review that found nothing left to change.",
          ],
        ] as const;
        for (const [input, sentence] of refused) {
          const error = yield* harness.call("pull_request_review", input).pipe(Effect.flip);
          expect(error.message.startsWith(sentence), error.message).toBe(true);
        }
        expect(done).toEqual([]);

        yield* harness.call("pull_request_review", { ...marking, body: "Ready." });
        expect(done.splice(0)).toEqual([{ post: "comment" }, stored]);

        const objection = { verdict: "request-changes", body: "One thing." } as const;
        yield* harness.call("pull_request_review", objection);
        expect(done.splice(0)).toEqual([
          { withdraw: { repository: "github.com/t3tools/t3code", number: 42 } },
          { post: "request-changes" },
        ]);

        withdrawFails = true;
        const error = yield* harness.call("pull_request_review", objection).pipe(Effect.flip);
        expect(error.message).toBe(
          "The older review mark could not be withdrawn, so nothing was posted. Try again.",
        );
        expect(done).toEqual([]);
      }),
    );

    it.effect("updates labels, requests reviewers by login, and closes the PR", () =>
      Effect.gen(function* () {
        const calls: Array<unknown> = [];
        const harness = yield* makeHarness({
          thread: branchThread,
          pullRequests: {
            setLabels: (input) =>
              Effect.sync(() => void calls.push(["labels", input.labels, input.applied])),
            reviewerCandidates: (input) =>
              Effect.succeed({
                candidates: [
                  {
                    id: "MDQ6VXNlcjE=",
                    kind: "user",
                    login: input.query === "Octo" ? "octo" : "x",
                    name: null,
                    avatarUrl: null,
                    isRequested: false,
                  },
                  {
                    id: "core",
                    kind: "team",
                    login: "acme/core",
                    name: null,
                    avatarUrl: null,
                    isRequested: false,
                  },
                ],
                truncated: false,
              }),
            requestReviewers: (input) =>
              Effect.sync(() => void calls.push(["reviewers", input.reviewers])),
            runAction: (input) => Effect.sync(() => void calls.push(["action", input.action])),
          },
        });
        yield* harness.call("pull_request_update", {
          addLabels: ["bug"],
          removeLabels: ["wip"],
          requestReviewers: ["Octo", "acme/core"],
          state: "closed",
        });
        expect(calls).toEqual([
          ["labels", ["bug"], true],
          ["labels", ["wip"], false],
          [
            "reviewers",
            [
              { id: "MDQ6VXNlcjE=", kind: "user" },
              { id: "core", kind: "team" },
            ],
          ],
          ["action", "close"],
        ]);
        const unknown = yield* harness
          .call("pull_request_update", { requestReviewers: ["nobody"] })
          .pipe(Effect.flip);
        expect(unknown.message).toContain("No reviewer named nobody");
      }),
    );
  });

  describe("pull_request_create on another repository", () => {
    const args = { title: "Add tools", body: "Adds tools." };
    const cwd = "/workspace/worktree";
    const thread = { ...makeThread([]), worktreePath: cwd };
    const createRequest = {
      cwd,
      projectId: PROJECT_ID,
      ...args,
      headBranch: undefined,
      baseBranch: undefined,
      draft: true,
      draftDefaulted: true,
      private: undefined,
      labels: undefined,
      pushHooks: undefined,
    };
    const created = {
      status: "created" as const,
      url: "https://github.com/acme/app/pull/43",
      number: 43,
      baseBranch: "main",
      headBranch: "tools",
      title: "Add tools",
    };
    const result = {
      host: "github.com",
      repository: "acme/app",
      number: 43,
      url: "https://github.com/acme/app/pull/43",
      headBranch: "tools",
      created: true,
      next: expect.stringContaining("Already linked."),
    };
    const upstream = {
      canonicalKey: "github.com/acme/app",
      locator: {
        source: "git-remote",
        remoteName: "upstream",
        remoteUrl: "git@github.com:Acme/App.git",
      },
      owner: "Acme",
      name: "App",
    } satisfies RepositoryIdentity;
    const fork = { ...upstream, origin: { canonicalKey: "github.com/forks/app" } };
    const sameOwner = { ...upstream, origin: { canonicalKey: "GITHUB.COM/ACME/app-fork" } };
    const originIdentity = (host: string, repository: string): RepositoryIdentity => ({
      canonicalKey: `${host}/${repository}`,
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: `https://${host}/${repository}.git`,
      },
    });
    const githubOrigin = originIdentity("github.com", "forks/app");
    const gitlabOrigin = originIdentity("gitlab.com", "acme/team-a/app");
    const forge = (
      kind: "github" | "gitlab",
      run: SourceControlHost.SourceControlHost["Service"]["process"]["run"],
    ) =>
      Layer.mergeAll(
        Layer.succeed(HostProcess.Environment, {}),
        TestSourceControlHost.layer({ process: { run } }),
        Layer.effect(
          SourceControlProviderRegistry.SourceControlProviderRegistry,
          Effect.map(SourceControlProviderRegistry.SourceControlProviderRegistry, (real) =>
            SourceControlProviderRegistry.SourceControlProviderRegistry.of({
              ...real,
              resolveHandle: ({ cwd: checkout }) => {
                expect(checkout).toBe(cwd);
                return Effect.succeed({ provider: fakeSourceControlProvider(kind), context: null });
              },
            }),
          ),
        ),
      );
    const githubForge = (destination = Effect.succeed("acme/app")) =>
      forge("github", ({ command, args }) => {
        if (command === "git" && args[0] === "remote") {
          return destination.pipe(
            Effect.map((repository) =>
              TestSourceControlHost.processOutput(
                `origin\thttps://github.com/forks/app.git (fetch)\nupstream\thttps://github.com/${repository}.git (fetch)\n`,
              ),
            ),
          );
        }
        if (command === "git" && args[0] === "config") {
          return Effect.succeed(TestSourceControlHost.processOutput(""));
        }
        return Effect.die(`Unexpected forge command: ${command} ${args.join(" ")}`);
      });
    const gitlabForge = (repository: string) =>
      forge("gitlab", ({ command, args }) => {
        expect([command, ...args]).toEqual(["glab", "api", "projects/:fullpath"]);
        return Effect.succeed(
          TestSourceControlHost.processOutput(
            JSON.stringify({
              web_url: `https://gitlab.com/${repository}`,
              path_with_namespace: repository,
            }),
          ),
        );
      });
    const resolveIdentity =
      (identity: RepositoryIdentity | null): NonNullable<HarnessOptions["resolveIdentity"]> =>
      (path, options) =>
        Effect.sync(() => {
          expect([path, options]).toEqual([cwd, { refresh: true }]);
          return identity;
        });
    const expectRefusal = (error: unknown, own: string, target = "Acme/App") => {
      expect(error).toMatchObject({
        _tag: "PullRequestForgeError",
        detail: `This PR would open on ${target}. This thread's own repository is ${own}. Pass confirmRepository: "${target}" only if the user asked for a PR on that repository.`,
      });
    };

    it.effect.each([
      ["an upstream without confirmation", fork, {}],
      ["an upstream with null confirmation", fork, { confirmRepository: null }],
      ["the origin named in place of the target", fork, { confirmRepository: "forks/app" }],
      ["a third repository", fork, { confirmRepository: "acme/other" }],
      ["a confirmation with a matching prefix", fork, { confirmRepository: "acme/app-extra" }],
      ["a host-qualified confirmation", fork, { confirmRepository: "github.com/acme/app" }],
      ["an explicit non-draft with the same host and owner", sameOwner, { draft: false }],
      ["a draft with the same host only", fork, { draft: true }],
      [
        "a draft with the same owner only",
        { ...upstream, origin: { canonicalKey: "git.example.org/acme/app" } },
        { draft: true },
      ],
      [
        "a same-owner draft with the wrong confirmation",
        sameOwner,
        { draft: true, confirmRepository: "acme/other" },
      ],
    ] as const)("refuses %s before pushing", ([, identity, input]) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread,
          resolveIdentity: resolveIdentity(identity),
          git: { createPullRequest: () => Effect.die("must not push") },
        });
        const error = yield* harness
          .call("pull_request_create", { ...args, ...input })
          .pipe(Effect.flip);
        expectRefusal(error, identity.origin.canonicalKey);
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    );

    it.effect.each([
      ["the exact confirmation in different case", fork, { confirmRepository: "aCME/aPP" }],
      ["a padded confirmation", fork, { confirmRepository: "  acme/app  " }],
      ["a confirmed draft to another owner", fork, { draft: true, confirmRepository: "Acme/App" }],
      ["a draft with the same host and owner", sameOwner, { draft: true }],
      ["an unspecified draft with the same host and owner", sameOwner, {}],
      [
        "a confirmed non-draft to another owner",
        fork,
        { draft: false, confirmRepository: "Acme/App" },
      ],
      [
        "the same canonical key in different case",
        { ...upstream, origin: { canonicalKey: "GITHUB.COM/ACME/APP" } },
        {},
      ],
      ["an identity without a separate origin", upstream, {}],
      ["a checkout without an identity", null, {}],
    ] as const)("creates for %s", ([, identity, input]) =>
      Effect.gen(function* () {
        const pushes = yield* Ref.make(0);
        const harness = yield* makeHarness({
          thread,
          project: makeProject(fork),
          resolveIdentity: resolveIdentity(identity),
          git: {
            createPullRequest: (request) =>
              Effect.sync(() => {
                expect(request).toStrictEqual({
                  ...createRequest,
                  draft: "draft" in input ? input.draft : true,
                  draftDefaulted: !("draft" in input),
                });
                return created;
              }).pipe(Effect.tap(() => Ref.update(pushes, (count) => count + 1))),
          },
        });
        expect(yield* harness.call("pull_request_create", { ...args, ...input })).toEqual(result);
        if ("confirmRepository" in input) {
          const error = yield* harness.call("pull_request_create", args).pipe(Effect.flip);
          expectRefusal(error, "github.com/forks/app");
        }
        expect(yield* Ref.get(pushes)).toBe(1);
      }),
    );

    it.effect("asks to confirm a defaulted draft that would push to a sibling's ready PR", () =>
      Effect.gen(function* () {
        const asked: Array<unknown> = [];
        const pushed: Array<unknown> = [];
        const harness = yield* makeHarness({
          thread,
          project: makeProject(fork),
          resolveIdentity: resolveIdentity(sameOwner),
          git: {
            hasReadyPullRequest: (input) =>
              Effect.sync(() => asked.push(input)).pipe(Effect.as(true)),
            createPullRequest: (request) =>
              Effect.sync(() => pushed.push([request.draft, request.draftDefaulted])).pipe(
                Effect.as(created),
              ),
          },
        });
        const error = yield* harness.call("pull_request_create", args).pipe(Effect.flip);
        expectRefusal(error, sameOwner.origin.canonicalKey);
        expect(pushed).toEqual([]);
        expect(asked).toEqual([{ cwd, headBranch: undefined, private: undefined }]);

        yield* harness.call("pull_request_create", { ...args, confirmRepository: "Acme/App" });
        expect(pushed).toEqual([[true, true]]);
      }),
    );

    it.effect("pushes nothing when it cannot tell whether the branch has a ready PR", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread,
          resolveIdentity: resolveIdentity(sameOwner),
          git: {
            hasReadyPullRequest: () =>
              Effect.fail(
                new GitManagerError({
                  operation: "createPullRequest",
                  cwd,
                  detail: "The host did not answer.",
                }),
              ),
            createPullRequest: () => Effect.die("must not push"),
          },
        });
        const error = yield* harness.call("pull_request_create", args).pipe(Effect.flip);
        expect(error.message).toContain("The host did not answer.");
      }),
    );

    it.effect("asks the host for no ready PR when nothing reads the answer", () =>
      Effect.gen(function* () {
        const pushes = yield* Ref.make(0);
        const harness = yield* makeHarness({
          thread,
          resolveIdentity: resolveIdentity(originIdentity("github.com", "acme/app")),
          git: {
            hasReadyPullRequest: () => Effect.die("the answer is unused"),
            createPullRequest: () =>
              Ref.update(pushes, (count) => count + 1).pipe(Effect.as(created)),
          },
        });
        expect(yield* harness.call("pull_request_create", args)).toEqual(result);
        expect(yield* Ref.get(pushes)).toBe(1);
      }),
    );

    it.effect("does not share a confirmation with concurrent calls", () =>
      Effect.gen(function* () {
        const pushes = yield* Ref.make(0);
        const harness = yield* makeHarness({
          thread,
          resolveIdentity: resolveIdentity(fork),
          git: {
            createPullRequest: (request) =>
              Effect.sync(() => expect(request).toStrictEqual(createRequest)).pipe(
                Effect.andThen(Ref.update(pushes, (count) => count + 1)),
                Effect.as(created),
              ),
          },
        });
        const [confirmed, missing, mismatched] = yield* Effect.all(
          [
            harness.call("pull_request_create", { ...args, confirmRepository: "Acme/App" }),
            harness.call("pull_request_create", args).pipe(Effect.flip),
            harness
              .call("pull_request_create", { ...args, confirmRepository: "acme/other" })
              .pipe(Effect.flip),
          ],
          { concurrency: "unbounded" },
        );
        expect(confirmed).toEqual(result);
        expectRefusal(missing, "github.com/forks/app");
        expectRefusal(mismatched, "github.com/forks/app");
        expect(yield* Ref.get(pushes)).toBe(1);
      }),
    );

    it.effect.each([
      { repository: "acme/platform/app", input: { confirmRepository: "acme/app" } },
      { repository: "acme/team-b/app", input: { draft: true } },
    ])("requires the full GitLab destination $repository", ({ repository, input }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread,
          project: makeProject(gitlabOrigin),
          resolveIdentity: resolveIdentity(gitlabOrigin),
          forge: gitlabForge(repository),
          git: { createPullRequest: () => Effect.die("must not push") },
        });
        const error = yield* harness
          .call("pull_request_create", { ...args, ...input })
          .pipe(Effect.flip);
        expectRefusal(error, gitlabOrigin.canonicalKey, repository);
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    );

    it.effect.each([
      {
        repository: "acme/app",
        identity: githubOrigin,
        forge: githubForge(),
        url: created.url,
        host: "github.com",
      },
      {
        repository: "acme/platform/app",
        identity: gitlabOrigin,
        forge: gitlabForge("acme/platform/app"),
        url: "https://gitlab.com/acme/platform/app/-/merge_requests/43",
        host: "gitlab.com",
      },
    ])("creates on the confirmed forge destination $repository", (target) =>
      Effect.gen(function* () {
        const pushes = yield* Ref.make(0);
        const harness = yield* makeHarness({
          thread,
          project: makeProject(target.identity),
          resolveIdentity: resolveIdentity(target.identity),
          forge: target.forge,
          git: {
            createPullRequest: (request) =>
              Effect.sync(() => expect(request).toStrictEqual(createRequest)).pipe(
                Effect.andThen(Ref.update(pushes, (count) => count + 1)),
                Effect.as({ ...created, url: target.url }),
              ),
          },
        });
        const response = yield* harness.call("pull_request_create", {
          ...args,
          confirmRepository: target.repository,
        });
        expect(response).toEqual({
          ...result,
          host: target.host,
          repository: target.repository,
          url: target.url,
        });
        expect(yield* Ref.get(pushes)).toBe(1);
      }),
    );

    it.effect("refuses before push hooks run when the forge destination changes", () =>
      Effect.gen(function* () {
        const destinations = yield* Ref.make(["acme/app", "other/app"]);
        const nextDestination = Ref.modify(destinations, ([next, ...rest]) => [next, rest]).pipe(
          Effect.filterOrElse(
            (next) => next !== undefined,
            () => Effect.die("Unexpected forge destination lookup"),
          ),
        );
        const harness = yield* makeHarness({
          thread,
          project: makeProject(githubOrigin),
          resolveIdentity: resolveIdentity(githubOrigin),
          forge: githubForge(nextDestination),
          git: { createPullRequest: () => Effect.die("must not push or run hooks") },
        });
        const error = yield* harness
          .call("pull_request_create", { ...args, confirmRepository: "acme/app" })
          .pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "PullRequestForgeError",
          detail:
            "The PR destination changed from github.com/acme/app to github.com/other/app. Nothing was pushed.",
        });
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    );

    it.effect.each([
      ["empty", ""],
      ["whitespace-only", " \t "],
      ["numeric", 42],
    ] as const)("rejects %s confirmation at the tool boundary", ([, confirmRepository]) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          thread,
          resolveIdentity: () => Effect.die("must not resolve invalid arguments"),
          git: { createPullRequest: () => Effect.die("must not push") },
        });
        const error = yield* harness
          .call("pull_request_create", { ...args, confirmRepository })
          .pipe(Effect.flip);
        expect(error).toMatchObject({
          reason: { _tag: "ToolParameterValidationError", toolName: "pull_request_create" },
        });
        expect(error.message).toContain('["confirmRepository"]');
      }),
    );

    it.effect.each([
      ["reading an existing push-hooks reply", { "push-hooks": { action: "decline" } }],
      ["asking for push-hooks approval", undefined],
    ] as const)("refuses before %s", ([, inputResponses]) =>
      Effect.gen(function* () {
        const sessions = yield* McpProviderSessions.McpProviderSessions;
        const approval = { message: "Push tools and run the pre-push hook?", state: "push-hooks" };
        const id = yield* sessions.recordApprovalRequest(THREAD_ID, approval);
        const request = yield* Ref.make<McpSchema.InputRequired | undefined>(undefined);
        const harness = yield* makeHarness({
          thread: { ...thread, runtimeMode: "auto-accept-edits" },
          project: makeProject(githubOrigin),
          resolveIdentity: resolveIdentity(githubOrigin),
          forge: githubForge(),
          git: { createPullRequest: () => Effect.die("must not push") },
        });
        const error = yield* harness.call("pull_request_create", args).pipe(
          Effect.provideService(McpClientInput.McpClientInput, { request, sessions }),
          Effect.provideService(
            McpSchema.McpRequestContext,
            McpSchema.McpRequestContext.of({
              clientId: 1,
              protocolVersion: "2026-07-28",
              clientCapabilities: new McpSchema.ClientCapabilities({ elicitation: {} }),
              requestState: `${approval.state} request=${id}`,
              ...(inputResponses === undefined ? {} : { inputResponses }),
            }),
          ),
          Effect.flip,
        );
        expectRefusal(error, githubOrigin.canonicalKey, "acme/app");
        expect(yield* sessions.findApprovalRequest(THREAD_ID, approval.message)).toMatchObject({
          ...approval,
          id,
        });
        expect(yield* Ref.get(request)).toBeUndefined();
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }).pipe(Effect.provide(Layer.fresh(McpProviderSessions.layer))),
    );
  });

  describe("pull_request_merge and pull_request_create for the coordinator thread", () => {
    const grantEntry = (
      action: GrantEntry["action"],
      repositories?: ReadonlyArray<string>,
    ): GrantEntry => ({
      id: GrantEntryId.make(`grant_${action}`),
      section: "without-asking",
      action,
      label: action,
      words: "quoted words",
      saidOn: "2026-12-12",
      limits: repositories === undefined ? {} : { repositories },
      enabled: true,
      updatedAt: "2026-12-12T09:00:00.000Z",
      retiredAt: null,
      usedToday: 0,
    });
    const ledger = [
      grantEntry("merge", ["github.com/mayberuk/cc-plugins", "github.com/mayberuk/rucode"]),
      grantEntry("open-draft-pull-request", ["github.com/mayberuk/*"]),
    ];

    // The verdicts come from the real grant rules over the seeded entries, so a wrong request
    // reaching checkGrant changes the outcome instead of being waved through.
    const makeCoordinator = (isCoordinator: boolean) => {
      const checks: Array<{
        readonly caller: unknown;
        readonly request: GrantRequest;
        readonly record: boolean;
      }> = [];
      const uses: Array<GrantRequest> = [];
      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the real coordinator needs a whole running server; only its grant answers matter here.
      const layer = Layer.mock(CoordinatorService)({
        isCoordinatorThread: (threadId) => Effect.succeed(isCoordinator && threadId === THREAD_ID),
        checkGrant: (caller, input) =>
          Effect.sync(() => {
            checks.push({ caller, ...input });
            const verdict = evaluateGrant(input.request, ledger, {
              pendingWaits: 0,
              pendingSubagents: 0,
              runsMidStep: 0,
              ownCreation: false,
              overseenWorktrees: [],
            });
            if (verdict.allowed && input.record) uses.push(input.request);
            return verdict;
          }),
      });
      return { layer, checks, uses };
    };

    const originIdentity = (repository: string): RepositoryIdentity => ({
      canonicalKey: `github.com/${repository}`,
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: `https://github.com/${repository}.git`,
      },
    });

    const mergeThread = (repository: string) => ({
      ...makeThread([]),
      worktreePath: "/workspace/worktree",
      branchPullRequest: {
        projectId: PROJECT_ID,
        repository,
        number: 42,
        url: `https://github.com/${repository}/pull/42`,
      },
    });

    const mergeHarness = (
      repository: string,
      coordinator: Layer.Layer<CoordinatorService> | undefined,
    ) => {
      const actions: Array<PullRequestActionInput> = [];
      return makeHarness({
        thread: mergeThread(repository),
        ...(coordinator === undefined ? {} : { coordinator }),
        pullRequests: {
          runAction: (input) => Effect.sync(() => void actions.push(input)),
          summary: () => Effect.succeed({ state: "merged" } as never),
        },
      }).pipe(Effect.map((harness) => ({ harness, actions })));
    };

    const createHarness = (
      repository: string | null,
      coordinator: Layer.Layer<CoordinatorService> | undefined,
      git: Partial<GitManager.GitManager["Service"]> = {},
    ) => {
      const pushes: Array<string> = [];
      const identity = repository === null ? null : originIdentity(repository);
      return makeHarness({
        thread: { ...makeThread([]), worktreePath: "/workspace/worktree" },
        project: makeProject(identity),
        resolveIdentity: () => Effect.succeed(identity),
        ...(coordinator === undefined ? {} : { coordinator }),
        git: {
          createPullRequest: (input) =>
            Effect.sync(() => void pushes.push(input.cwd)).pipe(
              Effect.as({
                status: "created" as const,
                url: `https://github.com/${repository}/pull/43`,
                number: 43,
                baseBranch: "main",
                headBranch: "tools",
                title: input.title,
              }),
            ),
          ...git,
        },
      }).pipe(Effect.map((harness) => ({ harness, pushes })));
    };

    const args = { title: "Add tools", body: "Adds tools." };
    const caller = { kind: "thread", threadId: THREAD_ID };

    it.effect.each(["the thread's worktree", "a named checkout"] as const)(
      "holds a coordinator's defaulted draft to the grant when %s has a ready PR",
      (where) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const checkout = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "t3-pr-ready-" }),
          );
          const named = where === "a named checkout";
          const asked: Array<string> = [];
          const coordinator = makeCoordinator(true);
          const { harness, pushes } = yield* createHarness("mayberuk/rucode", coordinator.layer, {
            repositoryDirectory: () => Effect.succeed(`${checkout}/.git`),
            hasReadyPullRequest: (input) =>
              Effect.sync(() => asked.push(input.cwd)).pipe(Effect.as(true)),
          });
          const error = yield* harness
            .call("pull_request_create", named ? { ...args, checkout } : args)
            .pipe(Effect.flip);
          expect((error as { detail?: string }).detail).toContain("outside_grant");
          expect(coordinator.checks.map((check) => check.request)).toEqual([
            {
              action: "open-pull-request",
              repository: "github.com/mayberuk/rucode",
              draft: false,
            },
          ]);
          expect(asked).toEqual([named ? checkout : "/workspace/worktree"]);
          expect(pushes).toEqual([]);
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("merges inside the grant and records one use", () =>
      Effect.gen(function* () {
        const coordinator = makeCoordinator(true);
        const { harness, actions } = yield* mergeHarness("mayberuk/rucode", coordinator.layer);
        const result = yield* harness.call("pull_request_merge", { expectedHeadSha: "abc123" });
        expect(result).toMatchObject({
          repository: "mayberuk/rucode",
          number: 42,
          state: "merged",
        });
        expect(actions).toMatchObject([{ number: 42, action: "merge" }]);
        expect(coordinator.checks).toEqual([
          {
            caller,
            request: { action: "merge", repository: "github.com/mayberuk/rucode", pullRequest: 42 },
            record: true,
          },
        ]);
        expect(coordinator.uses).toEqual([
          { action: "merge", repository: "github.com/mayberuk/rucode", pullRequest: 42 },
        ]);
      }),
    );

    it.effect("refuses a merge on another owner's repository and calls no forge", () =>
      Effect.gen(function* () {
        const coordinator = makeCoordinator(true);
        const { harness, actions } = yield* mergeHarness("Acme/App", coordinator.layer);
        const error = yield* harness
          .call("pull_request_merge", { expectedHeadSha: "abc123" })
          .pipe(Effect.flip);
        expect(error._tag).toBe("PullRequestForgeError");
        expect((error as { detail?: string }).detail).toBe(
          "outside_grant: outside-grant; raise a call card for Biruk instead",
        );
        expect(actions).toEqual([]);
        expect(coordinator.checks).toHaveLength(1);
        expect(coordinator.checks[0]?.request).toEqual({
          action: "merge",
          repository: "github.com/acme/app",
          pullRequest: 42,
        });
        expect(coordinator.uses).toEqual([]);
      }),
    );

    it.effect("refuses a merge when the grant check itself fails", () =>
      Effect.gen(function* () {
        // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the real coordinator needs a whole running server; only its grant answers matter here.
        const layer = Layer.mock(CoordinatorService)({
          isCoordinatorThread: () => Effect.succeed(true),
          checkGrant: () =>
            Effect.fail({
              _tag: "CoordinatorError",
              reason: "source_unreadable",
              detail: "store down",
              message: "source_unreadable: store down",
            } as unknown as CoordinatorError),
        });
        const { harness, actions } = yield* mergeHarness("mayberuk/rucode", layer);
        const error = yield* harness
          .call("pull_request_merge", { expectedHeadSha: "abc123" })
          .pipe(Effect.flip);
        expect((error as { detail?: string }).detail).toMatch(/^outside_grant:/);
        expect(actions).toEqual([]);
      }),
    );

    it.effect("refuses a non-draft create, even on a repository the grant names", () =>
      Effect.gen(function* () {
        const coordinator = makeCoordinator(true);
        const { harness, pushes } = yield* createHarness("mayberuk/x", coordinator.layer);
        const error = yield* harness
          .call("pull_request_create", { ...args, draft: false })
          .pipe(Effect.flip);
        expect(error._tag).toBe("PullRequestForgeError");
        expect((error as { detail?: string }).detail).toBe(
          "outside_grant: outside-grant; raise a call card for Biruk instead",
        );
        expect(coordinator.checks[0]?.request).toEqual({
          action: "open-pull-request",
          repository: "github.com/mayberuk/x",
          draft: false,
        });
        expect(pushes).toEqual([]);
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    );

    it.effect("refuses a draft create outside github.com/mayberuk", () =>
      Effect.gen(function* () {
        const coordinator = makeCoordinator(true);
        const { harness, pushes } = yield* createHarness("acme/app", coordinator.layer);
        const error = yield* harness
          .call("pull_request_create", { ...args, draft: true })
          .pipe(Effect.flip);
        expect((error as { detail?: string }).detail).toMatch(/^outside_grant: /);
        expect(pushes).toEqual([]);
        expect(coordinator.uses).toEqual([]);
      }),
    );

    it.effect("refuses a create in a project with no repository identity and creates nothing", () =>
      Effect.gen(function* () {
        const coordinator = makeCoordinator(true);
        const { harness, pushes } = yield* createHarness(null, coordinator.layer);
        const error = yield* harness
          .call("pull_request_create", { ...args, draft: true })
          .pipe(Effect.flip);
        expect(error._tag).toBe("PullRequestForgeError");
        expect((error as { detail?: string }).detail).toMatch(/^outside_grant: /);
        expect(coordinator.checks).toEqual([]);
        expect(pushes).toEqual([]);
        expect(yield* Ref.get(harness.commands)).toEqual([]);
      }),
    );

    it.effect.each([
      { asked: "asked for", input: { draft: true } },
      { asked: "defaulted", input: {} },
    ])("opens a draft, $asked, on github.com/mayberuk/x and records one use", ({ input }) =>
      Effect.gen(function* () {
        const coordinator = makeCoordinator(true);
        const { harness, pushes } = yield* createHarness("mayberuk/x", coordinator.layer);
        const result = yield* harness.call("pull_request_create", { ...args, ...input });
        expect(result).toMatchObject({ repository: "mayberuk/x", number: 43, created: true });
        expect(pushes).toEqual(["/workspace/worktree"]);
        expect(coordinator.checks).toEqual([
          {
            caller,
            request: {
              action: "open-pull-request",
              repository: "github.com/mayberuk/x",
              draft: true,
            },
            record: true,
          },
        ]);
        expect(coordinator.uses).toHaveLength(1);
      }),
    );

    it.effect("checks no grant for a thread that is not the coordinator", () =>
      Effect.gen(function* () {
        const coordinator = makeCoordinator(false);
        const merging = yield* mergeHarness("Acme/App", coordinator.layer);
        yield* merging.harness.call("pull_request_merge", { expectedHeadSha: "abc123" });
        expect(merging.actions).toMatchObject([{ action: "merge" }]);
        const creating = yield* createHarness("acme/app", coordinator.layer);
        yield* creating.harness.call("pull_request_create", args);
        expect(creating.pushes).toEqual(["/workspace/worktree"]);
        expect(coordinator.checks).toEqual([]);
      }),
    );

    it.effect("behaves as before when the coordinator service is absent", () =>
      Effect.gen(function* () {
        const merging = yield* mergeHarness("Acme/App", undefined);
        yield* merging.harness.call("pull_request_merge", { expectedHeadSha: "abc123" });
        expect(merging.actions).toMatchObject([{ action: "merge" }]);
        const creating = yield* createHarness("acme/app", undefined);
        yield* creating.harness.call("pull_request_create", args);
        expect(creating.pushes).toEqual(["/workspace/worktree"]);
      }),
    );
  });
});
