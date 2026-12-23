import {
  CommandId,
  EnvironmentId,
  EventId,
  IssueTrackerKind,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  SourceControlProviderKind,
  ThreadId,
  type IssueDetail,
  type IssueTrackerProjectBinding,
  type OrchestrationProjectShell,
  type OrchestrationV2DomainEvent,
  type ThreadIssueLink,
} from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  IssueTrackerError,
  type IssueTrackerApi,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
<<<<<<< HEAD
import * as NotesDriver from "@t3tools/issue-tracker-notes/server/driver";
=======
import * as DateTime from "effect/DateTime";
>>>>>>> refs/upstream-sync/pin
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import type { Tool } from "effect/ai";

<<<<<<< HEAD
import * as ServerConfig from "../../../config.ts";
=======
import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
>>>>>>> refs/upstream-sync/pin
import * as IssueService from "../../../issue/IssueService.ts";
import * as IssueTrackerRegistry from "../../../issue/IssueTrackerRegistry.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadIssueService from "../../../orchestration-v2/ThreadIssueService.ts";
import * as IssueTrackerBindings from "../../../persistence/IssueTrackerBindings.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { idleThreadProjection, liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as IssuesHandlers from "./handlers.ts";
import { IssuesToolkit } from "./tools.ts";

<<<<<<< HEAD
const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-issue-handlers-",
}).pipe(Layer.provideMerge(NodeServices.layer));

=======
const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
>>>>>>> refs/upstream-sync/pin
const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-1");
const RUN_ID = RunId.make("run-1");
const GITHUB = IssueTrackerKind.make("github");

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability>,
): McpInvocationContext.McpInvocationScope => ({
  environmentId: ENVIRONMENT_ID,
  requestNamespace: "provider-session-1",
  thread: {
    threadId: THREAD_ID,
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "Project",
  workspaceRoot: "/workspace/project",
  defaultModelSelection: null,
  scripts: [],
  repositoryIdentity: {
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
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

const detail: IssueDetail = {
  tracker: GITHUB,
  host: "github.com",
  scope: "t3tools/t3code",
  key: "7",
  displayKey: "#7",
  title: "Seven",
  url: "https://github.com/T3Tools/T3Code/issues/7",
  author: null,
  state: { category: "open", name: "open" },
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-02T00:00:00.000Z",
  closedAt: null,
  assignees: [],
  labels: [],
  commentCount: 0,
  projectId: PROJECT_ID,
  projectTitle: "Project",
  writable: true,
  capabilities: {
    create: true,
    edit: true,
    comment: true,
    labels: true,
    assignees: true,
    reactions: false,
    templates: false,
    linkedPullRequests: true,
    events: true,
    search: true,
  },
  states: [],
  viewerPermissions: { setState: true, comment: true, edit: true, labels: true, assignees: true },
  viewer: null,
  body: "",
  comments: [],
  commentsCursor: null,
  events: [],
  linkedPullRequests: [],
};

const defaultIssueOverrides: Partial<IssueService.IssueService["Service"]> = {
  detail: () => Effect.succeed(detail),
  linkMetadata: () => Effect.succeed(detail),
  projectScope: (projectId) =>
    Effect.succeed({
      projectId,
      tracker: GITHUB,
      host: "github.com",
      scope: "t3tools/t3code",
    }),
  resolveUrl: (url) =>
    Effect.succeed({
      projectId: PROJECT_ID,
      tracker: GITHUB,
      host: "github.com",
      scope: "t3tools/t3code",
      key: url.split("/").at(-1)!,
      writable: true,
    }),
};

<<<<<<< HEAD
const makeHarness = Effect.fn("makeIssuesToolkitHarness")(function* (
  issues: ReadonlyArray<ThreadIssueLink> = [],
  issueLayer?: Layer.Layer<IssueService.IssueService, PlatformError.PlatformError>,
) {
=======
interface HarnessOptions {
  readonly issues?: ReadonlyArray<ThreadIssueLink>;
  readonly trackers?: ReadonlyArray<StandaloneIssueTrackerApi>;
  readonly binding?: IssueTrackerProjectBinding;
  readonly issueOverrides?: Partial<IssueService.IssueService["Service"]> | null;
}

const makeHarness = Effect.fn("makeIssuesToolkitHarness")(function* (options: HarnessOptions = {}) {
>>>>>>> refs/upstream-sync/pin
  const links = yield* Ref.make<ReadonlyArray<ThreadIssueService.LinkThreadIssueInput>>([]);
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-issues-",
    name: "mcp-issues",
    environmentDescriptor: {
      environmentId: ENVIRONMENT_ID,
      label: "Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
  });
  const layerSeed = Layer.effectDiscard(
    Effect.gen(function* () {
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      yield* projectStore.apply({
        sequence: 1,
        eventId: EventId.make("seed:project:issues"),
        aggregateKind: "project",
        aggregateId: PROJECT_ID,
        occurredAt: project.createdAt,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId: PROJECT_ID,
          title: project.title,
          workspaceRoot: project.workspaceRoot,
          defaultModelSelection: null,
          scripts: [],
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
        },
      });
      const eventSink = yield* EventSink.EventSinkV2;
      const shell = {
        ...liveThreadShell(THREAD_ID),
        projectId: PROJECT_ID,
      };
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          id: EventId.make("seed:thread:issues"),
          type: "thread.created",
          threadId: THREAD_ID,
          occurredAt: DateTime.makeUnsafe(0),
          payload: idleThreadProjection(shell).thread,
        },
        {
          id: EventId.make("seed:run:issues"),
          type: "run.created",
          threadId: THREAD_ID,
          runId: RUN_ID,
          occurredAt: DateTime.makeUnsafe(0),
          payload: {
            id: RUN_ID,
            threadId: THREAD_ID,
            ordinal: 1,
            providerInstanceId: ProviderInstanceId.make("codex"),
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            providerThreadId: null,
            userMessageId: MessageId.make("msg:issues:1"),
            rootNodeId: null,
            activeAttemptId: null,
            status: "running",
            requestedAt: DateTime.makeUnsafe(0),
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ];
      yield* eventSink.write({ events });
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      for (const [index, issue] of (options.issues ?? []).entries()) {
        yield* orchestrator.dispatch({
          type: "thread.issue.link",
          commandId: CommandId.make(`seed:issue-link:${index}`),
          threadId: THREAD_ID,
          tracker: issue.tracker,
          host: issue.host,
          scope: issue.scope,
          key: issue.key,
          projectId: issue.projectId,
          url: issue.url,
          displayKey: issue.displayKey,
          title: issue.title,
          source: issue.source,
        });
      }
      if (options.binding !== undefined) {
        const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
        yield* bindings.set({
          projectId: PROJECT_ID,
          binding: options.binding,
          updatedAt: project.updatedAt,
        });
      }
    }),
  );

  const layerBindings = IssueTrackerBindings.layer.pipe(Layer.provideMerge(layerBase));
  const layerSupport = layerSeed.pipe(Layer.provideMerge(layerBindings));
  const layerProjects = Layer.merge(
    layerSupport,
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) =>
        ProjectService.ProjectService.of({
          ...real,
          getShell: (id) =>
            Effect.succeed(id === PROJECT_ID ? Option.some(project) : Option.none()),
          listShells: () => Effect.succeed([project]),
        }),
      ),
    ).pipe(Layer.provide(layerSupport)),
  );
  const layerRealIssueService = IssueService.layer.pipe(
    Layer.provide(
      Layer.succeed(
        IssueTrackerRegistry.IssueTrackerRegistry,
        IssueTrackerRegistry.fromTrackers(options.trackers ?? []),
      ),
    ),
    Layer.provideMerge(layerProjects),
  );
  const overrides =
    options.issueOverrides === null ? undefined : (options.issueOverrides ?? defaultIssueOverrides);
  const layerIssueService =
    overrides === undefined
      ? layerRealIssueService
      : Layer.merge(
          layerRealIssueService,
          Layer.effect(
            IssueService.IssueService,
            Effect.map(IssueService.IssueService, (real) =>
              IssueService.IssueService.of({ ...real, ...overrides }),
            ),
          ).pipe(Layer.provide(layerRealIssueService)),
        );
  const layerThreadIssues = Layer.effect(
    ThreadIssueService.ThreadIssueService,
    Effect.map(ThreadIssueService.ThreadIssueService, (real) =>
      ThreadIssueService.ThreadIssueService.of({
        ...real,
        link: (input) =>
          Ref.update(links, (recorded) => [...recorded, input]).pipe(
            Effect.andThen(real.link(input)),
          ),
      }),
    ),
  ).pipe(Layer.provide(ThreadIssueService.layer), Layer.provideMerge(layerIssueService));

  const built = yield* Layer.build(
    McpToolAccess.HandlersLayer.layer(IssuesHandlers.layer).pipe(
      Layer.provideMerge(layerThreadIssues),
    ),
  );
  const toolkit = yield* IssuesToolkit.pipe(Effect.provideContext(built));
  const threadIssues = yield* ThreadIssueService.ThreadIssueService.pipe(
    Effect.provideContext(built),
  );
  const call = <Name extends keyof typeof IssuesToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["issues"],
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof IssuesToolkit.tools)[Name]>,
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities)),
      Effect.provideContext(built),
    );
  return { links, call, threadIssues };
});

const LINEAR = IssueTrackerKind.make("linear");

const makeLinearTracker = (
  overrides: Partial<StandaloneIssueTrackerApi>,
): StandaloneIssueTrackerApi => ({
  kind: LINEAR,
  capabilities: detail.capabilities,
  standalone: {
    tracker: LINEAR,
    displayName: "Linear",
    host: "linear.app",
    scopeNoun: "team",
    credential: { label: "Personal API key", helpUrl: null },
  },
  parseIssueUrl: () => null,
  probeCredential: () => Effect.succeed({ account: "user", scopes: [] }),
  getViewer: () => Effect.succeed("user"),
  listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
  getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
  getIssue: () => Effect.die("unused"),
  ...overrides,
});

describe("issue toolkit handlers", () => {
  it.effect("returns a Linear issue by URL with one issue read left before the rate limit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const url = "https://linear.app/acme/issue/ENG-7/seven";
        const readsLeft = yield* Ref.make(1);
        const linear = makeLinearTracker({
          parseIssueUrl: (link) =>
            link.href === url
              ? { host: "linear.app", workspace: "acme", scope: "ENG", key: "ENG-7" }
              : null,
          getIssue: ({ key }) =>
            Ref.getAndUpdate(readsLeft, (left) => left - 1).pipe(
              Effect.flatMap((left) =>
                left > 0
                  ? Effect.succeed({
                      ...detail,
                      reactions: [],
                      key,
                      url,
                      displayKey: key,
                      body: "Repro steps",
                    })
                  : Effect.fail(
                      new IssueTrackerError({
                        tracker: LINEAR,
                        operation: "getIssue",
                        reason: "rate-limited",
                        detail: "Linear's rate limit was reached.",
                      }),
                    ),
              ),
            ),
<<<<<<< HEAD
          ),
      };
      const issueLayer = IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            serverConfigLayer,
            projectLayer,
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
            Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
              list: () => Effect.succeed(new Map([[PROJECT_ID, { tracker, scope: "ENG" }]])),
            }),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([linear]),
            ),
          ),
        ),
      );
      const harness = yield* makeHarness([], issueLayer);
      const result = yield* harness.call("read_issue", { url }).pipe(Effect.result);
      expect(result).toMatchObject({
        _tag: "Success",
        success: { url, displayKey: "ENG-7", title: "Seven", body: "Repro steps" },
      });
    }),
=======
        });
        const harness = yield* makeHarness({
          trackers: [linear],
          binding: { tracker: LINEAR, scope: "ENG" },
          issueOverrides: null,
        });
        const result = yield* harness.call("read_issue", { url }).pipe(Effect.result);
        expect(result).toMatchObject({
          _tag: "Success",
          success: { url, displayKey: "ENG-7", title: "Seven", body: "Repro steps" },
        });
      }),
    ),
>>>>>>> refs/upstream-sync/pin
  );

  describe("in a project with a git host and notes", () => {
    const makeGitHostAndNotes = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-issue-handlers-notes-" });
      const notes = yield* NotesDriver.make({ directory: Effect.succeed(folder) });
      const asked = yield* Ref.make<ReadonlyArray<string>>([]);
      const github: IssueTrackerApi = {
        kind: GITHUB,
        capabilities: detail.capabilities,
        getViewer: () => Effect.succeed("user"),
        listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
        getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
        getIssue: ({ key }) =>
          Ref.update(asked, (keys) => [...keys, key]).pipe(
            Effect.andThen(
              key === "7"
                ? Effect.succeed({ ...detail, reactions: [], body: "From GitHub" })
                : Effect.fail(
                    new IssueTrackerError({
                      tracker: GITHUB,
                      operation: "getIssue",
                      reason: "not-found",
                      detail: "GitHub has no issue with that key.",
                    }),
                  ),
            ),
          ),
        setState: () => Effect.die("A note's state was set on GitHub."),
      };
      const issueLayer = IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            serverConfigLayer,
            projectLayer,
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
            Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
              list: () => Effect.succeed(new Map()),
            }),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([github, notes]),
            ),
          ),
        ),
      );
      const harness = yield* makeHarness([], issueLayer);
      const created = yield* notes.create!({
        cwd: project.workspaceRoot,
        host: "notes",
        scope: "notes",
        title: "Cut the invoice",
        body: "Send it on Friday",
        labels: [],
        assignees: [],
      });
      return { harness, asked, created };
    }).pipe(Effect.provide(NodeServices.layer));

    it.effect("reads a note by key and by URL, and a GitHub key still goes to GitHub", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { harness, asked, created } = yield* makeGitHostAndNotes;

          const byKey = yield* harness.call("read_issue", { key: created.key });
          const byUrl = yield* harness.call("read_issue", { url: created.url });
          const onGitHub = yield* harness.call("read_issue", { key: "7" });

          expect(byKey).toMatchObject({
            tracker: "notes",
            host: "notes",
            key: created.key,
            title: "Cut the invoice",
            body: "Send it on Friday",
          });
          expect(byUrl).toMatchObject({
            tracker: "notes",
            key: created.key,
            title: "Cut the invoice",
            url: created.url,
          });
          expect(onGitHub).toMatchObject({ tracker: "github", body: "From GitHub" });
          expect(yield* Ref.get(asked)).toEqual(["7"]);
        }),
      ),
    );

    it.effect("sets a note's state by key and by URL", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { harness, created } = yield* makeGitHostAndNotes;

          yield* harness.call("set_issue_state", { key: created.key, state: "Done" });
          expect(yield* harness.call("read_issue", { key: created.key })).toMatchObject({
            state: { category: "closed", name: "Done" },
          });
          yield* harness.call("set_issue_state", { url: created.url, state: "In progress" });
          expect(yield* harness.call("read_issue", { url: created.url })).toMatchObject({
            state: { category: "open", name: "In progress" },
          });
        }),
      ),
    );

    it.effect("links a note to the thread by key and by URL", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { harness, created } = yield* makeGitHostAndNotes;

          const byKey = yield* harness.call("link_issue", { key: created.key });
          const byUrl = yield* harness.call("link_issue", { url: created.url });

          expect(byKey).toMatchObject({ tracker: "notes", key: created.key, url: created.url });
          expect(byUrl).toMatchObject({ tracker: "notes", key: created.key });
        }),
      ),
    );
  });

  it.effect("files an issue in the bound Linear team an agent names", () =>
<<<<<<< HEAD
    Effect.gen(function* () {
      const tracker = IssueTrackerKind.make("linear");
      const host = "linear.app";
      const filedIn = yield* Ref.make<ReadonlyArray<string>>([]);
      const linear: StandaloneIssueTrackerApi = {
        kind: tracker,
        capabilities: detail.capabilities,
        standalone: {
          tracker,
          displayName: "Linear",
          host,
          scopeNoun: "team",
          credential: { label: "Personal API key", helpUrl: null },
        },
        parseIssueUrl: () => null,
        probeCredential: () => Effect.succeed({ account: "user", scopes: [] }),
        getViewer: () => Effect.succeed("user"),
        listIssues: () => Effect.succeed({ items: [], nextCursor: null }),
        getComments: () => Effect.succeed({ comments: [], nextCursor: null }),
        getIssue: () => Effect.die("unused"),
        create: ({ scope }) =>
          Ref.update(filedIn, (teams) => [...teams, scope]).pipe(
            Effect.as({
              key: `${scope}-1`,
              url: `https://linear.app/acme/issue/${scope}-1`,
              displayKey: `${scope}-1`,
            }),
          ),
      };
      const issueLayer = IssueService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            serverConfigLayer,
            projectLayer,
            Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
            Layer.mock(IssueTrackerBindings.IssueTrackerBindingsRepository)({
              list: () =>
                Effect.succeed(
                  new Map([[PROJECT_ID, { tracker, scope: "ENG", additionalScopes: ["OPS"] }]]),
                ),
            }),
            Layer.succeed(
              IssueTrackerRegistry.IssueTrackerRegistry,
              IssueTrackerRegistry.fromTrackers([linear]),
=======
    Effect.scoped(
      Effect.gen(function* () {
        const filedIn = yield* Ref.make<ReadonlyArray<string>>([]);
        const linear = makeLinearTracker({
          create: ({ scope }) =>
            Ref.update(filedIn, (teams) => [...teams, scope]).pipe(
              Effect.as({
                key: `${scope}-1`,
                url: `https://linear.app/acme/issue/${scope}-1`,
                displayKey: `${scope}-1`,
              }),
>>>>>>> refs/upstream-sync/pin
            ),
        });
        const harness = yield* makeHarness({
          trackers: [linear],
          binding: { tracker: LINEAR, scope: "ENG", additionalScopes: ["OPS"] },
          issueOverrides: null,
        });

        expect(
          yield* harness.call("create_issue", { title: "Backup ran twice", scope: "ops" }),
        ).toMatchObject({ tracker: LINEAR, scope: "OPS", key: "OPS-1" });
        expect(yield* harness.call("create_issue", { title: "Label typo" })).toMatchObject({
          scope: "ENG",
          key: "ENG-1",
        });
        const unbound = yield* harness
          .call("create_issue", { title: "Flaky test", scope: "QA" })
          .pipe(Effect.flip);
        expect(unbound).toMatchObject({ _tag: "IssueOperationError", reason: "not-found" });
        expect(unbound.message).toContain("Use one of: ENG, OPS.");
        expect(yield* Ref.get(filedIn)).toEqual(["OPS", "ENG"]);
      }),
    ),
  );

  it.effect("refuses a credential without the issues capability", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const error = yield* harness
          .call("list_thread_issues", {}, ["pull-requests"])
          .pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "McpCapabilityUnavailableError",
          capability: "issues",
        });
        // Naming the project or the issue outright must not skip the check.
        const refused = { _tag: "McpCapabilityUnavailableError", capability: "issues" };
        expect(
          yield* harness
            .call("list_issues", { projectId: PROJECT_ID }, ["pull-requests"])
            .pipe(Effect.flip),
        ).toMatchObject(refused);
        expect(
          yield* harness
            .call("read_issue", { projectId: PROJECT_ID, key: "7" }, ["pull-requests"])
            .pipe(Effect.flip),
        ).toMatchObject(refused);
        expect(
          yield* harness
            .call("read_issue", { projectId: PROJECT_ID, url: detail.url }, ["pull-requests"])
            .pipe(Effect.flip),
        ).toMatchObject(refused);
      }),
    ),
  );

  it.effect("links by URL with source agent on the token's thread", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness();
        const result = yield* harness.call("link_issue", {
          url: "https://github.com/T3Tools/T3Code/issues/7",
        });
        expect(result).toEqual({
          projectId: PROJECT_ID,
          tracker: "github",
          host: "github.com",
          scope: "t3tools/t3code",
          key: "7",
          url: "https://github.com/T3Tools/T3Code/issues/7",
          alreadyLinked: false,
        });
        expect(yield* Ref.get(harness.links)).toEqual([
          {
            threadId: THREAD_ID,
            ref: {
              projectId: PROJECT_ID,
              tracker: "github",
              host: "github.com",
              scope: "t3tools/t3code",
              key: "7",
            },
            url: "https://github.com/T3Tools/T3Code/issues/7",
            displayKey: detail.displayKey,
            title: detail.title,
            source: "agent",
          },
        ]);
      }),
    ),
  );

  it.effect("reads but refuses to link an issue another project only lends its tracker for", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const lent = { ...detail, projectId: ProjectId.make("other"), writable: false };
        const harness = yield* makeHarness({
          issueOverrides: {
            detail: () => Effect.succeed(lent),
            linkMetadata: () => Effect.succeed(lent),
            resolveUrl: (url) =>
              Effect.succeed({
                projectId: ProjectId.make("other"),
                tracker: GITHUB,
                host: "github.com",
                scope: "acme/api",
                key: url.split("/").at(-1)!,
                writable: false,
              }),
          },
        });
        const url = "https://github.com/acme/api/issues/5";
        expect(yield* harness.call("read_issue", { url })).toMatchObject({ key: "5" });
        for (const params of [{ url }, { url, projectId: PROJECT_ID }]) {
          expect(yield* harness.call("link_issue", params).pipe(Effect.flip)).toMatchObject({
            _tag: "IssueOperationError",
            operation: "link",
          });
        }
        expect(yield* Ref.get(harness.links)).toEqual([]);
      }),
    ),
  );

  it.effect("lists linked issues from the thread shell as they were named when linked", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          issues: [
            {
              tracker: GITHUB,
              host: "github.com",
              scope: "t3tools/t3code",
              key: "7",
              projectId: PROJECT_ID,
              url: detail.url,
              source: "manual",
              linkedAt: "2026-08-10T00:00:00.000Z",
              displayKey: "#7",
              title: "Seven",
            },
          ],
        });
        const result = yield* harness.call("list_thread_issues", {});
        expect(result.issues).toMatchObject([{ key: "7", title: "Seven", displayKey: "#7" }]);
        const unlinked = yield* harness.call("unlink_issue", { url: detail.url });
        expect(unlinked.wasLinked).toBe(true);
      }),
    ),
  );

  describe.each([
    ["links a Linear issue by canonical key so linkedThreads and URL calls match", "ENG-7"],
    ["links a Linear issue by lowercase key so linkedThreads and URL calls match", "eng-7"],
  ] as const)("%s", (title, key) => {
    it.effect(title, () =>
      Effect.scoped(
        Effect.gen(function* () {
          const url = "https://linear.app/acme/issue/ENG-7/seven";
          const linear = makeLinearTracker({
            parseIssueUrl: (link) =>
              link.href === url
                ? { host: "linear.app", workspace: "acme", scope: "ENG", key: "ENG-7" }
                : null,
            getIssue: ({ key: requested }) => {
              const canonical = requested.trim().toUpperCase();
              return canonical === "ENG-7"
                ? Effect.succeed({
                    ...detail,
                    reactions: [],
                    key: canonical,
                    displayKey: canonical,
                    url,
                  })
                : Effect.fail(
                    new IssueTrackerError({
                      tracker: LINEAR,
                      operation: "getIssue",
                      reason: "not-found",
                      detail: "Not found",
                    }),
                  );
            },
          });
          const harness = yield* makeHarness({
            trackers: [linear],
            binding: { tracker: LINEAR, scope: "ENG" },
            issueOverrides: null,
          });

          const linked = yield* harness.call("link_issue", { key });
          expect(linked.alreadyLinked).toBe(false);

          const found = yield* harness.threadIssues.linkedThreads({
            tracker: LINEAR,
            host: "linear.app",
            scope: "ENG",
            key: "ENG-7",
          });
          expect(found.threads.map((thread) => thread.id)).toEqual([THREAD_ID]);

          const relinked = yield* harness.call("link_issue", { url });
          expect(relinked.alreadyLinked).toBe(true);
          expect((yield* harness.call("list_thread_issues", {})).issues).toHaveLength(1);

          const unlinked = yield* harness.call("unlink_issue", { url });
          expect(unlinked.wasLinked).toBe(true);

          expect((yield* harness.call("link_issue", { url })).alreadyLinked).toBe(false);
          expect((yield* harness.call("unlink_issue", { key })).wasLinked).toBe(true);
        }),
      ),
    );
  });
});
