import { assert, it } from "@effect/vitest";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AccountKey, AccountPoolKey } from "@t3tools/contracts/accounts";
import {
  EnvironmentId,
  CommandId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Command } from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ChatAttachmentId } from "@t3tools/contracts/chatAttachment";
import { ComposerContextId, type SlackContextRecord } from "@t3tools/contracts/composerContext";
import { SlackChannelId, SlackTs } from "@t3tools/contracts/slack";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import * as OrchestratorMcp from "../mcp/OrchestratorMcpService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerConfig from "../config.ts";
import { StopSwitch } from "../chief/services.ts";
import { createPendingAttachmentId } from "../attachmentStore.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ThreadMessageIntake from "./ThreadMessageIntake.ts";
import { unavailable } from "../coordinator/StopSwitch.ts";
import { CoordinatorThread } from "./IdleCompaction.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import type * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  approveLayoutCommands,
  layerTaskFoldersWithGit,
  type TaskFoldersTestState,
} from "../workspace/TaskFolders.testkit.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadLaunch from "./ThreadLaunchService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { THREAD_ORIGINS, type ThreadOrigin } from "./threadOrigins.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

const projectId = ProjectId.make("project:launch-test");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.1-codex",
} as const;

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: modelSelection.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("provider execution is disabled in launch tests"),
};

interface LaunchFixtureOptions {
  readonly workspaceRoot: string;
  readonly runSetup?: ProjectSetupScriptRunner.ProjectSetupScriptRunner["Service"]["runForThread"];
  readonly taskFolders?: Layer.Layer<TaskFolders.TaskFolders>;
  readonly generateBranchName?: TextGeneration.TextGeneration["Service"]["generateBranchName"];
  readonly serverSettings?: Parameters<typeof ServerSettings.layerTest>[0];
}

const makeLaunchFixture = (options: LaunchFixtureOptions) => {
  const project = {
    id: projectId,
    title: "Project",
    workspaceRoot: options.workspaceRoot,
    repositoryIdentity: null,
    faviconPath: null,
    defaultModelSelection: modelSelection,
    defaultThreadEnvMode: null,
    scripts: [],
    trackedFolders: [],
    pinnedAt: null,
    archivedAt: null,
    createdAt: "2026-06-20T00:00:00.000Z",
    updatedAt: "2026-06-20T00:00:00.000Z",
    deletedAt: null,
  } as const;

  const setupCalls: Array<ProjectSetupScriptRunner.ProjectSetupScriptRunnerInput> = [];
  const base = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-launch-test-",
    name: "thread-launch",
    baseDir: options.workspaceRoot,
    adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
    ...(options.serverSettings === undefined ? {} : { settings: options.serverSettings }),
  });
  const overrides = Layer.mergeAll(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (service) =>
        ProjectService.ProjectService.of({
          ...service,
          getById: (id) => Effect.succeed(id === projectId ? Option.some(project) : Option.none()),
          getByWorkspaceRoot: () => Effect.succeedSome(project),
        }),
      ),
    ),
    Layer.succeed(
      ProjectSetupScriptRunner.ProjectSetupScriptRunner,
      ProjectSetupScriptRunner.ProjectSetupScriptRunner.of({
        runForThread: (input) => {
          setupCalls.push(input);
          return options.runSetup?.(input) ?? Effect.succeed({ status: "no-script" as const });
        },
      }),
    ),
    Layer.effect(
      TextGeneration.TextGeneration,
      Effect.map(TextGeneration.TextGeneration, (service) =>
        TextGeneration.TextGeneration.of({
          ...service,
          generateThreadTitle: () => Effect.succeed({ title: "Generated title" }),
          generateBranchName:
            options.generateBranchName ?? (() => Effect.succeed({ branch: "generated-branch" })),
        }),
      ),
    ),
    options.taskFolders ??
      layerTaskFoldersWithGit({
        workspaceRoot: options.workspaceRoot,
        trackedFolders: [],
        thread: null,
      }).pipe(Layer.orDie),
    Layer.effect(
      ManagedProjectFolders.ManagedProjectFolders,
      Effect.map(ManagedProjectFolders.ManagedProjectFolders, (service) =>
        ManagedProjectFolders.ManagedProjectFolders.of({
          ...service,
          scratchRoot: Effect.succeedNone,
          settledScratchRoot: Effect.succeedNone,
          isScratchProject: () => Effect.succeed(false),
          folderForThread: () => Effect.succeedNone,
          namedProjectsRoot: "/projects",
        }),
      ),
    ),
  ).pipe(Layer.provideMerge(base));
  const layerLaunch = Layer.fresh(ThreadLaunch.layer).pipe(Layer.provideMerge(overrides));
  return {
    setupCalls,
    layer: Layer.merge(layerLaunch, EffectOutbox.layer.pipe(Layer.provide(overrides))),
  };
};

const makeGitRepo = Effect.fn("launchTest.makeGitRepo")(function* (prefix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const tmp = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  const repo = path.join(tmp, "repo");
  yield* fs.makeDirectory(repo);
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "launch@example.test"],
    ["config", "user.name", "Launch"],
    ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    yield* git.execute({ operation: "launch-test", cwd: repo, args });
  }
  return { tmp, repo, git };
});

const withGitRepo = <A, E>(
  prefix: string,
  run: (ctx: {
    readonly tmp: string;
    readonly repo: string;
    readonly git: GitVcsDriver.GitVcsDriver["Service"];
  }) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const ctx = yield* makeGitRepo(prefix);
    return yield* run(ctx);
  }).pipe(
    Effect.provide(
      GitVcsDriver.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
    Effect.scoped,
  );

function launchInput(options: {
  readonly command: string;
  readonly thread?: string;
  readonly message?: string;
  readonly workspace?: ThreadLaunch.ThreadLaunchInput["workspaceStrategy"];
}): ThreadLaunch.ThreadLaunchInput {
  return {
    origin: "app",
    commandId: CommandId.make(options.command),
    ...(options.thread === undefined ? {} : { threadId: ThreadId.make(options.thread) }),
    projectId,
    title: "New thread",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    workspaceStrategy: options.workspace ?? { type: "root" },
    ...(options.message === undefined
      ? {}
      : {
          initialMessage: {
            messageId: MessageId.make(`${options.command}:message`),
            text: options.message,
            attachments: [],
          },
        }),
    createdBy: "user",
    creationSource: "web",
  };
}

it.live("stores first-message Slack context for every launch origin that promises it", () =>
  withGitRepo("launch-slack-", ({ repo }) =>
    Effect.gen(function* () {
      const origins = (Object.keys(THREAD_ORIGINS) as ThreadOrigin[])
        .filter((origin) => origin !== "delegate-task" && origin !== "create-threads")
        .filter((origin) => THREAD_ORIGINS[origin].keepsSlackContext === true);
      assert.include(origins, "app");
      const slack: SlackContextRecord = {
        version: 1,
        kind: "slack",
        contextId: ComposerContextId.make("slack-conversation"),
        label: "#release",
        channelId: SlackChannelId.make("C0123456789"),
        threadTs: SlackTs.make("1760000000.000100"),
        permalink: "https://example.slack.com/archives/C0123456789/p1760000000000100",
      };
      const context = { version: 1, records: [slack] } as const;
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      // A second origin, so a launch that ignores the caller's origin fails.
      for (const origin of [...origins, "note" as const]) {
        const spans: Tracer.Span[] = [];
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            if (span.name === "ThreadLaunchService.launch") spans.push(span);
            return span;
          },
        });
        const messageId = MessageId.make(`message:${origin}:slack`);
        const { threadId } = yield* launches
          .launch({
            ...launchInput({ command: `launch:${origin}:slack` }),
            origin,
            initialMessage: {
              messageId,
              text: "Review this conversation",
              attachments: [],
              context,
            },
          })
          .pipe(Effect.withTracer(tracer));
        const messages = yield* threads.getMessagesById(threadId, [messageId]);
        assert.deepStrictEqual(messages.get(messageId)?.context, context, origin);
        assert.deepStrictEqual(
          spans.map((span) => span.attributes.get("thread.origin")),
          [origin],
        );
      }
    }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
  ),
);

const preparationSettled = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const initial = yield* threads.getThreadProjection(threadId);
    const initialStatus = initial.runs[0]?.status;
    if (
      initialStatus === "starting" ||
      initialStatus === "failed" ||
      initialStatus === "cancelled"
    ) {
      return initial;
    }
    yield* threads.streamStoredEventsFrom({ threadId }).pipe(
      Stream.filter((stored) => {
        if (stored.event.type !== "run.updated") return false;
        const status = stored.event.payload.status;
        return status === "starting" || status === "failed" || status === "cancelled";
      }),
      Stream.take(1),
      Stream.runDrain,
    );
    return yield* threads.getThreadProjection(threadId);
  });

it.live("records the starting commit from the launch folder and keeps it through updates", () =>
  withGitRepo("launch-start-commit-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({ operation: "launch-test", cwd: repo, args: ["branch", "base"] });
      const { commitSha: baseCommit } = yield* git.resolveCommit({ cwd: repo, revision: "base" });
      yield* git.execute({
        operation: "launch-test",
        cwd: repo,
        args: ["commit", "--allow-empty", "-m", "advance main"],
      });
      const { commitSha: mainCommit } = yield* git.resolveCommit({ cwd: repo, revision: "HEAD" });
      assert.notStrictEqual(baseCommit, mainCommit);

      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId } = yield* launches.launch(
          launchInput({
            command: "launch-start-commit-worktree",
            message: "Start in the worktree",
            workspace: { type: "worktree", baseRef: "base" },
          }),
        );
        const worktree = yield* preparationSettled(threadId);
        assert.strictEqual(worktree.runs[0]?.status, "starting");
        assert.strictEqual(worktree.thread.startCommit, baseCommit);
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("rename-started-thread"),
          threadId,
          title: "Renamed worktree chat",
          startCommit: mainCommit,
        });
        const renamed = yield* threads.getThreadProjection(threadId);
        assert.strictEqual(renamed.thread.title, "Renamed worktree chat");
        assert.strictEqual(renamed.thread.startCommit, baseCommit);

        const root = yield* launches.launch(
          launchInput({ command: "launch-start-commit-root", message: "Start in the project" }),
        );
        assert.strictEqual(
          (yield* preparationSettled(root.threadId)).thread.startCommit,
          mainCommit,
        );
      }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer));

      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const { threadId } = yield* launches.launch(
          launchInput({ command: "launch-without-git", message: "Start outside Git" }),
        );
        const outsideGit = yield* preparationSettled(threadId);
        assert.strictEqual(outsideGit.runs[0]?.status, "starting");
        assert.notProperty(outsideGit.thread, "startCommit");
      }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: tmp }).layer));
    }),
  ),
);

it.live("records an isolated delegate's starting commit only after preparing its worktree", () =>
  withGitRepo("delegate-start-commit-", ({ repo, git }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    const provider = ProviderRegistryMock.layer([
      {
        instanceId: modelSelection.instanceId,
        driver: codexAdapter.driver,
        enabled: true,
        installed: true,
        version: "test",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-06-20T00:00:00.000Z",
        models: [
          {
            slug: modelSelection.model,
            name: modelSelection.model,
            isCustom: false,
            capabilities: null,
          },
        ],
        slashCommands: [],
        skills: [],
      },
    ]);
    const mcpLayer = OrchestratorMcp.layer.pipe(
      Layer.provide(provider),
      Layer.provideMerge(fixture.layer),
    );

    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const mcp = yield* OrchestratorMcp.OrchestratorMcpService;
      const parent = yield* launches.launch(
        launchInput({
          command: "start-delegate-parent",
          message: "Delegate the follow-up",
          workspace: { type: "worktree", baseRef: "main" },
        }),
      );
      const { thread } = yield* preparationSettled(parent.threadId);
      const parentFolder = thread.worktreePath;
      const { commitSha: rootHead } = yield* git.resolveCommit({ cwd: repo, revision: "HEAD" });
      assert(parentFolder !== null);
      assert.strictEqual(thread.startCommit, rootHead);
      yield* git.execute({
        operation: "launch-test",
        cwd: parentFolder,
        args: ["commit", "--allow-empty", "-m", "Advance the parent checkout"],
      });
      const { commitSha: parentHead } = yield* git.resolveCommit({
        cwd: parentFolder,
        revision: "HEAD",
      });
      assert.notStrictEqual(parentHead, thread.startCommit);

      const scope: McpInvocationScope = {
        environmentId: EnvironmentId.make("env-local"),
        requestNamespace: "start-commit-delegate",
        thread: {
          threadId: parent.threadId,
          providerSessionId: "provider-session:start-commit-delegate",
          providerInstanceId: modelSelection.instanceId,
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 0,
      };
      const delegated = yield* mcp.delegateTask(scope, {
        task: "Check the follow-up.",
        target: { model: modelSelection.model },
        isolation: "worktree",
        mode: "async",
        clientRequestId: "isolated-start-commit",
      });
      const childId = delegated.childThreadId;
      assert(childId !== null);
      const created = yield* threads
        .streamStoredEventsFrom({
          threadId: childId,
          afterSequence: 0,
          eventType: "thread.created",
        })
        .pipe(
          Stream.map(({ event }) => event),
          Stream.runHead,
        );
      assert(Option.isSome(created) && created.value.type === "thread.created");
      assert.notProperty(created.value.payload, "startCommit");

      const child = yield* preparationSettled(childId);
      assert.strictEqual(child.runs[0]?.status, "starting");
      const childFolder = child.thread.worktreePath;
      assert(childFolder !== null);
      assert.notStrictEqual(childFolder, parentFolder);
      const { commitSha: childHead } = yield* git.resolveCommit({
        cwd: childFolder,
        revision: "HEAD",
      });
      assert.strictEqual(childHead, parentHead);
      assert.strictEqual(child.thread.startCommit, childHead);
    }).pipe(Effect.provide(mcpLayer));
  }),
);

it("strips client-supplied starting commits from creation, updates, and delegation", () => {
  const threadId = ThreadId.make("thread:client-starting-commit");
  const startCommit = "a".repeat(40);
  const provenance = { createdBy: "user", creationSource: "web" } as const;
  const commands = [
    {
      type: "thread.create",
      commandId: CommandId.make("client-create"),
      threadId,
      projectId,
      title: "New chat",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      startCommit,
      ...provenance,
    },
    {
      type: "thread.metadata.update",
      commandId: CommandId.make("client-update"),
      threadId,
      title: "Renamed chat",
      startCommit,
    },
    {
      type: "delegated_task.request",
      commandId: CommandId.make("client-delegate"),
      parentThreadId: threadId,
      parentRunId: RunId.make("run:client-delegate"),
      parentNodeId: NodeId.make("node:client-delegate"),
      task: "Review the change.",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      startCommit,
      ...provenance,
    },
  ] satisfies OrchestrationV2Command[];
  for (const command of commands) {
    const { startCommit: _startCommit, ...expected } = command;
    assert.deepStrictEqual(ThreadManagement.withCreationProvenance(command, provenance), expected);
  }
});

it.effect(
  "stores neither a fork nor a provider-created subagent with its parent's starting commit",
  () => {
    const parentId = ThreadId.make("thread:starting-commit-parent");
    const forkId = ThreadId.make("thread:starting-commit-fork");
    const childId = ThreadId.make("thread:starting-commit-subagent");
    const runId = RunId.make("run:starting-commit-parent");
    const base = McpToolkitSupport.makeMcpTestBaseLayer({
      name: "starting-commit-lineage",
      adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
    });
    const layer = ProviderEventIngestor.layer.pipe(
      Layer.provide(Layer.mergeAll(IdAllocator.layer, ProviderInstanceRegistry.layerEmpty)),
      Layer.provideMerge(base),
    );

    return Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const now = yield* DateTime.now;
      const startCommit = "a".repeat(40);
      const parent = makeThread(parentId, now, {
        projectId,
        modelSelection,
        providerInstanceId: modelSelection.instanceId,
        startCommit,
      });
      yield* eventSink.write({
        events: [
          threadCreatedEvent("parent-created", parent),
          runEvent("parent-run", "run.created", makeRun(parentId, runId, now, { modelSelection })),
        ],
      });

      yield* threads.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("fork-starting-commit-parent"),
        sourceThreadId: parentId,
        targetThreadId: forkId,
        sourcePoint: { type: "run", runId },
        createdBy: "user",
        creationSource: "web",
      });
      const { thread: fork } = yield* threads.getThreadProjection(forkId);
      assert.strictEqual(fork.lineage.parentThreadId, parentId);
      assert.notProperty(fork, "startCommit");

      yield* ingestor.ingestNormalized({
        threadId: parentId,
        runId,
        providerInstanceId: modelSelection.instanceId,
        providerSessionId: ProviderSessionId.make("provider-session:starting-commit-parent"),
        event: {
          type: "app_thread.created",
          driver: codexAdapter.driver,
          appThread: {
            ...parent,
            id: childId,
            title: "Provider subagent",
            createdBy: "agent",
            creationSource: "provider",
            lineage: {
              parentThreadId: parentId,
              relationshipToParent: "subagent",
              rootThreadId: parentId,
            },
          },
        },
      });
      const { thread: child } = yield* threads.getThreadProjection(childId);
      assert.strictEqual(child.lineage.parentThreadId, parentId);
      assert.notProperty(child, "startCommit");
      assert.strictEqual(
        (yield* threads.getThreadProjection(parentId)).thread.startCommit,
        startCommit,
      );
    }).pipe(Effect.provide(layer));
  },
);

it.live.each(["This coordinator is switched off.", "This coordinator reached today's limit."])(
  "refuses only the stopped coordinator's launches with %s",
  (reason) =>
    withGitRepo("launch-switch-", ({ repo }) => {
      const id = ThreadId.make("coordinator");
      return Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const request = {
          ...launchInput({ command: "new-driver", thread: "driver" }),
          launchedFrom: { threadId: id },
        };
        const { attachmentsDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const pending = ChatAttachmentId.make(createPendingAttachmentId()!);
        yield* fs.writeFile(path.join(attachmentsDir, pending + ".png"), new Uint8Array([1, 2, 3]));
        const before = yield* fs.readDirectory(attachmentsDir);
        const error = yield* Effect.flip(
          ThreadMessageIntake.launchThread({
            ...request,
            origin: "agent-launch",
            createdBy: "agent",
            initialMessage: {
              messageId: MessageId.make("new-driver:message"),
              text: "Start",
              attachments: [
                {
                  type: "image",
                  id: pending,
                  name: "screen.png",
                  mimeType: "image/png",
                  sizeBytes: 3,
                },
              ],
            },
          }).pipe(Effect.provide(DocumentText.layer.pipe(Layer.provide(NodeServices.layer)))),
        );
        assert.strictEqual(error.message, reason);
        assert.deepStrictEqual(yield* fs.readDirectory(attachmentsDir), before);
        const result = yield* launches.launch(request);
        assert.strictEqual(result.threadId, "driver");
        const unrelated = yield* launches.launch({
          ...launchInput({ command: "other-driver" }),
          origin: "agent-launch",
          createdBy: "agent",
          launchedFrom: { threadId: ThreadId.make("other") },
        });
        assert.notStrictEqual(unrelated.threadId, result.threadId);
      }).pipe(
        Effect.provide(
          makeLaunchFixture({ workspaceRoot: repo }).layer.pipe(
            Layer.provide(
              Layer.merge(
                Layer.succeed(CoordinatorThread, { read: Effect.succeed(id) }),
                Layer.succeed(StopSwitch, {
                  ...unavailable,
                  mayStart: Effect.succeed({ allowed: false, reason }),
                }),
              ),
            ),
          ),
        ),
      );
    }),
);

it.live("leaves delegated tasks and workflow agent steps out of the top-level list", () =>
  withGitRepo("launch-top-level-", ({ repo }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const handedOffFrom = {
        environmentId: EnvironmentId.make("environment:local"),
        threadId: ThreadId.make("thread:handoff-source"),
        title: "Handoff source",
        file: "/tmp/handoffs/source.md",
      };
      const handoffLaunch = {
        ...launchInput({ command: "command:top-level", thread: "thread:top-level" }),
        origin: "fresh-handoff" as const,
        handedOffFrom,
      };
      const launched = yield* launches.launch(handoffLaunch);
      const retried = yield* launches.launch(handoffLaunch);
      assert.equal(retried.threadId, launched.threadId);
      const shell = yield* threads.getThreadShell(launched.threadId);
      assert.deepEqual(shell?.handedOffFrom, handedOffFrom);
      const delegated = yield* launches.launch({
        ...launchInput({ command: "command:delegated", thread: "thread:delegated" }),
        origin: "agent-launch",
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: { sessionId: "mcp-session:linked", label: "Linked laptop" },
        delegatedFrom: {
          environmentId: EnvironmentId.make("environment:linked"),
          threadId: ThreadId.make("thread:remote-parent"),
          title: "Remote parent",
        },
      });
      const workflowStep = yield* launches.launch({
        ...launchInput({ command: "command:workflow-step", thread: "thread:workflow-step" }),
        origin: "workflow-step",
        createdBy: "system",
        creationSource: "server",
        workflowRun: {
          environmentId: EnvironmentId.make("environment:local"),
          runId: "run:1",
          workflow: "review",
          step: "agent",
        },
      });
      const listed = yield* threads.listProjectThreads({ projectId, includeSubagents: false });
      assert.deepEqual(
        listed.map((thread) => thread.id),
        [ThreadId.make("thread:top-level")],
      );
      const all = yield* threads.listProjectThreads({ projectId, includeSubagents: true });
      const allIds = all.map((thread) => thread.id);
      assert.include(allIds, delegated.threadId);
      assert.notInclude(allIds, workflowStep.threadId);
    }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
  ),
);

const spawnedLaunchInput = (parentThreadId: ThreadId) => ({
  ...launchInput({
    command: "command:launch:worker",
    thread: "thread:launch:worker",
  }),
  origin: "agent-launch" as const,
  threadId: ThreadId.make("thread:launch:worker"),
  parentThreadId,
  createdBy: "system" as const,
  creationSource: "server" as const,
  initialMessage: {
    messageId: MessageId.make("message:launch:worker"),
    text: "Start the delegated work.",
    attachments: [],
  },
});

it.live("launches a spawned child and commits its initial message", () =>
  withGitRepo("launch-spawned-", ({ repo }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const planner = yield* launches.launch(
        launchInput({ command: "command:launch:planner", thread: "thread:planner" }),
      );
      const launched = yield* launches.launch(spawnedLaunchInput(planner.threadId));

      assert.equal(launched.threadId, "thread:launch:worker");
      assert.deepEqual(launched.projection.thread.lineage, {
        parentThreadId: planner.threadId,
        relationshipToParent: null,
        rootThreadId: planner.threadId,
      });
      assert.deepEqual(
        launched.projection.messages.map(({ id, role, text }) => ({ id, role, text })),
        [{ id: "message:launch:worker", role: "user", text: "Start the delegated work." }],
      );
      assert.deepEqual(
        launched.projection.runs.map(({ userMessageId }) => userMessageId),
        ["message:launch:worker"],
      );
    }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
  ),
);

it.live.each(["sequential", "concurrent"] as const)(
  "reuses a spawned launch for a %s retry of its command",
  (order) =>
    withGitRepo("launch-spawned-retry-", ({ repo }) =>
      Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const planner = yield* launches.launch(
          launchInput({ command: "command:launch:planner", thread: "thread:planner" }),
        );
        const input = spawnedLaunchInput(planner.threadId);
        const results = yield* Effect.all([launches.launch(input), launches.launch(input)], {
          concurrency: order === "sequential" ? 1 : 2,
        });

        assert.deepEqual(
          results.map(({ threadId }) => threadId),
          ["thread:launch:worker", "thread:launch:worker"],
        );
        const listed = yield* threads.listProjectThreads({ projectId, includeSubagents: true });
        assert.sameMembers(
          listed.map(({ id }) => id),
          ["thread:planner", "thread:launch:worker"],
        );
        const projection = yield* threads.getThreadProjection(input.threadId);
        assert.deepEqual(
          projection.messages.map(({ id }) => id),
          ["message:launch:worker"],
        );
        assert.deepEqual(
          projection.runs.map(({ userMessageId }) => userMessageId),
          ["message:launch:worker"],
        );
      }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
    ),
);

it.live("rejects a spawned launch with a missing parent before committing its first turn", () =>
  withGitRepo("launch-spawned-orphan-", ({ repo }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = spawnedLaunchInput(ThreadId.make("thread:missing-parent"));
      const rejected = yield* launches.launch(input).pipe(Effect.flip);

      assert.include(rejected, { _tag: "ThreadLaunchError", operation: "create-thread" });
      assert.isNull(yield* threads.getThreadShell(input.threadId));
      assert.equal(yield* threads.getThreadEventSequence(input.threadId), 0);
    }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
  ),
);

it.live("creates a launched thread with its initial account mode", () =>
  withGitRepo("launch-account-mode-", ({ repo }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const accountMode = { _tag: "pinned" as const, accountKey: AccountKey.make("account:spare") };
      const launched = yield* launches.launch({
        ...launchInput({
          command: "command:launch:account-mode",
          thread: "thread:launch:account-mode",
        }),
        accountMode,
      });

      assert.deepEqual(launched.projection.thread.accountMode, accountMode);
      assert.deepEqual(launched.projection.thread.accountChoice, accountMode);
    }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
  ),
);

it.live("a draft saves its pool, pick and crossing at creation, once across retries", () =>
  withGitRepo("launch-account-choice-", ({ repo }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const poolId = AccountPoolKey.make("pool:draft");
      const choice = { _tag: "picked", accountKey: AccountKey.make("account:spare") } as const;
      const crossing = {
        target: { _tag: "pool", poolId },
        fromOwner: "personal",
        toOwner: "org:work",
      } as const;
      const input = {
        ...launchInput({ command: "launch:draft", message: "Start" }),
        choice,
        poolId,
        crossings: [crossing],
      };
      const {
        projection: { thread },
      } = yield* launches.launch(input);
      assert.deepEqual(thread.accountMode, { _tag: "automatic" });
      assert.deepEqual(thread.accountChoice, choice);
      assert.deepEqual(thread.accountPool, { poolId, from: "thread" });
      const accepted = [{ ...crossing, at: thread.createdAt }];
      assert.deepEqual(thread.acceptedCrossings, accepted);
      const retry = yield* launches.launch(input);
      assert.strictEqual(retry.projection.thread.id, thread.id);
      assert.deepEqual(retry.projection.thread.acceptedCrossings, accepted);
    }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
  ),
);

it.live("bounds concurrent first launches to one thread per command and replays idempotently", () =>
  withGitRepo("launch-concurrent-", ({ repo }) =>
    Effect.gen(function* () {
      const setupEntered = yield* Deferred.make<void>();
      const allowSetup = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: () =>
          Deferred.succeed(setupEntered, undefined).pipe(
            Effect.andThen(Deferred.await(allowSetup)),
            Effect.as({ status: "no-script" as const }),
          ),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const reviewPullRequest = {
          host: "github.com",
          repository: "acme/app",
          number: 42,
          url: "https://github.com/acme/app/pull/42",
        };
        const request = {
          reviewPullRequest,
          ...launchInput({
            command: "command:launch:concurrent",
            message: "Race me",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        };
        const results = yield* Effect.all(
          [launches.launch(request).pipe(Effect.exit), launches.launch(request).pipe(Effect.exit)],
          { concurrency: "unbounded" },
        );
        const winner = results.find(Exit.isSuccess);
        assert.isDefined(winner);
        const threadId = winner!.value.threadId;
        for (const result of results) {
          if (Exit.isSuccess(result)) {
            assert.equal(result.value.threadId, threadId);
            continue;
          }
          const error = Cause.findErrorOption(result.cause).pipe(Option.getOrThrow);
          assert.equal(error._tag, "ThreadLaunchError");
          const retried = yield* launches.launch(request);
          assert.equal(retried.threadId, threadId);
        }

        const replayed = yield* launches.launch(request);
        assert.equal(replayed.threadId, threadId);

        const listed = yield* threads.listProjectThreads({
          projectId,
          includeSubagents: false,
        });
        assert.equal(listed.length, 1);
        const projection = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(projection.thread.pullRequests, [
          {
            ...reviewPullRequest,
            source: "agent",
            reviewTarget: true,
            linkedAt: DateTime.formatIso(projection.thread.createdAt),
            snapshot: null,
            stack: null,
          },
        ]);
        assert.equal(projection.messages.length, 1);
        assert.equal(projection.runs.length, 1);
        yield* Deferred.await(setupEntered);
        assert.equal(fixture.setupCalls.length, 1);
        yield* Deferred.succeed(allowSetup, undefined);
        const settled = yield* preparationSettled(threadId);
        assert.equal(settled.runs[0]?.status, "starting");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a client without a base can launch in a plain folder but must choose a branch in a Git repository",
  () =>
    withGitRepo("launch-check-project-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const plain = (yield* Path.Path).join(tmp, "plain");
        yield* fs.makeDirectory(plain);
        const request = { projectId, workspaceStrategy: { type: "worktree" } } as const;
        const resolve = Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy(request),
        );
        assert.deepEqual(
          yield* resolve.pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: plain }).layer)),
          { type: "root" },
        );
        const error = yield* resolve.pipe(
          Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer),
          Effect.flip,
        );
        assert.instanceOf(error, ThreadLaunch.ThreadLaunchBaseRefRequiredError);
        const selected = yield* Effect.flatMap(ThreadLaunch.ThreadLaunchService, (launches) =>
          launches.resolveClientWorkspaceStrategy({
            projectId,
            workspaceStrategy: {
              type: "worktree",
              plainProjectBaseRef: "release",
              repositories: [{ path: repo }],
            },
          }),
        ).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: tmp }).layer));
        assert.deepEqual(selected, {
          type: "worktree",
          baseRef: "release",
          repositories: [{ path: repo }],
        });
      }),
    ),
);

it.live("an agent's launch never starts work above the modes it asks for", () =>
  withGitRepo("launch-mode-ceiling-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const created = yield* launches.launch(
        launchInput({ command: "command:launch:narrowed-retry", thread: "thread:narrowed" }),
      );
      const failed = yield* launches
        .launch({
          ...launchInput({
            command: "command:launch:narrowed-retry",
            thread: "thread:narrowed",
            message: "Run this",
          }),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          origin: "agent-launch",
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadLaunchError");
      if (failed._tag === "ThreadLaunchError") {
        assert.equal(failed.operation, "dispatch-message");
      }
      const projection = yield* threads.getThreadProjection(created.threadId);
      assert.equal(projection.runs.length, 0);
      assert.equal(projection.messages.length, 0);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live("a run asked for a result stores what its agent submits once it fits the schema", () =>
  withGitRepo("launch-output-schema-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo, runSetup: () => Effect.never });
    const outputSchema = {
      type: "object",
      properties: { verdict: { enum: ["merge", "fix-first"] } },
      required: ["verdict"],
    };
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const input = launchInput({
        command: "command:output:launch",
        thread: "thread:output",
        message: "Review it",
        workspace: { type: "worktree", baseRef: "main" },
      });
      const launched = yield* launches.launch({
        ...input,
        initialMessage: { ...input.initialMessage!, outputSchema },
      });
      const submit = (command: string, json: string) =>
        threads.submitRunOutput({
          threadId: launched.threadId,
          commandId: CommandId.make(command),
          json,
        });

      const rejected = yield* submit("command:output:bad", '{"verdict":"maybe"}').pipe(Effect.flip);
      assert.equal(rejected._tag, "ThreadManagementRunOutputRejectedError");
      const unparsed = yield* submit("command:output:text", "merge").pipe(Effect.flip);
      assert.include(unparsed.message, "not valid JSON");

      const accepted = yield* submit("command:output:good", '{"verdict":"merge","note":"kept"}');
      const stored = (yield* threads.getThreadProjection(launched.threadId)).runs.find(
        (run) => run.id === accepted.runId,
      );
      assert.deepStrictEqual(stored?.outputSchema, outputSchema);
      assert.deepStrictEqual(stored?.output?.value, { verdict: "merge", note: "kept" });

      // Asking for a structured result queues instead of steering into an active run.
      const next = yield* threads.sendToThread({
        projectId,
        commandId: CommandId.make("command:output:next"),
        threadId: launched.threadId,
        messageId: MessageId.make("message:output:next"),
        text: "Review it again",
        attachments: [],
        mode: "steer",
        outputSchema,
        createdBy: "agent",
        creationSource: "mcp",
      });
      assert.equal(next.delivery, "queued");
      assert.deepStrictEqual(next.run.outputSchema, outputSchema);
      assert.isUndefined(next.run.output);

      const unusable = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make("command:output:unusable"),
          threadId: launched.threadId,
          messageId: MessageId.make("message:output:unusable"),
          text: "Review it again",
          attachments: [],
          mode: "queue",
          outputSchema: { $ref: "#/$defs/Missing" },
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(Effect.result);
      assert.isTrue(Result.isFailure(unusable));
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "a worktree launch runs setup scripts and layout commands only with full-access permission",
  () =>
    withGitRepo("launch-layout-auth-", ({ tmp, repo }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const ran = path.join(tmp, "ran");
        yield* fs.writeFileString(
          path.join(repo, "t3.json"),
          JSON.stringify({
            worktreeLayout: {
              create: `echo create >> "${ran}" && git worktree add -q -b "$T3_WORKTREE_BRANCH" "$T3_WORKTREE_PROJECT_PATH"`,
            },
          }),
        );
        const state: TaskFoldersTestState = {
          workspaceRoot: repo,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(repo, { prefix: "t3-launch-layout-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );
        const readRan = fs.readFileString(ran).pipe(Effect.orElseSucceed(() => ""));

        yield* Effect.gen(function* () {
          yield* approveLayoutCommands;
          const fixture = makeLaunchFixture({
            workspaceRoot: repo,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const threads = yield* ThreadManagement.ThreadManagementService;

            // Link below full access is refused before running the layout command.
            const limitedLink = yield* launches.launch({
              ...launchInput({
                command: "launch:limited-link",
                thread: "thread:limited-link",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/limited-link" },
              }),
              origin: "agent-launch",
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "auto-accept-edits",
              },
            });
            const limitedResult = yield* preparationSettled(limitedLink.threadId);
            assert.equal(limitedResult.runs[0]?.status, "failed");
            assert.isNull(limitedResult.thread.worktreePath);
            assert.equal(yield* readRan, "");

            // Agent asker below full access is also refused even when requesting full-access child.
            const askerId = ThreadId.make("thread:asker-auto");
            yield* threads.dispatch({
              type: "thread.create",
              commandId: CommandId.make("asker:auto"),
              threadId: askerId,
              projectId,
              title: "Asker",
              modelSelection,
              runtimeMode: "auto",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdBy: "user",
              creationSource: "web",
            });
            const belowInput = launchInput({
              command: "launch:below-asker",
              thread: "thread:below-asker",
              message: "Start",
              workspace: { type: "worktree", baseRef: "main", branch: "feature/below-asker" },
            });
            const below = yield* launches.launch({
              ...belowInput,
              initialMessage: { ...belowInput.initialMessage!, senderThreadId: askerId },
              origin: "agent-launch",
              createdBy: "agent",
              creationSource: "mcp",
            });
            assert.equal((yield* preparationSettled(below.threadId)).runs[0]?.status, "failed");
            assert.equal(yield* readRan, "");

            // Full-access link runs both the approved layout command and setup script.
            const full = yield* launches.launch({
              ...launchInput({
                command: "launch:full",
                thread: "thread:full",
                message: "Start",
                workspace: { type: "worktree", baseRef: "main", branch: "feature/full" },
              }),
              origin: "agent-launch",
              createdBy: "agent",
              creationSource: "mcp",
              linkOrigin: {
                sessionId: "mcp-session:linked",
                label: "Linked laptop",
                access: "full-access",
              },
            });
            const fullSettled = yield* preparationSettled(full.threadId);
            assert.equal(fullSettled.runs[0]?.status, "starting");
            assert.equal(yield* readRan, "create\n");
            assert.equal(fixture.setupCalls.length, 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live("a plain worktree checkout skips project setup scripts for links below full access", () =>
  withGitRepo("launch-plain-setup-auth-", ({ repo }) => {
    const fixture = makeLaunchFixture({ workspaceRoot: repo });
    return Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const limited = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-limited",
          thread: "thread:plain-limited",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-limited" },
        }),
        origin: "agent-launch",
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "auto-accept-edits",
        },
      });
      assert.equal((yield* preparationSettled(limited.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 0);

      const full = yield* launches.launch({
        ...launchInput({
          command: "launch:plain-full",
          thread: "thread:plain-full",
          message: "Start",
          workspace: { type: "worktree", baseRef: "main", branch: "feature/plain-full" },
        }),
        origin: "agent-launch",
        createdBy: "agent",
        creationSource: "mcp",
        linkOrigin: {
          sessionId: "mcp-session:linked",
          label: "Linked laptop",
          access: "full-access",
        },
      });
      assert.equal((yield* preparationSettled(full.threadId)).runs[0]?.status, "starting");
      assert.equal(fixture.setupCalls.length, 1);
    }).pipe(Effect.provide(fixture.layer));
  }),
);

it.live(
  "cancels tracked worktree setup before provider work is released and cleans up the worktree",
  () =>
    withGitRepo("launch-cancel-setup-", ({ repo, git }) =>
      Effect.gen(function* () {
        const setupEntered = yield* Deferred.make<void>();
        const fixture = makeLaunchFixture({
          workspaceRoot: repo,
          runSetup: () =>
            Deferred.succeed(setupEntered, undefined).pipe(Effect.andThen(Effect.never)),
        });
        yield* Effect.gen(function* () {
          const launches = yield* ThreadLaunch.ThreadLaunchService;
          const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
          const threads = yield* ThreadManagement.ThreadManagementService;
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const input = launchInput({
            command: "command:launch:cancel-setup",
            thread: "thread:cancel-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          });
          const launched = yield* launches.launch(input);
          yield* Deferred.await(setupEntered);
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "running");
          assert.isTrue(yield* tracker.cancel(launched.threadId));
          assert.equal((yield* tracker.get(launched.threadId))?.phase, "cancelled");
          const projection = yield* threads.getThreadProjection(launched.threadId);
          assert.equal(projection.runs[0]?.status, "failed");
          assert.isNull(projection.thread.worktreePath);
          assert.isEmpty(
            yield* outbox.listByCommandId(CommandId.make(`${input.commandId}:release`)),
          );
          assert.notInclude(yield* git.listLocalBranchNames(repo), "generated-branch");
        }).pipe(Effect.provide(fixture.layer));
      }),
    ),
);

it.live.each([
  // The agent already works in the worktree, so its packages must still finish installing.
  {
    name: "leaves a background setup script running",
    holdsAgent: false,
    expected: { phase: "done", script: "done", keepsWorktree: true },
  },
  {
    name: "cancels a setup script the agent waits for",
    holdsAgent: true,
    expected: { phase: "cancelled", script: "skipped", keepsWorktree: false },
  },
])("Stop $name", ({ holdsAgent, expected }) =>
  withGitRepo("launch-stop-setup-", ({ repo }) =>
    Effect.gen(function* () {
      const scriptStarted = yield* Deferred.make<void>();
      const scriptExited = yield* Deferred.make<void>();
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        runSetup: ({ worktreePath }) =>
          Effect.succeed({
            status: "started" as const,
            scriptId: "install",
            scriptName: "Install",
            scriptCommand: "npm install",
            terminalId: "setup-install",
            cwd: worktreePath,
            async: !holdsAgent,
            completion: Deferred.succeed(scriptStarted, undefined).pipe(
              Effect.andThen(Deferred.await(scriptExited)),
              Effect.as({ exitCode: 0, durationMs: 0 }),
            ),
          }),
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
        const threads = yield* ThreadManagement.ThreadManagementService;
        const { threadId, projection } = yield* launches.launch(
          launchInput({
            command: "command:launch:stop-setup",
            thread: "thread:stop-setup",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        yield* Deferred.await(scriptStarted);
        if (!holdsAgent) {
          assert.equal((yield* preparationSettled(threadId)).runs[0]?.status, "starting");
        }
        yield* threads.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make("command:stop-setup"),
          threadId,
          runId: projection.runs[0]!.id,
        });
        yield* threads.streamStoredEventsFrom({ threadId }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              (event.payload.status === "interrupted" || event.payload.status === "cancelled"),
          ),
          Stream.runHead,
        );
        if (!holdsAgent) yield* Deferred.succeed(scriptExited, undefined);
        const setup = yield* tracker.stream({ threadId }).pipe(
          Stream.filter((snapshot) => snapshot !== null && snapshot.phase !== "running"),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        yield* tracker.awaitWorkspaceRelease(threadId);
        const { thread } = yield* threads.getThreadProjection(threadId);
        assert.deepEqual(
          {
            phase: setup!.phase,
            script: setup!.stages.find((stage) => stage.id === "setup-script")!.status,
            keepsWorktree: thread.worktreePath !== null,
          },
          expected,
        );
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

const launchInExistingTaskFolder = <E>(
  prefix: string,
  run: (folder: {
    readonly projectPath: string;
    readonly api: string;
    readonly branch: string;
    readonly current: (cwd: string) => Effect.Effect<string>;
  }) => Effect.Effect<
    void,
    E,
    ThreadLaunch.ThreadLaunchService | ThreadManagement.ThreadManagementService
  >,
) =>
  withGitRepo(prefix, ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({ operation: "launch-test", cwd: repo, args: ["clone", repo, "api"] });
      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const folders = yield* TaskFolders.TaskFolders;
        const branch = "t3/aaaa1111";
        const plan = yield* folders.plan({ projectId });
        assert(plan !== null);
        const { taskFolder } = yield* folders.create({
          plan,
          branch,
          projectStart: { refName: "main", baseRefName: "main" },
          startFromOrigin: false,
          projectCommands: "permitted",
        });
        const current = (cwd: string) =>
          git.execute({ operation: "launch-test", cwd, args: ["branch", "--show-current"] }).pipe(
            Effect.map(({ stdout }) => stdout.trim()),
            Effect.orDie,
          );
        yield* run({
          projectPath: taskFolder.projectPath,
          api: taskFolder.repositories[0]!.worktreePath,
          branch,
          current,
        });
      }).pipe(Effect.provide(fixture.layer));
    }),
  );

it.live("an existing task folder moves every checkout and its threads to the new branch", () =>
  launchInExistingTaskFolder("launch-existing-folder-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const siblingId = ThreadId.make("thread:api-sibling");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make("sibling:create"),
        threadId: siblingId,
        projectId,
        title: "API",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch,
        worktreePath: api,
        createdBy: "user",
        creationSource: "web",
      });
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-folder",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: projectPath, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(projectPath), "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(
        (yield* threads.getThreadProjection(siblingId)).thread.branch,
        "generated-branch",
      );
    }),
  ),
);

it.live("a thread on one checkout of a task folder renames only that checkout", () =>
  launchInExistingTaskFolder("launch-existing-nested-", ({ projectPath, api, branch, current }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const launched = yield* launches.launch(
        launchInput({
          command: "launch:existing-nested",
          message: "Start",
          workspace: { type: "existing_worktree", worktreePath: api, branch },
        }),
      );
      const settled = yield* preparationSettled(launched.threadId);
      assert.equal(settled.thread.branch, "generated-branch");
      assert.equal(yield* current(api), "generated-branch");
      assert.equal(yield* current(projectPath), branch);
    }),
  ),
);

it.live("a chosen thread or task title names the branch without asking a model", () =>
  withGitRepo("launch-title-branch-", ({ repo }) =>
    Effect.gen(function* () {
      const launches = yield* ThreadLaunch.ThreadLaunchService;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const workspace = { type: "worktree", baseRef: "main" } as const;
      const launch = Effect.fnUntraced(function* (name: string, title: string) {
        const launched = yield* launches.launch({
          ...launchInput({
            command: `command:launch:${name}`,
            thread: `thread:${name}`,
            message: "Fix the login redirect",
            workspace,
          }),
          title,
          titleRenamed: true,
        });
        return yield* preparationSettled(launched.threadId);
      });
      const parent = yield* launch("first", "Expired sessions");
      assert.equal(parent.thread.branch, "t3/expired-sessions");
      assert.equal(
        (yield* launch("second", "Expired sessions")).thread.branch,
        "t3/expired-sessions-1",
      );
      // The start of the prompt was not chosen, so the model still names it.
      assert.equal((yield* launch("prompt", "Fix the login")).thread.branch, "generated-branch");

      const delegate = Effect.fnUntraced(function* (name: string, title?: string) {
        const run = parent.runs[0]!;
        const commandId = CommandId.make(`command:delegate:${name}`);
        const { storedEvents } = yield* threads.dispatch({
          type: "delegated_task.request",
          commandId,
          parentThreadId: parent.thread.id,
          parentRunId: run.id,
          parentNodeId: run.rootNodeId!,
          task: "Check how long a session lasts",
          ...(title === undefined ? {} : { title }),
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: workspace,
          createdBy: "agent",
          creationSource: "mcp",
        });
        const child = storedEvents.flatMap(({ event }) =>
          event.type === "run.created" ? [event.payload] : [],
        )[0]!;
        yield* launches.prepareRun({ commandId, threadId: child.threadId, runId: child.id });
        return (yield* preparationSettled(child.threadId)).thread.branch;
      });
      assert.equal(yield* delegate("titled", "Session length"), "t3/session-length");
      assert.equal(yield* delegate("untitled"), "generated-branch-1");
    }).pipe(Effect.provide(makeLaunchFixture({ workspaceRoot: repo }).layer)),
  ),
);

it.live("a custom generated branch name that is taken gets a free suffix", () =>
  withGitRepo("launch-custom-taken-", ({ repo, git }) =>
    Effect.gen(function* () {
      yield* git.execute({
        operation: "launch-test",
        cwd: repo,
        args: ["branch", "generated-branch"],
      });
      const fixture = makeLaunchFixture({
        workspaceRoot: repo,
        serverSettings: { branchNamingMode: "custom" },
      });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const launched = yield* launches.launch(
          launchInput({
            command: "command:launch:custom-taken",
            message: "Start",
            workspace: { type: "worktree", baseRef: "main" },
          }),
        );
        const settled = yield* preparationSettled(launched.threadId);
        assert.equal(settled.runs[0]?.status, "starting");
        assert.equal(settled.thread.branch, "generated-branch-1");
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live("refuses a new worktree whose explicit branch already exists", () =>
  withGitRepo("launch-branch-exists-", ({ tmp, repo, git }) =>
    Effect.gen(function* () {
      const temporaryBranch = "t3code/0b5e7a1c-3f2d-4e8a-9b6c-1d2e3f4a5b6c";
      const command = (args: ReadonlyArray<string>) =>
        git.execute({ operation: "launch-test", cwd: repo, args });
      yield* command(["branch", "feature/idle"]);
      yield* command(["branch", temporaryBranch]);
      yield* command(["tag", "refs/heads/feature/tagged"]);
      yield* command(["worktree", "add", "-b", "feature/taken", `${tmp}/taken`]);

      const fixture = makeLaunchFixture({ workspaceRoot: repo });
      yield* Effect.gen(function* () {
        const launches = yield* ThreadLaunch.ThreadLaunchService;
        const check = (branch: string, baseRef = "main") =>
          launches
            .checkWorktreeBase({
              projectId,
              workspaceStrategy: { type: "worktree", baseRef, branch },
            })
            .pipe(
              Effect.match({
                onSuccess: () => [branch, "accepted"],
                onFailure: (error) => [branch, error._tag],
              }),
            );
        assert.deepEqual(
          yield* Effect.forEach(
            ["feature/idle", "feature/taken", temporaryBranch, "feature/fresh", "feature/tagged"],
            (branch) => check(branch),
          ),
          [
            ["feature/idle", "ThreadLaunchBranchExistsError"],
            ["feature/taken", "ThreadLaunchBranchExistsError"],
            [temporaryBranch, "ThreadLaunchBranchExistsError"],
            ["feature/fresh", "accepted"],
            ["feature/tagged", "accepted"],
          ],
        );
        assert.deepEqual(yield* check("feature/taken", ":/initial"), [
          "feature/taken",
          "ThreadLaunchBranchExistsError",
        ]);
      }).pipe(Effect.provide(fixture.layer));
    }),
  ),
);

it.live(
  "a worktree child of a thread at the root of a plain folder with more than 8 repositories gets a checkout",
  () =>
    withGitRepo("launch-child-many-repos-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: 9 }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: repositories.map((repository) => ({
            path: repository,
            name: path.basename(repository),
          })),
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-many-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, yield* TaskFolders.TaskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            // delegate_task has no way to name repositories, so a parent at the project root
            // must still get a worktree child that holds some of them.
            const exit = yield* Effect.exit(
              launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
            assert.isTrue(Exit.isSuccess(exit), String(exit));
            assert.deepStrictEqual(
              Exit.isSuccess(exit) ? exit.value?.map((repository) => repository.path) : null,
              repositories,
            );
            // A layout command chooses its own checkouts from an empty selection.
            yield* fs.writeFileString(
              path.join(umbrella, "t3.json"),
              JSON.stringify({ worktreeLayout: { create: "true" } }),
            );
            assert.isUndefined(
              yield* launches.childWorktreeRepositories({ projectId, parentWorktreePath: null }),
            );
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);

it.live(
  "a worktree child of a root thread with more than 8 discovered repositories skips a broken one",
  () =>
    withGitRepo("launch-child-broken-", ({ tmp, git }) =>
      Effect.gen(function* () {
        const count = 9;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const umbrella = path.join(tmp, "umbrella");
        const repositories = Array.from({ length: count }, (_, index) =>
          path.join(umbrella, `repo${index + 1}`),
        );
        for (const repository of repositories) {
          yield* fs.makeDirectory(repository, { recursive: true });
          for (const args of [
            ["init", "-b", "main"],
            ["config", "user.email", "launch@example.test"],
            ["config", "user.name", "Launch"],
            ["commit", "--allow-empty", "-m", "initial"],
          ]) {
            yield* git.execute({ operation: "launch-test", cwd: repository, args });
          }
        }
        // Make one auto-discovered nested repository unable to create a worktree.
        yield* fs.writeFileString(path.join(repositories.at(-1)!, ".git", "worktrees"), "");
        const state: TaskFoldersTestState = {
          workspaceRoot: umbrella,
          trackedFolders: [],
          thread: null,
        };
        const layerGit = GitVcsDriver.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(umbrella, { prefix: "t3-launch-broken-" })),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const layerTaskFolders = layerTaskFoldersWithGit(state).pipe(
          Layer.provide(layerGit),
          Layer.orDie,
        );

        yield* Effect.gen(function* () {
          const taskFolders = yield* TaskFolders.TaskFolders;
          const fixture = makeLaunchFixture({
            workspaceRoot: umbrella,
            taskFolders: Layer.succeed(TaskFolders.TaskFolders, taskFolders),
          });
          yield* Effect.gen(function* () {
            const launches = yield* ThreadLaunch.ThreadLaunchService;
            const childRepositories = yield* launches.childWorktreeRepositories({
              projectId,
              parentWorktreePath: null,
            });
            const launched = yield* launches.launch({
              ...launchInput({
                command: "launch:child-broken",
                thread: "thread:child-broken",
                message: "Start",
                workspace: {
                  type: "worktree",
                  baseRef: "HEAD",
                  // As delegate_task passes them for a parent at the project root.
                  ...(childRepositories === undefined
                    ? {}
                    : { repositories: childRepositories, discoveredOptional: true }),
                },
              }),
              origin: "agent-launch",
              createdBy: "agent",
              creationSource: "mcp",
            });
            const settled = yield* preparationSettled(launched.threadId);
            assert.equal(settled.runs[0]?.status, "starting");
            const worktreePath = settled.thread.worktreePath;
            assert(worktreePath !== null);
            const createdFolder = yield* taskFolders.find(worktreePath);
            assert.lengthOf(createdFolder?.repositories ?? [], count - 1);
          }).pipe(Effect.provide(fixture.layer));
        }).pipe(Effect.provide(layerTaskFolders));
      }),
    ),
);
